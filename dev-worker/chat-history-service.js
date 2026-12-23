/**
 * chat-history-service.js — read-only access to the caller's own saved chats (chat-history-worker)
 * for the MCP surface: Garnet (provider "garnet"), Agent-Builder / VEGR.AI chat (provider "agent"),
 * and the other clients that keep conversations in the same store.
 *
 * Calls chat-history-worker over the CHAT_HISTORY_WORKER service binding with the authenticated
 * caller's own X-API-Token (read from D1 config, never taken from a tool argument, never logged
 * or returned — same pattern as speech-service.js / images-service.js). Only GET routes are used:
 * GET /sessions, GET /sessions/:id and GET /messages. Nothing here creates, renames or deletes.
 *
 * chat-history-worker resolves X-API-Token against config.emailVerificationToken and marks the
 * request verified. Sessions of the protected providers ("garnet", "lipi") are only listed or
 * read for a verified request from their owner, so the token is what makes Garnet chats readable
 * and what ties every query to the caller. No x-user-id / x-user-email header is sent, so an
 * unrecognised token can never fall back to an unverified identity.
 */

import { ERR, statusForCode } from './graph-service.js'

export const KNOWN_PROVIDERS = ['garnet', 'agent', 'grok', 'lipi']
export const PROTECTED_PROVIDERS = ['garnet', 'lipi']

export const LIST_MAX = 100 // chat-history-worker returns at most the 100 newest sessions
export const LIST_DEFAULT = 50
export const MESSAGES_MAX = 200 // chat-history-worker clamps ?limit to 200
export const MESSAGES_DEFAULT = 100
export const MAX_CHARS_DEFAULT = 4000
export const MAX_CHARS_CEILING = 20000

const SESSION_ID_RE = /^[A-Za-z0-9_:.\-]{1,200}$/
const PROVIDER_RE = /^[A-Za-z0-9_.\-]{1,40}$/

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

/** The caller's own Vegvisr login token, read on the server from D1 config. */
async function apiTokenFor(env, actor) {
  if (!actor?.email || !env.vegvisr_org) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken FROM config WHERE email = ? LIMIT 1')
    .bind(actor.email)
    .first()
  return row?.emailVerificationToken || null
}

async function prepare(env, actor) {
  if (!actor?.email) return { error: fail(ERR.UNAUTHENTICATED, 'No authenticated user on this request.') }
  if (!env.CHAT_HISTORY_WORKER) {
    return { error: fail(ERR.STORE_UNAVAILABLE, 'The chat history service is not bound to this worker (CHAT_HISTORY_WORKER).') }
  }
  let token
  try {
    token = await apiTokenFor(env, actor)
  } catch {
    return { error: fail(ERR.STORE_UNAVAILABLE, 'Could not look up your login token.') }
  }
  if (!token) return { error: fail(ERR.UNAUTHENTICATED, 'No Vegvisr login token is stored for your account, so your chat history cannot be read.') }
  return { token }
}

