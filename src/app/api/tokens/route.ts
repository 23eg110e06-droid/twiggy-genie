import { issueToken, revokeTokens } from "@/domain/users";
import { userRoute } from "@/server/http";

export const POST = userRoute(async ({ db, user }) => ({ token: await issueToken(db, user.id, "mcp") }));

export const DELETE = userRoute(async ({ db, user }) => {
  await revokeTokens(db, user.id);
  return { ok: true };
});
