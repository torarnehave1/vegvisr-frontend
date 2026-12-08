/**
 * publish_seo_page MCP tool tests (Superadmin-only static SEO page publishing).
 * Run: node --test test/publish-seo-page.test.mjs
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { freshDb, seedUsers } from './d1-adapter.mjs'
import { registerTools } from '../mcp/tools.js'
import * as gs from '../graph-service.js'

function getTool(context, toolName = 'publish_seo_page') {
  let found = null
  registerTools(
    {
      registerTool(name, config, handler) {
        if (name === toolName) found = { name, config, handler }
      },
    },
    () => context,
    {},
  )
  assert.ok(found, `${toolName} should be registered`)
  return found
}

async function seedGraph(env, { title = 'My Test Article', description = 'A concise summary.' } = {}) {
  const actor = { userId: 'u-admin', email: 'admin@vegvisr.org', role: 'Superadmin', isSuperadmin: true }
  const created = await gs.createGraph(env, {
    title,
    description,
    metaArea: '#TEST',
    nodes: [
      { id: 'n1', label: 'Intro', type: 'fulltext', info: 'Hello ![Hero](https://vegvisr.imgix.net/hero.png) world', visible: true },
    ],
    edges: [],
    actor,
  })
  assert.equal(created.ok, true, created.message)
  return created.graphId
}

describe('publish_seo_page', () => {
  test('refuses without graph:publish scope', async () => {
    const tool = getTool({
      auth: { scope: ['graph:read', 'graph:write'], clientId: 'c' },
      env: {},
      props: { userId: 'u1', email: 'admin@vegvisr.org', role: 'Superadmin' },
    })
    const res = await tool.handler({ graphId: 'g-seo-1' })
    assert.equal(res.isError, true)
    assert.equal(res.structuredContent.requiredScope, 'graph:publish')
  })

  test('refuses non-Superadmin even with graph:publish', async () => {
    const tool = getTool({
      auth: { scope: ['graph:read', 'graph:write', 'graph:publish'], clientId: 'c' },
      env: {},
      props: { userId: 'u2', email: 'user@example.com', role: 'User' },
    })
    const res = await tool.handler({ graphId: 'g-seo-1' })
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /Superadmin only/i)
  })

  test('generates SEO page via SEO_WORKER, updates metadata, and publishes graph', async () => {
    const { env: baseEnv, raw } = freshDb()
    seedUsers(raw)
    const graphId = await seedGraph(baseEnv)

    let capturedUrl = null
    let capturedBody = null
    const env = {
      ...baseEnv,
      SEO_WORKER: {
        async fetch(url, init) {
          capturedUrl = url
          capturedBody = JSON.parse(init.body)
          return new Response(
            JSON.stringify({ success: true, url: `https://seo.vegvisr.org/graph/${capturedBody.slug}`, slug: capturedBody.slug }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        },
      },
    }

    const tool = getTool({
      auth: { scope: ['graph:read', 'graph:write', 'graph:publish'], clientId: 'c' },
      env,
      props: { userId: 'u-admin', email: 'admin@vegvisr.org', role: 'Superadmin' },
    })

    const res = await tool.handler({ graphId, keywords: 'vegvisr, knowledge' })
    assert.equal(res.isError, undefined, res.content?.[0]?.text)
    assert.equal(capturedUrl, 'https://seo.vegvisr.org/generate')
    assert.equal(capturedBody.graphId, graphId)
    assert.equal(capturedBody.slug, 'my-test-article')
    assert.equal(capturedBody.title, 'My Test Article')
    assert.equal(capturedBody.description, 'A concise summary.')
    assert.equal(capturedBody.ogImage, 'https://vegvisr.imgix.net/hero.png')
    assert.equal(capturedBody.keywords, 'vegvisr, knowledge')
    assert.equal(capturedBody.createdByApp, 'vegvisr-mcp')

    assert.equal(res.structuredContent.seoUrl, 'https://seo.vegvisr.org/graph/my-test-article')
    assert.equal(res.structuredContent.publicationState, 'published')
    assert.equal(res.structuredContent.newVersion, 2)

    const saved = await baseEnv.vegvisr_org.prepare('SELECT data FROM knowledge_graphs WHERE id = ?').bind(graphId).first()
    const parsed = JSON.parse(saved.data)
    assert.equal(parsed.metadata.seoSlug, 'my-test-article')
    assert.equal(parsed.metadata.seoDescription, 'A concise summary.')
    assert.equal(parsed.metadata.seoOgImage, 'https://vegvisr.imgix.net/hero.png')
    assert.equal(parsed.metadata.seoKeywords, 'vegvisr, knowledge')
    assert.equal(parsed.metadata.publicationState, 'published')
  })

  test('rejects invalid slug', async () => {
    const { env, raw } = freshDb()
    seedUsers(raw)
    const graphId = await seedGraph(env)

    const tool = getTool({
      auth: { scope: ['graph:read', 'graph:write', 'graph:publish'], clientId: 'c' },
      env,
      props: { userId: 'u-admin', email: 'admin@vegvisr.org', role: 'Superadmin' },
    })

    const res = await tool.handler({ graphId, slug: 'Bad Slug!' })
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /Invalid slug/i)
  })
})

describe('unpublish_seo_page', () => {
  test('refuses non-Superadmin', async () => {
    const tool = getTool(
      {
        auth: { scope: ['graph:read', 'graph:write', 'graph:publish'], clientId: 'c' },
        env: {},
        props: { userId: 'u2', email: 'user@example.com', role: 'User' },
      },
      'unpublish_seo_page',
    )
    const res = await tool.handler({ graphId: 'g-seo-1' })
    assert.equal(res.isError, true)
    assert.match(res.content[0].text, /Superadmin only/i)
  })

  test('deletes SEO page via SEO_WORKER, clears seoSlug, and sets publicationState to private', async () => {
    const { env: baseEnv, raw } = freshDb()
    seedUsers(raw)
    const graphId = await seedGraph(baseEnv)

    let lastCall = null
    const env = {
      ...baseEnv,
      SEO_WORKER: {
        async fetch(url, init) {
          const body = JSON.parse(init.body)
          lastCall = { url, body }
          if (url.endsWith('/generate')) {
            return new Response(
              JSON.stringify({ success: true, url: `https://seo.vegvisr.org/graph/${body.slug}`, slug: body.slug }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (url.endsWith('/delete')) {
            return new Response(
              JSON.stringify({ success: true, graphId: body.graphId, host: 'seo.vegvisr.org', deletedSlugs: [body.slug] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          return new Response('Not found', { status: 404 })
        },
      },
    }

    const ctx = {
      auth: { scope: ['graph:read', 'graph:write', 'graph:publish'], clientId: 'c' },
      env,
      props: { userId: 'u-admin', email: 'admin@vegvisr.org', role: 'Superadmin' },
    }
    const pub = getTool(ctx, 'publish_seo_page')
    const unpub = getTool(ctx, 'unpublish_seo_page')

    const pubRes = await pub.handler({ graphId })
    assert.equal(pubRes.isError, undefined, pubRes.content?.[0]?.text)

    // Verify get_graph and get_graph_links now surface seoSlug / seoUrl / seoRawUrl
    const getGraph = getTool(ctx, 'get_graph')
    const graphRes = await getGraph.handler({ graphId })
    assert.equal(graphRes.structuredContent.seoSlug, 'my-test-article')
    assert.equal(graphRes.structuredContent.seoUrl, 'https://seo.vegvisr.org/graph/my-test-article')
    assert.match(graphRes.content[0].text, /SEO slug: my-test-article/)

    const getLinks = getTool(ctx, 'get_graph_links')
    const linksRes = await getLinks.handler({ graphId })
    assert.equal(linksRes.structuredContent.seoSlug, 'my-test-article')
    assert.equal(linksRes.structuredContent.seoUrl, 'https://seo.vegvisr.org/graph/my-test-article')
    assert.equal(linksRes.structuredContent.seoRawUrl, 'https://seo.vegvisr.org/graph/my-test-article/raw')
    assert.match(linksRes.content[0].text, /SEO slug: my-test-article/)

    const unpubRes = await unpub.handler({ graphId, clearAllSeoMetadata: true })
    assert.equal(unpubRes.isError, undefined, unpubRes.content?.[0]?.text)
    assert.equal(lastCall.url, 'https://seo.vegvisr.org/delete')
    assert.equal(lastCall.body.graphId, graphId)
    assert.equal(lastCall.body.slug, 'my-test-article')
    assert.equal(unpubRes.structuredContent.publicationState, 'private')
    assert.equal(unpubRes.structuredContent.removedSlug, 'my-test-article')
    assert.deepEqual(unpubRes.structuredContent.deletedSlugs, ['my-test-article'])

    const saved = await baseEnv.vegvisr_org.prepare('SELECT data FROM knowledge_graphs WHERE id = ?').bind(graphId).first()
    const parsed = JSON.parse(saved.data)
    assert.equal(parsed.metadata.seoSlug, null)
    assert.equal(parsed.metadata.seoDescription, null)
    assert.equal(parsed.metadata.seoOgImage, null)
    assert.equal(parsed.metadata.seoKeywords, null)
    assert.equal(parsed.metadata.publicationState, 'private')
  })
})
