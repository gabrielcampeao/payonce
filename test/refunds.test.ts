import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { decideRefund, operatorRefund, requestRefund } from "../src/refunds.ts";
import { type Stack, startStack } from "./support/stack.ts";

let stack: Stack;
before(async () => {
  stack = await startStack();
});
after(() => stack.stop());

async function ticket(customerId: string): Promise<string> {
  const { rows } = await stack.db.query(
    "insert into tickets (customer_id, message) values ($1, 'hello') returning id",
    [customerId],
  );
  return rows[0].id;
}

async function order(customerId: string, ...cents: number[]) {
  const { items } = await stack.order({
    customerId,
    customerName: customerId,
    items: cents.map((value, index) => ({ name: `Item ${index + 1}`, cents: value })),
  });
  return items.map((item) => item.id) as [string, ...string[]];
}

test("ten requests for one item create one refund", async () => {
  const [itemId] = await order("ana", 2400);
  const ticketId = await ticket("ana");
  const refunds = await Promise.all(
    Array.from({ length: 10 }, () =>
      requestRefund(stack.db, { itemId, customerId: "ana", reason: "damaged", ticketId }),
    ),
  );
  assert.equal(new Set(refunds.map((refund) => refund?.id)).size, 1);
  assert.equal(refunds[0]?.status, "approved");
});

test("the database refuses a reason that is not on the list", async () => {
  const [itemId] = await order("rita", 2400);
  await assert.rejects(operatorRefund(stack.db, itemId, "never_arrived" as never), /check/);
});

test("splitting a claim into parallel requests does not beat the customer limit", async () => {
  const items = await order("bruno", 9000, 9000, 9000, 9000);
  const ticketId = await ticket("bruno");
  const refunds = await Promise.all(
    items.map((itemId) =>
      requestRefund(stack.db, { itemId, customerId: "bruno", reason: "damaged", ticketId }),
    ),
  );
  const statuses = refunds.map((refund) => refund?.status).sort();
  assert.deepEqual(statuses, ["approved", "approved", "review", "review"]);
});

test("an item from another customer is not found and stays untouched", async () => {
  const [itemId] = await order("carla", 2400);
  await order("diego", 2400);
  const ticketId = await ticket("diego");
  const refund = await requestRefund(stack.db, {
    itemId,
    customerId: "diego",
    reason: "damaged",
    ticketId,
  });
  assert.equal(refund, null);
  const { rows } = await stack.db.query("select 1 from refunds where item_id = $1", [itemId]);
  assert.equal(rows.length, 0);
});

test("only the first of two opposite decisions counts", async () => {
  const [itemId] = await order("elisa", 25_000);
  const ticketId = await ticket("elisa");
  const refund = await requestRefund(stack.db, {
    itemId,
    customerId: "elisa",
    reason: "damaged",
    ticketId,
  });
  assert.equal(refund?.status, "review");
  const decisions = await Promise.all([
    decideRefund(stack.db, refund.id, "approve", "review"),
    decideRefund(stack.db, refund.id, "deny", "review"),
    decideRefund(stack.db, refund.id, "approve", "review"),
  ]);
  assert.equal(decisions.filter(Boolean).length, 1);
});

test("a person can refund an item the policy would hold, once", async () => {
  const [itemId] = await order("fabio", 25_000);
  const first = await operatorRefund(stack.db, itemId, "damaged");
  const second = await operatorRefund(stack.db, itemId, "damaged");
  assert.equal(first?.created, true);
  assert.equal(first.refund.status, "approved");
  assert.equal(second?.created, false);
  assert.equal(second.refund.id, first.refund.id);
});

test("money approved by a person does not use up the automatic limit", async () => {
  const [large, small] = (await order("gustavo", 30_000, 2400)) as [string, string];
  await operatorRefund(stack.db, large, "damaged");
  const ticketId = await ticket("gustavo");
  const refund = await requestRefund(stack.db, {
    itemId: small,
    customerId: "gustavo",
    reason: "damaged",
    ticketId,
  });
  assert.equal(refund?.status, "approved");
});
