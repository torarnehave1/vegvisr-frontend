/**
 * SEO Worker - Static Page Generator
 *
 * This Cloudflare Worker generates static HTML pages for knowledge graphs
 * with proper Open Graph tags for Facebook sharing and SEO meta tags for Google indexing.
 *
 * Features:
 * - Detects crawlers (Facebook, Google, Twitter, etc.)
 * - Generates SEO-optimized HTML with meta tags
 * - Stores static pages in KV storage
 * - Serves different content to crawlers vs. users
 * - Supports custom domains via branding
 */

// A World's own SEO host: seo.<World domain> (e.g. seo.enkelendring.no), attached to that World's
// brand proxy, which passes it through to this worker with x-original-hostname set (2026-12-04).
// Its pages live under their own KV keys, so a World's slugs never collide with the platform's or
// another World's, and every URL in the page (canonical, og:url) names the World's host.
const PLATFORM_SEO_HOST = 'seo.vegvisr.org'
const WORLD_PUBLISH_SECRET_PREFIX = 'world-publish-secret:'

async function worldSeoMode(worldHost) {
  try {
    const res = await fetch(`https://${worldHost}/health`, { headers: { Accept: 'application/json' } })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    return data && typeof data.store === 'string' ? data.store : null
  } catch {
    return null
  }
}

async function getWorldPublishSecret(env, world) {
  const normalized = String(world || '').trim().toLowerCase()
  if (env.WORLD_TEMPLATES && normalized) {
    const secret = await env.WORLD_TEMPLATES.get(WORLD_PUBLISH_SECRET_PREFIX + normalized)
    if (secret) return secret
  }
  return env.HTML_PUBLISH_SECRET || null
}

