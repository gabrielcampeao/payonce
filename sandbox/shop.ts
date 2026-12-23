import { randomBytes } from "node:crypto";
import type { Db } from "../src/db.ts";
import { inTx } from "../src/db.ts";

export interface NewOrder {
  customerId: string;
  customerName: string;
  items: { name: string; cents: number }[];
  placedDaysAgo?: number;
  deliveredDaysAgo?: number | null;
}

export interface Shop {
  db: Db;
  providerUrl: string;
  providerKey: string;
}

export async function addOrder(shop: Shop, order: NewOrder) {
  const response = await fetch(`${shop.providerUrl}/v1/charges`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${shop.providerKey}` },
    body: JSON.stringify({
      amount: order.items.reduce((sum, item) => sum + item.cents, 0),
      currency: "USD",
    }),
  });
  if (!response.ok) throw new Error(`charge failed with ${response.status}`);
  const charge = (await response.json()) as { id: string };
  const suffix = randomBytes(3).toString("hex");
  const orderId = `ord_${suffix}`;
  const items = order.items.map((item, index) => ({ ...item, id: `itm_${suffix}_${index + 1}` }));

  await inTx(shop.db, async (tx) => {
    await tx.query("insert into customers (id, name) values ($1, $2) on conflict do nothing", [
      order.customerId,
      order.customerName,
    ]);
    await tx.query(
      `insert into orders (id, customer_id, charge_id, currency, placed_at, delivered_at)
       values ($1, $2, $3, 'USD', now() - $4 * interval '1 day', now() - $5 * interval '1 day')`,
      [
        orderId,
        order.customerId,
        charge.id,
        order.placedDaysAgo ?? 9,
        order.deliveredDaysAgo === undefined ? 5 : order.deliveredDaysAgo,
      ],
    );
    for (const item of items) {
      await tx.query(
        "insert into order_items (id, order_id, name, amount_cents) values ($1, $2, $3, $4)",
        [item.id, orderId, item.name, item.cents],
      );
    }
  });
  return { orderId, chargeId: charge.id, items };
}
