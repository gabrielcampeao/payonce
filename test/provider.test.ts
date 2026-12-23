import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Stack, startStack } from "./support/stack.ts";

let stack: Stack;
before(async () => {
  stack = await startStack({ SANDBOX_KEY_LIFETIME_MS: "1500" });
});
after(() => stack.stop());

function refund(charge: string, amount: number, key?: string, reference = "ref") {
  return fetch(`${stack.providerUrl}/v1/refunds`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sandbox",
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify({ charge, amount, currency: "USD", reference }),
  });
}

const twoItems = {
  customerId: "ana",
  customerName: "Ana",
  items: [
    { name: "Desk lamp", cents: 2400 },
    { name: "Notebook", cents: 9000 },
  ],
};

test("requests with the same key at the same time create one refund", async () => {
  const { chargeId } = await stack.order(twoItems);
  const replies = await Promise.all(
    Array.from({ length: 10 }, () => refund(chargeId, 2400, "same", "together")),
  );
  const ids = await Promise.all(
    replies.map(async (reply) => ((await reply.json()) as { id: string }).id),
  );
  assert.equal(new Set(ids).size, 1);
  const { rows } = await stack.bank.query("select 1 from refunds where reference = 'together'");
  assert.equal(rows.length, 1);
});

test("a key cannot be reused for a different request", async () => {
  const { chargeId } = await stack.order(twoItems);
  assert.equal((await refund(chargeId, 2400, "changed")).status, 201);
  assert.equal((await refund(chargeId, 2500, "changed")).status, 400);
});

test("refunds cannot exceed the charge", async () => {
  const { chargeId } = await stack.order(twoItems);
  assert.equal((await refund(chargeId, 9000)).status, 201);
  assert.equal((await refund(chargeId, 2401)).status, 422);
});

test("an expired key pays again", async () => {
  const { chargeId } = await stack.order(twoItems);
  await refund(chargeId, 2400, "old", "expired");
  await new Promise((resolve) => setTimeout(resolve, 1800));
  await refund(chargeId, 2400, "old", "expired");
  const { rows } = await stack.bank.query("select 1 from refunds where reference = 'expired'");
  assert.equal(rows.length, 2);
});

test("a wrong key is refused", async () => {
  const reply = await fetch(`${stack.providerUrl}/v1/refunds?reference=x`);
  assert.equal(reply.status, 401);
});
