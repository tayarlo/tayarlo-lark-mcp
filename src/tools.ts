import { z } from "zod";
import { allows, isTool, type Role, type ToolName } from "./auth";
import { ClientError, LarkError } from "./errors";
import type { LarkClient, Task } from "./lark";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailField = z
  .string()
  .trim()
  .max(254)
  .transform((value) => value.toLowerCase())
  .refine((value) => EMAIL.test(value), "must be an email address");
const guid = z.string().trim().min(1).max(100);
const pageToken = z.string().trim().min(1).max(200).optional();
const pageSize = z.number().int().min(1).max(100).optional();

function realDate(iso: string): boolean {
  const [year, month, day] = iso.split("-").map(Number);
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** YYYY-MM-DD is 23:59:59 in Malaysia (UTC+8). Any other value is an ISO-8601 timestamp. */
export function dueToTimestamp(input: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    if (!realDate(input)) throw new ClientError("due is not a real date.");
    return Date.parse(`${input}T23:59:59+08:00`);
  }
  const ms = Date.parse(input);
  if (Number.isNaN(ms)) throw new ClientError("due must be YYYY-MM-DD or an ISO-8601 timestamp.");
  return ms;
}

/** Start of that calendar day in Malaysia. due_before is exclusive of this instant. */
export function malaysiaDateStart(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !realDate(date)) throw new ClientError("due_before must be YYYY-MM-DD.");
  return Date.parse(`${date}T00:00:00+08:00`);
}

const dueField = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((value) => {
    try {
      dueToTimestamp(value);
      return true;
    } catch {
      return false;
    }
  }, "must be YYYY-MM-DD (23:59 Asia/Kuala_Lumpur) or an ISO-8601 timestamp");

const dayField = z.string().trim().refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && realDate(value), "must be YYYY-MM-DD");

export const sendMessageSchema = z
  .object({
    chat_id: z
      .string()
      .trim()
      .regex(/^oc_[A-Za-z0-9_-]+$/, "must look like oc_...")
      .optional()
      .describe("Group chat_id. The bot must already be in the chat. Do not send together with email."),
    email: emailField.optional().describe("Person to message, by email. Resolved to open_id. Do not send together with chat_id."),
    text: z.string().trim().min(1).max(20_000).optional().describe("Plain text. Required when markdown is omitted."),
    markdown: z
      .string()
      .trim()
      .min(1)
      .max(20_000)
      .optional()
      .describe("When set, sends one simple markdown card instead of plain text."),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Number(Boolean(value.chat_id)) + Number(Boolean(value.email)) !== 1) {
      ctx.addIssue({ code: "custom", message: "Provide exactly one of chat_id or email." });
    }
    if (!value.text && !value.markdown) ctx.addIssue({ code: "custom", message: "Provide text or markdown." });
  });

export const findUserSchema = z
  .object({
    email: emailField.describe("Work email of a Lark user inside this app's availability."),
  })
  .strict();

export const listChatsSchema = z
  .object({
    page_token: pageToken.describe("Pass the previous page_token to continue. Omit for the first page."),
    page_size: pageSize.describe("How many chats to return. Default 50, maximum 100."),
  })
  .strict();

export const listTasklistsSchema = listChatsSchema;

export const createTaskSchema = z
  .object({
    summary: z.string().trim().min(1).max(3000).describe("Task title."),
    description: z.string().trim().max(3000).optional().describe("Longer notes. Omit when there are none."),
    due: dueField.optional().describe("Due time. A YYYY-MM-DD date is 23:59 in Malaysia (UTC+8)."),
    assignee_emails: z
      .array(emailField)
      .max(50)
      .optional()
      .describe("Assignee emails. Each person must be inside the app's availability."),
    tasklist_guid: guid.optional().describe("Tasklist to place the new task on."),
  })
  .strict();

export const updateTaskSchema = z
  .object({
    task_guid: guid.describe("Task guid."),
    complete: z.boolean().optional().describe("true marks the task complete. false reopens it."),
    summary: z.string().trim().min(1).max(3000).optional().describe("Replacement title."),
    due: dueField.optional().describe("Replacement due time. YYYY-MM-DD is 23:59 in Malaysia (UTC+8)."),
    assignee_emails: z
      .array(emailField)
      .max(50)
      .optional()
      .describe("Replaces the assignee list. An empty array clears assignees."),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.complete === undefined && !value.summary && !value.due && !value.assignee_emails) {
      ctx.addIssue({ code: "custom", message: "Provide at least one of complete, summary, due, or assignee_emails." });
    }
  });

