/**
 * World Commerce MCP tool regression tests:
 *   - Multi-row world_founders authorization (2nd founder row for a domain is authorized,
 *     while an unrelated user receives FORBIDDEN_GRAPH).
 * Run: node --test test/world-commerce.test.mjs
 */
import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { freshDb } from './d1-adapter.mjs'
import { registerTools } from '../mcp/tools.js'

const WORLD = 'multiowner.example'
const authFor = (email, role = 'Admin') => ({
  auth: { token: 'redacted', audience: 'https://knowledge.vegvisr.org/mcp', scope: ['graph:read', 'graph:write'], userId: email, clientId: 'test' },
  props: { userId: email, email, role, authMethod: 'oauth_otp' },
})

let env, realFetch

beforeEach(() => {
  const { env: p } = freshDb()
  p.vegvisr_org.db.exec(`
    CREATE TABLE system_owners (email TEXT PRIMARY KEY);
    INSERT INTO system_owners VALUES ('torarnehave@gmail.com');
    CREATE TABLE world_founders (id TEXT, founder_email TEXT, account_holder_email TEXT, hosting_model TEXT, cf_account_id TEXT, domain TEXT, created_at TEXT);
    INSERT INTO world_founders VALUES ('wf-1', 'first@multiowner.example', NULL, 'own_account', '', '${WORLD}', '2026-10-01');
    INSERT INTO world_founders VALUES ('wf-2', 'second@multiowner.example', 'holder@multiowner.example', 'own_account', 'cf-acc-2', '${WORLD}', '2026-10-02');
    CREATE TABLE payment_connections (id TEXT PRIMARY KEY, world_id TEXT, provider TEXT, mode TEXT, label TEXT);
  `)
  env = { vegvisr_org: p.vegvisr_org }
  realFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = String(typeof input === 'string' ? input : input.url)
    if (u.endsWith('/branding.json')) {
      return new Response(JSON.stringify({ brand: { name: 'Multi Owner' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('<html><title>Multi Owner</title></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
  }
})

afterEach(() => {
  globalThis.fetch = realFetch
})

async function connect({ auth, props }) {
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerTools(server, () => ({ auth, env, props }))
  const client = new Client({ name: 'c', version: '0.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(b), client.connect(a)])
  return client
}

describe('world_commerce multi-row world_founders authorization', () => {
  test('authorizes 2nd world_founders row founder_email and account_holder_email, and rejects outsiders', async () => {
    const secondClient = await connect(authFor('second@multiowner.example'))
    const rSecond = await secondClient.callTool({ name: 'world_commerce_preflight', arguments: { world: WORLD } })
    assert.notEqual(rSecond.isError, true, JSON.stringify(rSecond.structuredContent || rSecond.content))
    assert.equal(rSecond.structuredContent.checks.worldFounder.ok, true)
    assert.equal(rSecond.structuredContent.checks.worldFounder.hasCfAccount, true)
    assert.ok(rSecond.structuredContent.checks.worldFounder.founderEmails.includes('second@multiowner.example'))
    assert.ok(rSecond.structuredContent.checks.worldFounder.founderEmails.includes('holder@multiowner.example'))

    const holderClient = await connect(authFor('holder@multiowner.example'))
    const rHolder = await holderClient.callTool({ name: 'world_commerce_preflight', arguments: { world: WORLD } })
    assert.notEqual(rHolder.isError, true)

    const outsiderClient = await connect(authFor('stranger@other.example', 'User'))
    const rOutsider = await outsiderClient.callTool({ name: 'world_commerce_preflight', arguments: { world: WORLD } })
    assert.equal(rOutsider.isError, true)
    assert.match(rOutsider.content[0].text, /FORBIDDEN_GRAPH|Only the owner/)
  })
})
