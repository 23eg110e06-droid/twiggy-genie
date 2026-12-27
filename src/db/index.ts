import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const migrationsFolder = () => path.join(/* turbopackIgnore: true */ process.cwd(), "drizzle");

export async function seed(db: Db): Promise<void> {
  const load = (file: string) =>
    JSON.parse(readFileSync(path.join(/* turbopackIgnore: true */ process.cwd(), "data", file), "utf8"));
  const restaurants = (load("restaurants.json") as Record<string, never>[]).map((r) => ({
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    description: r.description,
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    openHours: r.open_hours,
    isOpen: r.is_open,
    priceBand: r.price_band,
  }));
  const dishes = (load("dishes.json") as Record<string, never>[]).map((d) => ({
    id: d.id,
    restaurantId: d.restaurant_id,
    name: d.name,
    vegType: d.veg_type,
    jainFriendly: d.jain_friendly,
    spiceLevel: d.spice_level,
    allergens: d.allergens,
    price: d.price,
    prepMinutes: d.prep_minutes,
    rating: d.rating,
  }));

  await db.transaction(async (tx) => {
    await tx.insert(schema.restaurants).values(restaurants).onConflictDoNothing();
    for (let i = 0; i < dishes.length; i += 500) {
      await tx.insert(schema.dishes).values(dishes.slice(i, i + 500)).onConflictDoNothing();
    }
  });
}

async function seedIfEmpty(db: Db): Promise<void> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.dishes);
  if (row.n === 0) await seed(db);
}

/**
 * Uses DATABASE_URL when set; otherwise an embedded Postgres (PGlite) that is
 * migrated and seeded on first use. Pass "memory://" for a throwaway database.
 */
export async function createDb(configured = process.env.DATABASE_URL): Promise<Db> {
  // Serverless hosts have no writable project folder, so without a database each instance keeps its own in memory.
  const url = configured || (process.env.VERCEL ? "memory://" : undefined);
  if (url && url !== "memory://") {
    const client = postgres(url, { max: Number(process.env.DATABASE_POOL_SIZE) || 5, prepare: false });
    return drizzlePostgres(client, { schema }) as unknown as Db;
  }
  let dataDir: string | undefined;
  if (url !== "memory://") {
    dataDir = path.resolve(/* turbopackIgnore: true */ process.cwd(), process.env.PGLITE_DIR ?? ".data/pg");
    await mkdir(path.dirname(dataDir), { recursive: true });
  }
  const db = drizzlePglite(new PGlite(dataDir), { schema });
  await migratePglite(db, { migrationsFolder: migrationsFolder() });
  await seedIfEmpty(db as unknown as Db);
  return db as unknown as Db;
}

/** Applies migrations and seed data to a hosted Postgres. */
export async function setupPostgres(url: string): Promise<void> {
  const client = postgres(url, { max: 1, prepare: false });
  const db = drizzlePostgres(client, { schema });
  await migratePostgres(db, { migrationsFolder: migrationsFolder() });
  await seedIfEmpty(db as unknown as Db);
  await client.end();
}

const globalDb = globalThis as unknown as { twiggyDb?: Promise<Db> };

export function getDb(): Promise<Db> {
  globalDb.twiggyDb ??= createDb().catch((error) => {
    globalDb.twiggyDb = undefined;
    throw error;
  });
  return globalDb.twiggyDb;
}
