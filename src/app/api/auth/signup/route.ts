import * as z from "zod";
import { getDb } from "@/db";
import { signUp } from "@/domain/users";
import { clientIp, errorResponse, rateLimit, readBody, startSession } from "@/server/http";
import { profileSchema } from "@/server/schemas";

const body = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200),
  password: z.string().min(8, "Use at least 8 characters").max(200),
  profile: profileSchema,
});

export async function POST(request: Request) {
  try {
    rateLimit(`signup:${clientIp(request)}`, 10);
    const db = await getDb();
    await startSession(db, request, await signUp(db, await readBody(request, body)));
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
