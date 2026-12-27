import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db";
import { orderItems, orders, restaurants } from "../db/schema";

/** What the user orders most, most recent first on ties. */
export async function favouriteDishes(db: Db, userId: string, limit = 3) {
  return db
    .select({
      dish_id: orderItems.dishId,
      name: orderItems.name,
      restaurant_id: restaurants.id,
      restaurant_name: restaurants.name,
      times_ordered: sql<number>`count(*)::int`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(and(eq(orders.userId, userId), isNull(orders.cancelledAt)))
    .groupBy(orderItems.dishId, orderItems.name, restaurants.id, restaurants.name)
    .orderBy(desc(sql`count(*)`), desc(sql`max(${orders.placedAt})`))
    .limit(limit);
}
