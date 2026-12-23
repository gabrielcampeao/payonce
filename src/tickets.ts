import type { Db, Tx } from "./db.ts";
import { inTx } from "./db.ts";
import { record } from "./refunds.ts";

export const dailyMessages = 20;

export class Problem extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function checkText(text: string): void {
  if (!text.isWellFormed() || text.includes("\0")) {
    throw new Problem(400, "the message has characters that cannot be saved");
  }
}

async function admit(tx: Tx, customerId: string, text: string): Promise<void> {
  checkText(text);
  const customer = await tx.query("select 1 from customers where id = $1 for update", [customerId]);
  if (customer.rowCount === 0) throw new Problem(404, "customer not found");
  const { rows } = await tx.query<{ total: number }>(
    `select count(*)::int as total from messages m join tickets t on t.id = m.ticket_id
     where t.customer_id = $1 and m.body->>'role' = 'user'
       and m.created_at > now() - interval '1 day'`,
    [customerId],
  );
  if ((rows[0]?.total ?? 0) >= dailyMessages) {
    throw new Problem(429, "this customer has sent too many messages today");
  }
}

async function append(tx: Tx, ticketId: string, body: object): Promise<void> {
  await tx.query(
    `insert into messages (ticket_id, seq, body)
     select $1, coalesce(max(seq), 0) + 1, $2 from messages where ticket_id = $1`,
    [ticketId, body],
  );
}

export function createTicket(db: Db, customerId: string, text: string): Promise<string> {
  return inTx(db, async (tx) => {
    await admit(tx, customerId, text);
    const { rows } = await tx.query<{ id: string }>(
      "insert into tickets (customer_id, message) values ($1, $2) returning id",
      [customerId, text],
    );
    const id = rows[0]?.id ?? "";
    await append(tx, id, { role: "user", content: text });
    await record(tx, { ticketId: id, kind: "ticket_opened" });
    return id;
  });
}

export function addMessage(
  db: Db,
  customerId: string,
  ticketId: string,
  text: string,
): Promise<void> {
  return inTx(db, async (tx) => {
    await admit(tx, customerId, text);
    const { rowCount } = await tx.query(
      `update tickets set status = 'queued', attempts = 0, available_at = now()
       where id = $1 and customer_id = $2 and status = 'done'`,
      [ticketId, customerId],
    );
    if (rowCount === 0) throw new Problem(409, "this ticket is not open for messages");
    await append(tx, ticketId, { role: "user", content: text });
    await record(tx, { ticketId, kind: "customer_wrote" });
  });
}

export function eraseCustomer(db: Db, customerId: string): Promise<void> {
  return inTx(db, async (tx) => {
    const customer = await tx.query("update customers set name = 'Erased' where id = $1", [
      customerId,
    ]);
    if (customer.rowCount === 0) throw new Problem(404, "customer not found");
    const open = await tx.query(
      `select 1 from refunds where customer_id = $1 and status in ('review', 'approved', 'sending')`,
      [customerId],
    );
    if (open.rowCount !== 0) throw new Problem(409, "this customer has a refund in progress");
    const { rows } = await tx.query<{ id: string }>(
      "select id from tickets where customer_id = $1 for update",
      [customerId],
    );
    const tickets = [rows.map((row) => row.id)];
    await tx.query(
      "update events set ticket_id = null where ticket_id = any($1) and refund_id is not null",
      tickets,
    );
    for (const table of ["events", "messages", "replies", "ticket_refunds"]) {
      await tx.query(`delete from ${table} where ticket_id = any($1)`, tickets);
    }
    await tx.query("delete from tickets where id = any($1)", tickets);
  });
}

export function replyAsPerson(db: Db, ticketId: string, text: string): Promise<void> {
  return inTx(db, async (tx) => {
    checkText(text);
    const { rowCount } = await tx.query(
      "update tickets set status = 'done' where id = $1 and status in ('done', 'needs_person')",
      [ticketId],
    );
    if (rowCount === 0) {
      const { rows } = await tx.query("select 1 from tickets where id = $1", [ticketId]);
      if (!rows[0]) throw new Problem(404, "ticket not found");
      throw new Problem(409, "the agent is still working on this ticket");
    }
    await append(tx, ticketId, { role: "assistant", content: text });
    await tx.query("insert into replies (ticket_id, body) values ($1, $2)", [ticketId, text]);
    await record(tx, { ticketId, kind: "person_replied" });
  });
}
