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

export const WORLD_COMMERCE_ORIGINS = {
  'sodesign.no': 'https://commerce.sodesign.no',
}

async function decryptWorldServiceKey(env, encPayload) {
  const master = String(env?.COMMERCE_SERVICE_KEY || '').trim()
  if (!master || !encPayload) return null
  const [ivB64, ctB64] = String(encPayload).split(':')
  if (!ivB64 || !ctB64) return null
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`vegvisr-world-commerce-key-v1:${master}`))
  const key = await crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['decrypt'])
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, fromB64(ctB64))
  return new TextDecoder().decode(pt).trim() || null
}

export async function resolveWorldCommerceStore(env, worldId) {
  const world = normWorld(worldId)
  if (!world) return null
  let origin = WORLD_COMMERCE_ORIGINS[world] || null
  let serviceKey = String(env?.COMMERCE_SERVICE_KEY || '').trim() || null
  if (env?.vegvisr_org) {
    try {
      const row = await env.vegvisr_org
        .prepare('SELECT commerce_origin, service_key_enc FROM world_commerce_stores WHERE LOWER(domain) = ? LIMIT 1')
        .bind(world)
        .first()
      if (row?.commerce_origin) origin = String(row.commerce_origin).replace(/\/+$/, '')
      if (row?.service_key_enc) {
        const dec = await decryptWorldServiceKey(env, row.service_key_enc).catch(() => null)
        if (dec) serviceKey = dec
      }
    } catch {
      // Table or column may not exist in unit test mocks
    }
  }
  return origin ? { world, origin, serviceKey } : null
}

export async function resolveWorldCommerceOrigin(env, worldId) {
  const store = await resolveWorldCommerceStore(env, worldId)
  return store?.origin || null
}

export async function fulfillWorldCommerce(env, { worldId, email, sku, bookletId, provider, providerRef, amountMinor, currency = 'nok' }, deps = {}) {
  const world = normWorld(worldId)
  const store = await resolveWorldCommerceStore(env, world)
  if (!store?.origin) return { skipped: true, reason: `no commerce worker for ${world || '(none)'}` }
  const origin = store.origin
  const key = store.serviceKey
  if (!key) return { skipped: true, reason: 'COMMERCE_SERVICE_KEY not configured' }
  const cleanBookletId = bookletId ? String(bookletId).trim() : ''
  const cleanSku = sku ? String(sku).trim() : ''
  if (!email || (!cleanSku && !cleanBookletId) || !provider || !providerRef) {
    return { skipped: true, reason: 'missing email, sku/bookletId, provider, or providerRef' }
  }
  const fetchFn = deps.fetch || fetch
  const payload = {
    email: String(email).trim().toLowerCase(),
    provider: String(provider).trim().toLowerCase(),
    provider_ref: String(providerRef).trim(),
    amount_minor: Number.isInteger(Number(amountMinor)) ? Number(amountMinor) : null,
    currency: String(currency || 'nok').trim().toLowerCase(),
  }
  if (cleanBookletId) payload.booklet_id = cleanBookletId
  else payload.sku = cleanSku

  const res = await fetchFn(`${origin}/internal/fulfill`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Commerce-Service-Key': key,
    },
    body: JSON.stringify(payload),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.success === false) {
    throw new VippsError(data?.error || `Commerce fulfill failed (HTTP ${res.status})`, res.status || 502, 'commerce_fulfill_failed')
  }
  return { fulfilled: true, world, ...(data.fulfilled || {}) }
}

