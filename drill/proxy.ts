import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export type Fault =
  | "none"
  | "lost_reply"
  | "late_commit"
  | "sent_twice"
  | "provider_down"
  | "error_after_commit"
  | "slow_reply"
  | "worker_killed";

export interface FaultProxy {
  url: string;
  attempts(reference: string): number;
  settled(): Promise<void>;
  close(): Promise<void>;
}

export interface ProxyOptions {
  target: string;
  fault(reference: string, attempt: number): Fault;
  delayMs: number;
  lookupDelayMs?(): number;
  kill?(): Promise<void>;
}

async function read(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

export async function startProxy(options: ProxyOptions): Promise<FaultProxy> {
  const counts = new Map<string, number>();
  const running = new Set<Promise<void>>();
  const wait = () => sleep(options.delayMs);

  const server = createServer((request, response) => {
    const work = (async () => {
      const body = await read(request);
      const headers: Record<string, string> = {};
      for (const name of ["authorization", "content-type", "idempotency-key"]) {
        const value = request.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      const forward = async () => {
        const reply = await fetch(`${options.target}${request.url}`, {
          method: request.method ?? "GET",
          headers,
          ...(body ? { body } : {}),
        });
        return { status: reply.status, text: await reply.text() };
      };
      const answer = (reply: { status: number; text: string }) => {
        if (response.destroyed) return;
        response.writeHead(reply.status, { "content-type": "application/json" }).end(reply.text);
      };
      const hangUp = () => void request.socket.destroy();

      if (request.method !== "POST") {
        await sleep(options.lookupDelayMs?.() ?? 0);
        return answer(await forward());
      }

      const { reference } = JSON.parse(body) as { reference: string };
      const attempt = (counts.get(reference) ?? 0) + 1;
      counts.set(reference, attempt);

      switch (options.fault(reference, attempt)) {
        case "none":
          return answer(await forward());
        case "lost_reply":
          await forward();
          return hangUp();
        case "late_commit":
          await wait();
          return answer(await forward());
        case "sent_twice": {
          const [first] = await Promise.all([forward(), forward()]);
          return answer(first);
        }
        case "provider_down":
          return hangUp();
        case "error_after_commit":
          await forward();
          return answer({ status: 502, text: '{"error":"bad gateway"}' });
        case "slow_reply": {
          const reply = await forward();
          await wait();
          return answer(reply);
        }
        case "worker_killed":
          await forward();
          await options.kill?.();
          return hangUp();
      }
    })().catch((error) => {
      console.error(`proxy: ${error}`);
      response.destroy();
    });
    running.add(work);
    work.finally(() => running.delete(work));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    attempts: (reference) => counts.get(reference) ?? 0,
    settled: async () => {
      while (running.size > 0) await Promise.all(running);
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
