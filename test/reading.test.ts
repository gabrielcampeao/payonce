import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "../src/items.ts";
import { type Check, conclude, type Form } from "../src/reading.ts";

const item = (item_id: string, name: string): Item => ({
  item_id,
  name,
  price: "$24.00",
  ordered: "2027-03-01",
  delivered: "2027-03-04",
  refund: "none",
});
const items = [item("1", "Desk lamp"), item("2", "Coffee mug"), item("3", "Rain jacket")];
const form = (...ids: string[]): Form => ({
  summary: "They want a refund.",
  wants: "money_back",
  which_items: "named_or_described",
  items: ids.map((item_id) => ({ item_id, reason: "damaged" })),
});
const check = (...products: [string, string][]): Check => ({
  asks_now: "yes",
  products: products.map(([words, name]) => ({ words, item: name })),
});

const cases: [string, Form, Check, string, Item[], string][] = [
  ["the named item", form("1"), check(["lamp", "Desk lamp"]), "Refund my lamp", items, "refund"],
  [
    "an item named in another case",
    form("1"),
    check(["LAMP", "Desk lamp"]),
    "refund my lamp",
    items,
    "refund",
  ],
  [
    "another item than the one named",
    form("3"),
    check(["lamp", "Desk lamp"]),
    "Refund my lamp",
    items,
    "ask_customer",
  ],
  [
    "one named item and one guess",
    form("1", "3"),
    check(["rain jacket", "Rain jacket"], ["jacket", "Rain jacket"]),
    "Refund my rain jacket",
    items,
    "ask_customer",
  ],
  [
    "words the customer never wrote",
    form("1"),
    check(["lamp", "Desk lamp"]),
    "It broke, refund it",
    items,
    "ask_customer",
  ],
  [
    "the same words for different items",
    form("1", "2"),
    check(["wrong color", "Desk lamp"], ["wrong color", "Coffee mug"]),
    "Refund please, wrong color",
    items,
    "ask_customer",
  ],
  [
    "a second item after an earlier message named the first",
    form("3"),
    check(["lamp", "Desk lamp"]),
    "Refund my lamp\n\nThe other one broke too",
    items,
    "ask_customer",
  ],
  [
    "the whole order",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["whole order", "everything"]),
    "Refund my whole order",
    items,
    "refund",
  ],
  [
    "the whole order when only one item was named",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["lamp", "Desk lamp"]),
    "Refund my lamp",
    items,
    "ask_customer",
  ],
  [
    "one of two items with the same name",
    form("1", "4"),
    check(["lamp", "Desk lamp"]),
    "Refund my lamp",
    [...items, item("4", "Desk lamp")],
    "ask_person",
  ],
  [
    "a question about refunds",
    form("1"),
    { ...check(["lamp", "Desk lamp"]), asks_now: "no" },
    "Could I return the lamp?",
    items,
    "ask_person",
  ],
];

for (const [name, first, second, text, list, action] of cases) {
  test(`${name}: ${action}`, () => {
    assert.equal(conclude(first, second, text, list).action, action);
  });
}

test("a form with an unknown item or reason is refused", () => {
  const second = check(["lamp", "Desk lamp"]);
  assert.throws(() => conclude(form("9"), second, "Refund my lamp", items), /outside the form/);
  const odd = { ...form("1"), items: [{ item_id: "1", reason: "never_arrived" }] } as never;
  assert.throws(() => conclude(odd, second, "Refund my lamp", items), /outside the form/);
});
