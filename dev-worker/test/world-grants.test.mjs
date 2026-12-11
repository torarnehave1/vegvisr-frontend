/**
 * Granular World Sharing (world_access_grants, locked 2026-12-11):
 *   1. graph      — single graph to World or named user
 *   2. graph_set  — explicit list of graphIds
 *   3. meta_area  — dynamic #TAG (new tagged graphs appear, untagging removes access, whole-tag only)
 *   4. world      — full World delegation to a named Superadmin (default 30d expiry, no transitive re-share)
 *   + Media boundary (audio/realtime-video blocked by default unless includeMedia=true)
 * Run: node --test test/world-grants.test.mjs
 */
import { test, describe, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { freshDb } from './d1-adapter.mjs'
import proxy from '../world-graphs-proxy/index.js'
import { publicJwkOf } from '../world-graph-token.js'
import { registerTools } from '../mcp/tools.js'
import { mayManageWorld } from '../graph-store.js'

const WORLD = 'enkel.example'
const OTHER = 'partner.example'

const authFor = (email, role = 'User') => ({
  auth: { token: 'redacted', audience: 'https://knowledge.vegvisr.org/mcp', scope: ['graph:read', 'graph:write'], userId: email, clientId: 'test' },
  props: { userId: email, email, role, authMethod: 'oauth_otp' },
})
const FOUNDER = authFor('founder@enkel.example', 'Admin')
const OTHER_FOUNDER = authFor('other@partner.example', 'Admin')
const SUPER_DELEGATED = authFor('helper@vegr.ai', 'Superadmin')
const SUPER_UNLISTED = authFor('other-super@vegr.ai', 'Superadmin')
const SYSOWNER = authFor('torarne@vegvisr.org', 'Superadmin')

let privateJwk, env, worldDbs, realFetch

before(async () => {
  const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  privateJwk = await crypto.subtle.exportKey('jwk', k.privateKey)
})

beforeEach(() => {
  const { env: p } = freshDb()
  p.vegvisr_org.db.exec(`
    CREATE TABLE system_owners (email TEXT PRIMARY KEY);
    INSERT INTO system_owners VALUES ('torarne@vegvisr.org');
    CREATE TABLE world_founders (id TEXT, founder_email TEXT, account_holder_email TEXT, hosting_model TEXT, cf_account_id TEXT, domain TEXT, created_at TEXT);
    INSERT INTO world_founders VALUES ('a', 'founder@enkel.example', NULL, 'own_account', 'acc', '${WORLD}', '2026-10-18');
    INSERT INTO world_founders VALUES ('b', 'other@partner.example', NULL, 'own_account', 'acc2', '${OTHER}', '2026-10-18');
    CREATE TABLE world_graph_stores (domain TEXT PRIMARY KEY, cf_account_id TEXT, d1_database_id TEXT, d1_database_name TEXT, proxy_worker TEXT, endpoint_base TEXT, schema_version TEXT, template_version TEXT, status TEXT, provisioned_at TEXT, updated_at TEXT);
    INSERT INTO world_graph_stores VALUES ('${WORLD}', 'acc', 'u1', 'world-graphs-enkel', 'enkel-graphs-proxy', 'https://graphs.${WORLD}', 'v', '1', 'active', '', '');
    INSERT INTO world_graph_stores VALUES ('${OTHER}', 'acc2', 'u2', 'world-graphs-partner', 'partner-graphs-proxy', 'https://graphs.${OTHER}', 'v', '1', 'active', '', '');
  `)
  env = { vegvisr_org: p.vegvisr_org, WORLD_GRAPH_SIGNING_KEY: JSON.stringify(privateJwk) }
  worldDbs = { [WORLD]: freshDb().env.vegvisr_org, [OTHER]: freshDb().env.vegvisr_org }
  realFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const domain = url.hostname.replace(/^graphs\./, '')
    if (!worldDbs[domain]) throw new Error(`unexpected fetch ${url}`)
    return proxy.fetch(new Request(url, { method: init.method, headers: init.headers, body: init.body }), {
      GRAPH_DB: worldDbs[domain], WORLD_DOMAIN: domain, PLATFORM_PUBLIC_KEY: JSON.stringify(publicJwkOf(privateJwk)),
    })
  }
})
afterEach(() => { globalThis.fetch = realFetch })

