import { getDb } from "@/db";
import { handleMcp } from "@/mcp/handler";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const handle = async (request: Request) => handleMcp(await getDb(), request);

export { handle as GET, handle as POST, handle as DELETE };
