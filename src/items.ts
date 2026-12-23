import type { Db } from "./db.ts";
import { formatMoney, type RefundStatus } from "./refunds.ts";

export interface Item {
  item_id: string;
  order: string;
  name: string;
  price: string;
  ordered: string;
  delivered: string;
  refund: RefundStatus | "none";
}

export async function listItems(db: Db, customerId: string): Promise<Item[]> {
  const { rows } = await db.query<Omit<Item, "price"> & { amount_cents: number; currency: string }>(
    `select i.id as item_id, i.order_id as "order", i.name, i.amount_cents, o.currency,
            to_char(o.placed_at, 'YYYY-MM-DD') as ordered,
            coalesce(to_char(o.delivered_at, 'YYYY-MM-DD'), 'not yet') as delivered,
            coalesce(r.status, 'none') as refund
     from orders o join order_items i on i.order_id = o.id left join refunds r on r.item_id = i.id
     where o.customer_id = $1 order by o.placed_at desc, i.id limit 50`,
    [customerId],
  );
  return rows.map(({ amount_cents, currency, ...item }) => ({
    ...item,
    price: formatMoney(amount_cents, currency),
  }));
}
