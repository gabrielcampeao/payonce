import type { Db } from "./db.ts";
import { inTx } from "./db.ts";
import { record } from "./refunds.ts";

export function createTicket(db: Db, customerId: string, text: string): Promise<string | null> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into tickets (customer_id, message)
       select id, $2 from customers where id = $1 returning id`,
      [customerId, text],
    );
    const id = rows[0]?.id;
    if (!id) return null;
    await tx.query("insert into messages (ticket_id, seq, body) values ($1, 1, $2)", [
      id,
      { role: "user", content: text },
    ]);
    await record(tx, { ticketId: id, kind: "ticket_opened" });
    return id;
  });
}

export function addMessage(db: Db, ticketId: string, text: string): Promise<boolean> {
  return inTx(db, async (tx) => {
    const { rowCount } = await tx.query(
      `update tickets set status = 'queued', attempts = 0, available_at = now()
       where id = $1 and status = 'done'`,
      [ticketId],
    );
    if (rowCount === 0) return false;
    await tx.query(
      `insert into messages (ticket_id, seq, body)
       select $1, max(seq) + 1, $2 from messages where ticket_id = $1`,
      [ticketId, { role: "user", content: text }],
    );
    await record(tx, { ticketId, kind: "customer_wrote" });
    return true;
  });
}
