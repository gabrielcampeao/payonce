import type { Db } from "./db.ts";
import { inTx } from "./db.ts";
import { explain, type Provider } from "./provider.ts";
import {
  doubtfulAttempts,
  finishRefund,
  type Refund,
  record,
  refundQuery,
  wakeTickets,
} from "./refunds.ts";

export interface PayoutOptions {
  leaseMs: number;
  retryBaseMs: number;
}

const longestRetryMs = 300_000;

export function retryDelay(baseMs: number, attempts: number): number {
  const delay = Math.min(baseMs * 2 ** Math.min(attempts - 1, 20), longestRetryMs);
  return Math.round(delay * (0.75 + Math.random() / 4));
}

async function claim(db: Db, leaseMs: number): Promise<Refund | undefined> {
  return inTx(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `update refunds set status = 'sending', attempts = attempts + 1,
         lease_token = lease_token + 1, updated_at = now(),
         lease_until = now() + $1 * interval '1 millisecond'
       where id = (
         select id from refunds
         where status in ('approved', 'sending') and available_at <= now()
           and (lease_until is null or lease_until < now())
         order by available_at for update skip locked limit 1
       ) returning id`,
      [leaseMs],
    );
    if (!rows[0]) return undefined;
    const claimed = await tx.query<Refund>(`${refundQuery} where r.id = $1`, [rows[0].id]);
    return claimed.rows[0];
  });
}

async function postpone(db: Db, refund: Refund, delayMs: number, message: string): Promise<void> {
  await inTx(db, async (tx) => {
    const { rowCount } = await tx.query(
      `update refunds set lease_until = null, last_error = $3, updated_at = now(),
         available_at = now() + $4 * interval '1 millisecond'
       where id = $1 and lease_token = $2 and status = 'sending'`,
      [refund.id, refund.lease_token, message, delayMs],
    );
    if (rowCount === 0) return;
    if (refund.attempts <= doubtfulAttempts) {
      await record(tx, { refundId: refund.id, kind: "refund_unconfirmed", detail: message });
    }
    if (refund.attempts === doubtfulAttempts) await wakeTickets(tx, refund.id);
  });
}

async function settle(provider: Provider, refund: Refund, deadline: number) {
  if (refund.attempts > 1) {
    const found = await provider.find(refund);
    if (found) return { paid: found };
  }
  if (Date.now() > deadline) throw new Error("the lease ran out before the payment was sent");
  const result = await provider.send(refund);
  if (result.kind === "paid") return { paid: result.id };
  if (result.kind === "unknown") throw new Error(result.message);
  const found = await provider.find(refund);
  return found ? { paid: found } : { failed: result.message };
}

export async function payNext(db: Db, provider: Provider, options: PayoutOptions) {
  const deadline = Date.now() + options.leaseMs;
  const refund = await claim(db, options.leaseMs);
  if (!refund) return false;
  let outcome: Awaited<ReturnType<typeof settle>>;
  try {
    outcome = await settle(provider, refund, deadline);
  } catch (error) {
    const delay = retryDelay(options.retryBaseMs, refund.attempts);
    await postpone(db, refund, delay, explain(error));
    return true;
  }
  await finishRefund(db, refund, outcome);
  return true;
}
