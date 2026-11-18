export type ServerEnv = {
  port: number;
  databaseUrl: string;
  larkAppId: string;
  larkAppSecret: string;
  larkApiBase: string;
  rateLimitPerMin: number;
};

const DEFAULT_BASE = "https://open.larksuite.com/open-apis";

export function readServerEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  const missing = ["DATABASE_URL", "LARK_APP_ID", "LARK_APP_SECRET"].filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing environment: ${missing.join(", ")}`);

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");

  const larkApiBase = (env.LARK_API_BASE?.trim() || DEFAULT_BASE).replace(/\/$/, "");
  if (larkApiBase.includes("feishu.cn")) {
    throw new Error("LARK_API_BASE must be international Lark (open.larksuite.com), not feishu.cn.");
  }

  const rateLimitPerMin = env.RATE_LIMIT_PER_MIN?.trim() ? Number(env.RATE_LIMIT_PER_MIN) : 60;
  if (!Number.isInteger(rateLimitPerMin) || rateLimitPerMin < 1 || rateLimitPerMin > 10_000) {
    throw new Error("RATE_LIMIT_PER_MIN must be an integer from 1 to 10000.");
  }

  return {
    port,
    databaseUrl: env.DATABASE_URL!.trim(),
    larkAppId: env.LARK_APP_ID!.trim(),
    larkAppSecret: env.LARK_APP_SECRET!.trim(),
    larkApiBase,
    rateLimitPerMin,
  };
}

export function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]*@/, "//");
}