async function connect({ auth, props }) {
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerTools(server, () => ({ auth, env, props }))
  const client = new Client({ name: 'c', version: '0.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(b), client.connect(a)])
  return client
}
const call = (client, name, args) => client.callTool({ name, arguments: args })
const sc = (r) => r.structuredContent
const code = (r) => sc(r)?.code ?? JSON.parse(r.content[0].text).code
const okr = (r) => { assert.notEqual(r.isError, true, JSON.stringify(sc(r) || r.content)); return sc(r) }

async function makeGraph(client, { title, metaArea = '#PLAN', nodes = [{ id: 'n1', label: 'One', type: 'fulltext', info: 'hello' }] }) {
  return okr(await call(client, 'create_graph', { title, metaArea, world: WORLD, nodes })).graphId
}

describe('world_access_grants', () => {
  test('Level 2 (graph_set): recipient sees only listed graphs, read blocks writes', async () => {
    const founder = await connect(FOUNDER)
    const g1 = await makeGraph(founder, { title: 'Pack A' })
    const g2 = await makeGraph(founder, { title: 'Pack B' })
    const gPrivate = await makeGraph(founder, { title: 'Private C' })

    const gr = okr(await call(founder, 'grant_world_access', {
      sourceWorld: WORLD, scopeType: 'graph_set', scopeValue: [g1, g2], granteeType: 'world', granteeId: OTHER, permission: 'read',
    }))
    assert.equal(gr.grant.scopeType, 'graph_set')

    const other = await connect(OTHER_FOUNDER)
    okr(await call(other, 'get_graph', { graphId: g1 }))
    okr(await call(other, 'get_graph', { graphId: g2 }))
    assert.equal(code(await call(other, 'get_graph', { graphId: gPrivate })), 'FORBIDDEN_GRAPH')
    // Read-only grant blocks mutations
    assert.equal(code(await call(other, 'add_node', { graphId: g1, node: { label: 'Nope', type: 'fulltext', info: 'x' } })), 'FORBIDDEN_GRAPH')

    // graph_index includes g1 and g2, excludes gPrivate
    const idx = okr(await call(other, 'graph_index', { scope: 'all' }))
    const ids = new Set(idx.graphs.map((g) => g.graphId))
    assert.equal(ids.has(g1), true)
    assert.equal(ids.has(g2), true)
    assert.equal(ids.has(gPrivate), false)
  })

  test('Level 3 (meta_area): dynamic sharing adds new tagged graphs, removes on untag, whole-tag only', async () => {
    const founder = await connect(FOUNDER)
    const gKurs1 = await makeGraph(founder, { title: 'Kurs 1', metaArea: '#KURS' })
    const gSubtag = await makeGraph(founder, { title: 'Kurs Test', metaArea: '#KURS-TEST' })

    okr(await call(founder, 'grant_world_access', {
      sourceWorld: WORLD, scopeType: 'meta_area', scopeValue: '#KURS', granteeType: 'world', granteeId: OTHER, permission: 'read',
    }))

    const other = await connect(OTHER_FOUNDER)
    okr(await call(other, 'get_graph', { graphId: gKurs1 }))
    assert.equal(code(await call(other, 'get_graph', { graphId: gSubtag })), 'FORBIDDEN_GRAPH', '#KURS must not match #KURS-TEST')

    // Dynamically create a second #KURS graph -> immediately visible without re-sharing
    const gKurs2 = await makeGraph(founder, { title: 'Kurs 2', metaArea: '#KURS #EXTRA' })
    okr(await call(other, 'get_graph', { graphId: gKurs2 }))
    const idx1 = okr(await call(other, 'graph_index', { scope: 'all' }))
    const ids1 = new Set(idx1.graphs.map((g) => g.graphId))
    assert.equal(ids1.has(gKurs1), true)
    assert.equal(ids1.has(gKurs2), true)
    assert.equal(ids1.has(gSubtag), false)

    // Untagging gKurs2 immediately revokes access
    okr(await call(founder, 'update_graph_metadata', { graphId: gKurs2, fields: { metaArea: '#INTERNAL' } }))
    assert.equal(code(await call(other, 'get_graph', { graphId: gKurs2 })), 'FORBIDDEN_GRAPH')
  })

  test('Level 4 (world delegation): default 30d expiry, named Superadmin only, no transitive re-share, instant revoke', async () => {
    const founder = await connect(FOUNDER)
    const g1 = await makeGraph(founder, { title: 'World Secret' })

    // Unlisted Superadmin is blocked (10 Dec 2026 baseline)
    const unlisted = await connect(SUPER_UNLISTED)
    assert.equal(code(await call(unlisted, 'get_graph', { graphId: g1 })), 'FORBIDDEN_GRAPH')

    // Delegate full World with permission='manage' to named Superadmin
    const gr = okr(await call(founder, 'grant_world_access', {
      sourceWorld: WORLD, scopeType: 'world', granteeType: 'user', granteeId: 'helper@vegr.ai', permission: 'manage',
    }))
    assert.ok(gr.grant.expiresAt, 'world delegation must default to 30-day expiry')
    const daysAhead = (Date.parse(gr.grant.expiresAt) - Date.now()) / 86400_000
    assert.ok(daysAhead > 29 && daysAhead <= 30.1, `expected ~30d expiry, got ${daysAhead}`)

    // Named Superadmin gains read/write + mayManageWorld
    const helper = await connect(SUPER_DELEGATED)
    okr(await call(helper, 'get_graph', { graphId: g1 }))
    assert.equal(await mayManageWorld(env, { email: 'helper@vegr.ai' }, WORLD), true)
    // Unlisted Superadmin STILL blocked
    assert.equal(code(await call(unlisted, 'get_graph', { graphId: g1 })), 'FORBIDDEN_GRAPH')

    // Invariant #3: No transitive re-sharing (even with permission='manage')
    assert.equal(
      code(await call(helper, 'grant_world_access', {
        sourceWorld: WORLD, scopeType: 'graph', scopeValue: g1, granteeType: 'world', granteeId: OTHER, permission: 'read',
      })),
      'FORBIDDEN_GRAPH',
    )

    // Instant revoke cuts off access immediately
    const rev = okr(await call(founder, 'revoke_world_grant', { sourceWorld: WORLD, grantId: gr.grant.id }))
    assert.equal(rev.revoked, true)
    assert.equal(code(await call(helper, 'get_graph', { graphId: g1 })), 'FORBIDDEN_GRAPH')
    assert.equal(await mayManageWorld(env, { email: 'helper@vegr.ai' }, WORLD), false)
  })

  test('Media boundary: audio nodes blocked by default, allowed with includeMedia=true', async () => {
    const founder = await connect(FOUNDER)
    const gAudio = await makeGraph(founder, {
      title: 'Meeting Notes',
      nodes: [
        { id: 't1', label: 'Summary', type: 'fulltext', info: 'Key takeaways' },
        { id: 'a1', label: 'Recording', type: 'audio', info: 'Audio transcript', path: 'https://r2.example/private.mp3' },
      ],
    })

    // Default grant: includeMedia = false
    const gr1 = okr(await call(founder, 'grant_world_access', {
      sourceWorld: WORLD, scopeType: 'graph', scopeValue: gAudio, granteeType: 'world', granteeId: OTHER, permission: 'read',
    }))
    const other = await connect(OTHER_FOUNDER)
    const readBlocked = okr(await call(other, 'get_graph', { graphId: gAudio }))
    const audioNode1 = readBlocked.nodes.find((n) => n.id === 'a1')
    assert.equal(audioNode1.path, null)
    assert.equal(audioNode1.metadata?.mediaBlocked, true)

    // Founder still sees original audio path
    const founderRead = okr(await call(founder, 'get_graph', { graphId: gAudio }))
    assert.equal(founderRead.nodes.find((n) => n.id === 'a1').path, 'https://r2.example/private.mp3')

    // Grant with includeMedia = true unlocks audio path
    okr(await call(founder, 'revoke_world_grant', { sourceWorld: WORLD, grantId: gr1.grant.id }))
    okr(await call(founder, 'grant_world_access', {
      sourceWorld: WORLD, scopeType: 'graph', scopeValue: gAudio, granteeType: 'world', granteeId: OTHER, permission: 'read', includeMedia: true,
    }))
    const readAllowed = okr(await call(other, 'get_graph', { graphId: gAudio }))
    assert.equal(readAllowed.nodes.find((n) => n.id === 'a1').path, 'https://r2.example/private.mp3')
  })

  test('Vegvisr.org Plattform (vegvisr.org): system owner grants dynamic meta_area on platform graphs', async () => {
    const sys = await connect(SYSOWNER)
    const founder = await connect(FOUNDER)
    const other = await connect(OTHER_FOUNDER)

    // Create a private platform graph (no world) with an audio node
    const plat = okr(await call(sys, 'create_graph', {
      title: 'Platform Guide',
      metaArea: '#PLATTFORM-DELT',
      nodes: [
        { id: 't1', label: 'Intro', type: 'fulltext', info: 'Hello platform' },
        { id: 'a1', label: 'Clip', type: 'audio', info: 'Private clip', path: 'https://r2.example/plat.mp3' },
      ],
    }))
    // Without a grant, other World founder cannot open private platform graph
    assert.equal(code(await call(other, 'get_graph', { graphId: plat.graphId })), 'FORBIDDEN_GRAPH')
    // Non-systemowner cannot grant on Vegvisr.org Plattform
    assert.equal(
      code(await call(founder, 'grant_world_access', {
        sourceWorld: 'Vegvisr.org Plattform', scopeType: 'meta_area', scopeValue: '#PLATTFORM-DELT', granteeType: 'world', granteeId: OTHER, permission: 'read',
      })),
      'FORBIDDEN_GRAPH',
    )

    // Systemowner grants dynamic meta_area on 'Vegvisr.org Plattform' -> canonical 'vegvisr.org'
    const gr = okr(await call(sys, 'grant_world_access', {
      sourceWorld: 'Vegvisr.org Plattform', scopeType: 'meta_area', scopeValue: '#PLATTFORM-DELT', granteeType: 'world', granteeId: OTHER, permission: 'read',
    }))
    assert.equal(gr.grant.sourceWorld, 'vegvisr.org')

    // Recipient opens platform graph with audio blocked by default, and sees it in graph_index
    const read = okr(await call(other, 'get_graph', { graphId: plat.graphId }))
    assert.equal(read.nodes.find((n) => n.id === 'a1').path, null)
    assert.equal(read.nodes.find((n) => n.id === 'a1').metadata?.mediaBlocked, true)
    const idx = okr(await call(other, 'graph_index', { scope: 'all' }))
    assert.equal(idx.graphs.some((g) => g.graphId === plat.graphId), true)

    // Revoke immediately blocks access again
    okr(await call(sys, 'revoke_world_grant', { sourceWorld: 'vegvisr.org', grantId: gr.grant.id }))
    assert.equal(code(await call(other, 'get_graph', { graphId: plat.graphId })), 'FORBIDDEN_GRAPH')
  })
})
