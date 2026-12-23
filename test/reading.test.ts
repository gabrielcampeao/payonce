import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "../src/items.ts";
import { type Check, conclude, type Form } from "../src/reading.ts";

const item = (item_id: string, name: string, change: Partial<Item> = {}): Item => ({
  item_id,
  order: "A1",
  name,
  price: "$24.00",
  ordered: "2027-03-01",
  delivered: "2027-03-04",
  refund: "none",
  ...change,
});
const items = [item("1", "Desk lamp"), item("2", "Coffee mug"), item("3", "Rain jacket")];
const form = (...ids: string[]): Form => ({
  summary: "They want a refund.",
  wants: "money_back",
  which_items: "named_or_described",
  items: ids.map((item_id) => ({ item_id, reason: "damaged" })),
});
const check = (...products: [string, string, "no"?][]): Check => ({
  asks_now: "yes",
  products: products.map(([words, name, refund = "yes"]) => ({ words, item: name, refund })),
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
    "words that fit two different items",
    form("1"),
    check(["lamp", "Desk lamp"]),
    "Refund my lamp",
    [...items, item("4", "Floor lamp")],
    "ask_customer",
  ],
  [
    "words found only inside another word",
    form("1"),
    check(["lamp", "Desk lamp"]),
    "Refund the clamp",
    items,
    "ask_customer",
  ],
  [
    "the second of two equal items when the first was refunded",
    form("1"),
    check(["other lamp", "Desk lamp"]),
    "Refund my other lamp",
    [item("1", "Desk lamp", { refund: "paid" }), item("4", "Desk lamp")],
    "ask_person",
  ],
  [
    "everything except one item",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["everything", "everything"], ["lamp", "Desk lamp", "no"]),
    "Refund everything except the lamp",
    items,
    "ask_customer",
  ],
  [
    "an item the customer keeps",
    form("1", "2"),
    check(["lamp", "Desk lamp", "no"], ["mug", "Coffee mug"]),
    "I love the lamp, refund the mug",
    items,
    "ask_customer",
  ],
  [
    "a whole order that also names a broken item",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["whole order", "everything"], ["lamp", "Desk lamp"]),
    "The lamp came broken, I want the whole order back",
    items,
    "ask_customer",
  ],
  [
    "a whole order and a product from another shop",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["whole order", "everything"], ["keyboard", "something else"]),
    "Refund my whole order and the keyboard",
    items,
    "ask_customer",
  ],
  [
    "one of two whole orders",
    { ...form("4"), which_items: "whole_order" },
    check(["my whole order", "everything"]),
    "Refund my whole order",
    [...items, item("4", "Bookcase", { order: "B2" })],
    "ask_person",
  ],
  [
    "a longer phrase that fits two different items",
    form("1"),
    check(["my lamp", "Desk lamp"]),
    "Refund my lamp",
    [...items, item("4", "Floor lamp")],
    "ask_customer",
  ],
  [
    "a full name that another item name contains",
    form("1"),
    check(["desk lamp", "Desk lamp"]),
    "Refund my desk lamp",
    [...items, item("4", "Desk lamp bulb")],
    "refund",
  ],
  [
    "a short name read from a longer one",
    form("1"),
    check(["desk lamp", "Desk lamp"]),
    "Refund my desk lamp bulb",
    [...items, item("4", "Desk lamp bulb")],
    "ask_customer",
  ],
  [
    "a color that no item with that name has",
    form("1"),
    check(["blue lamp", "Desk lamp"]),
    "Refund my blue lamp",
    [item("1", "Desk lamp"), item("4", "Floor lamp"), item("5", "Blue mug")],
    "ask_customer",
  ],
  [
    "a short name read from the plural of a longer one",
    form("1"),
    check(["desk lamp", "Desk lamp"]),
    "Refund my desk lamp bulbs",
    [...items, item("4", "Desk lamp bulb")],
    "ask_customer",
  ],
  [
    "a whole order when an item name has a common word",
    { ...form("1", "4"), which_items: "whole_order" },
    check(["all of it", "everything"]),
    "Refund all of it",
    [item("1", "Desk lamp"), item("4", "Set of 4 glasses")],
    "refund",
  ],
  [
    "a whole order and a product that shares a word with an item",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["whole order", "everything"], ["floor lamp", "something else"]),
    "Refund my whole order and the floor lamp",
    items,
    "ask_customer",
  ],
  [
    "words that fit two items in a language without spaces",
    form("1"),
    check(["台灯", "护眼台灯"]),
    "请退款我的台灯",
    [item("1", "护眼台灯"), item("4", "落地台灯")],
    "ask_customer",
  ],
  [
    "a short name read from a longer one in a language without spaces",
    form("1"),
    check(["台灯", "台灯"]),
    "请退款台灯灯泡",
    [item("1", "台灯"), item("4", "台灯灯泡")],
    "ask_customer",
  ],
  [
    "everything except an item described by its color",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["everything", "everything"], ["the red one", "not a product", "no"]),
    "Refund everything except the red one",
    items,
    "ask_customer",
  ],
  [
    "a plural that fits two different items",
    form("1"),
    check(["lamps", "Desk lamp"]),
    "Refund one of my lamps",
    [...items, item("4", "Floor lamp")],
    "ask_customer",
  ],
  [
    "another name for an item when a different item has a one letter word",
    form("1"),
    check(["the couch", "Sofa"]),
    "Refund the couch",
    [item("1", "Sofa"), item("4", "T-shirt")],
    "refund",
  ],
  [
    "a short name when a longer one only shares a common word with the message",
    form("1"),
    check(["desk lamp", "Desk lamp"]),
    "Refund my desk lamp, it arrived with a crack",
    [item("1", "Desk lamp"), item("4", "Desk lamp with USB port")],
    "refund",
  ],
  [
    "a name that only starts like the word the customer wrote",
    form("1"),
    check(["pencil", "Pen"]),
    "Refund my pencil",
    [item("1", "Pen"), item("4", "Pencil")],
    "ask_customer",
  ],
  [
    "a short name read from the irregular plural of a longer one",
    form("1"),
    check(["desk lamp", "Desk lamp"]),
    "Refund my desk lamp batteries",
    [item("1", "Desk lamp"), item("4", "Desk lamp battery")],
    "ask_customer",
  ],
  [
    "every item of one kind read as the whole order",
    { ...form("1", "2", "3"), which_items: "whole_order" },
    check(["every lamp", "everything"]),
    "Refund every lamp",
    items,
    "ask_customer",
  ],
  [
    "an item named in a language without spaces",
    form("1"),
    check(["台灯", "Desk lamp"]),
    "请退款我的台灯",
    items,
    "refund",
  ],
  [
    "a whole order when there are two orders",
    { ...form("1", "4"), which_items: "whole_order" },
    check(["my whole order", "everything"]),
    "Refund my whole order",
    [...items, item("4", "Bookcase", { order: "B2" })],
    "ask_person",
  ],
  [
    "words that do not say what the product is",
    form("1"),
    check(["wrong color", "not a product"]),
    "Refund please, wrong color",
    items,
    "ask_customer",
  ],
  [
    "a named item next to its defect",
    form("1"),
    check(["lamp", "Desk lamp"], ["broken", "not a product", "no"]),
    "Refund my lamp, it is broken",
    items,
    "refund",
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

for (const [chosen, other, words, text] of [
  ["T-shirt", "Polo shirt", "the shirt", "Refund the shirt"],
  ["Lamp 1", "Lamp 10", "lamp 10", "Refund lamp 10"],
  ["Black cap", "Black cape", "black cape", "Refund the black cape"],
  ["Coffee mug", "Coffee mugs set", "coffee mugs", "Refund the coffee mugs set"],
  ["Chocolate milk", "Milk chocolate", "milk chocolate", "Refund the milk chocolate"],
  ["Red hoodie", "Blue hoodies", "hoodie", "Refund the hoodie"],
  ["Red hoodie", "Blue hoodie", "hoodies", "Refund the hoodies"],
  ["Camera lens", "Contact lens", "lenses", "Refund the lenses"],
  ["빨간 램프", "파란 램프", "램프를", "램프를 환불해 주세요"],
  ["Vitamin A", "Vitamin C", "vitamin", "Refund the vitamin"],
  ["USB-A cable", "USB-C cable", "USB cable", "Refund the USB cable"],
  ["Hoodie", "Hoodie kids", "hoodies", "Refund the kids hoodies"],
  ["T-shirts", "T-shirt", "t shirt", "Refund the t shirt"],
  ["Sweet potato", "Red potato", "potatoes", "Refund the potatoes"],
  ["Rote Lampe", "Blaue Lampe", "Lampen", "Geld für die Lampen zurück"],
] as const) {
  cases.push([
    `${chosen} when the customer may mean ${other}`,
    form("1"),
    check([words, chosen]),
    text,
    [item("1", chosen), item("2", other)],
    "ask_customer",
  ]);
}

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

const catalogue = [
  ...["Pen", "Pencil", "Lamp", "Lampshade", "Desk lamp", "Desk lamp bulb", "Desk lamp battery"],
  ...["Lamp 1", "Lamp 10", "T-shirt", "Polo shirt", "Shirt", "Black cap", "Black cape", "Hoodie"],
  ...["Red hoodie", "Coffee mug", "Coffee mugs set", "Chocolate milk", "Milk chocolate", "Tie"],
  ...["Contact lens", "Camera lens", "Set of 4 glasses", "Glass", "USB-C cable", "USB cable"],
  ...["Vitamin A", "Vitamin C", "Cookie", "Oat cookie", "Potato", "In-ear headphones"],
  ...["台灯", "台灯灯泡", "护眼台灯", "램프", "빨간 램프", "Lampe", "Rote Lampe"],
];

test("a wrong pick between any two similar names never moves money", () => {
  for (const chosen of catalogue) {
    for (const other of catalogue.filter((name) => name !== chosen)) {
      const pair = [item("1", chosen), item("2", other)];
      const act = (words: string, name: string, id: string) =>
        conclude(form(id), check([words, name]), `Refund the ${words} please`, pair).action;
      for (const words of [other, `${other}s`, other.replace(/y$/, "ies")]) {
        assert.equal(act(words, chosen, "1"), "ask_customer", `${words} read as ${chosen}`);
      }
      assert.equal(act(chosen, chosen, "1"), "refund", `${chosen} next to ${other}`);
    }
  }
});
