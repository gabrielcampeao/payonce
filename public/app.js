const main = document.querySelector("main");
const list = document.querySelector("#list");
const detail = document.querySelector("#detail");
const notice = document.querySelector("#notice");
const newTicket = document.querySelector("#new");

const ticketStatus = {
  queued: ["In progress", ""],
  waiting: ["Sending refund", ""],
  done: ["Answered", "good"],
  needs_person: ["Needs a person", "wait"],
};

const refundStatus = {
  review: ["Waiting for you", "wait"],
  approved: ["Approved", ""],
  sending: ["Sending", ""],
  paid: ["Paid", "good"],
  denied: ["Denied", ""],
  failed: ["Not sent", "bad"],
  doubtful: ["Not confirmed", "bad"],
};

const rules = {
  within_policy: "Within the automatic limits",
  outside_window: "Delivered more than 30 days ago",
  not_delivered: "No delivery on record",
  delivery_disputed: "The customer says it never arrived, but it was delivered",
  other_currency: "Paid in a currency without automatic limits",
  over_item_limit: "Above the limit for one item",
  over_customer_limit: "Above the monthly limit for this customer",
  operator: "Requested by a person",
};

const reasons = {
  damaged: "Damaged",
  wrong_item: "Wrong item",
  not_received: "Not received",
  changed_mind: "Changed their mind",
};

const history = {
  ticket_opened: () => ["The customer wrote"],
  customer_wrote: () => ["The customer wrote again"],
  agent_chose_refund: () => ["The agent read a clear request for a refund"],
  agent_chose_ask_customer: () => ["The agent asked which item it is about"],
  agent_chose_ask_person: () => ["The agent asked for a person"],
  agent_replied: () => ["The reply was sent"],
  handed_to_person: (event) => ["Passed to a person", event.detail],
  person_replied: () => ["A person replied"],
  agent_retried: (event) => ["The agent will try again", event.detail],
  refund_approved: (event) => [`${event.item}: approved by ${who(event)}`],
  refund_review: (event) => [`${event.item}: waiting for a person`],
  refund_denied: (event) => [`${event.item}: denied by ${who(event)}`],
  refund_unconfirmed: (event) => [
    `${event.item}: no clear answer from the provider, checking before trying again`,
    event.detail,
  ],
  refund_paid: (event) => [`${event.item}: paid`, event.detail],
  refund_failed: (event) => [`${event.item}: refused by the provider`, event.detail],
};

const who = (event) => (event.detail === "operator" ? "a person" : "the shop rules");
const time = new Intl.DateTimeFormat("en", { timeStyle: "medium", hour12: false });
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
const money = (refund) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: refund.currency }).format(
    refund.amount_cents / 100,
  );

let shown = "";
let listed = "";

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (value !== undefined && value !== false) node.setAttribute(name, value);
  }
  node.append(...children.filter((child) => child !== undefined && child !== null));
  return node;
}

const badge = ([label, tone]) => h("span", { class: `status ${tone}` }, label);
const stamp = (value, format) => h("time", { datetime: value }, format.format(new Date(value)));

function warn(message) {
  notice.textContent = message;
  notice.hidden = message === "";
}

