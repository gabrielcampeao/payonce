import { createHash, randomBytes } from "node:crypto";
import Fastify from "fastify";
import { number, required } from "../src/config.ts";
import { connect, inTx } from "../src/db.ts";

interface ChargeBody {
  amount: number;
  currency: string;
}

interface RefundBody extends ChargeBody {
  charge: string;
  reference: string;
}

class Rejection extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const db = connect(required("SANDBOX_DATABASE_URL"));
const keyLifetimeMs = number("SANDBOX_KEY_LIFETIME_MS", 86_400_000);
const authorization = `Bearer ${required("PROVIDER_KEY")}`;

await db.query(`
  create table if not exists charges (
    id text primary key,
    amount integer not null,
    currency text not null,
    refunded integer not null default 0 check (refunded <= amount)
  );
  create table if not exists refunds (
    id text primary key,
    charge text not null references charges (id),
    amount integer not null,
    currency text not null,
    reference text not null,
    created_at timestamptz not null default clock_timestamp()
  );
  create index if not exists refunds_reference on refunds (reference);
  create table if not exists idempotency_keys (
    key text primary key,
    request_hash text not null,
    refund_id text references refunds (id),
    created_at timestamptz not null default clock_timestamp()
  );
`);

const app = Fastify();
const amount = { type: "integer", minimum: 1 };
const text = { type: "string", minLength: 1, maxLength: 200 };

app.addHook("onRequest", async (request, reply) => {
  if (request.headers.authorization !== authorization) {
    return reply.code(401).send({ error: "unauthorized" });
  }
});

app.setErrorHandler<Error & { statusCode?: number }>((error, _request, reply) => {
  const status = error instanceof Rejection ? error.status : (error.statusCode ?? 500);
  return reply.code(status).send({ error: error.message });
});

app.post<{ Body: ChargeBody }>(
  "/v1/charges",
  {
    schema: {
      body: {
        type: "object",
        required: ["amount", "currency"],
        properties: { amount, currency: text },
      },
    },
  },
  async (request, reply) => {
    const id = `ch_${randomBytes(9).toString("hex")}`;
    await db.query("insert into charges (id, amount, currency) values ($1, $2, $3)", [
      id,
      request.body.amount,
      request.body.currency,
    ]);
    return reply.code(201).send({ id });
  },
);

app.post<{ Body: RefundBody }>(
  "/v1/refunds",
  {
    schema: {
      body: {
        type: "object",
        required: ["charge", "amount", "currency", "reference"],
        properties: { charge: text, amount, currency: text, reference: text },
      },
    },
  },
  async (request, reply) => {
    const { charge, currency, reference } = request.body;
    const key = request.headers["idempotency-key"];
    const hash = createHash("sha256")
      .update(JSON.stringify([charge, request.body.amount, currency, reference]))
      .digest("hex");

    const refund = await inTx(db, async (tx) => {
      if (typeof key === "string") {
        await tx.query(
          "delete from idempotency_keys where key = $1 and created_at < clock_timestamp() - $2 * interval '1 millisecond'",
          [key, keyLifetimeMs],
        );
        const claimed = await tx.query(
          "insert into idempotency_keys (key, request_hash) values ($1, $2) on conflict do nothing",
          [key, hash],
        );
        if (claimed.rowCount === 0) {
          const { rows } = await tx.query(
            `select k.request_hash, r.id, r.charge, r.amount, r.currency, r.reference
             from idempotency_keys k join refunds r on r.id = k.refund_id where k.key = $1`,
            [key],
          );
          const { request_hash, ...saved } = rows[0];
          if (request_hash !== hash) {
            throw new Rejection(400, "idempotency key was used with a different request");
          }
          return saved;
        }
      }

      const { rows } = await tx.query(
        "select amount, currency, refunded from charges where id = $1 for update",
        [charge],
      );
      if (!rows[0]) throw new Rejection(404, "charge not found");
      if (rows[0].currency !== currency) throw new Rejection(422, "currency does not match");
      if (rows[0].refunded + request.body.amount > rows[0].amount) {
        throw new Rejection(422, "refund is larger than what is left of the charge");
      }

      const id = `re_${randomBytes(9).toString("hex")}`;
      const created = await tx.query(
        `insert into refunds (id, charge, amount, currency, reference) values ($1, $2, $3, $4, $5)
         returning id, charge, amount, currency, reference`,
        [id, charge, request.body.amount, currency, reference],
      );
      await tx.query("update charges set refunded = refunded + $2 where id = $1", [
        charge,
        request.body.amount,
      ]);
      await tx.query("update idempotency_keys set refund_id = $2 where key = $1", [
        key ?? null,
        id,
      ]);
      return created.rows[0];
    });
    return reply.code(201).send(refund);
  },
);

app.get<{ Querystring: { reference: string } }>(
  "/v1/refunds",
  {
    schema: {
      querystring: { type: "object", required: ["reference"], properties: { reference: text } },
    },
  },
  async (request) => {
    const { rows } = await db.query(
      `select id, charge, amount, currency, reference from refunds
       where reference = $1 order by created_at`,
      [request.query.reference],
    );
    return { data: rows };
  },
);

const address = await app.listen({
  host: "127.0.0.1",
  port: number("SANDBOX_PORT", 4100),
});
console.log(`provider ready at ${address}`);
