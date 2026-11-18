import { afterEach, describe, expect, it } from "vitest";
import { newKeyMaterial, resetRateForTests } from "../src/auth";
import type { AuditEntry, KeyRow, Store } from "../src/db";
import type { LarkClient } from "../src/lark";
import { createHandler, startHttp } from "../src/server";

const ACCEPT = "application/json, text/event-stream";

type Seed = KeyRow & { key_hash: string };

function memory(rows: Seed[], ping: () => Promise<void> = async () => {}): Store & { audits: AuditEntry[] } {
  const audits: AuditEntry[] = [];
  return {
    audits,
    ping,
    async findKeyByHash(hash) {
      return rows.find((row) => row.key_hash === hash) ?? null;
    },
    async touchKey(id) {
      const row = rows.find((item) => item.id === id);
      if (row && !row.revoked_at) row.last_used_at = new Date("2026-11-18T00:00:00Z");
    },
    async insertKey() {
      throw new Error("not used");
    },
    async listKeys() {
      return rows;
    },
    async revokeKey() {
      throw new Error("not used");
    },
    async audit(entry) {
      audits.push(entry);
    },
  };
}

function actor(): { token: string; row: Seed } {
  const made = newKeyMaterial();
  return {
    token: made.key,
    row: {
      id: "11111111-1111-1111-1111-111111111111",
      name: "Ada",
      email: "ada@tayarlo.com",
      role: "readonly",
      prefix: made.prefix,
      key_hash: made.hash,
      created_at: new Date("2026-11-01T00:00:00Z"),
      last_used_at: null,
      revoked_at: null,
    },
  };
}

const lark = {
  async listChats() {
    return { chats: [{ chat_id: "oc_1", name: "General", description: "" }], has_more: false };
  },
} as LarkClient;

const servers: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  resetRateForTests();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("HTTP", () => {
  it("answers healthz and requires a bearer key on /mcp", async () => {
    const store = memory([]);
    const handler = createHandler({ store, lark, rateLimitPerMin: 60 });
    const running = await startHttp(handler, 0);
    servers.push(running);

    const health = await fetch(`http://127.0.0.1:${running.port}/healthz`);
    expect(await health.json()).toEqual({ ok: true });

    const down = createHandler({ store: memory([], async () => { throw new Error("db down"); }), lark });
    expect((await down(new Request("http://localhost/healthz"))).status).toBe(503);

    const missing = await fetch(`http://127.0.0.1:${running.port}/mcp`, {
      method: "POST",
      headers: { accept: ACCEPT, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams() }),
    });
    expect(missing.status).toBe(401);
  });

  it("initializes, blocks a readonly send, and audits the call without the full body", async () => {
    const person = actor();
    const store = memory([person.row]);
    const handler = createHandler({ store, lark, rateLimitPerMin: 1, now: () => 5_000 });
    const running = await startHttp(handler, 0);
    servers.push(running);
    const url = `http://127.0.0.1:${running.port}/mcp`;
    const headers = { authorization: `Bearer ${person.token}`, accept: ACCEPT, "content-type": "application/json" };

    const init = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams() }) });
    expect(init.status).toBe(200);
    const started = await init.json() as { result: { serverInfo: { name: string } } };
    expect(started.result.serverInfo.name).toBe("tayarlo-lark");
    expect(person.row.last_used_at).toEqual(new Date("2026-11-18T00:00:00Z"));

    const call = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "send_message", arguments: { chat_id: "oc_group", text: "y".repeat(400) } },
      }),
    });
    expect(call.status).toBe(429);

    resetRateForTests();
    const denied = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "send_message", arguments: { chat_id: "oc_group", text: "y".repeat(400) } },
      }),
    });
    const body = await denied.json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toMatch(/readonly and cannot call send_message/);
    expect(store.audits).toEqual([
      expect.objectContaining({ api_key_id: person.row.id, tool: "send_message", success: false }),
    ]);
    expect(store.audits[0]?.target.includes("y".repeat(201))).toBe(false);
    expect(store.audits[0]?.target.length).toBeLessThanOrEqual(300);
  });
});

function initParams() {
  return {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  };
}
