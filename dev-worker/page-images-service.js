/**
 * page-images-service.js — extract_page_images (2026-12-25).
 *
 * WHY: author biography pages on modern site builders (Squarespace, Wix, WordPress) put hundreds
 * of kilobytes of scripts and styles before the body. A capped page fetch (400 KB) stopped before
 * the portrait on kerstinwhite.com/about-the-author (first <img> at ~543 KB, portrait at ~555 KB
 * of 594 KB), so the portrait was reported as "not found". Reading the whole page into the model
 * is wasteful too. This module streams the HTTP body, pulls out only image URLs with a tag
 * scanner, and returns a compact list — the raw HTML is never kept and never returned.
 *
 * Read-only: one GET of a public http(s) page, nothing is stored or changed.
 */

export const DEFAULT_MAX_IMAGES = 20
export const MAX_MAX_IMAGES = 50
export const FETCH_TIMEOUT_MS = 15000
/** Safety ceiling so an endless or huge response cannot exhaust the worker. */
export const MAX_SCAN_BYTES = 15 * 1024 * 1024
const MAX_REDIRECTS = 5
/** Longest unfinished tag kept between chunks; a longer "tag" is not a real tag. */
const MAX_PENDING_CHARS = 256 * 1024
const USER_AGENT = 'Mozilla/5.0 (compatible; VEGR-AI-extract-page-images/1.0; +https://vegr.ai)'

const BLOCKED_HOST_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'onion', 'arpa']

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

function ipv4Blocked(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true // link-local, incl. cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // carrier-grade NAT
  if (a >= 224) return true // multicast, reserved, broadcast
  return false
}

function ipv6Blocked(host) {
  if (!host.startsWith('[')) return false
  const h = host.slice(1, -1).toLowerCase()
  if (h === '::' || h === '::1') return true
  // IPv4-mapped / -compatible: check the embedded IPv4.
  const mapped = h.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return ipv4Blocked(mapped[1])
  const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (mappedHex) {
    const n = (parseInt(mappedHex[1], 16) << 16) | parseInt(mappedHex[2], 16)
    return ipv4Blocked([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'))
  }
  if (/^f[cd]/.test(h)) return true // unique local fc00::/7
  if (/^fe[89ab]/.test(h)) return true // link-local fe80::/10
  return false
}

/**
 * SSRF guard. Only http(s), no credentials, no localhost / internal suffixes, no private,
 * loopback, link-local, CGNAT or metadata IP literals (the URL parser normalises decimal, hex
 * and octal IPv4 spellings to dotted form first).
 */
export function checkPublicUrl(raw, base) {
  let u
  try {
    u = base ? new URL(String(raw), base) : new URL(String(raw))
  } catch {
    return fail('INVALID_INPUT', 'url must be a valid absolute http:// or https:// URL.')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return fail('INVALID_INPUT', `Only http:// and https:// URLs can be scanned (got ${u.protocol.replace(':', '')}).`)
  }
  if (u.username || u.password) return fail('INVALID_INPUT', 'URLs with embedded credentials are not allowed.')
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  if (!host) return fail('INVALID_INPUT', 'url has no host.')
  const blockedName =
    !host.includes('.') && !host.startsWith('[')
      ? true // single-label names are internal hosts (localhost, intranet, metadata, …)
      : BLOCKED_HOST_SUFFIXES.some((s) => host === s || host.endsWith('.' + s))
  if (blockedName || ipv4Blocked(host) || ipv6Blocked(host) || host === 'metadata.google.internal') {
    return fail('INVALID_INPUT', `Refusing to fetch a private, loopback, link-local or internal address (${host}).`)
  }
  return { ok: true, url: u }
}

// ── Tag scanning ──────────────────────────────────────────────────────────────────────────


/** Index of the '>' that closes the tag starting at `start`, respecting quotes; -1 if not yet complete. */
function findTagEnd(text, start) {
  let quote = null
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '>') {
      return i
    }
  }
  return -1
}

const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g

function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

function safeChar(n) {
  try {
    return String.fromCodePoint(n)
  } catch {
    return ''
  }
}

