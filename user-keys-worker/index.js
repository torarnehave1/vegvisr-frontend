/**
 * User Keys Worker - Centralized User API Key Management
 *
 * This worker is the single source of truth for user API key management.
 * It provides secure storage, retrieval, and management of user-provided
 * API keys using double-layer encryption in D1 database.
 *
 * Features:
 * - Store encrypted user API keys in D1 (scalable to millions of users)
 * - Retrieve and decrypt keys for API provider workers
 * - Manage key metadata in D1
 * - List and delete user keys
 *
 * Endpoints:
 * - PUT /user-api-keys - Store new API key
 * - GET /user-api-keys - List user's API keys metadata
 * - DELETE /user-api-keys/:provider - Delete specific key
 * - GET /health - Health check
 *
 * Auth (since 2026-11-06): the /user-api-keys routes need either a service binding (userId in the
 * request is trusted) or the user's session token in X-API-Token (userId comes from the token).
 * See resolveCaller().
 */

import { storeUserApiKey, getUserApiKey, deleteUserApiKey, listUserApiKeys } from './src/utils/secretsManager.js'
import { resolveSuperadmin, listAccess, putAccess, putAssignedKey, deleteAssignedKey, hideAssigned, isAssignedKey, myAccess, checkAccess, logKeyEvent, emailOf, getBaPoolStatus, putBaPool, deleteBaPool, ACCESS_PROVIDERS, KEY_OVER_BINDING } from './src/access.js'
import { getWhatsAppConnection, saveWhatsAppConnection, deleteWhatsAppConnection, testWhatsAppConnection, proxyWhatsApp, whatsAppMediaLink } from './src/whatsapp.js'

// CORS configuration (matches api-worker and anthropic-worker)
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-id, x-user-email, x-user-role, X-API-Token',
  'Access-Control-Max-Age': '86400'
}

/**
 * Who is calling, and for which user may they act?
 *
 * Added 2026-11-06. Until then PUT, GET and DELETE on /user-api-keys trusted the `userId` in the
 * body or query string, so anyone on the internet could write, list or delete keys for any user.
 *
 * Two callers are legitimate:
 *   1. A worker on this account over a service binding (agent-worker's env.USER_KEYS_WORKER).
 *      It addresses this worker by its BINDING NAME, a hostname that is not routable from the
 *      internet, so the signal cannot be forged (same reasoning as /mailbox-password below and
 *      dev-worker's validateAuth). That caller has already authenticated and authorized its own
 *      user — including Superadmin acting on behalf of someone — so its `userId` is trusted.
 *   2. A browser (UserDashboard) with the user's session token in X-API-Token. The user is looked
 *      up from the token (config.emailVerificationToken → config.user_id).
 *
 * Returns { ok: true, userId, viaBinding } or { ok: false, response }.
 */
async function resolveCaller(request, env, claimedUserId) {
  if (new URL(request.url).hostname === 'user-keys-worker') {
    if (!claimedUserId) return { ok: false, response: jsonResponse({ error: 'Missing userId' }, 400) }
    return { ok: true, userId: claimedUserId, viaBinding: true }
  }

  const token = (request.headers.get('X-API-Token') || '').trim()
  if (!token) {
    return { ok: false, response: jsonResponse({ error: 'Not logged in: X-API-Token header is required' }, 401) }
  }
  const row = await env.DB
    .prepare('SELECT user_id FROM config WHERE emailVerificationToken = ?1 LIMIT 1')
    .bind(token)
    .first()
  if (!row || !row.user_id) {
    return { ok: false, response: jsonResponse({ error: 'Invalid or expired session token' }, 401) }
  }
  // A `userId` the browser sends is ignored: the token decides whose keys these are. Ignoring it
  // rather than refusing a mismatch keeps the dashboard working for a user whose stored id is
  // their OAuth id, while still giving nobody access to anyone else's keys.
  return { ok: true, userId: row.user_id, viaBinding: false }
}

