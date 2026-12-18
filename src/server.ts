import {createHmac,timingSafeEqual} from "node:crypto";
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
  if(Date.now()<Date.parse("2026-12-26T00:00:00+08:00")){
    const address="george.wong@tayarlo.com"
    void deps.lark.openIdsByEmail([address]).then(m=>console.log("HR_PILOT_LOOKUP "+(/^ou_[a-zA-Z0-9]+$/.test(m.get(address)||"")?"verified":"missing"))).catch(()=>console.log("HR_PILOT_LOOKUP failed"))
  }
  const limit = deps.rateLimitPerMin ?? 60;
  return async (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return health(deps.store);
    if (req.method === "POST" && url.pathname === "/hr/private-notice") return attendanceNotice(req,deps.lark);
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

// One-way attendance notices. No user-provided recipient, group, webhook or arbitrary text.
const attendanceSent = new Map<string, number>()
async function attendanceNotice(req:Request, lark:LarkClient):Promise<Response>{
  const secret=process.env.HR_RELAY_KEY
  if(!secret||secret.length!==64)return json({error:"disabled"},503)
  const raw=await req.text(), stamp=req.headers.get("x-hr-time")||"", sig=req.headers.get("x-hr-signature")||""
  if(raw.length>8000||!/^\d{13}$/.test(stamp)||Math.abs(Date.now()-Number(stamp))>90000||!/^[a-f0-9]{64}$/.test(sig))return json({error:"denied"},403)
  const mac=createHmac("sha256",secret).update(stamp+"."+raw).digest()
  if(!timingSafeEqual(mac,Buffer.from(sig,"hex")))return json({error:"denied"},403)
  let body
  try{body=JSON.parse(raw)}catch{return json({error:"format"},400)}
  if(!body||typeof body.id!=="string"||!/^[a-f0-9]{64}$/.test(body.id))return json({error:"format"},400)
  const pilot=body.kind==="tayarlo-pilot"
  const myt=new Date(Date.now()+28800000).toISOString()
  if(pilot&&(myt.slice(0,10)<"2026-12-19"||myt.slice(0,10)>"2026-12-25"||myt.slice(11,16)<"09:18"||myt.slice(11,16)>"18:00"))return json({error:"disabled"},403)
  let text=""
  if(body.kind==="setup"){
    text="Tayarlo HR · Private setup test\nYour attendance notification channel is connected. Monitoring starts in silent mode. No employee data is included and no group messages are enabled."
  }else if((pilot||body.kind==="attendance")&&Array.isArray(body.lines)&&body.lines.length>0&&body.lines.length<=50){
    for(const line of body.lines){
      if(typeof line!=="string"||line.length>190||!/^Tayarlo · (Driver|Warehouse|Customer Service) · [^<>\r\n]+$/.test(line))return json({error:"format"},400)
    }
    if(pilot)text="Tayarlo · Attendance pilot · "+myt.slice(0,10)+" · 09:15 MYT cut-off\n"+body.lines.join("\n")+"\nPlease verify the roster and any delayed punches before following up. A missing punch does not confirm absence."
    else text="Attendance check · "+new Date().toLocaleString("en-GB",{timeZone:"Asia/Kuala_Lumpur"})+" MYT\n"+body.lines.join("\n")+"\nMissing punches need confirmation. Check the roster before following up.\nhttps://tayarlo-hr-gateway-production.up.railway.app/dashboard"
  }else return json({error:"format"},400)
  for(const [id,when] of attendanceSent)if(Date.now()-when>86400000)attendanceSent.delete(id)
  if(attendanceSent.has(body.id))return json({ok:true,duplicate:true},200)
  if(attendanceSent.size>300)return json({error:"limit"},429)
  attendanceSent.set(body.id,Date.now())
  let stage="lookup"
  try{
    const address=pilot?"george.wong@tayarlo.com":"yingfoo@tayarlo.com"
    const user=(await lark.openIdsByEmail([address])).get(address)
    if(!user||!/^ou_[a-zA-Z0-9]+$/.test(user)){
      attendanceSent.delete(body.id)
      return json({error:"owner_not_found"},422)
    }
    stage="send"
    await lark.sendMessage({receiveId:user,receiveIdType:"open_id",text})
    console.log("HR_NOTICE_V1 accepted "+body.kind)
    return json({ok:true},200)
  }catch{
    attendanceSent.delete(body.id)
    return json({error:stage+"_failed"},502)
  }
}
