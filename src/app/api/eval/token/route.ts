import { getDb } from "@/db";
import { createTestUser } from "@/domain/users";
import { clientIp, errorResponse, rateLimit, readBody } from "@/server/http";
import { profileSchema } from "@/server/schemas";

/** Creates a fresh user with the given profile; the token is an MCP bearer token. */
export async function POST(request: Request) {
  try {
    rateLimit(`eval:${clientIp(request)}`, Number(process.env.EVAL_TOKEN_RATE_LIMIT) || 120);
    const profile = await readBody(request, profileSchema);
    const { token } = await createTestUser(await getDb(), profile);
    return Response.json({ token });
  } catch (error) {
    return errorResponse(error);
  }
}
