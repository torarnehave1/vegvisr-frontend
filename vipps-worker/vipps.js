// vipps.js — Vipps MobilePay ePayment v1 client + HMAC-SHA256 webhook verifier.
// No Workers-only imports so it runs cleanly under plain Node tests (`node test-vipps.mjs`).

const tokenCache = new Map() // `${apiBase}:${clientId}:${msn}` -> { token, expiresAt }
const readyDbs = new WeakSet()

export class VippsError extends Error {
  constructor(message, status = 500, code = 'vipps_error', details = null) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export function clearTokenCache() {
  tokenCache.clear()
}

export async function ensureTables(db) {
  if (!db || readyDbs.has(db)) return
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS vipps_payments (
       reference TEXT PRIMARY KEY, env TEXT NOT NULL DEFAULT 'test', msn TEXT NOT NULL,
       world_id TEXT, product_id TEXT, buyer_email TEXT,
       amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'NOK',
       description TEXT, state TEXT NOT NULL DEFAULT 'CREATED',
       redirect_url TEXT, back_url TEXT, psp_reference TEXT, raw_json TEXT,
       created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
     )`,
  ).run()
  try {
    await db.prepare('ALTER TABLE vipps_payments ADD COLUMN back_url TEXT').run()
  } catch {
    // Column already exists on fresh or migrated databases.
  }
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS vipps_webhook_events (
       id TEXT PRIMARY KEY, reference TEXT, event_name TEXT, msn TEXT,
       psp_reference TEXT, payload_json TEXT NOT NULL,
       received_at TEXT DEFAULT (datetime('now'))
     )`,
  ).run()
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS vipps_products (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
       amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'NOK',
       world_id TEXT, active INTEGER NOT NULL DEFAULT 1,
       created_at TEXT DEFAULT (datetime('now'))
     )`,
  ).run()
  await db.prepare(
    `INSERT INTO vipps_products (id, name, description, amount_minor, currency, world_id, active)
     VALUES ('vipps-mt-test-10', 'Vegvisr Vipps Testprodukt', 'Merchant Test ePayment (10 NOK) via vipps-worker', 1000, 'NOK', 'vegr.ai', 1)
     ON CONFLICT(id) DO NOTHING`,
  ).run()
  readyDbs.add(db)
}

export function resolveConfig(env) {
  const apiBase = String(env.VIPPS_API_BASE || 'https://apitest.vipps.no').replace(/\/+$/, '')
  const vippsEnv = String(env.VIPPS_ENV || (apiBase.includes('apitest') ? 'test' : 'prod'))
  const clientId = String(env.VIPPS_CLIENT_ID || '').trim()
  const clientSecret = String(env.VIPPS_CLIENT_SECRET || '').trim()
  const subscriptionKey = String(env.VIPPS_SUBSCRIPTION_KEY || '').trim()
  const msn = String(env.VIPPS_MSN || '').trim()
  return {
    apiBase,
    vippsEnv,
    clientId,
    clientSecret,
    subscriptionKey,
    msn,
    systemName: env.VIPPS_SYSTEM_NAME || 'vegvisr',
    systemVersion: env.VIPPS_SYSTEM_VERSION || '1.0.0',
    pluginName: env.VIPPS_PLUGIN_NAME || 'vipps-worker',
    pluginVersion: env.VIPPS_PLUGIN_VERSION || '1.0.0',
    defaultReturnUrl: env.VIPPS_DEFAULT_RETURN_URL || 'https://api.vegvisr.org/vipps/return',
  }
}

function requireCredentials(cfg) {
  const missing = []
  if (!cfg.clientId) missing.push('VIPPS_CLIENT_ID')
  if (!cfg.clientSecret) missing.push('VIPPS_CLIENT_SECRET')
  if (!cfg.subscriptionKey) missing.push('VIPPS_SUBSCRIPTION_KEY')
  if (!cfg.msn) missing.push('VIPPS_MSN')
  if (missing.length) {
    throw new VippsError(`Missing Vipps secrets: ${missing.join(', ')}`, 500, 'missing_config')
  }
}

function systemHeaders(cfg) {
  return {
    'Ocp-Apim-Subscription-Key': cfg.subscriptionKey,
    'Merchant-Serial-Number': cfg.msn,
    'Vipps-System-Name': cfg.systemName,
    'Vipps-System-Version': cfg.systemVersion,
    'Vipps-System-Plugin-Name': cfg.pluginName,
    'Vipps-System-Plugin-Version': cfg.pluginVersion,
  }
}

/** Obtain (and cache) a Vipps MobilePay bearer access token via POST /accesstoken/get. */
export async function getAccessToken(env, deps = {}) {
  const fetchFn = deps.fetch || fetch
  const now = deps.now ? deps.now() : Date.now()
  const cfg = resolveConfig(env)
  requireCredentials(cfg)

  const key = `${cfg.apiBase}:${cfg.clientId}:${cfg.msn}`
  const cached = tokenCache.get(key)
  if (cached && cached.expiresAt - 60_000 > now) return cached.token

  const res = await fetchFn(`${cfg.apiBase}/accesstoken/get`, {
    method: 'POST',
    headers: {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      ...systemHeaders(cfg),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data?.access_token) {
    throw new VippsError(data?.error_description || data?.detail || `Vipps token request failed (HTTP ${res.status})`, res.status || 502, 'token_error', data)
  }
  const expiresInSec = Number(data.expires_in) || 3600
  tokenCache.set(key, { token: data.access_token, expiresAt: now + expiresInSec * 1000 })
  return data.access_token
}

async function vippsRequest(env, method, path, { body, idempotencyKey } = {}, deps = {}) {
  const fetchFn = deps.fetch || fetch
  const cfg = resolveConfig(env)
  const token = await getAccessToken(env, deps)
  const headers = {
    Authorization: `Bearer ${token}`,
    ...systemHeaders(cfg),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  }
  const res = await fetchFn(`${cfg.apiBase}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let data = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!res.ok) {
    const extra = Array.isArray(data?.extraDetails) && data.extraDetails.length
      ? data.extraDetails.map((d) => `${d?.name || 'field'}: ${d?.reason || ''}`).join('; ')
      : ''
    const baseMsg = data?.detail || data?.title || `Vipps API error (HTTP ${res.status})`
    const msg = extra && /extraDetails/i.test(baseMsg) ? extra : extra ? `${baseMsg} (${extra})` : baseMsg
    throw new VippsError(msg, res.status, 'vipps_api_error', data)
  }
  return data
}