function parseAttrs(tag) {
  const attrs = {}
  const body = tag.replace(/^<\s*[a-z]+/i, '').replace(/\/?>$/, '')
  for (const m of body.matchAll(ATTR)) {
    const name = m[1].toLowerCase()
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

/** Largest candidate in a srcset (by w, then x); ties keep the last one. */
export function largestFromSrcset(srcset) {
  const parts = String(srcset || '')
    .split(/,(?=\s*(?:https?:|\/|[^\s,]+\.(?:jpe?g|png|webp|gif|avif)))/i)
    .map((p) => p.trim())
    .filter(Boolean)
  let best = null
  let bestScore = -1
  for (const p of parts) {
    const [url, desc] = p.split(/\s+/)
    if (!url) continue
    let score = 1
    if (desc) {
      const w = desc.match(/^(\d+(?:\.\d+)?)w$/i)
      const x = desc.match(/^(\d+(?:\.\d+)?)x$/i)
      if (w) score = Number(w[1])
      else if (x) score = Number(x[1]) * 1000
    }
    if (score >= bestScore) {
      bestScore = score
      best = url
    }
  }
  return best
}

const NOISE = /(^|[^a-z])(?:favicon|icon|logo|sprite|pixel|spinner|placeholder|gravatar)|\.svg(?:$|[?#])|1x1|blank\.gif|spacer|tracking|transparent\.(?:gif|png)/i

function isNoise(url) {
  if (/^data:/i.test(url)) return true
  let path = url
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true
    path = u.pathname + u.search
  } catch {
    return true
  }
  return NOISE.test(path)
}

/**
 * Dedup key: same image at different Squarespace widths (?format=100w … ?format=2500w) or with a
 * CDN resize query maps to one key. Returns { key, rank } where a higher rank is the cleaner /
 * higher-resolution variant (no width limit beats a larger ?format=Nw beats a smaller one).
 */
export function variantKey(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return { key: url, rank: 0 }
  }
  let rank = 1e9 // original, no size restriction
  const fmt = u.searchParams.get('format')
  if (fmt && /^\d+w$/i.test(fmt)) {
    rank = parseInt(fmt, 10)
    u.searchParams.delete('format')
  } else if (fmt && /^original$/i.test(fmt)) {
    u.searchParams.delete('format')
  }
  for (const p of ['w', 'h', 'width', 'height', 'resize', 'fit', 'quality', 'q', 'dpr']) {
    if (u.searchParams.has(p) && /^[\d.,x]*\w{0,6}$/i.test(u.searchParams.get(p) || '')) {
      const v = parseInt(u.searchParams.get(p), 10)
      if (p === 'w' || p === 'width') rank = Math.min(rank, Number.isFinite(v) ? v : 0)
      u.searchParams.delete(p)
    }
  }
  u.hash = ''
  return { key: u.href, rank }
}

/** Collects candidates across chunks; holds only the image list and one unfinished tag. */
export function createImageCollector(baseUrl) {
  const found = [] // { url, alt, source, order }
  let order = 0
  const add = (raw, alt, source) => {
    if (!raw) return
    const cleaned = decodeEntities(String(raw)).trim()
    if (!cleaned || /^data:/i.test(cleaned)) return
    let abs
    try {
      abs = new URL(cleaned, baseUrl).href
    } catch {
      return
    }
    if (isNoise(abs)) return
    found.push({ url: abs, alt: String(alt || '').trim().slice(0, 300), source, order: order++ })
  }

  const handleTag = (name, tag) => {
    const a = parseAttrs(tag)
    if (name === 'meta') {
      const key = String(a.property || a.name || a.itemprop || '').toLowerCase()
      if (['og:image', 'og:image:url', 'og:image:secure_url'].includes(key)) add(a.content, a['og:image:alt'] || '', 'og:image')
      else if (['twitter:image', 'twitter:image:src'].includes(key)) add(a.content, a['twitter:image:alt'] || '', 'twitter:image')
      return
    }
    const alt = a.alt || a.title || ''
    const w = parseInt(a.width, 10)
    const h = parseInt(a.height, 10)
    if ((Number.isFinite(w) && w <= 2) || (Number.isFinite(h) && h <= 2)) return // tracking pixel
    const srcset = a.srcset || a['data-srcset'] || a['data-lazy-srcset']
    const candidates = [
      ['src', a.src],
      ['data-src', a['data-src']],
      ['data-lazy-src', a['data-lazy-src']],
      ['data-original', a['data-original']],
      ['data-image', a['data-image']],
      ['srcset', srcset ? largestFromSrcset(srcset) : null],
    ]
    for (const [attr, val] of candidates) {
      if (!val || /^data:/i.test(val.trim())) continue
      add(val, alt, name === 'source' ? `picture-${attr}` : attr === 'src' ? 'img' : `img-${attr}`)
    }
  }

  // Raw-text elements and comments: an <img …> written inside JavaScript, CSS or a comment is
  // not an image on the page. <noscript> is NOT skipped — it holds the real <img> fallback.
  let skipUntil = null // '<\/script' | '</style' | '-->' while inside such a block

  return {
    /**
     * Scan text; returns the unprocessed tail (an unfinished tag, an unfinished skip-block
     * marker, or a trailing '<' that may begin one) to prepend to the next chunk.
     */
    scan(text, final = false) {
      let pos = 0
      while (pos < text.length) {
        if (skipUntil) {
          const close = text.toLowerCase().indexOf(skipUntil, pos)
          if (close === -1) {
            if (final) return ''
            const keep = skipUntil.length + 1
            return text.slice(Math.max(pos, text.length - keep))
          }
          pos = close + skipUntil.length
          skipUntil = null
          continue
        }
        const lt = text.indexOf('<', pos)
        if (lt === -1) return ''
        const rest = text.slice(lt, lt + 9).toLowerCase()
        if (!final && text.length - lt < 9 && ['<!--', '<script', '<style', '<img', '<meta', '<source'].some((t) => t.startsWith(rest))) {
          return text.slice(lt)
        }
        if (rest.startsWith('<!--')) {
          skipUntil = '-->'
          pos = lt + 4
          continue
        }
        const raw = rest.match(/^<(script|style)[\s>/]/)
        if (raw) {
          const end = findTagEnd(text, lt)
          if (end === -1) {
            if (final) return ''
            const tail = text.slice(lt)
            return tail.length > MAX_PENDING_CHARS ? '' : tail
          }
          skipUntil = '</' + raw[1]
          pos = end + 1
          continue
        }
        const tag = rest.match(/^<(img|meta|source)\b/)
        if (tag) {
          const end = findTagEnd(text, lt)
          if (end === -1) {
            if (final) return ''
            const tail = text.slice(lt)
            return tail.length > MAX_PENDING_CHARS ? '' : tail
          }
          handleTag(tag[1], text.slice(lt, end + 1))
          pos = end + 1
          continue
        }
        pos = lt + 1
      }
      return ''
    },
    result(maxImages) {
      const byKey = new Map()
      for (const c of found) {
        const { key, rank } = variantKey(c.url)
        const prev = byKey.get(key)
        if (!prev) byKey.set(key, { ...c, rank })
        else {
          if (rank > prev.rank) {
            prev.url = c.url
            prev.rank = rank
          }
          if (!prev.alt && c.alt) prev.alt = c.alt
          // Prefer a social-meta source label if any variant came from og/twitter.
          if (prev.source !== 'og:image' && c.source === 'og:image') prev.source = c.source
        }
      }
      const all = [...byKey.values()].sort((a, b) => a.order - b.order)
      const og = all.find((c) => c.source === 'og:image') || found.find((c) => c.source === 'og:image') || null
      return {
        ogImage: og ? og.url : null,
        images: all.slice(0, maxImages).map(({ url, alt, source }) => ({ url, alt, source })),
        totalFound: all.length,
      }
    },
  }
}

async function fetchChecked(startUrl, fetchImpl, signal) {
  let current = startUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(current.href, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Language': 'en-US,en;q=0.8',
      },
    })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      try {
        await res.body?.cancel()
      } catch {}
      const next = checkPublicUrl(res.headers.get('location'), current)
      if (!next.ok) return { error: fail('INVALID_INPUT', `Redirect refused: ${next.message}`) }
      current = next.url
      continue
    }
    return { res, finalUrl: current }
  }
  return { error: fail('INTERNAL_ERROR', `Too many redirects (more than ${MAX_REDIRECTS}).`) }
}

