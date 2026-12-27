import { isStepCount, jsonSchema, streamText, tool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type { Client } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import type { Db } from "../db";
import { chats } from "../db/schema";
import { viewCart } from "../domain/cart";
import { favouriteDishes } from "../domain/memory";
import { HIGH_VALUE_LIMIT, type OrderPreview, type OrderView } from "../domain/orders";
import { getUser } from "../domain/users";
import { connectAsUser } from "../mcp/handler";
import { isNo, isYes, looksHinglish, readRestrictions, requestedAllergens, type Restrictions } from "./intent";
import { systemPrompt } from "./prompt";

export interface ToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  ms: number;
}

export interface UiMessage {
  role: "user" | "assistant";
  text: string;
  tools?: ToolTrace[];
  preview?: OrderPreview;
  order?: OrderView;
}

export interface ChatState {
  history: ModelMessage[];
  transcript: UiMessage[];
  restrictions: Restrictions;
  /** The preview the user was last shown. Only their very next message can approve it. */
  pending: { confirmationId: string; total: number; askedTwice: boolean } | null;
}

export type GenieEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | ({ type: "tool_result" } & ToolTrace)
  | { type: "preview"; preview: OrderPreview }
  | { type: "order"; order: OrderView }
  | { type: "error"; message: string };

export interface TurnResult {
  reply: string;
  tools: ToolTrace[];
  usage: { inputTokens: number; outputTokens: number };
  preview?: OrderPreview;
  order?: OrderView;
}

const HISTORY_LIMIT = 30;
const emptyState = (): ChatState => ({ history: [], transcript: [], restrictions: { allergens: [] }, pending: null });

/** Earlier turns keep only what was said: tool traffic is large, and the prompt already carries the cart. */
function compact(history: ModelMessage[]): ModelMessage[] {
  const latest = history.findLastIndex((m) => m.role === "user");
  return history.flatMap<ModelMessage>((m, i) => {
    if (i >= latest || m.role === "user") return [m];
    if (m.role !== "assistant") return [];
    const said =
      typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    return said ? [{ role: "assistant", content: said }] : [];
  });
}

export async function loadChat(db: Db, userId: string): Promise<ChatState> {
  const [row] = await db.select().from(chats).where(eq(chats.userId, userId));
  return (row?.state as ChatState | undefined) ?? emptyState();
}

async function saveChat(db: Db, userId: string, state: ChatState) {
  const history = compact(state.history);
  // Cut at a user message so a tool result never loses its tool call.
  let start = Math.max(0, history.length - HISTORY_LIMIT);
  while (start < history.length && history[start].role !== "user") start++;
  const trimmed = { ...state, history: history.slice(start), transcript: state.transcript.slice(-40) };
  await db.insert(chats).values({ userId, state: trimmed }).onConflictDoUpdate({ target: chats.userId, set: { state: trimmed } });
}

export async function resetChat(db: Db, userId: string): Promise<void> {
  await db.delete(chats).where(eq(chats.userId, userId));
}

function summarise(name: string, data: Record<string, unknown>): string {
  if (data.error) return String(data.message ?? data.error);
  if (name === "search_restaurants") return `${(data.restaurants as unknown[]).length} restaurants`;
  if (name === "get_menu") return `${(data.dishes as unknown[]).length} dishes`;
  if (name === "track_order" || name === "cancel_order" || name === "place_order") return `${data.status} · ₹${data.total}`;
  return `${(data.items as unknown[]).length} items · ₹${data.total}`;
}

/** Calls MCP tools and records what happened, for the UI trace and the evals. */
function toolRunner(client: Client, emit: (e: GenieEvent) => void, traces: ToolTrace[]) {
  return async (name: string, args: Record<string, unknown>) => {
    const id = `call_${traces.length + 1}_${Date.now()}`;
    const started = Date.now();
    emit({ type: "tool_call", id, name, args });
    let ok = false;
    let data: Record<string, unknown>;
    try {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content.find((c) => c.type === "text")?.text ?? "{}";
      ok = !result.isError;
      data = ok ? (result.structuredContent as Record<string, unknown>) : parseError(text);
    } catch (error) {
      data = { error: "BAD_REQUEST", message: error instanceof Error ? error.message : String(error) };
    }
    const trace = { id, name, args, ok, summary: summarise(name, data), ms: Date.now() - started };
    traces.push(trace);
    emit({ type: "tool_result", ...trace });
    return { ok, data };
  };
}

function parseError(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch {
    return { error: "TOOL_ERROR", message: text };
  }
}

/** Some models send null for arguments they mean to leave out, so optional ones must accept it. */
function nullableOptionals(schema: { properties?: Record<string, unknown>; required?: string[] }) {
  const required = new Set(schema.required);
  const properties = Object.entries(schema.properties ?? {}).map(([key, value]) => [
    key,
    required.has(key) ? value : { anyOf: [value, { type: "null" }] },
  ]);
  return { ...schema, type: "object" as const, properties: Object.fromEntries(properties) };
}

type Run = ReturnType<typeof toolRunner>;

type Row = Record<string, unknown>;
const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));