export function derivePaymentState(data) {
  const total = Number(data?.amount?.value || 0)
  const captured = Number(data?.aggregate?.capturedAmount?.value || 0)
  const cancelled = Number(data?.aggregate?.cancelledAmount?.value || 0)
  const refunded = Number(data?.aggregate?.refundedAmount?.value || 0)
  if (total > 0 && refunded >= total) return 'REFUNDED'
  if (total > 0 && captured >= total) return 'CAPTURED'
  if (cancelled > 0 && captured === 0) return 'CANCELLED'
  return String(data?.state || 'CREATED')
}

export function safeReturnUrl(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:') return fallback
    const h = u.hostname.toLowerCase()
    if (h === 'vegvisr.org' || h.endsWith('.vegvisr.org') || h === 'vegr.ai' || h.endsWith('.vegr.ai')) {
      u.hash = ''
      return u.toString()
    }
    return fallback
  } catch {
    return fallback
  }
}

export function safeBackUrl(raw) {
  if (!raw || typeof raw !== 'string') return null
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    if (!u.hostname || !u.hostname.includes('.')) return null
    return u.toString().slice(0, 500)
  } catch {
    return null
  }
}

export function normalizeVippsPhoneNumber(raw) {
  let digits = String(raw || '').replace(/\D/g, '')
  if (digits.length === 8) digits = `47${digits}`
  return digits
}

