import * as z from "zod";
import { listOrders, placeOrder } from "@/domain/orders";
import { readBody, userRoute } from "@/server/http";

const place = z.object({ confirmation_id: z.string(), confirm_high_value_total: z.number().int().optional() });

export const GET = userRoute(async ({ db, user }) => ({ orders: await listOrders(db, user) }));

export const POST = userRoute(async ({ db, user, request }) => {
  const b = await readBody(request, place);
  return placeOrder(db, user, { confirmationId: b.confirmation_id, confirmHighValueTotal: b.confirm_high_value_total });
});
