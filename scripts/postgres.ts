import { existsSync } from "node:fs";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";

export interface LocalPostgres {
  url(database: string): string;
  create(database: string): Promise<void>;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  if (address === null || typeof address === "string") throw new Error("no free port");
  return address.port;
}

export async function startPostgres(folder: string, keep: boolean): Promise<LocalPostgres> {
  const port = await freePort();
  const output: string[] = [];
  const server = new EmbeddedPostgres({
    databaseDir: folder,
    port,
    user: "payonce",
    password: "payonce",
    persistent: keep,
    autoRehydrateSymlinks: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: (line) => output.push(String(line)),
    onError: (line) => output.push(String(line)),
  });
  try {
    if (!existsSync(`${folder}/PG_VERSION`)) await server.initialise();
    await server.start();
  } catch (error) {
    throw new Error(`Postgres did not start\n${output.join("")}`, { cause: error });
  }
  const url = (database: string) => `postgres://payonce:payonce@127.0.0.1:${port}/${database}`;
  return { url, create: (name) => server.createDatabase(name), stop: () => server.stop() };
}
