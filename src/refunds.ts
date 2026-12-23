import type { Db, Tx } from "./db.ts";
import { inTx } from "./db.ts";
import { decide, type Reason, type Rule, windowDays } from "./policy.ts";

export type RefundStatus = "review" | "approved" | "sending" | "paid" | "denied" | "failed";

export interface Refund {
  id: string;
  item_id: string;
  item_name: string;
  charge_id: string;
  customer_id: string;
  amount_cents: number;
  currency: string;
  reason: Reason;
  status: RefundStatus;
  rule: Rule | "operator";
  decided_by: "policy" | "operator";
  provider_refund_id: string | null;
  attempts: number;
  lease_token: number;
  last_error: string | null;
  created_at: Date;
}

interface Item {
  id: string;
  customer_id: string;
  amount_cents: number;
  currency: string;
  delivered_at: Date | null;
}

export const doubtfulAttempts = 5;

export const refundQuery = `
  select r.id, r.item_id, i.name as item_name, o.charge_id, r.customer_id, r.amount_cents,
         r.currency, r.reason, r.status, r.rule, r.decided_by, r.provider_refund_id, r.attempts,
         r.lease_token, r.last_error, r.created_at
  from refunds r join order_items i on i.id = r.item_id join orders o on o.id = i.order_id`;

export async function record(
  tx: Tx,
  event: { ticketId?: string | null; refundId?: string | null; kind: string; detail?: string },
): Promise<void> {
  await tx.query(
    "insert into events (ticket_id, refund_id, kind, detail) values ($1, $2, $3, $4)",
    [event.ticketId ?? null, event.refundId ?? null, event.kind, event.detail ?? ""],
  );
}

async function findItem(tx: Tx, itemId: string): Promise<Item | undefined> {
  const { rows } = await tx.query<Item>(
    `select i.id, o.customer_id, i.amount_cents, o.currency, o.delivered_at
     from order_items i join orders o on o.id = i.order_id
     join customers c on c.id = o.customer_id
     where i.id = $1 for update of c`,
    [itemId],
  );
  return rows[0];
}

async function findRefund(tx: Tx, itemId: string): Promise<Refund | undefined> {
  const { rows } = await tx.query<Refund>(`${refundQuery} where r.item_id = $1`, [itemId]);
  return rows[0];
}

