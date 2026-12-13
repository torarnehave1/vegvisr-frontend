-- vipps-worker schema — Vipps MobilePay ePayment v1 tables in vegvisr_org D1.
-- Additive only (IF NOT EXISTS), safe to re-run.

CREATE TABLE IF NOT EXISTS vipps_payments (
  reference      TEXT PRIMARY KEY,
  env            TEXT NOT NULL DEFAULT 'test',          -- 'test' | 'prod'
  msn            TEXT NOT NULL,
  world_id       TEXT,
  product_id     TEXT,
  buyer_email    TEXT,
  amount_minor   INTEGER NOT NULL,                      -- minor units (øre for NOK)
  currency       TEXT NOT NULL DEFAULT 'NOK',
  description    TEXT,
  state          TEXT NOT NULL DEFAULT 'CREATED',       -- CREATED | AUTHORIZED | CAPTURED | ABORTED | EXPIRED | TERMINATED | CANCELLED
  redirect_url   TEXT,
  back_url       TEXT,
  psp_reference  TEXT,
  raw_json       TEXT,
  created_at     TEXT DEFAULT (datetime('now')),
  updated_at     TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_vipps_payments_world ON vipps_payments (world_id, created_at);
CREATE INDEX IF NOT EXISTS idx_vipps_payments_state ON vipps_payments (state, updated_at);

CREATE TABLE IF NOT EXISTS vipps_webhook_events (
  id             TEXT PRIMARY KEY,                      -- event dedupe key
  reference      TEXT,
  event_name     TEXT,
  msn            TEXT,
  psp_reference  TEXT,
  payload_json   TEXT NOT NULL,
  received_at    TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vipps_products (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  description    TEXT,
  amount_minor   INTEGER NOT NULL,                      -- authoritative server-side price (øre)
  currency       TEXT NOT NULL DEFAULT 'NOK',
  world_id       TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payment_connections (
  id             TEXT PRIMARY KEY,                      -- `${owner_email}:${provider}:${world_id}`
  owner_email    TEXT NOT NULL,
  world_id       TEXT NOT NULL DEFAULT '',
  provider       TEXT NOT NULL,                         -- 'vipps' | 'stripe'
  mode           TEXT NOT NULL DEFAULT 'test',          -- 'test' | 'prod'
  label          TEXT,
  encrypted_json TEXT NOT NULL,                         -- AES-256-GCM iv:ciphertext
  status         TEXT NOT NULL DEFAULT 'connected',
  last_tested_at TEXT,
  created_at     TEXT DEFAULT (datetime('now')),
  updated_at     TEXT DEFAULT (datetime('now'))
);