async function api(path, body) {
  const reply = await fetch(`/api${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${sessionStorage.getItem("token") ?? ""}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (reply.status === 401) {
    sessionStorage.removeItem("token");
    throw Object.assign(new Error("That token was not accepted. Check it and try again."), {
      signIn: true,
    });
  }
  const answer = await reply.json();
  if (!reply.ok) throw new Error(answer.error);
  return answer;
}

function send(work) {
  return async (event) => {
    event.preventDefault();
    const button = event.submitter ?? event.currentTarget;
    button.disabled = true;
    warn("");
    try {
      await work(event);
      await refresh();
    } catch (error) {
      if (error.signIn) signIn();
      warn(error.message);
    } finally {
      button.disabled = false;
    }
  };
}

function signIn() {
  main.className = "signed-out";
  newTicket.hidden = true;
  shown = "";
  detail.replaceChildren(
    h(
      "form",
      {
        onsubmit: send(async (event) => {
          sessionStorage.setItem("token", new FormData(event.target).get("token"));
          await api("/tickets");
        }),
      },
      h("h1", {}, "Sign in"),
      h(
        "label",
        {},
        "Access token",
        h("input", { name: "token", type: "password", required: "", autocomplete: "off" }),
      ),
      h("button", {}, "Sign in"),
    ),
  );
}

async function showForm() {
  if (shown === "form") return;
  const customers = await api("/customers");
  if (location.hash !== "#new" || shown === "form") return;
  shown = "form";
  detail.replaceChildren(
    h("a", { class: "back", href: "#" }, "All tickets"),
    h(
      "form",
      {
        onsubmit: send(async (event) => {
          const form = new FormData(event.target);
          const { id } = await api(
            `/customers/${encodeURIComponent(form.get("customerId"))}/tickets`,
            { message: form.get("message") },
          );
          location.hash = id;
        }),
      },
      h("h1", {}, "New ticket"),
      h(
        "label",
        {},
        "Customer",
        h(
          "select",
          { name: "customerId", required: "" },
          ...customers.map((customer) => h("option", { value: customer.id }, customer.name)),
        ),
      ),
      h(
        "label",
        {},
        "What the customer wrote",
        h("textarea", { name: "message", required: "", maxlength: "4000" }),
      ),
      h("button", {}, "Open ticket"),
    ),
  );
}

function refundRow(refund) {
  const decide = (decision) =>
    send(() => api(`/refunds/${refund.id}/decision`, { decision, from: refund.status }));
  const labels = {
    review: `Approve ${money(refund)}`,
    failed: "Try again",
    denied: "Approve anyway",
  };
  const approve = labels[refund.status];
  return h(
    "div",
    { class: "refund" },
    h(
      "div",
      { class: "title" },
      h("strong", {}, refund.item_name),
      badge(refundStatus[refund.doubtful ? "doubtful" : refund.status]),
    ),
    h("span", { class: "amount" }, money(refund)),
    h(
      "span",
      { class: "quiet" },
      `${reasons[refund.reason]}. ${rules[refund.rule]}.`,
      refund.status === "sending" && refund.last_error ? ` Last try: ${refund.last_error}.` : "",
      refund.status === "failed" ? ` ${refund.last_error}.` : "",
    ),
    h("span", { class: "quiet" }, refund.provider_refund_id ?? ""),
    approve
      ? h(
          "div",
          { class: "actions" },
          h(
            "button",
            { class: refund.status === "denied" ? "second" : "", onclick: decide("approve") },
            approve,
          ),
          refund.status === "review"
            ? h("button", { class: "second", onclick: decide("deny") }, "Deny")
            : undefined,
        )
      : undefined,
  );
}

function refundBox(ticket) {
  const items = ticket.items.filter((item) => item.refund === "none");
  const open = ticket.status === "done" || ticket.status === "needs_person";
  if (items.length === 0 || !open) return [];
  const pick = (name, label, options) =>
    h(
      "label",
      {},
      label,
      h(
        "select",
        { name, required: "" },
        ...options.map(([value, text]) => h("option", { value }, text)),
      ),
    );
  return [
    h(
      "form",
      {
        class: "message inline",
        onsubmit: send((event) =>
          api("/refunds", {
            ...Object.fromEntries(new FormData(event.target)),
            ticketId: ticket.id,
          }),
        ),
      },
      pick(
        "itemId",
        "Refund an item yourself",
        items.map((item) => [item.item_id, `${item.name}, ${item.price}`]),
      ),
      pick("reason", "Reason", Object.entries(reasons)),
      h("button", { class: "second" }, "Refund this item"),
    ),
  ];
}

function writeBox(label, action, path) {
  return h(
    "form",
    {
      class: "message",
      onsubmit: send(async (event) => {
        await api(path, Object.fromEntries(new FormData(event.target)));
        event.target.reset();
      }),
    },
    h("label", {}, label, h("textarea", { name: "message", required: "", maxlength: "4000" })),
    h("button", { class: "second" }, action),
  );
}

const fields = () => [...detail.querySelectorAll("textarea, select")];
const entry = (field) => [field.labels[0].firstChild.textContent, field.value];

async function showTicket(id) {
  const ticket = await api(`/tickets/${encodeURIComponent(id)}`);
  if (location.hash.slice(1) !== id) return;
  const version = JSON.stringify(ticket);
  if (shown === version) return;
  shown = version;
  const typed = detail.dataset.ticket === id ? new Map(fields().map(entry)) : new Map();
  detail.dataset.ticket = id;
  detail.replaceChildren(
    h("a", { class: "back", href: "#" }, "All tickets"),
    h("div", { class: "title" }, h("h1", {}, ticket.customer), badge(ticketStatus[ticket.status])),
    ...ticket.conversation.map((message) =>
      h(
        "article",
        { class: `message ${message.author}` },
        h(
          "header",
          {},
          h("strong", {}, message.author === "shop" ? "Shop" : ticket.customer),
          stamp(message.created_at, date),
        ),
        h("p", {}, message.body),
      ),
    ),
    ...(ticket.status === "needs_person"
      ? [writeBox("Your reply to the customer", "Send reply", `/tickets/${ticket.id}/replies`)]
      : []),
    ...(ticket.status === "done"
      ? [
          writeBox(
            "Next message from the customer",
            "Add message",
            `/customers/${encodeURIComponent(ticket.customer_id)}/tickets/${ticket.id}/messages`,
          ),
        ]
      : []),
    ...(ticket.refunds.length > 0
      ? [h("h2", {}, "Refunds"), ...ticket.refunds.map(refundRow)]
      : []),
    ...refundBox(ticket),
    h("h2", {}, "History"),
    h(
      "ol",
      { class: "history" },
      ...ticket.events.map((event) => {
        const [title, note] = history[event.kind]?.(event) ?? [event.kind, event.detail];
        return h(
          "li",
          {},
          stamp(event.created_at, time),
          h("div", {}, title, note ? h("code", {}, note) : undefined),
        );
      }),
    ),
  );
  for (const field of fields()) {
    const [label] = entry(field);
    if (typed.has(label)) field.value = typed.get(label);
  }
}

async function showList(current) {
  const tickets = await api("/tickets");
  const version = JSON.stringify([tickets, current]);
  if (listed === version) return;
  listed = version;
  list.replaceChildren(
    ...tickets.map((ticket) =>
      h(
        "a",
        {
          class: "ticket",
          href: `#${ticket.id}`,
          "aria-current": ticket.id === current ? "true" : undefined,
        },
        h("strong", {}, ticket.customer),
        badge(ticket.decision ? refundStatus[ticket.decision] : ticketStatus[ticket.status]),
        h("p", {}, ticket.message),
      ),
    ),
    ...(tickets.length === 0
      ? [h("p", { class: "empty" }, "Tickets appear here as customers write. Open one to try it.")]
      : []),
  );
}

async function refresh() {
  const target = location.hash.slice(1);
  await showList(target);
  main.className = target ? "open" : "";
  newTicket.hidden = false;
  if (target === "new") return showForm();
  if (target) return showTicket(target);
  if (shown !== "empty") {
    shown = "empty";
    detail.replaceChildren(h("p", { class: "quiet" }, "Choose a ticket to read it."));
  }
}

async function tick() {
  if (sessionStorage.getItem("token") && !document.hidden) {
    try {
      await refresh();
      if (notice.dataset.offline) {
        delete notice.dataset.offline;
        warn("");
      }
    } catch (error) {
      if (error.signIn) signIn();
      if (error instanceof TypeError) {
        notice.dataset.offline = "true";
        warn("The server is not answering. This page will reconnect by itself.");
      } else warn(error.message);
    }
  }
  setTimeout(tick, 1500);
}

window.addEventListener("hashchange", () => {
  warn("");
  refresh().catch((error) => warn(error.message));
});

if (!sessionStorage.getItem("token")) signIn();
tick();