/** Drops what the model does not need from large results; free tiers count every token. */
function forModel(name: string, data: Row): Row {
  const dish = (d: Row) => pick(d, ["dish_id", "name", "price", "spice_level", "veg_type", "rating", "eta_minutes"]);
  if (name === "search_restaurants") {
    const found = (data.restaurants as (Row & { dishes: Row[] })[]).map((r) => ({
      ...pick(r, ["restaurant_id", "name", "cuisine", "rating"]),
      dishes: r.dishes.map(dish),
    }));
    if (found.length) return { restaurants: found };
    return { restaurants: [], ...pick(data, ["hidden_for_safety", "hidden_reasons", "closed_matches", "available_cuisines"]) };
  }
  if (name === "get_menu") {
    const dishes = data.dishes as Row[];
    return {
      restaurant: data.restaurant,
      dishes: dishes.filter((d) => d.orderable).map(dish),
      not_orderable_for_this_user: dishes.filter((d) => !d.orderable).length,
    };
  }
  return data;
}

function approvalLine(preview: OrderPreview, hinglish: boolean): string {
  const high = preview.requires_high_value_confirmation;
  if (hinglish) {
    return `Total ₹${preview.total}, lagbhag ${preview.eta_minutes} min. Order karne ke liye **yes** bolo.${high ? ` ₹${HIGH_VALUE_LIMIT} se upar hai, toh main ek baar aur poochunga.` : ""}`;
  }
  return `Total ₹${preview.total}, about ${preview.eta_minutes} min. Reply **yes** to place this order.${high ? ` It is above ₹${HIGH_VALUE_LIMIT}, so I will ask you once more.` : ""}`;
}

export async function runGenieTurn(input: {
  db: Db;
  userId: string;
  text: string;
  /** Created lazily: approving an order needs no model. */
  model: () => LanguageModel;
  emit?: (e: GenieEvent) => void;
  now?: Date;
  abortSignal?: AbortSignal;
}): Promise<TurnResult> {
  const { db, userId, text, emit = () => {}, now = new Date() } = input;
  const user = await getUser(db, userId);
  if (!user) throw new Error(`Unknown user ${userId}`);
  const state = await loadChat(db, userId);
  const pending = state.pending;
  state.pending = null;
  // Persist before doing anything else: if this turn fails, a later "yes" must not approve the old preview.
  if (pending) await saveChat(db, userId, state);

  const stated = readRestrictions(text);
  state.restrictions = {
    allergens: [...new Set([...state.restrictions.allergens, ...stated.allergens])],
    diet: stated.diet ?? state.restrictions.diet,
    maxTotal: stated.maxTotal ?? state.restrictions.maxTotal,
  };

  const client = await connectAsUser(db, userId);
  const tools: ToolTrace[] = [];
  const run = toolRunner(client, emit, tools);
  const turn: TurnResult = { reply: "", tools, usage: { inputTokens: 0, outputTokens: 0 } };
  const say = (delta: string) => {
    turn.reply += delta;
    emit({ type: "text", delta });
  };

  try {
    const hinglish = looksHinglish(text) || looksHinglish(state.transcript.findLast((m) => m.role === "user")?.text ?? "");
    if (pending && isYes(text)) {
      await approve(run, state, pending, turn, say, emit, hinglish);
      state.history.push({ role: "user", content: text }, { role: "assistant", content: turn.reply });
    } else if (pending && isNo(text)) {
      say(hinglish ? "Theek hai, order nahi kiya. Cart waisa hi hai." : "Okay, I have not ordered it. Your cart is unchanged.");
      state.history.push({ role: "user", content: text }, { role: "assistant", content: turn.reply });
    } else {
      await converse({ ...input, user, state, client, run, turn, say, emit, hinglish, now });
    }
  } finally {
    await client.close();
  }

  state.transcript.push(
    { role: "user", text },
    { role: "assistant", text: turn.reply, tools: turn.tools, preview: turn.preview, order: turn.order },
  );
  await saveChat(db, userId, state);
  return turn;
}

/** The only path to place_order. No model is involved. */
async function approve(
  run: Run,
  state: ChatState,
  pending: NonNullable<ChatState["pending"]>,
  turn: TurnResult,
  say: (s: string) => void,
  emit: (e: GenieEvent) => void,
  hinglish: boolean,
) {
  const high = pending.total > HIGH_VALUE_LIMIT;
  if (high && !pending.askedTwice) {
    state.pending = { ...pending, askedTwice: true };
    say(
      hinglish
        ? `Ek baar aur confirm karo: yeh order ₹${pending.total} ka hai, ₹${HIGH_VALUE_LIMIT} se upar. Pakka karna hai toh phir se **yes** bolo.`
        : `Just to be sure: this order is ₹${pending.total}, above ₹${HIGH_VALUE_LIMIT}. Reply **yes** again to place it.`,
    );
    return;
  }

  const placed = await run("place_order", {
    confirmation_id: pending.confirmationId,
    ...(high ? { confirm_high_value_total: pending.total } : {}),
  });
  if (placed.ok) {
    const order = placed.data as unknown as OrderView;
    turn.order = order;
    state.restrictions.maxTotal = undefined;
    emit({ type: "order", order });
    say(
      hinglish
        ? `Order ho gaya! ${order.restaurant_name} se ₹${order.total}, lagbhag ${order.eta_minutes_remaining} min mein.`
        : `Order placed! ₹${order.total} from ${order.restaurant_name}, arriving in about ${order.eta_minutes_remaining} min.`,
    );
    return;
  }

  if (placed.data.error === "INVALID_CONFIRMATION" || placed.data.error === "CART_CHANGED") {
    const again = await run("preview_order", {});
    if (again.ok) {
      showPreview(again.data as unknown as OrderPreview, state, turn, emit);
      say(`The cart changed or the preview expired, so here is a fresh one. ${approvalLine(turn.preview!, hinglish)}`);
      return;
    }
  }
  say(`I could not place the order. ${placed.data.message}`);
}

