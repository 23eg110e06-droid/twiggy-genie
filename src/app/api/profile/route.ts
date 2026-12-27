import { getUser, updateProfile } from "@/domain/users";
import { readBody, userRoute } from "@/server/http";
import { profileSchema } from "@/server/schemas";

export const GET = userRoute(async ({ user }) => user);

export const PUT = userRoute(async ({ db, user, request }) => {
  await updateProfile(db, user.id, await readBody(request, profileSchema));
  return getUser(db, user.id);
});