/** POST /epayment/v1/payments — create a payment session and record it in D1. */
export async function createPayment(env, input, deps = {}) {
  const cfg = resolveConfig(env)
  const amountMinor = Math.round(Number(input?.amountMinor))
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    throw new VippsError('amountMinor must be a positive integer (minor units, e.g. øre for NOK).', 400, 'invalid_input')
  }
  const currency = String(input?.currency || 'NOK').trim().toUpperCase()
  const reference = String(input?.reference || `vegvisr-${crypto.randomUUID().slice(0, 16)}`).trim()
  if (!/^[a-zA-Z0-9-]{8,50}$/.test(reference)) {
    throw new VippsError('reference must be 8–50 characters (letters, digits, hyphens).', 400, 'invalid_input')
  }
  const paymentDescription = String(input?.description || 'Vegvisr payment').trim().slice(0, 100)
  let returnUrl = safeReturnUrl(input?.returnUrl, cfg.defaultReturnUrl)
  if (!/[?&]reference=/.test(returnUrl)) {
    returnUrl += (returnUrl.includes('?') ? '&' : '?') + `reference=${encodeURIComponent(reference)}`
  }
  const userFlow = input?.userFlow === 'PUSH_MESSAGE' ? 'PUSH_MESSAGE' : 'WEB_REDIRECT'
  const normPhone = input?.customerPhoneNumber ? normalizeVippsPhoneNumber(input.customerPhoneNumber) : ''
  const payload = {
    amount: { currency, value: amountMinor },
    paymentMethod: { type: 'WALLET' },
    reference,
    returnUrl,
    userFlow,
    paymentDescription,
    ...(normPhone ? { customer: { phoneNumber: normPhone } } : {}),
  }
  const idempotencyKey = String(input?.idempotencyKey || reference).slice(0, 50)
  const data = await vippsRequest(env, 'POST', '/epayment/v1/payments', { body: payload, idempotencyKey }, deps)

  const backUrl = safeBackUrl(input?.backUrl)
  if (env.vegvisr_org) {
    await ensureTables(env.vegvisr_org)
    await env.vegvisr_org
      .prepare(
        `INSERT INTO vipps_payments (reference, env, msn, world_id, product_id, buyer_email, amount_minor, currency, description, state, redirect_url, back_url, raw_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'CREATED', ?10, ?11, ?12)
         ON CONFLICT(reference) DO UPDATE SET redirect_url = ?10, back_url = COALESCE(?11, back_url), raw_json = ?12, updated_at = datetime('now')`,
      )
      .bind(
        reference,
        cfg.vippsEnv,
        cfg.msn,
        input?.worldId || null,
        input?.productId || null,
        input?.buyerEmail || null,
        amountMinor,
        currency,
        paymentDescription,
        data?.redirectUrl || null,
        backUrl,
        JSON.stringify(data),
      )
      .run()
  }

  return {
    reference: data?.reference || reference,
    redirectUrl: data?.redirectUrl || null,
    env: cfg.vippsEnv,
    amountMinor,
    currency,
  }
}

/** Create or update a server-side Vipps product in D1. */
export async function upsertProduct(env, input) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureTables(env.vegvisr_org)
  const name = String(input?.name || '').trim().slice(0, 100)
  if (!name) throw new VippsError('name is required.', 400, 'invalid_input')
  const amountMinor = Math.round(Number(input?.amountMinor))
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    throw new VippsError('amountMinor must be a positive integer (minor units, e.g. øre for NOK).', 400, 'invalid_input')
  }
  const currency = String(input?.currency || 'NOK').trim().toUpperCase()
  const slug = name
    .toLowerCase()
    .replace(/[æ]/g, 'ae')
    .replace(/[ø]/g, 'o')
    .replace(/[å]/g, 'a')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const id = String(input?.id || `${slug || 'vipps-product'}-${crypto.randomUUID().slice(0, 6)}`).trim()
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(id)) {
    throw new VippsError('id must be 3–64 characters (letters, digits, hyphens, underscores).', 400, 'invalid_input')
  }
  const description = input?.description ? String(input.description).trim().slice(0, 400) : null
  const worldId = input?.worldId ? String(input.worldId).trim().slice(0, 120) : null
  await env.vegvisr_org
    .prepare(
      `INSERT INTO vipps_products (id, name, description, amount_minor, currency, world_id, active)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)
       ON CONFLICT(id) DO UPDATE SET name = ?2, description = ?3, amount_minor = ?4, currency = ?5, world_id = ?6, active = 1`,
    )
    .bind(id, name, description, amountMinor, currency, worldId)
    .run()
  return { id, name, description, amountMinor, currency, worldId, active: true }
}

