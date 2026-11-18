import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import type { Role } from "./auth";

export type Sql = ReturnType<typeof postgres>;

export type KeyRow = {
  id: string;
  name: string;
  email: string;
  role: Role;
  prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
};

export type AuditEntry = {
  api_key_id: string;
  tool: string;
  target: string;
  success: boolean;
};

export interface Store {
  ping(): Promise<void>;
  findKeyByHash(hash: string): Promise<KeyRow | null>;
  touchKey(id: string): Promise<void>;
  insertKey(input: { name: string; email: string; role: Role; key_hash: string; prefix: string }): Promise<KeyRow>;
  listKeys(): Promise<KeyRow[]>;
  revokeKey(id: string): Promise<{ row: KeyRow; already: boolean } | null>;
  audit(entry: AuditEntry): Promise<void>;
}

const KEY_COLUMNS = `id, name, email, role, prefix, created_at, last_used_at, revoked_at`;

export function makeSql(databaseUrl: string, max = 4): Sql {
  return postgres(databaseUrl, {
    max,
    connect_timeout: 10,
    idle_timeout: 20,
    onnotice: () => {},
  });
}

export function createPgStore(sql: Sql): Store {
  return {
    async ping() {
      await sql`select 1`;
    },
    async findKeyByHash(hash) {
      const [row] = await sql<KeyRow[]>`select ${sql.unsafe(KEY_COLUMNS)} from api_keys where key_hash = ${hash}`;
      return row ?? null;
    },
    async touchKey(id) {
      await sql`update api_keys set last_used_at = now() where id = ${id} and revoked_at is null`;
    },
    async insertKey(input) {
      const [row] = await sql<KeyRow[]>`insert into api_keys (name, email, role, key_hash, prefix)
        values (${input.name}, ${input.email}, ${input.role}, ${input.key_hash}, ${input.prefix})
        returning ${sql.unsafe(KEY_COLUMNS)}`;
      if (!row) throw new Error("Could not store the key.");
      return row;
    },
    async listKeys() {
      return sql<KeyRow[]>`select ${sql.unsafe(KEY_COLUMNS)} from api_keys order by created_at desc, id`;
    },
    async revokeKey(id) {
      const [found] = await sql<KeyRow[]>`select ${sql.unsafe(KEY_COLUMNS)} from api_keys where id = ${id}`;
      if (!found) return null;
      if (found.revoked_at) return { row: found, already: true };
      const [row] = await sql<KeyRow[]>`update api_keys set revoked_at = now()
        where id = ${id} and revoked_at is null
        returning ${sql.unsafe(KEY_COLUMNS)}`;
      return { row: row ?? found, already: false };
    },
    async audit(entry) {
      await sql`insert into audit_log (api_key_id, tool, target, success)
        values (${entry.api_key_id}, ${entry.tool}, ${entry.target}, ${entry.success})`;
    },
  };
}

const MIGRATION_RE = /^\d{3}-[a-z0-9-]+\.sql$/;
const MIGRATION_DIR = path.join(process.cwd(), "db", "migrations");

/** Apply pending SQL files. One connection, so the advisory lock is held for the whole run. */
export async function migrate(databaseUrl: string, log: (line: string) => void = console.log): Promise<void> {
  const sql = makeSql(databaseUrl, 1);
  try {
    await sql`select pg_advisory_lock(hashtext('tayarlo-lark-mcp'))`;
    await sql`create table if not exists schema_migrations (
      name text primary key,
      sha256 text not null,
      applied_at timestamptz not null default now()
    )`;
    const files = (await readdir(MIGRATION_DIR)).filter((name) => MIGRATION_RE.test(name)).sort();
    const applied = new Map(
      (await sql<{ name: string; sha256: string }[]>`select name, sha256 from schema_migrations`).map((row) => [row.name, row.sha256]),
    );
    for (const name of files) {
      const text = await readFile(path.join(MIGRATION_DIR, name), "utf8");
      if (!/^--\s*rollback:/im.test(text)) throw new Error(`${name} has no '-- rollback:' header`);
      const sha = createHash("sha256").update(text).digest("hex");
      const seen = applied.get(name);
      if (seen) {
        if (seen !== sha) throw new Error(`${name} was already applied with a different checksum. Add a new file instead of editing it.`);
        continue;
      }
      await sql.begin(async (tx) => {
        await tx.unsafe(text);
        await tx`insert into schema_migrations (name, sha256) values (${name}, ${sha})`;
      });
      log(`applied ${name}`);
    }
  } finally {
    await sql.end();
  }
}
