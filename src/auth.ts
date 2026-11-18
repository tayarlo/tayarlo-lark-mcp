import { createHash, randomBytes } from "node:crypto";
import { HttpError } from "./errors";
import type { KeyRow, Store } from "./db";

export const ROLES = ["admin", "member", "readonly"] as const;
export type Role = (typeof ROLES)[number];

export const READ_TOOLS = ["list_chats", "find_user", "list_tasklists", "get_task", "list_tasks"] as const;
export const WRITE_TOOLS = ["send_message", "create_task", "update_task"] as const;
export const TOOLS = [...READ_TOOLS, ...WRITE_TOOLS] as const;
export type ToolName = (typeof TOOLS)[number];

export type Actor = { id: string; name: string; email: string; role: Role; prefix: string };

const READ = new Set<string>(READ_TOOLS);

export function isRole(role: string): role is Role {
  return (ROLES as readonly string[]).includes(role);
}

export function isTool(name: string): name is ToolName {
  return (TOOLS as readonly string[]).includes(name);
}

/** readonly is list/get/find. member and admin may also send and create or update tasks. */
export function allows(role: Role, tool: ToolName): boolean {
  if (READ.has(tool)) return true;
  return role === "admin" || role === "member";
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function newKeyMaterial(): { key: string; hash: string; prefix: string } {
  const key = `tlm_${randomBytes(32).toString("hex")}`;
  return { key, hash: hashKey(key), prefix: key.slice(0, 12) };
}

export function emailDomain(env: NodeJS.ProcessEnv = process.env): string {
  const domain = (env.ALLOWED_EMAIL_DOMAIN ?? "tayarlo.com").trim().toLowerCase();
  return domain || "tayarlo.com";
}

export function validateKeyInput(
  input: { name: string; email: string; role: string },
  env: NodeJS.ProcessEnv = process.env,
): { name: string; email: string; role: Role } {
  const name = input.name.replace(/\0/g, "").trim();
  if ([...name].length < 1 || [...name].length > 80) throw new Error("Name must be 1-80 characters.");
  const email = input.email.trim().toLowerCase();
  const domain = emailDomain(env);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !email.endsWith(`@${domain}`)) {
    throw new Error(`Email must be a ${domain} address.`);
  }
  if (!isRole(input.role)) throw new Error(`Role must be one of: ${ROLES.join(", ")}.`);
  return { name, email, role: input.role };
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

// ponytail: one process-local fixed window. A second replica has its own window;
// move the counters into Postgres if this service is ever scaled past one instance.
const WINDOW_MS = 60_000;
type Slot = { count: number; resetAt: number };
const buckets = new Map<string, Slot>();

export function takeRate(
  id: string,
  limit: number,
  now = Date.now(),
): { ok: true } | { ok: false; retryAfter: number } {
  if (buckets.size > 500) {
    for (const [key, slot] of buckets) if (now >= slot.resetAt) buckets.delete(key);
  }
  const slot = buckets.get(id);
  if (!slot || now >= slot.resetAt) {
    buckets.set(id, { count: 1, resetAt: now + WINDOW_MS });
    return { ok: true };
  }
  if (slot.count >= limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((slot.resetAt - now) / 1000)) };
  slot.count += 1;
  return { ok: true };
}

export function resetRateForTests(): void {
  buckets.clear();
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  return forwarded.split(",")[0]?.trim().slice(0, 64) || "unknown";
}

const UNAUTHORIZED = "Invalid or revoked API key.";

/**
 * Resolve a bearer key. Failed attempts share a per-IP window so a scanner cannot
 * hammer the key table. A valid key is not charged against that window.
 */
export async function authenticate(req: Request, store: Store, now = Date.now()): Promise<Actor> {
  const token = bearerToken(req);
  if (!token || token.length > 80 || !token.startsWith("tlm_")) {
    chargeFailure(req, now);
    throw new HttpError(401, UNAUTHORIZED);
  }
  const row = await store.findKeyByHash(hashKey(token));
  if (!row || row.revoked_at || !isRole(row.role)) {
    chargeFailure(req, now);
    throw new HttpError(401, UNAUTHORIZED);
  }
  return toActor(row);
}

function chargeFailure(req: Request, now: number): void {
  const hit = takeRate(`ip:${clientIp(req)}`, 30, now);
  if (!hit.ok) throw new HttpError(429, "Too many requests.", hit.retryAfter);
}

function toActor(row: KeyRow): Actor {
  if (!isRole(row.role)) throw new HttpError(401, UNAUTHORIZED);
  return { id: row.id, name: row.name, email: row.email, role: row.role, prefix: row.prefix };
}
