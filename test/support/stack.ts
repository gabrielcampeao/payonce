import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { addOrder, type NewOrder, type Shop } from "../../sandbox/shop.ts";
import { freePort } from "../../scripts/postgres.ts";
import { connect, type Db, migrate } from "../../src/db.ts";

export type Env = Record<string, string>;

export interface Service {
  child: ChildProcess;
  output(): string;
  kill(): Promise<void>;
}

export async function run(file: string, env: Env, ready: string): Promise<Service> {
  const child = spawn(process.execPath, [file], { env: { ...process.env, ...env } });
  let output = "";
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      output += chunk;
      if (output.includes(ready)) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => reject(new Error(`${file} stopped with ${code}\n${output}`)));
  });
  return {
    child,
    output: () => output,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

export async function until<T>(
  what: string,
  check: () => Promise<T | undefined | false | null>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export interface Stack extends Shop {
  bank: Db;
  env: Env;
  order(order: NewOrder): ReturnType<typeof addOrder>;
  start(file: string, ready: string, extra?: Env): Promise<Service>;
  stop(): Promise<void>;
}

export async function startStack(extra: Env = {}): Promise<Stack> {
  const adminUrl = process.env.TEST_POSTGRES_URL;
  if (!adminUrl) throw new Error("run the tests with npm test");
  const admin = connect(adminUrl);
  const suffix = randomBytes(5).toString("hex");
  const urls = ["app", "bank"].map((name) => {
    const url = new URL(adminUrl);
    url.pathname = `/${name}_${suffix}`;
    return url.href;
  }) as [string, string];
  await admin.query(`create database app_${suffix}`);
  await admin.query(`create database bank_${suffix}`);
  await admin.end();

  const [appUrl, bankUrl] = urls;
  const db = connect(appUrl);
  await migrate(db);
  const bank = connect(bankUrl);
  const port = await freePort();
  const env: Env = {
    DATABASE_URL: appUrl,
    SANDBOX_DATABASE_URL: bankUrl,
    SANDBOX_PORT: String(port),
    PROVIDER_URL: `http://127.0.0.1:${port}`,
    PROVIDER_KEY: "sandbox",
    OPERATOR_TOKEN: "operator",
    SHOP_TOKEN: "shop",
    ...extra,
  };
  const services: Service[] = [];
  const start: Stack["start"] = async (file, ready, more = {}) => {
    const service = await run(file, { ...env, ...more }, ready);
    services.push(service);
    return service;
  };
  await start("sandbox/provider.ts", "provider ready");
  const shop: Shop = { db, providerUrl: `http://127.0.0.1:${port}`, providerKey: "sandbox" };
  return {
    ...shop,
    bank,
    env,
    start,
    order: (order) => addOrder(shop, order),
    stop: async () => {
      await Promise.all(services.map((service) => service.kill()));
      await db.end();
      await bank.end();
    },
  };
}
