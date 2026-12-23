# Payonce

A refund agent for online shops. It reads what the customer wrote, applies the shop's rules, sends the money and replies. One item is refunded once, even if the network fails or the process dies halfway.

![The operator console with a ticket waiting for approval](docs/console.png)

## How it works

![How a request becomes one refund](docs/flow.svg)

The model only fills in a form: what the customer wants, which items and why. A second reading must point to the words that name each item before any money moves. Limits, deadlines and payments live in code, so nothing a customer writes can change them. The reply comes from the database, so the agent cannot announce a refund it did not make.

## Does it hold up?

Each failure was forced on 20 refunds, with real processes, real HTTP and a real Postgres. We then counted the refunds in the provider's database.

![Refunds paid twice in each failure, for three ways of paying](docs/drill.svg)

An idempotency key solves most of it. When the key has expired, only checking the provider before paying again avoids the second refund.

We also ran a small local model, Qwen3 4B, on 32 customer messages kept out of its tuning. It handled [31 of them correctly](docs/eval.json) and refunded nothing by mistake. The other one went to a person when a question to the customer was enough.

## Run it

You need Node 22.18 or newer and any model server that speaks the chat completions format and supports JSON schema output. Postgres is downloaded with the packages.

```sh
npm ci
cp .env.example .env
```

Choose two different tokens in `.env`, point it to your model and start everything:

```sh
npm run dev
```

Open http://127.0.0.1:3000 and sign in with `OPERATOR_TOKEN`. Your shop's server opens tickets with `SHOP_TOKEN`, which cannot approve anything. Keep it off your web pages and check who the customer is before you call the API.

| Command         | What it does                                |
| --------------- | ------------------------------------------- |
| `npm test`      | Runs every test, including the browser ones |
| `npm run drill` | Repeats the failures shown above            |
| `npm run eval`  | Measures your model on 32 customer messages |

The tests that need a model run when `MODEL_URL` and `MODEL_NAME` are set.

## Limits

- The payment provider is a sandbox included here. A real one needs its own version of [`src/provider.ts`](src/provider.ts). It must accept idempotency keys and let you search refunds.
- A request that is still on its way after the provider forgets its key could pay again.
- The rules are fixed in [`src/policy.ts`](src/policy.ts): 30 days, $100 per item and $200 per customer every 30 days without approval.
- Conversations stay in the database until you call `DELETE /api/customers/:id` with `OPERATOR_TOKEN`. It erases the name and every message, and keeps the orders, the refund records and the customer id, so use ids that say nothing about the person.
- Models read differently. Run `npm run eval` with yours before you trust it with money.
- Customer messages go to the server in `MODEL_URL`. Choose one you trust with them.

[MIT](LICENSE)
