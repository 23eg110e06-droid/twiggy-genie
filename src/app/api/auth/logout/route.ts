import { cookies } from "next/headers";
import { getDb } from "@/db";
import { deleteSession } from "@/domain/users";
import { SESSION_COOKIE, userRoute } from "@/server/http";

export const POST = userRoute(async () => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await deleteSession(await getDb(), token);
  jar.delete(SESSION_COOKIE);
  return { ok: true };
});