export async function createStripeCheckoutSession(env, input, deps = {}) {
  const worldId = normWorld(input?.worldId)
  if (!worldId) throw new VippsError('worldId is required for public Stripe checkout.', 400, 'invalid_input')
  const conn = await resolveStripeConnection(env, { worldId, mode: input?.mode })
  const baseBack = safeBackUrl(input?.backUrl) || `https://${worldId}/`

  // Custom booklet checkout: fetch authoritative price server-to-server from commerce worker
  const bookletId = String(input?.bookletId || '').trim()
  if (bookletId) {
    if (!/^bk_[a-zA-Z0-9_-]+$/.test(bookletId)) {
      throw new VippsError('Invalid bookletId format.', 400, 'invalid_input')
    }
    const origin = await resolveWorldCommerceOrigin(env, worldId)
    if (!origin) throw new VippsError(`No commerce worker configured for world "${worldId}"`, 400, 'invalid_input')
    const fetchFn = deps.fetch || fetch
    const bkRes = await fetchFn(`${origin}/public/booklet/${encodeURIComponent(bookletId)}`)
    const bkData = await bkRes.json().catch(() => ({}))
    if (!bkRes.ok || !bkData?.booklet) {
      throw new VippsError(bkData?.error || `Booklet "${bookletId}" not found`, bkRes.status || 404, 'booklet_not_found')
    }
    const bk = bkData.booklet
    if (!Number.isInteger(bk.amount_minor) || bk.amount_minor <= 0) {
      throw new VippsError('Booklet has no positive price.', 400, 'invalid_input')
    }
    const skus = Array.isArray(bk.skus) ? bk.skus : []
    const successWithBk = appendQueryParam(appendQueryParam(baseBack, 'stripe', 'success'), 'booklet_id', bk.id) + '&session_id={CHECKOUT_SESSION_ID}'
    const cancelUrl = appendQueryParam(baseBack, 'stripe', 'cancelled')
    const desc = `${skus.length} ${skus.length === 1 ? 'oppskrift' : 'oppskrifter'}${bk.discount_percent > 0 ? ` (${bk.discount_percent} % hefterabatt)` : ''}`
    const form = {
      mode: 'payment',
      success_url: successWithBk,
      cancel_url: cancelUrl,
      'metadata[world_id]': conn.worldId,
      'metadata[booklet_id]': bk.id,
      ...(skus.length ? { 'metadata[skus]': skus.join(',') } : {}),
      ...(input?.customerEmail ? { customer_email: String(input.customerEmail).trim() } : {}),
      'line_items[0][price_data][currency]': String(bk.currency || 'nok').toLowerCase(),
      'line_items[0][price_data][unit_amount]': bk.amount_minor,
      'line_items[0][price_data][product_data][name]': String(bk.title || 'Personlig strikkehefte').slice(0, 120),
      'line_items[0][price_data][product_data][description]': desc,
      'line_items[0][quantity]': 1,
    }
    const session = await stripeRequest(conn.secretKey, 'POST', '/checkout/sessions', form, deps)
    return {
      sessionId: session.id,
      url: session.url,
      mode: conn.mode,
      worldId: conn.worldId,
      bookletId: bk.id,
      sku: null,
      skus,
    }
  }

  const rawItems = Array.isArray(input?.items) && input.items.length
    ? input.items
    : [{ priceId: input?.priceId, sku: input?.sku, priceLabel: input?.priceLabel, quantity: input?.quantity || 1 }]

  const items = rawItems.map((it) => {
    const priceId = String(it?.priceId || '').trim()
    if (!priceId || !/^price_[a-zA-Z0-9]+$/.test(priceId)) {
      throw new VippsError('Valid Stripe priceId (price_…) is required.', 400, 'invalid_input')
    }
    const qty = Math.max(1, Math.min(20, Math.floor(Number(it?.quantity) || 1)))
    return {
      priceId,
      sku: String(it?.sku || '').trim(),
      priceLabel: String(it?.priceLabel || '').trim(),
      quantity: qty,
    }
  })

  const successUrl = appendQueryParam(baseBack, 'stripe', 'success') + '&session_id={CHECKOUT_SESSION_ID}'
  const cancelUrl = appendQueryParam(baseBack, 'stripe', 'cancelled')

  const skus = [...new Set(items.map((it) => it.sku).filter(Boolean))]
  const form = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    'metadata[world_id]': conn.worldId,
    ...(skus.length === 1 ? { 'metadata[sku]': skus[0] } : {}),
    ...(skus.length > 0 ? { 'metadata[skus]': skus.join(',') } : {}),
    ...(items.length === 1 && items[0].priceLabel ? { 'metadata[price_label]': items[0].priceLabel } : {}),
    ...(input?.customerEmail ? { customer_email: String(input.customerEmail).trim() } : {}),
  }
  items.forEach((it, idx) => {
    form[`line_items[${idx}][price]`] = it.priceId
    form[`line_items[${idx}][quantity]`] = it.quantity
  })

  const session = await stripeRequest(conn.secretKey, 'POST', '/checkout/sessions', form, deps)
  return {
    sessionId: session.id,
    url: session.url,
    mode: conn.mode,
    worldId: conn.worldId,
    sku: skus[0] || null,
    skus,
  }
}

