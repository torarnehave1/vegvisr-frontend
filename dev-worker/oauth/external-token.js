/**
 * external-token.js — the account's own login token (emailVerificationToken) accepted at /mcp.
 *
 * WHY: Agent-Builder's mcp_call reaches this server on behalf of whoever is signed in there —
 * including a System Owner using "Login as" — so a World Founder's experience of the MCP tools
 * can be reproduced without them (Stine, 2026-10-17). Agent-Builder cannot run the browser
 * OAuth dance a desktop client runs, but it does hold the signed-in user's login token.
 *
 * NOT MCP-CONFORMANT, deliberately: the MCP profile wants only tokens this server issued. This is
 * the provider's documented compatibility hook (resolveExternalToken), and it runs only after the
 * internal token lookup has failed. The token proves no more here than it already does on every
 * REST route of this worker.
 *
 * SCOPES MIRROR THE USER'S OWN CONNECTIONS (decided 2026-10-17): the union of the scopes on every
 * grant the user has made to this server, so a test through Agent-Builder can do exactly what the
 * user's own Claude can — no more. No grant at all: CONNECT_SCOPES, what a new connection gets.
 *
 * PLUS WHAT THE PERSON GAVE THE CHAT ITSELF (2026-12-06, chat-permissions.js): a person who uses
 * only the chat has no connection whose consent page they could tick a box on. What they turned
 * on under Tilkoblinger in the chat is added to the scopes above — their own choice, as a box on
 * the consent page is.
 *
 * No Workers-only imports, so it runs under plain Node tests; the grant listing is injected.
 */
import { CONNECT_SCOPES, KNOWN_SCOPES } from './scopes.js'
import { readChatScopes } from './chat-permissions.js'

/** Who a login token belongs to, or null. The same lookup /authorize uses for its session cookie. */
export async function userForLoginToken(env, token) {
  if (!token || !env?.vegvisr_org) return null
  const row = await env.vegvisr_org
    .prepare('SELECT user_id, email, Role FROM config WHERE emailVerificationToken = ? LIMIT 1')
    .bind(token)
    .first()
  if (!row) return null
  return { userId: row.user_id || row.email, email: row.email, role: row.Role || 'User' }
}

/**
 * The union of scopes on the user's live grants for this resource. Unknown strings are dropped,
 * an expired grant counts for nothing, and a grant bound to another resource is ignored.
 */
export async function scopesFromGrants(listUserGrants, userId, resource, now = Math.floor(Date.now() / 1000)) {
  const found = new Set()
  let cursor
  let pages = 0
  do {
    const page = await listUserGrants(userId, { limit: 1000, cursor })
    for (const g of page?.items || []) {
      if (g.expiresAt && g.expiresAt < now) continue
      const res = Array.isArray(g.resource) ? g.resource : g.resource ? [g.resource] : null
      if (res && !res.includes(resource)) continue
      for (const s of g.scope || []) if (KNOWN_SCOPES.includes(s)) found.add(s)
    }
    cursor = page?.cursor
    pages += 1
  } while (cursor && pages < 10)
  return found.size ? KNOWN_SCOPES.filter((s) => found.has(s)) : [...CONNECT_SCOPES]
}

/**
 * The resolveExternalToken callback. Returns { props, audience } or null (a plain 401).
 * props.scopes carries the scopes, because the provider hands an external token an empty
 * ctx.auth.scope; mcpHandler moves them across.
 */
// Who a login token belongs to, kept a minute in this isolate (2026-11-15). Each MCP request
// otherwise paid a D1 lookup plus a grant listing (~0.15 s) before any tool ran. A minute is the
// same window the node-type registry is cached for; a token's owner does not change, and a change
// of grants shows up within that minute. Only successful lookups are kept.
const LOGIN_TOKEN_TTL_MS = 60_000
const loginTokenCache = new Map()
export function clearLoginTokenCache() { loginTokenCache.clear() }

export async function resolveLoginToken({ token, env }, { resource, listUserGrants }, now = Date.now()) {
  // An internal token has the shape userId:grantId:secret and was already tried by the provider.
  if (!token || token.split(':').length === 3) return null
  const key = `${resource}|${token}`
  const hit = loginTokenCache.get(key)
  if (hit && now - hit.at < LOGIN_TOKEN_TTL_MS) return hit.value
  const value = await resolveLoginTokenUncached({ token, env }, { resource, listUserGrants })
  if (value) {
    if (loginTokenCache.size > 500) loginTokenCache.clear()
    loginTokenCache.set(key, { at: now, value })
  }
  return value
}

async function resolveLoginTokenUncached({ token, env }, { resource, listUserGrants }) {
  let user
  try {
    user = await userForLoginToken(env, token)
  } catch (e) {
    console.error('[MCP] login-token lookup failed:', e.message)
    return null
  }
  if (!user) return null
  // Both reads at once: this runs before any tool does. Neither throws — a failing grant listing
  // gives the connect scopes, a failing chat-permission read gives none, so a hiccup can only
  // take a permission away.
  let [scopes, fromChat] = await Promise.all([
    scopesFromGrants(listUserGrants, user.userId, resource).catch((e) => {
      console.error('[MCP] grant listing failed, using connect scopes:', e.message)
      return [...CONNECT_SCOPES]
    }),
    readChatScopes(env, user.userId),
  ])
  if (fromChat.length) scopes = KNOWN_SCOPES.filter((s) => scopes.includes(s) || fromChat.includes(s))
  return {
    props: { userId: user.userId, email: user.email, role: user.role, authMethod: 'login-token', scopes },
    audience: resource,
  }
}
