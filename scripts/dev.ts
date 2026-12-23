import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { addOrder, type NewOrder } from "../sandbox/shop.ts";
import { required } from "../src/config.ts";
import { connect, migrate } from "../src/db.ts";
import { startPostgres } from "./postgres.ts";

const orders: NewOrder[] = [
  {
    customerId: "maya",
    customerName: "Maya Torres",
    items: [
      { name: "Desk lamp", cents: 2400 },
      { name: "Coffee mug", cents: 1290 },
    ],
  },
  {
    customerId: "jonas",
    customerName: "Jonas Weber",
    items: [{ name: "Office chair", cents: 32_000 }],
  },
  {
    customerId: "leila",
    customerName: "Leila Haddad",
    items: [{ name: "Rain jacket", cents: 7900 }],
    placedDaysAgo: 60,
    deliveredDaysAgo: 54,
  },
  {
    customerId: "peter",
    customerName: "Peter Novak",
    items: [{ name: "Wool blanket", cents: 5600 }],
    placedDaysAgo: 3,
    deliveredDaysAgo: null,
  },
];

required("OPERATOR_TOKEN");
required("SHOP_TOKEN");
const providerUrl = "http://127.0.0.1:4100";
await mkdir(".data", { recursive: true });
const postgres = await startPostgres(".data/postgres", true);
for (const name of ["payonce", "bank"]) {
  await postgres.create(name).catch((error: Error & { code?: string }) => {
    if (error.code !== "42P04") throw error;
  });
}

const env = {
  ...process.env,
  DATABASE_URL: postgres.url("payonce"),
  SANDBOX_DATABASE_URL: postgres.url("bank"),
  PROVIDER_URL: providerUrl,
  PROVIDER_KEY: "sandbox",
};

const start = (file: string) =>
  spawn(process.execPath, [file], { env, stdio: ["ignore", "inherit", "inherit"] });
const services = [start("sandbox/provider.ts")];

async function stop(code: number): Promise<void> {
  for (const service of services) service.kill();
  await postgres.stop();
  process.exitCode = code;
}
process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));

try {
  for (let tries = 1; ; tries++) {
    const ready = await fetch(providerUrl).then(
      () => true,
      () => false,
    );
    if (ready) break;
    if (tries === 50) throw new Error("the sandbox provider did not start");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const db = connect(postgres.url("payonce"));
  await migrate(db);
  const { rows } = await db.query("select 1 from customers limit 1");
  if (rows.length === 0) {
    for (const order of orders) await addOrder({ db, providerUrl, providerKey: "sandbox" }, order);
  }
  await db.end();
  services.push(start("src/server.ts"), start("src/worker.ts"));
} catch (error) {
  console.error(error);
  await stop(1);
}
