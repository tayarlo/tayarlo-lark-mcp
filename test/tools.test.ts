import { describe, expect, it } from "vitest";
import { createLark, type LarkClient } from "../src/lark";
import { ZodError } from "zod";
import {
  createTaskSchema,
  executeTool,
  filterTasks,
  listTasksSchema,
  sendMessageSchema,
  updateTaskSchema,
} from "../src/tools";
import type { Task } from "../src/lark";

const APP_SECRET = "super-secret-value";

function routes(handler: (url: string, body: unknown) => unknown) {
  const calls: { url: string; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    return new Response(JSON.stringify(handler(url, body)), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetchImpl, calls };
}

function lark(handler: (url: string, body: unknown) => unknown, now = () => 1_700_000_000_000) {
  const script = routes((url, body) => {
    if (url.includes("/auth/v3/tenant_access_token")) return { code: 0, tenant_access_token: "t-test-token", expire: 7200 };
    return handler(url, body);
  });
  return {
    calls: script.calls,
    client: createLark({ appId: "cli_test", appSecret: APP_SECRET, fetch: script.fetch, now }),
  };
}

const task = (over: Partial<Task> = {}): Task => ({
  guid: "task-1",
  summary: "Review",
  description: "",
  due: "2026-11-17T15:59:59.000Z",
  due_ms: Date.parse("2026-11-17T15:59:59.000Z"),
  completed: false,
  completed_at: null,
  assignees: [{ open_id: "ou_ada" }],
  tasklists: [],
  url: "",
  ...over,
});

describe("tool input", () => {
  it("rejects a message with the wrong target or no body", () => {
    expect(() => sendMessageSchema.parse({ chat_id: "oc_abc", email: "ada@tayarlo.com", text: "hi" })).toThrow(ZodError);
    expect(() => sendMessageSchema.parse({ text: "hi" })).toThrow(/exactly one of chat_id or email/);
    expect(() => sendMessageSchema.parse({ chat_id: "oc_abc" })).toThrow(/text or markdown/);
    expect(() => sendMessageSchema.parse({ chat_id: "not-a-chat", text: "hi" })).toThrow(/oc_/);
    expect(() => sendMessageSchema.parse({ chat_id: "oc_abc", text: "hi", extra: true })).toThrow(ZodError);
    expect(sendMessageSchema.parse({ email: "Ada@Tayarlo.com", text: "hi" }).email).toBe("ada@tayarlo.com");
  });

  it("rejects an empty task update and a bad due date", () => {
    expect(() => updateTaskSchema.parse({ task_guid: "task-1" })).toThrow(/at least one/);
    expect(() => createTaskSchema.parse({ summary: "Ship", due: "2026-02-31" })).toThrow(/due/);
    expect(() => listTasksSchema.parse({ tasklist_guid: "list-1", due_before: "13/40/2026" })).toThrow(/YYYY-MM-DD/);
    expect(updateTaskSchema.parse({ task_guid: "task-1", complete: false, assignee_emails: [] }).complete).toBe(false);
  });

  it("filters overdue, assignee, and due_before on the page", () => {
    const now = Date.parse("2026-11-18T02:00:00Z");
    const tasks = [
      task(),
      task({ guid: "later", due_ms: Date.parse("2026-11-20T15:59:59.000Z"), assignees: [{ open_id: "ou_bo" }] }),
      task({ guid: "done", completed: true }),
      task({ guid: "none", due_ms: null, due: null, assignees: [] }),
    ];
    expect(filterTasks(tasks, { overdue: true }, now).map((item) => item.guid)).toEqual(["task-1"]);
    expect(filterTasks(tasks, { assigneeOpenId: "ou_bo" }, now).map((item) => item.guid)).toEqual(["later"]);
    expect(filterTasks(tasks, { dueBeforeMs: Date.parse("2026-11-18T00:00:00+08:00") }, now).map((item) => item.guid)).toEqual(["task-1", "done"]);
  });
});

describe("Lark tool calls", () => {
  it("resolves an email and sends plain text to that open_id", async () => {
    const { client, calls } = lark((url, body) => {
      if (url.includes("batch_get_id")) return { code: 0, data: { user_list: [{ email: "ada@tayarlo.com", user_id: "ou_ada" }] } };
      if (url.includes("/im/v1/messages")) return { code: 0, data: { message_id: "om_1" } };
      throw new Error(`unexpected ${url} ${JSON.stringify(body)}`);
    });
    const result = await executeTool("send_message", { email: "ada@tayarlo.com", text: "Hello" }, { role: "member", lark: client });
    expect(result).toMatchObject({ message_id: "om_1", receive_id: "ou_ada", receive_id_type: "open_id" });
    const sent = calls.find((call) => call.url.includes("/im/v1/messages"));
    expect(sent?.url).toContain("receive_id_type=open_id");
    expect(sent?.body).toMatchObject({ receive_id: "ou_ada", msg_type: "text", content: JSON.stringify({ text: "Hello" }) });
  });

  it("sends a markdown card to a chat", async () => {
    const { client, calls } = lark((url) => {
      if (url.includes("/im/v1/messages")) return { code: 0, data: { message_id: "om_2" } };
      throw new Error(url);
    });
    await executeTool("send_message", { chat_id: "oc_group", markdown: "**Ship** it" }, { role: "admin", lark: client });
    const sent = calls.find((call) => call.url.includes("/im/v1/messages"));
    expect(sent?.url).toContain("receive_id_type=chat_id");
    const content = JSON.parse((sent?.body as { content: string }).content);
    expect(content.elements[0]).toEqual({ tag: "markdown", content: "**Ship** it" });
  });

  it("returns the Lark code and msg when the bot is not in the chat", async () => {
    const { client } = lark(() => ({ code: 230002, msg: "Bot/User can NOT be out of the chat." }));
    await expect(executeTool("send_message", { chat_id: "oc_group", text: "hi" }, { role: "member", lark: client })).rejects.toThrow(
      /Lark 230002: Bot\/User can NOT be out of the chat\. The bot is not in this chat/,
    );
  });

  it("does not create a task when an assignee email is outside availability", async () => {
    const { client, calls } = lark(() => ({ code: 0, data: { user_list: [{ email: "ada@tayarlo.com" }] } }));
    await expect(executeTool("create_task", {
      summary: "Ship",
      assignee_emails: ["ada@tayarlo.com"],
    }, { role: "member", lark: client })).rejects.toThrow(/No Lark user for ada@tayarlo.com/);
    expect(calls.some((call) => call.url.includes("/task/v2/tasks"))).toBe(false);
  });

  it("creates a task with a Malaysia due date and resolved assignees", async () => {
    const { client, calls } = lark((url) => {
      if (url.includes("batch_get_id")) return { code: 0, data: { user_list: [{ email: "ada@tayarlo.com", user_id: "ou_ada" }] } };
      if (url.includes("/task/v2/tasks")) {
        return { code: 0, data: { task: { guid: "t1", summary: "Ship", completed_at: "0", members: [{ id: "ou_ada", role: "assignee", type: "user" }] } } };
      }
      throw new Error(url);
    });
    const created = await executeTool("create_task", {
      summary: "Ship",
      due: "2026-11-18",
      assignee_emails: ["ada@tayarlo.com"],
      tasklist_guid: "list-1",
    }, { role: "member", lark: client });
    const post = calls.find((call) => call.url.includes("/task/v2/tasks?") && !call.url.includes("batch"));
    expect(post?.body).toMatchObject({
      summary: "Ship",
      due: { timestamp: String(Date.parse("2026-11-18T23:59:59+08:00")), is_all_day: false },
      members: [{ id: "ou_ada", type: "user", role: "assignee" }],
      tasklists: [{ tasklist_guid: "list-1" }],
    });
    expect(created).toMatchObject({ guid: "t1", assignees: [{ open_id: "ou_ada" }] });
    expect(created).not.toHaveProperty("due_ms");
  });

  it("completes, reopens, and replaces assignees", async () => {
    const now = 1_700_000_000_000;
    const { client, calls } = lark((url) => {
      if (url.includes("batch_get_id")) return { code: 0, data: { user_list: [{ email: "bo@tayarlo.com", user_id: "ou_bo" }] } };
      if (url.endsWith("/add_members?user_id_type=open_id") || url.endsWith("/remove_members?user_id_type=open_id")) return { code: 0, data: {} };
      if (url.includes("/task/v2/tasks/task-1")) {
        return { code: 0, data: { task: { guid: "task-1", summary: "Ship", completed_at: "0", members: [{ id: "ou_ada", role: "assignee" }] } } };
      }
      throw new Error(url);
    });
    await executeTool("update_task", {
      task_guid: "task-1",
      complete: true,
      assignee_emails: ["bo@tayarlo.com"],
    }, { role: "member", lark: client, now: () => now });
    const patch = calls.find((call) => (call.body as { update_fields?: string[] } | undefined)?.update_fields);
    expect(patch?.body).toMatchObject({ task: { completed_at: String(now) }, update_fields: ["completed_at"] });
    expect(calls.find((call) => call.url.includes("/add_members"))?.body).toMatchObject({ members: [{ id: "ou_bo", role: "assignee" }] });
    expect(calls.find((call) => call.url.includes("/remove_members"))?.body).toMatchObject({ members: [{ id: "ou_ada", role: "assignee" }] });
  });

  it("applies overdue to one tasklist page and asks Lark for open tasks", async () => {
    const now = Date.parse("2026-11-18T02:00:00Z");
    const { client, calls } = lark((url) => {
      if (url.includes("/tasks?")) {
        return {
          code: 0,
          data: {
            items: [
              { guid: "old", summary: "Old", completed_at: "0", due: { timestamp: String(Date.parse("2026-11-17T10:00:00Z")) }, members: [] },
              { guid: "new", summary: "New", completed_at: "0", due: { timestamp: String(Date.parse("2026-11-20T10:00:00Z")) }, members: [] },
            ],
            has_more: false,
          },
        };
      }
      throw new Error(url);
    });
    const page = await executeTool("list_tasks", { tasklist_guid: "list-1", overdue: true }, { role: "readonly", lark: client, now: () => now });
    expect(calls.some((call) => call.url.includes("completed=false"))).toBe(true);
    expect(page).toMatchObject({ tasks: [{ guid: "old" }], has_more: false });
  });

  it("returns open_id and name, and refuses a readonly send", async () => {
    const { client } = lark((url) => {
      if (url.includes("batch_get_id")) return { code: 0, data: { user_list: [{ email: "ada@tayarlo.com", user_id: "ou_ada" }] } };
      if (url.includes("/contact/v3/users/")) return { code: 0, data: { user: { name: "Ada Lovelace" } } };
      throw new Error(url);
    });
    await expect(executeTool("find_user", { email: "ada@tayarlo.com" }, { role: "readonly", lark: client })).resolves.toEqual({
      email: "ada@tayarlo.com",
      open_id: "ou_ada",
      name: "Ada Lovelace",
    });
    const guard: LarkClient = new Proxy(client, { get: () => () => Promise.reject(new Error("lark should not be called")) });
    await expect(executeTool("send_message", { chat_id: "oc_group", text: "hi" }, { role: "readonly", lark: guard })).rejects.toThrow(
      /readonly and cannot call send_message/,
    );
  });

  it("caches the tenant token and scrubs the app secret from transport errors", async () => {
    let tokens = 0;
    const script = routes((url) => {
      if (url.includes("tenant_access_token")) {
        tokens += 1;
        return { code: 0, tenant_access_token: "t-test-token", expire: 7200 };
      }
      return { code: 0, data: { items: [], has_more: false } };
    });
    const now = { value: 1_000_000 };
    const client = createLark({ appId: "cli_test", appSecret: APP_SECRET, fetch: script.fetch, now: () => now.value });
    await client.listChats({});
    await client.listChats({});
    expect(tokens).toBe(1);
    now.value += 7200 * 1000;
    await client.listChats({});
    expect(tokens).toBe(2);

    const failing = createLark({
      appId: "cli_test",
      appSecret: APP_SECRET,
      fetch: async () => {
        throw new Error(`network down ${APP_SECRET}`);
      },
    });
    await expect(failing.listChats({})).rejects.toThrow(/\*\*\*/);
    await expect(failing.listChats({})).rejects.toThrow(/^(?![\s\S]*super-secret-value)/);
  });

  it("refreshes a rejected tenant token once", async () => {
    let tokens = 0;
    let chats = 0;
    const script = routes((url) => {
      if (url.includes("tenant_access_token")) {
        tokens += 1;
        return { code: 0, tenant_access_token: `t-${tokens}`, expire: 7200 };
      }
      chats += 1;
      if (chats === 1) return { code: 99991663, msg: "token expired" };
      return { code: 0, data: { items: [{ chat_id: "oc_1", name: "General" }], has_more: false } };
    });
    const client = createLark({ appId: "cli_test", appSecret: APP_SECRET, fetch: script.fetch, now: () => 1_000 });
    await expect(client.listChats({})).resolves.toMatchObject({ chats: [{ chat_id: "oc_1" }] });
    expect(tokens).toBe(2);
  });

  it("refuses a feishu.cn base URL", () => {
    expect(() => createLark({ appId: "cli", appSecret: "s", apiBase: "https://open.feishu.cn/open-apis" })).toThrow(/feishu\.cn/);
  });
});