/** List active server-side Vipps products (authoritative prices live in D1). */
export async function listProducts(env) {
  if (!env.vegvisr_org) return []
  await ensureTables(env.vegvisr_org)
  const { results } = await env.vegvisr_org
    .prepare('SELECT id, name, description, amount_minor AS amountMinor, currency, world_id AS worldId FROM vipps_products WHERE active = 1 ORDER BY created_at DESC')
    .all()
  return results || []
}

/** Public checkout: looks up authoritative price by productId in D1 so the browser cannot tamper with amount. */
export async function createProductCheckout(env, input, deps = {}) {
  const productId = String(input?.productId || '').trim()
  if (!productId) throw new VippsError('productId is required.', 400, 'invalid_input')
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureTables(env.vegvisr_org)
  const product = await env.vegvisr_org
    .prepare('SELECT id, name, description, amount_minor, currency, world_id FROM vipps_products WHERE id = ? AND active = 1 LIMIT 1')
    .bind(productId)
    .first()
  if (!product) throw new VippsError(`Unknown or inactive product "${productId}".`, 404, 'not_found')
  const effEnv = deps.resolveEnv && product.world_id ? await deps.resolveEnv(product.world_id) : env
  return createPayment(
    effEnv,
    {
      amountMinor: product.amount_minor,
      currency: product.currency,
      description: product.name,
      productId: product.id,
      worldId: product.world_id,
      returnUrl: input?.returnUrl,
      backUrl: input?.backUrl,
      customerPhoneNumber: input?.customerPhoneNumber,
      buyerEmail: input?.buyerEmail,
    },
    deps,
  )
}

/** GET /epayment/v1/payments/{reference} — poll live payment status and sync D1. */
export async function getPayment(env, reference, deps = {}) {
  const ref = String(reference || '').trim()
  if (!ref) throw new VippsError('reference is required.', 400, 'invalid_input')
  const data = await vippsRequest(env, 'GET', `/epayment/v1/payments/${encodeURIComponent(ref)}`, {}, deps)
  if (env.vegvisr_org && data?.state) {
    await ensureTables(env.vegvisr_org)
    await env.vegvisr_org
      .prepare("UPDATE vipps_payments SET state = ?, psp_reference = COALESCE(?, psp_reference), raw_json = ?, updated_at = datetime('now') WHERE reference = ?")
      .bind(derivePaymentState(data), data?.pspReference || null, JSON.stringify(data), ref)
      .run()
  }
  return data
}

/** Read stored payment metadata (e.g. back_url, world_id, product_id, buyer_email) from D1. */
export async function getStoredPaymentMeta(env, reference) {
  const ref = String(reference || '').trim()
  if (!ref || !env.vegvisr_org) return null
  await ensureTables(env.vegvisr_org)
  const row = await env.vegvisr_org
    .prepare('SELECT back_url AS backUrl, world_id AS worldId, product_id AS productId, buyer_email AS buyerEmail, amount_minor AS amountMinor, currency FROM vipps_payments WHERE reference = ? LIMIT 1')
    .bind(ref)
    .first()
  return row || null
}

/** POST /epayment/v1/payments/{reference}/capture — capture an authorized payment. */
export async function capturePayment(env, reference, { amountMinor, currency = 'NOK', idempotencyKey } = {}, deps = {}) {
  const ref = String(reference || '').trim()
  const value = Math.round(Number(amountMinor))
  if (!ref || !Number.isFinite(value) || value <= 0) {
    throw new VippsError('reference and positive amountMinor are required.', 400, 'invalid_input')
  }
  const key = String(idempotencyKey || `cap-${ref}-${value}`).slice(0, 50)
  const data = await vippsRequest(
    env,
    'POST',
    `/epayment/v1/payments/${encodeURIComponent(ref)}/capture`,
    { body: { modificationAmount: { currency: String(currency).toUpperCase(), value } }, idempotencyKey: key },
    deps,
  )
  if (env.vegvisr_org) {
    await ensureTables(env.vegvisr_org)
    const nextState = derivePaymentState(data)
    await env.vegvisr_org
      .prepare("UPDATE vipps_payments SET state = ?, raw_json = ?, updated_at = datetime('now') WHERE reference = ?")
      .bind(nextState === 'AUTHORIZED' ? 'CAPTURED' : nextState, JSON.stringify(data), ref)
      .run()
  }
  return data
}

