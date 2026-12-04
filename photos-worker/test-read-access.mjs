// Read-access tests for photos-worker album views (2026-12-04): GET /list-r2-images?album=<name>.
// Runs on plain Node 22 against fake D1/KV bindings — no Cloudflare needed.
//   node photos-worker/test-read-access.mjs
import worker from './index.js'

const users = {
  'tok-admin': { user_id: 'u-admin', email: 'admin@example.org', Role: 'Superadmin' },
  'tok-kari': { user_id: 'u-kari', email: 'kari@example.org', Role: 'User' },
}

const kv = {
  'album:admin-private': { name: 'admin-private', createdBy: 'admin@example.org', images: ['a.jpg'] },
  'album:kari-private': { name: 'kari-private', createdBy: 'kari@example.org', images: ['k.jpg'] },
  'album:published': { name: 'published', createdBy: 'admin@example.org', isShared: true, shareId: 's1', images: ['p.jpg'] },
  'album:agent-generated': { name: 'agent-generated', createdBy: null, images: ['x.jpg'] },
}

const env = {
  vegvisr_org: {
    prepare(sql) {
      return {
        bind(value) {
          return {
            async first() {
              if (sql.includes('emailVerificationToken')) return users[value] || null
              return null // nobody here is a World Founder
            },
          }
        },
      }
    },
  },
  PHOTO_ALBUMS: {
    async list({ prefix }) {
      return { keys: Object.keys(kv).filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }
    },
    async get(key) {
      return kv[key] ? JSON.stringify(kv[key]) : null
    },
  },
}

const call = async (token, album) => {
  const headers = token ? { 'X-API-Token': token } : {}
  const res = await worker.fetch(new Request(`https://photos.test/list-r2-images?album=${album}`, { headers }), env, {})
  return { status: res.status, body: await res.json() }
}

let failed = 0
const check = (label, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed += 1
}

let r = await call('tok-kari', 'kari-private')
check('a user reads her own album', r.status === 200 && r.body.images?.length === 1)
r = await call('tok-kari', 'admin-private')
check("a user cannot read someone else's album (404)", r.status === 404 && !r.body.images)
r = await call('tok-kari', 'agent-generated')
check('a user cannot read an ownerless album (404)', r.status === 404 && !r.body.images)
r = await call(null, 'published')
check('a published album is readable without a token', r.status === 200)
r = await call(null, 'kari-private')
check('an unpublished album needs a token (401)', r.status === 401)
r = await call('tok-admin', 'agent-generated')
check('Superadmin reads an ownerless album', r.status === 200)
r = await call('tok-admin', 'kari-private')
check("Superadmin reads anyone's album", r.status === 200)

if (failed) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall read-access checks passed')
