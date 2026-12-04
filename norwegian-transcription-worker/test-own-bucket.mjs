// Own-bucket audio (2026-12-04): who an upload belongs to is proven (service binding or X-API-Token),
// a person without a public recordings address falls back to the shared bucket, and transcription
// reads a file back from a known public address only. Fake D1, fake shared bucket, fake fetch.
//
// Run:  node norwegian-transcription-worker/test-own-bucket.mjs   (exit 0 = pass)
import worker from './index.js'

let failures = 0
const check = (name, ok, msg = '') => { if (ok) console.log(`ok    ${name}`); else { failures++; console.error(`FAIL  ${name}\n      ${msg}`) } }

const ROWS = {
  'stine@example.com': { email: 'stine@example.com', token: 'tok-stine', cf_r2_account_id: 'acct1', cf_r2_bucket: 'meeting-recordings', cf_r2_access_key_id: 'AK', cf_r2_secret: 'SK', cf_r2_public_base: 'https://recordings.stine.example' },
  'heine@example.com': { email: 'heine@example.com', token: 'tok-heine', cf_r2_account_id: 'acct2', cf_r2_bucket: 'meeting-recordings', cf_r2_access_key_id: 'AK', cf_r2_secret: 'SK', cf_r2_public_base: null },
}
const db = {
  prepare(sql) {
    let args = []
    return {
      bind(...a) { args = a; return this },
      async first() {
        if (/WHERE emailVerificationToken = \?/.test(sql)) { const r = Object.values(ROWS).find((x) => x.token === args[0]); return r ? { email: r.email } : null }
        if (/FROM config WHERE email = \?/.test(sql)) return ROWS[args[0]] || null
        if (/cf_r2_public_base = \?/.test(sql)) return Object.values(ROWS).some((x) => x.cf_r2_public_base && args.includes(x.cf_r2_public_base)) ? { ok: 1 } : null
        throw new Error('unexpected SQL ' + sql)
      },
    }
  },
}
function makeEnv() {
  const shared = new Map()
  return {
    shared,
    env: {
      ACCOUNT_ID: 'platform',
      vegvisr_org: db,
      NORWEGIAN_AUDIO_BUCKET: {
        async put(key, body) { shared.set(key, body) },
        async get(key) { const b = shared.get(key); return b ? { arrayBuffer: async () => b, customMetadata: { originalFileName: 'x.m4a' } } : null },
      },
    },
  }
}
const ownPuts = []
const fetched = []
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  if (u.includes('.r2.cloudflarestorage.com/') && init.method === 'PUT') { ownPuts.push(u); return new Response('', { status: 200 }) }
  fetched.push(u)
  if (u.startsWith('https://recordings.stine.example/')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  return new Response('not here', { status: 404 })
}

const upload = (host, headers) => worker.fetch(new Request(`https://${host}/upload`, {
  method: 'POST', headers: { 'X-File-Name': 'a.m4a', 'Content-Type': 'audio/mp4', ...headers }, body: new Uint8Array([9, 9]),
}), makeEnv().env)

// 1. Public caller with Stine's token → her own bucket, her public address.
{
  ownPuts.length = 0
  const r = await (await upload('norwegian-transcription-worker.torarnehave.workers.dev', { 'X-API-Token': 'tok-stine' })).json()
  check('token → own bucket', ownPuts.length === 1 && ownPuts[0].includes('meeting-recordings'), JSON.stringify(ownPuts))
  check('token → own public URL', r.success && r.audioUrl.startsWith('https://recordings.stine.example/audio/'), JSON.stringify(r))
}
// 2. Public caller CLAIMING Stine's email without a token → shared bucket (the hole this closes).
{
  ownPuts.length = 0
  const r = await (await upload('norwegian-transcription-worker.torarnehave.workers.dev', { 'X-User-Email': 'stine@example.com' })).json()
  check('claimed email without token → shared bucket', ownPuts.length === 0 && r.audioUrl.startsWith('https://audio.vegvisr.org/audio/'), JSON.stringify(r))
}
// 3. Token for Stine but claiming heine → the token's email decides (Stine's bucket).
{
  ownPuts.length = 0
  const r = await (await upload('norwegian-transcription-worker.torarnehave.workers.dev', { 'X-API-Token': 'tok-stine', 'X-User-Email': 'heine@example.com' })).json()
  check('token email wins over claimed email', r.audioUrl.startsWith('https://recordings.stine.example/'), JSON.stringify(r))
}
// 4. Service binding (agent-worker) passes the email → trusted.
{
  ownPuts.length = 0
  const r = await (await upload('norwegian-transcription-worker', { 'X-User-Email': 'stine@example.com' })).json()
  check('service binding → own bucket', ownPuts.length === 1 && r.audioUrl.startsWith('https://recordings.stine.example/'), JSON.stringify(r))
}
// 5. Own R2 but no public address (heine) → shared bucket, not a null audioUrl.
{
  ownPuts.length = 0
  const r = await (await upload('norwegian-transcription-worker', { 'X-User-Email': 'heine@example.com' })).json()
  check('no public base → shared bucket with a URL', ownPuts.length === 0 && r.success && r.audioUrl.startsWith('https://audio.vegvisr.org/'), JSON.stringify(r))
}
// 6. Diarize/transcribe read-back: own public address allowed, arbitrary host refused.
{
  const { env } = makeEnv()
  const diar = (audioUrl) => worker.fetch(new Request('https://norwegian-transcription-worker.torarnehave.workers.dev/diarize-audio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audioUrl }) }), env)
  fetched.length = 0
  const bad = await diar('https://evil.example/audio/a.m4a')
  check('unknown host refused, never fetched', bad.status === 400 && fetched.length === 0, `${bad.status} ${JSON.stringify(fetched)}`)
  const missing = await diar('https://audio.vegvisr.org/audio/none.m4a')
  check('shared bucket miss → 404', missing.status === 404)
  fetched.length = 0
  const own = await diar('https://recordings.stine.example/audio/2026-a.m4a')
  check('own public address is fetched', fetched[0] === 'https://recordings.stine.example/audio/2026-a.m4a', JSON.stringify(fetched))
  check('own public address passes the URL check', own.status !== 400, `status ${own.status}: ${(await own.text()).slice(0, 200)}`)
}

if (failures) { console.error(`\n${failures} failed`); process.exit(1) }
console.log('\nall passed')