/**
 * Stream `url` and return the image candidates.
 * Returns { ok: true, success: true, url, finalUrl, status, bytesScanned, ogImage, images, totalFound, truncated }
 */
export async function extractPageImages({ url, maxImages } = {}, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_SCAN_BYTES } = {}) {
  if (typeof url !== 'string' || !url.trim()) return fail('INVALID_INPUT', 'url is required.')
  const checked = checkPublicUrl(url.trim())
  if (!checked.ok) return checked
  let limit = Number.isInteger(maxImages) ? maxImages : DEFAULT_MAX_IMAGES
  if (limit < 1) limit = 1
  if (limit > MAX_MAX_IMAGES) limit = MAX_MAX_IMAGES

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    let got
    try {
      got = await fetchChecked(checked.url, fetchImpl, controller.signal)
    } catch (e) {
      const aborted = e?.name === 'AbortError'
      return fail('INTERNAL_ERROR', aborted ? `Timed out after ${timeoutMs} ms fetching the page.` : `Could not fetch the page: ${e?.message || e}`)
    }
    if (got.error) return got.error
    const { res, finalUrl } = got
    const base = { url: checked.url.href, finalUrl: finalUrl.href, status: res.status }
    const ctype = (res.headers.get('content-type') || '').toLowerCase()
    if (!res.ok) {
      try {
        await res.body?.cancel()
      } catch {}
      return fail('NOT_FOUND', `The page answered HTTP ${res.status}.`, base)
    }
    if (ctype && !/text\/html|application\/xhtml|text\/plain|application\/xml|text\/xml/.test(ctype)) {
      try {
        await res.body?.cancel()
      } catch {}
      return fail('INVALID_INPUT', `The URL is not an HTML page (content-type ${ctype.split(';')[0]}).`, base)
    }

    const collector = createImageCollector(finalUrl.href)
    let bytesScanned = 0
    let truncated = false
    let pending = ''
    if (res.body) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder('utf-8')
      while (true) {
        let chunk
        try {
          chunk = await reader.read()
        } catch (e) {
          if (e?.name === 'AbortError') return fail('INTERNAL_ERROR', `Timed out after ${timeoutMs} ms reading the page.`, base)
          throw e
        }
        if (chunk.done) break
        bytesScanned += chunk.value.byteLength
        pending += decoder.decode(chunk.value, { stream: true })
        pending = collector.scan(pending, false)
        if (bytesScanned >= maxBytes) {
          truncated = true
          try {
            await reader.cancel()
          } catch {}
          break
        }
      }
      pending += decoder.decode()
      collector.scan(pending, true)
    }
    const r = collector.result(limit)
    return { ok: true, success: true, ...base, bytesScanned, ogImage: r.ogImage, images: r.images, totalFound: r.totalFound, truncated, elapsedMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}
