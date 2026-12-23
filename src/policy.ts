export const reasons = ["damaged", "wrong_item", "not_received", "changed_mind"] as const;
export type Reason = (typeof reasons)[number];

export type Rule =
  | "within_policy"
  | "outside_window"
  | "other_currency"
  | "not_delivered"
  | "delivery_disputed"
  | "over_item_limit"
  | "over_customer_limit";

export interface PolicyInput {
  amountCents: number;
  currency: string;
  deliveredAt: Date | null;
  reason: Reason;
  autoPaidCents: number;
  now: Date;
}

export interface Decision {
  action: "pay" | "review" | "deny";
  rule: Rule;
}

export const shopCurrency = "USD";
export const windowDays = 30;
export const itemLimitCents = 10_000;
export const customerLimitCents = 20_000;

export function decide(input: PolicyInput): Decision {
  const { amountCents, currency, deliveredAt, reason, autoPaidCents, now } = input;
  if (deliveredAt && now.getTime() - deliveredAt.getTime() > windowDays * 86_400_000) {
    return { action: "deny", rule: "outside_window" };
  }
  if (currency !== shopCurrency) return { action: "review", rule: "other_currency" };
  if (!deliveredAt) return { action: "review", rule: "not_delivered" };
  if (reason === "not_received") return { action: "review", rule: "delivery_disputed" };
  if (amountCents > itemLimitCents) return { action: "review", rule: "over_item_limit" };
  if (autoPaidCents + amountCents > customerLimitCents) {
    return { action: "review", rule: "over_customer_limit" };
  }
  return { action: "pay", rule: "within_policy" };
}
