import { clip } from "./errors";

/** One line for the audit table. Message text is kept to 200 characters; the whole line to 300. */
export function auditTarget(tool: string, args: Record<string, unknown>): string {
  const flat = (value: unknown) => clip(String(value ?? "").replace(/\s+/g, " ").trim(), 200);
  switch (tool) {
    case "send_message": {
      const who = args.chat_id ? `chat:${flat(args.chat_id)}` : `email:${flat(args.email)}`;
      const body = flat(args.markdown ?? args.text ?? "");
      return clip(`${who} body:${body}`, 300);
    }
    case "find_user":
      return clip(`email:${flat(args.email)}`, 300);
    case "list_chats":
    case "list_tasklists":
      return clip(`page:${flat(args.page_token || "start")}`, 300);
    case "create_task":
      return clip(`summary:${flat(args.summary)} list:${flat(args.tasklist_guid || "-")}`, 300);
    case "update_task":
      return clip(
        `task:${flat(args.task_guid)} complete:${String(args.complete ?? "-")} summary:${flat(args.summary || "-")} due:${flat(args.due || "-")}`,
        300,
      );
    case "get_task":
      return clip(`task:${flat(args.task_guid)}`, 300);
    case "list_tasks":
      return clip(
        `list:${flat(args.tasklist_guid)} completed:${String(args.completed ?? "-")} assignee:${flat(args.assignee_email || "-")} due_before:${flat(args.due_before || "-")} overdue:${String(args.overdue ?? "-")}`,
        300,
      );
    default:
      return clip(tool, 300);
  }
}
