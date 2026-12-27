import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "../db";
import { apiTokens, profiles, restaurants, sessions, users } from "../db/schema";
import { DomainError } from "./errors";
import { normalizeCity, type City } from "./geo";
import { normalizeAllergens, type Diet } from "./safety";

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const newId = (prefix: string) => `${prefix}_${randomBytes(18).toString("base64url")}`;

export const DEFAULT_BUDGET = 500;
export const SESSION_DAYS = 7;

export interface User {
  id: string;
  email: string | null;
  name: string;
  isTest: boolean;
  diet: Diet;
  allergens: string[];
  city: City;
  address: string;
  lat: number;
  lng: number;
  budget: number;
}

export interface ProfileInput {
  diet: Diet;
  allergens: string[];
  city: string;
  address?: string;
  lat?: number;
  lng?: number;
  budget?: number;
}

export async function cityCentre(db: Db, city: City): Promise<{ lat: number; lng: number }> {
  const [row] = await db
    .select({ lat: sql<number>`avg(${restaurants.lat})::float`, lng: sql<number>`avg(${restaurants.lng})::float` })
    .from(restaurants)
    .where(eq(restaurants.city, city));
  return row;
}

async function profileRow(db: Db, input: ProfileInput) {
  const city = normalizeCity(input.city);
  if (!city) throw new DomainError("UNKNOWN_CITY", `Twiggy does not deliver in ${input.city}`);
  const located = input.lat !== undefined && input.lng !== undefined;
  const centre = located ? { lat: input.lat!, lng: input.lng! } : await cityCentre(db, city);
  return {
    diet: input.diet,
    allergens: normalizeAllergens(input.allergens),
    city,
    address: input.address?.trim() || `${city} city centre`,
    lat: centre.lat,
    lng: centre.lng,
    budget: input.budget ?? DEFAULT_BUDGET,
  };
}

export async function getUser(db: Db, id: string): Promise<User | null> {
  const [row] = await db.select().from(users).innerJoin(profiles, eq(users.id, profiles.userId)).where(eq(users.id, id));
  if (!row) return null;
  const { diet, allergens, city, address, lat, lng, budget } = row.profiles;
  const { email, name, isTest } = row.users;
  return { id, email, name, isTest, diet, allergens, city: city as City, address, lat, lng, budget };
}

async function createUser(
  db: Db,
  account: { email?: string; passwordHash?: string; name: string; isTest: boolean },
  profile: ProfileInput,
): Promise<string> {
  const id = `usr_${randomUUID()}`;
  const row = await profileRow(db, profile);
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ id, ...account });
    await tx.insert(profiles).values({ userId: id, ...row });
  });
  return id;
}

export async function updateProfile(db: Db, userId: string, input: ProfileInput): Promise<void> {
  await db.update(profiles).set(await profileRow(db, input)).where(eq(profiles.userId, userId));
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scryptAsync(password, salt, 64)).toString("hex")}`;
}

export async function signUp(db: Db, input: { email: string; password: string; name: string; profile: ProfileInput }) {
  const email = input.email.trim().toLowerCase();
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (existing) throw new DomainError("EMAIL_TAKEN", "An account with this email already exists", 409);
  return createUser(
    db,
    { email, passwordHash: await hashPassword(input.password), name: input.name.trim(), isTest: false },
    input.profile,
  );
}

export async function logIn(db: Db, email: string, password: string): Promise<string> {
  const [row] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase()));
  const [salt, expected] = (row?.passwordHash ?? "00:00").split(":");
  const actual = await scryptAsync(password, Buffer.from(salt, "hex"), 64);
  const wanted = Buffer.from(expected, "hex");
  if (!row?.passwordHash || wanted.length !== actual.length || !timingSafeEqual(wanted, actual)) {
    throw new DomainError("BAD_CREDENTIALS", "Wrong email or password", 401);
  }
  return row.id;
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await db.insert(sessions).values({ tokenHash: sha256(token), userId, expiresAt });
  return token;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

export async function userIdForSession(db: Db, token: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, new Date())));
  return row?.userId ?? null;
}

/** MCP bearer tokens. Only the hash is stored, so a token is shown once. */
export async function issueToken(db: Db, userId: string, label: string): Promise<string> {
  const token = newId("tg") + randomBytes(12).toString("base64url");
  await db.insert(apiTokens).values({ tokenHash: sha256(token), userId, label });
  return token;
}

export async function revokeTokens(db: Db, userId: string): Promise<void> {
  await db.delete(apiTokens).where(eq(apiTokens.userId, userId));
}

export async function userIdForToken(db: Db, token: string): Promise<string | null> {
  const [row] = await db.select({ userId: apiTokens.userId }).from(apiTokens).where(eq(apiTokens.tokenHash, sha256(token)));
  return row?.userId ?? null;
}

export async function createTestUser(db: Db, profile: ProfileInput): Promise<{ userId: string; token: string }> {
  const userId = await createUser(db, { name: "Test user", isTest: true }, profile);
  return { userId, token: await issueToken(db, userId, "eval") };
}
