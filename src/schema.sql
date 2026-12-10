-- Reference schema for concurrency-safe organisational purchasing authority.
-- Money is always bigint minor units with an ISO 4217 currency. No floating point anywhere.

create table if not exists agents (
  id text primary key,
  organisation text not null,
  status text not null default 'active' check (status in ('active', 'revoked'))
);

create table if not exists budgets (
  id text primary key,
  organisation text not null,
  currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
  limit_minor bigint not null check (limit_minor >= 0),
  held_minor bigint not null default 0 check (held_minor >= 0),
  committed_minor bigint not null default 0 check (committed_minor >= 0),
  -- The invariant that makes overspending impossible, enforced by the database itself.
  check (held_minor + committed_minor <= limit_minor)
);

create table if not exists reservations (
  id text primary key,
  budget_id text not null references budgets (id),
  agent_id text not null references agents (id),
  idempotency_key text not null,
  fingerprint text not null,
  merchant text not null,
  currency char(3) not null,
  amount_minor bigint not null check (amount_minor > 0),
  terms_sha256 text not null,
  terms_version int not null default 1,
  state text not null check (state in ('held', 'committed', 'released', 'expired', 'uncertain')),
  verified_at timestamptz,
  committed_minor bigint,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (agent_id, idempotency_key)
);
create index if not exists reservations_expiry on reservations (expires_at) where state = 'held';

create table if not exists receipts (
  jti text primary key,
  reservation_id text not null references reservations (id),
  audience text not null,
  terms_version int not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  withdrawn_at timestamptz
);

create table if not exists events (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null,
  reservation_id text,
  agent_id text,
  detail jsonb not null default '{}'
);
