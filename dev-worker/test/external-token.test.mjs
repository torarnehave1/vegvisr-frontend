/**
 * The account's login token at /mcp, for Agent-Builder's mcp_call and "Login as" (2026-10-17).
 * Run: node --test dev-worker/test/external-token.test.mjs
 */
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { resolveLoginToken, scopesFromGrants, clearLoginTokenCache } from '../oauth/external-token.js'

const RESOURCE = 'https://knowledge.vegvisr.org/mcp'

const env = (rows) => ({
  vegvisr_org: {
    prepare: () => ({ bind: (token) => ({ first: async () => rows[token] || null }) }),
  },
})
const grants = (items) => async () => ({ items })
const STINE = { user_id: 'u-stine', email: 'stine@example.test', Role: 'Admin' }

describe('resolveLoginToken', () => {
  beforeEach(() => clearLoginTokenCache())

  test('a known login token resolves to that user, bound to this resource', async () => {
    const r = await resolveLoginToken(
      { token: 'tok-stine', env: env({ 'tok-stine': STINE }) },
      { resource: RESOURCE, listUserGrants: grants([{ scope: ['graph:read', 'graph:write', 'chat:read'], resource: RESOURCE }]) },
    )
    assert.equal(r.audience, RESOURCE)
    assert.deepEqual(r.props, {
      userId: 'u-stine', email: 'stine@example.test', role: 'Admin', authMethod: 'login-token',
      scopes: ['graph:read', 'graph:write', 'chat:read'],
    })
  })

  test('an unknown token is a plain 401', async () => {
    const r = await resolveLoginToken({ token: 'nope', env: env({}) }, { resource: RESOURCE, listUserGrants: grants([]) })
    assert.equal(r, null)
  })

  test('an internal-format token is never looked up as a login token', async () => {
    let looked = false
    const e = { vegvisr_org: { prepare: () => { looked = true; return { bind: () => ({ first: async () => STINE }) } } } }
    const r = await resolveLoginToken({ token: 'a:b:c', env: e }, { resource: RESOURCE, listUserGrants: grants([]) })
    assert.equal(r, null)
    assert.equal(looked, false)
  })

  test('a failing grant listing falls back to the connect scopes, not to nothing or everything', async () => {
    const r = await resolveLoginToken(
      { token: 'tok-stine', env: env({ 'tok-stine': STINE }) },
      { resource: RESOURCE, listUserGrants: async () => { throw new Error('kv down') } },
    )
    assert.deepEqual(r.props.scopes, ['graph:read', 'graph:write'])
  })
})

describe('resolveLoginToken is remembered a minute (2026-11-15)', () => {
  beforeEach(() => clearLoginTokenCache())
  const counting = () => {
    const n = { db: 0, grants: 0 }
    const e = { vegvisr_org: { prepare: () => { n.db++; return { bind: (t) => ({ first: async () => (t === 'tok-stine' ? STINE : null) }) } } } }
    const g = async () => { n.grants++; return { items: [{ scope: ['graph:read'], resource: RESOURCE }] } }
    return { n, e, g }
  }

  test('a second request within the minute does not look the token up again', async () => {
    const { n, e, g } = counting()
    const a = await resolveLoginToken({ token: 'tok-stine', env: e }, { resource: RESOURCE, listUserGrants: g }, 1000)
    const b = await resolveLoginToken({ token: 'tok-stine', env: e }, { resource: RESOURCE, listUserGrants: g }, 1000 + 59_000)
    assert.deepEqual(b, a)
    // Two reads per lookup since 2026-12-06: who the token belongs to, and what they gave the chat.
    assert.deepEqual(n, { db: 2, grants: 1 })
  })

  test('after the minute it is looked up again', async () => {
    const { n, e, g } = counting()
    await resolveLoginToken({ token: 'tok-stine', env: e }, { resource: RESOURCE, listUserGrants: g }, 1000)
    await resolveLoginToken({ token: 'tok-stine', env: e }, { resource: RESOURCE, listUserGrants: g }, 1000 + 60_001)
    assert.deepEqual(n, { db: 4, grants: 2 })
  })

  test('an unknown token is never remembered', async () => {
    const { n, e, g } = counting()
    assert.equal(await resolveLoginToken({ token: 'nope', env: e }, { resource: RESOURCE, listUserGrants: g }, 1000), null)
    assert.equal(await resolveLoginToken({ token: 'nope', env: e }, { resource: RESOURCE, listUserGrants: g }, 1001), null)
    assert.equal(n.db, 2)
  })
})

describe('scopesFromGrants', () => {
  test('union across grants, in KNOWN_SCOPES order', async () => {
    const s = await scopesFromGrants(grants([
      { scope: ['graph:write'], resource: RESOURCE },
      { scope: ['contacts:read', 'graph:read'], resource: [RESOURCE] },
    ]), 'u', RESOURCE)
    assert.deepEqual(s, ['graph:read', 'graph:write', 'contacts:read'])
  })

  test('expired grants, other resources and unknown scope strings count for nothing', async () => {
    const s = await scopesFromGrants(grants([
      { scope: ['graph:delete'], resource: RESOURCE, expiresAt: 100 },
      { scope: ['graph:publish'], resource: 'https://other.example/mcp' },
      { scope: ['admin:everything', 'graph:read'], resource: RESOURCE },
    ]), 'u', RESOURCE, 1000)
    assert.deepEqual(s, ['graph:read'])
  })

  test('no grants at all: what a new connection gets', async () => {
    assert.deepEqual(await scopesFromGrants(grants([]), 'u', RESOURCE), ['graph:read', 'graph:write'])
  })

  test('a legacy grant with no resource still counts', async () => {
    assert.deepEqual(await scopesFromGrants(grants([{ scope: ['chat:write'] }]), 'u', RESOURCE), ['chat:write'])
  })

  test('pages are followed', async () => {
    const pages = [{ items: [{ scope: ['graph:read'] }], cursor: 'c2' }, { items: [{ scope: ['user:read'] }] }]
    let i = 0
    const s = await scopesFromGrants(async () => pages[i++], 'u', RESOURCE)
    assert.deepEqual(s, ['graph:read', 'user:read'])
  })
})
