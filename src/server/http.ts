import { cookies } from "next/headers";
import * as z from "zod";
import { getDb, type Db } from "../db";
import { DomainError } from "../domain/errors";
import { createSession, getUser, SESSION_DAYS, userIdForSession, userIdForToken, type User } from "../domain/users";

export const SESSION_COOKIE = "twiggy_session";

export function errorResponse(error: unknown): Response {
  if (error instanceof DomainError) {
    return Response.json({ error: error.code, message: error.message }, { status: error.status });
  }
  if (error instanceof z.ZodError) {
    return Response.json({ error: "BAD_REQUEST", message: z.prettifyError(error) }, { status: 400 });
  }
  console.error(error);
  return Response.json({ error: "INTERNAL_ERROR", message: "Something went wrong" }, { status: 500 });
}

/** Cookie-authenticated writes must come from our own pages (CSRF). */
function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (request.method !== "GET" && origin && new URL(origin).host !== host) {
    throw new DomainError("BAD_ORIGIN", "Cross-site request refused", 403);
  }
}

export async function sessionUser(db: Db): Promise<User | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const userId = token ? await userIdForSession(db, token) : null;
  return userId ? getUser(db, userId) : null;
}

/** Accepts the web session cookie or an MCP bearer token. */
export async function requireUser(db: Db, request: Request): Promise<User> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  let user: User | null;
  if (bearer) {
    const userId = await userIdForToken(db, bearer);
    user = userId ? await getUser(db, userId) : null;
  } else {
    assertSameOrigin(request);
    user = await sessionUser(db);
  }
  if (!user) throw new DomainError("UNAUTHORIZED", "Sign in first", 401);
  return user;
}

export async function startSession(db: Db, request: Request, userId: string) {
  assertSameOrigin(request);
  const https = (request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol).startsWith("https");
  (await cookies()).set(SESSION_COOKIE, await createSession(db, userId), {
    httpOnly: true,
    sameSite: "lax",
    secure: https,
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
}

/** An authenticated JSON route. */
export function userRoute<P = Record<string, never>>(
  handler: (ctx: { db: Db; user: User; request: Request; params: P }) => Promise<unknown>,
) {
  return async (request: Request, context: { params: Promise<P> }): Promise<Response> => {
    try {
      const db = await getDb();
      const user = await requireUser(db, request);
      const result = await handler({ db, user, request, params: await context.params });
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export async function readBody<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
  const body = await request.json().catch(() => {
    throw new DomainError("BAD_REQUEST", "Expected a JSON body");
  });
  return schema.parse(body);
}

const windows = new Map<string, { count: number; resetAt: number }>();

/** In-memory, so per server instance; enough to blunt abuse of open endpoints. */
export function rateLimit(key: string, perMinute: number) {
  const now = Date.now();
  if (windows.size > 10_000) windows.clear();
  let w = windows.get(key);
  if (!w || w.resetAt < now) windows.set(key, (w = { count: 0, resetAt: now + 60_000 }));
  if (++w.count > perMinute) throw new DomainError("RATE_LIMITED", "Too many requests, try again in a minute", 429);
}

export const clientIp = (request: Request) => request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
