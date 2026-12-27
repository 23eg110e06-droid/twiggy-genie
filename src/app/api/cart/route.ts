import * as z from "zod";
import { addToCart, clearCart, updateCartItem, viewCart } from "@/domain/cart";
import { readBody, userRoute } from "@/server/http";

const add = z.object({ dish_id: z.string(), quantity: z.number().int().min(1).optional(), replace_cart: z.boolean().optional() });
const update = z.object({ dish_id: z.string(), quantity: z.number().int().min(0) });

export const GET = userRoute(({ db, user }) => viewCart(db, user));

export const POST = userRoute(async ({ db, user, request }) => {
  const b = await readBody(request, add);
  return addToCart(db, user, { dishId: b.dish_id, quantity: b.quantity, replaceCart: b.replace_cart });
});

export const PATCH = userRoute(async ({ db, user, request }) => {
  const b = await readBody(request, update);
  return updateCartItem(db, user, b.dish_id, b.quantity);
});

export const DELETE = userRoute(async ({ db, user }) => {
  await clearCart(db, user.id);
  return viewCart(db, user);
});
