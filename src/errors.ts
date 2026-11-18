import { ZodError } from "zod";

/** A failure we can show to the caller. The message must already be safe to return. */
export class ClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientError";
  }
}

/** Lark answered with a non-zero `code`, or with something that was not a Lark JSON body. */
export class LarkError extends ClientError {
  readonly code: number;

  constructor(code: number, msg: string, hint?: string) {
    super(hint ? `Lark ${code}: ${msg.replace(/[. ]+$/, "")}. ${hint}` : `Lark ${code}: ${msg}`);
    this.name = "LarkError";
    this.code = code;
  }
}

/** HTTP-layer failure (auth, rate limit). Not a tool result. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function publicMessage(e: unknown): string {
  if (e instanceof ZodError) {
    return e.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
  }
  if (e instanceof ClientError) return e.message;
  const detail = e instanceof Error ? e.message : "error";
  console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg: clip(detail, 200) }));
  return "Could not complete the request.";
}

export function clip(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, max).join("")}…`;
}
