// connections.js — Encrypted per-World / per-founder payment connections (Vipps MobilePay & Stripe).
// Stored in vegvisr_org D1 (`payment_connections`), encrypted at rest with AES-256-GCM.
import { VippsError, getAccessToken } from './vipps.js'

const readyConnDbs = new WeakSet()

export async function ensureConnectionsTable(db) {
  if (!db || readyConnDbs.has(db)) return
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS payment_connections (
       id             TEXT PRIMARY KEY,
       owner_email    TEXT NOT NULL,
       world_id       TEXT NOT NULL DEFAULT '',
       provider       TEXT NOT NULL,
       mode           TEXT NOT NULL DEFAULT 'test',
       label          TEXT,
       encrypted_json TEXT NOT NULL,
       status         TEXT NOT NULL DEFAULT 'connected',
       last_tested_at TEXT,
       created_at     TEXT DEFAULT (datetime('now')),
       updated_at     TEXT DEFAULT (datetime('now'))
     )`,
  ).run()
  await db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_payment_connections_owner ON payment_connections (owner_email, provider)`,
  ).run()
  await db.prepare(
    `CREATE INDEX IF NOT EXISTS idx_payment_connections_world ON payment_connections (world_id, provider)`,
  ).run()
  readyConnDbs.add(db)
}

async function deriveAesKey(env) {
  const material = String(env.PAYMENT_ENCRYPTION_KEY || env.VIPPS_CLIENT_SECRET || '').trim()
  if (!material) throw new VippsError('Encryption key not configured on vipps-worker.', 500, 'missing_config')
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`vegvisr-payments-v1:${material}`))
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

const toB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

export async function encryptCredentials(env, obj) {
  const key = await deriveAesKey(env)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)))
  return `${toB64(iv)}:${toB64(ct)}`
}

export async function decryptCredentials(env, payload) {
  const [ivB64, ctB64] = String(payload || '').split(':')
  if (!ivB64 || !ctB64) throw new VippsError('Stored credentials are corrupted.', 500, 'decrypt_error')
  const key = await deriveAesKey(env)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, fromB64(ctB64))
  return JSON.parse(new TextDecoder().decode(pt))
}

function maskKey(k) {
  const s = String(k || '').trim()
  if (s.length <= 8) return s ? '••••' : ''
  return `${s.slice(0, 7)}…${s.slice(-4)}`
}

function normWorld(w) {
  return String(w || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]
}

function connId(ownerEmail, provider, worldId, mode = '') {
  const base = `${String(ownerEmail).trim().toLowerCase()}:${provider}:${normWorld(worldId)}`
  return mode ? `${base}:${mode}` : base
}

async function listUserWorlds(env, email) {
  if (!env.vegvisr_org || !email) return []
  try {
    const { results } = await env.vegvisr_org
      .prepare(
        `SELECT DISTINCT lower(domain) AS domain FROM world_founders
         WHERE lower(founder_email) = ?1 OR lower(account_holder_email) = ?1
         ORDER BY domain ASC`,
      )
      .bind(String(email).trim().toLowerCase())
      .all()
    return (results || []).map((r) => r.domain).filter(Boolean)
  } catch {
    return []
  }
}

export async function listPaymentConnections(env, user) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const email = String(user?.email || '').trim().toLowerCase()
  const [{ results }, worlds] = await Promise.all([
    env.vegvisr_org
      .prepare(
        `SELECT id, owner_email AS ownerEmail, world_id AS worldId, provider, mode, label, status,
                last_tested_at AS lastTestedAt, updated_at AS updatedAt
         FROM payment_connections
         WHERE lower(owner_email) = ?1
         ORDER BY provider ASC, world_id ASC`,
      )
      .bind(email)
      .all(),
    listUserWorlds(env, email),
  ])
  return {
    connections: results || [],
    worlds,
  }
}

async function testVippsCredentials(creds, deps = {}) {
  const mode = creds.mode === 'prod' ? 'prod' : 'test'
  const apiBase = mode === 'prod' ? 'https://api.vipps.no' : 'https://apitest.vipps.no'
  const fakeEnv = {
    VIPPS_ENV: mode,
    VIPPS_API_BASE: apiBase,
    VIPPS_CLIENT_ID: creds.clientId,
    VIPPS_CLIENT_SECRET: creds.clientSecret,
    VIPPS_SUBSCRIPTION_KEY: creds.subscriptionKey,
    VIPPS_MSN: creds.msn,
  }
  await getAccessToken(fakeEnv, deps)
  return { ok: true, mode, label: `MSN ${creds.msn}` }
}