async function signWorldPublishToken(hostname, secret) {
  const toB64Url = (bytes) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const enc = new TextEncoder()
  const header = toB64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const payload = toB64Url(
    enc.encode(
      JSON.stringify({
        uid: 'seo-worker',
        appId: 'seo-worker',
        hostname,
        scope: ['save', 'delete'],
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    )
  )
  const data = `${header}.${payload}`
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
  return `${data}.${toB64Url(sig)}`
}

function worldSeoHost(host) {
  const h = String(host || '').trim().toLowerCase()
  if (!h || h === PLATFORM_SEO_HOST) return null
  return /^seo\.[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) ? h : null
}

const pageKey = (host, slug) => (host ? `host:${host}:graph:${slug}` : `graph:${slug}`)
const mappingKey = (host, graphId) => (host ? `host:${host}:mapping:${graphId}` : `mapping:${graphId}`)

// The host a /graph/ request was made on: a World's brand proxy says so in x-original-hostname.
function servedWorldHost(request, url) {
  return worldSeoHost(request.headers.get('x-original-hostname') || url.hostname)
}

async function kgFetch(env, target, init) {
  return env?.KG_WORKER ? env.KG_WORKER.fetch(target, init) : fetch(target, init)
}

// The World's name and logo, from the same /branding.json its own hosts answer. Never throws.
async function fetchWorldBrand(world, host) {
  for (const h of [host, `editor.${world}`]) {
    try {
      const r = await fetch(`https://${h}/branding.json`, { cf: { cacheTtl: 300 } })
      if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) continue
      const b = await r.json()
      const name = b?.brand?.name
      if (name && name !== 'Vegvisr') return { name, logoUrl: b?.brand?.logoUrl || '' }
    } catch {
      // try the next host
    }
  }
  return { name: world, logoUrl: '' }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const pathname = url.pathname

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Token, Authorization',
    }

    // Handle OPTIONS for CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: corsHeaders,
      })
    }

    // Route: Generate static page (POST)
    if (pathname === '/generate' && request.method === 'POST') {
      return handleGenerate(request, env, corsHeaders)
    }

    // Route: Delete static page & graphId->slug mapping (POST /delete)
    if (pathname === '/delete' && request.method === 'POST') {
      return handleDelete(request, env, corsHeaders)
    }

    // Route: Serve static page (GET /graph/{slug})
    if (pathname.startsWith('/graph/')) {
      return handleGraphPage(request, env, url, corsHeaders)
    }

    // Route: Look up SEO metadata by graphId (GET /meta-by-graph?graphId=...)
    // Used by clients that only have the raw graphId (e.g. gnew-viewer share
    // links, which carry ?graphId= not a slug) and want the same
    // title/description/ogImage a slug-based /graph/{slug}?format=json call
    // would return, without knowing the slug.
    if (pathname === '/meta-by-graph' && request.method === 'GET') {
      return handleMetaByGraphId(request, env, url, corsHeaders)
    }

    // Route: Album share page (GET /album/{name} or /album?name=)
    if (pathname.startsWith('/album')) {
      return handleAlbumPage(request, env, url, corsHeaders)
    }

    // Route: robots.txt & sitemap.xml for dedicated World-owned seo-worker
    if (pathname === '/robots.txt' && request.method === 'GET') {
      const host = env.WORLD_DOMAIN ? `seo.${env.WORLD_DOMAIN}` : url.hostname
      return new Response(
        `User-agent: *\nAllow: /\nSitemap: https://${host}/sitemap.xml\n`,
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } }
      )
    }

    if (pathname === '/sitemap.xml' && request.method === 'GET' && env.SEO_PAGES) {
      const host = env.WORLD_DOMAIN ? `seo.${env.WORLD_DOMAIN}` : servedWorldHost(request, url)
      const prefix = host ? `host:${host}:graph:` : 'graph:'
      const locHost = host || PLATFORM_SEO_HOST
      const listed = await env.SEO_PAGES.list({ prefix })
      const urls = []
      for (const k of listed.keys || []) {
        const s = k.name.slice(prefix.length)
        if (!s) continue
        urls.push(`  <url><loc>https://${locHost}/graph/${s}</loc></url>`)
      }
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`
      return new Response(xml, {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=600' },
      })
    }

    // Route: Health check
    if (pathname === '/health') {
      return new Response(
        JSON.stringify(
          env.WORLD_DOMAIN
            ? { status: 'ok', service: 'seo-worker', world: env.WORLD_DOMAIN, store: 'world-seo-worker' }
            : { status: 'ok', service: 'seo-worker' }
        ),
        {
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      )
    }

    // 404 for unknown routes
    return new Response('Not Found', { status: 404, headers: corsHeaders })
  },
}

/**
 * Generate and store a static page
 */
async function handleGenerate(request, env, corsHeaders) {
  try {
    const data = await request.json()
    const {
      graphId,
      slug,
      title,
      description,
      ogImage,
      keywords,
      graphData,
      createdByApp,
      host: requestedHost,
    } = data

    // Detect origin domain from request headers (for reverse proxy support)
    // Priority: x-forwarded-host > origin header > default
    const requestHeaders = request.headers
    let originDomain = 'www.vegvisr.org' // Default fallback

    const xForwardedHost = requestHeaders.get('x-forwarded-host')
    const originHeader = requestHeaders.get('origin')
    const refererHeader = requestHeaders.get('referer')

    if (xForwardedHost) {
      originDomain = xForwardedHost
      console.log('Using x-forwarded-host for origin:', originDomain)
    } else if (originHeader) {
      try {
        const originUrl = new URL(originHeader)
        originDomain = originUrl.hostname
        console.log('Using origin header for domain:', originDomain)
      } catch (e) {
        console.log('Could not parse origin header:', e)
      }
    } else if (refererHeader) {
      try {
        const refererUrl = new URL(refererHeader)
        originDomain = refererUrl.hostname
        console.log('Using referer header for domain:', originDomain)
      } catch (e) {
        console.log('Could not parse referer header:', e)
      }
    }

    console.log('Detected origin domain:', originDomain)

    // Validate required fields
    if (!graphId || !slug || !title || !description) {
      return new Response(
        JSON.stringify({ error: 'Missing required fields' }),
        {
          status: 400,
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
          },
        }
      )
    }

    // A page for a World's own SEO host. Only for a graph that lives in that World, checked with the
    // caller's own credential against the knowledge-graph worker — never taken from the request.
    let worldHost = null
    let world = null
    let brand = null
    if (requestedHost && String(requestedHost).toLowerCase() !== PLATFORM_SEO_HOST) {
      worldHost = worldSeoHost(requestedHost)
      if (!worldHost) {
        return new Response(
          JSON.stringify({ error: `"${requestedHost}" is not a World SEO host (seo.<World domain>).` }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      world = worldHost.slice('seo.'.length)
      const token = request.headers.get('X-API-Token') || ''
      const check = await kgFetch(env, `https://knowledge.vegvisr.org/getknowgraph?id=${encodeURIComponent(graphId)}`, {
        headers: token ? { 'X-API-Token': token } : {},
      })
      const graphWorld = String(check.headers.get('X-Graph-World') || '').toLowerCase()
      if (!check.ok || graphWorld !== world) {
        const reason = !check.ok
          ? `the graph could not be read with your sign-in (${check.status})`
          : `the graph lives in ${graphWorld || 'the platform, not a World'}`
        return new Response(
          JSON.stringify({ error: `Not published on ${worldHost}: ${reason}.` }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      brand = await fetchWorldBrand(world, worldHost)
    }

    const worldPage = worldHost
      ? {
          canonicalUrl: `https://${worldHost}/graph/${slug}`,
          siteName: brand.name,
          logoUrl: brand.logoUrl,
          viewUrl: `https://editor.${world}/view?graphId=${encodeURIComponent(graphId)}`,
          homeUrl: `https://${world}`,
        }
      : {}

    // World-owned SEO: if this is the platform seo-worker (no env.WORLD_DOMAIN), delegate to the
    // World's own seo-worker (store === 'world-seo-worker') or brand-proxy KV (store === 'world-kv')
    // and never store the World's page in the platform SEO_PAGES KV.
    const worldMode = !env.WORLD_DOMAIN && worldHost ? await worldSeoMode(worldHost) : null
    if (worldMode === 'world-seo-worker') {
      const token = request.headers.get('X-API-Token') || ''
      const fwdRes = await fetch(`https://${worldHost}/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-API-Token': token } : {}),
        },
        body: JSON.stringify(data),
      })
      const fwdBody = await fwdRes.text()
      return new Response(fwdBody, {
        status: fwdRes.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Generate the static HTML with dynamic origin domain
    const html = generateStaticHTML({
      graphId,
      slug,
      title,
      description,
      ogImage,
      keywords,
      graphData,
      originDomain, // Pass the detected domain
      ...worldPage,
    })

    if (worldMode === 'world-kv') {
      const secret = await getWorldPublishSecret(env, world)
      if (!secret) {
        return new Response(
          JSON.stringify({ error: `No publish secret configured for World ${world}.` }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const pubToken = await signWorldPublishToken(worldHost, secret)
      const pubRes = await fetch(`https://${worldHost}/__seo/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Publish-Token': pubToken,
        },
        body: JSON.stringify({
          hostname: worldHost,
          graphId,
          slug,
          title,
          description,
          ogImage,
          keywords,
          html,
          viewUrl: worldPage.viewUrl,
          canonicalUrl: worldPage.canonicalUrl,
        }),
      })
      const pubBody = await pubRes.json().catch(() => null)
      if (!pubRes.ok || !pubBody?.ok) {
        return new Response(
          JSON.stringify({
            error: `World SEO publish failed on ${worldHost} (${pubRes.status}): ${pubBody?.error || 'unknown error'}`,
          }),
          { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      // If this graph previously had a page on the platform host, redirect it to the World's page.
      if (env.SEO_PAGES) {
        try {
          const platformSlug = await env.SEO_PAGES.get(mappingKey(null, graphId))
          if (platformSlug) {
            const old = JSON.parse((await env.SEO_PAGES.get(pageKey(null, platformSlug))) || 'null')
            if (old && old.graphId === graphId) {
              await env.SEO_PAGES.put(
                pageKey(null, platformSlug),
                JSON.stringify({
                  graphId,
                  slug: platformSlug,
                  title,
                  description,
                  ogImage,
                  redirectToUrl: worldPage.canonicalUrl,
                  movedAt: new Date().toISOString(),
                })
              )
            }
          }
        } catch (e) {
          console.error('Platform redirect update failed:', e)
        }
      }

      return new Response(
        JSON.stringify({
          success: true,
          url: worldPage.canonicalUrl,
          slug,
          store: 'world-kv',
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Store in KV (if env.SEO_PAGES is configured)
    console.log('Checking KV binding:', !!env.SEO_PAGES)
    if (env.SEO_PAGES) {
      try {
        const pageData = {
          graphId,
          slug,
          title,
          description,
          ogImage,
          keywords,
          html,
          createdByApp: createdByApp || 'gnew-viewer',
          createdAt: new Date().toISOString(),
          ...(worldHost ? { host: worldHost, world, ...worldPage } : {}),
        }

        // A graph republished under a new slug leaves its old page behind. Turn
        // the old key into a redirect so the old URL follows the graph instead
        // of serving a stale copy forever.
        const previousSlug = await env.SEO_PAGES.get(mappingKey(worldHost, graphId))
        if (previousSlug && previousSlug !== slug) {
          console.log('Slug changed, redirecting old slug:', previousSlug, '->', slug)
          await env.SEO_PAGES.put(
            pageKey(worldHost, previousSlug),
            JSON.stringify({ graphId, redirectTo: slug, movedAt: new Date().toISOString() })
          )
        }

        console.log('Storing page data for slug:', slug)
        await env.SEO_PAGES.put(pageKey(worldHost, slug), JSON.stringify(pageData))

        // Also store a mapping from graphId to slug
        console.log('Storing mapping for graphId:', graphId)
        await env.SEO_PAGES.put(mappingKey(worldHost, graphId), slug)

        // The graph's earlier page on the platform host (seo.vegvisr.org/graph/<slug>) now points
        // at the World's page, so the two never compete in search (architect, 2026-12-04). The
        // platform mapping is kept, so a later republish under a new World slug moves the target.
        // The record keeps title/description/ogImage, so /meta-by-graph still answers.
        if (worldHost) {
          const platformSlug = await env.SEO_PAGES.get(mappingKey(null, graphId))
          if (platformSlug) {
            const old = JSON.parse((await env.SEO_PAGES.get(pageKey(null, platformSlug))) || 'null')
            if (old && old.graphId === graphId) {
              await env.SEO_PAGES.put(
                pageKey(null, platformSlug),
                JSON.stringify({
                  graphId,
                  slug: platformSlug,
                  title,
                  description,
                  ogImage,
                  redirectToUrl: worldPage.canonicalUrl,
                  movedAt: new Date().toISOString(),
                })
              )
              console.log('Platform page redirected to World page:', platformSlug, '->', worldPage.canonicalUrl)
            }
          }
        }

        console.log('Successfully stored data in KV')
      } catch (kvError) {
        console.error('KV storage error:', kvError)
        // Continue execution even if KV fails
      }
    } else {
      console.log('No KV binding available - data not stored')
    }

    return new Response(
      JSON.stringify({
        success: true,
        url: `https://${worldHost || PLATFORM_SEO_HOST}/graph/${slug}`,
        slug,
      }),
      {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    )
  } catch (error) {
    console.error('Error generating static page:', error)
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
        },
      }
    )
  }
}

/**
 * Delete a static SEO page and its graphId -> slug mapping from KV.
 * Requires a valid X-API-Token that can read the graph via knowledge.vegvisr.org.
 */
async function handleDelete(request, env, corsHeaders) {
  try {
    const token = request.headers.get('X-API-Token') || ''
    if (!token) {
      return new Response(
        JSON.stringify({ error: 'Authentication required (X-API-Token).' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const body = await request.json().catch(() => ({}))
    const { graphId, slug: requestedSlug, host: requestedHost } = body || {}
    if (!graphId) {
      return new Response(
        JSON.stringify({ error: 'Missing required field: graphId' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    let worldHost = null
    let world = null
    if (requestedHost && String(requestedHost).toLowerCase() !== PLATFORM_SEO_HOST) {
      worldHost = worldSeoHost(requestedHost)
      if (!worldHost) {
        return new Response(
          JSON.stringify({ error: `"${requestedHost}" is not a World SEO host (seo.<World domain>).` }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      world = worldHost.slice('seo.'.length)
    }

    const check = await kgFetch(env, `https://knowledge.vegvisr.org/getknowgraph?id=${encodeURIComponent(graphId)}`, {
      headers: { 'X-API-Token': token },
    })
    if (!check.ok) {
      return new Response(
        JSON.stringify({ error: `Graph ${graphId} could not be verified with your sign-in (${check.status}).` }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (world) {
      const graphWorld = String(check.headers.get('X-Graph-World') || '').toLowerCase()
      if (graphWorld !== world) {
        return new Response(
          JSON.stringify({ error: `Not deleted on ${worldHost}: the graph lives in ${graphWorld || 'the platform, not a World'}.` }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    const deletedSlugs = []
    const delWorldMode = !env.WORLD_DOMAIN && worldHost ? await worldSeoMode(worldHost) : null
    if (delWorldMode === 'world-seo-worker') {
      const fwdRes = await fetch(`https://${worldHost}/delete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Token': token,
        },
        body: JSON.stringify(body),
      })
      const fwdBody = await fwdRes.text()
      return new Response(fwdBody, {
        status: fwdRes.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    if (delWorldMode === 'world-kv') {
      const secret = await getWorldPublishSecret(env, world)
      if (!secret) {
        return new Response(
          JSON.stringify({ error: `No publish secret configured for World ${world}.` }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      const pubToken = await signWorldPublishToken(worldHost, secret)
      const unpubRes = await fetch(`https://${worldHost}/__seo/unpublish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Publish-Token': pubToken,
        },
        body: JSON.stringify({ hostname: worldHost, graphId, slug: requestedSlug || '' }),
      })
      const unpubBody = await unpubRes.json().catch(() => null)
      if (unpubRes.ok && unpubBody?.slug) deletedSlugs.push(unpubBody.slug)
    }
    if (env.SEO_PAGES) {
      const mappedSlug = await env.SEO_PAGES.get(mappingKey(worldHost, graphId))
      const slugs = new Set([mappedSlug, requestedSlug].filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().toLowerCase()))
      for (const s of slugs) {
        await env.SEO_PAGES.delete(pageKey(worldHost, s))
        deletedSlugs.push(s)
      }
      await env.SEO_PAGES.delete(mappingKey(worldHost, graphId))

      // If deleting a World page, also clean up any earlier platform redirect for the same graph.
      if (worldHost) {
        const platformSlug = await env.SEO_PAGES.get(mappingKey(null, graphId))
        if (platformSlug) {
          const old = JSON.parse((await env.SEO_PAGES.get(pageKey(null, platformSlug))) || 'null')
          if (!old || old.graphId === graphId) {
            await env.SEO_PAGES.delete(pageKey(null, platformSlug))
          }
          await env.SEO_PAGES.delete(mappingKey(null, graphId))
        }
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        graphId,
        host: worldHost || PLATFORM_SEO_HOST,
        deletedSlugs,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('Error deleting static page:', error)
    return new Response(
      JSON.stringify({ error: error.message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
}

/**
 * Serve a static page or redirect to Vue app
 * Supports explicit static modes for ingestion tools:
 * - /graph/{slug}?static=1
 * - /graph/{slug}/raw
 */
async function handleGraphPage(request, env, url, corsHeaders) {
  const pathToken = url.pathname.split('/graph/')[1] || ''
  const normalizedPath = pathToken.replace(/^\/+|\/+$/g, '')
  const isRawRoute = normalizedPath.endsWith('/raw')
  const slug = isRawRoute
    ? normalizedPath.slice(0, -4).replace(/\/+$/g, '')
    : normalizedPath

  if (!slug) {
    return new Response('Not Found', { status: 404, headers: corsHeaders })
  }

  // Try to get the page from KV
  const worldHost = servedWorldHost(request, url)
  let pageData = null
  console.log('Looking for slug:', slug)
  console.log('KV binding available:', !!env.SEO_PAGES)

  if (env.SEO_PAGES) {
    try {
      const stored = await env.SEO_PAGES.get(pageKey(worldHost, slug))
      console.log('KV get result for graph:' + slug + ':', stored ? 'found' : 'not found')
      if (stored) {
        pageData = JSON.parse(stored)
        console.log('Parsed page data:', { title: pageData.title, graphId: pageData.graphId })
      }
    } catch (kvError) {
      console.error('KV retrieval error:', kvError)
    }
  }

  if (!pageData) {
    console.log('No page data found for slug:', slug)
    return new Response('Page not found', { status: 404, headers: corsHeaders })
  }

  // Old slug of a graph that has since been republished under another one.
  // A platform page whose graph has since been published on its World's own SEO host.
  // ?format=json still answers from the record (it keeps title, description, ogImage).
  if (pageData.redirectToUrl && (url.searchParams.get('format') || '').toLowerCase() !== 'json') {
    return new Response(null, {
      status: 301,
      headers: { ...corsHeaders, Location: `${pageData.redirectToUrl}${isRawRoute ? '/raw' : ''}` },
    })
  }

  if (pageData.redirectTo && pageData.redirectTo !== slug) {
    const target = new URL(url)
    if (worldHost) target.host = worldHost
    target.pathname = `/graph/${pageData.redirectTo}${isRawRoute ? '/raw' : ''}`
    return new Response(null, {
      status: 301,
      headers: { ...corsHeaders, Location: target.toString() },
    })
  }

  const wantsJson = (url.searchParams.get('format') || '').toLowerCase() === 'json'
  if (wantsJson) {
    return new Response(
      JSON.stringify({
        graphId: pageData.graphId,
        slug: pageData.slug || slug,
        title: pageData.title,
        description: pageData.description,
        ogImage: pageData.ogImage || null,
      }),
      {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=3600',
        },
      }
    )
  }

  const userAgent = request.headers.get('User-Agent') || ''
  console.log('User-Agent:', userAgent)

  // Detect if this is a crawler
  const isCrawler = detectCrawler(userAgent)
  const forceStatic = ['1', 'true', 'yes'].includes((url.searchParams.get('static') || '').toLowerCase())
  const shouldServeStatic = isCrawler || forceStatic || isRawRoute
  console.log('Is crawler:', isCrawler)
  console.log('Force static mode:', forceStatic)
  console.log('Raw route mode:', isRawRoute)

  if (isRawRoute) {
    console.log('Serving raw route with full graph HTML')

    // Regenerate from live graph data so /raw always reflects the latest nodes.
    if (pageData.graphId) {
      try {
        const liveGraphData = await fetchLiveGraphData(pageData.graphId, env)
        if (liveGraphData) {
          const liveNodeCount = Array.isArray(liveGraphData.nodes) ? liveGraphData.nodes.length : 0
          const rawHtml = generateStaticHTML({
            graphId: pageData.graphId,
            slug: pageData.slug || slug,
            title: pageData.title,
            description: pageData.description,
            ogImage: pageData.ogImage,
            keywords: pageData.keywords,
            graphData: liveGraphData,
            originDomain: url.hostname,
            ...(pageData.host ? {
              canonicalUrl: pageData.canonicalUrl,
              siteName: pageData.siteName,
              logoUrl: pageData.logoUrl,
              viewUrl: pageData.viewUrl,
              homeUrl: pageData.homeUrl,
            } : {}),
            maxNodes: Number.POSITIVE_INFINITY,
            maxNodeInfoLength: null,
            includeHiddenNodes: true,
          })

          return new Response(rawHtml, {
            status: 200,
            headers: {
              ...corsHeaders,
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'x-seo-raw-source': 'live-graph',
              'x-seo-raw-node-count': String(liveNodeCount),
            },
          })
        }
      } catch (error) {
        console.error('Failed to regenerate raw HTML from live graph:', error)
      }
    }

    // Fallback to stored static page if live regeneration fails.
    return new Response(pageData.html, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'x-seo-raw-source': 'kv-fallback',
      },
    })
  }

  if (shouldServeStatic) {
    console.log('Serving static HTML')
    // Serve the static HTML to crawlers
    return new Response(pageData.html, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      },
    })
  } else {
    console.log('Redirecting regular user to app')
    // Redirect based on which app created the page
    let redirectUrl
    const createdByApp = pageData.createdByApp || 'gnew-viewer'
    console.log('Page created by:', createdByApp)

    if (pageData.viewUrl) {
      // A World's page: open it in the editor on the World's own host.
      redirectUrl = pageData.viewUrl
    } else if (createdByApp === 'knowledge-editor') {
      // Knowledge-Editor: redirect to view-only mode
      redirectUrl = `https://editor.vegvisr.org/view?graphId=${pageData.graphId}`
    } else {
      // GNewViewer or other: redirect to GNewViewer
      let appDomain = 'www.vegvisr.org'
      if (url.hostname.includes('universi.no')) {
        appDomain = 'universi.no'
      }
      redirectUrl = `https://${appDomain}/gnew-viewer?graphId=${pageData.graphId}`
    }

    console.log('Redirect URL:', redirectUrl)
    return Response.redirect(redirectUrl, 302)
  }
}

/**
 * Look up SEO metadata for a graph by its graphId, using the graphId->slug
 * mapping written by handleGenerate. Returns 404 if no SEO page was ever
 * generated for this graph (caller should fall back to raw graph data).
 */
async function handleMetaByGraphId(request, env, url, corsHeaders) {
  const graphId = url.searchParams.get('graphId')
  if (!graphId) {
    return new Response(JSON.stringify({ error: 'graphId required' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  if (!env.SEO_PAGES) {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const slug = await env.SEO_PAGES.get(`mapping:${graphId}`)
  if (!slug) {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const stored = await env.SEO_PAGES.get(`graph:${slug}`)
  if (!stored) {
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const pageData = JSON.parse(stored)
  return new Response(
    JSON.stringify({
      graphId: pageData.graphId,
      slug: pageData.slug || slug,
      title: pageData.title,
      description: pageData.description,
      ogImage: pageData.ogImage || null,
    }),
    {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
      },
    }
  )
}

// Through the service binding: a public-URL fetch from this worker to knowledge.vegvisr.org (same
// zone) answers 522, so /raw served the stored snapshot every time (seen 2026-11-25, three of three
// graphs: "Failed to fetch graph …: 522", x-seo-raw-source: kv-fallback).
async function fetchLiveGraphData(graphId, env) {
  const endpoint = `https://knowledge.vegvisr.org/getknowgraph?id=${encodeURIComponent(graphId)}`
  const response = env?.KG_WORKER ? await env.KG_WORKER.fetch(endpoint) : await fetch(endpoint)

  if (!response.ok) {
    throw new Error(`Failed to fetch graph ${graphId}: ${response.status}`)
  }

  const graphData = await response.json()
  return graphData && Array.isArray(graphData.nodes) ? graphData : null
}

async function handleAlbumPage(request, _env, url, corsHeaders) {
  const pathToken = url.pathname.startsWith('/album/')
    ? url.pathname.slice('/album/'.length)
    : ''
  const albumName = decodeURIComponent(url.searchParams.get('name') || '').trim()
  const shareId = decodeURIComponent(pathToken || url.searchParams.get('share') || '').trim()

  if (!albumName && !shareId) {
    return new Response('Not Found', { status: 404, headers: corsHeaders })
  }

  let album = null
  if (_env?.PHOTO_ALBUMS) {
    const list = await _env.PHOTO_ALBUMS.list({ prefix: 'album:' })
    for (const entry of list.keys) {
      const stored = await _env.PHOTO_ALBUMS.get(entry.name)
      if (!stored) continue
      try {
        const parsed = JSON.parse(stored)
        if (shareId && parsed?.shareId === shareId) {
          album = parsed
          break
        }
        if (!shareId && albumName && parsed?.name === albumName) {
          album = parsed
          break
        }
      } catch {
        // ignore
      }
    }
  }

  if (!album) {
    return new Response('Album not found', { status: 404, headers: corsHeaders })
  }

  if (!album?.isShared) {
    return new Response('Album not shared', { status: 404, headers: corsHeaders })
  }
  const images = Array.isArray(album?.images) ? album.images : []
  const coverKey = album?.seoImageKey || images[0] || ''
  const baseUrl = 'https://vegvisr.imgix.net/'
  const coverUrl = coverKey
    ? `${baseUrl}${coverKey}?w=1200&h=630&fit=crop&auto=compress,format&q=80`
    : `${baseUrl}default-og-image.jpg?w=1200&h=630&fit=crop&auto=compress,format&q=80`

  const resolvedName = album?.name || albumName
  const title = album?.seoTitle || `Album: ${resolvedName}`
  const description =
    album?.seoDescription || `${images.length} photo${images.length === 1 ? '' : 's'}`
  const resolvedShareId = shareId || album?.shareId || ''
  const shareUrl = resolvedShareId
    ? `https://seo.vegvisr.org/album/${encodeURIComponent(resolvedShareId)}`
    : `https://seo.vegvisr.org/album/${encodeURIComponent(resolvedName)}`

  const userAgent = request.headers.get('User-Agent') || ''
  const isCrawler = detectCrawler(userAgent)

  if (isCrawler) {
    const html = generateAlbumHTML({
      title,
      description,
      albumName: resolvedName,
      coverUrl,
      shareUrl,
      imageCount: images.length,
    })
    return new Response(html, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      },
    })
  }

  const redirectUrl = resolvedShareId
    ? `https://photos.vegvisr.org/share/${encodeURIComponent(resolvedShareId)}`
    : `https://photos.vegvisr.org/share/${encodeURIComponent(resolvedName)}`
  return Response.redirect(redirectUrl, 302)
}

/**
 * Detect if the request is from a crawler
 */
function detectCrawler(userAgent) {
  const crawlerPatterns = [
    'NotebookLM',
    'facebookexternalhit',
    'Facebot',
    'Twitterbot',
    'LinkedInBot',
    'Slackbot',
    'WhatsApp',
    'Googlebot',
    'Bingbot',
    'Slurp', // Yahoo
    'DuckDuckBot',
    'Baiduspider',
    'YandexBot',
    'crawler',
    'spider',
    'bot',
  ]

  const lowerUA = userAgent.toLowerCase()
  return crawlerPatterns.some(pattern => lowerUA.includes(pattern.toLowerCase()))
}

/**
 * Generate static HTML with SEO and Open Graph tags
 */
function generateStaticHTML(options) {
  const {
    graphId,
    slug,
    title,
    description,
    ogImage,
    keywords,
    graphData,
    originDomain = 'www.vegvisr.org', // Default fallback
    maxNodes = Number.POSITIVE_INFINITY,
    maxNodeInfoLength = null,
    includeHiddenNodes = false,
    // Set for a World's own SEO host (seo.<World domain>); otherwise the platform's values.
    canonicalUrl = null,
    siteName: worldSiteName = null,
    logoUrl = null,
    viewUrl = null,
    homeUrl = null,
  } = options

  // seo.vegvisr.org is the canonical graph URL, except for a World's page, which is canonical on
  // the World's own seo.<domain>. The originDomain is only used for branding/siteName.
  const url = canonicalUrl || `https://seo.vegvisr.org/graph/${slug}`
  const siteName = worldSiteName
    ? escapeHtml(worldSiteName)
    : originDomain === 'www.universi.no' || originDomain === 'universi.no'
      ? 'Universi'
      : 'Vegvisr Org'
  const interactiveUrl = viewUrl || `https://${originDomain}/gnew-viewer?graphId=${graphId}`
  const siteHome = homeUrl || `https://${originDomain}`
  const defaultImage = 'https://vegvisr.imgix.net/default-og-image.jpg?w=1200&h=630&fit=crop&auto=compress,format'

  // Facebook requires minimum 200x200px, recommends 1200x630px for optimal display

  // Ensure we always have a valid, accessible image URL with proper dimensions for Facebook
  // Fall back to the first image found in the graph itself (image node,
  // IMAGEQUOTE background, markdown or inline <img>) when no OG image was
  // picked in the editor - otherwise a graph whose only picture lives inside
  // an IMAGEQUOTE shares with the generic default image.
  const resolvedOgImage = ogImage && ogImage.startsWith('http')
    ? ogImage
    : extractGraphImage(graphData)

  let imageUrl = defaultImage
  if (resolvedOgImage && resolvedOgImage.startsWith('http')) {
    if (resolvedOgImage.includes('vegvisr.imgix.net')) {
      // For imgix URLs, extract the base URL and apply proper OG dimensions
      const baseUrl = resolvedOgImage.split('?')[0] // Remove existing parameters
      imageUrl = `${baseUrl}?w=1200&h=630&fit=crop&auto=compress,format&q=80`
    } else {
      // For non-imgix URLs, use as-is but warn that dimensions might not be optimal
      imageUrl = resolvedOgImage
    }
  }

  // Extract some content from graph data for the page body. Same reading order as the
  // viewers: by node.order, a node without one falling back to its array position.
  const nodes = sortNodesByOrder(graphData?.nodes || [])
  let contentHTML = ''

  // Generate HTML content from nodes
  const nodesToRender = Number.isFinite(maxNodes) ? nodes.slice(0, maxNodes) : nodes
  nodesToRender.forEach(node => {
    if (includeHiddenNodes || node.visible !== false) {
      const nodeTitle = escapeHtml(node.label || '')
      // Truncate the SOURCE (not the rendered HTML) so a cut never lands
      // inside an element's markup or inside a generated tag.
      const rawInfo = typeof maxNodeInfoLength === 'number'
        ? String(node.info || '').substring(0, maxNodeInfoLength)
        : node.info || ''
      const nodeInfo = renderNodeInfo(rawInfo)

      contentHTML += `
        <section class="graph-node">
          <h2>${nodeTitle}</h2>
          ${nodeInfo}
        </section>
      `
    }
  })

  const createdBy = graphData?.metadata?.createdBy || 'Unknown'
  const createdDate = graphData?.metadata?.createdAt || new Date().toISOString()

  // JSON-LD structured data
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "Article",
    "headline": title,
    "description": description,
    "image": imageUrl,
    "datePublished": createdDate,
    "author": {
      "@type": "Person",
      "name": createdBy
    },
    "publisher": {
      "@type": "Organization",
      "name": siteName,
      "logo": {
        "@type": "ImageObject",
        "url": logoUrl || "https://www.vegvisr.org/favicon.ico"
      }
    },
    "mainEntityOfPage": {
      "@type": "WebPage",
      "@id": url
    }
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">

  <!-- Primary Meta Tags -->
  <title>${escapeHtml(title)} | ${siteName}</title>
  <meta name="title" content="${escapeHtml(title)}">
  <meta name="description" content="${escapeHtml(description)}">
  ${keywords ? `<meta name="keywords" content="${escapeHtml(keywords)}">` : ''}
  <meta name="author" content="${escapeHtml(createdBy)}">

  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="article">
  <meta property="og:url" content="${url}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${imageUrl}">
  <meta property="og:image:secure_url" content="${imageUrl}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escapeHtml(title)} - ${siteName}">
  <meta property="og:site_name" content="${siteName}">
  <meta property="og:locale" content="en_US">
  <meta property="fb:app_id" content="1234567890123456">

  <!-- Twitter -->
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:url" content="${url}">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${imageUrl}">
  <meta name="twitter:image:alt" content="${escapeHtml(title)} - ${siteName}">

  <!-- LinkedIn -->

  <!-- Canonical URL -->
  <link rel="canonical" href="${url}">

  <!-- Structured Data -->
  <script type="application/ld+json">
  ${JSON.stringify(structuredData, null, 2)}
  </script>

  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.6;
      color: #2c3e50;
      background: #f8f9fa;
      padding: 2rem 1rem;
    }

    .container {
      max-width: 1200px;
      margin: 0 auto;
      background: white;
      padding: 2rem;
      border-radius: 12px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.1);
    }

    header {
      border-bottom: 3px solid #667eea;
      padding-bottom: 1.5rem;
      margin-bottom: 2rem;
    }

    h1 {
      font-size: 2.5rem;
      color: #2c3e50;
      margin-bottom: 1rem;
      font-weight: 700;
    }

    .meta-info {
      display: flex;
      gap: 1.5rem;
      color: #6c757d;
      font-size: 0.95rem;
    }

    .description {
      font-size: 1.125rem;
      color: #495057;
      line-height: 1.8;
      margin-bottom: 2rem;
      padding: 1.5rem;
      background: #f8f9fa;
      border-left: 4px solid #667eea;
      border-radius: 6px;
    }

    .graph-content {
      margin-top: 2rem;
    }

    .graph-node {
      margin-bottom: 2rem;
      padding: 1.5rem;
      background: #f8f9fa;
      border-radius: 8px;
      border: 1px solid #dee2e6;
    }

    .graph-node h2 {
      font-size: 1.5rem;
      color: #2c3e50;
      margin-bottom: 1rem;
      font-weight: 600;
    }

    .graph-node p {
      color: #495057;
      line-height: 1.7;
    }

    .image-quote {
      position: relative;
      display: block;
      margin: 1.5rem 0;
      border-radius: 8px;
      overflow: hidden;
      min-height: 200px;
      background: #2c3e50;
    }

    .image-quote img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }

    .image-quote blockquote {
      position: relative;
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      min-height: 200px;
      margin: 0;
      border: 0;
      color: #fff;
      font-weight: 600;
      text-shadow: 2px 2px 4px rgba(0,0,0,0.7);
    }

    .image-quote .image-quote-cite {
      position: absolute;
      z-index: 1;
      bottom: 10px;
      right: 15px;
      color: #fff;
      font-size: 0.9rem;
      font-style: normal;
      opacity: 0.9;
      text-shadow: 2px 2px 4px rgba(0,0,0,0.7);
    }

    .cta-section {
      margin-top: 3rem;
      padding: 2rem;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      border-radius: 12px;
      text-align: center;
      color: white;
    }

    .cta-section h3 {
      margin-bottom: 1rem;
      font-size: 1.75rem;
    }

    .cta-button {
      display: inline-block;
      padding: 1rem 2rem;
      background: white;
      color: #667eea;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
      transition: transform 0.2s;
      margin-top: 1rem;
    }

    .cta-button:hover {
      transform: translateY(-2px);
      box-shadow: 0 4px 12px rgba(0,0,0,0.2);
    }

    footer {
      margin-top: 3rem;
      padding-top: 2rem;
      border-top: 1px solid #dee2e6;
      text-align: center;
      color: #6c757d;
      font-size: 0.9rem;
    }

    @media (max-width: 768px) {
      body {
        padding: 1rem 0.5rem;
      }

      .container {
        padding: 1.5rem;
      }

      h1 {
        font-size: 1.75rem;
      }

      .meta-info {
        flex-direction: column;
        gap: 0.5rem;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta-info">
        <span>📝 By ${escapeHtml(createdBy)}</span>
        <span>📅 ${formatDate(createdDate)}</span>
        <span>🔗 Knowledge Graph</span>
      </div>
    </header>

    <div class="description">
      ${escapeHtml(description)}
    </div>

    ${contentHTML ? `
    <div class="graph-content">
      <h2 style="margin-bottom: 1.5rem; color: #2c3e50;">Content Overview</h2>
      ${contentHTML}
      ${nodes.length > 5 ? `<p style="color: #6c757d; font-style: italic; margin-top: 1rem;">+ ${nodes.length - 5} more nodes in the interactive version...</p>` : ''}
    </div>
    ` : ''}

    <div class="cta-section">
      <h3>🎯 Explore the Interactive Knowledge Graph</h3>
      <p>This is a static preview for search engines and social media. View the full interactive version with all features, visualizations, and connections.</p>
      <a href="${escapeHtml(interactiveUrl)}" class="cta-button">
        View Interactive Graph →
      </a>
    </div>

    <footer>
      <p>Powered by <strong>${siteName}</strong> - Visual Knowledge Management</p>
      <p style="margin-top: 0.5rem;">
        <a href="${escapeHtml(siteHome)}" style="color: #667eea; text-decoration: none;">Home</a>${homeUrl ? '' : ` •
        <a href="https://${originDomain}/about" style="color: #667eea; text-decoration: none;">About</a>`}
      </p>
    </footer>
  </div>
</body>
</html>`
}

function generateAlbumHTML(options) {
  const {
    title,
    description,
    albumName,
    coverUrl,
    shareUrl,
    imageCount,
  } = options

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} | Vegvisr Photos</title>
  <meta name="title" content="${escapeHtml(title)}">
  <meta name="description" content="${escapeHtml(description)}">

  <meta property="og:type" content="website">
  <meta property="og:url" content="${shareUrl}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${coverUrl}">
  <meta property="og:image:secure_url" content="${coverUrl}">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${escapeHtml(title)} - Vegvisr Photos">
  <meta property="og:site_name" content="Vegvisr Photos">

  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:url" content="${shareUrl}">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${coverUrl}">
  <meta name="twitter:image:alt" content="${escapeHtml(title)} - Vegvisr Photos">

  <link rel="canonical" href="${shareUrl}">

  <style>
    body { font-family: -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; margin: 0; padding: 24px; background: #0b1220; color: #fff; }
    .wrap { max-width: 960px; margin: 0 auto; background: #111827; padding: 24px; border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 8px; font-size: 28px; }
    p { margin: 0 0 16px; color: rgba(255,255,255,0.7); }
    img { width: 100%; border-radius: 14px; display: block; }
    .meta { margin-top: 12px; font-size: 14px; color: rgba(255,255,255,0.6); }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
    <img src="${coverUrl}" alt="${escapeHtml(title)} cover">
    <div class="meta">Album: ${escapeHtml(albumName)} · ${imageCount} photos</div>
  </div>
</body>
</html>`
}

/**
 * Render a node's info field for the static page.
 *
 * Everything is escaped by default; recognised fulltext elements are turned
 * into real markup so the SEO page shows what the editor shows instead of the
 * raw [ELEMENT ...] source. Currently handles IMAGEQUOTE - other elements
 * still fall through as plain text.
 */
function renderNodeInfo(info) {
  const source = String(info || '')
  if (!source.trim()) return ''

  const imageQuoteRegex = /\[IMAGEQUOTE\s*([^\]]*)\]([\s\S]*?)\[END\s+IMAGEQUOTE\]/gi
  let html = ''
  let lastIndex = 0
  let match

  while ((match = imageQuoteRegex.exec(source)) !== null) {
    html += renderPlainText(source.slice(lastIndex, match.index))
    html += renderImageQuote(match[1], match[2])
    lastIndex = match.index + match[0].length
  }
  html += renderPlainText(source.slice(lastIndex))

  return html
}

/**
 * Escape a run of text and wrap its blank-line-separated blocks in <p>.
 */
function renderPlainText(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => `<p>${escapeHtml(block)}</p>`)
    .join('\n')
}

/**
 * Parse IMAGEQUOTE params - parity with parseImageQuoteParams in the editor
 * and GNewDefaultNode: key:'value' | key:"value" | key:value pairs.
 */
function parseImageQuoteParams(params) {
  const parsed = {}
  const regex = /(\w+):\s*(?:'([^']*)'|"([^"]*)"|([^\s]+))/g
  let m
  while ((m = regex.exec(String(params || ''))) !== null) {
    parsed[m[1]] = m[2] || m[3] || m[4] || ''
  }
  return parsed
}

/**
 * Render one IMAGEQUOTE as a <figure> with a REAL <img> (crawlable by image
 * search, unlike a CSS background) plus the quote text as live text.
 */
function renderImageQuote(params, content) {
  const p = parseImageQuoteParams(params)
  const text = String(content || '').trim()
  const image = p.backgroundImage && /^https?:\/\//i.test(p.backgroundImage) ? p.backgroundImage : ''

  const figureStyle = [
    `aspect-ratio: ${p.aspectRatio || '16/9'}`,
    `width: ${p.width || '100%'}`,
    p.height && p.height !== 'auto' ? `height: ${p.height}` : null,
  ].filter(Boolean).join('; ')

  const quoteStyle = [
    `text-align: ${p.textAlign || 'center'}`,
    `padding: ${p.padding || '2rem'}`,
    `font-size: ${p.fontSize || '1.5rem'}`,
  ].join('; ')

  const alt = text ? text.substring(0, 120) : 'Quote background image'
  // No loading="lazy": this page exists for crawlers, and a hero image that
  // only loads on scroll is an image a crawler may never fetch.
  const img = image
    ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(alt)}">`
    : ''
  const cite = p.cited
    ? `<cite class="image-quote-cite">&mdash; ${escapeHtml(p.cited)}</cite>`
    : ''

  return `<figure class="image-quote" style="${figureStyle}">${img}<blockquote style="${quoteStyle}">${escapeHtml(text)}</blockquote>${cite}</figure>`
}

function sortNodesByOrder(nodes) {
  return nodes
    .map((n, i) => ({ n, key: Number(n && n.order) > 0 ? Number(n.order) : i + 1, i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.n)
}

/**
 * Find the first usable image in a graph, for og:image fallback. Checks image
 * nodes, IMAGEQUOTE backgrounds, markdown images and inline <img> tags, in
 * node order.
 */
function extractGraphImage(graphData) {
  const nodes = sortNodesByOrder(graphData?.nodes || [])

  const imageNode = nodes.find(n => n?.type === 'image' && typeof n.path === 'string' && n.path.startsWith('http'))
  if (imageNode) return imageNode.path

  for (const node of nodes) {
    const info = String(node?.info || '')
    if (!info) continue

    const quoteMatch = info.match(/\[IMAGEQUOTE\s*([^\]]*)\]/i)
    if (quoteMatch) {
      const bg = parseImageQuoteParams(quoteMatch[1]).backgroundImage
      if (bg && /^https?:\/\//i.test(bg)) return bg
    }

    const mdMatch = info.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)/i)
    if (mdMatch) return mdMatch[1]

    const htmlMatch = info.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i)
    if (htmlMatch) return htmlMatch[1]
  }

  for (const node of nodes) {
    if (typeof node?.path === 'string' && /^https?:\/\/.*\.(jpg|jpeg|png|gif|webp|svg)(\?|$)/i.test(node.path)) {
      return node.path
    }
  }

  return ''
}

/**
 * Escape HTML special characters
 */
function escapeHtml(text) {
  if (!text) return ''
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Format date for display
 */
function formatDate(dateString) {
  try {
    const date = new Date(dateString)
    return date.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    })
  } catch {
    return 'Unknown date'
  }
}
