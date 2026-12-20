// test-vipps.mjs — unit tests for Vipps MobilePay ePayment v1 client and HMAC-SHA256 webhook verifier.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  clearTokenCache,
  getAccessToken,
  createPayment,
  listProducts,
  createProductCheckout,
  getPayment,
  getStoredPaymentMeta,
  capturePayment,
  cancelPayment,
  forceApprovePayment,
  derivePaymentState,
  safeReturnUrl,
  safeBackUrl,
  verifyWebhookSignature,
  handleWebhook,
} from './vipps.js'
import {
  saveVippsConnection,
  saveStripeConnection,
  listPaymentConnections,
  testStoredConnection,
  deletePaymentConnection,
  resolveVippsEnvForWorld,
} from './connections.js'
import {
  createStripeProduct,
  listStripeProducts,
  createStripeCheckoutSession,
  verifyAndFulfillStripeSession,
  createStripeTestPurchase,
  listStripePayments,
} from './stripe.js'
import vippsWorker from './index.js'

function d1() {
  const db = new DatabaseSync(':memory:')
  const prep = (sql, args) => {
    const order = []
    const plain = sql.replace(/\?(\d+)/g, (_, n) => { order.push(Number(n) - 1); return '?' })
    const vals = order.length ? order.map((i) => args[i]) : args
    return { st: db.prepare(plain), vals: vals.map((v) => (v === undefined ? null : v)) }
  }
  return {
    prepare(sql) {
      let args = []
      const api = {
        bind(...a) { args = a; return api },
        async run() { const { st, vals } = prep(sql, args); st.run(...vals); return { success: true } },
        async first() { const { st, vals } = prep(sql, args); return st.get(...vals) ?? null },
        async all() { const { st, vals } = prep(sql, args); return { results: st.all(...vals) } },
      }
      return api
    },
  }
}

const env = {
  VIPPS_ENV: 'test',
  VIPPS_API_BASE: 'https://apitest.vipps.no',
  VIPPS_CLIENT_ID: 'test-client',
  VIPPS_CLIENT_SECRET: 'test-secret',
  VIPPS_SUBSCRIPTION_KEY: 'test-sub-key',
  VIPPS_MSN: '123456',
  VIPPS_WEBHOOK_SECRET: btoa('super-secret-webhook-key'),
  vegvisr_org: d1(),
}

let tokenCalls = 0
let now = 1_700_000_000_000
const fakeFetch = async (url, init = {}) => {
  const u = String(url)
  const method = init.method || 'GET'
  if (u === 'https://apitest.vipps.no/accesstoken/get' && method === 'POST') {
    tokenCalls++
    assert.equal(init.headers.client_id, 'test-client')
    assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'test-sub-key')
    assert.equal(init.headers['Merchant-Serial-Number'], '123456')
    return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 3600 }), { status: 200 })
  }
  if (u === 'https://apitest.vipps.no/epayment/v1/payments' && method === 'POST') {
    assert.equal(init.headers.Authorization, 'Bearer tok-1')
    assert.ok(init.headers['Idempotency-Key'])
    const body = JSON.parse(init.body)
    assert.equal(body.amount.value, 49900)
    assert.equal(body.amount.currency, 'NOK')
    return new Response(JSON.stringify({ reference: body.reference, redirectUrl: `https://landing.vipps.no/mt/${body.reference}` }), { status: 201 })
  }
  if (u === 'https://apitest.vipps.no/epayment/v1/payments/order-10001' && method === 'GET') {
    return new Response(JSON.stringify({ reference: 'order-10001', state: 'AUTHORIZED', pspReference: 'psp-1' }), { status: 200 })
  }
  if (u === 'https://apitest.vipps.no/epayment/v1/payments/order-10001/capture' && method === 'POST') {
    const body = JSON.parse(init.body)
    assert.equal(body.modificationAmount.value, 49900)
    // Real Vipps ePayment v1 keeps state:"AUTHORIZED" and reports capture in aggregate.capturedAmount
    return new Response(JSON.stringify({
      reference: 'order-10001',
      state: 'AUTHORIZED',
      amount: { currency: 'NOK', value: 49900 },
      aggregate: { authorizedAmount: { value: 49900 }, capturedAmount: { value: 49900 }, cancelledAmount: { value: 0 }, refundedAmount: { value: 0 } },
    }), { status: 200 })
  }
  if (u === 'https://apitest.vipps.no/epayment/v1/payments/order-10001/cancel' && method === 'POST') {
    return new Response(JSON.stringify({ reference: 'order-10001', state: 'CANCELLED' }), { status: 200 })
  }
  throw new Error(`Unexpected fetch ${method} ${u}`)
}

