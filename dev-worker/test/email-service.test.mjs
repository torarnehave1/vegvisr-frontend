// email-service.js — the gate that decides who may send e-mail as whom.
//
// What is actually being pinned here is one sentence: being a platform Superadmin grants nothing.
// Everything downstream of this module trusts it. email-worker's requireOwnership compares the
// identity WE supply against the sender WE name (email-worker/index.js:132-142), so for calls
// coming from here it is a tautology — the only real check is resolveSenderAccess, and it is
// unreviewed by anything else in the system.
//
// The signature of a correct refusal is that nothing was written and nothing left: for the grant
// writes, `rows()` is unchanged; for a send, `worker.calls.length === 0` (stage 4).
//
// Run:  node --test test/email-service.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshDb, seedSenders, seedGrants, seedEmailGraph, RecordingEmailWorker } from './d1-adapter.mjs'
import * as gs from '../graph-service.js'
import * as email from '../email-service.js'
import * as templates from '../email-templates-service.js'

const actorFor = (address, role = 'User') =>
  gs.normalizeActor({
    valid: true,
    userId: `u-${address.split('@')[0]}`,
    userEmail: address,
    userRole: role,
    scopes: ['chat:write'],
  })

const NIBI = 'post@nibi.no'
const VEGR = 'post@vegr.ai'

/**
 * The live system, in miniature:
 *   torarne  holds post@vegr.ai                  → own-profile
 *   nibi     holds post@nibi.no, and nobody else → needs a grant
 *   carol    holds nothing                       → the plain-user control
 * `boss` is a Superadmin holding nothing, which is the whole point of the file.
 */
function world(grants = []) {
  const { env, raw } = freshDb()
  seedSenders(raw, 'torarne@example.com', [{ email: VEGR, name: 'VEGR.AI', verified: true }])
  seedSenders(raw, NIBI, [{ email: NIBI, name: 'NIBI', verified: true }], { role: 'Admin' })
  seedSenders(raw, 'carol@example.com', [])
  seedSenders(raw, 'boss@example.com', [], { role: 'Superadmin' })
  seedGrants(raw, grants)
  return { env, raw, rows: () => raw.prepare('SELECT * FROM email_sender_grants').all() }
}

const liveGrantRow = (over = {}) => ({
  id: 'g-live',
  sender_email: NIBI,
  holder_email: NIBI,
  grantee_email: 'torarne@example.com',
  granted_by: NIBI,
  ...over,
})

// ── The gate ────────────────────────────────────────────────────────────────

test('an address on your own profile needs no grant, and the grant table is not consulted', async () => {
  const { env } = world()
  const r = await email.resolveSenderAccess(env, { fromEmail: VEGR, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'own-profile')
  assert.equal(r.holderEmail, 'torarne@example.com')
  assert.equal(r.grantId, null)
})

test('an address you do not hold, with no grant, is refused', async () => {
  const { env } = world()
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
})

// THE TEST THIS FILE EXISTS FOR.
//
// A refusal that varies with role is a bypass nobody has written down yet. Comparing the whole
// message, not just the code, is deliberate: if someone later adds "(you could override this as
// Superadmin)" to the text, the capability has changed even though the code has not.
test('a Superadmin with no grant is refused identically to a plain user', async () => {
  const { env } = world()
  const asBoss = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('boss@example.com', 'Superadmin') })
  const asCarol = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('carol@example.com') })

  assert.equal(asBoss.ok, false)
  assert.equal(asBoss.code, asCarol.code)
  assert.equal(asBoss.message, asCarol.message, 'the refusal must not vary with the caller role')
  assert.match(asBoss.message, /Superadmin grants nothing here/)
})

test('a live grant lets a non-holder send, and names the HOLDER as the identity to use', async () => {
  const { env } = world([liveGrantRow()])
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'grant')
  assert.equal(r.grantId, 'g-live')
  // The outgoing call authenticates as the holder, never as the caller. Stage 4 depends on this.
  assert.equal(r.holderEmail, NIBI)
  assert.equal(r.account.accountType, 'cf-email-service')
})

test('a revoked grant is refused', async () => {
  const { env } = world([liveGrantRow({ revoked_at: '2026-10-02T12:00:00.000Z', revoked_by: NIBI })])
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
})

test('an expired grant is refused, and the message names the date', async () => {
  const { env } = world([liveGrantRow({ expires_at: '2026-09-01T00:00:00.000Z' })])
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, false)
  assert.match(r.message, /expired on 2026-09-01/)
})

// A grant is a claim about the past. The holder can remove the address, change its type, or lose
// the credential afterwards, and the row says nothing about any of that.
test('a grant whose holder no longer holds the address is refused as stale', async () => {
  const { env, raw } = world([liveGrantRow()])
  seedSenders(raw, NIBI, [], { role: 'Admin' }) // NIBI removed the account
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, false)
  assert.match(r.message, /stale/)
})

test('a grant whose account lost its credential is refused as stale', async () => {
  const { env, raw } = world([liveGrantRow()])
  seedSenders(raw, NIBI, [{ email: NIBI, hasCredential: false }], { role: 'Admin' })
  const r = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, false)
  assert.match(r.message, /no credential is stored/)
})

test('only cf-email-service and gmail accounts can be used', async () => {
  const { env, raw } = world()
  seedSenders(raw, 'torarne@example.com', [
    { email: 'me@gmail.com', accountType: 'gmail' },
    { email: 'legacy@example.com', accountType: 'smtp' },
  ])
  const okGmail = await email.resolveSenderAccess(env, { fromEmail: 'me@gmail.com', actor: actorFor('torarne@example.com') })
  assert.equal(okGmail.ok, true)
  const badType = await email.resolveSenderAccess(env, { fromEmail: 'legacy@example.com', actor: actorFor('torarne@example.com') })
  assert.equal(badType.ok, false)
  assert.equal(badType.code, gs.ERR.INVALID_INPUT)
})

test('an unauthenticated or e-mail-less actor is refused before any lookup', async () => {
  const { env } = world()
  assert.equal((await email.resolveSenderAccess(env, { fromEmail: VEGR, actor: null })).code, gs.ERR.UNAUTHENTICATED)
  const noEmail = gs.normalizeActor({ valid: true, userId: 'u-x', userEmail: null, userRole: 'User', scopes: [] })
  assert.equal((await email.resolveSenderAccess(env, { fromEmail: VEGR, actor: noEmail })).code, gs.ERR.FORBIDDEN_GRAPH)
})

test('a malformed fromEmail is INVALID_INPUT, not a forbidden', async () => {
  const { env } = world()
  const r = await email.resolveSenderAccess(env, { fromEmail: 'not-an-address', actor: actorFor('torarne@example.com') })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
})

// ── Listing ─────────────────────────────────────────────────────────────────

