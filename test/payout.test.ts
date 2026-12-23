import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Fault, type FaultProxy, startProxy } from "../drill/proxy.ts";
import { operatorRefund } from "../src/refunds.ts";
import { type Env, type Service, type Stack, startStack, until } from "./support/stack.ts";

const fast: Env = {
  PROVIDER_TIMEOUT_MS: "400",
  LEASE_MS: "800",
  RETRY_BASE_MS: "100",
  POLL_MS: "50",
};

let stack: Stack;
before(async () => {
  stack = await startStack({ ...fast, SANDBOX_KEY_LIFETIME_MS: "3000" });
});
after(() => stack.stop());

async function newRefund(cents = 2400): Promise<string> {
  const { items } = await stack.order({
    customerId: "ana",
    customerName: "Ana",
    items: [
      { name: "Desk lamp", cents },
      { name: "Bookcase", cents: 90_000 },
    ],
  });
  const result = await operatorRefund(stack.db, items[0]?.id ?? "", "damaged");
  assert.ok(result?.created);
  return result.refund.id;
}

async function state(id: string) {
  const { rows } = await stack.db.query(
    "select status, attempts, provider_refund_id, last_error from refunds where id = $1",
    [id],
  );
  return rows[0];
}

async function inBank(id: string): Promise<string[]> {
  const { rows } = await stack.bank.query("select id from refunds where reference = $1", [id]);
  return rows.map((row) => row.id);
}

const settled = (id: string) =>
  until(`refund ${id}`, async () => {
    const current = await state(id);
    return ["paid", "failed"].includes(current.status) && current;
  });

async function paidOnce(id: string, proxy: FaultProxy) {
  const current = await settled(id);
  await proxy.settled();
  assert.equal(current.status, "paid");
  assert.deepEqual(await inBank(id), [current.provider_refund_id]);
  const { rows } = await stack.db.query(
    "select count(*)::int as total from events where refund_id = $1 and kind = 'refund_paid'",
    [id],
  );
  assert.equal(rows[0].total, 1);
}

async function withFault(
  fault: Fault,
  body: (proxy: FaultProxy) => Promise<void>,
  options: {
    times?: number;
    delayMs?: number;
    env?: Env;
    workers?: number;
    lookupDelayMs?: () => number;
  } = {},
) {
  let worker: Service | undefined;
  const proxy = await startProxy({
    target: stack.providerUrl,
    delayMs: options.delayMs ?? 900,
    lookupDelayMs: options.lookupDelayMs ?? (() => 0),
    fault: (_reference, attempt) => (attempt <= (options.times ?? 1) ? fault : "none"),
    kill: async () => {
      await worker?.kill();
      worker = await start();
    },
  });
  const start = () =>
    stack.start("src/worker.ts", "worker ready", { PROVIDER_URL: proxy.url, ...options.env });
  const others: Service[] = [];
  try {
    worker = await start();
    for (let extra = 1; extra < (options.workers ?? 1); extra++) others.push(await start());
    await body(proxy);
  } finally {
    await Promise.all([worker, ...others].map((service) => service?.kill()));
    await proxy.close();
  }
}

for (const fault of [
  "none",
  "lost_reply",
  "late_commit",
  "sent_twice",
  "error_after_commit",
] as const) {
  test(`${fault}: one refund reaches the bank`, () =>
    withFault(fault, async (proxy) => paidOnce(await newRefund(), proxy)));
}

test("provider_down: the refund waits and is sent when the provider returns", () =>
  withFault(
    "provider_down",
    async (proxy) => {
      const id = await newRefund();
      await paidOnce(id, proxy);
      assert.equal(proxy.attempts(id), 4);
    },
    { times: 3 },
  ));

test("a ticket whose refund was sent goes back ahead of newer tickets", () =>
  withFault("none", async (proxy) => {
    const id = await newRefund();
    const { rows } = await stack.db.query(
      `insert into tickets (customer_id, message, status, waiting_on)
       values ('ana', 'older', 'waiting', $1) returning id`,
      [id],
    );
    const newer = await stack.db.query(
      "insert into tickets (customer_id, message) values ('ana', 'newer') returning available_at",
    );
    await paidOnce(id, proxy);
    const older = await stack.db.query("select status, available_at from tickets where id = $1", [
      rows[0].id,
    ]);
    assert.equal(older.rows[0].status, "queued");
    assert.ok(older.rows[0].available_at < newer.rows[0].available_at);
  }));

