// vipps-worker — Independent Vipps MobilePay ePayment v1 worker (api.vegvisr.org/vipps/*).
import {
  VippsError,
  resolveConfig,
  createPayment,
  getPayment,
  capturePayment,
  cancelPayment,
  listWebhooks,
  registerWebhook,
  handleWebhook,
} from './vipps.js'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Token',
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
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

      if (path === '/vipps/webhook' && request.method === 'POST') {
        const rawBody = await request.text()
        const res = await handleWebhook(env, request, rawBody)
        console.log(JSON.stringify({ event: 'vipps_webhook', reference: res.reference, name: res.eventName, state: res.state }))
        return json(res)
      }

      if (path === '/vipps/payments' && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const res = await createPayment(env, { ...body, buyerEmail: body.buyerEmail || user.email })
        console.log(JSON.stringify({ event: 'vipps_payment_created', reference: res.reference, amountMinor: res.amountMinor, currency: res.currency, env: res.env, actor: user.email }))
        return json(res, 201)
      }

      const mStatus = /^\/vipps\/payments\/([^/]+)$/.exec(path)
      if (mStatus && request.method === 'GET') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        return json(await getPayment(env, decodeURIComponent(mStatus[1])))
      }

      const mCapture = /^\/vipps\/payments\/([^/]+)\/capture$/.exec(path)
      if (mCapture && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const res = await capturePayment(env, decodeURIComponent(mCapture[1]), body)
        console.log(JSON.stringify({ event: 'vipps_payment_captured', reference: decodeURIComponent(mCapture[1]), actor: user.email }))
        return json(res)
      }

      const mCancel = /^\/vipps\/payments\/([^/]+)\/cancel$/.exec(path)
      if (mCancel && request.method === 'POST') {
        const user = await authenticate(request, env)
        if (!user) return json({ error: 'Unauthorized — send X-API-Token.' }, 401)
        const body = await request.json().catch(() => ({}))
        const res = await cancelPayment(env, decodeURIComponent(mCancel[1]), body)
        console.log(JSON.stringify({ event: 'vipps_payment_cancelled', reference: decodeURIComponent(mCancel[1]), actor: user.email }))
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