/** POST /epayment/v1/payments/{reference}/cancel — cancel an authorized (uncaptured) payment. */
export async function cancelPayment(env, reference, { idempotencyKey } = {}, deps = {}) {
  const ref = String(reference || '').trim()
  if (!ref) throw new VippsError('reference is required.', 400, 'invalid_input')
  const key = String(idempotencyKey || `can-${ref}`).slice(0, 50)
  const data = await vippsRequest(
    env,
    'POST',
    `/epayment/v1/payments/${encodeURIComponent(ref)}/cancel`,
    { body: {}, idempotencyKey: key },
    deps,
  )
  if (env.vegvisr_org) {
    await ensureTables(env.vegvisr_org)
    const nextState = derivePaymentState(data)
    await env.vegvisr_org
      .prepare("UPDATE vipps_payments SET state = ?, raw_json = ?, updated_at = datetime('now') WHERE reference = ?")
      .bind(nextState === 'AUTHORIZED' ? 'CANCELLED' : nextState, JSON.stringify(data), ref)
      .run()
  }
  return data
}

/**
 * POST /epayment/v1/test/payments/{reference}/approve — Vipps Merchant Test force-approve.
 * Strictly restricted to Vipps test environment (apitest.vipps.no). Never allowed in production.
 */
export async function forceApprovePayment(env, reference, { phoneNumber, token } = {}, deps = {}) {
  const cfg = resolveConfig(env)
  if (cfg.vippsEnv !== 'test' || !cfg.apiBase.includes('apitest')) {
    throw new VippsError('Vipps force-approve is only allowed in the test environment (apitest.vipps.no).', 403, 'vipps_test_only')
  }
  const ref = String(reference || '').trim()
  if (!ref) throw new VippsError('reference is required.', 400, 'invalid_input')

  const digits = normalizeVippsPhoneNumber(phoneNumber)
  if (!digits || digits.length < 9) {
    throw new VippsError('Valid Vipps test user phoneNumber (e.g. "4791234567") is required for force-approve.', 400, 'invalid_input')
  }

  const body = {
    customer: { phoneNumber: digits },
    ...(token ? { token: String(token).trim() } : {}),
  }
  await vippsRequest(
    env,
    'POST',
    `/epayment/v1/test/payments/${encodeURIComponent(ref)}/approve`,
    { body },
    deps,
  )
  return { approved: true, reference: ref, phoneNumber: digits }
}

export const DEFAULT_WEBHOOK_EVENTS = [
  'epayments.payment.created.v1',
  'epayments.payment.authorized.v1',
  'epayments.payment.captured.v1',
  'epayments.payment.aborted.v1',
  'epayments.payment.expired.v1',
  'epayments.payment.cancelled.v1',
  'epayments.payment.terminated.v1',
]

/** GET /webhooks/v1/webhooks — list webhooks registered for this sales unit. */
export async function listWebhooks(env, deps = {}) {
  return vippsRequest(env, 'GET', '/webhooks/v1/webhooks', {}, deps)
}

/** POST /webhooks/v1/webhooks — register our webhook URL; Vipps returns { id, secret } once. */
export async function registerWebhook(env, { url = 'https://api.vegvisr.org/vipps/webhook', events = DEFAULT_WEBHOOK_EVENTS } = {}, deps = {}) {
  return vippsRequest(env, 'POST', '/webhooks/v1/webhooks', { body: { url, events } }, deps)
}

