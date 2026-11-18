import { createPgStore, makeSql, migrate } from "./db";
import { redactUrl, readServerEnv } from "./env";
import { createLark } from "./lark";
import { createHandler, startHttp } from "./server";

async function main(): Promise<void> {
  const env = readServerEnv();
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: "migrating", database: redactUrl(env.databaseUrl) }));
  await migrate(env.databaseUrl, (line) => console.log(JSON.stringify({ t: new Date().toISOString(), msg: line })));

  const sql = makeSql(env.databaseUrl);
  const handler = createHandler({
    store: createPgStore(sql),
    lark: createLark({ appId: env.larkAppId, appSecret: env.larkAppSecret, apiBase: env.larkApiBase }),
    rateLimitPerMin: env.rateLimitPerMin,
  });
  const running = await startHttp(handler, env.port);
  console.log(JSON.stringify({ t: new Date().toISOString(), msg: "listening", port: env.port }));

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
    running.close().finally(() => {
      sql.end({ timeout: 5 }).finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "start failed";
  console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", msg: message }));
  process.exit(1);
});
