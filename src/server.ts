import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import files from "@fastify/static";
import Fastify from "fastify";
import { number, required } from "./config.ts";
import { connect, migrate } from "./db.ts";
import { type Reason, reasons } from "./policy.ts";
import { decideRefund, operatorRefund, refundQuery } from "./refunds.ts";
import { addMessage, createTicket } from "./tickets.ts";

const db = connect(required("DATABASE_URL"));
const digest = (value: string) => createHash("sha256").update(value).digest();
const token = digest(`Bearer ${required("API_TOKEN")}`);

const app = Fastify({ bodyLimit: 32_768 });
const uuid = { type: "string", format: "uuid" };
const text = { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" };
const id = { type: "string", minLength: 1, maxLength: 200 };
const params = { type: "object", required: ["id"], properties: { id: uuid } };

app.addHook("onSend", async (_request, reply) => {
  reply.headers({
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
});

app.setErrorHandler<Error & { statusCode?: number }>((error, _request, reply) => {
  const status = error.statusCode ?? 500;
  if (status >= 500) console.error(error);
  return reply.code(status).send({ error: status >= 500 ? "internal error" : error.message });
});

app.get("/health", async () => {
  await db.query("select 1");
  return { status: "ok" };
});

await app.register(files, { root: fileURLToPath(new URL("../public", import.meta.url)) });

await app.register(
  async (api) => {
    api.addHook("onRequest", async (request, reply) => {
      if (!timingSafeEqual(digest(request.headers.authorization ?? ""), token)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      reply.header("cache-control", "no-store");
    });

    api.get("/customers", async () => {
      const { rows } = await db.query("select id, name from customers order by name limit 200");
      return rows;
    });

    api.get("/tickets", async () => {
      const { rows } = await db.query(
        `select t.id, c.name as customer, t.message, t.created_at, t.status,
                exists (
                  select 1 from ticket_refunds l join refunds r on r.id = l.refund_id
                  where l.ticket_id = t.id and r.status in ('review', 'failed')
                ) as needs_decision
         from tickets t join customers c on c.id = t.customer_id
         order by t.created_at desc limit 100`,
      );
      return rows;
    });

    api.post<{ Body: { customerId: string; message: string } }>(
      "/tickets",
      {
        schema: {
          body: {
            type: "object",
            required: ["customerId", "message"],
            properties: { customerId: id, message: text },
          },
        },
      },
      async (request, reply) => {
        const ticketId = await createTicket(db, request.body.customerId, request.body.message);
        if (!ticketId) return reply.code(404).send({ error: "customer not found" });
        return reply.code(202).send({ id: ticketId });
      },
    );

    api.get<{ Params: { id: string } }>(
      "/tickets/:id",
      { schema: { params } },
      async (request, reply) => {
        const values = [request.params.id];
        const ticket = await db.query(
          `select t.id, c.name as customer, t.status, t.created_at
           from tickets t join customers c on c.id = t.customer_id where t.id = $1`,
          values,
        );
        if (!ticket.rows[0]) return reply.code(404).send({ error: "ticket not found" });
        const conversation = await db.query(
          `select 'customer' as author, body->>'content' as body, created_at from messages
           where ticket_id = $1 and body->>'role' = 'user'
           union all select 'shop', body, created_at from replies where ticket_id = $1
           order by created_at`,
          values,
        );
        const refunds = await db.query(
          `${refundQuery} join ticket_refunds l on l.refund_id = r.id
           where l.ticket_id = $1 order by r.created_at`,
          values,
        );
        const events = await db.query(
          `select e.kind, e.detail, e.created_at, i.name as item from events e
           left join refunds r on r.id = e.refund_id left join order_items i on i.id = r.item_id
           where e.ticket_id = $1
              or e.refund_id in (select refund_id from ticket_refunds where ticket_id = $1)
           order by e.id`,
          values,
        );
        return {
          ...ticket.rows[0],
          conversation: conversation.rows,
          refunds: refunds.rows,
          events: events.rows,
        };
      },
    );

    api.post<{ Params: { id: string }; Body: { message: string } }>(
      "/tickets/:id/messages",
      {
        schema: {
          params,
          body: { type: "object", required: ["message"], properties: { message: text } },
        },
      },
      async (request, reply) => {
        const added = await addMessage(db, request.params.id, request.body.message);
        if (!added) return reply.code(409).send({ error: "this ticket is not open for messages" });
        return reply.code(202).send({ id: request.params.id });
      },
    );

    api.post<{ Body: { itemId: string; reason: Reason } }>(
      "/refunds",
      {
        schema: {
          body: {
            type: "object",
            required: ["itemId", "reason"],
            properties: { itemId: id, reason: { type: "string", enum: [...reasons] } },
          },
        },
      },
      async (request, reply) => {
        const result = await operatorRefund(db, request.body.itemId, request.body.reason);
        if (!result) return reply.code(404).send({ error: "item not found" });
        const { id: refundId, status } = result.refund;
        return reply.code(result.created ? 202 : 200).send({ id: refundId, status });
      },
    );

    api.post<{
      Params: { id: string };
      Body: { decision: "approve" | "deny"; from: "review" | "denied" | "failed" };
    }>(
      "/refunds/:id/decision",
      {
        schema: {
          params,
          body: {
            type: "object",
            required: ["decision", "from"],
            properties: {
              decision: { type: "string", enum: ["approve", "deny"] },
              from: { type: "string", enum: ["review", "denied", "failed"] },
            },
          },
        },
      },
      async (request, reply) => {
        const { decision, from } = request.body;
        const changed = await decideRefund(db, request.params.id, decision, from);
        if (!changed) return reply.code(409).send({ error: "this refund has already changed" });
        return { status: decision === "approve" ? "approved" : "denied" };
      },
    );
  },
  { prefix: "/api" },
);

await migrate(db);
const address = await app.listen({
  host: process.env.HOST || "127.0.0.1",
  port: number("PORT", 3000),
});
console.log(`server ready at ${address}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await db.end();
  });
}
