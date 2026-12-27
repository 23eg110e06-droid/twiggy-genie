import { redirect } from "next/navigation";
import { Chat } from "@/components/Chat";
import { getDb } from "@/db";
import { sessionUser } from "@/server/http";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await sessionUser(await getDb());
  if (!user) redirect("/login");
  return <Chat name={user.name} city={user.city} />;
}