test('the sender list gives both bases, and never a credential or an account id', async () => {
  const { env } = world([liveGrantRow({ note: 'for the autumn newsletter' })])
  const r = await email.listSendableSenders(env, { actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, true)
  assert.equal(r.count, 2)

  const own = r.senders.find((s) => s.email === VEGR)
  const granted = r.senders.find((s) => s.email === NIBI)
  assert.equal(own.basis, 'own-profile')
  assert.equal(granted.basis, 'grant')
  assert.equal(granted.grantedBy, NIBI)
  assert.equal(granted.note, 'for the autumn newsletter')

  // An accountId is what /send-gmail-email needs to impersonate a sender with no ownership check.
  // It must not be reachable from a model's context.
  const serialized = JSON.stringify(r)
  for (const leak of ['acct-', 'CREDENTIAL', 'cfAccountId', 'accountId', '5c34c130']) {
    assert.equal(serialized.includes(leak), false, `sender list leaked ${leak}`)
  }
})

test('a Superadmin sees only their own addresses, not everybody else’s', async () => {
  const { env } = world([liveGrantRow()])
  const r = await email.listSendableSenders(env, { actor: actorFor('boss@example.com', 'Superadmin') })
  assert.equal(r.ok, true)
  assert.equal(r.count, 0)
})

test('an expired grant does not appear in the list', async () => {
  const { env } = world([liveGrantRow({ expires_at: '2026-09-01T00:00:00.000Z' })])
  const r = await email.listSendableSenders(env, { actor: actorFor('torarne@example.com') })
  assert.equal(r.senders.some((s) => s.email === NIBI), false)
})

// ── Granting ────────────────────────────────────────────────────────────────

test('the holder can grant, and the row records who actually created it', async () => {
  const { env, rows } = world()
  const r = await email.createSenderGrant(env, {
    senderEmail: NIBI,
    granteeEmail: 'torarne@example.com',
    note: 'systemeier',
    actor: actorFor(NIBI, 'Admin'),
  })
  assert.equal(r.ok, true)
  assert.equal(r.alreadyGranted, false)
  assert.equal(r.holderEmail, NIBI)
  assert.equal(r.grantedBy, NIBI)
  assert.equal(rows().length, 1)
})

test('a non-holder cannot grant — and neither can a Superadmin', async () => {
  const { env, rows } = world()
  const byStranger = await email.createSenderGrant(env, {
    senderEmail: NIBI, granteeEmail: 'carol@example.com', actor: actorFor('torarne@example.com'),
  })
  assert.equal(byStranger.ok, false)
  assert.equal(byStranger.code, gs.ERR.FORBIDDEN_GRAPH)

  const byBoss = await email.createSenderGrant(env, {
    senderEmail: NIBI, granteeEmail: 'carol@example.com', actor: actorFor('boss@example.com', 'Superadmin'),
  })
  assert.equal(byBoss.ok, false)
  assert.equal(byBoss.message, byStranger.message, 'creating a grant must not vary with role either')
  assert.equal(rows().length, 0, 'nothing was written')
})

test('an unregistered grantee is refused before the row is written', async () => {
  const { env, rows } = world()
  const r = await email.createSenderGrant(env, {
    senderEmail: NIBI, granteeEmail: 'ghost@example.com', actor: actorFor(NIBI, 'Admin'),
  })
  assert.equal(r.code, gs.ERR.GRAPH_NOT_FOUND)
  assert.equal(rows().length, 0)
})

test('granting twice is not an error', async () => {
  const { env, rows } = world([liveGrantRow()])
  const r = await email.createSenderGrant(env, {
    senderEmail: NIBI, granteeEmail: 'torarne@example.com', actor: actorFor(NIBI, 'Admin'),
  })
  assert.equal(r.ok, true)
  assert.equal(r.alreadyGranted, true)
  assert.equal(r.grantId, 'g-live')
  assert.equal(rows().length, 1, 'no duplicate row')
})

test('expiresInDays is honoured and the grant resolves until it lapses', async () => {
  const { env } = world()
  const r = await email.createSenderGrant(env, {
    senderEmail: NIBI, granteeEmail: 'torarne@example.com', expiresInDays: 30, actor: actorFor(NIBI, 'Admin'),
  })
  assert.ok(new Date(r.expiresAt) > new Date())
  const access = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(access.ok, true)
})

// ── Revoking ────────────────────────────────────────────────────────────────

test('revoking is an UPDATE: the capability goes, the row stays', async () => {
  const { env, rows } = world([liveGrantRow()])
  const r = await email.revokeSenderGrant(env, { grantId: 'g-live', actor: actorFor(NIBI, 'Admin') })
  assert.equal(r.ok, true)

  assert.equal(rows().length, 1, 'the history must survive a revocation')
  assert.ok(rows()[0].revoked_at)
  assert.equal(rows()[0].revoked_by, NIBI)

  const access = await email.resolveSenderAccess(env, { fromEmail: NIBI, actor: actorFor('torarne@example.com') })
  assert.equal(access.ok, false)
})

test('the grantee may give up their own grant', async () => {
  const { env } = world([liveGrantRow()])
  const r = await email.revokeSenderGrant(env, { grantId: 'g-live', actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, true)
})

// Deliberate asymmetry with createSenderGrant, and worth stating: revocation only ever REMOVES
// capability, so it can never become a bypass. Creation is where Superadmin counts for nothing.
test('a Superadmin may revoke, though they may not create', async () => {
  const { env } = world([liveGrantRow()])
  const r = await email.revokeSenderGrant(env, { grantId: 'g-live', actor: actorFor('boss@example.com', 'Superadmin') })
  assert.equal(r.ok, true)
})

test('an unrelated person may not revoke', async () => {
  const { env, rows } = world([liveGrantRow()])
  const r = await email.revokeSenderGrant(env, { grantId: 'g-live', actor: actorFor('carol@example.com') })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(rows()[0].revoked_at, null)
})

test('revoking twice says so rather than failing', async () => {
  const { env } = world([liveGrantRow({ revoked_at: '2026-10-02T12:00:00.000Z', revoked_by: NIBI })])
  const r = await email.revokeSenderGrant(env, { grantId: 'g-live', actor: actorFor(NIBI, 'Admin') })
  assert.equal(r.ok, true)
  assert.equal(r.alreadyRevoked, true)
})

test('an unknown grant id is a 404', async () => {
  const { env } = world()
  const r = await email.revokeSenderGrant(env, { grantId: 'nope', actor: actorFor(NIBI, 'Admin') })
  assert.equal(r.code, gs.ERR.GRAPH_NOT_FOUND)
})

// ── Listing grants ──────────────────────────────────────────────────────────

test('each party sees the grant, and is told which side of it they are on', async () => {
  const { env } = world([liveGrantRow()])
  const asHolder = await email.listSenderGrants(env, { actor: actorFor(NIBI, 'Admin') })
  const asGrantee = await email.listSenderGrants(env, { actor: actorFor('torarne@example.com') })
  const asOutsider = await email.listSenderGrants(env, { actor: actorFor('carol@example.com') })

  assert.equal(asHolder.grants[0].yourRole, 'holder')
  assert.equal(asGrantee.grants[0].yourRole, 'grantee')
  assert.equal(asHolder.grants[0].live, true)
  assert.equal(asOutsider.count, 0, 'a grant between other people is nobody else’s business')
})

test('a revoked grant is hidden by default and visible on request', async () => {
  const { env } = world([liveGrantRow({ revoked_at: '2026-10-02T12:00:00.000Z' })])
  assert.equal((await email.listSenderGrants(env, { actor: actorFor(NIBI, 'Admin') })).count, 0)
  const all = await email.listSenderGrants(env, { actor: actorFor(NIBI, 'Admin'), includeRevoked: true })
  assert.equal(all.count, 1)
  assert.equal(all.grants[0].live, false)
})

// ── Composing ───────────────────────────────────────────────────────────────
//
// renderEmail is the whole of a preview and the first half of a send, which is deliberate: a
// preview nobody can trust is worse than no preview, so the two cannot be allowed to diverge.

const TEMPLATE = [
  '<div>',
  '  <!-- edit:heading:start --><h2 style="color:{brandAccent}">Hei {name}</h2><!-- edit:heading:end -->',
  '  <p>{message}</p>',
  '  <!-- edit:signature:start --><!-- edit:signature:end -->',
  '  <!-- edit:footer:start --><p>{brandFooter}</p><!-- edit:footer:end -->',
  '</div>',
].join('\n')

function worldWithGraph(grants = [], graph = {}) {
  const { env, raw } = freshDb()
  seedSenders(raw, 'torarne@example.com', [{ email: VEGR, name: 'VEGR.AI', verified: true }])
  seedSenders(raw, NIBI, [{ email: NIBI, name: 'NIBI', verified: true }], { role: 'Admin' })
  seedSenders(raw, 'boss@example.com', [], { role: 'Superadmin' })
  seedGrants(raw, grants)
  seedEmailGraph(raw, 'nibi.no', {
    brand: { name: 'NIBI', accent: '#1f3a5f', footer: 'NIBI · nibi.no', fromName: 'NIBI' },
    templates: [{ purpose: 'nyhetsbrev', language: 'no', subject: 'Nytt fra {brandName}', info: TEMPLATE }],
    signatures: [
      { name: 'tor-arne', language: 'no', isDefault: true, info: '<!-- edit:signature:start --><p>Tor Arne Håve</p><!-- edit:signature:end -->' },
      { name: 'drift', info: '<p>Drift</p>' },
    ],
    ...graph,
  })
  return { env, raw }
}

const asHolder = () => actorFor(NIBI, 'Admin')

test('a template, its brand and the default signature compose into one email', async () => {
  const { env } = worldWithGraph()
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, toEmail: 'someone@example.com', templatePurpose: 'nyhetsbrev',
    variables: { name: 'Inger', message: 'Hei igjen' }, actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.equal(r.sent, false, 'rendering must never claim to have sent')
  assert.equal(r.subject, 'Nytt fra NIBI')
  assert.match(r.html, /Hei Inger/)
  assert.match(r.html, /Tor Arne Håve/)
  assert.match(r.html, /NIBI · nibi\.no/)
  assert.equal(r.signatureName, 'tor-arne')
  assert.equal(r.templateSource, 'world-template:nyhetsbrev/no')
  assert.deepEqual(r.unresolvedPlaceholders, [])
  assert.equal(r.html.includes('<!-- edit:'), false, 'authoring markers never reach a recipient')
})

// The divergence from email-worker's renderTemplate, which does none of this. On the login path
// the only substituted value is a link the worker generated; here every value came from a model.
test('variable values are escaped, and bodyHtml is not', async () => {
  const { env } = worldWithGraph()
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, subject: 'Hei', bodyHtml: '<p><b>bold</b> {note}</p>',
    variables: { note: '<script>alert(1)</script>' }, actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.match(r.html, /<b>bold<\/b>/, 'bodyHtml is declared markup and stays markup')
  assert.equal(r.html.includes('<script>'), false, 'a model-supplied value must not become markup')
  assert.match(r.html, /&lt;script&gt;/)
})

test('renderTemplate fills both brace styles, repeats, and leaves unknown keys alone', () => {
  const out = email.renderTemplate(
    { subject: '{a} and {{a}}', body: '{a}-{a} {{b}} {c}' },
    { a: 'X', b: 'Y' },
  )
  assert.equal(out.subject, 'X and X')
  assert.equal(out.body, 'X-X Y {c}')
})

test('an unfilled placeholder is reported, named, and found in the subject too', async () => {
  const { env } = worldWithGraph()
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', variables: { name: 'Inger' }, actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.unresolvedPlaceholders, ['message'])
})

test('a named signature is matched exactly, and a miss lists what exists', async () => {
  const { env } = worldWithGraph()
  const hit = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', signature: 'drift',
    variables: { name: 'x', message: 'y' }, actor: asHolder(),
  })
  assert.equal(hit.signatureName, 'drift')

  // Never fuzzy. suggestNodeType guesses a near miss because the cost there is a badly-typed
  // node; here the cost is the wrong person's name at the bottom of somebody's email.
  const miss = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', signature: 'tor-arn',
    variables: { name: 'x', message: 'y' }, actor: asHolder(),
  })
  assert.equal(miss.ok, false)
  assert.equal(miss.code, gs.ERR.GRAPH_NOT_FOUND)
  assert.match(miss.message, /drift/)
  assert.match(miss.message, /tor-arne/)
})

