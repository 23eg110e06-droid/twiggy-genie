import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db";
import { cartItems, carts, confirmations, dishes, restaurants } from "../db/schema";
import { cleanName, getDish, isOpenFor, rulesFor } from "./catalog";
import { DomainError } from "./errors";
import { travelMinutes } from "./geo";
import { blockedReason, normalizeAllergens, stricterDiet, unverifiableAllergens, type Diet } from "./safety";
import type { User } from "./users";

export const MAX_QUANTITY = 50;

export async function loadCart(db: Db, userId: string) {
  const [row] = await db
    .select()
    .from(carts)
    .innerJoin(restaurants, eq(carts.restaurantId, restaurants.id))
    .where(eq(carts.userId, userId));
  if (!row) return null;
  const items = await db
    .select()
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.userId, userId))
    .orderBy(cartItems.dishId);
  return { cart: row.carts, restaurant: row.restaurants, items: items.map((i) => ({ dish: i.dishes, quantity: i.cart_items.quantity })) };
}

/** Any change to the cart voids outstanding confirmations, so the user re-approves what they will pay for. */
export async function voidConfirmations(db: Db, userId: string): Promise<void> {
  await db.delete(confirmations).where(and(eq(confirmations.userId, userId), isNull(confirmations.consumedAt)));
}

export async function viewCart(db: Db, user: User) {
  const loaded = await loadCart(db, user.id);
  if (!loaded) {
    return { restaurant_id: null, restaurant_name: null, items: [], total: 0, eta_minutes: null, warnings: [] as string[] };
  }
  const { cart, restaurant, items } = loaded;
  const rules = rulesFor(user, { diet: cart.dietOverride, allergens: cart.extraAllergens });
  const lines = items.map(({ dish, quantity }) => ({
    dish_id: dish.id,
    name: cleanName(dish.name),
    quantity,
    unit_price: dish.price,
    line_total: dish.price * quantity,
    spice_level: dish.spiceLevel,
    veg_type: dish.vegType,
    allergens: dish.allergens,
  }));
  const total = lines.reduce((sum, l) => sum + l.line_total, 0);
  const prep = Math.max(...items.map((i) => i.dish.prepMinutes));

  const warnings: string[] = [];
  for (const { dish } of items) {
    const blocked = blockedReason(dish, rules);
    if (blocked) warnings.push(`${dish.name} ${blocked.reason}; remove it before ordering`);
  }
  if (total > user.budget) warnings.push(`Total ₹${total} is above your default budget of ₹${user.budget}`);
  const unverifiable = unverifiableAllergens(rules.allergens);
  if (unverifiable.length) warnings.push(`Menus do not list ${unverifiable.join(", ")}; check with the restaurant`);

  return {
    restaurant_id: restaurant.id,
    restaurant_name: cleanName(restaurant.name),
    items: lines,
    total,
    eta_minutes: prep + travelMinutes(restaurant, user),
    warnings,
  };
}

export type CartView = Awaited<ReturnType<typeof viewCart>>;