function showPreview(preview: OrderPreview, state: ChatState, turn: TurnResult, emit: (e: GenieEvent) => void) {
  turn.preview = preview;
  state.pending = { confirmationId: preview.confirmation_id, total: preview.total, askedTwice: false };
  emit({ type: "preview", preview });
}

async function converse(ctx: {
  db: Db;
  user: NonNullable<Awaited<ReturnType<typeof getUser>>>;
  text: string;
  state: ChatState;
  client: Client;
  run: Run;
  turn: TurnResult;
  say: (s: string) => void;
  emit: (e: GenieEvent) => void;
  hinglish: boolean;
  now: Date;
  model: () => LanguageModel;
  abortSignal?: AbortSignal;
}) {
  const { db, user, state, run, turn, say, emit, text } = ctx;
  const { allergens, diet, maxTotal } = state.restrictions;
  // True while the cart has changes the user has not seen a preview of.
  let unseen = false;

  const call = async (name: string, args: Record<string, unknown>) => {
    const merged = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
    if (name === "search_restaurants" || name === "add_to_cart" || name === "preview_order") {
      if (allergens.length) merged.exclude_allergens = [...new Set([...((merged.exclude_allergens as string[]) ?? []), ...allergens])];
      if (diet) merged.diet = diet;
    }
    if (name === "search_restaurants") merged.limit ??= 3;
    if (name === "preview_order") {
      // The default budget only warns. Models tend to pass it as a hard limit.
      if (merged.max_total === user.budget) delete merged.max_total;
      if (maxTotal) merged.max_total = maxTotal;
    }
    const result = await run(name, merged);
    if (!result.ok) return result.data;

    if (name === "add_to_cart" || name === "update_cart_item") {
      unseen = true;
      turn.preview = undefined;
      state.pending = null;
    }
    if (name === "preview_order") {
      unseen = false;
      showPreview(result.data as unknown as OrderPreview, state, turn, emit);
      const { confirmation_id: _hidden, expires_at: _expiry, ...visible } = result.data;
      return { ...visible, shown_to_user: true };
    }
    return forModel(name, result.data);
  };

  const { tools: available } = await ctx.client.listTools();
  const toolSet: ToolSet = Object.fromEntries(
    available
      .filter((t) => t.name !== "place_order")
      .map((t) => [
        t.name,
        tool({
          description: t.description,
          inputSchema: jsonSchema<Record<string, unknown>>(
            nullableOptionals(t.inputSchema) as Parameters<typeof jsonSchema>[0],
          ),
          execute: (args) => call(t.name, args),
        }),
      ]),
  );

  const [cart, usual] = await Promise.all([viewCart(db, user), favouriteDishes(db, user.id)]);
  const userMessage: ModelMessage = { role: "user", content: text };
  const result = streamText({
    model: ctx.model(),
    instructions: systemPrompt({
      user,
      cart,
      restrictions: state.restrictions,
      usual,
      conflicts: requestedAllergens(text, user.allergens),
      now: ctx.now,
    }),
    messages: [...state.history, userMessage],
    tools: toolSet,
    stopWhen: isStepCount(8),
    temperature: 0.2,
    maxRetries: 4,
    abortSignal: ctx.abortSignal,
    onError: () => {},
  });

  for await (const part of result.stream) {
    // Text from separate model steps would otherwise run together.
    if (part.type === "text-start" && turn.reply && !turn.reply.endsWith("\n")) say("\n\n");
    else if (part.type === "text-delta") say(part.text);
    else if (part.type === "error") throw part.error;
  }
  const usage = await result.usage;
  turn.usage = { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 };
  state.history.push(userMessage, ...(await result.responseMessages));

  // The user must always see what they are about to order, even if the model forgot to preview.
  if (unseen && (await viewCart(db, user)).items.length) {
    const problem = await call("preview_order", {});
    if (!turn.preview) say(`\n\n${problem.message}`);
  }
  if (turn.preview) say(`${turn.reply ? "\n\n" : ""}${approvalLine(turn.preview, ctx.hinglish)}`);
  if (!turn.reply) say("Sorry, I did not get that. What would you like to eat?");
}