test('"none" appends nothing and is not an error', async () => {
  const { env } = worldWithGraph()
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', signature: 'none',
    variables: { name: 'x', message: 'y' }, actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.equal(r.signatureName, null)
  assert.equal(r.html.includes('Tor Arne'), false)
})

// A composition the template author did not design is exactly what a preview exists to surface.
test('a template with no signature slot warns about where the signature went', async () => {
  const { env, raw } = freshDb()
  seedSenders(raw, NIBI, [{ email: NIBI }], { role: 'Admin' })
  seedGrants(raw)
  seedEmailGraph(raw, 'nibi.no', {
    brand: { name: 'NIBI' },
    templates: [{ purpose: 'kort', language: 'no', subject: 'Hei', info: '<div><p>Tekst</p><!-- edit:footer:start --><p>f</p><!-- edit:footer:end --></div>' }],
    signatures: [{ name: 'x', isDefault: true, info: '<p>SIG</p>' }],
  })
  const r = await email.renderEmail(env, { fromEmail: NIBI, templatePurpose: 'kort', actor: asHolder() })
  assert.equal(r.ok, true)
  assert.match(r.warnings.join(' '), /no signature slot/)
  assert.ok(r.html.indexOf('SIG') < r.html.indexOf('<p>f</p>'), 'the signature sits above the footer')
})

