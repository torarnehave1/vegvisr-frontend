// vipps-worker — Independent Vipps MobilePay ePayment v1 worker (api.vegvisr.org/vipps/*).
import {
  VippsError,
  resolveConfig,
  derivePaymentState,
  safeBackUrl,
  createPayment,
  listProducts,
  upsertProduct,
  createProductCheckout,
  getPayment,
  getStoredPaymentMeta,
  capturePayment,
  cancelPayment,
  forceApprovePayment,
  listWebhooks,
  registerWebhook,
  handleWebhook,
} from './vipps.js'

import {
  listPaymentConnections,
  saveVippsConnection,
  saveStripeConnection,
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
  fulfillWorldCommerce,
  resolveWorldCommerceOrigin,
  listStripePayments,
} from './stripe.js'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Token',
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  })
}

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

function renderReturnPage({ reference, state, amountMinor, currency, description, envName, error, backUrl }) {
  const okStates = new Set(['AUTHORIZED', 'CAPTURED'])
  const pendingStates = new Set(['CREATED'])
  const isOk = okStates.has(state)
  const isPending = pendingStates.has(state)
  const badgeColor = isOk ? '#15803d' : isPending ? '#b45309' : '#b91c1c'
  const badgeBg = isOk ? '#dcfce7' : isPending ? '#fef3c7' : '#fee2e2'
  const heading = error
    ? 'Kunne ikke hente betalingsstatus'
    : state === 'CAPTURED'
      ? 'Betaling fullført'
      : state === 'AUTHORIZED'
        ? 'Betaling godkjent'
        : isPending
          ? 'Venter på bekreftelse fra Vipps …'
          : state === 'ABORTED' || state === 'CANCELLED'
            ? 'Betaling avbrutt'
            : `Betalingsstatus: ${state || 'Ukjent'}`
  const amountText =
    amountMinor != null && Number.isFinite(Number(amountMinor))
      ? `${(Number(amountMinor) / 100).toFixed(2).replace('.', ',')} ${esc(currency || 'NOK')}`
      : ''
  const refreshMeta = isPending && reference ? '<meta http-equiv="refresh" content="3" />' : ''
  const validBack = safeBackUrl(backUrl)
  const backHref = validBack || 'https://vegr.ai'
  const backHost = validBack ? new URL(validBack).hostname.replace(/^www\./i, '') : ''
  const backLabel = validBack ? `Tilbake til ${backHost}` : 'Tilbake til VEGR.AI'
  const html = `<!doctype html>
<html lang="no">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  ${refreshMeta}
  <title>${esc(heading)}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#faf8f5;color:#1f2937;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    .card{width:100%;max-width:440px;background:#fff;border:1px solid #e5e2dc;border-radius:16px;padding:28px;box-shadow:0 8px 28px rgba(0,0,0,.05)}
    .badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;color:${badgeColor};background:${badgeBg};margin-bottom:12px}
    h1{margin:0 0 8px;font-size:22px;line-height:1.25}
    p{margin:0 0 16px;color:#4b5563;line-height:1.5;font-size:15px}
    dl{margin:16px 0 22px;padding:14px 16px;background:#faf8f5;border-radius:10px;border:1px solid #ece8e1;font-size:13px}
    dt{color:#6b7280;margin-top:8px} dt:first-child{margin-top:0}
    dd{margin:2px 0 0;font-weight:600;color:#111827;word-break:break-all}
    .btn{display:inline-block;padding:10px 18px;border-radius:999px;background:#881337;color:#fff;text-decoration:none;font-weight:600;font-size:14px}
    .btn:hover{opacity:.92}
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">${esc(state || (error ? 'FEIL' : 'UKJENT'))}${envName === 'test' ? ' · TEST' : ''}</span>
    <h1>${esc(heading)}</h1>
    <p>${error ? esc(error) : isOk ? 'Takk! Betalingen din er registrert.' : isPending ? 'Siden oppdateres automatisk hvert 3. sekund.' : 'Du kan lukke denne siden eller prøve på nytt.'}</p>
    ${
      reference || amountText || description
        ? `<dl>
      ${description ? `<dt>Beskrivelse</dt><dd>${esc(description)}</dd>` : ''}
      ${amountText ? `<dt>Beløp</dt><dd>${amountText}</dd>` : ''}
      ${reference ? `<dt>Referanse</dt><dd>${esc(reference)}</dd>` : ''}
    </dl>`
        : ''
    }
    <a class="btn" href="${esc(backHref)}">${esc(backLabel)}</a>
  </main>
</body>
</html>`
  return new Response(html, {
    status: error ? 400 : 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

async function authenticate(request, env) {
  const hdrToken = (request.headers.get('X-API-Token') || '').trim()
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
  const token = hdrToken || bearer
  if (!token || !env.vegvisr_org) return null
  const row = await env.vegvisr_org
    .prepare('SELECT email, user_id, Role AS role FROM config WHERE emailVerificationToken = ? LIMIT 1')
    .bind(token)
    .first()
  if (!row?.email) return null
  return { email: row.email, userId: row.user_id, role: row.role || 'User' }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    const url = new URL(request.url)
    const path = url.pathname.replace(/\/+$/, '') || '/'

    try {
      if (path === '/vipps/health' && request.method === 'GET') {
        const cfg = resolveConfig(env)
        return json({
          ok: true,
          worker: 'vipps-worker',
          env: cfg.vippsEnv,
          apiBase: cfg.apiBase,
          configured: {
            clientId: Boolean(cfg.clientId),
            clientSecret: Boolean(cfg.clientSecret),
            subscriptionKey: Boolean(cfg.subscriptionKey),
            msn: Boolean(cfg.msn),
            webhookSecret: Boolean(env.VIPPS_WEBHOOK_SECRET),
          },
        })
      }

      if (path === '/vipps/return' && request.method === 'GET') {
        const cfg = resolveConfig(env)
        const ref = (url.searchParams.get('reference') || '').trim()
        if (!ref) {
          return renderReturnPage({
            reference: '',
            state: 'OK',
            envName: cfg.vippsEnv,
            description: 'Vipps-retur mottatt (ingen referanse i lenken).',
          })
        }
        try {
          const meta = await getStoredPaymentMeta(env, ref).catch(() => null)
          const effEnv = meta?.worldId ? await resolveVippsEnvForWorld(env, meta.worldId) : env
          const effCfg = resolveConfig(effEnv)
          const data = await getPayment(effEnv, ref)
          const state = derivePaymentState(data)
          // Idempotent fulfillment on return for both custom booklets and regular SKUs (also handled on webhook)
          if ((state === 'AUTHORIZED' || state === 'CAPTURED') && meta?.worldId && meta?.buyerEmail) {
            const rawProdId = String(meta?.productId || '').trim()
            if (/^bk_[a-zA-Z0-9_-]+$/.test(rawProdId)) {
              try {
                const f = await fulfillWorldCommerce(env, {
                  worldId: meta.worldId,
                  email: meta.buyerEmail,
                  bookletId: rawProdId,
                  provider: 'vipps',
                  providerRef: ref,
                  amountMinor: data?.amount?.value ?? meta.amountMinor ?? null,
                  currency: data?.amount?.currency || meta.currency || 'nok',
                })
                console.log(JSON.stringify({ event: 'vipps_return_booklet_fulfill', reference: ref, bookletId: rawProdId, ...f }))
              } catch (fErr) {
                console.error(JSON.stringify({ event: 'vipps_return_booklet_fulfill_error', reference: ref, error: fErr?.message }))
              }
            } else {
              const skus = rawProdId.split(',').map((s) => s.trim()).filter((s) => /^[A-Z]{2,6}-[A-Z]{2,5}-\d{4}$/.test(s))
              for (const sku of skus) {
                try {
                  const f = await fulfillWorldCommerce(env, {
                    worldId: meta.worldId,
                    email: meta.buyerEmail,
                    sku,
                    provider: 'vipps',
                    providerRef: skus.length > 1 ? `${ref}:${sku}` : ref,
                    amountMinor: skus.length === 1 ? (data?.amount?.value ?? meta.amountMinor ?? null) : null,
                    currency: data?.amount?.currency || meta.currency || 'nok',
                  })
                  console.log(JSON.stringify({ event: 'vipps_return_commerce_fulfill', reference: ref, sku, ...f }))
                } catch (fErr) {
                  console.error(JSON.stringify({ event: 'vipps_return_commerce_fulfill_error', reference: ref, sku, error: fErr?.message }))
                }
              }
            }
          }
          return renderReturnPage({
            reference: data?.reference || ref,
            state,
            amountMinor: data?.amount?.value,
            currency: data?.amount?.currency,
            description: data?.paymentDescription,
            envName: effCfg.vippsEnv,
            backUrl: meta?.backUrl || (meta?.worldId ? `https://${meta.worldId}` : null),
          })
        } catch (err) {
          const meta = await getStoredPaymentMeta(env, ref).catch(() => null)
          return renderReturnPage({
            reference: ref,
            state: 'ERROR',
            envName: cfg.vippsEnv,
            error: err?.message || 'Kunne ikke verifisere betalingen.',
            backUrl: meta?.backUrl || (meta?.worldId ? `https://${meta.worldId}` : null),
          })
        }
      }

      if (path === '/vipps/webhook' && request.method === 'POST') {
        const rawBody = await request.text()
        const res = await handleWebhook(env, request, rawBody)
        console.log(JSON.stringify({ event: 'vipps_webhook', reference: res.reference, name: res.eventName, state: res.state }))
        if ((res.state === 'AUTHORIZED' || res.state === 'CAPTURED') && res.reference) {
          try {
            const meta = await getStoredPaymentMeta(env, res.reference).catch(() => null)
            const rawProdId = String(meta?.productId || '').trim()
            if (meta?.worldId && /^bk_[a-zA-Z0-9_-]+$/.test(rawProdId) && meta?.buyerEmail) {
              const f = await fulfillWorldCommerce(env, {
                worldId: meta.worldId,
                email: meta.buyerEmail,
                bookletId: rawProdId,
                provider: 'vipps',
                providerRef: res.reference,
                amountMinor: meta.amountMinor ?? null,
                currency: meta.currency || 'nok',
              })
              console.log(JSON.stringify({ event: 'vipps_commerce_booklet_fulfill', reference: res.reference, bookletId: rawProdId, ...f }))
            } else {
              const skus = rawProdId.split(',').map((s) => s.trim()).filter((s) => /^[A-Z]{2,6}-[A-Z]{2,5}-\d{4}$/.test(s))
              if (meta?.worldId && skus.length > 0 && meta?.buyerEmail) {
                for (const sku of skus) {
                  const f = await fulfillWorldCommerce(env, {
                    worldId: meta.worldId,
                    email: meta.buyerEmail,
                    sku,
                    provider: 'vipps',
                    providerRef: skus.length > 1 ? `${res.reference}:${sku}` : res.reference,
                    amountMinor: skus.length === 1 ? (meta.amountMinor ?? null) : null,
                    currency: meta.currency || 'nok',
                  })
                  console.log(JSON.stringify({ event: 'vipps_commerce_fulfill', reference: res.reference, sku, ...f }))
                }
              }
            }
          } catch (err) {
            console.error(JSON.stringify({ event: 'vipps_commerce_fulfill_error', reference: res.reference, error: err?.message }))
          }
        }
        return json(res)
      }

      // ── Per-World / per-founder payment connections (Vipps & Stripe) ──
      if (path === '/vipps/connections' && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const data = await listPaymentConnections(env, user)
        const cfg = resolveConfig(env)
        return json({
          ok: true,
          ...data,
          ...(String(user.role).toLowerCase() === 'superadmin'
            ? { platformDefault: { vipps: { configured: Boolean(cfg.clientId && cfg.msn), mode: cfg.vippsEnv, msn: cfg.msn } } }
            : {}),
        })
      }

      if (path === '/vipps/connections/vipps' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const connection = await saveVippsConnection(env, user, body)
        console.log(JSON.stringify({ event: 'payment_connection_saved', provider: 'vipps', worldId: connection.worldId, mode: connection.mode, actor: user.email }))
        return json({ ok: true, connection }, 201)
      }

      if (path === '/vipps/connections/stripe' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const connection = await saveStripeConnection(env, user, body)
        console.log(JSON.stringify({ event: 'payment_connection_saved', provider: 'stripe', worldId: connection.worldId, mode: connection.mode, actor: user.email }))
        return json({ ok: true, connection }, 201)
      }

      const mConnTest = /^\/vipps\/connections\/(vipps|stripe)\/test$/.exec(path)
      if (mConnTest && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const res = await testStoredConnection(env, user, mConnTest[1], body.worldId || '', body.mode || '')
        return json(res)
      }

      const mConnDel = /^\/vipps\/connections\/(vipps|stripe)(?:\/disconnect)?$/.exec(path)
      if (mConnDel && (request.method === 'DELETE' || request.method === 'POST')) {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {}
        const worldId = body.worldId ?? url.searchParams.get('worldId') ?? ''
        const mode = body.mode ?? url.searchParams.get('mode') ?? ''
        const res = await deletePaymentConnection(env, user, mConnDel[1], worldId, mode)
        console.log(JSON.stringify({ event: 'payment_connection_deleted', provider: mConnDel[1], worldId: res.worldId, mode: res.mode || null, actor: user.email }))
        return json(res)
      }

      // ── Per-World Stripe Products, Checkout & Payments ──
      if (path === '/vipps/stripe/products' && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const worldId = url.searchParams.get('worldId') || ''
        const mode = url.searchParams.get('mode') || ''
        const limit = url.searchParams.get('limit') || '25'
        return json({ ok: true, ...(await listStripeProducts(env, user, { worldId, mode, limit })) })
      }

      if (path === '/vipps/stripe/products' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const product = await createStripeProduct(env, user, body)
        console.log(JSON.stringify({ event: 'stripe_product_created', id: product.id, priceId: product.priceId, worldId: product.worldId, mode: product.mode, actor: user.email }))
        return json({ ok: true, product }, 201)
      }

      if (path === '/vipps/stripe/checkout' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const backUrl = body.backUrl || request.headers.get('Referer') || request.headers.get('Origin') || ''
        const session = await createStripeCheckoutSession(env, { ...body, backUrl })
        console.log(JSON.stringify({ event: 'stripe_checkout_created', sessionId: session.sessionId, worldId: session.worldId, mode: session.mode, sku: session.sku }))
        return json({ ok: true, ...session }, 201)
      }

      if (path === '/vipps/stripe/verify' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const result = await verifyAndFulfillStripeSession(env, body)
        console.log(JSON.stringify({ event: 'stripe_session_verified', sessionId: result.sessionId, paid: result.paid, sku: result.sku, fulfilled: Boolean(result.fulfillment?.fulfilled) }))
        return json({ ok: true, ...result })
      }

      if (path === '/vipps/test-buy' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const worldId = String(body.worldId || '').trim().toLowerCase()
        const sku = String(body.sku || '').trim()
        const email = String(body.email || body.buyerEmail || '').trim().toLowerCase()
        const amountMinor = Math.round(Number(body.amountMinor))
        const currency = String(body.currency || 'NOK').trim().toUpperCase()
        const name = String(body.name || sku).trim().slice(0, 100)
        const phoneNumber = String(body.phoneNumber || '').trim()
        if (!worldId) return json({ error: 'worldId is required.' }, 400)
        if (!sku) return json({ error: 'sku is required.' }, 400)
        if (!email || !email.includes('@')) return json({ error: 'Valid buyer email is required.' }, 400)
        if (!Number.isFinite(amountMinor) || amountMinor <= 0) return json({ error: 'Positive amountMinor is required.' }, 400)

        const callerEmail = String(user.email || '').trim().toLowerCase()
        const isSuper = String(user.role || '').toLowerCase() === 'superadmin' || callerEmail === 'torarnehave@gmail.com'
        if (!isSuper && env.vegvisr_org) {
          const wfRows = (await env.vegvisr_org
            .prepare('SELECT founder_email, account_holder_email FROM world_founders WHERE LOWER(domain) = ?1')
            .bind(worldId)
            .all()
            .catch(() => ({ results: [] }))).results || []
          const owners = wfRows.flatMap((r) => [r.founder_email, r.account_holder_email]).filter(Boolean).map((e) => String(e).trim().toLowerCase())
          const connOwner = await env.vegvisr_org
            .prepare("SELECT owner_email FROM payment_connections WHERE provider = 'vipps' AND world_id = ?1 AND lower(owner_email) = ?2 LIMIT 1")
            .bind(worldId, callerEmail)
            .first()
            .catch(() => null)
          if (!owners.includes(callerEmail) && !connOwner) {
            return json({ error: `Forbidden: only the owner of ${worldId} or Superadmin may run Vipps test-buy.` }, 403)
          }
        }

        const effEnv = await resolveVippsEnvForWorld(env, worldId, { mode: 'test' })
        const effCfg = resolveConfig(effEnv)
        if (effCfg.vippsEnv !== 'test' || !effCfg.apiBase.includes('apitest')) {
          return json({ error: 'Vipps test-buy requires a Vipps Test (Merchant Test) connection.' }, 400)
        }

        const backUrl = body.backUrl || `https://commerce.${worldId}/p/${encodeURIComponent(sku)}`
        const created = await createPayment(effEnv, {
          amountMinor,
          currency,
          description: `Testkjøp: ${name} (${sku})`,
          productId: sku,
          worldId,
          buyerEmail: email,
          backUrl,
          ...(phoneNumber ? { customerPhoneNumber: phoneNumber } : {}),
        })

        let token = null
        try {
          if (created.redirectUrl) token = new URL(created.redirectUrl).searchParams.get('token')
        } catch {}

        if (!phoneNumber) {
          return json(
            {
              ok: false,
              needsAppApproval: true,
              mode: 'test',
              provider: 'vipps',
              worldId,
              sku,
              email,
              reference: created.reference,
              redirectUrl: created.redirectUrl,
              error: 'No Vipps test phoneNumber provided — open redirectUrl to approve in the Vipps Test app, or pass phoneNumber for automatic force-approve.',
            },
            409,
          )
        }

        try {
          await forceApprovePayment(effEnv, created.reference, { phoneNumber, token })
        } catch (faErr) {
          console.error(JSON.stringify({ event: 'vipps_test_buy_force_approve_failed', worldId, sku, reference: created.reference, error: faErr?.message }))
          return json(
            {
              ok: false,
              needsAppApproval: true,
              mode: 'test',
              provider: 'vipps',
              worldId,
              sku,
              email,
              reference: created.reference,
              redirectUrl: created.redirectUrl,
              error: faErr?.message || 'Vipps force-approve failed (test user must approve at least one payment in the Vipps Test app first).',
              ...(faErr?.details ? { details: faErr.details } : {}),
            },
            409,
          )
        }

        let state = 'CREATED'
        let paymentData = null
        for (let attempt = 0; attempt < 4; attempt++) {
          paymentData = await getPayment(effEnv, created.reference)
          state = derivePaymentState(paymentData)
          if (state === 'AUTHORIZED' || state === 'CAPTURED') break
          await new Promise((r) => setTimeout(r, 400))
        }
        if (state !== 'AUTHORIZED' && state !== 'CAPTURED') {
          return json(
            {
              ok: false,
              mode: 'test',
              provider: 'vipps',
              worldId,
              sku,
              email,
              reference: created.reference,
              redirectUrl: created.redirectUrl,
              state,
              error: `Vipps payment did not reach AUTHORIZED state after force-approve (state: ${state}).`,
            },
            502,
          )
        }

        let captured = false
        if (state === 'AUTHORIZED') {
          try {
            await capturePayment(effEnv, created.reference, { amountMinor, currency })
            captured = true
            state = 'CAPTURED'
          } catch (capErr) {
            console.error(JSON.stringify({ event: 'vipps_test_buy_capture_warn', reference: created.reference, error: capErr?.message }))
          }
        }

        const fulfillment = await fulfillWorldCommerce(env, {
          worldId,
          email,
          sku,
          provider: 'vipps',
          providerRef: created.reference,
          amountMinor,
          currency: currency.toLowerCase(),
        })
        console.log(JSON.stringify({ event: 'vipps_test_buy', reference: created.reference, worldId, sku, email, state, captured, fulfilled: Boolean(fulfillment?.fulfilled), actor: user.email }))
        return json(
          {
            ok: true,
            mode: 'test',
            provider: 'vipps',
            worldId,
            sku,
            email,
            reference: created.reference,
            redirectUrl: created.redirectUrl,
            state,
            captured,
            amountMinor,
            currency,
            fulfillment,
          },
          201,
        )
      }

      if (path === '/vipps/stripe/test-buy' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const result = await createStripeTestPurchase(env, user, body)
        console.log(JSON.stringify({ event: 'stripe_test_buy', paymentIntentId: result.paymentIntentId, worldId: result.worldId, sku: result.sku, email: result.email, fulfilled: Boolean(result.fulfillment?.fulfilled), actor: user.email }))
        return json({ ok: true, ...result }, 201)
      }

      if (path === '/vipps/stripe/payments' && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const worldId = url.searchParams.get('worldId') || ''
        const mode = url.searchParams.get('mode') || ''
        const limit = url.searchParams.get('limit') || '20'
        return json({ ok: true, ...(await listStripePayments(env, user, { worldId, mode, limit })) })
      }

      if (path === '/vipps/products' && request.method === 'GET') {
        const cfg = resolveConfig(env)
        return json({ ok: true, env: cfg.vippsEnv, products: await listProducts(env) })
      }

      if (path === '/vipps/products' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const product = await upsertProduct(env, body)
        console.log(JSON.stringify({ event: 'vipps_product_upserted', id: product.id, amountMinor: product.amountMinor, actor: user.email }))
        return json({ ok: true, product }, 201)
      }

      if (path === '/vipps/checkout' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const backUrl = body.backUrl || request.headers.get('Referer') || request.headers.get('Origin') || ''
        const res = await createProductCheckout(env, { ...body, backUrl }, { resolveEnv: (w) => resolveVippsEnvForWorld(env, w) })
        console.log(JSON.stringify({ event: 'vipps_checkout_created', productId: body.productId, reference: res.reference, amountMinor: res.amountMinor, env: res.env }))
        return json(res, 201)
      }

      if (path === '/vipps/commerce-checkout' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const worldId = String(body.worldId || '').trim().toLowerCase()
        const origin = await resolveWorldCommerceOrigin(env, worldId)
        if (!origin) return json({ error: `No commerce worker configured for world "${worldId}"` }, 400)

        // Custom booklet Vipps checkout (authoritative price fetched from commerce worker)
        const bookletId = String(body.bookletId || '').trim()
        if (bookletId) {
          if (!/^bk_[a-zA-Z0-9_-]+$/.test(bookletId)) {
            return json({ error: 'Invalid bookletId format' }, 400)
          }
          const bkRes = await fetch(`${origin}/public/booklet/${encodeURIComponent(bookletId)}`)
          const bkData = await bkRes.json().catch(() => ({}))
          if (!bkRes.ok || !bkData?.booklet) {
            return json({ error: bkData?.error || `Booklet "${bookletId}" not found` }, bkRes.status || 404)
          }
          const bk = bkData.booklet
          if (!Number.isInteger(bk.amount_minor) || bk.amount_minor <= 0) {
            return json({ error: 'Booklet has no positive price' }, 400)
          }
          const backUrl = body.backUrl || request.headers.get('Referer') || request.headers.get('Origin') || `https://${worldId}/`
          const effEnv = await resolveVippsEnvForWorld(env, worldId)
          const res = await createPayment(effEnv, {
            amountMinor: bk.amount_minor,
            currency: String(bk.currency || 'NOK').toUpperCase(),
            description: String(bk.title || 'Personlig strikkehefte').slice(0, 100),
            productId: bk.id,
            worldId,
            backUrl,
            buyerEmail: body.buyerEmail ? String(body.buyerEmail).trim().toLowerCase() : undefined,
          })
          console.log(JSON.stringify({ event: 'vipps_commerce_booklet_checkout_created', worldId, bookletId: bk.id, reference: res.reference, amountMinor: bk.amount_minor }))
          return json({ ok: true, ...res, bookletId: bk.id, skus: bk.skus || [] }, 201)
        }

        const rawItems = Array.isArray(body.items) && body.items.length
          ? body.items
          : body.sku ? [{ sku: body.sku, priceLabel: body.priceLabel }] : []
        if (!rawItems.length) return json({ error: 'items (with sku) is required' }, 400)

        let totalMinor = 0
        const skus = []
        const names = []
        let currency = 'NOK'
        for (const it of rawItems) {
          const sku = String(it?.sku || '').trim()
          if (!sku) return json({ error: 'Each item must include sku' }, 400)
          const prRes = await fetch(`${origin}/public/products/${encodeURIComponent(sku)}`)
          const prData = await prRes.json().catch(() => ({}))
          if (!prRes.ok || !prData?.product) {
            return json({ error: `Product "${sku}" is not active or not found` }, 404)
          }
          const prod = prData.product
          const prices = prod.prices || []
          const chosen = it.priceLabel
            ? prices.find((p) => p.label.toLowerCase() === String(it.priceLabel).trim().toLowerCase())
            : prices[0]
          if (!chosen || !Number.isInteger(chosen.amount_minor) || chosen.amount_minor <= 0) {
            return json({ error: `No positive active price found for ${sku}` }, 400)
          }
          totalMinor += chosen.amount_minor
          skus.push(prod.sku)
          names.push(prod.name)
          currency = String(chosen.currency || 'NOK').toUpperCase()
        }

        const description = names.length === 1 ? names[0] : `${names.length} varer fra ${worldId}`
        const backUrl = body.backUrl || request.headers.get('Referer') || request.headers.get('Origin') || `https://${worldId}/`
        const effEnv = await resolveVippsEnvForWorld(env, worldId)
        const res = await createPayment(effEnv, {
          amountMinor: totalMinor,
          currency,
          description: description.slice(0, 100),
          productId: skus.join(','),
          worldId,
          backUrl,
          buyerEmail: body.buyerEmail ? String(body.buyerEmail).trim().toLowerCase() : undefined,
        })
        console.log(JSON.stringify({ event: 'vipps_commerce_checkout_created', worldId, skus, reference: res.reference, amountMinor: totalMinor }))
        return json({ ok: true, ...res, skus }, 201)
      }

      if (path === '/vipps/payments' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const backUrl = body.backUrl || request.headers.get('Referer') || request.headers.get('Origin') || ''
        const effEnv = body.worldId ? await resolveVippsEnvForWorld(env, body.worldId) : env
        const res = await createPayment(effEnv, { ...body, backUrl, buyerEmail: body.buyerEmail || user.email })
        console.log(JSON.stringify({ event: 'vipps_payment_created', reference: res.reference, amountMinor: res.amountMinor, currency: res.currency, env: res.env, actor: user.email }))
        return json(res, 201)
      }

      const mStatus = /^\/vipps\/payments\/([^/]+)$/.exec(path)
      if (mStatus && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const ref = decodeURIComponent(mStatus[1])
        const meta = await getStoredPaymentMeta(env, ref).catch(() => null)
        const effEnv = meta?.worldId ? await resolveVippsEnvForWorld(env, meta.worldId) : env
        return json(await getPayment(effEnv, ref))
      }

      const mCapture = /^\/vipps\/payments\/([^/]+)\/capture$/.exec(path)
      if (mCapture && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const ref = decodeURIComponent(mCapture[1])
        const body = await request.json().catch(() => ({}))
        const meta = await getStoredPaymentMeta(env, ref).catch(() => null)
        const effEnv = meta?.worldId ? await resolveVippsEnvForWorld(env, meta.worldId) : env
        const res = await capturePayment(effEnv, ref, body)
        console.log(JSON.stringify({ event: 'vipps_payment_captured', reference: ref, actor: user.email }))
        return json(res)
      }

      const mCancel = /^\/vipps\/payments\/([^/]+)\/cancel$/.exec(path)
      if (mCancel && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const ref = decodeURIComponent(mCancel[1])
        const body = await request.json().catch(() => ({}))
        const meta = await getStoredPaymentMeta(env, ref).catch(() => null)
        const effEnv = meta?.worldId ? await resolveVippsEnvForWorld(env, meta.worldId) : env
        const res = await cancelPayment(effEnv, ref, body)
        console.log(JSON.stringify({ event: 'vipps_payment_cancelled', reference: ref, actor: user.email }))
        return json(res)
      }

      if (path === '/vipps/webhooks' && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        if (String(user.role).toLowerCase() !== 'superadmin') return json({ error: 'Superadmin only.' }, 403)
        return json(await listWebhooks(env))
      }

      if (path === '/vipps/webhooks/register' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        if (String(user.role).toLowerCase() !== 'superadmin') return json({ error: 'Superadmin only.' }, 403)
        const body = await request.json().catch(() => ({}))
        return json(await registerWebhook(env, body), 201)
      }

      return json({ error: 'Not found', path }, 404)
    } catch (err) {
      if (err instanceof VippsError) {
        console.error(JSON.stringify({ event: 'vipps_error', code: err.code, status: err.status, message: err.message }))
        return json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, err.status)
      }
      console.error(JSON.stringify({ event: 'vipps_unexpected_error', message: err?.message || String(err) }))
      return json({ error: 'Internal server error' }, 500)
    }
  },
}
