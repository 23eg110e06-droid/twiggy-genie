import * as z from "zod";
import { getDb } from "@/db";
import { logIn } from "@/domain/users";
import { clientIp, errorResponse, rateLimit, readBody, startSession } from "@/server/http";

const body = z.object({ email: z.string().max(200), password: z.string().max(200) });

export async function POST(request: Request) {
  try {
    rateLimit(`login:${clientIp(request)}`, 10);
    const db = await getDb();
    const { email, password } = await readBody(request, body);
    await startSession(db, request, await logIn(db, email, password));
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
