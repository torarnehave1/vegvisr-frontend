import test from 'node:test'
import assert from 'node:assert/strict'
import {
  listChatHistory,
  readChatHistorySession,
  LIST_MAX,
  MESSAGES_MAX,
} from '../chat-history-service.js'
import { ERR } from '../graph-service.js'

const TOKEN = 'tok-secret-chat-history-xyz'
const ACTOR = { email: 'torarne@example.org', userId: 'usr-1', role: 'Superadmin' }

function makeFakeDb(token = TOKEN) {
  const seen = []
  return {
    seen,
    prepare(sql) {
      assert.match(sql, /emailVerificationToken/)
      return {
        bind(email) {
          seen.push(email)
          return { async first() { return token ? { emailVerificationToken: token, email } : null } }
        },
      }
    },
  }
}

/**
 * A stand-in chat-history-worker that enforces the real contract: GET only, the owner's
 * X-API-Token required for protected providers, and sessions scoped to the token's owner.
 */
function makeWorker({ sessions = [], messages = {}, owner = TOKEN } = {}) {
  const calls = []
  return {
    calls,
    async fetch(url, init = {}) {
      const u = new URL(url)
      const headers = new Headers(init.headers || {})
      calls.push({ method: init.method || 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), headers: Object.fromEntries(headers) })
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      if ((init.method || 'GET') !== 'GET') return json({ error: 'method not allowed in test' }, 405)
      const verified = headers.get('X-API-Token') === owner
      const mine = verified ? sessions : []
      if (u.pathname === '/sessions') {
        if (!verified) return json({ error: 'x-user-id or x-user-email header required' }, 500)
        const prov = u.searchParams.get('provider')
        const gid = u.searchParams.get('graphId')
        let out = mine.filter((s) => !prov || s.provider === prov).filter((s) => !gid || s.graphId === gid)
        return json({ sessions: out.slice(0, 100) })
      }
      if (u.pathname.startsWith('/sessions/')) {
        const id = decodeURIComponent(u.pathname.slice('/sessions/'.length))
        const s = sessions.find((x) => x.id === id)
        if (!s) return json({ error: 'Session not found' }, 404)
        if (['garnet', 'lipi'].includes(s.provider) && !verified) return json({ error: 'This conversation requires sign-in: send X-API-Token' }, 401)
        if (!verified) return json({ error: 'Session not found' }, 404)
        return json({ session: s })
      }
      if (u.pathname === '/messages') {
        const id = u.searchParams.get('sessionId')
        const s = sessions.find((x) => x.id === id)
        if (!s || !verified) return json({ error: 'Session not found' }, 404)
        const limit = Math.min(parseInt(u.searchParams.get('limit') || '50', 10), 200)
        assert.equal(u.searchParams.get('decrypt'), '1')
        return json({ messages: (messages[id] || []).slice(0, limit) })
      }
      return json({ error: 'unknown route' }, 404)
    },
  }
}

const SESSIONS = [
  { id: 'g1', title: 'Importing IIBA reels', provider: 'garnet', graphId: 'graph_a', createdAt: '2026-12-20 10:00:00', updatedAt: '2026-12-23 12:00:00' },
  { id: 'a1', title: 'Agent builder chat', provider: 'agent', graphId: null, createdAt: '2026-12-19 10:00:00', updatedAt: '2026-12-22 12:00:00' },
  { id: 'g2', title: 'Analysis of the reels', provider: 'garnet', graphId: 'graph_b', createdAt: '2026-12-18 10:00:00', updatedAt: '2026-12-21 12:00:00' },
  { id: 'k1', title: 'Grok chat', provider: 'grok', graphId: null, createdAt: '2026-12-17 10:00:00', updatedAt: '2026-12-20 12:00:00' },
]

function newestFirst(n, prefix = 'm') {
  // The store returns newest first.
  return Array.from({ length: n }, (_, i) => {
    const k = n - i
    return { id: `${prefix}${k}`, role: k % 2 ? 'user' : 'assistant', content: `message ${k}`, selectionMeta: null, createdAt: `2026-12-23 10:00:${String(k).padStart(2, '0')}`, ciphertext: 'xx', iv: 'yy', salt: 'zz' }
  })
}

function env(opts = {}) {
  return { vegvisr_org: makeFakeDb(opts.token === undefined ? TOKEN : opts.token), CHAT_HISTORY_WORKER: opts.worker || makeWorker({ sessions: SESSIONS, messages: opts.messages }) }
}

// ── listChatHistory ─────────────────────────────────────────────────────────