test('a World with no default signature says so rather than failing', async () => {
  const { env, raw } = freshDb()
  seedSenders(raw, NIBI, [{ email: NIBI }], { role: 'Admin' })
  seedGrants(raw)
  seedEmailGraph(raw, 'nibi.no', {
    brand: { name: 'NIBI' },
    templates: [{ purpose: 'kort', language: 'no', subject: 'Hei', info: '<p>Tekst</p>' }],
    signatures: [{ name: 'x', info: '<p>SIG</p>' }],
  })
  const r = await email.renderEmail(env, { fromEmail: NIBI, templatePurpose: 'kort', actor: asHolder() })
  assert.equal(r.ok, true)
  assert.equal(r.signatureName, null)
  assert.match(r.warnings.join(' '), /no default email signature/)
})

// email-worker's loadWorldEmailNodes takes results[0] from a summaries query and cannot tell one
// match from three, so two graphs for one World would resolve by row order. Reading D1 directly
// buys the ability to refuse, for free.
test('two graphs tagged for the same World is a refusal, not a coin toss', async () => {
  const { env, raw } = worldWithGraph()
  seedEmailGraph(raw, 'nibi.no', { id: 'g-duplicate', brand: { name: 'Other' }, templates: [] })
  const r = await email.renderEmail(env, { fromEmail: NIBI, templatePurpose: 'nyhetsbrev', actor: asHolder() })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.match(r.message, /g-duplicate/)
})

test('a World with no email graph can still be written to directly', async () => {
  const { env } = worldWithGraph()
  const withTemplate = await email.renderEmail(env, {
    fromEmail: VEGR, templatePurpose: 'login', actor: actorFor('torarne@example.com'),
  })
  assert.equal(withTemplate.ok, false)
  assert.equal(withTemplate.code, gs.ERR.GRAPH_NOT_FOUND)
  assert.match(withTemplate.message, /set_world_email_template/)

  const direct = await email.renderEmail(env, {
    fromEmail: VEGR, subject: 'Hei', bodyHtml: '<p>Rett fram</p>', actor: actorFor('torarne@example.com'),
  })
  assert.equal(direct.ok, true)
  assert.equal(direct.templateSource, 'caller-html')
})

test('a direct email needs both a subject and a body', async () => {
  const { env } = worldWithGraph()
  const a = await email.renderEmail(env, { fromEmail: NIBI, bodyHtml: '<p>x</p>', actor: asHolder() })
  assert.equal(a.code, gs.ERR.INVALID_INPUT)
  const b = await email.renderEmail(env, { fromEmail: NIBI, subject: 'Hei', actor: asHolder() })
  assert.equal(b.code, gs.ERR.INVALID_INPUT)
})

// The gate runs first, so a caller who may not send as an address never learns what that World's
// templates or signatures are called.
test('rendering refuses on the sender before it reads any template', async () => {
  const { env } = worldWithGraph()
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', actor: actorFor('boss@example.com', 'Superadmin'),
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(r.message.includes('nyhetsbrev'), false, 'a refusal must not describe the World it refused')
})

test('a grant holder renders with the holder named, ready for the send to authenticate as them', async () => {
  const { env } = worldWithGraph([liveGrantRow()])
  const r = await email.renderEmail(env, {
    fromEmail: NIBI, templatePurpose: 'nyhetsbrev', variables: { name: 'x', message: 'y' },
    actor: actorFor('torarne@example.com'),
  })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'grant')
  assert.equal(r.grantId, 'g-live')
})

// ── The log ─────────────────────────────────────────────────────────────────

test('the log records the attempt without copying the message into it', async () => {
  const { env, raw } = worldWithGraph()
  await email.logSend(env, {
    actorEmail: 'torarne@example.com', senderEmail: NIBI, holderEmail: NIBI, basis: 'grant',
    toEmail: 'Inger.Hildrum@Example.COM', subjectChars: 12, bodyChars: 400,
    templateSource: 'world-template:nyhetsbrev/no', signatureName: 'tor-arne', outcome: 'SENT',
  })
  const row = raw.prepare('SELECT * FROM email_send_log').all()[0]
  assert.equal(row.recipient_domain, 'example.com')
  assert.equal(row.recipient_hash.length, 64)
  assert.equal(row.outcome, 'SENT')

  const all = JSON.stringify(row).toLowerCase()
  assert.equal(all.includes('inger.hildrum'), false, 'the local part is never stored')
  assert.equal(all.includes('hei'), false)
})

test('a failed log write never breaks the call', async () => {
  const { env } = freshDb()
  await email.logSend(env, { actorEmail: 'a@b.no', senderEmail: 'c@d.no', outcome: 'SENT' })
})

// ── Sending ─────────────────────────────────────────────────────────────────
//
// email-worker's requireOwnership is a tautology for these calls: it compares the sender we name
// against the identity we assert, and we supply both. So the assertions below are not belt and
// braces — resolveSenderAccess is the ONLY authorisation on this path, and `calls.length === 0`
// is the proof that a refusal happened before anything left this worker.

function sendWorld(grants = [], workerOpts = {}) {
  const { env, raw } = worldWithGraph(grants)
  const worker = new RecordingEmailWorker(workerOpts)
  env.EMAIL_WORKER = worker
  env.INTERNAL_SHARED_SECRET = 'shared-secret-never-logged'
  return { env, raw, worker }
}

const draft = (over = {}) => ({
  fromEmail: NIBI, toEmail: 'inger@example.com', subject: 'Hei', bodyHtml: '<p>Tekst</p>', ...over,
})

test('the holder can send, and the call authenticates AS the holder', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(r.ok, true)
  assert.equal(r.sent, true)
  assert.equal(r.messageId, 'msg-1')
  assert.equal(worker.calls.length, 1)
})

// THE INVARIANT. email-worker computes claimedOwner = userEmail and compares it against whoever
// resolveCaller says we are; the internal branch carries no role, so isSuper is false by
// construction and ownership can only pass on identity. If these two ever diverge we are leaning
// on the Superadmin bypass without saying so.
test('x-internal-caller always equals the body userEmail, and is never the graph-alert identity', async () => {
  const { env, worker } = sendWorld([liveGrantRow()])
  await email.sendEmail(env, { ...draft(), actor: asHolder() })
  await email.sendEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(worker.calls.length, 2)
  for (const call of worker.calls) {
    assert.equal(call.internalCaller, call.body.userEmail, 'the asserted identity must match the claimed owner')
    assert.match(call.internalCaller, /^[^@\s]+@[^@\s]+$/, 'it must be an address, not a service name')
    assert.notEqual(call.internalCaller, 'knowledge-graph-worker', 'that branch pins the identity to post@nibi.no')
    assert.equal(call.body.fromEmail, undefined, 'the sender is derived from the account, not claimed twice')
  }
})