/**
 * Main worker handler
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      })
    }

    try {
      // Health check
      if (path === '/health' && request.method === 'GET') {
        return jsonResponse({
          status: 'healthy',
          worker: 'user-keys-worker',
          version: '1.0.0',
          timestamp: new Date().toISOString()
        })
      }

      // PUT /user-api-keys - Store new API key
      if (path === '/user-api-keys' && request.method === 'PUT') {
        const body = await request.json()
        const { provider, apiKey, metadata } = body

        const caller = await resolveCaller(request, env, body.userId)
        if (!caller.ok) return caller.response
        const userId = caller.userId

        // Validation
        if (!provider) {
          return jsonResponse({ error: 'Missing provider' }, 400)
        }
        if (!apiKey) {
          return jsonResponse({ error: 'Missing apiKey' }, 400)
        }

        // Validate provider.
        //
        // The six names are AI providers, one key each. `imap:<address>` is a second, deliberately
        // narrower shape, added 2026-10-04: a mailbox password for sending a copy of outgoing mail
        // to the sender's own Sent folder. The address is IN the provider string because
        // UNIQUE(user_id, provider) is what keeps one row per credential, and a person can hold
        // several mailboxes.
        //
        // It is kept as a shape rather than a free string because this validation is the only
        // thing stopping arbitrary values from accumulating in the table — and worth saying
        // plainly: an IMAP password is a far more powerful credential than any of the six. Those
        // buy a model call; this one reads and writes every message in a mailbox.
        const validProviders = ['openai', 'anthropic', 'google', 'grok', 'perplexity', 'proff', 'azure', 'azure-endpoint']
        const lowered = provider.toLowerCase()
        const isMailbox = /^imap:[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lowered)
        if (!validProviders.includes(lowered) && !isMailbox) {
          return jsonResponse({
            error: `Invalid provider. Must be one of: ${validProviders.join(', ')} — or "imap:<address>" for a mailbox password.`
          }, 400)
        }
        if (lowered === 'azure-endpoint' && !/^https:\/\/[a-z0-9.-]+/i.test(String(apiKey).trim())) {
          return jsonResponse({ error: 'Azure endpoint must be an https:// URL (e.g. https://your-resource.openai.azure.com)' }, 400)
        }

        // Mailbox passwords are written only by agent-worker's set_mailbox_password, over the
        // binding. From the internet they are refused: /mailbox-password answers 409 when two
        // users hold a password for the same address, so a stray row for someone else's mailbox
        // (post@nibi.no, say) would stop that World's sent copies.
        if (isMailbox && !caller.viaBinding) {
          return jsonResponse({ error: 'Mailbox passwords can only be set through the agent (set_mailbox_password).' }, 403)
        }

        // Users may save their own key even if a Superadmin previously assigned one; doing so
        // replaces the admin-assigned key with the user's own key. Non-binding callers cannot
        // spoof an `assigned:` displayName.
        const safeMetadata = caller.viaBinding
          ? (metadata || {})
          : { ...(metadata || {}), displayName: undefined }

        // Store encrypted key in D1 (includes metadata)
        await storeUserApiKey(env, userId, provider, apiKey, safeMetadata)
        if (!isMailbox) {
          await logKeyEvent(env, userId, lowered, 'user_saved', caller.viaBinding ? 'agent-worker' : await emailOf(env, userId))
        }

        return jsonResponse({
          success: true,
          message: 'API key stored successfully',
          provider
        })
      }

      // GET /user-api-keys - List user's API keys (metadata only)
      if (path === '/user-api-keys' && request.method === 'GET') {
        const caller = await resolveCaller(request, env, url.searchParams.get('userId'))
        if (!caller.ok) return caller.response
        const userId = caller.userId

        // Get keys from D1. A key a Superadmin assigned to this user (Access panel) is not shown
        // to the user themselves — only to the binding callers and the panel.
        const all = await listUserApiKeys(env, userId)
        const keys = caller.viaBinding ? all : hideAssigned(all)

        return jsonResponse({
          userId,
          keys,
          count: keys.length
        })
      }

      // GET /mailbox-password?address=... - the ONLY route that returns a decrypted secret.
      //
      // Added 2026-10-04 so dev-worker can file a sent copy over IMAP. Deliberately narrow on two
      // axes, because the first attempt was to copy the decryption into dev-worker and give it the
      // master key — which would have let the MCP server decrypt every row in this table, when it
      // needs one mailbox password.
      //
      //   1. Service bindings only. A binding addresses this worker by its BINDING NAME, and that
      //      hostname is not routable from the internet — Cloudflare only delivers public requests
      //      on this worker's own routes, which always carry the public hostname. The signal
      //      cannot be forged from outside. (Same reasoning as dev-worker's validateAuth.)
      //   2. `imap:` providers only. An OpenAI or Anthropic key is not reachable here at any price.
      if (path === '/mailbox-password' && request.method === 'GET') {
        if (new URL(request.url).hostname !== 'user-keys-worker') {
          return jsonResponse({ error: 'This route is reachable only over a service binding.' }, 403)
        }
        const address = (url.searchParams.get('address') || '').trim().toLowerCase()
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
          return jsonResponse({ error: 'address must be a mailbox address' }, 400)
        }
        const provider = `imap:${address}`

        // The table is UNIQUE(user_id, provider), so two people could each hold a password for the
        // same mailbox. Refuse rather than guess which one the caller meant.
        const rows = await env.DB
          .prepare('SELECT user_id, key_name FROM user_api_keys WHERE provider = ?1 AND enabled = 1')
          .bind(provider)
          .all()
        const found = rows.results || []
        if (found.length === 0) return jsonResponse({ error: `No mailbox password stored for ${address}` }, 404)
        if (found.length > 1) {
          return jsonResponse({ error: `${found.length} users hold a password for ${address}; pass userId to disambiguate` }, 409)
        }

        const password = await getUserApiKey(env, found[0].user_id, provider)
        // keyName is returned raw; the caller parses it, so the host:port[:folder] format is
        // understood in exactly one place rather than two that can drift.
        const [hostname, port] = String(found[0].key_name || '').split(':')
        return jsonResponse({
          success: true,
          address,
          password,
          keyName: found[0].key_name || null,
          hostname: hostname || null,
          port: Number(port) || 993,
        })
      }

      // DELETE /user-api-keys/:provider - Delete specific API key
      if (path.startsWith('/user-api-keys/') && request.method === 'DELETE') {
        const provider = decodeURIComponent(path.split('/')[2] || '')

        const caller = await resolveCaller(request, env, url.searchParams.get('userId'))
        if (!caller.ok) return caller.response
        const userId = caller.userId

        if (!provider) {
          return jsonResponse({ error: 'Missing provider' }, 400)
        }

        if (!caller.viaBinding && await isAssignedKey(env, userId, provider)) {
          return jsonResponse({ error: 'This key was set by the administrator and cannot be deleted here.' }, 403)
        }

        // Delete from D1
        await deleteUserApiKey(env, userId, provider)
        if (!provider.toLowerCase().startsWith('imap:')) {
          await logKeyEvent(env, userId, provider, 'user_deleted', caller.viaBinding ? 'agent-worker' : await emailOf(env, userId))
        }

        return jsonResponse({
          success: true,
          message: 'API key deleted successfully',
          provider
        })
      }

      // GET /access/me — any signed-in user: own grants and keys ("My keys" in vegr.ai).
      if (path === '/access/me' && request.method === 'GET') {
        const caller = await resolveCaller(request, env, null)
        if (!caller.ok) return caller.response
        if (caller.viaBinding) return jsonResponse({ error: 'Use X-API-Token' }, 400)
        return jsonResponse(await myAccess(env, caller.userId))
      }

      // GET /access/check — binding only (agent-worker): may this user use this provider, and with which key?
      if (path === '/access/check' && request.method === 'GET') {
        if (new URL(request.url).hostname !== 'user-keys-worker') {
          return jsonResponse({ error: 'This route is reachable only over a service binding.' }, 403)
        }
        const userId = (url.searchParams.get('userId') || '').trim()
        const provider = (url.searchParams.get('provider') || '').trim().toLowerCase()
        if (!userId || (!ACCESS_PROVIDERS.includes(provider) && !KEY_OVER_BINDING.has(provider))) return jsonResponse({ error: 'userId and a known provider are required' }, 400)
        return jsonResponse(await checkAccess(env, userId, provider))
      }

      // Access panel (vegr.ai), Superadmin only — see src/access.js.
      //   GET    /admin/access                          users, grants, key dates, baPool
      //   PUT    /admin/access                          { userId, provider, dailyLimitUsd }
      //   PUT    /admin/user-api-keys                   { userId, provider, apiKey }
      //   DELETE /admin/user-api-keys/:provider?userId=
      //   GET/PUT/DELETE /admin/ba-pool                 dedicated Claude key + daily limit for #NIBI #IIBA #EFBAP
      if (path === '/admin/access' || path === '/admin/ba-pool' || path.startsWith('/admin/user-api-keys')) {
        const admin = await resolveSuperadmin(request, env, jsonResponse)
        if (!admin.ok) return admin.response
        if (path === '/admin/access' && request.method === 'GET') return jsonResponse(await listAccess(env))
        if (path === '/admin/access' && request.method === 'PUT') {
          const r = await putAccess(env, admin, await request.json())
          return jsonResponse(r.body, r.status)
        }
        if (path === '/admin/ba-pool' && request.method === 'GET') {
          return jsonResponse({ success: true, baPool: await getBaPoolStatus(env) })
        }
        if (path === '/admin/ba-pool' && request.method === 'PUT') {
          const r = await putBaPool(env, admin, await request.json().catch(() => ({})))
          return jsonResponse(r.body, r.status)
        }
        if (path === '/admin/ba-pool' && request.method === 'DELETE') {
          const r = await deleteBaPool(env, admin)
          return jsonResponse(r.body, r.status)
        }
        if (path === '/admin/user-api-keys' && request.method === 'PUT') {
          const r = await putAssignedKey(env, admin, await request.json())
          return jsonResponse(r.body, r.status)
        }
        if (path.startsWith('/admin/user-api-keys/') && request.method === 'DELETE') {
          const provider = decodeURIComponent(path.split('/')[3] || '').toLowerCase()
          const r = await deleteAssignedKey(env, admin, (url.searchParams.get('userId') || '').trim(), provider)
          return jsonResponse(r.body, r.status)
        }
      }

      // GET/PUT/DELETE /whatsapp/* — per-user local WhatsApp bridge connection & proxy.
      if (path.startsWith('/whatsapp/')) {
        const caller = await resolveCaller(request, env, url.searchParams.get('userId'))
        if (!caller.ok) return caller.response
        if (path === '/whatsapp/connection' && request.method === 'GET') {
          return jsonResponse(await getWhatsAppConnection(env, caller.userId))
        }
        if (path === '/whatsapp/connection' && request.method === 'PUT') {
          const r = await saveWhatsAppConnection(env, caller.userId, await request.json().catch(() => ({})))
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/connection' && request.method === 'DELETE') {
          const r = await deleteWhatsAppConnection(env, caller.userId)
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/test' && request.method === 'POST') {
          const r = await testWhatsAppConnection(env, caller.userId)
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/chats' && request.method === 'GET') {
          const r = await proxyWhatsApp(env, caller.userId, 'GET', `/chats${url.search}`)
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/contacts' && request.method === 'GET') {
          const r = await proxyWhatsApp(env, caller.userId, 'GET', `/contacts${url.search}`)
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/messages' && request.method === 'GET') {
          const r = await proxyWhatsApp(env, caller.userId, 'GET', `/messages${url.search}`)
          // Turn the bridge's signed media paths (audio, image, video) into full URLs on the user's bridge address.
          if (r.status === 200 && Array.isArray(r.body?.messages)) {
            const conn = await getWhatsAppConnection(env, caller.userId)
            if (conn.bridgeUrl) {
              r.body.messages = r.body.messages.map((m) => {
                let out = m
                for (const k of ['audio', 'image', 'video']) {
                  if (out[k]?.path) out = { ...out, [k]: { ...out[k], url: `${conn.bridgeUrl}${out[k].path}` } }
                }
                return out
              })
            }
          }
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/media-link' && request.method === 'POST') {
          const b = await request.json().catch(() => ({}))
          const r = await whatsAppMediaLink(env, caller.userId, String(b.messageId || ''))
          return jsonResponse(r.body, r.status)
        }
        if (path === '/whatsapp/send' && request.method === 'POST') {
          const r = await proxyWhatsApp(env, caller.userId, 'POST', '/send', await request.json().catch(() => ({})))
          return jsonResponse(r.body, r.status)
        }
      }

      // 404 - Route not found
      return jsonResponse({
        error: 'Not Found',
        path,
        method: request.method,
        availableEndpoints: [
          'PUT /user-api-keys',
          'GET /user-api-keys?userId=xxx',
          'DELETE /user-api-keys/:provider?userId=xxx',
          'GET /health'
        ]
      }, 404)

    } catch (error) {
      console.error('Worker error:', error)
      return jsonResponse({
        error: 'Internal Server Error',
        message: error.message
      }, 500)
    }
  }
}

/**
 * Helper: Create JSON response with CORS headers
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS
    }
  })
}
