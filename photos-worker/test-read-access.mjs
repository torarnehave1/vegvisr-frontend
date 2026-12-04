// Access tests for photos-worker's SHARED bucket (2026-12-04): who may list, read, delete,
// restore, re-tag and overwrite which photo. Plain Node 22, fake D1/KV/R2 — no Cloudflare needed.
//   node photos-worker/test-read-access.mjs
import worker from './index.js'

const users = {
  'tok-admin': { user_id: 'u-admin', email: 'admin@example.org', Role: 'Superadmin' },
  'tok-kari': { user_id: 'u-kari', email: 'kari@example.org', Role: 'User' },
  'tok-ola': { user_id: 'u-ola', email: 'ola@example.org', Role: 'User' },
}

const fresh = () => {
  const kv = new Map(Object.entries({
    'album:admin-private': JSON.stringify({ name: 'admin-private', createdBy: 'admin@example.org', images: ['a.jpg', 'shared.jpg'] }),
    'album:kari-private': JSON.stringify({ name: 'kari-private', createdBy: 'kari@example.org', images: ['k.jpg', 'shared.jpg'] }),
    'album:published': JSON.stringify({ name: 'published', createdBy: 'admin@example.org', isShared: true, shareId: 's1', images: ['p.jpg'] }),
    'album:agent-generated': JSON.stringify({ name: 'agent-generated', createdBy: null, images: ['x.jpg'] }),
  }))
  const r2 = new Map(['a.jpg', 'shared.jpg', 'k.jpg', 'p.jpg', 'x.jpg', 'loose.jpg'].map((k) => [k, { body: 'img', customMetadata: {} }]))
  const env = {
    vegvisr_org: {
      prepare(sql) {
        return { bind: (v) => ({ first: async () => (sql.includes('emailVerificationToken') ? users[v] || null : null) }) }
      },
    },
    PHOTO_ALBUMS: {
      async list({ prefix }) {
        return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }
      },
      async get(key) { return kv.get(key) ?? null },
      async put(key, value) { kv.set(key, value) },
      async delete(key) { kv.delete(key) },
    },
    PHOTOS_BUCKET: {
      async list({ prefix = '' } = {}) {
        return { objects: [...r2.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, uploaded: new Date() })), truncated: false }
      },
      async head(key) { const o = r2.get(key); return o ? { customMetadata: o.customMetadata } : null },
      async get(key) { const o = r2.get(key); return o ? { body: o.body, httpMetadata: {}, customMetadata: o.customMetadata } : null },
      async put(key, body, opts = {}) { r2.set(key, { body, customMetadata: opts.customMetadata || {} }) },
      async delete(key) { r2.delete(key) },
    },
  }
  return { env, kv, r2 }
}

let state = fresh()
const call = async (token, method, path, body) => {
  const headers = token ? { 'X-API-Token': token } : {}
  let init = { method, headers }
  if (body instanceof FormData) init.body = body
  else if (body) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body) }
  const res = await worker.fetch(new Request(`https://photos.test${path}`, init), state.env, {})
  return { status: res.status, body: await res.json().catch(() => ({})) }
}
const keysOf = (r) => (r.body.images || []).map((i) => i.key).sort().join(',')

let failed = 0
const check = (label, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed += 1
}

// Album views
let r = await call('tok-kari', 'GET', '/list-r2-images?album=kari-private')
check('a user reads her own album', r.status === 200 && r.body.images?.length === 2)
r = await call('tok-kari', 'GET', '/list-r2-images?album=admin-private')
check("a user cannot read someone else's album (404)", r.status === 404 && !r.body.images)
r = await call('tok-kari', 'GET', '/list-r2-images?album=agent-generated')
check('a user cannot read an ownerless album (404)', r.status === 404)
r = await call(null, 'GET', '/list-r2-images?album=published')
check('a published album is readable without a token', r.status === 200)
r = await call(null, 'GET', '/list-r2-images?share=s1')
check('a share link still works without a token', r.status === 200)
r = await call('tok-admin', 'GET', '/list-r2-images?album=agent-generated')
check('Superadmin reads an ownerless album', r.status === 200)