export const getTaskSchema = z.object({ task_guid: guid.describe("Task guid.") }).strict();

export const listTasksSchema = z
  .object({
    tasklist_guid: guid.describe("Tasklist guid from list_tasklists."),
    page_token: pageToken.describe("Pass the previous page_token to scan the next page."),
    page_size: pageSize.describe("Page size. Default 50, maximum 100."),
    completed: z.boolean().optional().describe("Ask Lark for only completed (true) or only open (false) tasks."),
    assignee_email: emailField.optional().describe("Keep tasks on this page assigned to this email."),
    due_before: dayField.optional().describe("Keep tasks on this page due before this Malaysia date (exclusive)."),
    overdue: z
      .boolean()
      .optional()
      .describe("Keep open tasks on this page whose due time has passed. When completed is omitted, only open tasks are requested."),
  })
  .strict();

export const TOOL_SCHEMAS = {
  list_chats: listChatsSchema,
  send_message: sendMessageSchema,
  find_user: findUserSchema,
  list_tasklists: listTasklistsSchema,
  create_task: createTaskSchema,
  update_task: updateTaskSchema,
  get_task: getTaskSchema,
  list_tasks: listTasksSchema,
} as const;

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  list_chats:
    "List group chats the Tayarlo Lark bot is already in, most recently active first. A chat is absent until someone adds the bot to it. Returns chat_id, name, and description, plus page_token when there is another page.",
  send_message:
    "Send a Lark message as the Tayarlo bot. Provide exactly one of chat_id (a group the bot is in) or email (a person inside the app's availability; the email is resolved to open_id). Provide text, or markdown to send one simple markdown card instead. Does not delete or edit a message already sent.",
  find_user:
    "Resolve a Tayarlo colleague by email. Returns open_id and name when the person is inside this Lark app's availability. An unknown email, or a person outside availability, is an error.",
  list_tasklists:
    "List Lark tasklists this app can see. Task visibility follows the app's availability, not a single person's whole task inbox. Returns guid and name, plus page_token when there is another page.",
  create_task:
    "Create a Lark task. summary is required. Optional description, due (YYYY-MM-DD means 23:59 Asia/Kuala_Lumpur), assignee_emails, and tasklist_guid. Assignees must be inside the app's availability. There is no delete tool.",
  update_task:
    "Update a Lark task. complete true marks it done and complete false reopens it. summary and due replace those fields. assignee_emails replaces the assignee list (an empty array clears it). Provide at least one change. There is no delete tool.",
  get_task: "Fetch one Lark task by guid, including summary, due, completion, assignees (open_id), and tasklists.",
  list_tasks:
    "List one page of tasks on a tasklist. completed is applied by Lark. assignee_email, due_before (exclusive Malaysia date), and overdue are applied to that page only — follow page_token to keep scanning. overdue keeps open tasks whose due time has passed. Tasks with no due are not overdue and are excluded by due_before.",
};

export type ToolContext = {
  role: Role;
  lark: LarkClient;
  now?: () => number;
};

export function filterTasks(
  tasks: Task[],
  filter: { assigneeOpenId?: string; dueBeforeMs?: number; overdue?: boolean },
  now: number,
): Task[] {
  return tasks.filter((task) => {
    if (filter.assigneeOpenId && !task.assignees.some((assignee) => assignee.open_id === filter.assigneeOpenId)) return false;
    if (filter.dueBeforeMs != null && (task.due_ms == null || task.due_ms >= filter.dueBeforeMs)) return false;
    if (filter.overdue && (task.completed || task.due_ms == null || task.due_ms >= now)) return false;
    return true;
  });
}

export async function executeTool(tool: string, raw: unknown, ctx: ToolContext): Promise<unknown> {
  if (!isTool(tool)) throw new ClientError(`Unknown tool: ${tool}`);
  const now = ctx.now ?? Date.now;
  switch (tool) {
    case "list_chats": {
      const input = listChatsSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return ctx.lark.listChats(input);
    }
    case "send_message": {
      const input = sendMessageSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return sendMessage(input, ctx.lark);
    }
    case "find_user": {
      const input = findUserSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return findUser(input.email, ctx.lark);
    }
    case "list_tasklists": {
      const input = listTasklistsSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return ctx.lark.listTasklists(input);
    }
    case "create_task": {
      const input = createTaskSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      const assigneeOpenIds = input.assignee_emails?.length ? await requireOpenIds(ctx.lark, input.assignee_emails) : undefined;
      return present(await ctx.lark.createTask({
        summary: input.summary,
        description: input.description,
        dueMs: input.due ? dueToTimestamp(input.due) : undefined,
        assigneeOpenIds,
        tasklistGuid: input.tasklist_guid,
      }));
    }
    case "update_task": {
      const input = updateTaskSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return present(await updateTask(input, ctx.lark, now));
    }
    case "get_task": {
      const input = getTaskSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return present(await ctx.lark.getTask(input.task_guid));
    }
    case "list_tasks": {
      const input = listTasksSchema.parse(raw);
      assertAllowed(ctx.role, tool);
      return listTasks(input, ctx.lark, now);
    }
    default:
      throw new ClientError(`Unknown tool: ${tool}`);
  }
}