test('a grant holder sends as the HOLDER, not as themselves', async () => {
  const { env, worker } = sendWorld([liveGrantRow()])
  const r = await email.sendEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'grant')
  assert.equal(worker.calls[0].internalCaller, NIBI, "the credential belongs to NIBI, so the call is NIBI's")
})

test('a Superadmin with no grant sends nothing at all', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, { ...draft(), actor: actorFor('boss@example.com', 'Superadmin') })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(worker.calls.length, 0, 'refused before anything left this worker')
})

// The acceptance test. A send that works proves plumbing; a refusal that works proves the grant
// is load-bearing.
test('revoking the grant stops the send', async () => {
  const { env, worker } = sendWorld([liveGrantRow()])
  const before = await email.sendEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(before.ok, true)

  await email.revokeSenderGrant(env, { grantId: 'g-live', actor: asHolder() })

  const after = await email.sendEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(after.ok, false)
  assert.equal(after.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(worker.calls.length, 1, 'only the first send ever reached the mail service')
})

// A literal "{name}" in somebody's inbox cannot be recalled, so this is a refusal where the
// preview is only a warning.
test('an unfilled placeholder is refused rather than delivered', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, {
    ...draft({ bodyHtml: '<p>Hei {navn}</p>' }), actor: asHolder(),
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.match(r.message, /\{navn\}/)
  assert.equal(worker.calls.length, 0)

  // The same draft previews happily — that difference is the whole point of having both.
  const p = await email.renderEmail(env, { ...draft({ bodyHtml: '<p>Hei {navn}</p>' }), actor: asHolder() })
  assert.equal(p.ok, true)
  assert.deepEqual(p.unresolvedPlaceholders, ['navn'])
})

test('a send with no recipient is refused', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, { ...draft({ toEmail: undefined }), actor: asHolder() })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.equal(worker.calls.length, 0)
})

test('a missing shared secret is said plainly, and nothing is sent', async () => {
  const { env, worker } = sendWorld()
  delete env.INTERNAL_SHARED_SECRET
  const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(r.code, gs.ERR.INTERNAL_ERROR)
  assert.match(r.message, /INTERNAL_SHARED_SECRET/)
  assert.equal(worker.calls.length, 0)
})

test('the mail service’s own refusal is passed through, not swallowed', async () => {
  const { env } = sendWorld([], { ok: false, status: 403, error: 'caller cannot act on behalf of x' })
  const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.match(r.message, /cannot act on behalf/)
})

test('preview and send produce byte-identical subject and html', async () => {
  const { env } = sendWorld()
  const args = draft({ templatePurpose: 'nyhetsbrev', subject: undefined, bodyHtml: undefined, variables: { name: 'Inger', message: 'Hei' } })
  const preview = await email.renderEmail(env, { ...args, actor: asHolder() })
  const sent = await email.sendEmail(env, { ...args, actor: asHolder() })
  assert.equal(sent.subject, preview.subject)
  const { env: e2, worker } = sendWorld()
  await email.sendEmail(e2, { ...args, actor: asHolder() })
  assert.equal(worker.calls[0].body.html, preview.html, 'a preview nobody can trust is worse than none')
})

// ── The log, on the send path ───────────────────────────────────────────────

test('a send writes one row; a refusal writes one too', async () => {
  const { env, raw } = sendWorld()
  await email.sendEmail(env, { ...draft(), actor: asHolder() })
  await email.sendEmail(env, { ...draft(), actor: actorFor('boss@example.com', 'Superadmin') })

  const rows = raw.prepare('SELECT * FROM email_send_log ORDER BY outcome').all()
  assert.equal(rows.length, 2)
  const sent = rows.find((r) => r.outcome === 'SENT')
  const refused = rows.find((r) => r.outcome === gs.ERR.FORBIDDEN_GRAPH)
  assert.ok(sent && refused, JSON.stringify(rows.map((r) => r.outcome)))
  assert.equal(sent.message_id, 'msg-1')
  assert.equal(sent.recipient_domain, 'example.com')
  assert.equal(refused.actor_email, 'boss@example.com')

  const all = JSON.stringify(rows).toLowerCase()
  assert.equal(all.includes('tekst'), false, 'the body is never copied into the log')
  assert.equal(all.includes('inger@'), false, 'the recipient local part is never stored')
})

// The cap is configuration, not a constant — it was raised from 20 to 100 the day after
// shipping, which is the usual fate of a number guessed before anyone used the thing. The test
// therefore sets its own cap rather than hard-coding whichever value production currently holds.
const fillLog = (raw, n, actor = NIBI) => {
  const ins = raw.prepare(
    "INSERT INTO email_send_log (id, ts, actor_email, sender_email, outcome, surface) VALUES (?,?,?,?,'SENT','mcp')",
  )
  for (let i = 0; i < n; i++) ins.run(`r${i}-${Math.random()}`, new Date().toISOString(), actor, NIBI)
}

test('the daily cap refuses before anything leaves, and names the number', async () => {
  const { env, raw, worker } = sendWorld()
  env.MCP_DAILY_SEND_CAP = '3'
  fillLog(raw, 3)
  const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(r.code, gs.ERR.RATE_LIMITED)
  assert.match(r.message, /cap of 3/)
  assert.equal(worker.calls.length, 0)
})

test('under the cap, the send goes through', async () => {
  const { env, raw, worker } = sendWorld()
  env.MCP_DAILY_SEND_CAP = '3'
  fillLog(raw, 2)
  const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(r.ok, true)
  assert.equal(worker.calls.length, 1)
})

// A missing or nonsense var must not become a cap of zero — that would stop every send on this
// path with a rate-limit message, which is the worst way for a config typo to present.
test('an absent or unusable cap falls back to the default rather than to zero', async () => {
  for (const value of [undefined, '', 'mange', '0', '-5']) {
    const { env, worker } = sendWorld()
    if (value !== undefined) env.MCP_DAILY_SEND_CAP = value
    const r = await email.sendEmail(env, { ...draft(), actor: asHolder() })
    assert.equal(r.ok, true, `cap "${value}" must not block a first send`)
    assert.equal(worker.calls.length, 1)
  }
})

// The cap is per CALLER, not per sending address: one person's volume must not spend another's.
test('the cap counts the caller, not the address', async () => {
  const { env, raw, worker } = sendWorld([liveGrantRow()])
  env.MCP_DAILY_SEND_CAP = '2'
  fillLog(raw, 2, NIBI)
  const blocked = await email.sendEmail(env, { ...draft(), actor: asHolder() })
  assert.equal(blocked.code, gs.ERR.RATE_LIMITED)
  const other = await email.sendEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(other.ok, true, 'a different caller has their own allowance')
  assert.equal(worker.calls.length, 1)
})