async function createRefund(
  tx: Tx,
  item: Item,
  values: Pick<Refund, "reason" | "status" | "rule" | "decided_by">,
): Promise<Refund> {
  await tx.query(
    `insert into refunds (item_id, customer_id, amount_cents, currency, reason, status, rule, decided_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      item.id,
      item.customer_id,
      item.amount_cents,
      item.currency,
      values.reason,
      values.status,
      values.rule,
      values.decided_by,
    ],
  );
  const refund = await findRefund(tx, item.id);
  if (!refund) throw new Error(`refund for ${item.id} was not saved`);
  return refund;
}

async function linkRefund(tx: Tx, ticketId: string, refundId: string): Promise<void> {
  await tx.query(
    `insert into ticket_refunds (ticket_id, refund_id) values ($1, $2)
     on conflict (ticket_id, refund_id) do update set asked_at = clock_timestamp()`,
    [ticketId, refundId],
  );
}

export function requestRefund(
  db: Db,
  request: { itemId: string; customerId: string; reason: Reason; ticketId: string },
  stillMine: (tx: Tx) => Promise<void> = async () => {},
): Promise<Refund | null> {
  return inTx(db, async (tx) => {
    const item = await findItem(tx, request.itemId);
    if (!item || item.customer_id !== request.customerId) return null;
    await stillMine(tx);

    let refund = await findRefund(tx, item.id);
    if (!refund) {
      const { rows } = await tx.query<{ total: number }>(
        `select coalesce(sum(amount_cents), 0)::int as total from refunds
         where customer_id = $1 and currency = $2 and decided_by = 'policy'
           and status in ('approved', 'sending', 'paid')
           and created_at > now() - $3 * interval '1 day'`,
        [item.customer_id, item.currency, windowDays],
      );
      const { action, rule } = decide({
        amountCents: item.amount_cents,
        currency: item.currency,
        deliveredAt: item.delivered_at,
        reason: request.reason,
        autoPaidCents: rows[0]?.total ?? 0,
        now: new Date(),
      });
      const status = ({ pay: "approved", review: "review", deny: "denied" } as const)[action];
      refund = await createRefund(tx, item, {
        reason: request.reason,
        status,
        rule,
        decided_by: "policy",
      });
      await record(tx, { ...request, refundId: refund.id, kind: `refund_${status}`, detail: rule });
    }
    await linkRefund(tx, request.ticketId, refund.id);
    return refund;
  });
}

export function operatorRefund(
  db: Db,
  itemId: string,
  reason: Reason,
  ticketId?: string,
): Promise<{ refund: Refund; created: boolean } | null> {
  return inTx(db, async (tx) => {
    const item = await findItem(tx, itemId);
    if (!item) return null;
    if (ticketId) {
      const ticket = await tx.query("select 1 from tickets where id = $1 and customer_id = $2", [
        ticketId,
        item.customer_id,
      ]);
      if (ticket.rowCount === 0) return null;
    }
    const existing = await findRefund(tx, item.id);
    if (existing) return { refund: existing, created: false };
    const refund = await createRefund(tx, item, {
      reason,
      status: "approved",
      rule: "operator",
      decided_by: "operator",
    });
    if (ticketId) await linkRefund(tx, ticketId, refund.id);
    await record(tx, { refundId: refund.id, kind: "refund_approved", detail: "operator" });
    return { refund, created: true };
  });
}

export function decideRefund(
  db: Db,
  id: string,
  decision: "approve" | "deny",
  from: "review" | "denied" | "failed",
): Promise<boolean> {
  if (decision === "deny" && from !== "review") return Promise.resolve(false);
  return inTx(db, async (tx) => {
    const status = decision === "approve" ? "approved" : "denied";
    const { rowCount } = await tx.query(
      `update refunds set status = $2, decided_by = 'operator', available_at = now(),
         updated_at = now() where id = $1 and status = $3`,
      [id, status, from],
    );
    if (rowCount === 0) return false;
    await record(tx, { refundId: id, kind: `refund_${status}`, detail: "operator" });
    if (status === "denied") await announce(tx, id);
    return true;
  });
}

export function finishRefund(
  db: Db,
  refund: Pick<Refund, "id" | "lease_token">,
  outcome: { paid: string } | { failed: string },
): Promise<boolean> {
  return inTx(db, async (tx) => {
    const { rowCount } =
      "paid" in outcome
        ? await tx.query(
            `update refunds set status = 'paid', provider_refund_id = $2, lease_until = null,
               last_error = null, updated_at = now() where id = $1 and status <> 'paid'`,
            [refund.id, outcome.paid],
          )
        : await tx.query(
            `update refunds set status = 'failed', last_error = $3, lease_until = null,
               updated_at = now() where id = $1 and status = 'sending' and lease_token = $2`,
            [refund.id, refund.lease_token, outcome.failed],
          );
    if (rowCount === 0) return false;
    await record(
      tx,
      "paid" in outcome
        ? { refundId: refund.id, kind: "refund_paid", detail: outcome.paid }
        : { refundId: refund.id, kind: "refund_failed", detail: outcome.failed },
    );
    await announce(tx, refund.id);
    return true;
  });
}

async function announce(tx: Tx, refundId: string): Promise<void> {
  const { rows } = await tx.query<Refund>(`${refundQuery} where r.id = $1`, [refundId]);
  const refund = rows[0];
  if (!refund) return;
  await tx.query(
    `with told as (
       update ticket_refunds l set told_status = $3 from tickets t
       where l.refund_id = $1 and t.id = l.ticket_id and t.status in ('done', 'needs_person')
       returning l.ticket_id
     ) insert into replies (ticket_id, body) select ticket_id, $2 from told`,
    [refundId, describeRefund(refund), refund.status],
  );
  await wakeTickets(tx, refundId);
}

export async function wakeTickets(tx: Tx, refundId: string): Promise<void> {
  await tx.query(
    `update tickets set status = 'queued', waiting_on = null, available_at = created_at
     where waiting_on = $1`,
    [refundId],
  );
}

export function isMoving(refund: Pick<Refund, "status" | "attempts">): boolean {
  const open = refund.status === "approved" || refund.status === "sending";
  return open && refund.attempts < doubtfulAttempts;
}

export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}

export function describeRefund(refund: Refund): string {
  const subject = `${refund.item_name}: your refund of ${formatMoney(refund.amount_cents, refund.currency)}`;
  switch (refund.status) {
    case "paid":
      return `${subject} was sent. Reference: ${refund.provider_refund_id}.`;
    case "approved":
    case "sending":
      return `${subject} was approved and is being sent.`;
    case "review":
      return `${subject} is waiting for a person to review it.`;
    case "failed":
      return `${subject} could not be sent. A person will look into it.`;
    case "denied":
      return refund.decided_by === "operator"
        ? `${subject} was not approved.`
        : `${subject} was not approved because the item was delivered more than ${windowDays} days ago.`;
  }
}