test('listChatHistory filters by provider "garnet" and sends the caller token server-side', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  const e = env({ worker })
  const r = await listChatHistory(e, { actor: ACTOR, provider: 'garnet' })
  assert.equal(r.ok, true)
  assert.equal(r.provider, 'garnet')
  assert.deepEqual(r.sessions.map((s) => s.id), ['g1', 'g2'])
  assert.deepEqual(r.byProvider, { garnet: 2 })
  assert.equal(worker.calls.length, 1)
  const c = worker.calls[0]
  assert.equal(c.method, 'GET')
  assert.equal(c.path, '/sessions')
  assert.equal(c.query.provider, 'garnet')
  assert.equal(c.headers['x-api-token'], TOKEN)
  assert.equal(c.headers['x-user-id'], undefined)
  assert.equal(c.headers['x-user-email'], undefined)
  assert.deepEqual(e.vegvisr_org.seen, [ACTOR.email])
  assert.equal(JSON.stringify(r).includes(TOKEN), false, 'token never returned')
})

test('listChatHistory defaults to all providers and maps "all"', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  const a = await listChatHistory(env({ worker }), { actor: ACTOR })
  assert.equal(a.ok, true)
  assert.equal(a.provider, 'all')
  assert.equal(a.count, 4)
  assert.equal(worker.calls[0].query.provider, undefined)
  const b = await listChatHistory(env({ worker }), { actor: ACTOR, provider: 'ALL' })
  assert.equal(b.provider, 'all')
  assert.equal(b.count, 4)
  const agent = await listChatHistory(env({ worker }), { actor: ACTOR, provider: 'agent' })
  assert.deepEqual(agent.sessions.map((s) => s.id), ['a1'])
})

test('listChatHistory applies search on titles, graphId, and limit', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  const s = await listChatHistory(env({ worker }), { actor: ACTOR, search: 'REELS' })
  assert.deepEqual(s.sessions.map((x) => x.id), ['g1', 'g2'])
  assert.equal(s.search, 'reels')
  const g = await listChatHistory(env({ worker }), { actor: ACTOR, graphId: 'graph_b' })
  assert.deepEqual(g.sessions.map((x) => x.id), ['g2'])
  assert.equal(worker.calls.at(-1).query.graphId, 'graph_b')
  const l = await listChatHistory(env({ worker }), { actor: ACTOR, limit: 2 })
  assert.equal(l.count, 2)
  assert.equal(l.matched, 4)
})

test('listChatHistory reports when the store returned its 100-session cap', async () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ id: `s${i}`, title: `t${i}`, provider: 'grok' }))
  const r = await listChatHistory(env({ worker: makeWorker({ sessions: many }) }), { actor: ACTOR, limit: 500 })
  assert.equal(r.fetched, LIST_MAX)
  assert.equal(r.count, LIST_MAX)
  assert.equal(r.storeCapReached, true)
})

test('listChatHistory drops foreign-provider rows even if the store ignored the filter', async () => {
  const worker = { async fetch() { return new Response(JSON.stringify({ sessions: SESSIONS }), { status: 200 }) } }
  const r = await listChatHistory(env({ worker }), { actor: ACTOR, provider: 'garnet' })
  assert.deepEqual(r.sessions.map((s) => s.id), ['g1', 'g2'])
})

test('listChatHistory rejects bad input and missing auth/binding/token before calling the store', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  const bad = await listChatHistory(env({ worker }), { actor: ACTOR, provider: 'garnet&x=1' })
  assert.equal(bad.code, ERR.INVALID_INPUT)
  const badGraph = await listChatHistory(env({ worker }), { actor: ACTOR, graphId: '../x' })
  assert.equal(badGraph.code, ERR.INVALID_INPUT)
  const noActor = await listChatHistory(env({ worker }), {})
  assert.equal(noActor.code, ERR.UNAUTHENTICATED)
  const noBinding = await listChatHistory({ vegvisr_org: makeFakeDb() }, { actor: ACTOR })
  assert.equal(noBinding.code, ERR.STORE_UNAVAILABLE)
  const noToken = await listChatHistory(env({ worker, token: null }), { actor: ACTOR })
  assert.equal(noToken.code, ERR.UNAUTHENTICATED)
  assert.equal(worker.calls.length, 0)
})

test('listChatHistory maps upstream failures without leaking the token', async () => {
  const worker = makeWorker({ sessions: SESSIONS, owner: 'someone-else' })
  const r = await listChatHistory(env({ worker }), { actor: ACTOR, provider: 'garnet' })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.STORE_UNAVAILABLE)
  assert.equal(JSON.stringify(r).includes(TOKEN), false)
  const down = { async fetch() { throw new Error('boom') } }
  const d = await listChatHistory(env({ worker: down }), { actor: ACTOR })
  assert.equal(d.code, ERR.STORE_UNAVAILABLE)
})

// ── readChatHistorySession ──────────────────────────────────────────────────

