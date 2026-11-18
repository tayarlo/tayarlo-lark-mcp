import { ClientError, LarkError } from "./errors";

const DEFAULT_BASE = "https://open.larksuite.com/open-apis";
const REFRESH_EARLY_MS = 60_000;
const DEFAULT_EXPIRE_S = 7200;
const TIMEOUT_MS = 15_000;
/** Tenant token invalid or expired. Drop the cache and try once more. */
const DEAD_TOKEN = new Set([99991661, 99991663]);

const HINTS: Record<number, string> = {
  230002: "The bot is not in this chat. Add the Lark app to the group and try again.",
  99991672: "The app is missing a scope, or this user is outside the app's availability.",
};

export type Chat = { chat_id: string; name: string; description: string };
export type Tasklist = { guid: string; name: string };
export type Assignee = { open_id: string };
export type Task = {
  guid: string;
  summary: string;
  description: string;
  due: string | null;
  due_ms: number | null;
  completed: boolean;
  completed_at: string | null;
  assignees: Assignee[];
  tasklists: { guid: string }[];
  url: string;
};

export type LarkClient = {
  listChats(input: { page_token?: string; page_size?: number }): Promise<{ chats: Chat[]; has_more: boolean; page_token?: string }>;
  sendMessage(input: { receiveId: string; receiveIdType: "chat_id" | "open_id"; text?: string; markdown?: string }): Promise<{ message_id: string }>;
  openIdsByEmail(emails: string[]): Promise<Map<string, string>>;
  userName(openId: string): Promise<string>;
  listTasklists(input: { page_token?: string; page_size?: number }): Promise<{ tasklists: Tasklist[]; has_more: boolean; page_token?: string }>;
  createTask(input: { summary: string; description?: string; dueMs?: number; assigneeOpenIds?: string[]; tasklistGuid?: string }): Promise<Task>;
  getTask(guid: string): Promise<Task>;
  patchTask(guid: string, task: Record<string, unknown>, fields: string[]): Promise<Task>;
  addMembers(guid: string, openIds: string[]): Promise<void>;
  removeMembers(guid: string, openIds: string[]): Promise<void>;
  listTasks(input: {
    tasklistGuid: string;
    page_token?: string;
    page_size?: number;
    completed?: boolean;
    ensureMembers?: boolean;
    ensureDue?: boolean;
  }): Promise<{ tasks: Task[]; has_more: boolean; page_token?: string }>;
};

export type LarkOptions = {
  appId: string;
  appSecret: string;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
};

