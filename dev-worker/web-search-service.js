/**
 * web-search-service.js — web search with Perplexity, from the MCP surface (2026-12-03).
 *
 * The architect asked for Perplexity search in vegr.ai chat "via the MCP server": /converse
 * gets its tools from this server's tools/list, so a tool here reaches vegr.ai chat, and every
 * other MCP client of VEGR.AI, at once.
 *
 * ONE IMPLEMENTATION: the search runs in perplexity-worker (service binding PERPLEXITY_WORKER),
 * the same worker agent-worker's perplexity_search uses. That worker holds the key lookup; this
 * module holds no secret and no decryption.
 *
 * WHO PAYS (architect 2026-12-02, "access follows the key"): the caller's own Perplexity key, or
 * one an administrator gave them. Every call sends X-Require-User-Key: 1, so perplexity-worker
 * refuses with 403 instead of falling back to the platform key.
 */

import { ERR, statusForCode } from './graph-service.js'

export const MODELS = ['sonar', 'sonar-pro', 'sonar-reasoning']
export const DEFAULT_MODEL = 'sonar-pro'
export const RECENCY = ['any', 'day', 'week', 'month', 'year']
const MAX_QUERY = 4000

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

async function actorUserId(env, actor) {
  if (actor?.userId && !String(actor.userId).includes('@')) return actor.userId
  const email = actor?.userEmail || actor?.email || (String(actor?.userId || '').includes('@') ? actor.userId : null)
  if (!email || !env.vegvisr_org) return null
  const row = await env.vegvisr_org.prepare('SELECT user_id FROM config WHERE email = ? LIMIT 1').bind(email).first()
  return row?.user_id || null
}

/**
 * Search the web. Returns { ok, model, answer, sources[{title,url,snippet,date}], citations[] }.
 * recency 'any' (default) searches all dates; perplexity-worker would otherwise default to a month.
 */
export async function search(env, { actor, query, model, recency, domains }) {
  if (!env.PERPLEXITY_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The PERPLEXITY_WORKER service binding is not configured on this worker.')
  }
  const q = String(query || '').trim()
  if (!q) return fail(ERR.INVALID_INPUT, 'query is required.')
  if (q.length > MAX_QUERY) return fail(ERR.INVALID_INPUT, `query is longer than ${MAX_QUERY} characters.`)
  const m = model || DEFAULT_MODEL
  if (!MODELS.includes(m)) return fail(ERR.INVALID_INPUT, `model must be one of ${MODELS.join(', ')}.`)
  const r = recency || 'any'
  if (!RECENCY.includes(r)) return fail(ERR.INVALID_INPUT, `recency must be one of ${RECENCY.join(', ')}.`)
  const dom = (Array.isArray(domains) ? domains : []).map((d) => String(d).trim()).filter(Boolean).slice(0, 10)

  const userId = await actorUserId(env, actor)
  if (!userId) return fail(ERR.UNAUTHENTICATED, 'No user id for the signed-in person, so no Perplexity key can be found.')

  const body = {
    userId,
    messages: [{ role: 'user', content: q }],
    // null, not undefined: perplexity-worker defaults an absent filter to 'month'.
    search_recency_filter: r === 'any' ? null : r,
  }
  if (dom.length) body.search_domain_filter = dom

  let res
  try {
    res = await env.PERPLEXITY_WORKER.fetch(`https://perplexity-worker/${m}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Require-User-Key': '1' },
      body: JSON.stringify(body),
    })
  } catch (e) {
    console.error('[web-search] perplexity-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the search service: ${e.message}`)
  }
  const data = await res.json().catch(() => ({}))
  if (res.status === 403) return fail(ERR.INVALID_INPUT, data.error || 'No Perplexity key for this user.', { reason: 'no_key' })
  if (!res.ok) return fail(ERR.INTERNAL_ERROR, data.error || `The search service refused the request (status ${res.status}).`)

  const answer = String(data?.choices?.[0]?.message?.content || '')
  const sources = (Array.isArray(data?.search_results) ? data.search_results : []).map((s) => ({
    title: String(s?.title || ''),
    url: String(s?.url || ''),
    snippet: String(s?.snippet || ''),
    date: s?.date ? String(s.date) : null,
  })).filter((s) => s.url)
  const citations = (Array.isArray(data?.citations) ? data.citations : []).map(String)
  return { ok: true, model: String(data?.model || m), answer, sources, citations }
}
