import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { freePort } from "../scripts/postgres.ts";
import { requestRefund } from "../src/refunds.ts";
import { dailyMessages } from "../src/tickets.ts";
import { type Stack, startStack } from "./support/stack.ts";

let stack: Stack;
let base: string;
before(async () => {
  stack = await startStack();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await stack.start("src/server.ts", "server ready", { PORT: String(port) });
});
after(() => stack?.stop());

const call = (path: string, body?: unknown, token = "operator", method = body ? "POST" : "GET") =>
  fetch(`${base}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function read<T>(reply: Promise<Response>): Promise<T> {
  return (await (await reply).json()) as T;
}

const lamp = {
  customerId: "ana",
  customerName: "Ana",
  items: [{ name: "Desk lamp", cents: 2400 }],
};

test("each token opens only its own routes", async () => {
  for (const path of ["/tickets", "/customers", "/customers/ana/tickets/x"]) {
    assert.equal((await call(path, undefined, "wrong")).status, 401);
  }
  assert.equal((await fetch(`${base}/health`)).status, 200);
  await stack.order(lamp);
  assert.equal((await call("/customers/ana/tickets", { message: "hi" }, "shop")).status, 202);
  assert.equal((await call("/tickets", undefined, "shop")).status, 401);
  assert.equal((await call("/customers", undefined, "shop")).status, 401);
  assert.equal((await call("/refunds", { itemId: "x", reason: "damaged" }, "shop")).status, 401);
});

test("invalid input is refused before it reaches the database", async () => {
  await stack.order(lamp);
  const path = "/customers/ana/tickets";
  assert.equal((await call(path, {})).status, 400);
  for (const message of ["   ", "a".repeat(4001), "a\u0000b", "a\ud800b"]) {
    assert.equal((await call(path, { message })).status, 400);
  }
  assert.equal((await call("/tickets/not-a-uuid")).status, 400);
  assert.equal(
    (await call("/refunds", { itemId: "x", reason: "because", ticketId: nowhere })).status,
    400,
  );
  assert.equal((await call("/refunds", { itemId: "x", reason: "damaged" })).status, 400);
});

const nowhere = "00000000-0000-4000-8000-000000000000";

test("unknown customers, tickets and items are not found", async () => {
  assert.equal((await call("/customers/nobody/tickets", { message: "hi" })).status, 404);
  assert.equal((await call(`/tickets/${nowhere}`)).status, 404);
  assert.equal(
    (await call("/refunds", { itemId: "nothing", reason: "damaged", ticketId: nowhere })).status,
    404,
  );
  assert.equal((await call(`/tickets/${nowhere}/replies`, { message: "hi" })).status, 404);
});

test("a customer cannot read or write in the ticket of another", async () => {
  await stack.order(lamp);
  await stack.order({ ...lamp, customerId: "bruno", customerName: "Bruno" });
  const { id } = await read<{ id: string }>(
    call("/customers/ana/tickets", { message: "hi" }, "shop"),
  );
  await stack.db.query("update tickets set status = 'done' where id = $1", [id]);
  assert.equal((await call(`/customers/bruno/tickets/${id}`, undefined, "shop")).status, 404);
  const path = `/tickets/${id}/messages`;
  assert.equal((await call(`/customers/bruno${path}`, { message: "hi" }, "shop")).status, 409);
  assert.equal((await call(`/customers/ana${path}`, { message: "hi" }, "shop")).status, 202);
});

test("a customer who writes too much is asked to stop", async () => {
  await stack.order({ ...lamp, customerId: "carla", customerName: "Carla" });
  const replies = await Promise.all(
    Array.from({ length: dailyMessages + 5 }, () =>
      call("/customers/carla/tickets", { message: "hello" }, "shop"),
    ),
  );
  assert.equal(replies.filter((reply) => reply.status === 202).length, dailyMessages);
  assert.equal(replies.filter((reply) => reply.status === 429).length, 5);
});

test("asking twice for the same refund returns the first one", async () => {
  const { items } = await stack.order(lamp);
  const ticket = await read<{ id: string }>(call("/customers/ana/tickets", { message: "hi" }));
  const body = { itemId: items[0]?.id, reason: "damaged", ticketId: ticket.id };
  const first = await call("/refunds", body);
  const second = await call("/refunds", body);
  assert.deepEqual([first.status, second.status], [202, 200]);
  assert.equal(
    ((await first.json()) as { id: string }).id,
    ((await second.json()) as { id: string }).id,
  );
});

test("a refund cannot be tied to the ticket of another customer", async () => {
  const { items } = await stack.order(lamp);
  await stack.order({ ...lamp, customerId: "bruno", customerName: "Bruno" });
  const { id } = await read<{ id: string }>(call("/customers/bruno/tickets", { message: "hi" }));
  const body = { itemId: items[0]?.id, reason: "damaged", ticketId: id };
  assert.equal((await call("/refunds", body)).status, 404);
});

test("erasing a customer removes what they wrote and keeps the refund", async () => {
  const words = "my secret address is 12 Hill Road";
  const { items } = await stack.order({ ...lamp, customerId: "nina", customerName: "Nina Lopes" });
  const { id } = await read<{ id: string }>(call("/customers/nina/tickets", { message: words }));
  const erase = (token: string) => call("/customers/nina", undefined, token, "DELETE");
  await stack.db.query("update tickets set status = 'needs_person' where id = $1", [id]);
  await call(`/tickets/${id}/replies`, { message: words });
  await stack.db.query(
    "insert into events (ticket_id, kind, detail) values ($1, 'handed_to_person', $2)",
    [id, words],
  );
  const refund = await requestRefund(stack.db, {
    itemId: items[0]?.id ?? "",
    customerId: "nina",
    reason: "damaged",
    ticketId: id,
  });
  assert.equal((await erase("shop")).status, 401);
  const other = await read<{ id: string }>(call("/customers/nina/tickets", { message: words }));
  const lease = async () =>
    (await stack.db.query("select lease_token from tickets where id = $1", [id])).rows[0];
  const held = await lease();
  assert.equal((await erase("operator")).status, 204);
  assert.notDeepEqual(await lease(), held);

  const { rows: tables } = await stack.db.query<{ name: string }>(
    "select table_name as name from information_schema.tables where table_schema = 'public'",
  );
  for (const { name } of tables) {
    const { rows } = await stack.db.query(
      `select 1 from ${name} t where t::text like '%Hill Road%' or t::text like '%Nina Lopes%'`,
    );
    assert.equal(rows.length, 0, name);
  }
  const { rows } = await stack.db.query(
    "select r.status, e.kind from refunds r join events e on e.refund_id = r.id where r.id = $1",
    [refund?.id],
  );
  assert.deepEqual(rows, [{ status: "approved", kind: "refund_approved" }]);
  const kept = await read<{ status: string; refunds: { id: string }[] }>(call(`/tickets/${id}`));
  assert.equal(kept.status, "done");
  assert.deepEqual(
    kept.refunds.map((entry) => entry.id),
    [refund?.id],
  );
  assert.equal((await call(`/tickets/${other.id}`)).status, 404);
  assert.equal((await call("/customers/nobody", undefined, "operator", "DELETE")).status, 404);
});

test("a decision made on an old view is refused", async () => {
  const { items } = await stack.order(lamp);
  const ticket = await read<{ id: string }>(call("/customers/ana/tickets", { message: "hi" }));
  const body = { itemId: items[0]?.id, reason: "damaged", ticketId: ticket.id };
  const reply = await call("/refunds", body);
  const { id } = (await reply.json()) as { id: string };
  assert.equal(
    (await call(`/refunds/${id}/decision`, { decision: "deny", from: "review" })).status,
    409,
  );
});

test("a person can take over and the customer reads the reply", async () => {
  await stack.order(lamp);
  const text = "Olá, <b>my lamp</b> broke 💡";
  const { id } = await read<{ id: string }>(
    call("/customers/ana/tickets", { message: text }, "shop"),
  );
  assert.equal((await call(`/tickets/${id}/replies`, { message: "Hello Ana." })).status, 409);
  await stack.db.query("update tickets set status = 'needs_person' where id = $1", [id]);
  assert.equal((await call(`/tickets/${id}/replies`, { message: "Hello Ana." })).status, 201);
  const ticket = await read<{ status: string; conversation: { author: string; body: string }[] }>(
    call(`/customers/ana/tickets/${id}`, undefined, "shop"),
  );
  assert.equal(ticket.status, "done");
  assert.deepEqual(
    ticket.conversation.map((entry) => [entry.author, entry.body]),
    [
      ["customer", text],
      ["shop", "Hello Ana."],
    ],
  );
});