// ── Webhook HMAC-SHA256 verification ──────────────────────────────────────
const enc = new TextEncoder()
const toBase64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * Verifies Vipps MobilePay Webhooks API headers:
 *   1. x-ms-content-sha256 === Base64(SHA256(rawBody))
 *   2. Authorization: HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=<b64>
 *      signed over: `${METHOD}\n${pathAndQuery}\n${x-ms-date};${host};${x-ms-content-sha256}`
 */
export async function verifyWebhookSignature(request, rawBody, secretBase64) {
  if (!secretBase64) return { ok: false, reason: 'VIPPS_WEBHOOK_SECRET is not configured' }
  const date = request.headers.get('x-ms-date') || ''
  const contentHash = request.headers.get('x-ms-content-sha256') || ''
  const auth = request.headers.get('authorization') || ''
  const url = new URL(request.url)
  const host = request.headers.get('host') || url.host
  if (!date || !contentHash || !auth) return { ok: false, reason: 'Missing required signature headers' }

  const computedHash = toBase64(await crypto.subtle.digest('SHA-256', enc.encode(rawBody)))
  if (!timingSafeEqualStr(computedHash, contentHash)) {
    return { ok: false, reason: 'Content SHA-256 mismatch' }
  }

  const m = /^HMAC-SHA256\s+SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=([A-Za-z0-9+/=]+)$/.exec(auth.trim())
  if (!m) return { ok: false, reason: 'Invalid Authorization header format' }
  const receivedSig = m[1]

  const stringToSign = `${request.method.toUpperCase()}\n${url.pathname}${url.search}\n${date};${host};${contentHash}`
  const trimmed = secretBase64.trim()
  const candidates = [enc.encode(trimmed)]
  try {
    const decoded = fromBase64(trimmed)
    if (decoded.length > 0) candidates.push(decoded)
  } catch { /* secret is plain UTF-8, not base64 */ }

  for (const keyBytes of candidates) {
    const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const expectedSig = toBase64(await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(stringToSign)))
    if (timingSafeEqualStr(expectedSig, receivedSig)) return { ok: true }
  }
  return { ok: false, reason: 'HMAC signature mismatch' }
}

const EVENT_TO_STATE = {
  'epayments.payment.created.v1': 'CREATED',
  'epayments.payment.authorized.v1': 'AUTHORIZED',
  'epayments.payment.captured.v1': 'CAPTURED',
  'epayments.payment.aborted.v1': 'ABORTED',
  'epayments.payment.expired.v1': 'EXPIRED',
  'epayments.payment.cancelled.v1': 'CANCELLED',
  'epayments.payment.terminated.v1': 'TERMINATED',
}

/** Verify, record (idempotently), and apply an incoming Vipps MobilePay webhook event. */
export async function handleWebhook(env, request, rawBody) {
  const v = await verifyWebhookSignature(request, rawBody, env.VIPPS_WEBHOOK_SECRET)
  if (!v.ok) throw new VippsError(v.reason, 401, 'invalid_signature')

  let payload
  try {
    payload = JSON.parse(rawBody)
  } catch {
    throw new VippsError('Invalid JSON payload', 400, 'invalid_json')
  }

  const reference = payload?.reference || null
  const eventName = payload?.name || null
  const pspReference = payload?.pspReference || null
  const msn = payload?.msn || null
  const eventId = `${reference || 'unknown'}:${eventName || 'event'}:${payload?.timestamp || pspReference || crypto.randomUUID()}`

  if (env.vegvisr_org) {
    await ensureTables(env.vegvisr_org)
    await env.vegvisr_org
      .prepare(
        `INSERT INTO vipps_webhook_events (id, reference, event_name, msn, psp_reference, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(eventId, reference, eventName, msn, pspReference, rawBody)
      .run()

    const nextState = EVENT_TO_STATE[eventName]
    if (reference && nextState) {
      await env.vegvisr_org
        .prepare("UPDATE vipps_payments SET state = ?, psp_reference = COALESCE(?, psp_reference), raw_json = ?, updated_at = datetime('now') WHERE reference = ?")
        .bind(nextState, pspReference, rawBody, reference)
        .run()
    }
  }

  return { received: true, eventId, reference, eventName, state: EVENT_TO_STATE[eventName] || null }
}
