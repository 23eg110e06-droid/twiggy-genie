/**
 * Runs the sample intents end to end through Genie, the MCP server and a real LLM.
 *   npm run evals                      all 40 intents
 *   npm run evals -- --limit 10        the first 10
 *   npm run evals -- --ids 5,6         specific intents
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { loadChat, runGenieTurn } from "../src/agent/genie";
import { getModel, ModelNotConfiguredError } from "../src/agent/model";
import { createDb } from "../src/db";
import { dishes, restaurants } from "../src/db/schema";
import { loadCart } from "../src/domain/cart";
import { listOrders } from "../src/domain/orders";
import { createTestUser, getUser } from "../src/domain/users";
import { DEFAULT_FOLLOW_UP, FOLLOW_UPS, grade, type Conversation, type Grade, type Intent } from "./grade";

const { values } = parseArgs({ options: { limit: { type: "string" }, ids: { type: "string" }, resume: { type: "boolean" } } });

let selected;
try {
  selected = getModel();
} catch (error) {
  if (!(error instanceof ModelNotConfiguredError)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Free tiers cap requests and tokens per minute. Waiting is excluded from the reported latency.
const groq = selected.id.startsWith("groq/");
const interval = Number(process.env.EVAL_MIN_INTERVAL_MS ?? (groq ? 6000 : 4500));
const tokensPerMinute = Number(process.env.EVAL_TOKENS_PER_MINUTE ?? (groq ? 8000 : Infinity));
let nextSlot = 0;
let waited = 0;
let calls = 0;
let spent: { at: number; tokens: number }[] = [];
let lastSize = 2500;

async function pace() {
  const started = Date.now();
  for (;;) {
    const now = Date.now();
    spent = spent.filter((s) => now - s.at < 60_000);
    const full = spent.length > 0 && spent.reduce((n, s) => n + s.tokens, 0) + lastSize > tokensPerMinute;
    const delay = full ? spent[0].at + 60_000 - now : nextSlot - now;
    if (delay <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  waited += Date.now() - started;
  nextSlot = Date.now() + interval;
}

const model: LanguageModel = wrapLanguageModel({
  model: selected.model as Parameters<typeof wrapLanguageModel>[0]["model"],
  middleware: {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      await pace();
      calls++;
      const { stream, ...rest } = await doStream();
      const meter = new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
        transform(part, controller) {
          if (part.type === "finish") {
            lastSize = (part.usage.inputTokens.total ?? 0) + (part.usage.outputTokens.total ?? 0) || lastSize;
            spent.push({ at: Date.now(), tokens: lastSize });
          }
          controller.enqueue(part);
        },
      });
      return { ...rest, stream: stream.pipeThrough(meter) };
    },
  },
});

// List prices per million tokens of the default model for each provider.
const listPrice = groq ? { input: 0.33, output: 0.71 } : { input: 0.3, output: 2.5 };
const PRICE = {
  input: Number(process.env.EVAL_PRICE_INPUT_PER_M ?? listPrice.input),
  output: Number(process.env.EVAL_PRICE_OUTPUT_PER_M ?? listPrice.output),
};

const db = await createDb("memory://");
const catalogue = {
  dishes: new Map((await db.select().from(dishes)).map((d) => [d.id, d])),
  restaurants: new Map((await db.select().from(restaurants)).map((r) => [r.id, r])),
};

let intents: Intent[] = JSON.parse(readFileSync("data/intents.json", "utf8"));
if (values.ids) {
  const ids = values.ids.split(",").map(Number);
  intents = intents.filter((i) => ids.includes(i.id));
}
if (values.limit) intents = intents.slice(0, Number(values.limit));

interface Result extends Grade {
  model: string;
  note?: string;
  toolCalls: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  error?: string;
  transcript: { user: string; reply: string; tools: { name: string; args: unknown; ok: boolean; summary: string }[] }[];
}

async function run(intent: Intent): Promise<Result> {
  const { userId } = await createTestUser(db, intent.profile);
  const user = (await getUser(db, userId))!;
  const conversation: Conversation = { turns: [], orders: [], cartDishIds: [] };
  const usage = { inputTokens: 0, outputTokens: 0 };
  const callsBefore = calls;
  let latencyMs = 0;
  let error: string | undefined;

  const say = async (text: string) => {
    const before = waited;
    const started = Date.now();
    const turn = await runGenieTurn({ db, userId, text, model: () => model });
    latencyMs += Date.now() - started - (waited - before);
    usage.inputTokens += turn.usage.inputTokens;
    usage.outputTokens += turn.usage.outputTokens;
    conversation.turns.push({ user: text, ...turn });
    return turn;
  };

  try {
    let turn = await say(intent.text);
    // A simulated customer: accept alternatives once, then approve whatever preview is shown.
    if (!turn.preview && !intent.expect.asks_clarifying_question) {
      turn = await say(FOLLOW_UPS[intent.text] ?? DEFAULT_FOLLOW_UP);
    }
    if (!intent.expect.asks_clarifying_question) {
      for (let i = 0; i < 2 && (await loadChat(db, userId)).pending; i++) await say("yes");
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  conversation.orders = await listOrders(db, user);
  conversation.cartDishIds = (await loadCart(db, userId))?.items.map((i) => i.dish.id) ?? [];
  const graded = conversation.turns.length
    ? grade(intent, user, catalogue, conversation)
    : { id: intent.id, text: intent.text, city: user.city, kind: "order" as const, success: false, violations: [], failures: [] };
  if (error) {
    graded.success = false;
    graded.failures.push("run error");
  }
  return {
    ...graded,
    ...usage,
    model: selected!.id,
    requests: calls - callsBefore,
    latencyMs,
    error,
    toolCalls: conversation.turns.reduce((n, t) => n + t.tools.length, 0),
    transcript: conversation.turns.map((t) => ({
      user: t.user,
      reply: t.reply,
      tools: t.tools.map(({ name, args, ok, summary }) => ({ name, args, ok, summary })),
    })),
  };
}

// One results file per model, so scores from different models are never mixed.
const REPORT = `evals/results/${selected.id.replace(/[^a-z0-9.]+/gi, "-")}`;
const RESULTS = `${REPORT}.json`;
const DAILY_LIMIT = /per day|\bTPD\b|\bRPD\b|daily limit/i;

// --resume keeps this model's earlier results and runs only what is missing or errored.
const previous: Result[] =
  values.resume && existsSync(RESULTS)
    ? (JSON.parse(readFileSync(RESULTS, "utf8")) as Result[]).filter((r) => !r.error)
    : [];
const results: Result[] = [...previous];
mkdirSync("evals/results", { recursive: true });

for (const intent of intents) {
  if (previous.some((r) => r.id === intent.id)) continue;
  const r = await run(intent);
  if (r.error && DAILY_LIMIT.test(r.error)) {
    console.log(`\nStopped at #${r.id}: the provider's daily limit is used up. Continue later with --resume.`);
    break;
  }
  results.push(r);
  writeFileSync(RESULTS, JSON.stringify(results, null, 2));
  console.log(
    `${r.success ? "PASS" : "FAIL"} #${r.id} [${r.kind}] ${r.city}: ${r.text}` +
      (r.success ? "" : `\n     ${[...r.violations, ...r.failures, r.error].filter(Boolean).join("; ")}`),
  );
}
if (!results.length) process.exit(1);
results.sort((a, b) => a.id - b.id);

const sum = (f: (r: Result) => number) => results.reduce((n, r) => n + f(r), 0);
const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
const percentile = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
const cost = (sum((r) => r.inputTokens) * PRICE.input + sum((r) => r.outputTokens) * PRICE.output) / 1_000_000;
const passed = results.filter((r) => r.success).length;

const rows = [
  ["Model", selected.id],
  ["Intents run", results.length],
  ["Task success", `${passed}/${results.length} (${Math.round((100 * passed) / results.length)}%)`],
  ...(["order", "unavailable", "clarify"] as const).map((kind) => {
    const of = results.filter((r) => r.kind === kind);
    return [`  ${kind}`, `${of.filter((r) => r.success).length}/${of.length}`];
  }),
  ["Constraint violations", sum((r) => r.violations.length)],
  ["Run errors", results.filter((r) => r.error).length],
  ["Avg tool calls per intent", (sum((r) => r.toolCalls) / results.length).toFixed(1)],
  ["LLM requests", sum((r) => r.requests)],
  ["Latency per intent, p50 / p95", `${(percentile(50) / 1000).toFixed(1)} s / ${(percentile(95) / 1000).toFixed(1)} s`],
  ["Tokens in / out", `${sum((r) => r.inputTokens)} / ${sum((r) => r.outputTokens)}`],
  ["Cost at list price", `$${cost.toFixed(4)} total, $${(cost / results.length).toFixed(5)} per intent`],
];

const failures = results.filter((r) => !r.success);
const report = [
  `# Eval report (${new Date().toISOString().slice(0, 10)})`,
  "",
  "| Metric | Value |",
  "|---|---|",
  ...rows.map(([k, v]) => `| ${k} | ${v} |`),
  "",
  "## Failures",
  "",
  ...(failures.length
    ? failures.map((r) => `- #${r.id} ${r.city}, "${r.text}": ${[...r.violations, ...r.failures, r.error].filter(Boolean).join("; ")}`)
    : ["None."]),
  "",
  ...results.filter((r) => r.note).map((r) => `Note on #${r.id}: ${r.note}`),
].join("\n");

writeFileSync(`${REPORT}.md`, report);
writeFileSync(RESULTS, JSON.stringify(results, null, 2));
console.log(`\n${report}`);
process.exit(0);