test('readChatHistorySession reads a Garnet session with messages oldest first and no ciphertext', async () => {
  const msgs = newestFirst(3)
  msgs[0].selectionMeta = { model: 'claude', context: { line: 'Map: IIBA reels' }, graphs: ['graph_x'] }
  const worker = makeWorker({ sessions: SESSIONS, messages: { g1: msgs } })
  const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'g1' })
  assert.equal(r.ok, true)
  assert.equal(r.session.id, 'g1')
  assert.equal(r.session.provider, 'garnet')
  assert.deepEqual(r.messages.map((m) => m.content), ['message 1', 'message 2', 'message 3'])
  assert.equal(r.messages[2].model, 'claude')
  assert.equal(r.messages[2].view, 'Map: IIBA reels')
  assert.deepEqual(r.messages[2].graphs, ['graph_x'])
  assert.equal(r.hasOlder, false)
  assert.equal(r.nextOffset, null)
  const text = JSON.stringify(r)
  for (const k of ['ciphertext', '"iv"', '"salt"', TOKEN]) assert.equal(text.includes(k), false, k)
  assert.deepEqual(worker.calls.map((c) => [c.method, c.path]), [['GET', '/sessions/g1'], ['GET', '/messages']])
  assert.equal(worker.calls[1].query.sessionId, 'g1')
  for (const c of worker.calls) assert.equal(c.headers['x-api-token'], TOKEN)
})

test('readChatHistorySession pages backwards with limit/offset and truncates long messages', async () => {
  const msgs = newestFirst(10)
  msgs[0].content = 'x'.repeat(500)
  const worker = makeWorker({ sessions: SESSIONS, messages: { a1: msgs } })
  const first = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'a1', limit: 4, maxChars: 100 })
  assert.deepEqual(first.messages.map((m) => m.id), ['m7', 'm8', 'm9', 'm10'])
  assert.equal(first.messages[3].truncated, true)
  assert.equal(first.messages[3].content.length, 100)
  assert.equal(first.hasOlder, true)
  assert.equal(first.nextOffset, 4)
  const second = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'a1', limit: 4, offset: first.nextOffset })
  assert.deepEqual(second.messages.map((m) => m.id), ['m3', 'm4', 'm5', 'm6'])
  assert.equal(worker.calls.at(-1).query.limit, '9')
  const last = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'a1', limit: 4, offset: 8 })
  assert.deepEqual(last.messages.map((m) => m.id), ['m1', 'm2'])
  assert.equal(last.hasOlder, false)
})

test('readChatHistorySession flags older messages beyond the 200-message store cap', async () => {
  const worker = makeWorker({ sessions: SESSIONS, messages: { g2: newestFirst(250) } })
  const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'g2', limit: 200 })
  assert.equal(r.fetched, MESSAGES_MAX)
  assert.equal(r.hasOlder, true)
  assert.equal(r.nextOffset, null)
})

test('readChatHistorySession marks messages whose decryption failed', async () => {
  const worker = makeWorker({ sessions: SESSIONS, messages: { g1: [{ id: 'm1', role: 'user', content: null, decryptionError: 'bad key' }] } })
  const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'g1' })
  assert.equal(r.messages[0].content, null)
  assert.equal(r.messages[0].decryptionFailed, true)
})

test('readChatHistorySession returns not found for unknown or other users\' sessions', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'nope' })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.INVALID_INPUT)
  assert.match(r.message, /not found/)
  assert.equal(worker.calls.length, 1, 'messages are not requested for a missing session')
})

test('readChatHistorySession maps a protected-session 401 to an auth error', async () => {
  const worker = {
    calls: [],
    async fetch(url) {
      this.calls.push(url)
      return new Response(JSON.stringify({ error: 'This conversation requires sign-in: send X-API-Token' }), { status: 401 })
    },
  }
  const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'g1' })
  assert.equal(r.code, ERR.UNAUTHENTICATED)
  assert.equal(JSON.stringify(r).includes(TOKEN), false)
})

test('readChatHistorySession validates sessionId, actor, binding, and token', async () => {
  const worker = makeWorker({ sessions: SESSIONS })
  for (const sessionId of [undefined, '', '   ', 'a/b', 'x?y=1', 42]) {
    const r = await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId })
    assert.equal(r.code, ERR.INVALID_INPUT, String(sessionId))
  }
  assert.equal((await readChatHistorySession(env({ worker }), { sessionId: 'g1' })).code, ERR.UNAUTHENTICATED)
  assert.equal((await readChatHistorySession({ vegvisr_org: makeFakeDb() }, { actor: ACTOR, sessionId: 'g1' })).code, ERR.STORE_UNAVAILABLE)
  assert.equal((await readChatHistorySession(env({ worker, token: null }), { actor: ACTOR, sessionId: 'g1' })).code, ERR.UNAUTHENTICATED)
  assert.equal(worker.calls.length, 0)
})

test('chat history service only ever issues GET requests', async () => {
  const worker = makeWorker({ sessions: SESSIONS, messages: { g1: newestFirst(2) } })
  await listChatHistory(env({ worker }), { actor: ACTOR })
  await readChatHistorySession(env({ worker }), { actor: ACTOR, sessionId: 'g1' })
  assert.ok(worker.calls.length >= 3)
  assert.ok(worker.calls.every((c) => c.method === 'GET'))
})
