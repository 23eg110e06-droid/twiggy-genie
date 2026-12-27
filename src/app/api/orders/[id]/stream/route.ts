import { trackOrder } from "@/domain/orders";
import { userRoute } from "@/server/http";

export const dynamic = "force-dynamic";

/** Server-sent events: one message each time the order's status changes. */
export const GET = userRoute<{ id: string }>(async ({ db, user, params, request }) => {
  let order = await trackOrder(db, user, params.id);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let sent = "";
      try {
        while (!request.signal.aborted) {
          if (order.status !== sent) {
            sent = order.status;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(order)}\n\n`));
          }
          if (order.status === "DELIVERED" || order.status === "CANCELLED") break;
          await new Promise((resolve) => setTimeout(resolve, 2000));
          order = await trackOrder(db, user, params.id);
        }
        controller.close();
      } catch {
        // The client went away mid-write.
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
});
