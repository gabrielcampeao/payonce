import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPostgres } from "../scripts/postgres.ts";
import { operatorRefund } from "../src/refunds.ts";
import { type Env, type Service, startStack, until } from "../test/support/stack.ts";
import { drawChart } from "./chart.ts";
import { type Fault, startProxy } from "./proxy.ts";

const count = Number(process.argv[2] ?? 20);
const together = 4;

const workers = {
  "Retries only": { file: "drill/plain.ts", env: {} },
  "Retries with a key": { file: "drill/plain.ts", env: { SEND_KEY: "yes" } },
  Payonce: { file: "src/worker.ts", env: { MODEL_URL: "" } },
} satisfies Record<string, { file: string; env: Env }>;

const faults: { name: string; fault: Fault; times?: number; env?: Env }[] = [
  { name: "Nothing goes wrong", fault: "none" },
  { name: "The provider is down for three tries", fault: "provider_down", times: 3 },
  { name: "The provider pays, but its reply is lost", fault: "lost_reply" },
  { name: "The provider pays, then answers with an error", fault: "error_after_commit" },
  { name: "The request arrives after the timeout", fault: "late_commit" },
  { name: "The network delivers the request twice", fault: "sent_twice" },
  { name: "The worker is killed right after paying", fault: "worker_killed" },
  {
    name: "The reply is lost and the key expires",
    fault: "lost_reply",
    env: { RETRY_BASE_MS: "1200", SANDBOX_KEY_LIFETIME_MS: "500" },
  },
];

interface Result {
  fault: string;
  worker: string;
  repeated: number;
  unpaid: number;
  unrecorded: number;
}

async function measure(
  scenario: (typeof faults)[number],
  name: keyof typeof workers,
): Promise<Result> {
  const stack = await startStack({
    PROVIDER_TIMEOUT_MS: "400",
    LEASE_MS: "800",
    RETRY_BASE_MS: "50",
    POLL_MS: "20",
    ...scenario.env,
  });
  const { file, env } = workers[name];
  let current: Service | undefined;
  const proxy = await startProxy({
    target: stack.providerUrl,
    delayMs: 600,
    fault: (_reference, attempt) => (attempt <= (scenario.times ?? 1) ? scenario.fault : "none"),
    kill: async () => {
      await current?.kill();
      current = await start();
    },
  });
  const start = () => stack.start(file, "worker ready", { ...env, PROVIDER_URL: proxy.url });

  try {
    for (let index = 0; index < count; index++) {
      const { items } = await stack.order({
        customerId: "ana",
        customerName: "Ana",
        items: [
          { name: "Desk lamp", cents: 2400 },
          { name: "Bookcase", cents: 90_000 },
        ],
      });
      await operatorRefund(stack.db, items[0]?.id ?? "", "damaged");
    }
    current = await start();
    await until(
      `${name}: ${scenario.name}`,
      async () => {
        const { rows } = await stack.db.query(
          "select count(*)::int as open from refunds where status in ('approved', 'sending')",
        );
        return rows[0].open === 0;
      },
      180_000,
    );
    await proxy.settled();
    const { rows } = await stack.bank.query<{ total: number }>(
      "select count(*)::int as total from refunds group by reference",
    );
    const ledger = await stack.db.query<{ total: number }>(
      "select count(*)::int as total from refunds where status = 'paid'",
    );
    return {
      fault: scenario.name,
      worker: name,
      repeated: rows.filter((row) => row.total > 1).length,
      unpaid: count - rows.length,
      unrecorded: count - (ledger.rows[0]?.total ?? 0),
    };
  } finally {
    await stack.stop();
    await proxy.close();
  }
}

const postgres = await startPostgres(await mkdtemp(join(tmpdir(), "payonce-drill-")), false);
process.env.TEST_POSTGRES_URL = postgres.url("postgres");
const names = Object.keys(workers) as (keyof typeof workers)[];
const queue = faults.flatMap((fault) => names.map((name) => ({ fault, name })));
const results: Result[] = [];
try {
  await Promise.all(
    Array.from({ length: together }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        results.push(await measure(job.fault, job.name));
      }
    }),
  );
} finally {
  await postgres.stop();
}

const repeated = (fault: string, worker: string) =>
  results.find((entry) => entry.fault === fault && entry.worker === worker)?.repeated ?? Number.NaN;
const lines = [
  `| What goes wrong | ${names.join(" | ")} |`,
  `| --- | ${names.map(() => "---:").join(" | ")} |`,
  ...faults.map(
    ({ name }) => `| ${name} | ${names.map((worker) => repeated(name, worker)).join(" | ")} |`,
  ),
];
console.log(`\nRefunds paid more than once, out of ${count}:\n\n${lines.join("\n")}\n`);
const unpaid = results.reduce((total, entry) => total + entry.unpaid, 0);
console.log(`Refunds that never reached the bank: ${unpaid}`);

if (process.argv.includes("--save")) {
  const rows = faults.map(({ name }) => ({
    fault: name,
    repeated: names.map((worker) => repeated(name, worker)),
  }));
  await writeFile("docs/drill.svg", drawChart(names, rows, count));
}
const payonce = results.filter((entry) => entry.worker === "Payonce");
if (unpaid > 0 || payonce.some((entry) => entry.repeated > 0 || entry.unrecorded > 0)) {
  process.exitCode = 1;
}
