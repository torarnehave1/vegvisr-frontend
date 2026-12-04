const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Token'
}

const createResponse = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })

const createErrorResponse = (message, status = 400) =>
  createResponse(JSON.stringify({ error: message }), status)

const PHOTO_ALBUM_PREFIX = 'album:'
const IMAGE_METADATA_PREFIX = 'image-meta:'
const OPENAI_WORKER_BASE_URL = 'https://openai-worker.torarnehave.workers.dev'

const normalizeAlbumName = (rawName) => {
  if (!rawName || typeof rawName !== 'string') return ''
  return rawName.trim()
}

const buildAlbumKey = (name) => `${PHOTO_ALBUM_PREFIX}${name}`
const buildImageMetadataKey = (key) => `${IMAGE_METADATA_PREFIX}${key}`

// Same shape and trim as albums-worker's helpers of these names. /upload writes album records too,
// so it has to append to the same logs in the same way or the two writers disagree about history.
const appendAuditEntry = (existing, entry) => {
  const log = Array.isArray(existing?.auditLog) ? existing.auditLog : []
  return [...log, entry].slice(-100)
}

const appendSuperadminAuditEntry = (existing, entry) => {
  const log = Array.isArray(existing?.superadminAuditLog) ? existing.superadminAuditLog : []
  return [...log, entry].slice(-100)
}

const normalizeTags = (value) => {
  const rawTags = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : []

  const seen = new Set()
  const tags = []
  for (const rawTag of rawTags) {
    if (typeof rawTag !== 'string') continue
    const trimmed = rawTag.trim()
    if (!trimmed) continue
    const normalized = trimmed.toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    tags.push(trimmed)
  }
  return tags
}

const parseMetadataPayload = (input) => {
  if (!input || typeof input !== 'object') {
    return { name: null, displayName: null, tags: [] }
  }

  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
  const tags = normalizeTags(
    input.tagsCsv ||
      input.tags ||
      []
  )

  return {
    name: name || null,
    displayName: displayName || name || null,
    tags
  }
}

const readImageMetadata = async (env, key) => {
  if (!env.PHOTO_ALBUMS || !key) return null
  const stored = await env.PHOTO_ALBUMS.get(buildImageMetadataKey(key))
  if (!stored) return null
  try {
    const parsed = JSON.parse(stored)
    if (!parsed || typeof parsed !== 'object') return null
    const metadata = parseMetadataPayload(parsed)
    return metadata.name || metadata.displayName || metadata.tags.length > 0 ? metadata : null
  } catch {
    return null
  }
}

const writeImageMetadata = async (env, key, payload) => {
  if (!env.PHOTO_ALBUMS || !key) return null
  const metadata = parseMetadataPayload(payload)
  const hasMetadata = metadata.name || metadata.displayName || metadata.tags.length > 0
  const storageKey = buildImageMetadataKey(key)
  if (!hasMetadata) {
    await env.PHOTO_ALBUMS.delete(storageKey)
    return { key, ...metadata }
  }
  const record = {
    key,
    ...metadata,
    updatedAt: new Date().toISOString()
  }
  await env.PHOTO_ALBUMS.put(storageKey, JSON.stringify(record))
  return record
}

const enrichImageWithMetadata = async (env, image) => {
  const metadata = await readImageMetadata(env, image.key)
  if (!metadata) return image
  return {
    ...image,
    name: metadata.name,
    displayName: metadata.displayName,
    tags: metadata.tags
  }
}

// --- Who may see and change which photo in the SHARED bucket (2026-12-04) --------------------
// Until this date GET /list-r2-images listed every photo in the shared bucket to anyone, without
// a token (2 443 images), and /delete-r2-image, /trash/*, /image-metadata let any signed-in user
// act on any key. The shared bucket has no per-object owner, so ownership is derived:
//   - a key is the caller's if it is in an album they own, or they uploaded it (an `upload:`
//     index entry, written by /upload from this date on — older uploads have none);
//   - a key may be CHANGED (deleted, re-tagged, overwritten) only if it is the caller's AND sits in
//     no album owned by anyone else or by no one — deleting cascades through every album, so a key
//     shared with someone else's album is not the caller's alone to remove;
//   - the Superadmin sees and changes everything, as before.
// World Founders' own buckets are untouched: their requests never reach these checks.
const UPLOAD_INDEX_PREFIX = 'upload:'
const uploadIndexKey = (owner, key) => `${UPLOAD_INDEX_PREFIX}${owner}/${key}`
const ownerIdsOf = (auth) => [auth.email, auth.userId].filter(Boolean)

const recordUploadOwner = async (env, auth, key) => {
  const owner = auth.email || auth.userId
  if (!env.PHOTO_ALBUMS || !owner) return
  await env.PHOTO_ALBUMS.put(uploadIndexKey(owner, key), new Date().toISOString())
}

const forgetUploadOwner = async (env, owner, key) => {
  if (!env.PHOTO_ALBUMS || !owner) return
  await env.PHOTO_ALBUMS.delete(uploadIndexKey(owner, key))
}

const uploadedBy = async (env, auth, key) => {
  if (!env.PHOTO_ALBUMS) return null
  for (const owner of ownerIdsOf(auth)) {
    if (await env.PHOTO_ALBUMS.get(uploadIndexKey(owner, key))) return owner
  }
  return null
}

// One pass over the album records: keys in the caller's own albums, and keys in anyone else's
// (or in an ownerless album).
const albumKeyIndex = async (env, auth) => {
  const own = new Set()
  const foreign = new Set()
  if (!env.PHOTO_ALBUMS) return { own, foreign }
  const ids = ownerIdsOf(auth)
  let cursor
  do {
    const page = await env.PHOTO_ALBUMS.list({ prefix: PHOTO_ALBUM_PREFIX, cursor })
    for (const entry of page.keys) {
      const album = await readPhotoAlbum(env, entry.name.slice(PHOTO_ALBUM_PREFIX.length))
      if (!album || !Array.isArray(album.images)) continue
      const target = album.createdBy && ids.includes(album.createdBy) ? own : foreign
      for (const key of album.images) target.add(key)
    }
    cursor = page.list_complete === false ? page.cursor : undefined
  } while (cursor)
  return { own, foreign }
}

const canSeeKey = async (env, auth, key, index = null) => {
  if (auth.role === 'Superadmin') return true
  const idx = index || await albumKeyIndex(env, auth)
  return idx.own.has(key) || !!(await uploadedBy(env, auth, key))
}

const canChangeKey = async (env, auth, key, index = null) => {
  if (auth.role === 'Superadmin') return true
  const idx = index || await albumKeyIndex(env, auth)
  if (idx.foreign.has(key)) return false
  return idx.own.has(key) || !!(await uploadedBy(env, auth, key))
}

