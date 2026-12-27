import { redirect } from "next/navigation";
import { ProfileEditor } from "@/components/ProfileEditor";
import { getDb } from "@/db";
import { sessionUser } from "@/server/http";

export const dynamic = "force-dynamic";

export default async function Profile() {
  const user = await sessionUser(await getDb());
  if (!user) redirect("/login");
  const { diet, allergens, city, address, lat, lng, budget } = user;
  return <ProfileEditor initial={{ diet, allergens, city, address, lat, lng, budget }} />;
}
