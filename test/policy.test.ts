import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, type PolicyInput } from "../src/policy.ts";

const day = 86_400_000;
const now = new Date("2027-03-10T12:00:00Z");
const input = (change: Partial<PolicyInput> = {}): PolicyInput => ({
  amountCents: 2400,
  currency: "USD",
  deliveredAt: new Date(now.getTime() - 5 * day),
  reason: "damaged",
  autoPaidCents: 0,
  now,
  ...change,
});

const cases: [string, Partial<PolicyInput>, string, string][] = [
  ["a small recent purchase", {}, "pay", "within_policy"],
  [
    "the last day of the window",
    { deliveredAt: new Date(now.getTime() - 30 * day) },
    "pay",
    "within_policy",
  ],
  [
    "one moment after the window",
    { deliveredAt: new Date(now.getTime() - 30 * day - 1) },
    "deny",
    "outside_window",
  ],
  [
    "an old and expensive item",
    { deliveredAt: new Date(now.getTime() - 31 * day), amountCents: 50_000 },
    "deny",
    "outside_window",
  ],
  ["no delivery on record", { deliveredAt: null }, "review", "not_delivered"],
  ["a delivered item reported missing", { reason: "not_received" }, "review", "delivery_disputed"],
  ["an order in another currency", { currency: "EUR" }, "review", "other_currency"],
  ["exactly the item limit", { amountCents: 10_000 }, "pay", "within_policy"],
  ["one cent over the item limit", { amountCents: 10_001 }, "review", "over_item_limit"],
  ["exactly the customer limit", { autoPaidCents: 17_600 }, "pay", "within_policy"],
  ["one cent over the customer limit", { autoPaidCents: 17_601 }, "review", "over_customer_limit"],
];

for (const [name, change, action, rule] of cases) {
  test(`${name}: ${action}`, () => assert.deepEqual(decide(input(change)), { action, rule }));
}