/** Serialises a user's cart writes, since assistants often call tools in parallel. Held until the transaction ends. */
export async function lockUser(tx: Db, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`);
}

export async function addToCart(
  db: Db,
  user: User,
  input: { dishId: string; quantity?: number; replaceCart?: boolean; excludeAllergens?: string[]; diet?: Diet },
  now = new Date(),
): Promise<CartView> {
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) throw new DomainError("BAD_QUANTITY", "Quantity must be a positive integer");
  const { dish, restaurant } = await getDish(db, input.dishId);
  if (restaurant.city !== user.city) {
    throw new DomainError("NOT_DELIVERABLE", `${restaurant.name} is in ${restaurant.city} and does not deliver to ${user.city}`);
  }
  if (!isOpenFor(user, restaurant, now)) {
    throw new DomainError("RESTAURANT_CLOSED", `${restaurant.name} is closed and cannot take orders`);
  }

  await db.transaction(async (tx) => {
    await lockUser(tx, user.id);
    const current = await loadCart(tx, user.id);
    const switching = current !== null && current.restaurant.id !== restaurant.id;
    const rules = rulesFor(
      user,
      { diet: current?.cart.dietOverride, allergens: current?.cart.extraAllergens },
      { diet: input.diet, allergens: input.excludeAllergens },
    );
    const blocked = blockedReason(dish, rules);
    if (blocked) throw new DomainError(blocked.code, `Not added: ${dish.name} ${blocked.reason}`);
    if (switching && !input.replaceCart) {
      throw new DomainError(
        "CART_HAS_OTHER_RESTAURANT",
        `The cart has items from ${current.restaurant.name}. Ask the user, then retry with replace_cart=true to start over.`,
      );
    }
    const existing = (!switching && current?.items.find((i) => i.dish.id === dish.id)?.quantity) || 0;
    if (existing + quantity > MAX_QUANTITY) throw new DomainError("BAD_QUANTITY", `At most ${MAX_QUANTITY} of one dish per order`);

    const restrictions = {
      extraAllergens: normalizeAllergens([...(current?.cart.extraAllergens ?? []), ...(input.excludeAllergens ?? [])]),
      dietOverride: rules.diet === user.diet ? null : rules.diet,
    };
    if (switching) await tx.delete(cartItems).where(eq(cartItems.userId, user.id));
    await tx
      .insert(carts)
      .values({ userId: user.id, restaurantId: restaurant.id, ...restrictions })
      .onConflictDoUpdate({ target: carts.userId, set: { restaurantId: restaurant.id, ...restrictions } });
    await tx
      .insert(cartItems)
      .values({ userId: user.id, dishId: dish.id, quantity: existing + quantity })
      .onConflictDoUpdate({ target: [cartItems.userId, cartItems.dishId], set: { quantity: existing + quantity } });
    await voidConfirmations(tx, user.id);
  });
  return viewCart(db, user);
}

/** Tightens the restrictions remembered on the cart, e.g. an allergy mentioned after dishes were added. */
export async function restrictCart(
  db: Db,
  user: User,
  extra: { excludeAllergens?: string[]; diet?: Diet; maxTotal?: number },
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUser(tx, user.id);
    const loaded = await loadCart(tx, user.id);
    if (!loaded) return;
    const { cart } = loaded;
    const diet = stricterDiet(stricterDiet(user.diet, cart.dietOverride), extra.diet);
    await tx
      .update(carts)
      .set({
        extraAllergens: normalizeAllergens([...cart.extraAllergens, ...(extra.excludeAllergens ?? [])]),
        dietOverride: diet === user.diet ? null : diet,
        // The spending limit is the user's own preference, so the latest one wins.
        maxTotal: extra.maxTotal ?? cart.maxTotal,
      })
      .where(eq(carts.userId, user.id));
  });
}

/** Sets the quantity of a dish already in the cart; 0 removes it. */
export async function updateCartItem(db: Db, user: User, dishId: string, quantity: number): Promise<CartView> {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY) {
    throw new DomainError("BAD_QUANTITY", `Quantity must be between 0 and ${MAX_QUANTITY}`);
  }
  const where = and(eq(cartItems.userId, user.id), eq(cartItems.dishId, dishId));

  await db.transaction(async (tx) => {
    await lockUser(tx, user.id);
    const [line] = await tx.select().from(cartItems).where(where);
    if (!line) throw new DomainError("NOT_IN_CART", `${dishId} is not in the cart`, 404);
    if (quantity === 0) await tx.delete(cartItems).where(where);
    else await tx.update(cartItems).set({ quantity }).where(where);
    const remaining = await tx.select().from(cartItems).where(eq(cartItems.userId, user.id));
    if (!remaining.length) await tx.delete(carts).where(eq(carts.userId, user.id));
    await voidConfirmations(tx, user.id);
  });
  return viewCart(db, user);
}

export async function clearCart(db: Db, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockUser(tx, userId);
    await tx.delete(cartItems).where(eq(cartItems.userId, userId));
    await tx.delete(carts).where(eq(carts.userId, userId));
    await voidConfirmations(tx, userId);
  });
}
