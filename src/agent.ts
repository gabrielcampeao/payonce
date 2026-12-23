import type { Db, Tx } from "./db.ts";
import { inTx } from "./db.ts";
import { type Item, listItems } from "./items.ts";
import type { Message, Model } from "./model.ts";
import { retryDelay } from "./payout.ts";
import { explain } from "./provider.ts";
import { type Decision, readRequest } from "./reading.ts";
import {
  describeRefund,
  isMoving,
  type Refund,
  record,
  refundQuery,
  requestRefund,
} from "./refunds.ts";

interface Ticket {
  id: string;
  customer_id: string;
  attempts: number;
  lease_token: number;
}

export interface AgentOptions {
  leaseMs: number;
  retryBaseMs: number;
}

interface SavedMessage extends Message {
  decision?: Decision;
}

class LostLease extends Error {}

const maxAttempts = 5;
const notes = {
  refund: "I passed your refund request on.",
  ask_customer: "Which item would you like us to refund?",
  ask_person: "A person on our team will reply here.",
};
const handOffText =
  "Thank you for writing. A person on our team will read your request and reply here.";
const resultText = "Thank you for writing. This is where your request stands.";

function questionText(items: Item[]): string {
  const names = items.filter((item) => item.refund === "none").map((item) => item.name);
  const list = names.length > 0 ? names : items.map((item) => item.name);
  return `Thank you for writing. Which item would you like us to refund?\n\n${list.join("\n")}`;
}

export async function workTicket(db: Db, model: Model, options: AgentOptions): Promise<boolean> {
  const ticket = await claim(db, options.leaseMs);
  if (!ticket) return false;
  const heartbeat = setInterval(() => {
    db.query(
      `update tickets set lease_until = now() + $3 * interval '1 millisecond'
       where id = $1 and lease_token = $2 and status = 'queued'`,
      [ticket.id, ticket.lease_token, options.leaseMs],
    ).catch(() => {});
  }, options.leaseMs / 3);
  try {
    if (ticket.attempts > maxAttempts) {
      await close(db, ticket, "needs_person", handOffText, "too many failed attempts");
    } else {
      await converse(db, model, ticket);
    }
  } catch (error) {
    if (!(error instanceof LostLease)) {
      await postpone(db, ticket, retryDelay(options.retryBaseMs, ticket.attempts), explain(error));
    }
  } finally {
    clearInterval(heartbeat);
  }
  return true;
}

async function converse(db: Db, model: Model, ticket: Ticket): Promise<void> {
  const messages = await load(db, ticket.id);
  let decision = messages.at(-1)?.decision;
  if (!decision) {
    decision = await readRequest(model, messages, await listItems(db, ticket.customer_id));
    const last = messages.findLast((message) => message.decision)?.decision;
    if (decision.action === "ask_customer" && last?.action === "ask_customer") {
      decision = { action: "ask_person", summary: "The customer did not say which item" };
    }
    await save(db, ticket, decision);
  }

  switch (decision.action) {
    case "refund": {
      for (const { item_id, reason } of decision.items) {
        const refund = await requestRefund(
          db,
          { itemId: item_id, customerId: ticket.customer_id, reason, ticketId: ticket.id },
          (tx) => hold(tx, ticket, "attempts = attempts"),
        );
        if (!refund) throw new Error(`this customer has no item ${item_id}`);
      }
      if (await park(db, ticket)) return;
      return close(db, ticket, "done", resultText);
    }
    case "ask_customer":
      return close(db, ticket, "done", questionText(await listItems(db, ticket.customer_id)));
    case "ask_person":
      return close(db, ticket, "needs_person", handOffText, decision.summary);
  }
}

async function load(db: Db, ticketId: string): Promise<SavedMessage[]> {
  const { rows } = await db.query<{ body: SavedMessage }>(
    "select body from messages where ticket_id = $1 order by seq",
    [ticketId],
  );
  return rows.map((row) => row.body);
}

async function claim(db: Db, leaseMs: number): Promise<Ticket | undefined> {
  const { rows } = await db.query<Ticket>(
    `update tickets set attempts = attempts + 1, lease_token = lease_token + 1,
       lease_until = now() + $1 * interval '1 millisecond'
     where id = (
       select id from tickets
       where status = 'queued' and available_at <= now()
         and (lease_until is null or lease_until < now())
       order by available_at for update skip locked limit 1
     ) returning id, customer_id, attempts, lease_token`,
    [leaseMs],
  );
  return rows[0];
}

async function hold(tx: Tx, ticket: Ticket, changes: string, values: unknown[] = []) {
  const { rowCount } = await tx.query(
    `update tickets set ${changes} where id = $1 and lease_token = $2 and status = 'queued'`,
    [ticket.id, ticket.lease_token, ...values],
  );
  if (rowCount === 0) throw new LostLease();
}

function save(db: Db, ticket: Ticket, decision: Decision): Promise<void> {
  return inTx(db, async (tx) => {
    await hold(tx, ticket, "attempts = 0");
    await tx.query(
      `insert into messages (ticket_id, seq, body)
       select $1, max(seq) + 1, $2 from messages where ticket_id = $1`,
      [ticket.id, { role: "assistant", content: notes[decision.action], decision }],
    );
    await record(tx, { ticketId: ticket.id, kind: `agent_chose_${decision.action}` });
  });
}

function park(db: Db, ticket: Ticket): Promise<boolean> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<Pick<Refund, "id" | "status" | "attempts">>(
      `select r.id, r.status, r.attempts from refunds r
       join ticket_refunds l on l.refund_id = r.id where l.ticket_id = $1
       order by r.id for update of r`,
      [ticket.id],
    );
    const moving = rows.find(isMoving);
    if (!moving) return false;
    await hold(
      tx,
      ticket,
      "status = 'waiting', waiting_on = $3, lease_until = null, attempts = 0",
      [moving.id],
    );
    return true;
  });
}

function postpone(db: Db, ticket: Ticket, delayMs: number, reason: string): Promise<void> {
  return inTx(db, async (tx) => {
    await hold(
      tx,
      ticket,
      "lease_until = null, available_at = now() + $3 * interval '1 millisecond'",
      [delayMs],
    );
    await record(tx, { ticketId: ticket.id, kind: "agent_retried", detail: reason });
  }).catch((error) => {
    if (!(error instanceof LostLease)) throw error;
  });
}

function close(
  db: Db,
  ticket: Ticket,
  status: "done" | "needs_person",
  text: string,
  reason = "",
): Promise<void> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<Refund>(
      `${refundQuery} join ticket_refunds l on l.refund_id = r.id
       where l.ticket_id = $1 and (l.told_status is distinct from r.status or l.asked_at > (
         select max(created_at) from messages where ticket_id = $1 and body->>'role' = 'user'
       )) order by l.asked_at for share of r`,
      [ticket.id],
    );
    await hold(tx, ticket, "status = $3, lease_until = null, attempts = 0", [status]);
    const body = [text, ...rows.map(describeRefund)].join("\n\n");
    await tx.query("insert into replies (ticket_id, body) values ($1, $2)", [ticket.id, body]);
    await tx.query(
      `update ticket_refunds l set told_status = r.status from refunds r
       where l.ticket_id = $1 and r.id = l.refund_id and r.id = any($2)`,
      [ticket.id, rows.map((refund) => refund.id)],
    );
    await record(tx, {
      ticketId: ticket.id,
      kind: status === "done" ? "agent_replied" : "handed_to_person",
      detail: reason,
    });
  });
}