test("a long outage frees the waiting ticket and the refund still goes out once", () =>
  withFault(
    "provider_down",
    async (proxy) => {
      const id = await newRefund();
      const { rows } = await stack.db.query(
        `insert into tickets (customer_id, message, status, waiting_on)
         values ('ana', 'hello', 'waiting', $1) returning id`,
        [id],
      );
      await until("the ticket", async () => {
        const ticket = await stack.db.query("select status from tickets where id = $1", [
          rows[0].id,
        ]);
        return ticket.rows[0].status === "queued";
      });
      assert.equal((await state(id)).status, "sending");
      await paidOnce(id, proxy);
    },
    { times: 6 },
  ));

test("a ticket is freed even if the worker died in the try that should have freed it", () =>
  withFault(
    "provider_down",
    async () => {
      const id = await newRefund();
      await stack.db.query("update refunds set status = 'sending', attempts = 5 where id = $1", [
        id,
      ]);
      const { rows } = await stack.db.query(
        `insert into tickets (customer_id, message, status, waiting_on)
         values ('ana', 'hello', 'waiting', $1) returning id`,
        [id],
      );
      await until("the freed ticket", async () => {
        const found = await stack.db.query("select status from tickets where id = $1", [
          rows[0].id,
        ]);
        return found.rows[0].status !== "waiting";
      });
      assert.equal((await state(id)).status, "sending");
      await settled(id);
    },
    { times: 2, env: { RETRY_BASE_MS: "30" } },
  ));

test("worker_killed: a new process finishes without paying again", () =>
  withFault("worker_killed", async (proxy) => {
    const id = await newRefund();
    await paidOnce(id, proxy);
    assert.equal(proxy.attempts(id), 1);
  }));

test("slow_reply: a second worker takes over and both agree", () =>
  withFault("slow_reply", async (proxy) => paidOnce(await newRefund(), proxy), {
    workers: 2,
    delayMs: 2500,
    env: { PROVIDER_TIMEOUT_MS: "5000" },
  }));

test("a lookup slower than the lease sends no money in that try", () => {
  const delays = [1200];
  return withFault(
    "provider_down",
    async (proxy) => {
      const id = await newRefund();
      await until("the late try", async () => {
        const { last_error } = await state(id);
        return last_error?.includes("the lease ran out");
      });
      assert.deepEqual(await inBank(id), []);
      await paidOnce(id, proxy);
      assert.equal(proxy.attempts(id), 2);
    },
    {
      lookupDelayMs: () => delays.shift() ?? 0,
      env: { PROVIDER_TIMEOUT_MS: "5000", PAYOUT_LOOPS: "1" },
    },
  );
});

test("lost_reply after the provider forgot the key", () =>
  withFault("lost_reply", async (proxy) => paidOnce(await newRefund(), proxy), {
    env: { RETRY_BASE_MS: "8000" },
  }));

test("a clear refusal ends as failed and sends no money", async () => {
  const id = await newRefund();
  const { rows } = await stack.db.query(
    `select o.charge_id from refunds r join order_items i on i.id = r.item_id
     join orders o on o.id = i.order_id where r.id = $1`,
    [id],
  );
  await stack.bank.query("update charges set refunded = amount where id = $1", [rows[0].charge_id]);
  await withFault("none", async () => {
    const current = await settled(id);
    assert.equal(current.status, "failed");
    assert.match(current.last_error, /larger than what is left/);
    assert.deepEqual(await inBank(id), []);
  });
});

test("three workers share a queue of refunds without repeating any", () =>
  withFault(
    "lost_reply",
    async (proxy) => {
      const ids = await Promise.all(Array.from({ length: 15 }, () => newRefund()));
      for (const id of ids) await paidOnce(id, proxy);
    },
    { workers: 3 },
  ));
