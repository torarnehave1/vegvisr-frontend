// node --test dash-worker/test/userdata.test.mjs   (Node 22+, no network)
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import dash from '../index.js'
import main from '../../main-worker/index.js'

const d1 = (db) => ({
  prepare(sql) {
    const make = (args) => ({
      bind: (...a) => make(a),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => db.prepare(sql).run(...args),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    })
    return make([])
  },
})
const ago = (s) => new Date(Date.now() - s * 1000).toISOString()

for (const [name, worker] of [['dash', dash], ['main', main]]) {
  const setup = (t) => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE config (user_id, email PRIMARY KEY, oauth_id, bio, profileimage, emailVerificationToken,
        Role, data, phone, phone_verified_at INTEGER, updated_at);
      CREATE TABLE login_magic_links (token, email, used, used_at);
      INSERT INTO config VALUES
        ('u1','a@example.org',NULL,'hi','pic','tokA','Superadmin','{"profile":{"name":"A"},"settings":{"secret":"s3cret"},"branding":{"mySite":"a.no"}}','+4790000001',111,NULL),
        ('u2','b@example.org',NULL,'','','tokB','User','{}',NULL,NULL,NULL);`)
    for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, () => {})
    const env = { vegvisr_org: d1(db), JWT_SECRET: 'x'.repeat(32) }
    const call = async (path, init = {}) => {
      const res = await worker.fetch(new Request('https://x.example' + path, init), env, {})
      const text = await res.text()
      return { status: res.status, text, body: text.startsWith('{') ? JSON.parse(text) : null }
    }
    return { db, call }
  }
  const bearer = (t) => ({ headers: { Authorization: `Bearer ${t}` } })
  const url = '/userdata?email=a@example.org'

  test(`${name}: a stranger never sees token, phone, id or settings`, async (t) => {
    const { call } = setup(t)
    for (const init of [{}, bearer('tokB'), bearer('nope'), { headers: { Cookie: 'vegvisr_token=tokB' } }]) {
      const res = await call(url, init)
      assert.equal(res.status, 200)
      assert.doesNotMatch(res.text, /tokA|s3cret|90000001|u1/)
      assert.equal(res.body.profileimage, 'pic')
    }
  })

  test(`${name}: the owner sees everything`, async (t) => {
    const { call } = setup(t)
    const { body } = await call(url, bearer('tokA'))
    assert.equal(body.emailVerificationToken, 'tokA')
    assert.equal(body.data.settings.secret, 's3cret')
  })

  test(`${name}: an app gets the token just after sign-in, not later`, async (t) => {
    const { db, call } = setup(t)
    db.exec(`INSERT INTO login_magic_links VALUES ('m','A@example.org',0,NULL)`)
    assert.equal((await call(url)).body.emailVerificationToken, null)
    db.prepare('UPDATE login_magic_links SET used=1, used_at=?').run(ago(5))
    const fresh = await call(url)
    assert.equal(fresh.body.emailVerificationToken, 'tokA')
    assert.equal(fresh.body.user_id, 'u1')
    assert.doesNotMatch(fresh.text, /s3cret/)
    assert.equal((await call('/userdata?email=b@example.org')).body.emailVerificationToken, null)
    db.prepare('UPDATE login_magic_links SET used_at=?').run(ago(90))
    assert.equal((await call(url)).body.emailVerificationToken, null)
    db.prepare("UPDATE config SET phone_verified_at=? WHERE user_id='u1'").run(Math.floor(Date.now() / 1000))
    assert.equal((await call(url)).body.emailVerificationToken, 'tokA')
    db.prepare("UPDATE config SET phone_verified_at=? WHERE user_id='u1'").run(Date.now())
    assert.equal((await call(url)).body.emailVerificationToken, null)
  })

  test(`${name}: only the owner can change an account`, async (t) => {
    const { db, call } = setup(t)
    const put = (h) => call('/userdata', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...h },
      body: JSON.stringify({ email: 'a@example.org', bio: 'new', profileimage: 'p2', data: { profile: {}, settings: {} } }) })
    assert.equal((await put({})).status, 401)
    assert.equal((await put({ Authorization: 'Bearer tokB' })).status, 401)
    const pic = () => db.prepare("SELECT profileimage p FROM config WHERE user_id='u1'").get().p
    assert.equal(pic(), 'pic')
    assert.equal((await put({ Authorization: 'Bearer tokA' })).status, 200)
    assert.equal(pic(), 'p2')
  })

  if (name === 'main') {
    test('main: /set-jwt needs sign-in', async (t) => {
      const { call } = setup(t)
      assert.equal((await call('/set-jwt?email=a@example.org')).status, 401)
      assert.equal((await call('/set-jwt?email=a@example.org', bearer('tokA'))).status, 200)
    })
  } else {
    test('dash: registering never returns a token', async (t) => {
      const { call } = setup(t)
      for (const [email, status] of [['a@example.org', 200], ['new@example.org', 201]]) {
        const res = await call('/register-realtime-user', { method: 'POST', body: JSON.stringify({ email }) })
        assert.equal(res.status, status)
        assert.doesNotMatch(res.text, /oken|user_id/)
      }
    })
    test('dash: a claimed role does not create users', async (t) => {
      const { call } = setup(t)
      const reg = (h, email) => call('/admin/register-user', { method: 'POST', headers: h, body: JSON.stringify({ email, role: 'Superadmin' }) })
      assert.equal((await reg({ 'x-user-role': 'Superadmin' }, 'x@example.org')).status, 403)
      assert.equal((await reg({ 'X-API-Token': 'tokB', 'x-user-role': 'Superadmin' }, 'x@example.org')).status, 403)
      assert.equal((await reg({ 'X-API-Token': 'tokA' }, 'x@example.org')).status, 201)
    })
  }
}
