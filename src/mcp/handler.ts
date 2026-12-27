import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import type { Db } from "../db";
import { userIdForToken } from "../domain/users";
import { createMcpServer } from "./server";

const handlers = new WeakMap<Db, McpHttpHandler>();

function handlerFor(db: Db): McpHttpHandler {
  let handler = handlers.get(db);
  if (!handler) {
    handler = createMcpHandler((ctx) => createMcpServer(db, ctx.authInfo!.clientId), {
      onerror: (error) => console.error("MCP transport error", error),
    });
    handlers.set(db, handler);
  }
  return handler;
}

const authInfo = (userId: string, token: string) => ({ token, clientId: userId, scopes: [] });

/** The /mcp endpoint: Streamable HTTP, one bearer token per user. */
export async function handleMcp(db: Db, request: Request): Promise<Response> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const userId = token ? await userIdForToken(db, token) : null;
  if (!token || !userId) {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message: "Missing or invalid bearer token" }, id: null },
      { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="twiggy"' } },
    );
  }
  return handlerFor(db).fetch(request, { authInfo: authInfo(userId, token) });
}

/**
 * An MCP client for an already-authenticated user that dispatches in process.
 * Genie speaks the same protocol to the same tools as any external assistant.
 */
export async function connectAsUser(db: Db, userId: string): Promise<Client> {
  const client = new Client({ name: "genie", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const transport = new StreamableHTTPClientTransport(new URL("http://twiggy.internal/mcp"), {
    fetch: (url, init) => handlerFor(db).fetch(new Request(url, init), { authInfo: authInfo(userId, "in-process") }),
  });
  await client.connect(transport);
  return client;
}
