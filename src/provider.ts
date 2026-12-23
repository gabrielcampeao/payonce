import type { Refund } from "./refunds.ts";

export type SendResult =
  | { kind: "paid"; id: string }
  | { kind: "refused"; message: string }
  | { kind: "unknown"; message: string };

interface ProviderRefund {
  id: string;
  amount: number;
  currency: string;
  reference: string;
}

export interface Provider {
  find(refund: Refund): Promise<string | null>;
  send(refund: Refund): Promise<SendResult>;
}

const retryable = new Set([408, 409, 425, 429]);

export function createProvider(options: { url: string; key: string; timeoutMs: number }): Provider {
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${options.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${options.key}`, ...init.headers },
      signal: AbortSignal.timeout(options.timeoutMs),
    });

  const confirm = (refund: Refund, found: ProviderRefund): string => {
    if (
      typeof found.id !== "string" ||
      found.reference !== refund.id ||
      found.amount !== refund.amount_cents ||
      found.currency !== refund.currency
    ) {
      throw new Error("the provider returned a refund that does not match this one");
    }
    return found.id;
  };

  return {
    async find(refund) {
      const reply = await call(`/v1/refunds?reference=${encodeURIComponent(refund.id)}`);
      if (!reply.ok) throw new Error(`the provider answered ${reply.status} to a lookup`);
      const { data } = (await reply.json()) as { data: ProviderRefund[] };
      return data[0] ? confirm(refund, data[0]) : null;
    },

    async send(refund) {
      try {
        const reply = await call("/v1/refunds", {
          method: "POST",
          headers: { "content-type": "application/json", "idempotency-key": refund.id },
          body: JSON.stringify({
            charge: refund.charge_id,
            amount: refund.amount_cents,
            currency: refund.currency,
            reference: refund.id,
          }),
        });
        if (reply.ok) {
          return { kind: "paid", id: confirm(refund, (await reply.json()) as ProviderRefund) };
        }
        const { error } = (await reply.json().catch(() => ({}))) as { error?: string };
        const message = `${reply.status}: ${error ?? "no explanation"}`.slice(0, 300);
        const refused = reply.status < 500 && !retryable.has(reply.status);
        return { kind: refused ? "refused" : "unknown", message };
      } catch (error) {
        return { kind: "unknown", message: explain(error) };
      }
    },
  };
}

export function explain(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
  return `${error.message}${cause}`.slice(0, 300);
}
