import {
  checkReadAccess,
  ERR as GS_ERR,
  getGraph as gsGetGraph,
  headerImageOf,
  normalizeActor,
} from './graph-service.js'

const HTTPS_RE = /^https:\/\//i
const IMAGE_URL_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg)(\?.*)?$/i

function cleanHttpsUrl(val) {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return HTTPS_RE.test(trimmed) ? trimmed : null
}

function imageFromNodeInfo(info) {
  if (typeof info !== 'string' || !info) return null
  const header = headerImageOf(info)
  if (header) return header
  const quote = info.match(/\[IMAGEQUOTE\s*([^\]]*)\]/i)
  if (quote) {
    const bg = quote[1].match(/backgroundImage:\s*(?:'([^']*)'|"([^"]*)"|(\S+))/i)
    const u = cleanHttpsUrl(bg ? bg[1] || bg[2] || bg[3] || '' : '')
    if (u) return u
  }
  const md = info.match(/!\[[^\]]*\]\(\s*(https:\/\/[^)\s]+)\s*\)/i)
  if (md && md[1]) return md[1]
  const img = info.match(/<img[^>]+src=["'](https:\/\/[^"']+)["']/i)
  if (img && img[1]) return img[1]
  return null
}

/**
 * Extract the primary header/cover image URL from a Vegvisr knowledge graph.
 * Priority:
 *  1. Node with id === 'header-image' (path, then info markdown/img)
 *  2. First visible markdown-image node (path, then info)
 *  3. First visible portfolio-image node (path)
 *  4. metadata.seoOgImage
 *  5. First visible image node (path)
 *  6. First visible node with an image in info (IMAGEQUOTE, markdown image, <img>)
 *  7. Any visible node whose path is an https image URL
 */
export function extractGraphHeaderImage(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes.filter((n) => n && n.visible !== false) : []
  const meta = graph?.metadata || {}

  // 1. Explicit header-image node
  const headerNode = nodes.find((n) => n.id === 'header-image')
  if (headerNode) {
    const u = cleanHttpsUrl(headerNode.path) || imageFromNodeInfo(headerNode.info)
    if (u) return u
  }

  // 2. First markdown-image node
  for (const n of nodes) {
    if (n.type === 'markdown-image') {
      const u = cleanHttpsUrl(n.path) || imageFromNodeInfo(n.info)
      if (u) return u
    }
  }

  // 3. First portfolio-image node
  for (const n of nodes) {
    if (n.type === 'portfolio-image') {
      const u = cleanHttpsUrl(n.path)
      if (u) return u
    }
  }

  // 4. metadata.seoOgImage
  const seoOg = cleanHttpsUrl(meta.seoOgImage)
  if (seoOg) return seoOg

  // 5. First image node
  for (const n of nodes) {
    if (n.type === 'image') {
      const u = cleanHttpsUrl(n.path) || imageFromNodeInfo(n.info)
      if (u) return u
    }
  }

  // 6. Any node info containing IMAGEQUOTE / markdown image / <img>
  for (const n of nodes) {
    const u = imageFromNodeInfo(n.info)
    if (u) return u
  }

  // 7. Any node path ending in an image extension
  for (const n of nodes) {
    const u = cleanHttpsUrl(n.path)
    if (u && IMAGE_URL_EXT_RE.test(u)) return u
  }

  return null
}

export function buildGraphPreview(graph, graphId, world = null) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : []
  const edges = Array.isArray(graph?.edges) ? graph.edges : []
  const meta = graph?.metadata || {}
  return {
    id: graphId,
    title: meta.title || meta.name || graphId,
    description: meta.description || meta.seoDescription || null,
    headerImage: extractGraphHeaderImage(graph),
    nodeCount: nodes.length,
    edgeCount: edges.length,
    metaArea: meta.metaArea || meta.area || null,
    world: world || null,
    publicationState: meta.publicationState || null,
  }
}

/**
 * GET /graph-preview?id=<graphId>
 * Strictly enforces checkReadAccess() regardless of KG_ENFORCE_READ_AUTH:
 *  - Authorized user/group/World member/owner/Superadmin -> 200 preview
 *  - Published graph (when caller has store access) -> 200 preview
 *  - Unauthorized or missing -> 404 (no metadata leak)
 */
export async function handleGraphPreview(request, env, { validateAuth, hasScope, corsHeaders }) {
  const url = new URL(request.url)
  const id = (url.searchParams.get('id') || '').trim()
  if (!id) {
    return new Response(JSON.stringify({ error: 'Graph ID is required.' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let caller = null
  const apiToken = request.headers.get('X-API-Token')
  const session = request.headers.get('X-Session-Token')
  const authHeader = request.headers.get('Authorization')
  const hasCreds = (v) => v && v !== 'null' && v.trim() !== ''
  if (hasCreds(apiToken) || hasCreds(session) || hasCreds(authHeader)) {
    try {
      const v = await validateAuth(request, env)
      if (v && v.valid && (!hasScope || hasScope(v.scopes, 'graph:read') || hasScope(v.scopes, 'all'))) {
        caller = normalizeActor(v)
      }
    } catch {
      // Invalid/expired token falls back to anonymous (published-only check)
    }
  }

  const access = await checkReadAccess(env, caller, id)
  if (!access.ok) {
    if (access.code === GS_ERR.STORE_UNAVAILABLE) {
      return new Response(JSON.stringify({ error: access.message }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ error: 'Graph not found.' }), {
      status: 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const read = await gsGetGraph(env, id, { caller, allowPublished: true })
  if (!read.ok) {
    return new Response(JSON.stringify({ error: 'Graph not found.' }), {
      status: read.status === 503 ? 503 : 404,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const preview = buildGraphPreview(read.graph, id, read.world)
  return new Response(JSON.stringify({ success: true, preview }), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'Cache-Control': 'private, max-age=60',
    },
  })
}
