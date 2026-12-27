import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeAll, describe, expect, it } from "vitest";
import { loadChat, runGenieTurn } from "@/agent/genie";
import { isNo, isYes, readRestrictions, requestedAllergens } from "@/agent/intent";
import { createDb, type Db } from "@/db";
import { viewCart } from "@/domain/cart";
import { listOrders } from "@/domain/orders";
import { createTestUser, getUser, type ProfileInput } from "@/domain/users";

let db: Db;

beforeAll(async () => {
  db = await createDb(process.env.TEST_DATABASE_URL ?? "memory://");
});

type Step = { call: string; args: Record<string, unknown> } | { say: string };

/** A model that replays a fixed list of steps. */
function scripted(...steps: Step[]) {
  return new MockLanguageModelV4({
    doStream: async () => {
      const step = steps.shift() ?? { say: "Done." };
      const usage = {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      };
      const body =
        "call" in step
          ? [{ type: "tool-call" as const, toolCallId: `t${steps.length}`, toolName: step.call, input: JSON.stringify(step.args) }]
          : [
              { type: "text-start" as const, id: "1" },
              { type: "text-delta" as const, id: "1", delta: step.say },
              { type: "text-end" as const, id: "1" },
            ];
      const finishReason = { unified: "call" in step ? ("tool-calls" as const) : ("stop" as const), raw: undefined };
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [{ type: "stream-start" as const, warnings: [] }, ...body, { type: "finish" as const, finishReason, usage }],
        }),
      };
    },
  });
}

const noModel = () => {
  throw new Error("the model must not be called");
};

async function session(profile: Partial<ProfileInput> = {}) {
  const { userId } = await createTestUser(db, { diet: "veg", allergens: [], city: "Bengaluru", ...profile });
  return {
    say: (text: string, model?: MockLanguageModelV4) =>
      runGenieTurn({ db, userId, text, model: model ? () => model : noModel }),
    orders: async () => listOrders(db, (await getUser(db, userId))!),
    cart: async () => viewCart(db, (await getUser(db, userId))!),
    state: () => loadChat(db, userId),
  };
}

const addDosa = (quantity = 1): Step[] => [
  { call: "add_to_cart", args: { dish_id: "D0001", quantity } },
  { call: "preview_order", args: {} },
  { say: "Added a Mysore Masala Dosa." },
];

describe("reading the user", () => {
  it.each(["yes", "Yes please!", "haan kar do", "ok place the order", "yes, ₹3430", "confirm"])("treats %j as approval", (t) => {
    expect(isYes(t)).toBe(true);
  });

  it.each(["yes but make it two", "ok", "no", "what is the total?", "don't place it", "yesterday's order", "500", "please", "thanks"])(
    "does not treat %j as approval",
    (t) => expect(isYes(t)).toBe(false),
  );

  it("recognises a refusal", () => {
    expect(isNo("no thanks")).toBe(true);
    expect(isNo("no peanuts please, something else")).toBe(false);
  });

  it("notices when the request itself contains the user's allergen", () => {
    expect(requestedAllergens("egg fried rice please", ["egg"])).toEqual(["egg"]);
    expect(requestedAllergens("I want prawn curry", ["shellfish"])).toEqual(["shellfish"]);
    expect(requestedAllergens("fried rice, no egg", ["egg"])).toEqual([]);
    expect(requestedAllergens("egg fried rice", [])).toEqual([]);
  });

  it("extracts restrictions without mistaking time for money", () => {
    expect(readRestrictions("something spicy under ₹300 in under 30 minutes, no peanuts, I'm vegetarian")).toEqual({
      allergens: ["peanut"],
      diet: "veg",
      maxTotal: 300,
    });
    expect(readRestrictions("chinese food, I am allergic to soy and tree nuts").allergens).toEqual(["soy", "tree_nut"]);
    expect(readRestrictions("jain food, gluten free")).toEqual({ allergens: ["gluten"], diet: "jain" });
    expect(readRestrictions("deliver within 30 mins").maxTotal).toBeUndefined();
  });
});

describe("Genie approval gate", () => {
  it("never offers the model place_order or a confirmation id", async () => {
    const s = await session();
    const model = scripted(...addDosa());
    const turn = await s.say("a dosa please", model);
    expect(model.doStreamCalls[0].tools?.map((t) => t.name)).not.toContain("place_order");
    expect(JSON.stringify(model.doStreamCalls.at(-1)?.prompt)).not.toContain(turn.preview!.confirmation_id);
    expect(turn.reply).toContain("yes");
    expect(turn.usage).toEqual({ inputTokens: 30, outputTokens: 15 });
    expect(await s.orders()).toEqual([]);
  });

  it("places on the next yes, without a model", async () => {
    const s = await session();
    await s.say("a dosa please", scripted(...addDosa()));
    const turn = await s.say("yes");
    expect(turn.order).toMatchObject({ status: "PLACED", total: 343 });
    expect(await s.orders()).toHaveLength(1);
  });

  it("forgets the preview once the user says anything else", async () => {
    const s = await session();
    await s.say("a dosa please", scripted(...addDosa()));
    await s.say("how spicy is it?", scripted({ say: "Quite spicy. Shall I add a drink?" }));
    await s.say("yes", scripted({ say: "Which drink?" }));
    expect(await s.orders()).toEqual([]);
  });

  it("forgets the preview even if the next turn fails", async () => {
    const s = await session();
    await s.say("a dosa please", scripted(...addDosa()));
    const broken = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("provider is down");
      },
    });
    await expect(s.say("make it two", broken)).rejects.toThrow();
    await s.say("yes", scripted({ say: "Let me show the preview again." }));
    expect(await s.orders()).toEqual([]);
  });

  it("asks twice above ₹2,000", async () => {
    const s = await session();
    await s.say("ten dosas", scripted(...addDosa(10)));
    const first = await s.say("yes");
    expect(first.reply).toContain("2000");
    expect(await s.orders()).toEqual([]);
    await s.say("yes");
    expect(await s.orders()).toMatchObject([{ total: 3430 }]);
  });

  it("does not turn the default budget into a hard limit", async () => {
    const s = await session({ budget: 400 });
    const turn = await s.say(
      "ten dosas",
      scripted({ call: "add_to_cart", args: { dish_id: "D0001", quantity: 10 } }, { call: "preview_order", args: { max_total: 400 } }),
    );
    expect(turn.preview).toMatchObject({ total: 3430, requires_high_value_confirmation: true });
  });

  it("previews even when the model forgets to", async () => {
    const s = await session();
    const turn = await s.say("a dosa", scripted({ call: "add_to_cart", args: { dish_id: "D0001" } }, { say: "Added." }));
    expect(turn.preview?.total).toBe(343);
  });

  it("applies restrictions from the chat even if the model ignores them", async () => {
    const s = await session();
    const turn = await s.say("upma, no gluten", scripted({ call: "add_to_cart", args: { dish_id: "D0003" } }, { say: "Sorry." }));
    expect(turn.tools[0]).toMatchObject({ ok: false, args: { exclude_allergens: ["gluten"] } });
    expect((await s.cart()).items).toEqual([]);
  });

  it("re-checks dishes already in the cart when a new allergy comes up", async () => {
    const s = await session();
    await s.say("upma", scripted({ call: "add_to_cart", args: { dish_id: "D0003" } }, { say: "Added." }));
    const turn = await s.say("wait, I am allergic to gluten", scripted({ call: "preview_order", args: {} }, { say: "I will swap it." }));
    expect(turn.preview).toBeUndefined();
    expect((await s.state()).pending).toBeNull();
  });
});
