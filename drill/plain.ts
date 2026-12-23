import { setTimeout as sleep } from "node:timers/promises";
import { number, required } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { type Refund, refundQuery } from "../src/refunds.ts";

const db = connect(required("DATABASE_URL"));
const url = required("PROVIDER_URL");
const key = required("PROVIDER_KEY");
const timeoutMs = number("PROVIDER_TIMEOUT_MS", 10_000);
const retryBaseMs = number("RETRY_BASE_MS", 1_000);

async function send(refund: Refund): Promise<string> {
  const reply = await fetch(`${url}/v1/refunds`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      ...(process.env.SEND_KEY ? { "idempotency-key": refund.id } : {}),
    },
    body: JSON.stringify({
      charge: refund.charge_id,
      amount: refund.amount_cents,
      currency: refund.currency,
      reference: refund.id,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!reply.ok) throw new Error(`the provider answered ${reply.status}`);
  return ((await reply.json()) as { id: string }).id;
}

async function pay(refund: Refund): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const id = await send(refund);
      await db.query(
        "update refunds set status = 'paid', provider_refund_id = $2 where id = $1 and status = 'approved'",
        [refund.id, id],
      );
      return;
    } catch {
      await sleep(retryBaseMs * 2 ** (attempt - 1));
    }
  }
  await db.query("update refunds set status = 'failed' where id = $1", [refund.id]);
}

console.log("worker ready");
while (true) {
  const { rows } = await db.query<Refund>(
    `${refundQuery} where r.status = 'approved' order by r.created_at limit 1`,
  );
  if (rows[0]) await pay(rows[0]);
  else await sleep(number("POLL_MS", 500));
}