// The holder and the account id exist on the render result because sendEmail authenticates with
// them. preview_email whitelists its payload rather than spreading, so neither reaches a model —
// an accountId is precisely what email-worker's unauthenticated gmail route needs to impersonate
// a sender. This pins the service side of that contract.
test('the render result carries the holder and account for the send, and nothing else needs them', async () => {
  const { env } = sendWorld([liveGrantRow()])
  const r = await email.renderEmail(env, { ...draft(), actor: actorFor('torarne@example.com') })
  assert.equal(r.holderEmail, NIBI, 'sendEmail authenticates as the holder')
  assert.ok(r.account?.id, 'and resolves the credential by the account id')
  // The tool must not spread this. If someone changes preview_email back to a spread, the
  // mcp-tools pin on its outputSchema is what should fail — this comment is the pointer to why.
})

// ── Writing templates ───────────────────────────────────────────────────────
//
// There is no template logic to test here, and that is the point: agent-worker's executor is the
// one implementation. What this file owns is the narrowing — the caller's own credential, and a
// refusal for the calls that would otherwise reach it and save nothing.

class RecordingAgentWorker {
  constructor({ ok = true, status = 200, error = null, body = {} } = {}) {
    this.calls = []
    this.ok = ok; this.status = status; this.error = error; this.body = body
  }
  async fetch(url, init = {}) {
    this.calls.push({ url, token: new Headers(init.headers).get('X-API-Token'), body: JSON.parse(init.body) })
    if (!this.ok) return new Response(JSON.stringify({ success: false, error: this.error }), { status: this.status })
    return new Response(JSON.stringify({ success: true, graphId: 'g1', owner: 'post@nibi.no', ...this.body }), { status: 200 })
  }
}

function templateWorld(opts = {}) {
  const { env, raw } = freshDb()
  seedSenders(raw, NIBI, [{ email: NIBI }], { role: 'Admin' })
  seedGrants(raw)
  const agent = new RecordingAgentWorker(opts)
  env.AGENT_WORKER = agent
  return { env, agent }
}

test('a template write runs on the caller’s own credential', async () => {
  const { env, agent } = templateWorld()
  const r = await templates.setWorldEmailTemplate(env, {
    domain: 'NIBI.no', purpose: 'login', actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.equal(agent.calls.length, 1)
  assert.equal(agent.calls[0].token, 'sess-post', "the caller's own token, never one named in an argument")
  assert.equal(agent.calls[0].body.domain, 'nibi.no', 'the domain is normalised before it travels')
})

// Without this the call reaches agent-worker, saves a graph with nothing new in it, and reports
// success — the shape of no-op that reads like a result.
test('a call that would write nothing is refused before it leaves', async () => {
  const { env, agent } = templateWorld()
  const r = await templates.setWorldEmailTemplate(env, { domain: 'nibi.no', actor: asHolder() })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.equal(agent.calls.length, 0)
})

test('a signature needs both its selector and its html', async () => {
  const { env, agent } = templateWorld()
  const r = await templates.setWorldEmailTemplate(env, {
    domain: 'nibi.no', signature: { name: 'tor-arne' }, actor: asHolder(),
  })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.equal(agent.calls.length, 0)
})

test('a malformed domain never reaches the service', async () => {
  const { env, agent } = templateWorld()
  for (const bad of ['', 'nibi', 'not a domain', 'http://nibi.no']) {
    const r = await templates.setWorldEmailTemplate(env, { domain: bad, purpose: 'login', actor: asHolder() })
    assert.equal(r.code, gs.ERR.INVALID_INPUT, `"${bad}" should be refused`)
  }
  assert.equal(agent.calls.length, 0)
})

test('a caller with no credential is told what to do about it', async () => {
  const { env, agent } = templateWorld()
  const stranger = actorFor('nobody@example.com')
  const r = await templates.setWorldEmailTemplate(env, { domain: 'nibi.no', purpose: 'login', actor: stranger })
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.match(r.message, /Sign in at vegvisr.org/)
  assert.equal(agent.calls.length, 0)
})

// The executor's gate is the real one. Passing its wording through unchanged is more useful than
// anything this layer could say instead.
test('the executor’s own refusal is passed through as a forbidden, not an input error', async () => {
  const { env } = templateWorld({
    ok: false, status: 400, error: 'Only a Superadmin or the World Founder of nibi.no can change its email templates.',
  })
  const r = await templates.setWorldEmailTemplate(env, { domain: 'nibi.no', purpose: 'login', actor: asHolder() })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.match(r.message, /World Founder of nibi\.no/)
})

test('the result reports who ended up owning the graph', async () => {
  const { env } = templateWorld({ body: { owner: 'post@nibi.no', signature: { name: 'tor-arne' } } })
  const r = await templates.setWorldEmailTemplate(env, {
    domain: 'nibi.no', signature: { name: 'tor-arne', html: '<p>x</p>' }, actor: asHolder(),
  })
  assert.equal(r.owner, 'post@nibi.no')
  assert.equal(r.signatureName, 'tor-arne')
})

// ── The sent copy ───────────────────────────────────────────────────────────
//
// Cloudflare Email Sending delivers to the recipient and never touches the sender's mailbox, so
// without this the mail exists nowhere its sender can see it. The filer is injected because
// imap-service.js imports cloudflare:sockets and Node cannot load it — injecting keeps the
// behaviour under test rather than silently absent.

test('a successful send files a copy, and says where', async () => {
  const { env, worker } = sendWorld()
  const calls = []
  const r = await email.sendEmail(env, {
    ...draft(), actor: asHolder(),
    fileSentCopy: async (_e, a) => { calls.push(a); return { filed: true, sentFolder: 'INBOX.Sent', bytes: 900 } },
  })
  assert.equal(r.ok, true)
  assert.equal(r.sentCopy, 'filed in INBOX.Sent')
  assert.equal(worker.calls.length, 1, 'the mail still went out exactly once')

  // The copy must be of what was actually delivered, addressed from the sender, not the caller.
  assert.equal(calls[0].address, NIBI)
  assert.equal(calls[0].toEmail, 'inger@example.com')
  assert.equal(calls[0].subject, 'Hei')
  assert.equal(calls[0].messageId, 'msg-1', 'the Message-ID ties the copy to the delivered mail')
})

// THE ONE THAT MATTERS. The mail is already delivered by the time the copy is attempted, so a
// failure here must never present as a failed send — the recipient has it either way.
test('a failed copy does not fail the send', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, {
    ...draft(), actor: asHolder(),
    fileSentCopy: async () => ({ filed: false, reason: 'no Sent folder found' }),
  })
  assert.equal(r.ok, true, 'the send succeeded and must be reported as such')
  assert.equal(r.sent, true)
  assert.equal(r.sentCopy, 'not filed: no Sent folder found')
  assert.equal(worker.calls.length, 1)
})