const deps = { fetch: fakeFetch, now: () => now }

// 1. Access token cached across calls.
clearTokenCache()
assert.equal(await getAccessToken(env, deps), 'tok-1')
assert.equal(await getAccessToken(env, deps), 'tok-1')
assert.equal(tokenCalls, 1)

// 2. Create payment + persisted in D1.
const created = await createPayment(env, { reference: 'order-10001', amountMinor: 49900, description: 'Test order', worldId: 'vegr.ai' }, deps)
assert.equal(created.reference, 'order-10001')
assert.equal(created.redirectUrl, 'https://landing.vipps.no/mt/order-10001')
const row1 = await env.vegvisr_org.prepare('SELECT * FROM vipps_payments WHERE reference = ?').bind('order-10001').first()
assert.equal(row1.state, 'CREATED')
assert.equal(row1.world_id, 'vegr.ai')

// 3. Poll status syncs D1 to AUTHORIZED.
const polled = await getPayment(env, 'order-10001', deps)
assert.equal(polled.state, 'AUTHORIZED')
const row2 = await env.vegvisr_org.prepare('SELECT state, psp_reference FROM vipps_payments WHERE reference = ?').bind('order-10001').first()
assert.equal(row2.state, 'AUTHORIZED')
assert.equal(row2.psp_reference, 'psp-1')

// 4. Capture + Cancel sync D1.
await capturePayment(env, 'order-10001', { amountMinor: 49900 }, deps)
assert.equal((await env.vegvisr_org.prepare('SELECT state FROM vipps_payments WHERE reference = ?').bind('order-10001').first()).state, 'CAPTURED')
await cancelPayment(env, 'order-10001', {}, deps)
assert.equal((await env.vegvisr_org.prepare('SELECT state FROM vipps_payments WHERE reference = ?').bind('order-10001').first()).state, 'CANCELLED')

