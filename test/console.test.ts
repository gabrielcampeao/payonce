import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Browser, chromium, type Page } from "playwright-core";
import { freePort } from "../scripts/postgres.ts";
import { requestRefund } from "../src/refunds.ts";
import { createTicket } from "../src/tickets.ts";
import { type Stack, startStack, until } from "./support/stack.ts";

let stack: Stack;
let browser: Browser;
let page: Page;
let base: string;
const problems: string[] = [];

before(async () => {
  stack = await startStack({ POLL_MS: "50" });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await stack.start("src/server.ts", "server ready", { PORT: String(port) });
  await stack.start("src/worker.ts", "worker ready", { MODEL_URL: "" });
  browser = await chromium.launch({
    channel: process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : "chrome"),
  });
  page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => problems.push(error.message));
});
after(async () => {
  await browser?.close();
  await stack?.stop();
});

async function largeRefund(customerId: string, message: string) {
  const { items } = await stack.order({
    customerId,
    customerName: customerId,
    items: [{ name: "Office chair", cents: 32_000 }],
  });
  const ticketId = await createTicket(stack.db, customerId, message);
  const refund = await requestRefund(stack.db, {
    itemId: items[0]?.id ?? "",
    customerId,
    reason: "damaged",
    ticketId,
  });
  assert.equal(refund?.status, "review");
  return { ticketId, refundId: refund.id };
}

test("a wrong token is explained and the right one opens the list", async () => {
  await page.goto(base);
  await page.getByLabel("Access token").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText("That token was not accepted").waitFor();
  await page.getByLabel("Access token").fill("operator");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("link", { name: "New ticket" }).waitFor();
});

test("approving in the browser pays the bank once", async () => {
  const { ticketId, refundId } = await largeRefund("Marina", "The chair came broken.");
  await page.goto(`${base}/#${ticketId}`);
  await page.getByRole("button", { name: "Approve $320.00" }).dblclick();
  await page.getByText("Paid", { exact: true }).waitFor();
  const { rows } = await stack.bank.query("select id from refunds where reference = $1", [
    refundId,
  ]);
  assert.equal(rows.length, 1);
  await page.getByText(rows[0].id).first().waitFor();
});

test("denying in the browser sends nothing", async () => {
  const { ticketId, refundId } = await largeRefund("Otto", "I want my money back.");
  await page.goto(`${base}/#${ticketId}`);
  await page.getByRole("button", { name: "Deny" }).click();
  await page.getByText("Denied", { exact: true }).waitFor();
  const { rows } = await stack.bank.query("select id from refunds where reference = $1", [
    refundId,
  ]);
  assert.equal(rows.length, 0);
});

test("a person can refund an item from the ticket and the customer is told", async () => {
  await stack.order({
    customerId: "Sol",
    customerName: "Sol",
    items: [{ name: "Mug", cents: 900 }],
  });
  const ticketId = await createTicket(stack.db, "Sol", "Something odd happened with my order.");
  await stack.db.query("update tickets set status = 'needs_person' where id = $1", [ticketId]);
  await page.goto(`${base}/#${ticketId}`);
  await page.getByRole("button", { name: "Refund this item" }).click();
  await page.getByText("Mug: your refund of $9.00 was sent.").waitFor();
  await page.getByLabel("Your reply to the customer").fill("Sorry about that, Sol.");
  await page.getByRole("button", { name: "Send reply" }).click();
  await page.locator("article").getByText("Sorry about that, Sol.").waitFor();
});

test("a draft stays with its ticket and the chosen item survives an update", async () => {
  const ticket = async (name: string) => {
    await stack.order({
      customerId: name,
      customerName: name,
      items: [
        { name: "Lamp", cents: 900 },
        { name: "Mug", cents: 800 },
      ],
    });
    const id = await createTicket(stack.db, name, `Hello from ${name}`);
    await stack.db.query("update tickets set status = 'needs_person' where id = $1", [id]);
    return id;
  };
  const [first, second] = [await ticket("Vera"), await ticket("Igor")];
  const reply = page.getByLabel("Your reply to the customer");
  const chosen = page.getByLabel("Refund an item yourself");
  await page.goto(`${base}/#${first}`);
  await page.locator("article").getByText("Hello from Vera").waitFor();
  await reply.fill("Only for Vera");
  await chosen.selectOption({ index: 1 });
  const mug = await chosen.inputValue();
  await stack.db.query("insert into events (ticket_id, kind) values ($1, 'agent_retried')", [
    first,
  ]);
  await page.getByText("The agent will try again").waitFor();
  assert.equal(await reply.inputValue(), "Only for Vera");
  assert.equal(await chosen.inputValue(), mug);
  await page.goto(`${base}/#${second}`);
  await page.locator("article").getByText("Hello from Igor").waitFor();
  assert.equal(await reply.inputValue(), "");
});

test("what the customer writes is shown as text, never run", async () => {
  const attack = `<img src=x onerror="document.title='broken in'"> <script>alert(1)</script>`;
  await stack.order({
    customerId: "Rui",
    customerName: "Rui",
    items: [{ name: "Mug", cents: 900 }],
  });
  await page.goto(`${base}/#new`);
  await page.locator("[name=customerId]").selectOption("Rui");
  await page.getByLabel("What the customer wrote").fill(attack);
  await page.getByRole("button", { name: "Open ticket" }).click();
  await page.locator("article").getByText(attack).waitFor();
  assert.equal(await page.title(), "Payonce");
  assert.equal(await page.locator("article img, article script").count(), 0);
});

test("the page fits a phone and reports no errors", async () => {
  await page.setViewportSize({ width: 360, height: 740 });
  await until("the layout", async () => page.locator(".back").isVisible());
  const overflow = await page.evaluate("document.documentElement.scrollWidth - innerWidth");
  assert.equal(overflow, 0);
  assert.deepEqual(problems, []);
});