test('a filer that throws is caught, and the send still succeeds', async () => {
  const { env } = sendWorld()
  const r = await email.sendEmail(env, {
    ...draft(), actor: asHolder(),
    fileSentCopy: async () => { throw new Error('socket closed') },
  })
  assert.equal(r.ok, true)
  assert.match(r.sentCopy, /^not filed: unexpected: socket closed/)
})

test('a refused send never attempts a copy — there is nothing to file', async () => {
  const { env } = sendWorld()
  let attempted = false
  const r = await email.sendEmail(env, {
    ...draft(), actor: actorFor('boss@example.com', 'Superadmin'),
    fileSentCopy: async () => { attempted = true; return { filed: true } },
  })
  assert.equal(r.ok, false)
  assert.equal(attempted, false)
})

// The REST routes (/email/send, for browser apps) call the same sendEmail with surface 'rest'.
// The audit row must say which door was used, and the default must stay 'mcp' for the MCP tool,
// which does not pass one. Both sends count against the same per-caller daily cap.
test('the audit row records the surface; it defaults to mcp', async () => {
  const { env, raw } = sendWorld()
  await email.sendEmail(env, { ...draft(), actor: asHolder() })
  await email.sendEmail(env, { ...draft(), actor: asHolder(), surface: 'rest', clientId: 'contacts.vegvisr.org' })
  const rows = raw.prepare("SELECT surface, client_id, outcome FROM email_send_log WHERE outcome = 'SENT' ORDER BY ts").all()
  assert.deepEqual(rows.map((r) => r.surface).sort(), ['mcp', 'rest'])
  assert.equal(rows.find((r) => r.surface === 'rest').client_id, 'contacts.vegvisr.org')
})

// ── Copies: cc and bcc ──────────────────────────────────────────────────────
//
// The failure that matters is the invisible one: the person believes Ingrid was copied and she
// was not. So a bad address refuses the whole send, a dropped copy is reported, and every
// recipient is counted and logged.

test('cc and bcc reach the mail service, and a plain send carries neither field', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, {
    ...draft({ cc: ['Ingrid@Example.com'], bcc: ['arkiv@example.com'] }), actor: asHolder(),
  })
  assert.equal(r.ok, true)
  assert.deepEqual(worker.calls[0].body.cc, ['ingrid@example.com'], 'normalised to lower case')
  assert.deepEqual(worker.calls[0].body.bcc, ['arkiv@example.com'])
  assert.deepEqual(r.cc, ['ingrid@example.com'])
  assert.deepEqual(r.warnings, [])

  const { env: e2, worker: w2 } = sendWorld()
  await email.sendEmail(e2, { ...draft(), actor: asHolder() })
  assert.equal('cc' in w2.calls[0].body, false, 'a send without copies is unchanged on the wire')
  assert.equal('bcc' in w2.calls[0].body, false)
})

test('a single string is accepted as a one-address list', async () => {
  const { env, worker } = sendWorld()
  await email.sendEmail(env, { ...draft({ cc: 'ingrid@example.com' }), actor: asHolder() })
  assert.deepEqual(worker.calls[0].body.cc, ['ingrid@example.com'])
})

test('one invalid copy address refuses the whole send, and the preview says so first', async () => {
  const { env, worker } = sendWorld()
  const args = draft({ cc: ['ingrid@example.com', 'ikke-en-adresse'] })
  const p = await email.renderEmail(env, { ...args, actor: asHolder() })
  assert.equal(p.ok, false)
  assert.equal(p.code, gs.ERR.INVALID_INPUT)
  assert.match(p.message, /ikke-en-adresse/)
  const r = await email.sendEmail(env, { ...args, actor: asHolder() })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.equal(worker.calls.length, 0, 'nothing left: a half-copied mail is worse than none')
})

test('nobody receives the same mail twice', async () => {
  const { env, worker } = sendWorld()
  await email.sendEmail(env, {
    ...draft({
      cc: ['INGER@example.com', 'ingrid@example.com', 'ingrid@example.com'],
      bcc: ['ingrid@example.com', 'arkiv@example.com'],
    }),
    actor: asHolder(),
  })
  assert.deepEqual(worker.calls[0].body.cc, ['ingrid@example.com'], 'To is not repeated in cc, nor cc in cc')
  assert.deepEqual(worker.calls[0].body.bcc, ['arkiv@example.com'], 'cc is not repeated in bcc')
})

test('more than 50 recipients in all is refused before the send', async () => {
  const { env, worker } = sendWorld()
  const many = Array.from({ length: 50 }, (_, i) => `m${i}@example.com`)
  const r = await email.sendEmail(env, { ...draft({ bcc: many }), actor: asHolder() })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.match(r.message, /50/)
  assert.equal(worker.calls.length, 0)
})

test('the sender gate still comes first: a refused sender says nothing about the copies', async () => {
  const { env, worker } = sendWorld()
  const r = await email.sendEmail(env, {
    ...draft({ cc: ['ikke-en-adresse'] }), actor: actorFor('boss@example.com', 'Superadmin'),
  })
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(worker.calls.length, 0)
})

test('the preview shows cc and bcc, and the send matches it', async () => {
  const { env } = sendWorld()
  const args = draft({ cc: ['ingrid@example.com'], bcc: ['arkiv@example.com'] })
  const p = await email.renderEmail(env, { ...args, actor: asHolder() })
  assert.deepEqual(p.cc, ['ingrid@example.com'])
  assert.deepEqual(p.bcc, ['arkiv@example.com'])
  const s = await email.sendEmail(env, { ...args, actor: asHolder() })
  assert.deepEqual([s.cc, s.bcc], [p.cc, p.bcc])
})

test('every recipient gets its own log row, sharing the message id', async () => {
  const { env, raw } = sendWorld()
  await email.sendEmail(env, {
    ...draft({ cc: ['ingrid@other.no'], bcc: ['arkiv@third.org'] }), actor: asHolder(),
  })
  const rows = raw.prepare("SELECT recipient_domain, message_id FROM email_send_log WHERE outcome = 'SENT'").all()
  assert.deepEqual(rows.map((r) => r.recipient_domain).sort(), ['example.com', 'other.no', 'third.org'])
  assert.equal(new Set(rows.map((r) => r.message_id)).size, 1)
  assert.equal(JSON.stringify(rows).includes('ingrid@'), false, 'still no local parts in the log')
})

test('copies count against the daily cap', async () => {
  const { env, raw, worker } = sendWorld()
  env.MCP_DAILY_SEND_CAP = '3'
  fillLog(raw, 1)
  const r = await email.sendEmail(env, {
    ...draft({ cc: ['a@example.com'], bcc: ['b@example.com'] }), actor: asHolder(),
  })
  assert.equal(r.code, gs.ERR.RATE_LIMITED, '1 sent + 3 recipients is over a cap of 3')
  assert.equal(worker.calls.length, 0)
})

