import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPostgres } from "../scripts/postgres.ts";

const chosen = process.argv.slice(2);
const files = chosen.length > 0 ? chosen : globSync("test/*.test.ts").sort();
const postgres = await startPostgres(await mkdtemp(join(tmpdir(), "payonce-")), false);
const child = spawn(
  process.execPath,
  ["--test", "--test-concurrency=2", "--test-timeout=600000", ...files],
  { stdio: "inherit", env: { ...process.env, TEST_POSTGRES_URL: postgres.url("postgres") } },
);
const code = await new Promise<number>((resolve) =>
  child.on("exit", (status) => resolve(status ?? 1)),
);
await postgres.stop();
process.exitCode = code;
