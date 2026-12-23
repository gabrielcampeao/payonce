import { setTimeout as sleep } from "node:timers/promises";
import { workTicket } from "./agent.ts";
import { number, required } from "./config.ts";
import { connect } from "./db.ts";
import { createModel } from "./model.ts";
import { payNext } from "./payout.ts";
import { createProvider, explain } from "./provider.ts";

const db = connect(required("DATABASE_URL"));
const provider = createProvider({
  url: required("PROVIDER_URL"),
  key: required("PROVIDER_KEY"),
  timeoutMs: number("PROVIDER_TIMEOUT_MS", 10_000),
});
const pollMs = number("POLL_MS", 500);
const leaseMs = number("LEASE_MS", 60_000);
const retryBaseMs = number("RETRY_BASE_MS", 1_000);
const stopping = new AbortController();

async function repeat(name: string, work: () => Promise<boolean>): Promise<void> {
  while (!stopping.signal.aborted) {
    const busy = await work().catch((error) => {
      console.error(`${name}: ${explain(error)}`);
      return false;
    });
    if (!busy) await sleep(pollMs, undefined, { signal: stopping.signal }).catch(() => {});
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopping.abort());

await db.query("select 1");
console.log("worker ready");
const loops = Array.from({ length: number("PAYOUT_LOOPS", 2) }, () =>
  repeat("payout", () => payNext(db, provider, { leaseMs, retryBaseMs })),
);
const modelUrl = process.env.MODEL_URL;
if (modelUrl) {
  const model = createModel({
    url: modelUrl,
    name: required("MODEL_NAME"),
    key: process.env.MODEL_KEY,
    timeoutMs: number("MODEL_TIMEOUT_MS", 120_000),
  });
  loops.push(repeat("agent", () => workTicket(db, model, { leaseMs, retryBaseMs })));
} else {
  console.log("MODEL_URL is not set, so tickets will stay in the queue");
}
await Promise.all(loops);
await db.end();
