// Read-access tests for albums-worker (2026-12-04): who may list and read which album.
// Runs on plain Node 22 against fake D1/KV bindings — no Cloudflare needed.
//   node albums-worker/test-read-access.mjs
import worker from './index.js'

const users = {
  'tok-admin': { user_id: 'u-admin', email: 'admin@example.org', Role: 'Superadmin' },
  'tok-kari': { user_id: 'u-kari', email: 'kari@example.org', Role: 'User' },
  'tok-ola': { user_id: 'u-ola', email: 'ola@example.org', Role: 'User' },
}

const albums = {
  'album:admin-private': { name: 'admin-private', createdBy: 'admin@example.org', images: ['a.jpg'] },
  'album:kari-private': { name: 'kari-private', createdBy: 'kari@example.org', images: ['k.jpg'] },
  'album:kari-by-id': { name: 'kari-by-id', createdBy: 'u-kari', images: ['k2.jpg'] },
  'album:ola-published': { name: 'ola-published', createdBy: 'ola@example.org', isShared: true, shareId: 's1', images: ['o.jpg'] },
  'album:agent-generated': { name: 'agent-generated', createdBy: null, images: ['x.jpg', 'y.jpg'] },
}

const env = {
  vegvisr_org: {
    prepare(sql) {
      return {
        bind(value) {
          return {
            async first() {
              if (sql.includes('emailVerificationToken')) return users[value] || null
              return null // resolvePhotoStorage: nobody here is a World Founder
            },
          }
        },
      }
    },
  },
  PHOTO_ALBUMS: {
    async list({ prefix }) {
      return { keys: Object.keys(albums).filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }
    },
    async get(key) {
      return albums[key] ? JSON.stringify(albums[key]) : null
    },
  },
}

const call = async (token, path) => {
  const res = await worker.fetch(new Request(`https://albums.test${path}`, { headers: { 'X-API-Token': token } }), env, {})
  return { status: res.status, body: await res.json() }
}

let failed = 0
const check = (label, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed += 1
}
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

// The list
let r = await call('tok-admin', '/photo-albums')
check('Superadmin lists every album', same(r.body.albums, ['admin-private', 'kari-private', 'kari-by-id', 'ola-published', 'agent-generated']))
r = await call('tok-kari', '/photo-albums')
check('a user lists only her own (by email and by user id)', same(r.body.albums, ['kari-private', 'kari-by-id']))
r = await call('tok-kari', '/photo-albums?includeMeta=1')
check('includeMeta follows the same rule', same(r.body.albums.map((a) => a.name), ['kari-private', 'kari-by-id']))
r = await call('tok-ola', '/photo-albums')
check("a user does not see others' or ownerless albums", same(r.body.albums, ['ola-published']))

// Reading one album
r = await call('tok-kari', '/photo-album?name=kari-private')
check('a user reads her own album', r.status === 200 && r.body.images?.[0] === 'k.jpg')
r = await call('tok-kari', '/photo-album?name=admin-private')
check("a user cannot read someone else's private album (404)", r.status === 404 && !r.body.images)
r = await call('tok-kari', '/photo-album?name=agent-generated')
check('a user cannot read an ownerless album (404)', r.status === 404)
r = await call('tok-kari', '/photo-album?name=ola-published')
check("a user can read someone else's PUBLISHED album", r.status === 200)
r = await call('tok-kari', '/photo-album?name=does-not-exist')
check('a missing album still answers 404', r.status === 404)
r = await call('tok-admin', '/photo-album?name=kari-private')
check("Superadmin reads anyone's album", r.status === 200)
r = await call('tok-admin', '/photo-album?name=agent-generated')
check('Superadmin reads an ownerless album', r.status === 200)
r = await call('bad-token', '/photo-albums')
check('a bad token is still refused (401)', r.status === 401)

if (failed) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall read-access checks passed')