async function testStripeCredentials(creds, deps = {}) {
  const fetchFn = deps.fetch || fetch
  const res = await fetchFn('https://api.stripe.com/v1/account', {
    method: 'GET',
    headers: { Authorization: `Bearer ${creds.secretKey}` },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new VippsError(data?.error?.message || `Stripe rejected API key (HTTP ${res.status})`, 400, 'stripe_auth_error', data?.error)
  }
  const acctName = data?.settings?.dashboard?.display_name || data?.business_profile?.name || data?.email || data?.id || ''
  return {
    ok: true,
    mode: creds.mode,
    label: acctName ? `${acctName} (${maskKey(creds.publishableKey || creds.secretKey)})` : maskKey(creds.publishableKey || creds.secretKey),
  }
}

export async function saveVippsConnection(env, user, input, deps = {}) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const email = String(user?.email || '').trim().toLowerCase()
  const worldId = normWorld(input?.worldId)
  const mode = String(input?.mode || 'test').trim().toLowerCase() === 'prod' ? 'prod' : 'test'
  const msn = String(input?.msn || '').trim()
  const clientId = String(input?.clientId || '').trim()
  const clientSecret = String(input?.clientSecret || '').trim()
  const subscriptionKey = String(input?.subscriptionKey || '').trim()
  const webhookSecret = String(input?.webhookSecret || '').trim()
  if (!msn || !clientId || !clientSecret || !subscriptionKey) {
    throw new VippsError('msn, clientId, clientSecret, and subscriptionKey are required.', 400, 'invalid_input')
  }
  if (!/^\d{4,12}$/.test(msn)) {
    throw new VippsError('msn must be a numeric Merchant Serial Number (4–12 digits).', 400, 'invalid_input')
  }
  const creds = { mode, msn, clientId, clientSecret, subscriptionKey, ...(webhookSecret ? { webhookSecret } : {}) }
  const tested = await testVippsCredentials(creds, deps)
  const encrypted = await encryptCredentials(env, creds)
  const id = connId(email, 'vipps', worldId)
  const nowIso = new Date().toISOString()
  await env.vegvisr_org
    .prepare(
      `INSERT INTO payment_connections (id, owner_email, world_id, provider, mode, label, encrypted_json, status, last_tested_at, updated_at)
       VALUES (?1, ?2, ?3, 'vipps', ?4, ?5, ?6, 'connected', ?7, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET mode = ?4, label = ?5, encrypted_json = ?6, status = 'connected', last_tested_at = ?7, updated_at = datetime('now')`,
    )
    .bind(id, email, worldId, mode, tested.label, encrypted, nowIso)
    .run()
  return { id, ownerEmail: email, worldId, provider: 'vipps', mode, label: tested.label, status: 'connected', lastTestedAt: nowIso }
}

export async function saveStripeConnection(env, user, input, deps = {}) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const email = String(user?.email || '').trim().toLowerCase()
  const worldId = normWorld(input?.worldId)
  const publishableKey = String(input?.publishableKey || '').trim()
  const secretKey = String(input?.secretKey || '').trim()
  const webhookSecret = String(input?.webhookSecret || '').trim()
  if (!secretKey) {
    throw new VippsError('secretKey (sk_test_… / sk_live_… / rk_…) is required.', 400, 'invalid_input')
  }
  const isLive = /^sk_live_|^rk_live_/.test(secretKey)
  const isTest = /^sk_test_|^rk_test_/.test(secretKey)
  if (!isLive && !isTest) {
    throw new VippsError('secretKey must start with sk_test_, sk_live_, rk_test_, or rk_live_.', 400, 'invalid_input')
  }
  const mode = isLive ? 'prod' : 'test'
  const expectedMode = String(input?.expectedMode || '').trim().toLowerCase()
  if (expectedMode === 'test' && mode !== 'test') {
    throw new VippsError('Use a test secret key (sk_test_… / rk_test_…) for Stripe (Test).', 400, 'invalid_input')
  }
  if (expectedMode === 'prod' && mode !== 'prod') {
    throw new VippsError('Use a live secret key (sk_live_… / rk_live_…) for Stripe (Live).', 400, 'invalid_input')
  }
  if (publishableKey) {
    if (isLive && !publishableKey.startsWith('pk_live_')) {
      throw new VippsError('publishableKey must start with pk_live_ when using a live secret key.', 400, 'invalid_input')
    }
    if (isTest && !publishableKey.startsWith('pk_test_')) {
      throw new VippsError('publishableKey must start with pk_test_ when using a test secret key.', 400, 'invalid_input')
    }
  }
  const creds = { mode, publishableKey, secretKey, ...(webhookSecret ? { webhookSecret } : {}) }
  const tested = await testStripeCredentials(creds, deps)
  const encrypted = await encryptCredentials(env, creds)
  const legacyId = connId(email, 'stripe', worldId)
  const id = connId(email, 'stripe', worldId, mode)
  const nowIso = new Date().toISOString()
  // Clean up any legacy mode-less row for the same mode so test & live stay distinct without duplicates.
  await env.vegvisr_org
    .prepare('DELETE FROM payment_connections WHERE id = ?1 AND mode = ?2')
    .bind(legacyId, mode)
    .run()
  await env.vegvisr_org
    .prepare(
      `INSERT INTO payment_connections (id, owner_email, world_id, provider, mode, label, encrypted_json, status, last_tested_at, updated_at)
       VALUES (?1, ?2, ?3, 'stripe', ?4, ?5, ?6, 'connected', ?7, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET mode = ?4, label = ?5, encrypted_json = ?6, status = 'connected', last_tested_at = ?7, updated_at = datetime('now')`,
    )
    .bind(id, email, worldId, mode, tested.label, encrypted, nowIso)
    .run()
  return { id, ownerEmail: email, worldId, provider: 'stripe', mode, label: tested.label, status: 'connected', lastTestedAt: nowIso }
}

