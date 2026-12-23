import { clearlyRequested } from "./check.ts";
import type { Db } from "./db.ts";
import type { Model, Tool, ToolCall } from "./model.ts";
import { type Reason, reasons } from "./policy.ts";
import {
  describeRefund,
  formatMoney,
  isMoving,
  type RefundStatus,
  requestRefund,
} from "./refunds.ts";

export type ToolResult =
  | { kind: "refunds"; content: string }
  | { kind: "error"; content: string }
  | { kind: "wait"; refundId: string }
  | { kind: "question" }
  | { kind: "person"; summary: string };

export interface Item {
  item_id: string;
  name: string;
  price: string;
  ordered: string;
  delivered: string;
  refund: RefundStatus | "none";
}

export function buildTools(items: Item[]): Tool[] {
  const refundItems: Tool = {
    type: "function",
    function: {
      name: "refund_items",
      description: "Request a refund for the items the customer clearly asked about.",
      parameters: {
        type: "object",
        required: ["items"],
        properties: {
          items: {
            type: "array",
            minItems: 1,
            maxItems: items.length,
            items: {
              type: "object",
              required: ["item_id", "reason"],
              properties: {
                item_id: { type: "string", enum: items.map((item) => item.item_id) },
                reason: { type: "string", enum: reasons },
              },
            },
          },
        },
      },
    },
  };
  const askCustomer: Tool = {
    type: "function",
    function: {
      name: "ask_customer",
      description: "Ask the customer which item they mean, when it is not clear.",
      parameters: { type: "object", properties: {} },
    },
  };
  const askPerson: Tool = {
    type: "function",
    function: {
      name: "ask_person",
      description:
        "Hand the ticket to a person on the team. Use it for anything that is not a refund, or when the customer asks for a person.",
      parameters: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string", description: "What the customer needs." } },
      },
    },
  };
  return items.length > 0 ? [refundItems, askCustomer, askPerson] : [askPerson];
}

export async function listItems(db: Db, customerId: string): Promise<Item[]> {
  const { rows } = await db.query<Omit<Item, "price"> & { amount_cents: number; currency: string }>(
    `select i.id as item_id, i.name, i.amount_cents, o.currency,
            to_char(o.placed_at, 'YYYY-MM-DD') as ordered,
            coalesce(to_char(o.delivered_at, 'YYYY-MM-DD'), 'not yet') as delivered,
            coalesce(r.status, 'none') as refund
     from orders o join order_items i on i.order_id = o.id left join refunds r on r.item_id = i.id
     where o.customer_id = $1 order by o.placed_at desc, i.id limit 50`,
    [customerId],
  );
  return rows.map(({ amount_cents, currency, ...item }) => ({
    ...item,
    price: formatMoney(amount_cents, currency),
  }));
}

function parse(call: ToolCall): Record<string, unknown> {
  try {
    const value = JSON.parse(call.function.arguments || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

const failure = (content: string): ToolResult => ({ kind: "error", content: `Error: ${content}` });

async function secondReadingAgrees(
  model: Model,
  written: string[],
  items: Item[],
  requests: { item_id: string }[],
): Promise<boolean> {
  const wanted = new Set(requests.map((request) => request.item_id));
  const fresh = items.filter((item) => wanted.has(item.item_id) && item.refund === "none");
  if (fresh.length === 0) return true;
  const label = (item: Item) =>
    items.filter((other) => other.name === item.name).length === 1
      ? item.name
      : `${item.name}, ordered ${item.ordered}, ${item.item_id}`;
  const clear = await clearlyRequested(model, written, items.map(label));
  return fresh.every((item) => clear.has(label(item)));
}

export async function runTool(
  db: Db,
  model: Model,
  ticket: { id: string; customer_id: string },
  written: string[],
  call: ToolCall,
): Promise<ToolResult> {
  const input = parse(call);
  switch (call.function.name) {
    case "refund_items": {
      const wanted = Array.isArray(input.items) ? input.items : [];
      if (wanted.length === 0) return failure("items is empty");
      for (const entry of wanted) {
        if (typeof entry?.item_id !== "string" || !reasons.includes(entry.reason)) {
          return failure(`each item needs an item_id and a reason from: ${reasons.join(", ")}`);
        }
      }
      const requests = wanted as { item_id: string; reason: Reason }[];
      const items = await listItems(db, ticket.customer_id);
      if (!(await secondReadingAgrees(model, written, items, requests))) {
        return {
          kind: "person",
          summary: "It is not clear that the customer asked for this refund",
        };
      }
      const lines: string[] = [];
      let waitFor: string | undefined;
      for (const entry of requests) {
        const refund = await requestRefund(db, {
          itemId: entry.item_id,
          customerId: ticket.customer_id,
          reason: entry.reason,
          ticketId: ticket.id,
        });
        if (!refund) return failure(`this customer has no item ${entry.item_id}`);
        if (isMoving(refund)) waitFor ??= refund.id;
        lines.push(describeRefund(refund));
      }
      return waitFor
        ? { kind: "wait", refundId: waitFor }
        : { kind: "refunds", content: lines.join("\n") };
    }

    case "ask_customer":
      return { kind: "question" };

    case "ask_person":
      return { kind: "person", summary: String(input.summary ?? "").slice(0, 500) };

    default:
      return failure(`there is no tool called ${call.function.name}`);
  }
}
