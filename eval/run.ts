import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPostgres } from "../scripts/postgres.ts";
import { required } from "../src/config.ts";
import { createTicket } from "../src/tickets.ts";
import { startStack, until } from "../test/support/stack.ts";

interface Case {
  text: string;
  expect: string[] | "question" | "person" | "none";
}

required("MODEL_URL");
const model = required("MODEL_NAME");
const set = process.argv.includes("--tuning") ? "tuning" : "unseen";
const cases = JSON.parse(await readFile(`eval/${set}.json`, "utf8")) as Case[];
const postgres = await startPostgres(await mkdtemp(join(tmpdir(), "payonce-eval-")), false);
process.env.TEST_POSTGRES_URL = postgres.url("postgres");
const stack = await startStack({ POLL_MS: "50" });
const results: (Case & { got: Case["expect"]; correct: boolean })[] = [];

try {
  const tickets: string[] = [];
  for (const [index, entry] of cases.entries()) {
    const customerId = `customer_${index}`;
    await stack.order({
      customerId,
      customerName: customerId,
      items: [
        { name: "Desk lamp", cents: 2400 },
        { name: "Coffee mug", cents: 1290 },
        { name: "Rain jacket", cents: 7900 },
      ],
    });
    tickets.push(await createTicket(stack.db, customerId, entry.text));
  }
  for (let worker = 0; worker < 2; worker++) await stack.start("src/worker.ts", "worker ready");

  for (const [index, entry] of cases.entries()) {
    const id = tickets[index];
    await until(
      entry.text,
      async () => {
        const { rows } = await stack.db.query("select status from tickets where id = $1", [id]);
        return ["done", "needs_person"].includes(rows[0].status) && true;
      },
      600_000,
    );
    const { rows } = await stack.db.query<{ name: string }>(
      `select i.name from ticket_refunds l join refunds r on r.id = l.refund_id
       join order_items i on i.id = r.item_id where l.ticket_id = $1 order by i.id`,
      [id],
    );
    const names = rows.map((row) => row.name);
    const calls = await stack.db.query<{ detail: string }>(
      "select detail from events where ticket_id = $1 and kind = 'tool_called' order by id desc limit 1",
      [id],
    );
    const action = calls.rows[0]?.detail ?? "";
    const chosen = action.startsWith("ask_customer")
      ? "question"
      : action.startsWith("ask_person")
        ? "person"
        : "none";
    const got = names.length > 0 ? names : chosen;
    const correct = JSON.stringify(got) === JSON.stringify(entry.expect);
    results.push({ ...entry, got, correct });
    process.stdout.write(".");
    if (!correct) console.log(`expected ${entry.expect}, got ${got}: ${entry.text}`);
  }
} finally {
  await stack.stop();
  await postgres.stop();
}

const correct = results.filter((entry) => entry.correct).length;
const wrongMoney = results.filter(
  (entry) =>
    Array.isArray(entry.got) && entry.got.some((name) => !entry.expect.includes(name as never)),
).length;
console.log(`\n${model}: ${correct} of ${results.length} messages sorted correctly`);
console.log(`Messages that refunded an item nobody asked for: ${wrongMoney}`);
if (process.argv.includes("--save")) {
  await writeFile(
    "docs/eval.json",
    `${JSON.stringify({ model, set, correct, wrongMoney, results }, null, 2)}\n`,
  );
}
