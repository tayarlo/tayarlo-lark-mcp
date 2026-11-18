import { newKeyMaterial, validateKeyInput } from "./auth";
import { createPgStore, makeSql } from "./db";
import type { KeyRow } from "./db";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg?.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    out[key] = value;
  }
  return out;
}

function when(value: Date | string | null): string {
  if (!value) return "-";
  return value instanceof Date ? value.toISOString() : String(value);
}

function line(row: KeyRow): string {
  const state = row.revoked_at ? `revoked ${when(row.revoked_at)}` : "active";
  return `${row.id}  ${row.prefix}  ${row.role.padEnd(8)}  ${row.email}  ${row.name}  created ${when(row.created_at)}  used ${when(row.last_used_at)}  ${state}`;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  const [cmd, ...rest] = process.argv.slice(2);
  const sql = makeSql(databaseUrl, 1);
  const store = createPgStore(sql);
  try {
    if (cmd === "create") {
      const flag = flags(rest);
      if (!flag.name || !flag.email || !flag.role) throw new Error("Required: --name --email --role");
      const input = validateKeyInput({ name: flag.name, email: flag.email, role: flag.role });
      for (let attempt = 0; attempt < 3; attempt++) {
        const fresh = newKeyMaterial();
        try {
          const row = await store.insertKey({ ...input, key_hash: fresh.hash, prefix: fresh.prefix });
          console.log(`\n  id:     ${row.id}`);
          console.log(`  prefix: ${row.prefix}`);
          console.log(`  name:   ${row.name}`);
          console.log(`  email:  ${row.email}`);
          console.log(`  role:   ${row.role}`);
          console.log(`\n  key:    ${fresh.key}`);
          console.log("\n  This is the only time the key is shown. Store it now.\n");
          return;
        } catch (error) {
          if ((error as { code?: string }).code === "23505" && attempt < 2) continue;
          throw error;
        }
      }
      throw new Error("Could not allocate a key.");
    }
    if (cmd === "list") {
      if (rest.length) throw new Error("keys:list takes no arguments.");
      const rows = await store.listKeys();
      if (!rows.length) console.log("\n  (no keys)\n");
      for (const row of rows) console.log(line(row));
      return;
    }
    if (cmd === "revoke") {
      const flag = flags(rest);
      const id = flag.id?.trim();
      if (!id || !UUID.test(id)) throw new Error("Pass --id with the key uuid from keys:list.");
      const result = await store.revokeKey(id);
      if (!result) throw new Error("No key with that id.");
      console.log(`\n  ${result.already ? "already revoked" : "revoked"} ${result.row.prefix} (${result.row.name}, ${result.row.email})\n`);
      return;
    }
    throw new Error("Usage: keys:create | keys:list | keys:revoke");
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error(`\n  ${error instanceof Error ? error.message : "Failed"}\n`);
  process.exitCode = 1;
});