export async function verifyAndFulfillStripeSession(env, input, deps = {}) {
  const sessionId = String(input?.sessionId || '').trim()
  if (!sessionId || !/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    throw new VippsError('Valid Stripe sessionId (cs_…) is required.', 400, 'invalid_input')
  }
  const worldId = normWorld(input?.worldId)
  if (!worldId) throw new VippsError('worldId is required.', 400, 'invalid_input')
  const conn = await resolveStripeConnection(env, { worldId, mode: input?.mode })
  const session = await stripeRequest(
    conn.secretKey,
    'GET',
    `/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { 'expand[0]': 'line_items.data.price.product' },
    deps,
  )
  const paid = session.payment_status === 'paid'
  const email = session.customer_details?.email || session.customer_email || null
  const lineItems = session.line_items?.data || []

  // Collect unique SKUs from line_items metadata or session metadata (supports single & multi-item cart)
  const skuEntries = []
  const seen = new Set()
  for (const li of lineItems) {
    const liSku = li?.price?.metadata?.sku || li?.price?.product?.metadata?.sku || null
    if (liSku && !seen.has(liSku)) {
      seen.add(liSku)
      skuEntries.push({ sku: liSku, amountMinor: li.amount_total ?? li.price?.unit_amount ?? null })
    }
  }
  if (skuEntries.length === 0) {
    const metaList = String(session.metadata?.skus || session.metadata?.sku || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const s of metaList) {
      if (!seen.has(s)) {
        seen.add(s)
        skuEntries.push({ sku: s, amountMinor: metaList.length === 1 ? (session.amount_total ?? null) : null })
      }
    }
  }

  const bookletId = String(session.metadata?.booklet_id || '').trim() || null
  const fulfillments = []
  if (paid && email && bookletId) {
    const targetWorld = session.metadata?.world_id || conn.worldId
    const f = await fulfillWorldCommerce(
      env,
      {
        worldId: targetWorld,
        email,
        bookletId,
        provider: 'stripe',
        providerRef: session.id,
        amountMinor: session.amount_total ?? null,
        currency: session.currency || 'nok',
      },
      deps,
    )
    fulfillments.push(f)
  } else if (paid && email && skuEntries.length > 0) {
    const targetWorld = session.metadata?.world_id || conn.worldId
    for (const entry of skuEntries) {
      const f = await fulfillWorldCommerce(
        env,
        {
          worldId: targetWorld,
          email,
          sku: entry.sku,
          provider: 'stripe',
          providerRef: skuEntries.length > 1 ? `${session.id}:${entry.sku}` : session.id,
          amountMinor: entry.amountMinor,
          currency: session.currency || 'nok',
        },
        deps,
      )
      fulfillments.push(f)
    }
  }

  const skus = skuEntries.map((e) => e.sku)
  const targetOrigin = await resolveWorldCommerceOrigin(env, session.metadata?.world_id || conn.worldId)
  const signedDownloadUrl = fulfillments[0]?.download_url || (bookletId && targetOrigin ? `${targetOrigin}/booklets/${encodeURIComponent(bookletId)}/download` : null)
  return {
    sessionId: session.id,
    status: session.status || 'unknown',
    paymentStatus: session.payment_status || 'unpaid',
    paid,
    email,
    bookletId,
    downloadUrl: signedDownloadUrl,
    sku: skus[0] || null,
    skus,
    amountTotal: session.amount_total ?? null,
    currency: session.currency ? String(session.currency).toUpperCase() : null,
    mode: conn.mode,
    worldId: conn.worldId,
    fulfillment: fulfillments[0] || null,
    fulfillments,
  }
}

export async function createStripeTestPurchase(env, user, input, deps = {}) {
  const worldId = normWorld(input?.worldId)
  if (!worldId) throw new VippsError('worldId is required.', 400, 'invalid_input')
  const sku = String(input?.sku || '').trim()
  if (!sku) throw new VippsError('sku is required.', 400, 'invalid_input')
  const email = String(input?.email || '').trim().toLowerCase()
  if (!email || !email.includes('@')) throw new VippsError('Valid buyer email is required.', 400, 'invalid_input')
  const amountMinor = Number(input?.amountMinor)
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new VippsError('amountMinor must be a positive integer in minor units (øre).', 400, 'invalid_input')
  }
  const currency = String(input?.currency || 'nok').trim().toLowerCase()
  const name = String(input?.name || sku).trim().slice(0, 120)

  const conn = await resolveStripeConnection(env, { worldId, ownerEmail: user?.email, mode: 'test' })
  if (conn.mode !== 'test' || !String(conn.secretKey || '').startsWith('sk_test_')) {
    throw new VippsError('Test purchase is only allowed with a Stripe test-mode key (sk_test_...).', 400, 'stripe_test_only')
  }

  const pi = await stripeRequest(
    conn.secretKey,
    'POST',
    '/payment_intents',
    {
      amount: amountMinor,
      currency,
      payment_method: 'pm_card_visa',
      confirm: 'true',
      'automatic_payment_methods[enabled]': 'true',
      'automatic_payment_methods[allow_redirects]': 'never',
      receipt_email: email,
      description: `Testkjøp: ${name} (${sku})`,
      'metadata[world_id]': conn.worldId,
      'metadata[sku]': sku,
      'metadata[buyer_email]': email,
      'metadata[test_buy]': 'true',
    },
    deps,
  )
  if (!pi?.id || pi.status !== 'succeeded') {
    throw new VippsError(`Stripe test payment did not succeed (status: ${pi?.status || 'unknown'}).`, 502, 'stripe_test_buy_failed')
  }

  const fulfillment = await fulfillWorldCommerce(
    env,
    {
      worldId: conn.worldId,
      email,
      sku,
      provider: 'stripe',
      providerRef: pi.id,
      amountMinor,
      currency,
    },
    deps,
  )

  return {
    mode: 'test',
    worldId: conn.worldId,
    sku,
    email,
    paymentIntentId: pi.id,
    status: pi.status,
    amountMinor,
    currency: currency.toUpperCase(),
    fulfillment,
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
