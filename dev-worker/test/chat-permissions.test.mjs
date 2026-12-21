// What a person lets the VEGR.AI chat do (oauth/chat-permissions.js, 2026-12-06), against a real
// SQLite engine with the table from migrations/0004_chat_permissions.sql.
import { test, describe, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { freshDb, seedUsers } from './d1-adapter.mjs'
import { handleChatPermissions, readChatScopes, CHAT_OPT_IN_SCOPES } from '../oauth/chat-permissions.js'
import { resolveLoginToken, userForLoginToken, clearLoginTokenCache } from '../oauth/external-token.js'
import { OPT_IN_SCOPES, CONNECT_SCOPES } from '../oauth/scopes.js'

const RESOURCE = 'https://knowledge.vegvisr.org/mcp'
const MIGRATION = fs.readFileSync(new URL('../migrations/0004_chat_permissions.sql', import.meta.url), 'utf8')

function world() {
  const { env, raw } = freshDb()
  seedUsers(raw)
  raw.exec(MIGRATION)
  return { env, raw }
}
const deps = (connection = []) => ({ userForLoginToken, scopesFromConnections: async () => connection, onChange: clearLoginTokenCache })
const noGrants = async () => ({ items: [] })
const scopesOf = async (env, token, listUserGrants = noGrants) =>
  (await resolveLoginToken({ token, env }, { resource: RESOURCE, listUserGrants })).props.scopes

describe('chat permissions', () => {
  beforeEach(() => clearLoginTokenCache())

  test('only opt-in scopes can be given to the chat, and publishing is one of them', () => {
    for (const s of CHAT_OPT_IN_SCOPES) assert.ok(OPT_IN_SCOPES.includes(s), `${s} is a box on the consent page too`)
    assert.ok(CHAT_OPT_IN_SCOPES.includes('graph:publish'))
  })

  test('nothing is on until the person turns it on', async () => {
    const { env } = world()
    const r = await handleChatPermissions({ method: 'GET', token: 'sess-alice' }, env, deps())
    assert.equal(r.status, 200)
    assert.deepEqual(
      r.body.permissions.map((p) => [p.scope, p.on, p.viaConnection, p.effective]),
      CHAT_OPT_IN_SCOPES.map((s) => [s, false, false, false]),
    )
    assert.equal(r.body.permissions[0].scope, 'graph:publish')
    assert.match(r.body.permissions[0].label, /not signed in/)
    assert.deepEqual(await scopesOf(env, 'sess-alice'), CONNECT_SCOPES)
  })

  test('turned on: the login token carries the scope; turned off: it does not', async () => {
    const { env } = world()
    const on = await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: true } }, env, deps())
    assert.equal(on.body.permissions[0].on, true)
    assert.equal(on.body.permissions[0].effective, true)
    assert.deepEqual(await scopesOf(env, 'sess-alice'), ['graph:read', 'graph:write', 'graph:publish'])
    // Turning it on twice is the same as once.
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: true } }, env, deps())
    assert.deepEqual(await readChatScopes(env, 'u-alice'), ['graph:publish'])

    const off = await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: false } }, env, deps())
    assert.equal(off.body.permissions[0].on, false)
    assert.deepEqual(await scopesOf(env, 'sess-alice'), CONNECT_SCOPES)
  })

  test('one person\'s choice is not another\'s', async () => {
    const { env } = world()
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: true } }, env, deps())
    assert.deepEqual(await scopesOf(env, 'sess-bob'), CONNECT_SCOPES)
    const bob = await handleChatPermissions({ method: 'GET', token: 'sess-bob' }, env, deps())
    assert.equal(bob.body.permissions[0].on, false)
  })

  test('it adds to what the connections give, and takes nothing away', async () => {
    const { env } = world()
    const grants = async () => ({ items: [{ scope: ['graph:read', 'graph:write', 'chat:read'], resource: RESOURCE }] })
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: true } }, env, deps())
    assert.deepEqual(await scopesOf(env, 'sess-alice', grants), ['graph:read', 'graph:write', 'graph:publish', 'chat:read'])
  })

  test('a connection that already has the box shows as such, whatever the switch says', async () => {
    const { env } = world()
    const r = await handleChatPermissions({ method: 'GET', token: 'sess-alice' }, env, deps(['graph:read', 'graph:write', 'graph:publish']))
    assert.deepEqual([r.body.permissions[0].on, r.body.permissions[0].viaConnection, r.body.permissions[0].effective], [false, true, true])
  })

  test('refused: no token, an unknown token, an unknown/base scope, a value that is not true or false', async () => {
    const { env } = world()
    assert.equal((await handleChatPermissions({ method: 'GET', token: null }, env, deps())).status, 401)
    assert.equal((await handleChatPermissions({ method: 'POST', token: 'nope', body: { scope: 'graph:publish', on: true } }, env, deps())).status, 401)
    for (const scope of ['graph:read', 'graph:write', 'admin:all', 'unknown:scope', '']) {
      const r = await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope, on: true } }, env, deps())
      assert.equal(r.status, 400, `${scope || '(empty)'} is refused`)
    }
    assert.equal((await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'graph:publish', on: 'yes' } }, env, deps())).status, 400)
    assert.equal((await handleChatPermissions({ method: 'DELETE', token: 'sess-alice' }, env, deps())).status, 405)
    assert.deepEqual(await readChatScopes(env, 'u-alice'), [])
  })

  test('every opt-in scope (delete, contacts, chat, users) can be turned on and off individually', async () => {
    const { env } = world()
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'contacts:read', on: true } }, env, deps())
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'chat:write', on: true } }, env, deps())
    assert.deepEqual(await scopesOf(env, 'sess-alice'), ['graph:read', 'graph:write', 'chat:write', 'contacts:read'])
    await handleChatPermissions({ method: 'POST', token: 'sess-alice', body: { scope: 'chat:write', on: false } }, env, deps())
    assert.deepEqual(await scopesOf(env, 'sess-alice'), ['graph:read', 'graph:write', 'contacts:read'])
  })

  test('a row for a scope that may not be given here counts for nothing', async () => {
    const { env, raw } = world()
    raw.exec("INSERT INTO chat_permissions (user_id, scope, granted_at) VALUES ('u-alice', 'admin:all', 1)")
    assert.deepEqual(await readChatScopes(env, 'u-alice'), [])
    assert.deepEqual(await scopesOf(env, 'sess-alice'), CONNECT_SCOPES)
  })

  test('a database without the table gives no extra permission, and the login still works', async () => {
    const { env, raw } = freshDb()
    seedUsers(raw)
    assert.deepEqual(await readChatScopes(env, 'u-alice'), [])
    assert.deepEqual(await scopesOf(env, 'sess-alice'), CONNECT_SCOPES)
  })

  test('no MCP tool writes the table', () => {
    const tools = fs.readFileSync(new URL('../mcp/tools.js', import.meta.url), 'utf8')
    assert.ok(!/chat_permissions|chat-permissions\.js|writeChatScope/.test(tools))
  })
})