// The caller's own photos in the shared bucket: their albums' keys plus their indexed uploads.
const listOwnSharedKeys = async (env, auth) => {
  const { own } = await albumKeyIndex(env, auth)
  const uploaded = new Map()
  for (const owner of ownerIdsOf(auth)) {
    let cursor
    do {
      const page = await env.PHOTO_ALBUMS.list({ prefix: `${UPLOAD_INDEX_PREFIX}${owner}/`, cursor })
      for (const entry of page.keys) {
        uploaded.set(entry.name.slice(`${UPLOAD_INDEX_PREFIX}${owner}/`.length), null)
      }
      cursor = page.list_complete === false ? page.cursor : undefined
    } while (cursor)
  }
  const keys = new Set([...own, ...uploaded.keys()])
  return [...keys].filter((key) => !key.startsWith('trash/'))
}

const validateAuth = async (request, env) => {
  const apiToken = request.headers.get('X-API-Token')
  if (!apiToken) {
    return { valid: false, error: 'Missing X-API-Token header' }
  }

  try {
    const userRecord = await env.vegvisr_org.prepare(
      'SELECT user_id, Role, email FROM config WHERE emailVerificationToken = ?'
    ).bind(apiToken).first()

    if (!userRecord) {
      return { valid: false, error: 'Invalid authentication token' }
    }

    return {
      valid: true,
      userId: userRecord.user_id,
      email: userRecord.email || null,
      role: userRecord.Role
    }
  } catch {
    return { valid: false, error: 'Authentication error' }
  }
}

// Which storage a caller's photos belong in. A World Founder whose config row carries a complete
// photos_* registry (written by Agent-Builder's provision_world_photos) owns an R2 bucket and a
// delivery proxy inside their OWN Cloudflare account; everyone else stays on the shared bucket.
//
// Fails closed to 'shared': any missing column, any D1 error, and the caller behaves exactly as
// before. No existing user can be affected by this until their own row is filled in.
// What the gallery lists: images, and the videos the app accepts (photos-vegvisr src/lib/media.ts,
// VIDEO_EXTENSIONS), and PDFs (course recipes, shown as document cards). Images only until 2026-10-16, so an uploaded video was stored and never shown —
// course videos in a World's album, and videos uploaded through the app itself.
const GALLERY_MEDIA = /\.(png|jpe?g|gif|webp|svg|mp4|m4v|webm|mov|pdf)$/i

const resolvePhotoStorage = async (auth, env) => {
  const shared = { mode: 'shared', owner: auth?.email || null, deliveryBase: null, bucket: null }
  if (!auth?.valid || !auth.email) return shared
  try {
    const row = await env.vegvisr_org.prepare(
      'SELECT photos_delivery_base, photos_bucket_name, photos_status FROM config WHERE email = ?'
    ).bind(auth.email).first()
    if (!row?.photos_delivery_base || !row?.photos_bucket_name) return shared
    return {
      mode: 'world',
      owner: auth.email,
      deliveryBase: String(row.photos_delivery_base).replace(/\/+$/, ''),
      bucket: row.photos_bucket_name,
      status: row.photos_status || null
    }
  } catch {
    return shared
  }
}

// Borrow a credential for the caller's own proxy. The proxies' upload secret lives in agent-worker
// and stays there: this asks for a scoped token that expires in five minutes and is bound, by a
// hostname claim the proxy verifies, to this founder's cdn host alone. Service binding, not a
// public fetch — a same-zone Worker subrequest to agent.vegvisr.org loopback-fails (Lesson 37).
const mintProxyToken = async (request, env, scope) => {
  if (!env.AGENT_WORKER) return { error: 'AGENT_WORKER service binding is not configured' }
  const apiToken = request.headers.get('X-API-Token') || ''
  if (!apiToken) return { error: 'Missing X-API-Token header' }
  try {
    const res = await env.AGENT_WORKER.fetch('https://agent.vegvisr.org/world-photos/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ scope })
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.token) {
      return { error: `token mint failed (${res.status}): ${(body && body.error) || 'unknown'}` }
    }
    return { token: body.token, deliveryBase: String(body.deliveryBase || '').replace(/\/+$/, '') }
  } catch (error) {
    return { error: `token mint failed: ${error.message}` }
  }
}