export function createLark(options: LarkOptions): LarkClient {
  const apiBase = (options.apiBase ?? DEFAULT_BASE).replace(/\/$/, "");
  if (apiBase.includes("feishu.cn")) throw new Error("Lark base must be open.larksuite.com, not feishu.cn.");
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let token: { value: string; expiresAt: number } | null = null;

  function scrub(text: string, secrets: string[]): string {
    let out = text;
    for (const secret of secrets) if (secret.length > 3) out = out.split(secret).join("***");
    return out;
  }

  async function tenantToken(): Promise<string> {
    const current = now();
    if (token && token.expiresAt > current) return token.value;
    const body = await request("/auth/v3/tenant_access_token/internal", {
      method: "POST",
      auth: false,
      body: { app_id: options.appId, app_secret: options.appSecret },
    });
    const value = typeof body.tenant_access_token === "string" ? body.tenant_access_token : "";
    if (!value) throw new ClientError("Lark returned no tenant_access_token.");
    const expireS = Number(body.expire) || DEFAULT_EXPIRE_S;
    token = { value, expiresAt: current + expireS * 1000 - REFRESH_EARLY_MS };
    return value;
  }

  async function request(
    path: string,
    init: { method: string; body?: unknown; auth?: boolean },
    allowRetry = true,
  ): Promise<Record<string, unknown>> {
    const auth = init.auth !== false;
    let bearer = "";
    try {
      if (auth) bearer = await tenantToken();
      const secrets = [options.appSecret, bearer, token?.value ?? ""];
      const res = await doFetch(`${apiBase}${path}`, {
        method: init.method,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...(auth ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new LarkError(res.status, `HTTP ${res.status} with no JSON body`);
      }
      const body = asRecord(json);
      const code = Number(body.code);
      if (!Number.isFinite(code)) throw new LarkError(res.status, `HTTP ${res.status} without a Lark code`);
      if (code !== 0) {
        const msg = scrub(String(body.msg ?? "unknown error"), secrets).slice(0, 300);
        if (DEAD_TOKEN.has(code)) token = null;
        throw new LarkError(code, msg, HINTS[code]);
      }
      return body;
    } catch (error) {
      const secrets = [options.appSecret, bearer, token?.value ?? ""];
      if (allowRetry && auth && error instanceof LarkError && DEAD_TOKEN.has(error.code)) {
        token = null;
        return request(path, init, false);
      }
      if (error instanceof Error && error.name === "TimeoutError") throw new ClientError("The Lark request timed out.");
      if (error instanceof LarkError || error instanceof ClientError) throw error;
      if (error instanceof Error) throw new Error(scrub(error.message, secrets));
      throw error;
    }
  }

  async function call(path: string, init: { method: string; body?: unknown }): Promise<Record<string, unknown>> {
    return request(path, init);
  }

  return {
    async listChats(input) {
      const query = pageQuery(input.page_size ?? 50, input.page_token);
      query.set("sort_type", "ByActiveTimeDesc");
      const body = await call(`/im/v1/chats?${query}`, { method: "GET" });
      const data = asRecord(body.data);
      const items = Array.isArray(data.items) ? data.items : [];
      return {
        chats: items.map((item) => {
          const row = asRecord(item);
          return {
            chat_id: stringOf(row.chat_id),
            name: stringOf(row.name),
            description: stringOf(row.description),
          };
        }).filter((chat) => chat.chat_id),
        ...page(data),
      };
    },

    async sendMessage(input) {
      const query = new URLSearchParams({ receive_id_type: input.receiveIdType });
      const rich = input.markdown
        ? { msg_type: "interactive", content: JSON.stringify(markdownCard(input.markdown)) }
        : { msg_type: "text", content: JSON.stringify({ text: input.text ?? "" }) };
      const body = await call(`/im/v1/messages?${query}`, {
        method: "POST",
        body: { receive_id: input.receiveId, ...rich },
      });
      const messageId = asRecord(body.data).message_id;
      if (typeof messageId !== "string" || !messageId) throw new ClientError("Lark returned no message_id.");
      return { message_id: messageId };
    },

    async openIdsByEmail(emails) {
      const unique = [...new Set(emails.map((email) => email.toLowerCase()))];
      const found = new Map<string, string>();
      if (!unique.length) return found;
      const body = await call("/contact/v3/users/batch_get_id?user_id_type=open_id", {
        method: "POST",
        body: { emails: unique },
      });
      const list = Array.isArray(asRecord(body.data).user_list) ? (asRecord(body.data).user_list as unknown[]) : [];
      for (const item of list) {
        const row = asRecord(item);
        const openId = stringOf(row.user_id);
        const email = stringOf(row.email).toLowerCase();
        if (openId && email) found.set(email, openId);
      }
      if (unique.length === 1 && list.length === 1 && !found.has(unique[0])) {
        const only = stringOf(asRecord(list[0]).user_id);
        if (only) found.set(unique[0], only);
      }
      return found;
    },

    async userName(openId) {
      const body = await call(`/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`, { method: "GET" });
      const user = asRecord(asRecord(body.data).user);
      return stringOf(user.name) || stringOf(user.en_name);
    },

    async listTasklists(input) {
      const query = pageQuery(input.page_size ?? 50, input.page_token);
      query.set("user_id_type", "open_id");
      const body = await call(`/task/v2/tasklists?${query}`, { method: "GET" });
      const data = asRecord(body.data);
      const items = Array.isArray(data.items) ? data.items : [];
      return {
        tasklists: items.map((item) => {
          const row = asRecord(item);
          return { guid: stringOf(row.guid), name: stringOf(row.name) };
        }).filter((list) => list.guid),
        ...page(data),
      };
    },

    async createTask(input) {
      const payload: Record<string, unknown> = { summary: input.summary };
      if (input.description) payload.description = input.description;
      if (input.dueMs != null) payload.due = { timestamp: String(input.dueMs), is_all_day: false };
      if (input.assigneeOpenIds?.length) {
        payload.members = input.assigneeOpenIds.map((id) => ({ id, type: "user", role: "assignee" }));
      }
      if (input.tasklistGuid) payload.tasklists = [{ tasklist_guid: input.tasklistGuid }];
      const body = await call("/task/v2/tasks?user_id_type=open_id", { method: "POST", body: payload });
      return normalizeTask(asRecord(body.data).task);
    },

    async getTask(guid) {
      const body = await call(`/task/v2/tasks/${encodeURIComponent(guid)}?user_id_type=open_id`, { method: "GET" });
      return normalizeTask(asRecord(body.data).task);
    },

    async patchTask(guid, task, fields) {
      const body = await call(`/task/v2/tasks/${encodeURIComponent(guid)}?user_id_type=open_id`, {
        method: "PATCH",
        body: { task, update_fields: fields },
      });
      return normalizeTask(asRecord(body.data).task);
    },

    async addMembers(guid, openIds) {
      if (!openIds.length) return;
      await call(`/task/v2/tasks/${encodeURIComponent(guid)}/add_members?user_id_type=open_id`, {
        method: "POST",
        body: { members: openIds.map(member) },
      });
    },

    async removeMembers(guid, openIds) {
      if (!openIds.length) return;
      await call(`/task/v2/tasks/${encodeURIComponent(guid)}/remove_members?user_id_type=open_id`, {
        method: "POST",
        body: { members: openIds.map(member) },
      });
    },

    async listTasks(input) {
      const query = pageQuery(input.page_size ?? 50, input.page_token);
      query.set("user_id_type", "open_id");
      if (input.completed !== undefined) query.set("completed", String(input.completed));
      const body = await call(`/task/v2/tasklists/${encodeURIComponent(input.tasklistGuid)}/tasks?${query}`, { method: "GET" });
      const data = asRecord(body.data);
      const items = Array.isArray(data.items) ? data.items : [];
      const tasks: Task[] = [];
      for (const item of items) {
        const raw = asRecord(item);
        const missingMembers = input.ensureMembers && !("members" in raw);
        const missingDue = input.ensureDue && !("due" in raw);
        if ((missingMembers || missingDue) && stringOf(raw.guid)) tasks.push(await this.getTask(stringOf(raw.guid)));
        else tasks.push(normalizeTask(raw));
      }
      return { tasks, ...page(data) };
    },
  };
}

function member(id: string): { id: string; type: "user"; role: "assignee" } {
  return { id, type: "user", role: "assignee" };
}

function markdownCard(markdown: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    elements: [{ tag: "markdown", content: markdown }],
  };
}

export function normalizeTask(raw: unknown): Task {
  const task = asRecord(raw);
  const due = asRecord(task.due);
  const stamp = stringOf(due.timestamp);
  const dueMs = stamp && stamp !== "0" ? Number(stamp) : null;
  const completedRaw = stringOf(task.completed_at);
  const completed = completedRaw !== "" && completedRaw !== "0";
  const members = Array.isArray(task.members) ? task.members : [];
  const lists = Array.isArray(task.tasklists) ? task.tasklists : [];
  const normalized: Task = {
    guid: stringOf(task.guid),
    summary: stringOf(task.summary),
    description: stringOf(task.description),
    due: dueMs != null && Number.isFinite(dueMs) ? new Date(dueMs).toISOString() : null,
    due_ms: dueMs != null && Number.isFinite(dueMs) ? dueMs : null,
    completed,
    completed_at: completed && Number.isFinite(Number(completedRaw)) ? new Date(Number(completedRaw)).toISOString() : null,
    assignees: members
      .map((item) => asRecord(item))
      .filter((item) => item.role === undefined || item.role === "assignee")
      .map((item) => ({ open_id: stringOf(item.id) }))
      .filter((item) => item.open_id),
    tasklists: lists
      .map((item) => ({ guid: stringOf(asRecord(item).tasklist_guid) || stringOf(asRecord(item).guid) }))
      .filter((item) => item.guid),
    url: stringOf(task.url),
  };
  if (!normalized.guid) throw new ClientError("Lark returned no task guid.");
  return normalized;
}

function pageQuery(pageSize: number, pageToken?: string): URLSearchParams {
  const query = new URLSearchParams({ page_size: String(pageSize) });
  if (pageToken) query.set("page_token", pageToken);
  return query;
}

function page(data: Record<string, unknown>): { has_more: boolean; page_token?: string } {
  const token = stringOf(data.page_token);
  return { has_more: data.has_more === true, ...(token ? { page_token: token } : {}) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
