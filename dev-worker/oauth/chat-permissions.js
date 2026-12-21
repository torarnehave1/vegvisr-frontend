/**
 * chat-permissions.js — extra permissions a person gives the VEGR.AI chat itself (2026-12-06).
 *
 * WHY: the chat reaches /mcp with the person's login token (external-token.js), and its scopes
 * mirrored the person's OAuth connections only. The box for publishing ("Make content visible to
 * people who are not signed in") sits on the consent page of such a connection — so a World
 * founder who uses nothing but the chat had no place to tick it, and set_component_option was
 * never offered to him (Heine, enkelendring.no). Architect decision A: a switch of its own under
 * Tilkoblinger in the chat.
 *
 * RULES
 * - Still an active choice by the person. Nothing is on until they turn it on, and they can turn
 *   it off again; off takes effect within the minute a login token is remembered.
 * - Only the scopes in CHAT_OPT_IN_SCOPES can be given this way. Adding one is an owner decision,
 *   exactly as adding a box to the consent page is.
 * - Only the account's own login token is accepted here: not an api_tokens token and not an OAuth
 *   access token, so a connected assistant cannot give itself the permission. No MCP tool writes
 *   this table either.
 * - It applies to every use of the login token at /mcp: the chat, and Agent-Builder's mcp_call.
 *
 * No Workers-only imports, so it runs under plain Node tests; the grant listing is injected.
 */
import { SCOPE_TEXT, OPT_IN_SCOPE_DETAIL } from './scopes.js'

/** What a person may give the chat here. Order is the order shown (all opt-in scopes from scopes.js). */
export const CHAT_OPT_IN_SCOPES = [
  'graph:publish',
  'graph:delete',
  'contacts:read',
  'chat:read',
  'chat:write',
  'user:read',
  'user:register',
]

/** The scopes this person has given the chat. A missing table or a failing read gives none. */
export async function readChatScopes(env, userId) {
  if (!userId || !env?.vegvisr_org) return []
  try {
    const r = await env.vegvisr_org.prepare('SELECT scope FROM chat_permissions WHERE user_id = ?').bind(userId).all()
    const have = new Set((r?.results || []).map((x) => x.scope))
    return CHAT_OPT_IN_SCOPES.filter((s) => have.has(s))
  } catch (e) {
    console.error('[chat-permissions] read failed, treating as none:', e.message)
    return []
  }
}

/** Turn one permission on or off for this person. Throws when the database refuses. */
export async function writeChatScope(env, userId, scope, on, now = Date.now()) {
  if (on) {
    await env.vegvisr_org
      .prepare('INSERT INTO chat_permissions (user_id, scope, granted_at) VALUES (?, ?, ?) ON CONFLICT(user_id, scope) DO NOTHING')
      .bind(userId, scope, Math.floor(now / 1000))
      .run()
  } else {
    await env.vegvisr_org.prepare('DELETE FROM chat_permissions WHERE user_id = ? AND scope = ?').bind(userId, scope).run()
  }
}

/** What the page under Tilkoblinger shows: each permission, whether it is on, and why. */
export function describeChatPermissions(chatScopes, connectionScopes) {
  return CHAT_OPT_IN_SCOPES.map((scope) => ({
    scope,
    label: SCOPE_TEXT[scope] || scope,
    detail: OPT_IN_SCOPE_DETAIL[scope] || '',
    // on: the person turned it on here. viaConnection: one of their OAuth connections already
    // carries it, so the chat has it whatever this switch says.
    on: chatScopes.includes(scope),
    viaConnection: connectionScopes.includes(scope),
    effective: chatScopes.includes(scope) || connectionScopes.includes(scope),
  }))
}

/**
 * GET/POST /chat-permissions. Returns { status, body }.
 *   GET                       → { permissions: [...] }
 *   POST { scope, on:boolean } → the same, after the change
 * deps: userForLoginToken(env, token), scopesFromConnections(userId) → string[], onChange()
 */
export async function handleChatPermissions({ method, token, body }, env, deps) {
  const user = token ? await deps.userForLoginToken(env, token) : null
  if (!user) return { status: 401, body: { error: 'Sign in to see or change what the chat may do.', code: 'UNAUTHENTICATED' } }
  if (method === 'POST') {
    const scope = String(body?.scope || '')
    if (!CHAT_OPT_IN_SCOPES.includes(scope)) {
      return { status: 400, body: { error: `"${scope}" cannot be given to the chat here. Can be: ${CHAT_OPT_IN_SCOPES.join(', ')}.`, code: 'INVALID_INPUT' } }
    }
    if (typeof body?.on !== 'boolean') {
      return { status: 400, body: { error: 'on must be true or false.', code: 'INVALID_INPUT' } }
    }
    await writeChatScope(env, user.userId, scope, body.on)
    deps.onChange?.()
  } else if (method !== 'GET') {
    return { status: 405, body: { error: 'Use GET or POST.', code: 'INVALID_INPUT' } }
  }
  let connectionScopes = []
  try {
    connectionScopes = await deps.scopesFromConnections(user.userId)
  } catch (e) {
    console.error('[chat-permissions] connection listing failed:', e.message)
  }
  const chatScopes = await readChatScopes(env, user.userId)
  return { status: 200, body: { success: true, permissions: describeChatPermissions(chatScopes, connectionScopes) } }
}
