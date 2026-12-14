// stripe.js — Per-World Stripe Checkout & Products client using encrypted keys from payment_connections.
import { VippsError, safeBackUrl } from './vipps.js'
import { ensureConnectionsTable, decryptCredentials } from './connections.js'

function normWorld(w) {
  return String(w || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]
}

export async function resolveStripeConnection(env, { worldId = '', ownerEmail = '', mode = '' } = {}) {
  if (!env.vegvisr_org) throw new VippsError('Database not configured.', 500, 'missing_config')
  await ensureConnectionsTable(env.vegvisr_org)
  const w = normWorld(worldId)
  const email = String(ownerEmail || '').trim().toLowerCase()
  const rawMode = String(mode || '').trim().toLowerCase()
  const m = rawMode === 'live' || rawMode === 'prod' ? 'prod' : rawMode === 'test' ? 'test' : ''
  let row = null
  if (w) {
    row = m
      ? await env.vegvisr_org
          .prepare(
            `SELECT id, owner_email AS ownerEmail, world_id AS worldId, mode, label, encrypted_json
             FROM payment_connections
             WHERE provider = 'stripe' AND world_id = ?1 AND mode = ?2 AND status = 'connected'
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .bind(w, m)
          .first()
      : await env.vegvisr_org
          .prepare(
            `SELECT id, owner_email AS ownerEmail, world_id AS worldId, mode, label, encrypted_json
             FROM payment_connections
             WHERE provider = 'stripe' AND world_id = ?1 AND status = 'connected'
             ORDER BY CASE WHEN mode = 'test' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
          )
          .bind(w)
          .first()
  }
  if (!row && email) {
    row = m
      ? await env.vegvisr_org
          .prepare(
            `SELECT id, owner_email AS ownerEmail, world_id AS worldId, mode, label, encrypted_json
             FROM payment_connections
             WHERE provider = 'stripe' AND lower(owner_email) = ?1 AND mode = ?2 AND status = 'connected'
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .bind(email, m)
          .first()
      : await env.vegvisr_org
          .prepare(
            `SELECT id, owner_email AS ownerEmail, world_id AS worldId, mode, label, encrypted_json
             FROM payment_connections
             WHERE provider = 'stripe' AND lower(owner_email) = ?1 AND status = 'connected'
             ORDER BY CASE WHEN mode = 'test' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
          )
          .bind(email)
          .first()
  }
  if (!row?.encrypted_json) {
    const modeLabel = m === 'prod' ? ' (Live)' : m === 'test' ? ' (Test)' : ''
    throw new VippsError(
      w
        ? `No Stripe${modeLabel} account connected for "${w}". Connect Stripe${modeLabel} in VEGR.AI → Connections → Payments first.`
        : `No Stripe${modeLabel} account connected. Connect Stripe${modeLabel} in VEGR.AI → Connections → Payments first.`,
      400,
      'stripe_not_connected',
    )
  }
  const creds = await decryptCredentials(env, row.encrypted_json)
  return {
    id: row.id,
    worldId: row.worldId || w,
    mode: creds.mode || row.mode || 'test',
    label: row.label || '',
    secretKey: creds.secretKey,
    publishableKey: creds.publishableKey || '',
  }
}

async function stripeRequest(secretKey, method, path, params = null, deps = {}) {
  const fetchFn = deps.fetch || fetch
  let url = `https://api.stripe.com/v1${path}`
  const headers = { Authorization: `Bearer ${secretKey}` }
  let body
  if (params) {
    const usp = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') usp.append(k, String(v))
    }
    if (method === 'GET') {
      const qs = usp.toString()
      if (qs) url += (url.includes('?') ? '&' : '?') + qs
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      body = usp.toString()
    }
  }
  const res = await fetchFn(url, { method, headers, ...(body !== undefined ? { body } : {}) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new VippsError(data?.error?.message || `Stripe API error (HTTP ${res.status})`, res.status, 'stripe_api_error', data?.error)
  }
  return data
}

