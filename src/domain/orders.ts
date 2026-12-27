import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "../db";
import { cartItems, carts, confirmations, orderItems, orders, restaurants } from "../db/schema";
import { cleanName, isOpenFor, rulesFor } from "./catalog";
import { loadCart, lockUser, restrictCart, viewCart, voidConfirmations } from "./cart";
import { DomainError } from "./errors";
import { travelMinutes } from "./geo";
import { blockedReason, type Diet } from "./safety";
import { newId, sha256, type User } from "./users";

export const CONFIRMATION_TTL_MS = 5 * 60_000;
export const HIGH_VALUE_LIMIT = 2000;

type Loaded = NonNullable<Awaited<ReturnType<typeof loadCart>>>;

function assertOrderable(user: User, { cart, restaurant, items }: Loaded, now: Date) {
  if (restaurant.city !== user.city) {
    throw new DomainError("NOT_DELIVERABLE", `${restaurant.name} does not deliver to ${user.city}`);
  }
  if (!isOpenFor(user, restaurant, now)) {
    throw new DomainError("RESTAURANT_CLOSED", `${restaurant.name} is closed and cannot take orders`);
  }
  const rules = rulesFor(user, { diet: cart.dietOverride, allergens: cart.extraAllergens });
  for (const { dish } of items) {
    const blocked = blockedReason(dish, rules);
    if (blocked) throw new DomainError(blocked.code, `${dish.name} ${blocked.reason}. Remove it from the cart.`);
  }
}

function fingerprint(user: User, { restaurant, items }: Loaded) {
  const lines = items.map((i) => [i.dish.id, i.quantity, i.dish.price]);
  return sha256(JSON.stringify([restaurant.id, user.address, lines]));
}

const totalOf = ({ items }: Loaded) => items.reduce((sum, i) => sum + i.dish.price * i.quantity, 0);

export async function previewOrder(
  db: Db,
  user: User,
  input: { maxTotal?: number; excludeAllergens?: string[]; diet?: Diet } = {},
  now = new Date(),
) {
  // Saved first, in its own transaction, so restrictions survive a preview that is then refused.
  if (input.excludeAllergens?.length || input.diet || input.maxTotal !== undefined) await restrictCart(db, user, input);
  const id = newId("cnf");
  const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);

  return db.transaction(async (tx) => {
    await lockUser(tx, user.id);
    const loaded = await loadCart(tx, user.id);
    if (!loaded) throw new DomainError("EMPTY_CART", "The cart is empty");
    assertOrderable(user, loaded, now);

    const total = totalOf(loaded);
    const { maxTotal } = loaded.cart;
    if (maxTotal !== null && total > maxTotal) {
      throw new DomainError("OVER_MAX_TOTAL", `Cart total ₹${total} is over the ₹${maxTotal} limit the user asked for`);
    }

    const view = await viewCart(tx, user);
    await voidConfirmations(tx, user.id);
    await tx.insert(confirmations).values({ id, userId: user.id, cartHash: fingerprint(user, loaded), total, expiresAt });

    return {
      confirmation_id: id,
      expires_at: expiresAt.toISOString(),
      restaurant_id: view.restaurant_id!,
      restaurant_name: view.restaurant_name!,
      items: view.items,
      total,
      eta_minutes: view.eta_minutes!,
      delivery_address: user.address,
      warnings: view.warnings,
      requires_high_value_confirmation: total > HIGH_VALUE_LIMIT,
    };
  });
}

export type OrderPreview = Awaited<ReturnType<typeof previewOrder>>;

export async function placeOrder(
  db: Db,
  user: User,
  input: { confirmationId: string; confirmHighValueTotal?: number },
  now = new Date(),
) {
  const orderId = newId("ord");
  await db.transaction(async (tx) => {
    await lockUser(tx, user.id);
    // Claiming the row first makes the id single-use even under concurrent calls; a later throw rolls the claim back.
    const [claimed] = await tx
      .update(confirmations)
      .set({ consumedAt: now })
      .where(
        and(
          eq(confirmations.id, input.confirmationId),
          eq(confirmations.userId, user.id),
          isNull(confirmations.consumedAt),
          gt(confirmations.expiresAt, now),
        ),
      )
      .returning();
    if (!claimed) {
      throw new DomainError(
        "INVALID_CONFIRMATION",
        "This confirmation id is unknown, expired, already used or voided by a cart change. Call preview_order again and ask the user.",
      );
    }
    const loaded = await loadCart(tx, user.id);
    if (!loaded || fingerprint(user, loaded) !== claimed.cartHash) {
      throw new DomainError("CART_CHANGED", "The cart or address changed since the preview. Call preview_order again.");
    }
    assertOrderable(user, loaded, now);
    const total = totalOf(loaded);
    if (total > HIGH_VALUE_LIMIT && input.confirmHighValueTotal !== total) {
      throw new DomainError(
        "HIGH_VALUE_CONFIRMATION_REQUIRED",
        `₹${total} is above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm this amount once more, then call place_order with confirm_high_value_total=${total}.`,
      );
    }

    await tx.insert(orders).values({
      id: orderId,
      userId: user.id,
      restaurantId: loaded.restaurant.id,
      confirmationId: claimed.id,
      total,
      address: user.address,
      prepMinutes: Math.max(...loaded.items.map((i) => i.dish.prepMinutes)),
      travelMinutes: travelMinutes(loaded.restaurant, user),
      placedAt: now,
    });
    await tx.insert(orderItems).values(
      loaded.items.map((i) => ({ orderId, dishId: i.dish.id, name: i.dish.name, price: i.dish.price, quantity: i.quantity })),
    );
    await tx.delete(cartItems).where(eq(cartItems.userId, user.id));
    await tx.delete(carts).where(eq(carts.userId, user.id));
  });
  return trackOrder(db, user, orderId, now);
}

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Real seconds that stand for one simulated minute of cooking or driving. */
const secondsPerMinute = () => Number(process.env.SIM_SECONDS_PER_MINUTE) || 5;

