/**
 * extract_page_images (2026-12-25) — streaming image extraction for author portraits.
 * Run: node --test dev-worker/test/extract-page-images.test.mjs
 *
 * The fixture imitates kerstinwhite.com/about-the-author: ~480 KB of Squarespace head scripts
 * before the body, a banner <img>, then the portrait <img> after 550 KB, with srcset width
 * variants. Chunked at awkward sizes so tags, attribute names and URLs are split across chunks.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerTools } from '../mcp/tools.js'
import { callToolForFlow } from '../flow-tools.js'
import { extractPageImages, checkPublicUrl, createImageCollector, largestFromSrcset } from '../page-images-service.js'

const CDN = 'https://images.squarespace-cdn.com/content/v1/60119d5759eaf07dac384562'
const BANNER = CDN + '/1612819246941-IM61XBQB1FVVAN0NEUD9/debby-hudson-wARyNLohqUs-unsplash.jpg'
const PORTRAIT = CDN + '/1619019616349-QEDT2OBVSO6ONRQPWENN/031016KWhite_IMG_1941FINAL%2B%25281%2529%2Bcopy%2B-%2BCopy.jpg'
const widths = (u) => [100, 300, 500, 750, 1000, 1500, 2500].map((w) => u + '?format=' + w + 'w ' + w + 'w').join(', ')

function fixtureHtml() {
  const head = '<!doctype html><html><head><title>About the Author</title>' +
    '<link rel="icon" href="/favicon.ico"><meta property="og:image" content="' + BANNER + '?format=1500w">' +
    '<script>' + 'var x = "<img src=\"https://evil.example/in-script-not-a-tag.png\">";'.padEnd(200, ' ') + '</script>' +
    '<style>' + '.a{background:url(x)}'.repeat(26000) + '</style></head><body>'
  const banner = '<img alt="" data-src="' + BANNER + '" src="' + BANNER + '" width="3750" height="3000" srcset="' + widths(BANNER) + '">'
  const middle = '<p>' + 'Kerstin E. White is a psychotherapist. '.repeat(400) + '</p>'
  const portrait = '<img data-stretch="false"\n  data-src="' + PORTRAIT + '"\n  alt="031016KWhite_IMG_1941FINAL+%281%29+copy+-+Copy.jpg"\n  src="' + PORTRAIT + '" width="2265" height="3397" srcset="' + widths(PORTRAIT) + '">'
  const noise = '<img src="/assets/logo.png"><img src="/favicon-32.png"><img src="/img/spinner.gif"><img src="data:image/gif;base64,R0lGOD"><img src="/i/icon.svg"><img src="/p.gif" width="1" height="1">' +
    '<img src="/photos/relative-portrait.jpg" data-lazy-src="/photos/relative-portrait.jpg"><img src="https://example.org/team/logo-designer-jane.jpg">'
  return head + banner + middle + portrait + noise + '</body></html>'
}

function streamOf(text, chunkSize) {
  const bytes = new TextEncoder().encode(text)
  let i = 0
  return new ReadableStream({
    pull(controller) {
      if (i >= bytes.length) return controller.close()
      controller.enqueue(bytes.slice(i, i + chunkSize))
      i += chunkSize
    },
  })
}

function fakeFetch(html, { status = 200, contentType = 'text/html;charset=utf-8', chunkSize = 1024, redirects = {} } = {}) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    if (redirects[url]) return new Response(null, { status: 302, headers: { location: redirects[url] } })
    return new Response(streamOf(html, chunkSize), { status, headers: { 'content-type': contentType } })
  }
  impl.calls = calls
  return impl
}

describe('extractPageImages — streaming extraction', () => {
  test('scans past 400 KB and finds a portrait late in a large Squarespace-like page', async () => {
    const html = fixtureHtml()
    assert.ok(html.length > 550000, 'fixture is larger than the old 400 KB cap: ' + html.length)
    assert.ok(html.indexOf('031016KWhite') > 540000, 'portrait sits after 540 KB')
    for (const chunkSize of [1024, 65536, 7, 3]) {
      const r = await extractPageImages({ url: 'https://kerstinwhite.example/about-the-author' }, { fetchImpl: fakeFetch(html, { chunkSize }) })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(r.bytesScanned, new TextEncoder().encode(html).length, 'chunk ' + chunkSize)
      const urls = r.images.map((i) => i.url)
      assert.ok(urls.includes(PORTRAIT), 'portrait found with chunk size ' + chunkSize + ': ' + JSON.stringify(urls))
      assert.ok(urls.includes(BANNER), 'banner found, clean URL without ?format')
      assert.ok(!urls.some((u) => /format=\d+w/.test(u)), 'width variants merged')
      assert.ok(!urls.some((u) => /logo|favicon|spinner|\.svg|in-script/.test(u)), 'noise filtered: ' + JSON.stringify(urls))
      assert.ok(urls.includes('https://kerstinwhite.example/photos/relative-portrait.jpg'), 'relative URL resolved')
      assert.equal(r.ogImage, BANNER)
      assert.equal(r.totalFound, r.images.length)
      assert.ok(!JSON.stringify(r).includes('<'), 'no raw HTML in the result')
    }
  })

  test('maxImages caps the list but totalFound counts all', async () => {
    const html = '<html><body>' + Array.from({ length: 30 }, (_, i) => '<img src="/p' + i + '.jpg">').join('') + '</body></html>'
    const r = await extractPageImages({ url: 'https://example.org/', maxImages: 5 }, { fetchImpl: fakeFetch(html) })
    assert.equal(r.images.length, 5)
    assert.equal(r.totalFound, 30)
    const d = await extractPageImages({ url: 'https://example.org/' }, { fetchImpl: fakeFetch(html) })
    assert.equal(d.images.length, 20)
    const big = await extractPageImages({ url: 'https://example.org/', maxImages: 500 }, { fetchImpl: fakeFetch(html) })
    assert.equal(big.images.length, 30)
  })

  test('stops at the safety ceiling on an endless stream', async () => {
    let sent = 0
    const impl = async () => new Response(new ReadableStream({
      pull(c) { sent++; c.enqueue(new TextEncoder().encode('<img src="/a' + sent + '.jpg">' + 'x'.repeat(1000))) },
    }), { headers: { 'content-type': 'text/html' } })
    const r = await extractPageImages({ url: 'https://example.org/' }, { fetchImpl: impl, maxBytes: 200000 })
    assert.equal(r.ok, true)
    assert.equal(r.truncated, true)
    assert.ok(r.bytesScanned < 300000)
  })

  test('follows redirects by hand and refuses a redirect to an internal address', async () => {
    const ok = await extractPageImages({ url: 'http://example.org/about' }, { fetchImpl: fakeFetch('<img src="/a.jpg">', { redirects: { 'http://example.org/about': 'https://www.example.org/about' } }) })
    assert.equal(ok.ok, true)
    assert.equal(ok.finalUrl, 'https://www.example.org/about')
    assert.equal(ok.images[0].url, 'https://www.example.org/a.jpg')
    const bad = await extractPageImages({ url: 'https://example.org/' }, { fetchImpl: fakeFetch('', { redirects: { 'https://example.org/': 'http://169.254.169.254/latest/' } }) })
    assert.equal(bad.ok, false)
    assert.match(bad.message, /Redirect refused/)
  })

  test('reports HTTP errors and non-HTML responses without returning a body', async () => {
    const nf = await extractPageImages({ url: 'https://example.org/missing' }, { fetchImpl: fakeFetch('<html>nope</html>', { status: 404 }) })
    assert.equal(nf.ok, false)
    assert.equal(nf.status, 404)
    const pdf = await extractPageImages({ url: 'https://example.org/a.pdf' }, { fetchImpl: fakeFetch('%PDF', { contentType: 'application/pdf' }) })
    assert.equal(pdf.ok, false)
  })
})

describe('checkPublicUrl — SSRF guard', () => {
  for (const u of ['http://127.0.0.1/', 'https://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://0x7f000001/', 'http://intranet/', 'http://db.internal/', 'http://printer.local/', 'file:///etc/passwd', 'ftp://example.org/', 'javascript:alert(1)', 'https://user:pw@example.org/', 'not a url']) {
    test('refuses ' + u, () => assert.equal(checkPublicUrl(u).ok, false))
  }
  for (const u of ['https://kerstinwhite.com/about-the-author', 'http://example.org/a?b=c']) {
    test('allows ' + u, () => assert.equal(checkPublicUrl(u).ok, true))
  }
})

describe('helpers', () => {
  test('largestFromSrcset picks the widest candidate', () => {
    assert.equal(largestFromSrcset('/a-100.jpg 100w, /a-800.jpg 800w, /a-400.jpg 400w'), '/a-800.jpg')
    assert.equal(largestFromSrcset('/a.jpg 1x, /b.jpg 2x'), '/b.jpg')
  })
  test('collector handles a tag split across many scans', () => {
    const c = createImageCollector('https://example.org/')
    let p = ''
    for (const ch of '<p>x</p><im') p = c.scan(p + ch)
    p = c.scan(p + 'g sr')
    p = c.scan(p + 'c="/late')
    p = c.scan(p + '.jpg" alt="Late">')
    c.scan(p, true)
    assert.deepEqual(c.result(10).images, [{ url: 'https://example.org/late.jpg', alt: 'Late', source: 'img' }])
  })
})

async function connect(auth) {
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerTools(server, () => ({ auth: auth.auth, env: {}, props: auth.props }))
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(b), client.connect(a)])
  return client
}
const authFor = (scope) => ({
  auth: { token: 'redacted', audience: 'https://knowledge.vegvisr.org/mcp', scope, userId: 'alice@example.com', clientId: 'test' },
  props: { userId: 'alice@example.com', email: 'alice@example.com', role: 'User', authMethod: 'oauth_otp' },
})

describe('extract_page_images — MCP tool', () => {
  test('is listed as read-only, needs graph:read, returns compact JSON', async () => {
    const html = fixtureHtml()
    const realFetch = globalThis.fetch
    globalThis.fetch = fakeFetch(html, { chunkSize: 4096 })
    try {
      const client = await connect(authFor(['graph:read']))
      const { tools } = await client.listTools()
      const t = tools.find((x) => x.name === 'extract_page_images')
      assert.ok(t, 'tool is registered')
      assert.equal(t.annotations.readOnlyHint, true)
      assert.match(t.description, /Requires the graph:read scope\./)
      const r = await client.callTool({ name: 'extract_page_images', arguments: { url: 'https://kerstinwhite.example/about-the-author' } })
      assert.notEqual(r.isError, true, JSON.stringify(r))
      assert.ok(r.structuredContent.images.some((i) => i.url === PORTRAIT))
      assert.deepEqual(Object.keys(r.structuredContent).sort(), ['bytesScanned', 'finalUrl', 'images', 'ogImage', 'status', 'success', 'totalFound', 'url'])
      const denied = await connect(authFor(['contacts:read']))
      const e = await denied.callTool({ name: 'extract_page_images', arguments: { url: 'https://kerstinwhite.example/' } })
      assert.equal(e.isError, true)
      assert.equal(e.structuredContent.requiredScope, 'graph:read')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