export async function createStripeProduct(env, user, input, deps = {}) {
  const name = String(input?.name || '').trim().slice(0, 120)
  if (!name) throw new VippsError('name is required.', 400, 'invalid_input')
  const amountMinor = Math.round(Number(input?.amountMinor))
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    throw new VippsError('amountMinor must be a positive integer (minor units, e.g. øre for NOK).', 400, 'invalid_input')
  }
  const currency = String(input?.currency || 'NOK').trim().toUpperCase()
  const description = input?.description ? String(input.description).trim().slice(0, 400) : ''
  const sku = input?.sku ? String(input.sku).trim().slice(0, 64) : ''
  const conn = await resolveStripeConnection(env, { worldId: input?.worldId, ownerEmail: user?.email, mode: input?.mode })
  const prod = await stripeRequest(
    conn.secretKey,
    'POST',
    '/products',
    {
      name,
      ...(description ? { description } : {}),
      ...(conn.worldId ? { 'metadata[world_id]': conn.worldId } : {}),
      ...(sku ? { 'metadata[sku]': sku } : {}),
    },
    deps,
  )
  const price = await stripeRequest(
    conn.secretKey,
    'POST',
    '/prices',
    {
      product: prod.id,
      unit_amount: amountMinor,
      currency: currency.toLowerCase(),
      ...(conn.worldId ? { 'metadata[world_id]': conn.worldId } : {}),
      ...(sku ? { 'metadata[sku]': sku } : {}),
    },
    deps,
  )
  return {
    id: prod.id,
    priceId: price.id,
    sku: prod.metadata?.sku || sku || null,
    name: prod.name || name,
    description: prod.description || description || null,
    amountMinor: price.unit_amount ?? amountMinor,
    currency: String(price.currency || currency).toUpperCase(),
    worldId: conn.worldId || null,
    mode: conn.mode,
  }
}

export async function listStripeProducts(env, user, { worldId = '', mode = '', limit = 25 } = {}, deps = {}) {
  const conn = await resolveStripeConnection(env, { worldId, ownerEmail: user?.email, mode })
  const lim = Math.min(50, Math.max(1, Number(limit) || 25))
  const data = await stripeRequest(
    conn.secretKey,
    'GET',
    '/prices',
    { active: 'true', limit: lim, 'expand[]': 'data.product' },
    deps,
  )
  const items = (data?.data || [])
    .filter((p) => p && p.unit_amount != null && typeof p.product === 'object' && p.product && p.product.active !== false)
    .map((p) => ({
      id: p.product.id,
      priceId: p.id,
      sku: p.metadata?.sku || p.product.metadata?.sku || null,
      name: p.product.name || '(untitled)',
      description: p.product.description || null,
      amountMinor: p.unit_amount,
      currency: String(p.currency || 'nok').toUpperCase(),
      worldId: p.product.metadata?.world_id || conn.worldId || null,
      mode: conn.mode,
    }))
  return { mode: conn.mode, worldId: conn.worldId || null, products: items }
}

function appendQueryParam(urlStr, key, val) {
  const u = new URL(urlStr)
  u.searchParams.set(key, val)
  return u.toString()
}

export async function createStripeCheckoutSession(env, input, deps = {}) {
  const priceId = String(input?.priceId || '').trim()
  if (!priceId || !/^price_[a-zA-Z0-9]+$/.test(priceId)) {
    throw new VippsError('Valid Stripe priceId (price_…) is required.', 400, 'invalid_input')
  }
  const worldId = normWorld(input?.worldId)
  if (!worldId) throw new VippsError('worldId is required for public Stripe checkout.', 400, 'invalid_input')
  const conn = await resolveStripeConnection(env, { worldId, mode: input?.mode })
  const baseBack = safeBackUrl(input?.backUrl) || `https://${worldId}/`
  const successUrl = appendQueryParam(baseBack, 'stripe', 'success') + '&session_id={CHECKOUT_SESSION_ID}'
  const cancelUrl = appendQueryParam(baseBack, 'stripe', 'cancelled')
  const session = await stripeRequest(
    conn.secretKey,
    'POST',
    '/checkout/sessions',
    {
      mode: 'payment',
      'line_items[0][price]': priceId,
      'line_items[0][quantity]': 1,
      success_url: successUrl,
      cancel_url: cancelUrl,
      ...(input?.customerEmail ? { customer_email: String(input.customerEmail).trim() } : {}),
    },
    deps,
  )
  return {
    sessionId: session.id,
    url: session.url,
    mode: conn.mode,
    worldId: conn.worldId,
  }
}

export async function listStripePayments(env, user, { worldId = '', mode = '', limit = 20 } = {}, deps = {}) {
  const conn = await resolveStripeConnection(env, { worldId, ownerEmail: user?.email, mode })
  const lim = Math.min(50, Math.max(1, Number(limit) || 20))
  const data = await stripeRequest(conn.secretKey, 'GET', '/checkout/sessions', { limit: lim }, deps)
  const payments = (data?.data || []).map((s) => ({
    id: s.id,
    status: s.status || 'unknown',
    paymentStatus: s.payment_status || 'unpaid',
    amountTotal: s.amount_total ?? null,
    currency: s.currency ? String(s.currency).toUpperCase() : null,
    customerEmail: s.customer_details?.email || s.customer_email || null,
    createdAt: s.created ? new Date(s.created * 1000).toISOString() : null,
    mode: conn.mode,
  }))
  return { mode: conn.mode, worldId: conn.worldId || null, payments }
}
