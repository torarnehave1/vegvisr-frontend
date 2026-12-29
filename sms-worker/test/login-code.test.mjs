// node --test sms-worker/test/login-code.test.mjs   (Node 22+, no network, no SMS)
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import worker from '../index.js'
import { normalizePhoneNumber } from '../phone-numbers.js'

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

function setup(t, { status = 'SUCCESS', ...extra } = {}) {
  const users = new DatabaseSync(':memory:')
  users.exec(`CREATE TABLE config (user_id, email, phone, emailVerificationToken, phone_verified_at,
    phone_verification_code, phone_verification_expires_at);
    INSERT INTO config VALUES ('u1','no@example.org','+4790000001','t1',111,NULL,NULL),
      ('u2','es@example.org','+34600000001','t2',111,NULL,NULL),
      ('u3','new@example.org',NULL,'t3',NULL,NULL,NULL),
      ('u4','us@example.org','+12025550123','t4',111,NULL,NULL);`)
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { messages } = JSON.parse(init.body)
    sent.push(...messages)
    return Response.json({ http_code: 200, data: { messages: messages.map((m) => ({ ...m, message_id: 'm', status })) } })
  })
  for (const m of ['log', 'error']) t.mock.method(console, m, () => {})
  const env = {
    VEGVISR_DB: d1(users), DB: d1(new DatabaseSync(':memory:')),
    SMS_API_BASE_URL: 'https://clicksend.invalid', CLICKSEND_USERNAME: 'u', CLICKSEND_API_KEY: 'k', ...extra,
  }
  const call = async (action, body, headers = {}) => {
    const res = await worker.fetch(new Request(`https://smsgway.vegvisr.org/api/auth/phone/${action}`, {
      method: 'POST', headers, body: JSON.stringify(body) }), env, {})
    return { status: res.status, body: await res.json() }
  }
  const user = (email) => users.prepare('SELECT * FROM config WHERE email = ?').get(email)
  return { call, sent, user }
}
const codeIn = (msg) => msg.body.match(/\d{6}/)[0]

test('numbers are normalised per country', () => {
  for (const [input, want] of [
    ['90000001', '+4790000001'], ['0047 900 00 001', '+4790000001'], ['4790000001', '+4790000001'],
    ['+34 600 000 001', '+34600000001'], ['0034600000001', '+34600000001'], ['+39 320 000 0001', '+393200000001'],
    ['+1 (202) 555-0123', '+12025550123'], ['+90 0532 000 00 01', '+905320000001'],
    ['+34910000001', null], ['+4670000001', null], ['600000001', null], ['', null],
  ]) assert.equal(normalizePhoneNumber(input), want, input)
})

test('Norwegian and Spanish users can log in by phone', async (t) => {
  const { call, sent } = setup(t)
  for (const phone of ['90000001', '+34600000001']) {
    assert.equal((await call('send-code', { phone })).status, 200)
    const msg = sent.at(-1)
    assert.equal('from' in msg, false)
    assert.equal((await call('verify-code', { phone, code: codeIn(msg) })).status, 200)
  }
})

test("a code for someone else's account never goes to another phone", async (t) => {
  const { call, sent, user } = setup(t)
  const body = { email: 'no@example.org', phone: '+4799999999' }
  assert.equal((await call('send-code', body)).status, 403)
  assert.equal((await call('send-code', body, { 'X-API-Token': 't1' })).status, 403)
  assert.equal(sent.length, 0)
  assert.equal(user('no@example.org').phone, '+4790000001')
  assert.equal(user('no@example.org').phone_verified_at, 111)
})

test('a first phone number needs the signed-in owner', async (t) => {
  const { call, user } = setup(t)
  const body = { email: 'new@example.org', phone: '+34600000009' }
  assert.equal((await call('send-code', body)).status, 403)
  assert.equal((await call('send-code', body, { 'X-API-Token': 't1' })).status, 403)
  assert.equal((await call('send-code', body, { 'X-API-Token': 't3' })).status, 200)
  assert.equal(user('new@example.org').phone, '+34600000009')
})

test('asking for a code keeps an unchanged number verified', async (t) => {
  const { call, user } = setup(t)
  await call('send-code', { email: 'no@example.org', phone: '90000001' })
  assert.equal(user('no@example.org').phone_verified_at, 111)
})

test('five wrong guesses kill the code, a new code works', async (t) => {
  const { call, sent } = setup(t)
  const phone = '+4790000001'
  await call('send-code', { phone })
  const right = codeIn(sent[0])
  const wrong = right === '000000' ? '000001' : '000000'
  for (let i = 0; i < 5; i++) assert.equal((await call('verify-code', { phone, code: wrong })).status, 401)
  assert.equal((await call('verify-code', { phone, code: right })).status, 429)
  await call('send-code', { phone })
  assert.equal((await call('verify-code', { phone, code: codeIn(sent[1]) })).status, 200)
})

test('at most five codes per number per hour', async (t) => {
  const { call, sent } = setup(t)
  for (let i = 0; i < 5; i++) assert.equal((await call('send-code', { phone: '90000001' })).status, 200)
  assert.equal((await call('send-code', { phone: '90000001' })).status, 429)
  assert.equal(sent.length, 5)
})

test('USA is blocked until a registered sender is configured', async (t) => {
  const before = setup(t)
  assert.equal((await before.call('send-code', { phone: '+12025550123' })).status, 400)
  assert.equal(before.sent.length, 0)
})

test('USA uses the configured sender', async (t) => {
  const { call, sent } = setup(t, { SMS_FROM_BY_COUNTRY: '{"1":"+18335550100"}' })
  assert.equal((await call('send-code', { phone: '+12025550123' })).status, 200)
  assert.equal(sent[0].from, '+18335550100')
})

test('a message ClickSend refuses is reported as failed', async (t) => {
  const { call } = setup(t, { status: 'COUNTRY_NOT_ENABLED' })
  const res = await call('send-code', { phone: '+34600000001' })
  assert.equal(res.status, 502)
  assert.equal(res.body.details.code, 'COUNTRY_NOT_ENABLED')
})

test('the Hallo call page keeps its auto-fill text', async (t) => {
  const { call, sent } = setup(t)
  await call('send-code', { phone: '90000001', halloCallWebOtp: true })
  assert.match(sent[0].body, /^Your Hallo video call code is: (\d{6})\n\n@hallo\.vegr\.ai #\1$/)
})
