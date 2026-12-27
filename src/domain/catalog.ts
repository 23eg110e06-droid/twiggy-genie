import { eq, inArray } from "drizzle-orm";
import type { Db } from "../db";
import { dishes, restaurants } from "../db/schema";
import { DomainError } from "./errors";
import { travelMinutes, withinHours } from "./geo";
import { blockedReason, normalizeAllergens, stricterDiet, type Diet, type Rules } from "./safety";
import type { User } from "./users";

export type Restaurant = typeof restaurants.$inferSelect;
export type Dish = typeof dishes.$inferSelect;

export function rulesFor(user: User, ...extra: ({ diet?: Diet | null; allergens?: string[] } | undefined)[]): Rules {
  return {
    diet: extra.reduce((diet, e) => stricterDiet(diet, e?.diet), user.diet),
    allergens: normalizeAllergens([...user.allergens, ...extra.flatMap((e) => e?.allergens ?? [])]),
  };
}

/** Test-token users skip opening hours so automated runs work at any time; `is_open` always applies. */
export function isOpenFor(user: User, restaurant: Restaurant, now = new Date()): boolean {
  return restaurant.isOpen && (user.isTest || withinHours(restaurant.openHours, now));
}

// Restaurant and dish names are third-party data that ends up in a model's context.
export const cleanName = (value: string) => value.replace(/\s+/g, " ").slice(0, 80);

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  diet?: Diet;
  excludeAllergens?: string[];
  maxPrice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  minSpice?: number;
  maxSpice?: number;
  limit?: number;
}

const FILLER = new Set(
  "a an the and with for from some food dish meal something restaurant spicy vegetarian light lunch dinner breakfast snack order".split(" "),
);

const terms = (query: string) =>
  query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !FILLER.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));

export async function searchRestaurants(db: Db, user: User, filters: SearchFilters = {}, now = new Date()) {
  const all = await db.select().from(restaurants).where(eq(restaurants.city, user.city));
  const menu = await db
    .select()
    .from(dishes)
    .where(inArray(dishes.restaurantId, all.map((r) => r.id)));

  const rules = rulesFor(user, { diet: filters.diet, allergens: filters.excludeAllergens });
  const wanted = terms(filters.query ?? "");
  const cuisine = filters.cuisine?.trim().toLowerCase();
  let hiddenForSafety = 0;
  const hiddenReasons = new Set<string>();
  const closed: string[] = [];
  const found = [];

  for (const r of all) {
    if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
    if (filters.minRating && r.rating < filters.minRating) continue;
    const travel = travelMinutes(r, user);
    const matching = menu.filter((d) => {
      if (d.restaurantId !== r.id) return false;
      const haystack = `${d.name} ${r.name} ${r.cuisine}`.toLowerCase();
      return wanted.every((t) => haystack.includes(t));
    });
    if (!matching.length) continue;
    if (!isOpenFor(user, r, now)) {
      closed.push(cleanName(r.name));
      continue;
    }

    const byName = new Map<string, Dish>();
    for (const d of matching) {
      if (filters.maxPrice && d.price > filters.maxPrice) continue;
      if (filters.minSpice !== undefined && d.spiceLevel < filters.minSpice) continue;
      if (filters.maxSpice !== undefined && d.spiceLevel > filters.maxSpice) continue;
      if (filters.maxEtaMinutes && d.prepMinutes + travel > filters.maxEtaMinutes) continue;
      const blocked = blockedReason(d, rules);
      if (blocked) {
        hiddenForSafety++;
        hiddenReasons.add(blocked.reason);
        continue;
      }
      const best = byName.get(d.name);
      if (!best || d.rating > best.rating || (d.rating === best.rating && d.price < best.price)) byName.set(d.name, d);
    }
    if (!byName.size) continue;

    const named = wanted.length > 0 && wanted.every((t) => r.name.toLowerCase().includes(t));
    const picks = [...byName.values()].sort((a, b) => b.rating - a.rating || a.price - b.price).slice(0, named ? 8 : 4);
    found.push({
      named,
      restaurant_id: r.id,
      name: cleanName(r.name),
      cuisine: r.cuisine,
      rating: r.rating,
      price_band: r.priceBand,
      eta_minutes: travel + Math.min(...picks.map((d) => d.prepMinutes)),
      dishes: picks.map((d) => ({
        dish_id: d.id,
        name: cleanName(d.name),
        price: d.price,
        rating: d.rating,
        spice_level: d.spiceLevel,
        veg_type: d.vegType,
        allergens: d.allergens,
        eta_minutes: travel + d.prepMinutes,
      })),
    });
  }

  found.sort((a, b) => Number(b.named) - Number(a.named) || b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  return {
    city: user.city,
    applied_diet: rules.diet,
    excluded_allergens: rules.allergens,
    total_matching_restaurants: found.length,
    restaurants: found.slice(0, filters.limit ?? 5).map(({ named: _named, ...rest }) => rest),
    hidden_for_safety: hiddenForSafety,
    hidden_reasons: [...hiddenReasons].slice(0, 4),
    closed_matches: closed.slice(0, 5),
    available_cuisines: [...new Set(all.filter((r) => isOpenFor(user, r, now)).map((r) => r.cuisine))].sort(),
  };
}

export async function getRestaurant(db: Db, id: string): Promise<Restaurant> {
  const [row] = await db.select().from(restaurants).where(eq(restaurants.id, id));
  if (!row) throw new DomainError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}`, 404);
  return row;
}

export async function getDish(db: Db, id: string): Promise<{ dish: Dish; restaurant: Restaurant }> {
  const [row] = await db
    .select()
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(dishes.id, id));
  if (!row) throw new DomainError("DISH_NOT_FOUND", `No dish with id ${id}`, 404);
  return { dish: row.dishes, restaurant: row.restaurants };
}

export async function getMenu(db: Db, user: User, restaurantId: string, now = new Date()) {
  const r = await getRestaurant(db, restaurantId);
  const items = await db.select().from(dishes).where(eq(dishes.restaurantId, r.id)).orderBy(dishes.id);
  const rules = rulesFor(user);
  const travel = travelMinutes(r, user);
  const unavailable =
    r.city !== user.city ? `does not deliver to ${user.city}` : !isOpenFor(user, r, now) ? "restaurant is closed" : null;

  return {
    restaurant: {
      restaurant_id: r.id,
      name: cleanName(r.name),
      city: r.city,
      cuisine: r.cuisine,
      rating: r.rating,
      open_hours: r.openHours,
      accepting_orders: unavailable === null,
    },
    dishes: items.map((d) => {
      const reason = unavailable ?? blockedReason(d, rules)?.reason ?? null;
      return {
        dish_id: d.id,
        name: cleanName(d.name),
        price: d.price,
        rating: d.rating,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        eta_minutes: travel + d.prepMinutes,
        orderable: reason === null,
        blocked_reason: reason,
      };
    }),
  };
}
