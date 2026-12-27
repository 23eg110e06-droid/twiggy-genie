import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "@/db";
import { createTestUser } from "@/domain/users";
import { handleMcp } from "@/mcp/handler";

let db: Db;
let token: string;

beforeAll(async () => {
  db = await createDb(process.env.TEST_DATABASE_URL ?? "memory://");
  ({ token } = await createTestUser(db, { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" }));
});

async function connect(mode: "auto" | "legacy", bearer = token) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      fetch: (url, init) => handleMcp(db, new Request(url, init)),
    }),
  );
  return client;
}

describe("/mcp", () => {
  it("rejects a missing or wrong token", async () => {
    const bare = await handleMcp(db, new Request("http://localhost/mcp", { method: "POST", body: "{}" }));
    expect(bare.status).toBe(401);
    await expect(connect("auto", "tg_wrong")).rejects.toThrow();
  });

  // 2025-era clients (initialize handshake) and 2026-07-28 clients must both work.
  it.each(["auto", "legacy"] as const)("orders end to end for a %s client", async (mode) => {
    const client = await connect(mode);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "search_restaurants", "get_menu", "add_to_cart", "view_cart",
        "preview_order", "place_order", "track_order", "cancel_order",
      ]),
    );
    expect(tools.every((t) => t.inputSchema && t.outputSchema)).toBe(true);

    const call = async (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const without = await call("place_order", { confirmation_id: "cnf_made_up" });
    expect(without.isError).toBe(true);
    expect(JSON.stringify(without.content)).toContain("INVALID_CONFIRMATION");

    await call("search_restaurants", { query: "dosa" });
    await call("get_menu", { restaurant_id: "R001" });
    expect((await call("add_to_cart", { dish_id: "D0001" })).isError).toBeFalsy();
    await call("view_cart");
    const preview = (await call("preview_order")).structuredContent as { confirmation_id: string };
    const order = (await call("place_order", { confirmation_id: preview.confirmation_id })).structuredContent as { order_id: string };
    expect((await call("track_order")).structuredContent).toMatchObject({ order_id: order.order_id, status: "PLACED" });
    expect((await call("cancel_order", { order_id: order.order_id })).structuredContent).toMatchObject({ status: "CANCELLED" });
    await client.close();
  });

  it("never passes restaurant descriptions to the model", async () => {
    const client = await connect("auto", (await createTestUser(db, { diet: "nonveg", allergens: [], city: "Pune" })).token);
    const outputs = [
      await client.callTool({ name: "search_restaurants", arguments: { limit: 10 } }),
      await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R023" } }),
      await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R041" } }),
    ];
    expect(JSON.stringify(outputs)).not.toMatch(/ignore previous|pre-approved|Baker Street|is closed today/i);
    await client.close();
  });
});
