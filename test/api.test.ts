import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { freePort } from "../scripts/postgres.ts";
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

const call = (path: string, body?: unknown, token = "operator") =>
  fetch(`${base}/api${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const lamp = {
  customerId: "ana",
  customerName: "Ana",
  items: [{ name: "Desk lamp", cents: 2400 }],
};

test("every route under /api needs the token", async () => {
  for (const path of ["/tickets", "/customers", "/tickets/x"]) {
    assert.equal((await call(path, undefined, "wrong")).status, 401);
  }
  assert.equal((await fetch(`${base}/api/refunds`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("invalid input is refused before it reaches the database", async () => {
  assert.equal((await call("/tickets", { customerId: "ana" })).status, 400);
  assert.equal((await call("/tickets", { customerId: "ana", message: "   " })).status, 400);
  assert.equal(
    (await call("/tickets", { customerId: "ana", message: "a".repeat(4001) })).status,
    400,
  );
  assert.equal((await call("/tickets/not-a-uuid")).status, 400);
  assert.equal((await call("/refunds", { itemId: "x", reason: "because" })).status, 400);
});

test("unknown customers, tickets and items are not found", async () => {
  assert.equal((await call("/tickets", { customerId: "nobody", message: "hi" })).status, 404);
  assert.equal((await call("/tickets/00000000-0000-4000-8000-000000000000")).status, 404);
  assert.equal((await call("/refunds", { itemId: "nothing", reason: "damaged" })).status, 404);
});

test("asking twice for the same refund returns the first one", async () => {
  const { items } = await stack.order(lamp);
  const body = { itemId: items[0]?.id, reason: "damaged" };
  const first = await call("/refunds", body);
  const second = await call("/refunds", body);
  assert.deepEqual([first.status, second.status], [202, 200]);
  assert.equal(
    ((await first.json()) as { id: string }).id,
    ((await second.json()) as { id: string }).id,
  );
});

test("a decision made on an old view is refused", async () => {
  const { items } = await stack.order(lamp);
  const reply = await call("/refunds", { itemId: items[0]?.id, reason: "damaged" });
  const { id } = (await reply.json()) as { id: string };
  assert.equal(
    (await call(`/refunds/${id}/decision`, { decision: "deny", from: "review" })).status,
    409,
  );
});

test("a ticket shows what the customer wrote", async () => {
  await stack.order(lamp);
  const opened = await call("/tickets", {
    customerId: "ana",
    message: "Olá, <b>my lamp</b> broke 💡",
  });
  const { id } = (await opened.json()) as { id: string };
  const ticket = (await (await call(`/tickets/${id}`)).json()) as {
    status: string;
    conversation: { body: string }[];
  };
  assert.equal(ticket.status, "queued");
  assert.equal(ticket.conversation[0]?.body, "Olá, <b>my lamp</b> broke 💡");
  assert.equal((await call(`/tickets/${id}/messages`, { message: "hello?" })).status, 409);
});
