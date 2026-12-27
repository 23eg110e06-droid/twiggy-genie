import * as z from "zod";
import { loadChat, resetChat, runGenieTurn, type GenieEvent } from "@/agent/genie";
import { getModel, ModelNotConfiguredError } from "@/agent/model";
import { mealTime } from "@/agent/prompt";
import { favouriteDishes } from "@/domain/memory";
import { readBody, rateLimit, userRoute } from "@/server/http";

export const maxDuration = 60;

const IDEAS: Record<string, string[]> = {
  breakfast: ["A light breakfast under ₹250", "Kuch garam nashta chahiye"],
  lunch: ["A filling lunch under ₹350", "Something light and healthy"],
  "evening snacks": ["Some spicy street food", "Chai-time snack under ₹200"],
  dinner: ["Something spicy under ₹300 in 30 minutes", "Dinner for two under ₹700"],
  "late night": ["A late night bite", "Kuch meetha khana hai"],
};

export const GET = userRoute(async ({ db, user }) => {
  const [state, usual] = await Promise.all([loadChat(db, user.id), favouriteDishes(db, user.id, 1)]);
  const { meal } = mealTime(new Date());
  return {
    transcript: state.transcript,
    awaitingApproval: state.pending !== null,
    meal,
    suggestions: [...usual.map((u) => `My usual ${u.name} from ${u.restaurant_name}`), ...IDEAS[meal]],
  };
});

export const DELETE = userRoute(async ({ db, user }) => {
  await resetChat(db, user.id);
  return { ok: true };
});

// One turn at a time per user, so two messages cannot interleave on the same chat.
const queues = new Map<string, Promise<unknown>>();

export const POST = userRoute(async ({ db, user, request }) => {
  rateLimit(`chat:${user.id}`, 20);
  const { message } = await readBody(request, z.object({ message: z.string().trim().min(1).max(1000) }));
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: GenieEvent | { type: "done" }) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The browser disconnected; let the turn finish so the chat stays consistent.
        }
      };
      const turn = (queues.get(user.id) ?? Promise.resolve()).then(() =>
        runGenieTurn({ db, userId: user.id, text: message, model: () => getModel().model, emit: send }),
      );
      const settled = turn.catch(() => {});
      queues.set(user.id, settled);
      try {
        await turn;
      } catch (error) {
        console.error("Genie turn failed", error);
        send({
          type: "error",
          message:
            error instanceof ModelNotConfiguredError
              ? error.message
              : "Genie could not reach the language model. Please try again in a moment.",
        });
      } finally {
        if (queues.get(user.id) === settled) queues.delete(user.id);
      }
      send({ type: "done" });
      try {
        controller.close();
      } catch {}
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache, no-transform" } });
});
