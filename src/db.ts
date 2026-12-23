import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function connect(url: string): Db {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  pool.on("error", (error) => console.error(`database connection lost: ${error.message}`));
  return pool;
}

export async function inTx<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query("begin");
    const result = await work(tx);
    await tx.query("commit");
    return result;
  } catch (error) {
    await tx.query("rollback").catch((failure: Error) => {
      broken = failure;
    });
    throw error;
  } finally {
    tx.release(broken);
  }
}

export async function migrate(db: Db): Promise<void> {
  const folder = new URL("../migrations/", import.meta.url);
  const files = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();
  await inTx(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(7140301)");
    await tx.query("create table if not exists schema_migrations (name text primary key)");
    const { rows } = await tx.query<{ name: string }>("select name from schema_migrations");
    const applied = new Set(rows.map((row) => row.name));
    for (const name of files) {
      if (applied.has(name)) continue;
      await tx.query(await readFile(new URL(name, folder), "utf8"));
      await tx.query("insert into schema_migrations (name) values ($1)", [name]);
    }
  });
}