/** The status simulator: an order's lifecycle is a function of time since it was placed. */
export function orderTimeline(order: { placedAt: Date; prepMinutes: number; travelMinutes: number }) {
  const at = (seconds: number) => new Date(order.placedAt.getTime() + seconds * 1000);
  const accepted = 30;
  const preparing = 90;
  const out = preparing + order.prepMinutes * secondsPerMinute();
  const delivered = out + order.travelMinutes * secondsPerMinute();
  return [
    { status: "PLACED" as const, at: order.placedAt },
    { status: "ACCEPTED" as const, at: at(accepted) },
    { status: "PREPARING" as const, at: at(preparing) },
    { status: "OUT_FOR_DELIVERY" as const, at: at(out) },
    { status: "DELIVERED" as const, at: at(delivered) },
  ];
}

async function describeOrder(db: Db, order: typeof orders.$inferSelect, now: Date) {
  const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.id, order.restaurantId));
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(orderItems.dishId);
  const reached = orderTimeline(order).filter((s) => s.at <= (order.cancelledAt ?? now));
  const history: { status: OrderStatus; at: Date }[] = order.cancelledAt
    ? [...reached, { status: "CANCELLED", at: order.cancelledAt }]
    : reached;
  const status = history[history.length - 1]?.status ?? "PLACED";
  const done = status === "DELIVERED" || status === "CANCELLED";
  const elapsed = Math.max(0, (now.getTime() - order.placedAt.getTime()) / 1000 / secondsPerMinute());
  return {
    order_id: order.id,
    status,
    restaurant_name: cleanName(restaurant.name),
    items: items.map((i) => ({ dish_id: i.dishId, name: cleanName(i.name), quantity: i.quantity, unit_price: i.price })),
    total: order.total,
    delivery_address: order.address,
    placed_at: order.placedAt.toISOString(),
    eta_minutes_remaining: done ? 0 : Math.max(1, Math.ceil(order.prepMinutes + order.travelMinutes - elapsed)),
    cancellable: status === "PLACED" || status === "ACCEPTED",
    history: history.map((h) => ({ status: h.status, at: h.at.toISOString() })),
  };
}

export type OrderView = Awaited<ReturnType<typeof describeOrder>>;

async function findOrder(db: Db, userId: string, orderId?: string) {
  const owned = eq(orders.userId, userId);
  const [order] = await db
    .select()
    .from(orders)
    .where(orderId ? and(owned, eq(orders.id, orderId)) : owned)
    .orderBy(desc(orders.placedAt))
    .limit(1);
  if (!order) throw new DomainError("ORDER_NOT_FOUND", orderId ? `No order ${orderId}` : "You have no orders yet", 404);
  return order;
}

/** Without an id, returns the most recent order. */
export async function trackOrder(db: Db, user: User, orderId?: string, now = new Date()): Promise<OrderView> {
  return describeOrder(db, await findOrder(db, user.id, orderId), now);
}

export async function listOrders(db: Db, user: User, now = new Date()): Promise<OrderView[]> {
  const rows = await db.select().from(orders).where(eq(orders.userId, user.id)).orderBy(desc(orders.placedAt)).limit(20);
  return Promise.all(rows.map((o) => describeOrder(db, o, now)));
}

export async function cancelOrder(db: Db, user: User, orderId: string, now = new Date()): Promise<OrderView> {
  const current = await trackOrder(db, user, orderId, now);
  if (!current.cancellable) {
    throw new DomainError("CANNOT_CANCEL", `An order that is ${current.status} can no longer be cancelled`, 409);
  }
  await db.update(orders).set({ cancelledAt: now }).where(and(eq(orders.id, orderId), isNull(orders.cancelledAt)));
  return trackOrder(db, user, orderId, now);
}