export async function testStoredConnection(env, user, provider, worldId = '', mode = '', deps = {}) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const email = String(user?.email || '').trim().toLowerCase()
  const w = normWorld(worldId)
  const m = mode === 'prod' || mode === 'test' ? mode : ''
  const row = m
    ? await env.vegvisr_org
        .prepare('SELECT id, provider, mode, encrypted_json FROM payment_connections WHERE lower(owner_email) = ?1 AND provider = ?2 AND world_id = ?3 AND mode = ?4 ORDER BY updated_at DESC LIMIT 1')
        .bind(email, provider, w, m)
        .first()
    : await env.vegvisr_org
        .prepare('SELECT id, provider, mode, encrypted_json FROM payment_connections WHERE lower(owner_email) = ?1 AND provider = ?2 AND world_id = ?3 ORDER BY updated_at DESC LIMIT 1')
        .bind(email, provider, w)
        .first()
  if (!row) throw new VippsError(`No stored ${provider}${m ? ` (${m})` : ''} connection found.`, 404, 'not_found')
  const creds = await decryptCredentials(env, row.encrypted_json)
  const tested = provider === 'vipps' ? await testVippsCredentials(creds, deps) : await testStripeCredentials(creds, deps)
  const nowIso = new Date().toISOString()
  await env.vegvisr_org
    .prepare("UPDATE payment_connections SET label = ?1, status = 'connected', last_tested_at = ?2, updated_at = datetime('now') WHERE id = ?3")
    .bind(tested.label, nowIso, row.id)
    .run()
  return { ok: true, id: row.id, provider, mode: tested.mode, label: tested.label, lastTestedAt: nowIso }
}

export async function deletePaymentConnection(env, user, provider, worldId = '', mode = '') {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const email = String(user?.email || '').trim().toLowerCase()
  const w = normWorld(worldId)
  const m = mode === 'prod' || mode === 'test' ? mode : ''
  if (m) {
    await env.vegvisr_org
      .prepare('DELETE FROM payment_connections WHERE lower(owner_email) = ?1 AND provider = ?2 AND world_id = ?3 AND mode = ?4')
      .bind(email, provider, w, m)
      .run()
  } else {
    await env.vegvisr_org
      .prepare('DELETE FROM payment_connections WHERE lower(owner_email) = ?1 AND provider = ?2 AND world_id = ?3')
      .bind(email, provider, w)
      .run()
  }
  return { ok: true, provider, worldId: w, ...(m ? { mode: m } : {}) }
}

/** Resolve per-World Vipps credentials overlay for vipps-worker calls (falls back to worker secrets). */
export async function resolveVippsEnvForWorld(env, worldId, { mode: requiredMode } = {}) {
  const w = normWorld(worldId)
  if (!w || !env.vegvisr_org) return env
  try {
    await ensureConnectionsTable(env.vegvisr_org)
    const row = requiredMode
      ? await env.vegvisr_org
          .prepare("SELECT mode, encrypted_json FROM payment_connections WHERE provider = 'vipps' AND world_id = ?1 AND mode = ?2 AND status = 'connected' ORDER BY updated_at DESC LIMIT 1")
          .bind(w, requiredMode)
          .first()
      : await env.vegvisr_org
          .prepare("SELECT mode, encrypted_json FROM payment_connections WHERE provider = 'vipps' AND world_id = ?1 AND status = 'connected' ORDER BY updated_at DESC LIMIT 1")
          .bind(w)
          .first()
    if (!row?.encrypted_json) return env
    const creds = await decryptCredentials(env, row.encrypted_json)
    const mode = creds.mode === 'prod' ? 'prod' : 'test'
    return {
      ...env,
      VIPPS_ENV: mode,
      VIPPS_API_BASE: mode === 'prod' ? 'https://api.vipps.no' : 'https://apitest.vipps.no',
      VIPPS_MSN: creds.msn,
      VIPPS_CLIENT_ID: creds.clientId,
      VIPPS_CLIENT_SECRET: creds.clientSecret,
      VIPPS_SUBSCRIPTION_KEY: creds.subscriptionKey,
      ...(creds.webhookSecret ? { VIPPS_WEBHOOK_SECRET: creds.webhookSecret } : {}),
    }
  } catch {
    return env
  }
}