/** GET a chat-history-worker route as the caller. Returns { ok, status, data } and never echoes the token. */
async function getJson(env, token, path) {
  let res
  try {
    res = await env.CHAT_HISTORY_WORKER.fetch(`https://chat-history-worker${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-API-Token': token },
    })
  } catch {
    return { ok: false, status: 0, data: { error: 'chat-history-worker could not be reached.' } }
  }
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} }
}

function upstreamError(r, what) {
  const detail = typeof r.data?.error === 'string' ? r.data.error.slice(0, 300) : ''
  if (r.status === 404) return fail(ERR.INVALID_INPUT, `${what}: not found, or it does not belong to you.`)
  if (r.status === 401 || r.status === 403) {
    return fail(ERR.UNAUTHENTICATED, `${what}: chat history refused access (${r.status})${detail ? ': ' + detail : ''}.`)
  }
  if (r.status === 0) return fail(ERR.STORE_UNAVAILABLE, `${what}: chat-history-worker could not be reached.`)
  return fail(ERR.STORE_UNAVAILABLE, `${what}: chat history answered HTTP ${r.status}${detail ? ': ' + detail : ''}.`)
}

function clampInt(value, def, min, max) {
  const n = typeof value === 'number' ? value : parseInt(value, 10)
  if (!Number.isFinite(n)) return def
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function str(v) {
  return typeof v === 'string' ? v : v == null ? null : String(v)
}

function publicSession(s) {
  return {
    id: str(s.id),
    title: str(s.title) || 'Untitled',
    provider: str(s.provider),
    graphId: str(s.graphId),
    createdAt: str(s.createdAt),
    updatedAt: str(s.updatedAt),
  }
}

/**
 * List the caller's own chat sessions, newest first.
 * provider: a provider name ("garnet", "agent", ...), or "all"/omitted for every provider.
 * search: case-insensitive substring of the title (filtered here; the store has no search).
 */
export async function listChatHistory(env, { actor, provider, limit, search, graphId } = {}) {
  let prov = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (prov === 'all') prov = ''
  if (prov && !PROVIDER_RE.test(prov)) return fail(ERR.INVALID_INPUT, 'provider must be a short name such as "garnet", "agent", or "all".')
  if (graphId != null && (typeof graphId !== 'string' || !SESSION_ID_RE.test(graphId))) {
    return fail(ERR.INVALID_INPUT, 'graphId is not a valid id.')
  }
  const max = clampInt(limit, LIST_DEFAULT, 1, LIST_MAX)
  const needle = typeof search === 'string' ? search.trim().toLowerCase() : ''

  const p = await prepare(env, actor)
  if (p.error) return p.error

  const q = new URLSearchParams()
  if (prov) q.set('provider', prov)
  if (graphId) q.set('graphId', graphId)
  const qs = q.toString()
  const r = await getJson(env, p.token, `/sessions${qs ? '?' + qs : ''}`)
  if (!r.ok) return upstreamError(r, 'Listing chat sessions')

  let sessions = (Array.isArray(r.data.sessions) ? r.data.sessions : []).filter((s) => s && s.id).map(publicSession)
  // Defence in depth: a provider filter is also applied here, whatever the store returned.
  if (prov) sessions = sessions.filter((s) => (s.provider || '').toLowerCase() === prov)
  const fetched = sessions.length
  if (needle) sessions = sessions.filter((s) => (s.title || '').toLowerCase().includes(needle))
  const matched = sessions.length
  sessions = sessions.slice(0, max)

  const byProvider = {}
  for (const s of sessions) byProvider[s.provider || 'unknown'] = (byProvider[s.provider || 'unknown'] || 0) + 1

  return {
    ok: true,
    provider: prov || 'all',
    search: needle || null,
    count: sessions.length,
    matched,
    fetched,
    storeCapReached: fetched >= LIST_MAX,
    byProvider,
    sessions,
  }
}

function publicMessage(m, maxChars) {
  const content = typeof m.content === 'string' ? m.content : null
  const truncated = content !== null && content.length > maxChars
  const meta = m.selectionMeta && typeof m.selectionMeta === 'object' ? m.selectionMeta : null
  const out = {
    id: str(m.id),
    role: str(m.role) || 'user',
    content: truncated ? content.slice(0, maxChars) : content,
    truncated,
    createdAt: str(m.createdAt),
    model: meta && typeof meta.model === 'string' ? meta.model : null,
  }
  if (meta && meta.context && typeof meta.context.line === 'string') out.view = meta.context.line
  if (meta && Array.isArray(meta.graphs)) out.graphs = meta.graphs.filter((g) => typeof g === 'string')
  if (content === null && m.decryptionError) out.decryptionFailed = true
  return out
}

/**
 * Read one of the caller's own chat sessions: its details and its messages in reading order
 * (oldest first). The store returns the newest `limit + offset` messages (at most 200); paging
 * walks backwards from the newest with `offset`.
 */
export async function readChatHistorySession(env, { actor, sessionId, limit, offset, maxChars } = {}) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!id || !SESSION_ID_RE.test(id)) return fail(ERR.INVALID_INPUT, 'sessionId is required; copy it exactly from list_chat_history.')
  const lim = clampInt(limit, MESSAGES_DEFAULT, 1, MESSAGES_MAX)
  const off = clampInt(offset, 0, 0, MESSAGES_MAX - 1)
  const chars = clampInt(maxChars, MAX_CHARS_DEFAULT, 100, MAX_CHARS_CEILING)

  const p = await prepare(env, actor)
  if (p.error) return p.error

  const s = await getJson(env, p.token, `/sessions/${encodeURIComponent(id)}`)
  if (!s.ok) return upstreamError(s, `Session ${id}`)
  if (!s.data.session?.id) return fail(ERR.INVALID_INPUT, `Session ${id}: not found, or it does not belong to you.`)
  const session = publicSession(s.data.session)

  const want = Math.min(MESSAGES_MAX, lim + off + 1) // one extra tells whether older messages exist
  const m = await getJson(env, p.token, `/messages?sessionId=${encodeURIComponent(id)}&decrypt=1&limit=${want}`)
  if (!m.ok) return upstreamError(m, `Messages of session ${id}`)

  // Newest first from the store; a conversation reads oldest first.
  const newestFirst = (Array.isArray(m.data.messages) ? m.data.messages : []).filter(Boolean)
  const window = newestFirst.slice(off, off + lim)
  const messages = window.slice().reverse().map((x) => publicMessage(x, chars))
  const reachedStoreCap = newestFirst.length >= MESSAGES_MAX
  const hasOlder = newestFirst.length > off + lim || (reachedStoreCap && off + lim >= MESSAGES_MAX)

  return {
    ok: true,
    session,
    count: messages.length,
    fetched: newestFirst.length,
    limit: lim,
    offset: off,
    nextOffset: hasOlder && off + lim < MESSAGES_MAX ? off + lim : null,
    hasOlder,
    storeCap: MESSAGES_MAX,
    messages,
  }
}
