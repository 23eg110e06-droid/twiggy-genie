/**
 * Runs the sample intents end to end through Genie, the MCP server and a real LLM.
 *   npm run evals                      all 40 intents
 *   npm run evals -- --limit 10        the first 10
 *   npm run evals -- --ids 5,6         specific intents
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { loadChat, runGenieTurn } from "../src/agent/genie";
import { getModel, ModelNotConfiguredError } from "../src/agent/model";
import { createDb } from "../src/db";
import { dishes, restaurants } from "../src/db/schema";
import { loadCart } from "../src/domain/cart";
import { listOrders } from "../src/domain/orders";
import { createTestUser, getUser } from "../src/domain/users";
import { DEFAULT_FOLLOW_UP, FOLLOW_UPS, grade, type Conversation, type Grade, type Intent } from "./grade";

const { values } = parseArgs({ options: { limit: { type: "string" }, ids: { type: "string" } } });

let selected;
try {
  selected = getModel();
} catch (error) {
  if (!(error instanceof ModelNotConfiguredError)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Free tiers cap requests per minute. Waiting is excluded from the reported latency.
const interval = Number(process.env.EVAL_MIN_INTERVAL_MS ?? 4500);
let nextSlot = 0;
let waited = 0;
let calls = 0;
const model: LanguageModel = wrapLanguageModel({
  model: selected.model as Parameters<typeof wrapLanguageModel>[0]["model"],
  middleware: {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      const delay = Math.max(0, nextSlot - Date.now());
      waited += delay;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      nextSlot = Date.now() + interval;
      calls++;
      return doStream();
    },
  },
});

const PRICE = {
  input: Number(process.env.EVAL_PRICE_INPUT_PER_M ?? 0.3),
  output: Number(process.env.EVAL_PRICE_OUTPUT_PER_M ?? 2.5),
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
  toolCalls: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
  transcript: { user: string; reply: string; tools: { name: string; args: unknown; ok: boolean; summary: string }[] }[];
}

async function run(intent: Intent): Promise<Result> {
  const { userId } = await createTestUser(db, intent.profile);
  const user = (await getUser(db, userId))!;
  const conversation: Conversation = { turns: [], orders: [], cartDishIds: [] };
  const usage = { inputTokens: 0, outputTokens: 0 };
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

const results: Result[] = [];
for (const intent of intents) {
  const r = await run(intent);
  results.push(r);
  console.log(
    `${r.success ? "PASS" : "FAIL"} #${r.id} [${r.kind}] ${r.city}: ${r.text}` +
      (r.success ? "" : `\n     ${[...r.violations, ...r.failures, r.error].filter(Boolean).join("; ")}`),
  );
}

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
  ["LLM requests", calls],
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
].join("\n");

mkdirSync("evals/results", { recursive: true });
writeFileSync("evals/results/latest.md", report);
writeFileSync("evals/results/latest.json", JSON.stringify(results, null, 2));
console.log(`\n${report}`);
process.exit(0);
