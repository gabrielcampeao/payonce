import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import files from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { number, required } from "./config.ts";
import { connect, migrate } from "./db.ts";
import { listItems } from "./items.ts";
import { type Reason, reasons } from "./policy.ts";
import {
  decideRefund,
  doubtfulAttempts,
  operatorRefund,
  type Refund,
  refundQuery,
} from "./refunds.ts";
import { addMessage, createTicket, eraseCustomer, replyAsPerson } from "./tickets.ts";

const db = connect(required("DATABASE_URL"));
const digest = (value: string) => createHash("sha256").update(value).digest();
const operatorToken = digest(`Bearer ${required("OPERATOR_TOKEN")}`);
const shopToken = digest(`Bearer ${required("SHOP_TOKEN")}`);
if (shopToken.equals(operatorToken)) {
  throw new Error("SHOP_TOKEN and OPERATOR_TOKEN must be different");
}

const app = Fastify({ bodyLimit: 32_768, requestTimeout: 30_000 });
const uuid = { type: "string", format: "uuid" };
const message = {
  type: "object",
  required: ["message"],
  properties: { message: { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" } },
};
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

app.setErrorHandler<Error & { statusCode?: number; code?: string }>((error, _request, reply) => {
  const status = error.statusCode ?? 500;
  if (status >= 500) console.error(`request failed: ${error.code ?? error.name} ${error.message}`);
  return reply.code(status).send({ error: status >= 500 ? "internal error" : error.message });
});

app.get("/health", async () => {
  await db.query("select 1");
  return { status: "ok" };
});

await app.register(files, { root: fileURLToPath(new URL("../public", import.meta.url)) });

function guard(...allowed: Buffer[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const given = digest(request.headers.authorization ?? "");
    if (!allowed.some((token) => timingSafeEqual(given, token))) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    reply.header("cache-control", "no-store");
  };
}

async function readConversation(ticketId: string) {
  const { rows } = await db.query(
    `select 'customer' as author, body->>'content' as body, created_at from messages
     where ticket_id = $1 and body->>'role' = 'user'
     union all select 'shop', body, created_at from replies where ticket_id = $1
     order by created_at`,
    [ticketId],
  );
  return rows;
}

await app.register(
  async (shop) => {
    shop.addHook("onRequest", guard(shopToken, operatorToken));
    const owner = { type: "object", required: ["customerId"], properties: { customerId: id } };
    const owned = {
      type: "object",
      required: ["customerId", "id"],
      properties: { customerId: id, id: uuid },
    };

    shop.post<{ Params: { customerId: string }; Body: { message: string } }>(
      "/",
      { schema: { params: owner, body: message } },
      async (request, reply) => {
        const ticketId = await createTicket(db, request.params.customerId, request.body.message);
        return reply.code(202).send({ id: ticketId });
      },
    );

    shop.get<{ Params: { customerId: string; id: string } }>(
      "/:id",
      { schema: { params: owned } },
      async (request, reply) => {
        const { rows } = await db.query(
          "select id, status, created_at from tickets where id = $1 and customer_id = $2",
          [request.params.id, request.params.customerId],
        );
        if (!rows[0]) return reply.code(404).send({ error: "ticket not found" });
        return { ...rows[0], conversation: await readConversation(rows[0].id) };
      },
    );

    shop.post<{ Params: { customerId: string; id: string }; Body: { message: string } }>(
      "/:id/messages",
      { schema: { params: owned, body: message } },
      async (request, reply) => {
        const { customerId, id: ticketId } = request.params;
        await addMessage(db, customerId, ticketId, request.body.message);
        return reply.code(202).send({ id: ticketId });
      },
    );
  },
  { prefix: "/api/customers/:customerId/tickets" },
);

await app.register(
  async (operator) => {
    operator.addHook("onRequest", guard(operatorToken));

    operator.get("/customers", async () => {
      const { rows } = await db.query("select id, name from customers order by name limit 200");
      return rows;
    });

    operator.delete<{ Params: { customerId: string } }>(
      "/customers/:customerId",
      {
        schema: {
          params: { type: "object", required: ["customerId"], properties: { customerId: id } },
        },
      },
      async (request, reply) => {
        await eraseCustomer(db, request.params.customerId);
        return reply.code(204).send();
      },
    );

    operator.get("/tickets", async () => {
      const { rows } = await db.query(
        `select t.id, c.name as customer, t.message, t.created_at, t.status, d.decision
         from tickets t join customers c on c.id = t.customer_id
         left join lateral (
           select case when r.status = 'sending' then 'doubtful' else r.status end as decision
           from ticket_refunds l join refunds r on r.id = l.refund_id
           where l.ticket_id = t.id and (r.status in ('review', 'failed')
             or (r.status = 'sending' and r.attempts >= $1))
           order by r.created_at limit 1
         ) d on true
         order by (d.decision is not null or t.status = 'needs_person') desc, t.created_at desc
         limit 100`,
        [doubtfulAttempts],
      );
      return rows;
    });

    operator.get<{ Params: { id: string } }>(
      "/tickets/:id",
      { schema: { params } },
      async (request, reply) => {
        const values = [request.params.id];
        const ticket = await db.query(
          `select t.id, t.customer_id, c.name as customer, t.status, t.created_at
           from tickets t join customers c on c.id = t.customer_id where t.id = $1`,
          values,
        );
        if (!ticket.rows[0]) return reply.code(404).send({ error: "ticket not found" });
        const refunds = await db.query<Refund>(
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
          conversation: await readConversation(request.params.id),
          refunds: refunds.rows.map((refund) => ({
            ...refund,
            doubtful: refund.status === "sending" && refund.attempts >= doubtfulAttempts,
          })),
          events: events.rows,
          items: await listItems(db, ticket.rows[0].customer_id),
        };
      },
    );

    operator.post<{ Params: { id: string }; Body: { message: string } }>(
      "/tickets/:id/replies",
      { schema: { params, body: message } },
      async (request, reply) => {
        await replyAsPerson(db, request.params.id, request.body.message);
        return reply.code(201).send({ id: request.params.id });
      },
    );

    operator.post<{ Body: { itemId: string; reason: Reason; ticketId: string } }>(
      "/refunds",
      {
        schema: {
          body: {
            type: "object",
            required: ["itemId", "reason", "ticketId"],
            properties: {
              itemId: id,
              reason: { type: "string", enum: [...reasons] },
              ticketId: uuid,
            },
          },
        },
      },
      async (request, reply) => {
        const result = await operatorRefund(
          db,
          request.body.itemId,
          request.body.reason,
          request.body.ticketId,
        );
        if (!result) return reply.code(404).send({ error: "item not found" });
        const { id: refundId, status } = result.refund;
        return reply.code(result.created ? 202 : 200).send({ id: refundId, status });
      },
    );

    operator.post<{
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