// 5. Webhook HMAC-SHA256 verification (valid, tampered body, bad signature).
const enc = new TextEncoder()
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
async function signWebhook(urlStr, date, rawBody, secretB64) {
  const u = new URL(urlStr)
  const contentHash = toB64(await crypto.subtle.digest('SHA-256', enc.encode(rawBody)))
  const stringToSign = `POST\n${u.pathname}${u.search}\n${date};${u.host};${contentHash}`
  const keyBytes = Uint8Array.from(atob(secretB64), (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = toB64(await crypto.subtle.sign('HMAC', key, enc.encode(stringToSign)))
  return new Request(urlStr, {
    method: 'POST',
    headers: {
      host: u.host,
      'x-ms-date': date,
      'x-ms-content-sha256': contentHash,
      authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${sig}`,
    },
    body: rawBody,
  })
}

const rawPayload = JSON.stringify({ msn: '123456', reference: 'order-10001', pspReference: 'psp-2', name: 'epayments.payment.authorized.v1', timestamp: '2026-12-12T18:00:00Z' })
const validReq = await signWebhook('https://api.vegvisr.org/vipps/webhook', 'Sat, 12 Dec 2026 18:00:00 GMT', rawPayload, env.VIPPS_WEBHOOK_SECRET)
assert.deepEqual(await verifyWebhookSignature(validReq, rawPayload, env.VIPPS_WEBHOOK_SECRET), { ok: true })
assert.equal((await verifyWebhookSignature(validReq, rawPayload + ' ', env.VIPPS_WEBHOOK_SECRET)).ok, false, 'tampered body rejected')
assert.equal((await verifyWebhookSignature(validReq, rawPayload, btoa('wrong-secret'))).ok, false, 'wrong secret rejected')

const wh = await handleWebhook(env, validReq, rawPayload)
assert.equal(wh.received, true)
assert.equal(wh.state, 'AUTHORIZED')
const row3 = await env.vegvisr_org.prepare('SELECT state, psp_reference FROM vipps_payments WHERE reference = ?').bind('order-10001').first()
assert.equal(row3.state, 'AUTHORIZED')
assert.equal(row3.psp_reference, 'psp-2')

// 6. Pure helpers: derivePaymentState, safeReturnUrl & safeBackUrl.
assert.equal(derivePaymentState({ state: 'AUTHORIZED', amount: { value: 1000 }, aggregate: { capturedAmount: { value: 1000 } } }), 'CAPTURED')
assert.equal(safeReturnUrl('https://evil.example/steal', 'https://www.vegvisr.org/vipps/return'), 'https://www.vegvisr.org/vipps/return')
assert.equal(safeReturnUrl('https://vegr.ai/checkout/done', 'https://www.vegvisr.org/vipps/return'), 'https://vegr.ai/checkout/done')
assert.equal(safeBackUrl('https://vipps-test.sodesign.no/lp2'), 'https://vipps-test.sodesign.no/lp2')
assert.equal(safeBackUrl('javascript:alert(1)'), null)
assert.equal(safeBackUrl('http://insecure.example/page'), null)

// 7. Public server-side product checkout (price comes from D1, not browser).
const prods = await listProducts(env)
assert.ok(prods.some((p) => p.id === 'vipps-mt-test-10' && p.amountMinor === 1000))
const checkoutFetch = async (url, init = {}) => {
  if (String(url).endsWith('/epayment/v1/payments')) {
    const b = JSON.parse(init.body)
    assert.equal(b.amount.value, 1000, 'authoritative price from D1')
    assert.match(b.returnUrl, /reference=/)
    return new Response(JSON.stringify({ reference: b.reference, redirectUrl: 'https://pay-mt.vipps.no/demo' }), { status: 201 })
  }
  return fakeFetch(url, init)
}
const co = await createProductCheckout(env, { productId: 'vipps-mt-test-10', amountMinor: 1, backUrl: 'https://vipps-test.sodesign.no/lp2' }, { fetch: checkoutFetch, now: () => now })
assert.equal(co.amountMinor, 1000, 'browser-supplied amountMinor ignored')
assert.equal(co.redirectUrl, 'https://pay-mt.vipps.no/demo')
const meta = await getStoredPaymentMeta(env, co.reference)
assert.equal(meta.backUrl, 'https://vipps-test.sodesign.no/lp2')

// 8. Encrypted per-World payment connections (Vipps & Stripe) + per-World env resolution.
const connFetch = async (url, init = {}) => {
  const u = String(url)
  if (u === 'https://apitest.vipps.no/accesstoken/get') {
    return new Response(JSON.stringify({ access_token: 'world-tok-1', expires_in: 3600 }), { status: 200 })
  }
  if (u === 'https://api.stripe.com/v1/account') {
    assert.equal(init.headers.Authorization, 'Bearer sk_test_1234567890abcdef')
    return new Response(JSON.stringify({ id: 'acct_test1', business_profile: { name: 'SO Design' } }), { status: 200 })
  }
  throw new Error(`Unexpected conn fetch ${u}`)
}
const founderUser = { email: 'stine@sodesign.no', role: 'Admin' }
const vConn = await saveVippsConnection(
  env,
  founderUser,
  { worldId: 'sodesign.no', mode: 'test', msn: '588779', clientId: 'cid-sd', clientSecret: 'csec-sd', subscriptionKey: 'sub-sd' },
  { fetch: connFetch, now: () => now },
)
assert.equal(vConn.label, 'MSN 588779')
assert.equal(vConn.worldId, 'sodesign.no')

const sConn = await saveStripeConnection(
  env,
  founderUser,
  { worldId: 'sodesign.no', publishableKey: 'pk_test_1234567890abcdef', secretKey: 'sk_test_1234567890abcdef' },
  { fetch: connFetch },
)
assert.equal(sConn.mode, 'test')
assert.match(sConn.label, /SO Design/)

const listed = await listPaymentConnections(env, founderUser)
assert.equal(listed.connections.length, 2)
assert.equal('encrypted_json' in listed.connections[0], false, 'secrets never returned in list')

const resolvedEnv = await resolveVippsEnvForWorld(env, 'sodesign.no')
assert.equal(resolvedEnv.VIPPS_MSN, '588779')
assert.equal(resolvedEnv.VIPPS_CLIENT_ID, 'cid-sd')

const retested = await testStoredConnection(env, founderUser, 'stripe', 'sodesign.no', 'test', { fetch: connFetch })
assert.equal(retested.ok, true)

// Save a Live Stripe connection alongside Test for the same World.
const liveConnFetch = async (url, init = {}) => {
  if (String(url) === 'https://api.stripe.com/v1/account') {
    assert.equal(init.headers.Authorization, 'Bearer rk_live_1234567890abcdef')
    return new Response(JSON.stringify({ id: 'acct_live1', business_profile: { name: 'SO Design Live' } }), { status: 200 })
  }
  return connFetch(url, init)
}
const sLive = await saveStripeConnection(
  env,
  founderUser,
  { worldId: 'sodesign.no', expectedMode: 'prod', secretKey: 'rk_live_1234567890abcdef' },
  { fetch: liveConnFetch },
)
assert.equal(sLive.mode, 'prod')
assert.equal((await listPaymentConnections(env, founderUser)).connections.length, 3)

// 9. Per-World Stripe products, checkout session, and payments listing.
const stripeApiFetch = async (url, init = {}) => {
  const u = String(url)
  if (u === 'https://commerce.sodesign.no/internal/fulfill' && init.method === 'POST') {
    assert.equal(init.headers['X-Commerce-Service-Key'], 'svc-test-key')
    const b = JSON.parse(init.body)
    assert.ok(['SOD-HEF-0006', 'SOD-OPP-0013'].includes(b.sku))
    assert.ok(['buyer@example.com', 'slowyou.net@gmail.com'].includes(b.email))
    assert.equal(b.provider, 'stripe')
    return new Response(JSON.stringify({ success: true, fulfilled: b }), { status: 200 })
  }
  assert.equal(init.headers.Authorization, 'Bearer sk_test_1234567890abcdef')
  if (u === 'https://api.stripe.com/v1/products' && init.method === 'POST') {
    assert.match(String(init.body), /metadata%5Bsku%5D=SOD-HEF-0006/)
    return new Response(JSON.stringify({ id: 'prod_sd1', name: 'Småstrikk til jul', description: 'Oppskrift', metadata: { world_id: 'sodesign.no', sku: 'SOD-HEF-0006' } }), { status: 200 })
  }
  if (u === 'https://api.stripe.com/v1/prices' && init.method === 'POST') {
    assert.match(String(init.body), /metadata%5Bsku%5D=SOD-HEF-0006/)
    return new Response(JSON.stringify({ id: 'price_sd1', unit_amount: 17500, currency: 'nok', metadata: { world_id: 'sodesign.no', sku: 'SOD-HEF-0006' } }), { status: 200 })
  }
  if (u.startsWith('https://api.stripe.com/v1/prices?') && init.method === 'GET') {
    return new Response(JSON.stringify({ data: [{ id: 'price_sd1', unit_amount: 17500, currency: 'nok', metadata: { sku: 'SOD-HEF-0006' }, product: { id: 'prod_sd1', name: 'Småstrikk til jul', active: true, metadata: { world_id: 'sodesign.no', sku: 'SOD-HEF-0006' } } }] }), { status: 200 })
  }
  if (u === 'https://api.stripe.com/v1/checkout/sessions' && init.method === 'POST') {
    assert.match(String(init.body), /price_sd1/)
    assert.match(String(init.body), /vipps-test\.sodesign\.no/)
    assert.match(String(init.body), /metadata%5Bsku%5D=SOD-HEF-0006/)
    return new Response(JSON.stringify({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' }), { status: 200 })
  }
  if (u.startsWith('https://api.stripe.com/v1/checkout/sessions/cs_test_123?') && init.method === 'GET') {
    return new Response(JSON.stringify({
      id: 'cs_test_123',
      status: 'complete',
      payment_status: 'paid',
      amount_total: 17500,
      currency: 'nok',
      customer_details: { email: 'buyer@example.com' },
      metadata: { world_id: 'sodesign.no', sku: 'SOD-HEF-0006' },
    }), { status: 200 })
  }
  if (u === 'https://api.stripe.com/v1/payment_intents' && init.method === 'POST') {
    assert.match(String(init.body), /payment_method=pm_card_visa/)
    assert.match(String(init.body), /confirm=true/)
    assert.match(String(init.body), /metadata%5Btest_buy%5D=true/)
    return new Response(JSON.stringify({ id: 'pi_test_999', status: 'succeeded', amount: 7500, currency: 'nok' }), { status: 200 })
  }
  if (u.startsWith('https://api.stripe.com/v1/checkout/sessions?') && init.method === 'GET') {
    return new Response(JSON.stringify({ data: [{ id: 'cs_test_123', status: 'complete', payment_status: 'paid', amount_total: 17500, currency: 'nok', customer_details: { email: 'buyer@example.com' }, created: 1797180000 }] }), { status: 200 })
  }
  throw new Error(`Unexpected Stripe fetch ${init.method} ${u}`)
}
const sp = await createStripeProduct(env, founderUser, { name: 'Småstrikk til jul', sku: 'SOD-HEF-0006', amountMinor: 17500, worldId: 'sodesign.no' }, { fetch: stripeApiFetch })
assert.equal(sp.priceId, 'price_sd1')
assert.equal(sp.sku, 'SOD-HEF-0006')
const spList = await listStripeProducts(env, founderUser, { worldId: 'sodesign.no' }, { fetch: stripeApiFetch })
assert.equal(spList.products.length, 1)
assert.equal(spList.products[0].sku, 'SOD-HEF-0006')
const sc = await createStripeCheckoutSession(env, { priceId: 'price_sd1', sku: 'SOD-HEF-0006', worldId: 'sodesign.no', backUrl: 'https://vipps-test.sodesign.no/lp2' }, { fetch: stripeApiFetch })
assert.equal(sc.url, 'https://checkout.stripe.com/c/pay/cs_test_123')
const scMulti = await createStripeCheckoutSession(env, {
  worldId: 'sodesign.no',
  backUrl: 'https://vipps-test.sodesign.no/lp2',
  items: [
    { priceId: 'price_sd1', sku: 'SOD-HEF-0006', quantity: 1 },
    { priceId: 'price_sd2', sku: 'SOD-OPP-0001', quantity: 1 },
  ],
}, { fetch: async (u, init) => {
  assert.match(String(init.body), /line_items%5B0%5D%5Bprice%5D=price_sd1/)
  assert.match(String(init.body), /line_items%5B1%5D%5Bprice%5D=price_sd2/)
  assert.match(String(init.body), /metadata%5Bskus%5D=SOD-HEF-0006%2CSOD-OPP-0001/)
  return new Response(JSON.stringify({ id: 'cs_multi_1', url: 'https://checkout.stripe.com/c/pay/cs_multi_1' }), { status: 200 })
} })
assert.deepEqual(scMulti.skus, ['SOD-HEF-0006', 'SOD-OPP-0001'])
const sv = await verifyAndFulfillStripeSession({ ...env, COMMERCE_SERVICE_KEY: 'svc-test-key' }, { sessionId: 'cs_test_123', worldId: 'sodesign.no' }, { fetch: stripeApiFetch })
assert.equal(sv.paid, true)
assert.equal(sv.sku, 'SOD-HEF-0006')
assert.equal(sv.fulfillment?.fulfilled, true)
const spays = await listStripePayments(env, founderUser, { worldId: 'sodesign.no' }, { fetch: stripeApiFetch })
assert.equal(spays.payments[0].paymentStatus, 'paid')

const tb = await createStripeTestPurchase(
  { ...env, COMMERCE_SERVICE_KEY: 'svc-test-key' },
  founderUser,
  { worldId: 'sodesign.no', sku: 'SOD-OPP-0013', email: 'slowyou.net@gmail.com', amountMinor: 7500, currency: 'nok', name: 'Lett kosegenser' },
  { fetch: stripeApiFetch },
)
assert.equal(tb.mode, 'test')
assert.equal(tb.paymentIntentId, 'pi_test_999')
assert.equal(tb.status, 'succeeded')
assert.equal(tb.fulfillment?.fulfilled, true)

await deletePaymentConnection(env, founderUser, 'stripe', 'sodesign.no', 'test')
assert.equal((await listPaymentConnections(env, founderUser)).connections.length, 2)
await deletePaymentConnection(env, founderUser, 'stripe', 'sodesign.no', 'prod')
assert.equal((await listPaymentConnections(env, founderUser)).connections.length, 1)

// ── 2–5 letter SKU types in Vipps return & webhook fulfillment (e.g. COACH, PROG, AI, TES) ──
{
  const fulfilledReturn = []
  const fulfilledWebhook = []
  const realFetch = globalThis.fetch

  // Register vegr.ai in world_commerce_stores
  await env.vegvisr_org
    .prepare(
      `CREATE TABLE IF NOT EXISTS world_commerce_stores (
        domain TEXT PRIMARY KEY,
        commerce_origin TEXT NOT NULL,
        minside_origin TEXT,
        sku_prefix TEXT,
        worker_name TEXT,
        d1_database_id TEXT,
        d1_database_name TEXT,
        cf_account_id TEXT,
        service_key_enc TEXT,
        key_rotated_at TEXT,
        status TEXT NOT NULL DEFAULT 'registered',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    )
    .run()
  await env.vegvisr_org
    .prepare(
      `INSERT OR REPLACE INTO world_commerce_stores (domain, commerce_origin, status, created_at, updated_at)
       VALUES ('vegr.ai', 'https://commerce.vegr.ai', 'active', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')`
    )
    .run()

  // Seed payment metadata rows for both return and webhook tests with 2-, 3-, 4-, 5-letter SKU types
  await env.vegvisr_org
    .prepare(
      `INSERT OR REPLACE INTO vipps_payments (reference, msn, world_id, product_id, buyer_email, amount_minor, currency, back_url, created_at)
       VALUES ('ref-ret-1', '123456', 'vegr.ai', 'VEG-COACH-0001,VEG-PROG-0002,VEG-AI-0003,VEG-TES-0005', 'slowyou.net@gmail.com', 5000, 'NOK', 'https://commerce.vegr.ai/', '2026-12-20T00:00:00Z')`
    )
    .run()
  await env.vegvisr_org
    .prepare(
      `INSERT OR REPLACE INTO vipps_payments (reference, msn, world_id, product_id, buyer_email, amount_minor, currency, back_url, created_at)
       VALUES ('ref-wh-1', '123456', 'vegr.ai', 'TAH-COACH-0001,VEG-BOOK-0004', 'slowyou.net@gmail.com', 9000, 'NOK', 'https://commerce.vegr.ai/', '2026-12-20T00:00:00Z')`
    )
    .run()

  globalThis.fetch = async (input, init = {}) => {
    const u = String(typeof input === 'string' ? input : input.url)
    if (u === 'https://apitest.vipps.no/accesstoken/get') {
      return new Response(JSON.stringify({ access_token: 'tok-sku-test', expires_in: 3600 }), { status: 200 })
    }
    if (u === 'https://apitest.vipps.no/epayment/v1/payments/ref-ret-1') {
      return new Response(JSON.stringify({ reference: 'ref-ret-1', state: 'AUTHORIZED', amount: { value: 5000, currency: 'NOK' } }), { status: 200 })
    }
    if (u === 'https://commerce.vegr.ai/internal/fulfill') {
      const body = JSON.parse(String(init.body || '{}'))
      if (String(body.provider_ref || '').startsWith('ref-ret-1')) fulfilledReturn.push(body.sku)
      if (String(body.provider_ref || '').startsWith('ref-wh-1')) fulfilledWebhook.push(body.sku)
      return new Response(JSON.stringify({ success: true, order_id: 'o1', grant_id: 'g1' }), { status: 200 })
    }
    return realFetch(input, init)
  }

  try {
    clearTokenCache()
    const testEnv = { ...env, COMMERCE_SERVICE_KEY: 'svc-test-key' }

    // Return endpoint fulfills all 4 custom-length SKU types (5, 4, 2, 3 letters)
    const retRes = await vippsWorker.fetch(new Request('https://api.vegvisr.org/vipps/return?reference=ref-ret-1'), testEnv)
    assert.equal(retRes.status, 200)
    assert.deepEqual(fulfilledReturn, ['VEG-COACH-0001', 'VEG-PROG-0002', 'VEG-AI-0003', 'VEG-TES-0005'])

    // Webhook endpoint fulfills 5-letter & 4-letter SKU types
    const whBody = JSON.stringify({ reference: 'ref-wh-1', name: 'epayments.payment.authorized.v1', state: 'AUTHORIZED' })
    const contentHashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(whBody))
    const contentHash = btoa(String.fromCharCode(...new Uint8Array(contentHashBuf)))
    const dateStr = new Date().toUTCString()
    const host = 'api.vegvisr.org'
    const signedString = `POST\n/vipps/webhook\n${dateStr};${host};${contentHash}`
    const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(testEnv.VIPPS_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sigBuf = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(signedString))
    const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sigBuf)))

    const whRes = await vippsWorker.fetch(
      new Request('https://api.vegvisr.org/vipps/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-ms-date': dateStr,
          'x-ms-content-sha256': contentHash,
          Authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${sigB64}`,
        },
        body: whBody,
      }),
      testEnv
    )
    assert.equal(whRes.status, 200)
    assert.deepEqual(fulfilledWebhook, ['TAH-COACH-0001', 'VEG-BOOK-0004'])
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── Vipps forceApprovePayment & POST /vipps/test-buy (test-only + capture + fulfill) ──
{
  // Refuse in production mode
  await assert.rejects(
    () => forceApprovePayment({ ...env, VIPPS_ENV: 'prod', VIPPS_API_BASE: 'https://api.vipps.no' }, 'ref-prod-1', { phoneNumber: '4791234567' }),
    /only allowed in the test environment/i,
  )

  const realFetch = globalThis.fetch
  const calls = []
  let fulfilledBody = null

  // Seed config user + world_founders so authenticate() and owner guard succeed
  await env.vegvisr_org
    .prepare('CREATE TABLE IF NOT EXISTS config (user_id TEXT, email TEXT, Role TEXT, emailVerificationToken TEXT)')
    .run()
  await env.vegvisr_org
    .prepare("INSERT INTO config (user_id, email, Role, emailVerificationToken) VALUES ('u-founder', 'post@vegr.ai', 'Admin', 'tok-vegr-founder')")
    .run()
  await env.vegvisr_org
    .prepare("INSERT INTO config (user_id, email, Role, emailVerificationToken) VALUES ('u-other', 'other@example.com', 'User', 'tok-other-user')")
    .run()
  await env.vegvisr_org
    .prepare('CREATE TABLE IF NOT EXISTS world_founders (id TEXT, founder_email TEXT, account_holder_email TEXT, domain TEXT)')
    .run()
  await env.vegvisr_org
    .prepare("INSERT INTO world_founders (id, founder_email, account_holder_email, domain) VALUES ('wf-vegr', 'post@vegr.ai', NULL, 'vegr.ai')")
    .run()

  globalThis.fetch = async (input, init = {}) => {
    const u = String(typeof input === 'string' ? input : input.url)
    const method = init.method || 'GET'
    calls.push(`${method} ${u}`)
    if (u === 'https://apitest.vipps.no/accesstoken/get') {
      return new Response(JSON.stringify({ access_token: 'tok-tb', expires_in: 3600 }), { status: 200 })
    }
    if (u === 'https://apitest.vipps.no/epayment/v1/payments' && method === 'POST') {
      const b = JSON.parse(String(init.body || '{}'))
      assert.equal(b.customer?.phoneNumber, '4791234567')
      return new Response(
        JSON.stringify({ reference: b.reference, redirectUrl: `https://landing.vipps.no/test?token=tok_redirect_abc` }),
        { status: 201 },
      )
    }
    if (/^https:\/\/apitest\.vipps\.no\/epayment\/v1\/test\/payments\/[^/]+\/approve$/.test(u) && method === 'POST') {
      const b = JSON.parse(String(init.body || '{}'))
      assert.equal(b.customer?.phoneNumber, '4791234567')
      assert.equal(b.token, 'tok_redirect_abc')
      return new Response(null, { status: 200 })
    }
    if (/^https:\/\/apitest\.vipps\.no\/epayment\/v1\/payments\/[^/]+$/.test(u) && method === 'GET') {
      return new Response(JSON.stringify({ state: 'AUTHORIZED', amount: { value: 6000, currency: 'NOK' } }), { status: 200 })
    }
    if (/^https:\/\/apitest\.vipps\.no\/epayment\/v1\/payments\/[^/]+\/capture$/.test(u) && method === 'POST') {
      return new Response(JSON.stringify({ state: 'CAPTURED', aggregate: { capturedAmount: { value: 6000 } } }), { status: 200 })
    }
    if (u === 'https://commerce.vegr.ai/internal/fulfill' && method === 'POST') {
      fulfilledBody = JSON.parse(String(init.body || '{}'))
      return new Response(JSON.stringify({ success: true, fulfilled: { order_id: 'o-vipps-1', grant_id: 'g-vipps-1' } }), { status: 200 })
    }
    return realFetch(input, init)
  }

  try {
    clearTokenCache()
    const testEnv = { ...env, COMMERCE_SERVICE_KEY: 'svc-test-key' }

    // Non-owner rejected with 403
    const r403 = await vippsWorker.fetch(
      new Request('https://api.vegvisr.org/vipps/test-buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Token': 'tok-other-user' },
        body: JSON.stringify({ worldId: 'vegr.ai', sku: 'VEG-TES-0006', email: 'slowyou.net@gmail.com', amountMinor: 6000, phoneNumber: '91234567' }),
      }),
      testEnv,
    )
    assert.equal(r403.status, 403)

    // Founder executes full Vipps test-buy (8-digit Norwegian phone normalized to 4791234567)
    const r201 = await vippsWorker.fetch(
      new Request('https://api.vegvisr.org/vipps/test-buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Token': 'tok-vegr-founder' },
        body: JSON.stringify({ worldId: 'vegr.ai', sku: 'VEG-TES-0006', email: 'slowyou.net@gmail.com', amountMinor: 6000, currency: 'NOK', name: 'Test six', phoneNumber: '91234567' }),
      }),
      testEnv,
    )
    assert.equal(r201.status, 201)
    const d201 = await r201.json()
    assert.equal(d201.ok, true)
    assert.equal(d201.provider, 'vipps')
    assert.equal(d201.state, 'CAPTURED')
    assert.equal(d201.captured, true)
    assert.equal(d201.fulfillment?.fulfilled, true)
    assert.equal(fulfilledBody?.provider, 'vipps')
    assert.equal(fulfilledBody?.sku, 'VEG-TES-0006')
    assert.equal(fulfilledBody?.email, 'slowyou.net@gmail.com')
  } finally {
    globalThis.fetch = realFetch
  }
}

console.log('test-vipps: all passed')
