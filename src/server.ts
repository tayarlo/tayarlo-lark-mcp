import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { auditTarget } from "./audit";
import { authenticate, takeRate, type Actor } from "./auth";
import type { Store } from "./db";
import { HttpError, publicMessage } from "./errors";
import type { LarkClient } from "./lark";
import { executeTool, TOOL_DESCRIPTIONS, TOOL_SCHEMAS, type ToolContext } from "./tools";
import type { ToolName } from "./auth";

const BODY_LIMIT = 1_000_000;
const READ_ONLY = new Set<ToolName>(["list_chats", "find_user", "list_tasklists", "get_task", "list_tasks"]);

export type HandlerDeps = {
  store: Store;
  lark: LarkClient;
  rateLimitPerMin?: number;
  now?: () => number;
};

export function createHandler(deps: HandlerDeps): (req: Request) => Promise<Response> {
  const limit = deps.rateLimitPerMin ?? 60;
  return async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return health(deps.store);
    if (url.pathname !== "/mcp") return json({ error: "not_found" }, 404);
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      return json({ error: "method_not_allowed" }, 405);
    }
    try {
      const actor = await authenticate(req, deps.store, deps.now?.());
      const hit = takeRate(`key:${actor.id}`, limit, deps.now?.());
      if (!hit.ok) return json({ error: "rate_limited", message: "Too many requests." }, 429, hit.retryAfter);
      await deps.store.touchKey(actor.id);
      return await noStore(await dispatch(actor, req, deps));
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.status === 429 ? "rate_limited" : "unauthorized", message: error.message }, error.status, error.retryAfter);
      console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg: "request_failed" }));
      return json({ error: "internal", message: "Could not complete the request." }, 500);
    }
  };
}

async function health(store: Store): Promise<Response> {
  try {
    await store.ping();
    return json({ ok: true }, 200);
  } catch {
    return json({ ok: false }, 503);
  }
}

async function dispatch(actor: Actor, req: Request, deps: HandlerDeps): Promise<Response> {
  const mcp = new McpServer({ name: "tayarlo-lark", version: "1.0.0" }, { maxToolInputElements: 120 });
  const ctx: ToolContext = { role: actor.role, lark: deps.lark, now: deps.now };
  for (const name of Object.keys(TOOL_SCHEMAS) as ToolName[]) {
    mcp.registerTool(
      name,
      {
        description: TOOL_DESCRIPTIONS[name],
        inputSchema: TOOL_SCHEMAS[name],
        annotations: { readOnlyHint: READ_ONLY.has(name), destructiveHint: false, openWorldHint: true },
      },
      async (args: Record<string, unknown>) => {
        const target = auditTarget(name, (args ?? {}) as Record<string, unknown>);
        try {
          const data = await executeTool(name, args ?? {}, ctx);
          await record(deps.store, actor.id, name, target, true);
          return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
        } catch (error) {
          await record(deps.store, actor.id, name, target, false);
          return { isError: true as const, content: [{ type: "text" as const, text: publicMessage(error) }] };
        }
      },
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await mcp.close().catch(() => {});
  }
}

async function record(store: Store, keyId: string, tool: string, target: string, success: boolean): Promise<void> {
  try {
    await store.audit({ api_key_id: keyId, tool, target, success });
    console.log(JSON.stringify({ t: new Date().toISOString(), key_id: keyId, tool, target, success }));
  } catch {
    console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg: "audit_failed", key_id: keyId, tool }));
  }
}

function json(body: unknown, status: number, retryAfter?: number): Response {
  const headers = new Headers({ "cache-control": "no-store", "content-type": "application/json; charset=utf-8" });
  if (retryAfter) headers.set("retry-after", String(retryAfter));
  return new Response(JSON.stringify(body), { status, headers });
}

async function noStore(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function startHttp(handler: (req: Request) => Promise<Response>, port: number): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    nodeAdapter(req, res, handler).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('{"error":"internal"}');
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      resolve({
        port: bound,
        close: () => new Promise((done, fail) => server.close((error) => (error ? fail(error) : done()))),
      });
    });
  });
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade"]);

async function nodeAdapter(req: IncomingMessage, res: ServerResponse, handler: (req: Request) => Promise<Response>): Promise<void> {
  const host = req.headers.host ?? "localhost";
  const url = new URL(req.url ?? "/", `http://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }
  const method = req.method ?? "GET";
  let raw: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    try {
      raw = await readBody(req);
    } catch {
      res.statusCode = 413;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end('{"error":"body_too_large"}');
      return;
    }
  }
  headers.delete("content-length");
  const response = await handler(new Request(url, {
    method,
    headers,
    body: raw?.length ? raw.toString("utf8") : undefined,
  }));
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "transfer-encoding") res.setHeader(key, value);
  });
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > BODY_LIMIT) throw new Error("body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
