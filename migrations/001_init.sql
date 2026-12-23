create table customers (
  id text primary key,
  name text not null
);

create table orders (
  id text primary key,
  customer_id text not null references customers (id),
  charge_id text not null unique,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  placed_at timestamptz not null,
  delivered_at timestamptz
);
create index on orders (customer_id);

create table order_items (
  id text primary key,
  order_id text not null references orders (id),
  name text not null,
  amount_cents integer not null check (amount_cents > 0)
);
create index on order_items (order_id);

create table refunds (
  id uuid primary key default gen_random_uuid(),
  item_id text not null unique references order_items (id),
  customer_id text not null references customers (id),
  amount_cents integer not null check (amount_cents > 0),
  currency text not null,
  reason text not null check (reason in ('damaged', 'wrong_item', 'not_received', 'changed_mind')),
  status text not null check (status in ('review', 'approved', 'sending', 'paid', 'denied', 'failed')),
  rule text not null,
  decided_by text not null check (decided_by in ('policy', 'operator')),
  provider_refund_id text unique,
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  lease_until timestamptz,
  lease_token bigint not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'paid') = (provider_refund_id is not null))
);
create index on refunds (available_at) where status in ('approved', 'sending');
create index on refunds (customer_id, created_at);

create table tickets (
  id uuid primary key default gen_random_uuid(),
  customer_id text not null references customers (id),
  message text not null,
  status text not null default 'queued' check (status in ('queued', 'waiting', 'done', 'needs_person')),
  waiting_on uuid references refunds (id),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  lease_until timestamptz,
  lease_token bigint not null default 0,
  created_at timestamptz not null default now(),
  check ((status = 'waiting') = (waiting_on is not null))
);
create index on tickets (available_at) where status = 'queued';
create index on tickets (waiting_on) where waiting_on is not null;
create index on tickets (created_at desc);

create table messages (
  ticket_id uuid not null references tickets (id),
  seq integer not null,
  body jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (ticket_id, seq)
);

create table ticket_refunds (
  ticket_id uuid not null references tickets (id),
  refund_id uuid not null references refunds (id),
  asked_at timestamptz not null default clock_timestamp(),
  told_status text,
  primary key (ticket_id, refund_id)
);
create index on ticket_refunds (refund_id);

create table replies (
  id bigint generated always as identity primary key,
  ticket_id uuid not null references tickets (id),
  body text not null,
  created_at timestamptz not null default now()
);
create index on replies (ticket_id);

create table events (
  id bigint generated always as identity primary key,
  ticket_id uuid references tickets (id),
  refund_id uuid references refunds (id),
  kind text not null,
  detail text not null default '',
  created_at timestamptz not null default now()
);
create index on events (ticket_id);
create index on events (refund_id);