// One call against the caller's own proxy: mint, send, parse. Returns { error } rather than
// throwing so each handler can decide its own status code.
const callProxy = async (request, env, storage, scope, path, init = {}) => {
  const proxy = await mintProxyToken(request, env, scope)
  if (proxy.error) return { error: proxy.error }
  try {
    const res = await fetch(`${storage.deliveryBase}${path}`, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${proxy.token}` }
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      return { error: `${path} failed (${res.status}): ${(body && body.error) || 'unknown'}`, status: res.status }
    }
    return { body }
  } catch (error) {
    return { error: `${path} failed: ${error.message}` }
  }
}

const readPhotoAlbum = async (env, rawName) => {
  if (!env.PHOTO_ALBUMS) return null
  const name = normalizeAlbumName(rawName)
  if (!name) return null
  const stored = await env.PHOTO_ALBUMS.get(buildAlbumKey(name))
  if (!stored) return null
  try {
    return JSON.parse(stored)
  } catch {
    return null
  }
}

// albums-worker writes a `share:<shareId>` -> album-name pointer whenever sharing is turned on,
// so the common path is one KV read instead of listing every album and reading each one. The scan
// stays as the fallback for albums shared before the pointer existed (five of them, 2026-09-06);
// each of those repairs itself the next time its sharing is toggled through albums-worker.
const findAlbumByShareId = async (env, shareId) => {
  if (!env.PHOTO_ALBUMS) return null
  const pointed = await env.PHOTO_ALBUMS.get(`share:${shareId}`)
  if (pointed) {
    const album = await readPhotoAlbum(env, pointed)
    if (album?.shareId === shareId) return album
  }
  const list = await env.PHOTO_ALBUMS.list({ prefix: PHOTO_ALBUM_PREFIX })
  for (const entry of list.keys) {
    const name = entry.name.slice(PHOTO_ALBUM_PREFIX.length)
    const album = await readPhotoAlbum(env, name)
    if (album?.shareId === shareId) return album
  }
  return null
}

const parseTrashKey = (trashKey) => {
  const prefix = 'trash/'
  if (!trashKey.startsWith(prefix)) return { originalKey: null, deletedAt: null }
  const rest = trashKey.slice(prefix.length)
  const dashIndex = rest.indexOf('-')
  if (dashIndex === -1) return { originalKey: null, deletedAt: null }
  const timestamp = Number(rest.slice(0, dashIndex))
  const originalKey = rest.slice(dashIndex + 1)
  const deletedAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
  return { originalKey: originalKey || null, deletedAt }
}

const resolveBaseUrl = (value, fallback) => {
  const base = (value || fallback || '').trim()
  if (!base) return ''
  return base.endsWith('/') ? base : `${base}/`
}

const extractJsonObject = (text) => {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()

  try {
    return JSON.parse(trimmed)
  } catch {
    // continue
  }

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)
  if (fencedMatch?.[1]) {
    try {
      return JSON.parse(fencedMatch[1])
    } catch {
      // continue
    }
  }

  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1)
    try {
      return JSON.parse(candidate)
    } catch {
      return null
    }
  }

  return null
}

const arrayBufferToBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

const handleListR2Images = async (request, env) => {
  const url = new URL(request.url)
  const albumName = url.searchParams.get('album')
  const shareId = url.searchParams.get('share')
  const baseUrl = resolveBaseUrl(env.PHOTOS_BASE_URL, 'https://vegvisr.imgix.net/')

  if ((albumName || shareId) && !env.PHOTO_ALBUMS) {
    return createErrorResponse('Album storage is not configured', 500)
  }

  // A world-mode album record lives in the founder's own KV, reached through their proxy. Share
  // links still resolve centrally: the index that maps a share id to an owner is the next slice,
  // and until it exists there is no way to tell which tenant a bare share id belongs to.
  if (albumName && !shareId) {
    const albumAuth = await validateAuth(request, env)
    if (albumAuth.valid) {
      const storage = await resolvePhotoStorage(albumAuth, env)
      if (storage.mode === 'world') {
        const res = await callProxy(request, env, storage, ['read', 'album'], `/albums/${encodeURIComponent(albumName)}`)
        if (res.error) {
          return createErrorResponse(res.error, res.status === 404 ? 404 : 502)
        }
        const record = res.body || {}
        const images = await Promise.all((record.images || []).map(async (key) => enrichImageWithMetadata(env, {
          key,
          url: `${storage.deliveryBase}/photos/${key}`,
          uploaded: null
        })))
        return createResponse(JSON.stringify({ images, album: record.name || albumName, storage: 'world' }), 200)
      }
    }
  }

  if ((albumName || shareId) && env.PHOTO_ALBUMS) {
    const album = shareId
      ? await findAlbumByShareId(env, shareId)
      : await readPhotoAlbum(env, albumName)
    if (!album) {
      return createErrorResponse('Album not found', 404)
    }
    if (!album.isShared) {
      const auth = await validateAuth(request, env)
      if (!auth.valid) {
        return createErrorResponse(auth.error, 401)
      }
      // An ownerless album (createdBy null — `agent-generated` and others from before ownership)
      // is the Superadmin's only: nobody can tell whose images are in it. Until 2026-12-04 the
      // `album.createdBy &&` here let ANY signed-in user read it. Same rule as albums-worker.
      // Someone else's album answers 404, like a missing one, so names cannot be probed.
      if (
        auth.role !== 'Superadmin' &&
        (!album.createdBy || (album.createdBy !== auth.userId && album.createdBy !== auth.email))
      ) {
        return createErrorResponse('Album not found', 404)
      }
    }
    // Per-image opt-out (album.hiddenImages, set from the Photos app). It applies to the SHARE-LINK
    // view only — ?album=<name> always returns the whole album, so hiding a photo never hides it
    // from the person who hid it. An owner who opens the share link sees exactly what a visitor
    // sees, which is the preview they need. An album shares everything it holds by default:
    // hiddenImages is empty unless someone deliberately held a photo back.
    const shareLinkView = !!shareId && !!album.isShared
    const hidden = new Set(shareLinkView && Array.isArray(album.hiddenImages) ? album.hiddenImages : [])
    const visibleKeys = (album.images || []).filter((key) => !hidden.has(key))
    const images = await Promise.all(visibleKeys.map(async (key) => enrichImageWithMetadata(env, {
      key,
      url: `${baseUrl}${key}`,
      uploaded: null
    })))
    return createResponse(JSON.stringify({ images, album: album.name }), 200)
  }

  // A World Founder's gallery lists THEIR bucket. Without this the upload lands in their own
  // account and the app keeps showing the shared bucket — they would upload into a void.
  // The plain listing has never required a token, so a caller without one keeps the old behaviour.
  const listAuth = await validateAuth(request, env)
  if (listAuth.valid) {
    const storage = await resolvePhotoStorage(listAuth, env)
    if (storage.mode === 'world') {
      const proxy = await mintProxyToken(request, env, ['read'])
      if (proxy.error) {
        return createErrorResponse(`Own-account gallery unavailable: ${proxy.error}`, 502)
      }
      const images = []
      let listCursor = ''
      do {
        const listUrl = `${storage.deliveryBase}/photos/list${listCursor ? `?cursor=${encodeURIComponent(listCursor)}` : ''}`
        const res = await fetch(listUrl, { headers: { Authorization: `Bearer ${proxy.token}` } })
        const body = await res.json().catch(() => null)
        if (!res.ok || !Array.isArray(body?.objects)) {
          return createErrorResponse(
            `Listing ${storage.deliveryBase} failed (${res.status}): ${(body && body.error) || 'unknown'}`,
            502
          )
        }
        for (const obj of body.objects) {
          if (!GALLERY_MEDIA.test(obj.key)) continue
          images.push(await enrichImageWithMetadata(env, {
            key: obj.key,
            url: obj.url || `${storage.deliveryBase}/photos/${obj.key}`,
            uploaded: obj.uploaded || null
          }))
        }
        listCursor = body.cursor || ''
      } while (listCursor)
      return createResponse(JSON.stringify({ images, storage: 'world' }), 200)
    }
  }

  // The whole shared bucket is the Superadmin's view only. Before 2026-12-04 it was served to
  // anyone, without a token. Everyone else sees their own photos: their albums + their uploads.
  if (!listAuth.valid) {
    return createErrorResponse(listAuth.error, 401)
  }
  if (listAuth.role !== 'Superadmin') {
    const keys = await listOwnSharedKeys(env, listAuth)
    const images = await Promise.all(keys
      .filter((key) => GALLERY_MEDIA.test(key))
      .map(async (key) => enrichImageWithMetadata(env, { key, url: `${baseUrl}${key}`, uploaded: null })))
    return createResponse(JSON.stringify({ images, scope: 'own' }), 200)
  }

  // R2 list() returns max 1000 objects per call — paginate with cursor to get all
  const allObjects = []
  let cursor
  do {
    const listResult = await env.PHOTOS_BUCKET.list({ cursor })
    allObjects.push(...listResult.objects)
    cursor = listResult.truncated ? listResult.cursor : undefined
  } while (cursor)

  const images = await Promise.all(allObjects
    .filter((obj) => !obj.key.startsWith('trash/'))
    .filter((obj) => GALLERY_MEDIA.test(obj.key))
    .map(async (obj) => enrichImageWithMetadata(env, {
      key: obj.key,
      url: `${baseUrl}${obj.key}`,
      uploaded: obj.uploaded ? obj.uploaded.toISOString() : null
    })))

  return createResponse(JSON.stringify({ images }), 200)
}

const handleListTrashImages = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  const storage = await resolvePhotoStorage(auth, env)
  if (storage.mode === 'world') {
    const res = await callProxy(request, env, storage, ['read'], '/photos/trash/list')
    if (res.error) return createErrorResponse(res.error, 502)
    const items = (res.body?.items || []).map((item) => ({
      trashKey: item.trashKey,
      originalKey: item.originalKey || null,
      deletedAt: item.deletedAt || null,
      url: `${storage.deliveryBase}/photos/${item.trashKey}`
    }))
    return createResponse(JSON.stringify({ items }), 200)
  }

  const list = await env.PHOTOS_BUCKET.list({ prefix: 'trash/' })
  const baseUrl = resolveBaseUrl(env.PHOTOS_BASE_URL, 'https://vegvisr.imgix.net/')
  const items = []

  for (const obj of list.objects) {
    const { originalKey: fallbackKey, deletedAt: fallbackDeletedAt } = parseTrashKey(obj.key)
    let originalKey = fallbackKey
    let deletedAt = fallbackDeletedAt

    let deletedBy = null
    try {
      const head = await env.PHOTOS_BUCKET.head(obj.key)
      deletedBy = head?.customMetadata?.deletedBy || null
      if (head?.customMetadata?.originalKey) {
        originalKey = head.customMetadata.originalKey
      }
      if (head?.customMetadata?.deletedAt) {
        deletedAt = head.customMetadata.deletedAt
      }
    } catch {
      // ignore head errors
    }
    // The shared trash is everyone's: a user sees only what they deleted (deletedBy is recorded
    // from 2026-12-04; older trash is the Superadmin's).
    if (auth.role !== 'Superadmin' && !(deletedBy && ownerIdsOf(auth).includes(deletedBy))) continue

    items.push({
      trashKey: obj.key,
      originalKey: originalKey || null,
      deletedAt: deletedAt || null,
      url: `${baseUrl}${obj.key}`
    })
  }

  return createResponse(JSON.stringify({ items }), 200)
}

const handleRestoreTrashImage = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  let body
  try {
    body = await request.json()
  } catch {
    return createErrorResponse('Invalid JSON body', 400)
  }
  const trashKey = body?.trashKey
  const overwrite = !!body?.overwrite
  if (!trashKey) {
    return createErrorResponse('trashKey is required', 400)
  }

  const storage = await resolvePhotoStorage(auth, env)
  if (storage.mode === 'world') {
    const res = await callProxy(request, env, storage, ['delete'], '/photos/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashKey, originalKey: body?.originalKey || null, overwrite })
    })
    if (res.error) return createErrorResponse(res.error, res.status === 409 ? 409 : 502)
    return createResponse(JSON.stringify(res.body), 200)
  }

  const trashObject = await env.PHOTOS_BUCKET.get(trashKey)
  const trashedBy = trashObject?.customMetadata?.deletedBy || null
  if (!trashObject || (auth.role !== 'Superadmin' && !(trashedBy && ownerIdsOf(auth).includes(trashedBy)))) {
    return createErrorResponse('Trash object not found', 404)
  }

  let originalKey = body?.originalKey
  if (!originalKey) {
    const { originalKey: parsedOriginal } = parseTrashKey(trashKey)
    originalKey = parsedOriginal
  }
  if (!originalKey) {
    return createErrorResponse('originalKey is required', 400)
  }

  const existing = await env.PHOTOS_BUCKET.head(originalKey)
  if (existing && !overwrite) {
    return createErrorResponse('Destination already exists', 409)
  }
  // Overwriting a live photo is changing it: only allowed if that photo is the caller's to change.
  if (existing && auth.role !== 'Superadmin' && !(await canChangeKey(env, auth, originalKey))) {
    return createErrorResponse('Destination already exists', 409)
  }

  await env.PHOTOS_BUCKET.put(originalKey, trashObject.body, {
    httpMetadata: trashObject.httpMetadata
  })
  await env.PHOTOS_BUCKET.delete(trashKey)
  // The restored photo is the deleter's again (it left every album when it was deleted).
  const restoredOwner = trashObject.customMetadata?.uploadedBy || trashedBy
  if (restoredOwner) {
    await env.PHOTO_ALBUMS?.put(uploadIndexKey(restoredOwner, originalKey), new Date().toISOString())
  }

  return createResponse(JSON.stringify({ restored: originalKey, trashed: trashKey }), 200)
}

const handleDeleteTrashImage = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  let body
  try {
    body = await request.json()
  } catch {
    return createErrorResponse('Invalid JSON body', 400)
  }
  const trashKey = body?.trashKey
  if (!trashKey) {
    return createErrorResponse('trashKey is required', 400)
  }
  const storage = await resolvePhotoStorage(auth, env)
  if (storage.mode === 'world') {
    const res = await callProxy(request, env, storage, ['delete'], '/photos/trash', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashKey })
    })
    if (res.error) return createErrorResponse(res.error, 502)
    return createResponse(JSON.stringify(res.body), 200)
  }

  if (auth.role !== 'Superadmin') {
    const head = await env.PHOTOS_BUCKET.head(trashKey)
    const trashedBy = head?.customMetadata?.deletedBy || null
    if (!head || !(trashedBy && ownerIdsOf(auth).includes(trashedBy))) {
      return createErrorResponse('Trash object not found', 404)
    }
  }
  await env.PHOTOS_BUCKET.delete(trashKey)
  return createResponse(JSON.stringify({ deleted: trashKey }), 200)
}

const handleDeleteR2Image = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  const url = new URL(request.url)
  const key = url.searchParams.get('key')
  if (!key) {
    return createErrorResponse('Image key is required', 400)
  }

  // A world-mode photo lives in the founder's bucket; deleting from the shared one would report
  // success while their image stayed exactly where it was. The proxy also drops the key from the
  // albums in their own KV, which is why nothing is scanned centrally here.
  const storage = await resolvePhotoStorage(auth, env)
  if (storage.mode === 'world') {
    const res = await callProxy(request, env, storage, ['delete'], `/photos/${encodeURIComponent(key)}`, {
      method: 'DELETE'
    })
    if (res.error) return createErrorResponse(res.error, res.status === 404 ? 404 : 502)
    return createResponse(JSON.stringify(res.body), 200)
  }

  // Someone else's photo answers like a missing one. A photo that is also in another person's
  // album (or an ownerless one) is not the caller's alone: the delete cascades through every album.
  if (!(await canChangeKey(env, auth, key))) {
    return createErrorResponse('Image not found', 404)
  }
  const image = await env.PHOTOS_BUCKET.get(key)
  if (!image) {
    return createErrorResponse('Image not found', 404)
  }

  const deletedAt = new Date().toISOString()
  const trashKey = `trash/${Date.now()}-${key}`
  const uploader = await uploadedBy(env, auth, key)
  await env.PHOTOS_BUCKET.put(trashKey, image.body, {
    httpMetadata: image.httpMetadata,
    customMetadata: {
      originalKey: key,
      deletedAt,
      deletedBy: auth.email || auth.userId || '',
      ...(uploader ? { uploadedBy: uploader } : {})
    }
  })
  await env.PHOTOS_BUCKET.delete(key)
  if (uploader) await forgetUploadOwner(env, uploader, key)

  if (env.PHOTO_ALBUMS) {
    const list = await env.PHOTO_ALBUMS.list({ prefix: PHOTO_ALBUM_PREFIX })
    for (const entry of list.keys) {
      const name = entry.name.slice(PHOTO_ALBUM_PREFIX.length)
      const album = await readPhotoAlbum(env, name)
      if (!album || !Array.isArray(album.images)) continue
      if (!album.images.includes(key)) continue
      const updated = album.images.filter((item) => item !== key)
      const updatedAlbum = {
        ...album,
        images: updated,
        updatedAt: new Date().toISOString()
      }
      await env.PHOTO_ALBUMS.put(buildAlbumKey(name), JSON.stringify(updatedAlbum))
    }
  }

  return createResponse(JSON.stringify({ deleted: key, trashed: trashKey, deletedAt }), 200)
}

const handleUpload = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  let formData
  try {
    formData = await request.formData()
  } catch {
    return createErrorResponse('Expected a multipart/form-data body', 400)
  }
  const files = formData.getAll('file').filter((entry) => entry instanceof File)
  const customFilename = formData.get('filename')
  const albumName = normalizeAlbumName(formData.get('album'))
  const metadataInput = parseMetadataPayload({
    name: formData.get('name'),
    displayName: formData.get('displayName'),
    tags: formData.get('tags'),
    tagsCsv: formData.get('tagsCsv')
  })
  const baseUrl = resolveBaseUrl(env.PHOTOS_BASE_URL, 'https://vegvisr.imgix.net/')

  if (!files.length) {
    return createErrorResponse('Missing file', 400)
  }
  if (albumName && !env.PHOTO_ALBUMS) {
    return createErrorResponse('Album storage is not configured', 500)
  }

  // Read the album and run the owner check BEFORE writing any bytes. albums-worker applies this
  // rule to every album mutate; without it here, /upload is a way around it. Checking after the
  // R2 writes would leave orphaned objects behind on a 403.
  const storedAlbum = albumName ? await readPhotoAlbum(env, albumName) : null
  const existingAlbum = albumName ? storedAlbum || { name: albumName, images: [] } : null
  if (
    existingAlbum &&
    auth.role !== 'Superadmin' &&
    existingAlbum.createdBy &&
    existingAlbum.createdBy !== auth.userId &&
    existingAlbum.createdBy !== auth.email
  ) {
    return createErrorResponse('Unauthorized to modify this album', 403)
  }

  // A World Founder's bytes go into their own account, never into the shared bucket.
  const storage = await resolvePhotoStorage(auth, env)
  let proxy = null
  if (storage.mode === 'world') {
    proxy = await mintProxyToken(request, env, ['upload', 'album'])
    if (proxy.error) {
      // Refuse rather than quietly writing this founder's photo into the shared bucket. A silent
      // fallback here is how a tenancy boundary rots: nobody notices until the data is in the
      // wrong account.
      return createErrorResponse(`Own-account upload unavailable: ${proxy.error}`, 502)
    }
  }

  const uploadedKeys = []
  const baseTimestamp = Date.now()
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    const fileExtension = file.name ? file.name.split('.').pop() : ''
    if (!fileExtension) {
      return createErrorResponse('Invalid file name or extension', 400)
    }

    const baseName =
      files.length === 1 && customFilename
        ? customFilename
        : `${baseTimestamp}-${index + 1}`
    const fileName = `${baseName}.${fileExtension}`
    const contentType = fileExtension === 'svg' ? 'image/svg+xml' : file.type

    if (storage.mode === 'world') {
      // The proxy takes one file per request. Keys are built here either way, so a photo is named
      // the same whichever account it lands in.
      const forward = new FormData()
      forward.append('file', new File([await file.arrayBuffer()], fileName, { type: contentType }))
      forward.append('key', fileName)
      if (albumName) forward.append('album', albumName)
      if (auth.email) forward.append('actor', auth.email)
      const res = await fetch(`${storage.deliveryBase}/photos/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${proxy.token}` },
        body: forward
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.key) {
        return createErrorResponse(
          `Upload to ${storage.deliveryBase} failed (${res.status}): ${(body && body.error) || 'unknown'}`,
          502
        )
      }
      // The display name the uploader gave (VidoCut, Khalle send the original file name). The
      // world-mode album listing reads it from this central namespace by key, the same as the
      // shared-bucket path below; until 2026-12-04 this branch skipped it, so a founder's uploads
      // showed only their timestamp key.
      if (metadataInput.name || metadataInput.displayName || metadataInput.tags.length > 0) {
        await writeImageMetadata(env, body.key, metadataInput)
      }
      uploadedKeys.push(body.key)
      continue
    }

    // A chosen `filename` can name a photo that already exists — overwriting it replaces that
    // photo for everyone who uses it. Only allowed when the existing photo is the caller's to change.
    if (auth.role !== 'Superadmin' && (await env.PHOTOS_BUCKET.head(fileName))) {
      if (!(await canChangeKey(env, auth, fileName))) {
        return createErrorResponse(`A photo named ${fileName} already exists — choose another filename`, 409)
      }
    }

    await env.PHOTOS_BUCKET.put(fileName, file.stream(), {
      httpMetadata: { contentType }
    })
    if (metadataInput.name || metadataInput.displayName || metadataInput.tags.length > 0) {
      await writeImageMetadata(env, fileName, metadataInput)
    }
    await recordUploadOwner(env, auth, fileName)
    uploadedKeys.push(fileName)
  }

  // In world mode the proxy already wrote the album record into the founder's own KV from the
  // `album` field above. Writing it centrally too would split the same album across two stores.
  // The app's album panel still reads the central namespace, so a world-mode album is not visible
  // there yet — that is the next slice, not a silent loss: her own storage holds the truth.
  if (albumName && storage.mode !== 'world') {
    const merged = [...new Set([...(existingAlbum.images || []), ...uploadedKeys])]
    const auditEntry = {
      action: 'add_images',
      actor: auth.email || auth.userId,
      actorRole: auth.role || null,
      at: new Date().toISOString(),
      details: { added: uploadedKeys.length }
    }
    // Spread the existing record first. The previous version rebuilt it from three fields, which
    // silently dropped createdBy, the seo* fields, isShared, shareId, hiddenImages and both audit
    // logs — so an upload into a published album unpublished it.
    const album = {
      ...existingAlbum,
      name: albumName,
      images: merged,
      createdAt: existingAlbum.createdAt || auditEntry.at,
      // Only an album this upload CREATES gets an owner. A legacy album that predates
      // ownership has createdBy null, and claiming it on the first authenticated upload would
      // 403 every other contributor from then on — `agent-generated`, shared by every
      // Agent-Builder user and unowned since before /upload required a token, is exactly that
      // case. albums-worker sets createdBy on creation only and never claims on a mutate; this
      // now matches.
      createdBy: storedAlbum ? (storedAlbum.createdBy ?? null) : (auth.email || auth.userId),
      updatedAt: auditEntry.at,
      lastModifiedBy: auditEntry.actor,
      lastModifiedRole: auditEntry.actorRole,
      lastModifiedAction: auditEntry.action,
      auditLog: appendAuditEntry(existingAlbum, auditEntry),
      superadminAuditLog:
        auth.role === 'Superadmin'
          ? appendSuperadminAuditEntry(existingAlbum, auditEntry)
          : existingAlbum.superadminAuditLog || []
    }
    await env.PHOTO_ALBUMS.put(buildAlbumKey(albumName), JSON.stringify(album))
  }

  const origin = storage.mode === 'world' ? `${storage.deliveryBase}/photos/` : baseUrl
  const urls = uploadedKeys.map((key) => `${origin}${key}`)
  return createResponse(JSON.stringify({
    urls,
    keys: uploadedKeys,
    album: albumName || null,
    storage: storage.mode
  }), 200)
}

const handleImageMetadata = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  if (!env.PHOTO_ALBUMS) {
    return createErrorResponse('Metadata storage is not configured', 500)
  }

  if (request.method === 'GET') {
    const url = new URL(request.url)
    const key = url.searchParams.get('key')
    if (!key) {
      return createErrorResponse('key is required', 400)
    }
    if (!(await canSeeKey(env, auth, key))) {
      return createErrorResponse('Image not found', 404)
    }
    const metadata = await readImageMetadata(env, key)
    return createResponse(JSON.stringify({
      key,
      name: metadata?.name || null,
      displayName: metadata?.displayName || null,
      tags: metadata?.tags || []
    }), 200)
  }

  let body
  try {
    body = await request.json()
  } catch {
    return createErrorResponse('Invalid JSON body', 400)
  }

  const key = typeof body?.key === 'string' ? body.key.trim() : ''
  if (!key) {
    return createErrorResponse('key is required', 400)
  }

  const exists = await env.PHOTOS_BUCKET.head(key)
  if (!exists || !(await canChangeKey(env, auth, key))) {
    return createErrorResponse('Image not found', 404)
  }

  const metadata = await writeImageMetadata(env, key, body)
  return createResponse(JSON.stringify(metadata), 200)
}

const handleSuggestImageMetadata = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  let body
  try {
    body = await request.json()
  } catch {
    return createErrorResponse('Invalid JSON body', 400)
  }

  const key = typeof body?.key === 'string' ? body.key.trim() : ''
  const providedImageDataUrl = typeof body?.imageDataUrl === 'string' ? body.imageDataUrl.trim() : ''
  if (!key) {
    return createErrorResponse('key is required', 400)
  }

  const exists = await env.PHOTOS_BUCKET.head(key)
  if (!exists || !(await canSeeKey(env, auth, key))) {
    return createErrorResponse('Image not found', 404)
  }

  const imageUrl = `${resolveBaseUrl(env.PHOTOS_BASE_URL, 'https://vegvisr.imgix.net/')}${key}`
  let analysisDataUrl = providedImageDataUrl

  if (analysisDataUrl && !analysisDataUrl.startsWith('data:image/')) {
    return createErrorResponse('imageDataUrl must be a valid data:image/... URL', 400)
  }

  if (!analysisDataUrl) {
    const analysisUrl = new URL(imageUrl)
    analysisUrl.searchParams.set('fit', 'max')
    analysisUrl.searchParams.set('w', '1024')
    analysisUrl.searchParams.set('h', '1024')
    const analysisImageResponse = await fetch(analysisUrl.toString())
    if (!analysisImageResponse.ok) {
      return createErrorResponse(`Failed to fetch image for analysis (${analysisImageResponse.status})`, 502)
    }
    const analysisContentType = analysisImageResponse.headers.get('content-type') || 'image/png'
    const analysisBuffer = await analysisImageResponse.arrayBuffer()
    analysisDataUrl = `data:${analysisContentType};base64,${arrayBufferToBase64(analysisBuffer)}`
  }
  const openaiBaseUrl = resolveBaseUrl(env.OPENAI_WORKER_BASE_URL, OPENAI_WORKER_BASE_URL).replace(/\/$/, '')

  const prompt = [
    'Analyze this single image asset and suggest semantic metadata.',
    'Return only valid JSON with this exact shape:',
    '{"label":"lowercase-kebab-case-label","tags":["tag-one","tag-two"]}',
    'Rules:',
    '- keep the label short and specific',
    '- use lowercase kebab-case for the label',
    '- tags should be short lowercase words or hyphenated phrases',
    '- focus on what the asset is visually, such as shape, color, style, logo, icon, solid, outline, glow',
    '- do not include file extensions',
    '- do not mention the background unless it is part of the asset',
    '- maximum 6 tags'
  ].join('\n')

  const openaiResponse = await fetch(`${openaiBaseUrl}/gpt-4o`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      userId: auth.userId,
      temperature: 0.2,
      max_tokens: 250,
      messages: [
        {
          role: 'system',
          content: 'You produce concise semantic labels for visual assets and return JSON only.'
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: analysisDataUrl } }
          ]
        }
      ]
    })
  })

  if (!openaiResponse.ok) {
    const errorText = await openaiResponse.text()
    return createErrorResponse(errorText || `OpenAI worker error (${openaiResponse.status})`, openaiResponse.status)
  }

  const completion = await openaiResponse.json()
  const rawContent = completion?.choices?.[0]?.message?.content
  const parsed = extractJsonObject(rawContent)
  if (!parsed) {
    return createErrorResponse('Could not parse metadata suggestion from model response', 502)
  }

  const normalized = parseMetadataPayload({
    name: parsed.label || parsed.name || parsed.displayName || null,
    displayName: parsed.label || parsed.displayName || parsed.name || null,
    tags: parsed.tags || []
  })

  return createResponse(JSON.stringify({
    key,
    imageUrl,
    label: normalized.displayName || normalized.name || null,
    name: normalized.name,
    displayName: normalized.displayName,
    tags: normalized.tags
  }), 200)
}

const handleUploadFavicon = async (request, env) => {
  const auth = await validateAuth(request, env)
  if (!auth.valid) {
    return createErrorResponse(auth.error, 401)
  }

  let formData
  try {
    formData = await request.formData()
  } catch {
    return createErrorResponse('Expected a multipart/form-data body', 400)
  }
  const files = formData.getAll('file').filter((entry) => entry instanceof File)
  const customFilename = formData.get('filename')
  const baseUrl = resolveBaseUrl(env.FAVICONS_BASE_URL, '')

  if (!env.FAVICONS_BUCKET) {
    return createErrorResponse('Favicon storage is not configured', 500)
  }
  if (!files.length) {
    return createErrorResponse('Missing file', 400)
  }

  const uploadedKeys = []
  const baseTimestamp = Date.now()
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    const fileExtension = file.name ? file.name.split('.').pop() : ''
    if (!fileExtension) {
      return createErrorResponse('Invalid file name or extension', 400)
    }

    const baseName =
      files.length === 1 && customFilename
        ? customFilename
        : `favicons/${baseTimestamp}-${index + 1}`
    const fileName = `${baseName}.${fileExtension}`
    const contentType = fileExtension === 'svg' ? 'image/svg+xml' : file.type

    await env.FAVICONS_BUCKET.put(fileName, file.stream(), {
      httpMetadata: { contentType }
    })
    uploadedKeys.push(fileName)
  }

  const urls = baseUrl ? uploadedKeys.map((key) => `${baseUrl}${key}`) : []
  return createResponse(JSON.stringify({ urls, keys: uploadedKeys }), 200)
}

const handleListFavicons = async (request, env) => {
  if (!env.FAVICONS_BUCKET) {
    return createErrorResponse('Favicon storage is not configured', 500)
  }
  const url = new URL(request.url)
  const prefix = url.searchParams.get('prefix') || 'favicons/'
  const list = await env.FAVICONS_BUCKET.list({ prefix })
  const baseUrl = resolveBaseUrl(env.FAVICONS_BASE_URL, '')
  const items = list.objects.map((obj) => ({
    key: obj.key,
    url: baseUrl ? `${baseUrl}${obj.key}` : obj.key
  }))
  return createResponse(JSON.stringify({ items }), 200)
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders })
    }

    const url = new URL(request.url)
    const pathname = url.pathname

    try {
      if (pathname === '/health' && request.method === 'GET') {
        return createResponse(JSON.stringify({
          status: 'healthy',
          worker: 'vegvisr-photos-worker',
          timestamp: new Date().toISOString()
        }), 200)
      }

      if (pathname === '/openapi.json' && request.method === 'GET') {
        const spec = {
          openapi: '3.0.3',
          info: {
            title: 'Photos Worker API',
            version: '1.0.0',
            description: 'Cloudflare Worker for managing photos, albums, favicons, and trash in R2 storage. Every write endpoint, and every endpoint that reads a non-shared album or image metadata, requires an X-API-Token header carrying the caller\'s emailVerificationToken.'
          },
          components: {
            securitySchemes: {
              ApiToken: {
                type: 'apiKey',
                in: 'header',
                name: 'X-API-Token',
                description: "The caller's emailVerificationToken from the D1 config table."
              }
            }
          },
          paths: {
            '/health': {
              get: {
                summary: 'Health check',
                description: 'Returns the health status of the worker.',
                responses: {
                  '200': {
                    description: 'Worker is healthy',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            status: { type: 'string', example: 'healthy' },
                            worker: { type: 'string', example: 'vegvisr-photos-worker' },
                            timestamp: { type: 'string', format: 'date-time' }
                          }
                        }
                      }
                    }
                  }
                }
              }
            },
            '/openapi.json': {
              get: {
                summary: 'OpenAPI specification',
                description: 'Returns this OpenAPI 3.0 specification.',
                responses: {
                  '200': {
                    description: 'OpenAPI spec',
                    content: { 'application/json': { schema: { type: 'object' } } }
                  }
                }
              }
            },
            '/list-r2-images': {
              get: {
                summary: 'List images',
                description: 'List images from R2 storage, optionally filtered by album name or share ID. Private albums require authentication.',
                parameters: [
                  { name: 'album', in: 'query', required: false, schema: { type: 'string' }, description: 'Album name to filter by' },
                  { name: 'share', in: 'query', required: false, schema: { type: 'string' }, description: 'Share ID for shared album access' }
                ],
                responses: {
                  '200': {
                    description: 'List of images',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            images: {
                              type: 'array',
                              items: {
                                type: 'object',
                                properties: {
                                  key: { type: 'string' },
                                  url: { type: 'string' },
                                  uploaded: { type: 'string', format: 'date-time', nullable: true }
                                }
                              }
                            },
                            album: { type: 'string', nullable: true }
                          }
                        }
                      }
                    }
                  },
                  '401': { description: 'Unauthorized — missing or invalid token' },
                  '403': { description: 'Forbidden — not authorized for this album' },
                  '404': { description: 'Album not found' },
                  '500': { description: 'Album storage not configured' }
                }
              }
            },
            '/upload': {
              post: {
                security: [{ ApiToken: [] }],
                summary: 'Upload images',
                description: 'Upload one or more image files to R2 storage, optionally adding them to an album and storing semantic metadata.',
                requestBody: {
                  required: true,
                  content: {
                    'multipart/form-data': {
                      schema: {
                        type: 'object',
                        properties: {
                          file: { type: 'array', items: { type: 'string', format: 'binary' }, description: 'One or more image files' },
                          filename: { type: 'string', description: 'Custom filename (single file upload only)' },
                          album: { type: 'string', description: 'Album name to add uploaded images to' },
                          name: { type: 'string', description: 'Semantic asset name' },
                          displayName: { type: 'string', description: 'Human-readable asset label' },
                          tags: { type: 'string', description: 'JSON array of tags' },
                          tagsCsv: { type: 'string', description: 'Comma-separated tags' }
                        },
                        required: ['file']
                      }
                    }
                  }
                },
                responses: {
                  '200': {
                    description: 'Upload successful',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            urls: { type: 'array', items: { type: 'string' } },
                            keys: { type: 'array', items: { type: 'string' } },
                            album: { type: 'string', nullable: true }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'Missing file or invalid file name' },
                  '500': { description: 'Album storage not configured' }
                }
              }
            },
            '/image-metadata': {
              get: {
                security: [{ ApiToken: [] }],
                summary: 'Get image metadata',
                description: 'Fetch semantic metadata for a single image key.',
                parameters: [
                  { name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'R2 object key of the image' }
                ],
                responses: {
                  '200': {
                    description: 'Metadata fetched',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            key: { type: 'string' },
                            name: { type: 'string', nullable: true },
                            displayName: { type: 'string', nullable: true },
                            tags: { type: 'array', items: { type: 'string' } }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'key is required' },
                  '401': { description: 'Unauthorized' }
                }
              },
              post: {
                summary: 'Save image metadata',
                description: 'Create or update semantic metadata for an image key.',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          key: { type: 'string' },
                          name: { type: 'string', nullable: true },
                          displayName: { type: 'string', nullable: true },
                          tags: { type: 'array', items: { type: 'string' } }
                        },
                        required: ['key']
                      }
                    }
                  }
                },
                responses: {
                  '200': { description: 'Metadata saved' },
                  '400': { description: 'Invalid request' },
                  '401': { description: 'Unauthorized' },
                  '404': { description: 'Image not found' }
                }
              },
              patch: {
                summary: 'Patch image metadata',
                description: 'Alias of POST for metadata updates.',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          key: { type: 'string' },
                          name: { type: 'string', nullable: true },
                          displayName: { type: 'string', nullable: true },
                          tags: { type: 'array', items: { type: 'string' } }
                        },
                        required: ['key']
                      }
                    }
                  }
                },
                responses: {
                  '200': { description: 'Metadata saved' },
                  '400': { description: 'Invalid request' },
                  '401': { description: 'Unauthorized' },
                  '404': { description: 'Image not found' }
                }
              }
            },
            '/suggest-image-metadata': {
              post: {
                security: [{ ApiToken: [] }],
                summary: 'Suggest image metadata',
                description: 'Analyze an image with the OpenAI worker and return a suggested label and tags.',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          key: { type: 'string', description: 'R2 object key of the image to analyze' },
                          imageDataUrl: {
                            type: 'string',
                            description: 'Optional data:image/... URL prepared by the frontend for vision analysis, useful for SVG assets.'
                          }
                        },
                        required: ['key']
                      }
                    }
                  }
                },
                responses: {
                  '200': {
                    description: 'Suggestion generated',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            key: { type: 'string' },
                            imageUrl: { type: 'string' },
                            label: { type: 'string', nullable: true },
                            name: { type: 'string', nullable: true },
                            displayName: { type: 'string', nullable: true },
                            tags: { type: 'array', items: { type: 'string' } }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'Invalid request' },
                  '401': { description: 'Unauthorized' },
                  '404': { description: 'Image not found' },
                  '502': { description: 'Model output could not be parsed' }
                }
              }
            },
            '/upload-favicon': {
              post: {
                security: [{ ApiToken: [] }],
                summary: 'Upload favicon',
                description: 'Upload one or more favicon files to the FAVICONS_BUCKET.',
                requestBody: {
                  required: true,
                  content: {
                    'multipart/form-data': {
                      schema: {
                        type: 'object',
                        properties: {
                          file: { type: 'array', items: { type: 'string', format: 'binary' }, description: 'One or more favicon files' },
                          filename: { type: 'string', description: 'Custom filename (single file upload only)' }
                        },
                        required: ['file']
                      }
                    }
                  }
                },
                responses: {
                  '200': {
                    description: 'Upload successful',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            urls: { type: 'array', items: { type: 'string' } },
                            keys: { type: 'array', items: { type: 'string' } }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'Missing file or invalid file name' },
                  '500': { description: 'Favicon storage not configured' }
                }
              }
            },
            '/favicons': {
              get: {
                summary: 'List favicons',
                description: 'List favicon files from FAVICONS_BUCKET.',
                parameters: [
                  { name: 'prefix', in: 'query', required: false, schema: { type: 'string', default: 'favicons/' }, description: 'Key prefix to filter by' }
                ],
                responses: {
                  '200': {
                    description: 'List of favicons',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            items: {
                              type: 'array',
                              items: {
                                type: 'object',
                                properties: {
                                  key: { type: 'string' },
                                  url: { type: 'string' }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  },
                  '500': { description: 'Favicon storage not configured' }
                }
              }
            },
            '/delete-r2-image': {
              delete: {
                security: [{ ApiToken: [] }],
                summary: 'Delete an image (move to trash)',
                description: 'Soft-deletes an image by moving it to the trash/ prefix in R2 and removing it from any albums.',
                parameters: [
                  { name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'R2 object key of the image to delete' }
                ],
                responses: {
                  '200': {
                    description: 'Image moved to trash',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            deleted: { type: 'string' },
                            trashed: { type: 'string' },
                            deletedAt: { type: 'string', format: 'date-time' }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'Image key is required' },
                  '404': { description: 'Image not found' }
                }
              }
            },
            '/trash/list': {
              get: {
                security: [{ ApiToken: [] }],
                summary: 'List trashed images',
                description: 'List all soft-deleted images in the trash/ prefix.',
                responses: {
                  '200': {
                    description: 'List of trashed items',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            items: {
                              type: 'array',
                              items: {
                                type: 'object',
                                properties: {
                                  trashKey: { type: 'string' },
                                  originalKey: { type: 'string', nullable: true },
                                  deletedAt: { type: 'string', format: 'date-time', nullable: true },
                                  url: { type: 'string' }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            },
            '/trash/restore': {
              post: {
                security: [{ ApiToken: [] }],
                summary: 'Restore a trashed image',
                description: 'Restore an image from trash back to its original key.',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          trashKey: { type: 'string', description: 'Key of the trashed object' },
                          originalKey: { type: 'string', description: 'Original key to restore to (auto-detected if omitted)' },
                          overwrite: { type: 'boolean', default: false, description: 'Overwrite if destination exists' }
                        },
                        required: ['trashKey']
                      }
                    }
                  }
                },
                responses: {
                  '200': {
                    description: 'Image restored',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            restored: { type: 'string' },
                            trashed: { type: 'string' }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'Invalid request — trashKey or originalKey missing' },
                  '404': { description: 'Trash object not found' },
                  '409': { description: 'Destination already exists (use overwrite: true)' }
                }
              }
            },
            '/trash/delete': {
              delete: {
                security: [{ ApiToken: [] }],
                summary: 'Permanently delete a trashed image',
                description: 'Permanently removes an image from the trash.',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: {
                          trashKey: { type: 'string', description: 'Key of the trashed object to permanently delete' }
                        },
                        required: ['trashKey']
                      }
                    }
                  }
                },
                responses: {
                  '200': {
                    description: 'Image permanently deleted',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            deleted: { type: 'string' }
                          }
                        }
                      }
                    }
                  },
                  '400': { description: 'trashKey is required' }
                }
              }
            }
          }
        }
        return createResponse(JSON.stringify(spec, null, 2), 200)
      }

      if (pathname === '/list-r2-images' && request.method === 'GET') {
        return await handleListR2Images(request, env)
      }
      if (pathname === '/upload' && request.method === 'POST') {
        return await handleUpload(request, env)
      }
      if (pathname === '/image-metadata' && (request.method === 'GET' || request.method === 'POST' || request.method === 'PATCH')) {
        return await handleImageMetadata(request, env)
      }
      if (pathname === '/suggest-image-metadata' && request.method === 'POST') {
        return await handleSuggestImageMetadata(request, env)
      }
      if (pathname === '/upload-favicon' && request.method === 'POST') {
        return await handleUploadFavicon(request, env)
      }
      if (pathname === '/favicons' && request.method === 'GET') {
        return await handleListFavicons(request, env)
      }
      if (pathname === '/delete-r2-image' && request.method === 'DELETE') {
        return await handleDeleteR2Image(request, env)
      }
      if (pathname === '/trash/list' && request.method === 'GET') {
        return await handleListTrashImages(request, env)
      }
      if (pathname === '/trash/restore' && request.method === 'POST') {
        return await handleRestoreTrashImage(request, env)
      }
      if (pathname === '/trash/delete' && request.method === 'DELETE') {
        return await handleDeleteTrashImage(request, env)
      }

      return createErrorResponse('Not found', 404)
    } catch (error) {
      console.error('Photos worker error:', error)
      return createErrorResponse('Internal server error', 500)
    }
  }
}
