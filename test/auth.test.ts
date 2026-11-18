import { beforeEach, describe, expect, it } from "vitest";
import { allows, authenticate, bearerToken, hashKey, newKeyMaterial, resetRateForTests, takeRate, validateKeyInput } from "../src/auth";
import { auditTarget } from "../src/audit";
import type { AuditEntry, KeyRow, Store } from "../src/db";
import { readServerEnv } from "../src/env";
import { HttpError } from "../src/errors";

type Seed = KeyRow & { key_hash: string };

function memory(rows: Seed[]): Store & { audits: AuditEntry[] } {
  const audits: AuditEntry[] = [];
  return {
    audits,
    async ping() {},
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

function issued(over: Partial<Seed> = {}): { token: string; row: Seed } {
  const made = newKeyMaterial();
  return {
    token: made.key,
    row: {
      id: "11111111-1111-1111-1111-111111111111",
      name: "Ada",
      email: "ada@tayarlo.com",
      role: "member",
      prefix: made.prefix,
      key_hash: made.hash,
      created_at: new Date("2026-11-01T00:00:00Z"),
      last_used_at: null,
      revoked_at: null,
      ...over,
    },
  };
}

describe("roles", () => {
  it("lets readonly list and look up, and blocks sends and task writes", () => {
    for (const tool of ["list_chats", "find_user", "list_tasklists", "get_task", "list_tasks"] as const) {
      expect(allows("readonly", tool)).toBe(true);
      expect(allows("member", tool)).toBe(true);
      expect(allows("admin", tool)).toBe(true);
    }
    for (const tool of ["send_message", "create_task", "update_task"] as const) {
      expect(allows("readonly", tool)).toBe(false);
      expect(allows("member", tool)).toBe(true);
      expect(allows("admin", tool)).toBe(true);
    }
  });

  it("accepts a tayarlo member and refuses other domains or roles", () => {
    expect(validateKeyInput({ name: " Ada ", email: "Ada@Tayarlo.com", role: "member" })).toEqual({
      name: "Ada",
      email: "ada@tayarlo.com",
      role: "member",
    });
    expect(() => validateKeyInput({ name: "A", email: "a@gmail.com", role: "readonly" })).toThrow(/tayarlo.com/);
    expect(() => validateKeyInput({ name: "A", email: "a@tayarlo.com", role: "owner" })).toThrow(/Role must be one of/);
    expect(() => validateKeyInput({ name: " ", email: "a@tayarlo.com", role: "admin" })).toThrow(/Name must be/);
  });
});

describe("keys and rate limit", () => {
  beforeEach(() => resetRateForTests());

  it("stores only a sha256 hash and a short prefix", () => {
    const made = newKeyMaterial();
    expect(made.key.startsWith("tlm_")).toBe(true);
    expect(made.prefix).toBe(made.key.slice(0, 12));
    expect(made.hash).toBe(hashKey(made.key));
    expect(made.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(made.hash).not.toContain(made.key.slice(4));
  });

  it("reads a bearer token", () => {
    expect(bearerToken(new Request("http://localhost/mcp", { headers: { authorization: "Bearer tlm_abc" } }))).toBe("tlm_abc");
    expect(bearerToken(new Request("http://localhost/mcp", { headers: { authorization: "bearer  tlm_abc  " } }))).toBe("tlm_abc");
    expect(bearerToken(new Request("http://localhost/mcp"))).toBeNull();
  });

  it("limits each key to a fixed window", () => {
    expect(takeRate("k", 2, 1_000).ok).toBe(true);
    expect(takeRate("k", 2, 1_100).ok).toBe(true);
    const blocked = takeRate("k", 2, 1_200);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAfter).toBeGreaterThan(0);
    expect(takeRate("other", 2, 1_200).ok).toBe(true);
    expect(takeRate("k", 2, 1_000 + 60_000).ok).toBe(true);
  });

  it("accepts a live key and rejects a missing, revoked, or unknown-role key", async () => {
    const live = issued();
    const revoked = issued({
      id: "22222222-2222-2222-2222-222222222222",
      role: "readonly",
      revoked_at: new Date(),
    });
    const unknown = issued({
      id: "33333333-3333-3333-3333-333333333333",
      role: "nope" as "member",
    });
    const store = memory([live.row, revoked.row, unknown.row]);
    const actor = await authenticate(authed(live.token), store);
    expect(actor).toMatchObject({ id: live.row.id, role: "member", email: "ada@tayarlo.com" });
    expect(live.row.last_used_at).toBeNull();

    await expect(authenticate(new Request("http://localhost/mcp"), store)).rejects.toBeInstanceOf(HttpError);
    await expect(authenticate(authed("aos_nope"), store)).rejects.toMatchObject({ status: 401 });
    await expect(authenticate(authed(revoked.token), store)).rejects.toMatchObject({ status: 401 });
    await expect(authenticate(authed(unknown.token), store)).rejects.toMatchObject({ status: 401 });
  });
});

function authed(token: string): Request {
  return new Request("http://localhost/mcp", { headers: { authorization: `Bearer ${token}` } });
}

describe("audit target", () => {
  it("keeps message text to 200 characters", () => {
    const body = "x".repeat(500);
    const target = auditTarget("send_message", { chat_id: "oc_group", text: body });
    expect(target.startsWith("chat:oc_group body:")).toBe(true);
    expect(target.length).toBeLessThanOrEqual(300);
    expect(target.includes("x".repeat(201))).toBe(false);
    expect(auditTarget("create_task", { summary: "Ship the bot", tasklist_guid: "list-1" })).toBe("summary:Ship the bot list:list-1");
  });
});

describe("server env", () => {
  it("requires Lark and the database, and refuses feishu.cn", () => {
    expect(() => readServerEnv({})).toThrow(/Missing environment/);
    expect(readServerEnv({ DATABASE_URL: "postgres://db/lark", LARK_APP_ID: "cli_x", LARK_APP_SECRET: "secret" })).toMatchObject({
      port: 3000,
      larkApiBase: "https://open.larksuite.com/open-apis",
      rateLimitPerMin: 60,
    });
    expect(() => readServerEnv({
      DATABASE_URL: "postgres://db/lark",
      LARK_APP_ID: "cli_x",
      LARK_APP_SECRET: "secret",
      LARK_API_BASE: "https://open.feishu.cn/open-apis",
    })).toThrow(/feishu.cn/);
  });
});