function assertAllowed(role: Role, tool: ToolName): void {
  if (!allows(role, tool)) throw new ClientError(`This key is ${role} and cannot call ${tool}.`);
}

async function requireOpenIds(lark: LarkClient, emails: string[]): Promise<string[]> {
  const unique = [...new Set(emails)];
  const found = await lark.openIdsByEmail(unique);
  const missing = unique.filter((email) => !found.has(email));
  if (missing.length) {
    throw new ClientError(
      `No Lark user for ${missing.join(", ")}. Check the address, or ask an admin to add them to this Lark app's availability.`,
    );
  }
  return unique.map((email) => found.get(email)!);
}

async function sendMessage(input: z.infer<typeof sendMessageSchema>, lark: LarkClient): Promise<unknown> {
  const toUser = Boolean(input.email);
  const receiveId = toUser ? (await requireOpenIds(lark, [input.email!]))[0] : input.chat_id!;
  const sent = await lark.sendMessage({
    receiveId,
    receiveIdType: toUser ? "open_id" : "chat_id",
    text: input.markdown ? undefined : input.text,
    markdown: input.markdown,
  });
  return { message_id: sent.message_id, receive_id: receiveId, receive_id_type: toUser ? "open_id" : "chat_id" };
}

async function findUser(email: string, lark: LarkClient): Promise<unknown> {
  const [openId] = await requireOpenIds(lark, [email]);
  try {
    const name = await lark.userName(openId);
    return { email, open_id: openId, name };
  } catch (error) {
    if (error instanceof LarkError) return { email, open_id: openId, name: "", warning: error.message };
    throw error;
  }
}

async function updateTask(input: z.infer<typeof updateTaskSchema>, lark: LarkClient, now: () => number): Promise<Task> {
  const patch: Record<string, unknown> = {};
  const fields: string[] = [];
  if (input.summary) {
    patch.summary = input.summary;
    fields.push("summary");
  }
  if (input.due) {
    patch.due = { timestamp: String(dueToTimestamp(input.due)), is_all_day: false };
    fields.push("due");
  }
  if (input.complete !== undefined) {
    patch.completed_at = input.complete ? String(now()) : "0";
    fields.push("completed_at");
  }
  if (input.assignee_emails) {
    const want = input.assignee_emails.length ? await requireOpenIds(lark, input.assignee_emails) : [];
    const current = await lark.getTask(input.task_guid);
    const have = new Set(current.assignees.map((assignee) => assignee.open_id));
    const next = new Set(want);
    await lark.addMembers(input.task_guid, [...next].filter((id) => !have.has(id)));
    await lark.removeMembers(input.task_guid, [...have].filter((id) => !next.has(id)));
  }
  if (fields.length) await lark.patchTask(input.task_guid, patch, fields);
  return lark.getTask(input.task_guid);
}

async function listTasks(input: z.infer<typeof listTasksSchema>, lark: LarkClient, now: () => number): Promise<unknown> {
  const completed = input.completed === undefined && input.overdue ? false : input.completed;
  const assigneeOpenId = input.assignee_email ? (await requireOpenIds(lark, [input.assignee_email]))[0] : undefined;
  const page = await lark.listTasks({
    tasklistGuid: input.tasklist_guid,
    page_token: input.page_token,
    page_size: input.page_size,
    completed,
    ensureMembers: Boolean(input.assignee_email),
    ensureDue: Boolean(input.due_before || input.overdue),
  });
  return {
    tasks: filterTasks(page.tasks, {
      assigneeOpenId,
      dueBeforeMs: input.due_before ? malaysiaDateStart(input.due_before) : undefined,
      overdue: input.overdue,
    }, now()).map(present),
    has_more: page.has_more,
    page_token: page.page_token,
  };
}

function present(task: Task): Omit<Task, "due_ms"> {
  const { due_ms: _due, ...rest } = task;
  return rest;
}