// The whole bucket
r = await call(null, 'GET', '/list-r2-images')
check('listing the bucket without a token is refused (401)', r.status === 401)
r = await call('tok-admin', 'GET', '/list-r2-images')
check('Superadmin lists the whole bucket', keysOf(r) === 'a.jpg,k.jpg,loose.jpg,p.jpg,shared.jpg,x.jpg')
r = await call('tok-kari', 'GET', '/list-r2-images')
check('a user lists only the photos in her own albums', keysOf(r) === 'k.jpg,shared.jpg')
r = await call('tok-ola', 'GET', '/list-r2-images')
check('a user with no albums or uploads lists nothing', r.status === 200 && keysOf(r) === '')

// Upload records ownership, and the photo then appears in her list
let fd = new FormData()
fd.append('file', new File(['x'], 'mine.jpg', { type: 'image/jpeg' }))
fd.append('filename', 'ola-photo')
r = await call('tok-ola', 'POST', '/upload', fd)
check('a user uploads a photo', r.status === 200 && r.body.keys?.[0] === 'ola-photo.jpg')
r = await call('tok-ola', 'GET', '/list-r2-images')
check('an uploaded photo (no album) is in her own list', keysOf(r) === 'ola-photo.jpg')
fd = new FormData()
fd.append('file', new File(['evil'], 'x.jpg', { type: 'image/jpeg' }))
fd.append('filename', 'a')
r = await call('tok-ola', 'POST', '/upload', fd)
check("a user cannot overwrite someone else's photo by filename (409)", r.status === 409 && state.r2.get('a.jpg').body === 'img')

// Metadata
r = await call('tok-ola', 'GET', '/image-metadata?key=a.jpg')
check("a user cannot read tags of someone else's photo (404)", r.status === 404)
r = await call('tok-ola', 'POST', '/image-metadata', { key: 'a.jpg', tags: ['x'] })
check("a user cannot re-tag someone else's photo (404)", r.status === 404)
r = await call('tok-kari', 'POST', '/image-metadata', { key: 'k.jpg', tags: ['mine'] })
check('a user re-tags her own photo', r.status === 200)

// Delete
r = await call('tok-ola', 'DELETE', '/delete-r2-image?key=a.jpg')
check("a user cannot delete someone else's photo (404)", r.status === 404 && state.r2.has('a.jpg'))
r = await call('tok-kari', 'DELETE', '/delete-r2-image?key=shared.jpg')
check("a user cannot delete her photo while it is also in someone else's album", r.status === 404 && state.r2.has('shared.jpg'))
r = await call('tok-kari', 'DELETE', '/delete-r2-image?key=k.jpg')
check('a user deletes her own photo', r.status === 200 && !state.r2.has('k.jpg'))
const trashKey = r.body.trashed

// Trash
r = await call('tok-ola', 'GET', '/trash/list')
check("a user does not see someone else's trash", r.status === 200 && r.body.items.length === 0)
r = await call('tok-kari', 'GET', '/trash/list')
check('a user sees what she deleted', r.body.items?.length === 1 && r.body.items[0].trashKey === trashKey)
r = await call('tok-ola', 'POST', '/trash/restore', { trashKey })
check("a user cannot restore someone else's deleted photo (404)", r.status === 404)
r = await call('tok-ola', 'DELETE', '/trash/delete', { trashKey })
check("a user cannot purge someone else's trash (404)", r.status === 404 && state.r2.has(trashKey))
r = await call('tok-kari', 'POST', '/trash/restore', { trashKey })
check('a user restores her own deleted photo', r.status === 200 && state.r2.has('k.jpg'))
r = await call('tok-kari', 'GET', '/list-r2-images')
check('a restored photo is in her list again', keysOf(r).includes('k.jpg'))
r = await call('tok-admin', 'DELETE', '/delete-r2-image?key=loose.jpg')
check('Superadmin deletes any photo', r.status === 200)
r = await call('tok-admin', 'GET', '/trash/list')
check('Superadmin sees all trash', r.body.items?.length === 1)

if (failed) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall access checks passed')