test('an email-worker that does not confirm the copies produces a warning, not a quiet success', async () => {
  const { env } = sendWorld([], { echoCopies: false })
  const r = await email.sendEmail(env, { ...draft({ cc: ['ingrid@example.com'] }), actor: asHolder() })
  assert.equal(r.ok, true, 'the To mail did go out')
  assert.equal(r.warnings.length, 1)
  assert.match(r.warnings[0], /did not confirm the copies/)

  const { env: e2 } = sendWorld([], { echoCopies: false })
  const plain = await email.sendEmail(e2, { ...draft(), actor: asHolder() })
  assert.deepEqual(plain.warnings, [], 'no copies asked for, nothing to confirm')
})

test('the Sent copy is given cc and bcc', async () => {
  const { env } = sendWorld()
  const calls = []
  await email.sendEmail(env, {
    ...draft({ cc: ['ingrid@example.com'], bcc: ['arkiv@example.com'] }), actor: asHolder(),
    fileSentCopy: async (_e, a) => { calls.push(a); return { filed: true, sentFolder: 'INBOX.Sent' } },
  })
  assert.deepEqual(calls[0].cc, ['ingrid@example.com'])
  assert.deepEqual(calls[0].bcc, ['arkiv@example.com'])
})

// ── Reading the inbox ───────────────────────────────────────────────────────
//
// Same gate as sending: own profile or a live grant, and Superadmin grants nothing. The IMAP layer
// is injected, so `calls.length === 0` proves a refusal happened before any mail server was asked.

function fakeImap() {
  const calls = []
  return {
    calls,
    listMessages: async (_e, a) => { calls.push(['list', a]); return { ok: true, address: a.address, folder: 'INBOX', total: 1, messages: [] } },
    readMessage: async (_e, a) => { calls.push(['read', a]); return { ok: true, address: a.address, folder: 'INBOX', uid: a.uid, text: 'Hei' } },
  }
}

test('the holder may list the inbox, and the mail server is asked for the holder address', async () => {
  const { env } = worldWithGraph()
  const imap = fakeImap()
  const r = await email.listInbox(env, { address: 'POST@nibi.no', actor: asHolder(), imap })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'own-profile')
  assert.equal(imap.calls[0][1].address, NIBI, 'normalised before it reaches IMAP')
})

test('a grantee may read, and a revoked grant stops it', async () => {
  const { env } = worldWithGraph([liveGrantRow()])
  const imap = fakeImap()
  const ok1 = await email.readInboxEmail(env, { address: NIBI, uid: 5, actor: actorFor('torarne@example.com'), imap })
  assert.equal(ok1.ok, true)
  assert.equal(ok1.basis, 'grant')
  await email.revokeSenderGrant(env, { grantId: 'g-live', actor: asHolder() })
  const after = await email.readInboxEmail(env, { address: NIBI, uid: 5, actor: actorFor('torarne@example.com'), imap })
  assert.equal(after.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(imap.calls.length, 1, 'only the first read ever reached the mail server')
})

test('a Superadmin with no grant reads nothing, with the same refusal as for sending', async () => {
  const { env } = worldWithGraph()
  const imap = fakeImap()
  const r = await email.listInbox(env, { address: NIBI, actor: actorFor('boss@example.com', 'Superadmin'), imap })
  const s = await email.renderEmail(env, { fromEmail: NIBI, subject: 'x', bodyHtml: 'y', actor: actorFor('boss@example.com', 'Superadmin') })
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(r.message, s.message, 'probing the inbox must not reveal more than probing a send')
  assert.equal(imap.calls.length, 0)
})

test('since is turned into an IMAP date, and nonsense is refused before connecting', async () => {
  assert.equal(email.imapSearchDate('2026-11-01'), '1-Nov-2026')
  assert.equal(email.imapSearchDate(null), null)
  const { env } = worldWithGraph()
  const imap = fakeImap()
  await email.listInbox(env, { address: NIBI, since: '2026-11-03', actor: asHolder(), imap })
  assert.equal(imap.calls[0][1].since, '3-Nov-2026')
  const bad = await email.listInbox(env, { address: NIBI, since: 'i går', actor: asHolder(), imap })
  assert.equal(bad.code, gs.ERR.INVALID_INPUT)
  assert.equal(imap.calls.length, 1)
})

test('a gmail address on your own profile may be read and sent from', async () => {
  const { env, raw } = world()
  seedSenders(raw, 'torarne@example.com', [{ email: 'me@gmail.com', accountType: 'gmail' }])
  const imap = fakeImap()
  const me = actorFor('torarne@example.com')
  const r = await email.listInbox(env, { address: 'me@gmail.com', actor: me, imap })
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'own-profile')
  assert.equal(imap.calls[0][1].address, 'me@gmail.com')
  assert.equal(imap.calls[0][1].holderEmail, 'torarne@example.com')
  const send = await email.resolveSenderAccess(env, { fromEmail: 'me@gmail.com', actor: me })
  assert.equal(send.ok, true)
})

test('sending from a secondary gmail account routes to /send-gmail-email, forwards cc/bcc, and auto-files Sent', async () => {
  const { env, raw, worker } = sendWorld()
  seedSenders(raw, 'torarne@example.com', [{ id: 'acc-g2', email: 'secondary@gmail.com', accountType: 'gmail' }])
  const me = actorFor('torarne@example.com')
  const r = await email.sendEmail(env, {
    fromEmail: 'secondary@gmail.com',
    toEmail: 'friend@example.com',
    cc: ['cc1@example.com'],
    bcc: ['bcc1@example.com'],
    subject: 'Multi-Gmail test',
    bodyHtml: '<p>Hello from secondary Gmail</p>',
    actor: me,
  })
  assert.equal(r.ok, true)
  assert.equal(worker.calls.length, 1)
  assert.equal(worker.calls[0].url, 'https://email-worker/send-gmail-email')
  assert.equal(worker.calls[0].body.userEmail, 'torarne@example.com')
  assert.equal(worker.calls[0].body.accountId, 'acc-g2')
  assert.deepEqual(worker.calls[0].body.cc, ['cc1@example.com'])
  assert.deepEqual(worker.calls[0].body.bcc, ['bcc1@example.com'])
  assert.deepEqual(r.warnings, [])
  assert.equal(r.sentCopy, 'filed in [Gmail]/Sent Mail')
})

test('reading an address that is not on your profile is still refused before connecting', async () => {
  const { env } = world()
  const imap = fakeImap()
  const r = await email.listInbox(env, { address: 'someone@gmail.com', actor: actorFor('torarne@example.com'), imap })
  assert.equal(r.ok, false)
  assert.equal(imap.calls.length, 0)
})
