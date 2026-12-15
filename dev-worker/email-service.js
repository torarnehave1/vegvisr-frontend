/**
 * email-service.js — who may send e-mail as whom, for the MCP surface.
 *
 * THE GUARD THAT ONLY EXISTS HERE
 * -------------------------------
 * Nothing downstream performs the check this module performs, and the shape of the problem is the
 * same one chat-members.js describes for group membership.
 *
 * email-worker's `/send-cf-email` resolves the stored Cloudflare token from `userEmail` +
 * `accountId` and then calls `requireOwnership(claimed = userEmail || fromEmail)`
 * (email-worker/index.js:1364-1399). `userEmail` MUST be the holder's address, because that is
 * whose profile holds the credential. So `requireOwnership` either matches on identity, or it
 * passes because the caller is a Superadmin (index.js:132-142). There is no third thing it can
 * check — it has never heard of a grant.
 *
 * Agent-Builder reaches that route by letting a Superadmin name anybody (`forUserEmail`,
 * worker/tool-executors.js:8077-8089). That is sound there, where every caller is the system's
 * own operator. It is NOT the rule wanted here: the System Owner is a World Founder on many sites
 * and not all of them want mail sent in their name. So on this path the right to send as an
 * address is one of exactly two things, and Superadmin is neither:
 *
 *   own-profile — the address is in the CALLER's own settings.emailAccounts[]
 *   grant       — its holder granted it to the caller, deliberately and revocably
 *
 * `resolveSenderAccess` never reads `actor.isSuperadmin`. A test asserts that a Superadmin with
 * no grant is refused with the same code AND the same message string as a plain user, because a
 * refusal that varies with role is a bypass that has not been written yet.
 *
 * WHY THE OUTGOING CALL USES x-internal-auth
 * ------------------------------------------
 * Three ways to authenticate to email-worker were on the table. Forwarding the CALLER's own
 * `emailVerificationToken` loses, because `resolveCaller`'s api-token branch returns `role`
 * (email-worker/index.js:95-106) — so `isSuper` goes live again and the bypass comes back in
 * through a different door, while any non-Superadmin grantee gets a 403. Forwarding the HOLDER's
 * token loses for the same reason plus a worse one: that column is a full platform bearer
 * credential, so a bug in the gate here would become credential disclosure rather than a
 * wrong-sender bug.
 *
 * `x-internal-auth` + `x-internal-caller: <holder's address>` wins on one decisive property:
 * that branch returns `{ ok: true, email, mode: 'internal' }` with NO role field
 * (email-worker/index.js:76-94), so `isSuper` is false BY CONSTRUCTION. The bypass cannot fire on
 * this path even by accident, which is not true of either alternative.
 *
 * The price, said plainly: dev-worker can now assert any identity to email-worker, and
 * `requireOwnership` is a tautology for our calls because we supply the value it compares
 * against. The real check is the one above, in this file. A reader who assumes email-worker is
 * checking something will under-test this module.
 */

import { ERR, statusForCode } from './graph-service.js'

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normalizeEmail(value) {
  const s = String(value || '').trim().toLowerCase()
  return EMAIL_RE.test(s) ? s : null
}

function nowIso() {
  return new Date().toISOString()
}

/**
 * Cloudflare Email Sending's own limit across to + cc + bcc. Beyond it the provider refuses, so we
 * refuse first, before the send counts against anything.
 */
export const MAX_RECIPIENTS = 50

/**
 * The copies, made safe to deliver.
 *
 * Accepts a string or an array for each list. Every address must be valid — one bad address is a
 * refusal, not a silent drop, because "Ingrid was copied" being false is exactly the failure a
 * person cannot see. Duplicates are removed: an address already in To is dropped from cc and bcc,
 * and one already in cc is dropped from bcc, so nobody receives the same mail twice.
 */
export function normalizeCopies({ toEmail, cc, bcc }) {
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((a) => String(a || '').trim()).filter(Boolean)
  const rawCc = list(cc)
  const rawBcc = list(bcc)
  const bad = [...rawCc, ...rawBcc].filter((a) => !normalizeEmail(a))
  if (bad.length) {
    return fail(ERR.INVALID_INPUT, `Not a valid e-mail address in cc/bcc: ${bad.join(', ')}. Nothing was sent.`)
  }
  const seen = new Set()
  const to = normalizeEmail(toEmail)
  if (to) seen.add(to)
  const take = (arr) => {
    const out = []
    for (const a of arr.map(normalizeEmail)) {
      if (seen.has(a)) continue
      seen.add(a)
      out.push(a)
    }
    return out
  }
  const ccList = take(rawCc)
  const bccList = take(rawBcc)
  if (1 + ccList.length + bccList.length > MAX_RECIPIENTS) {
    return fail(
      ERR.INVALID_INPUT,
      `At most ${MAX_RECIPIENTS} recipients across to, cc and bcc; this has ${1 + ccList.length + bccList.length}.`,
    )
  }
  return { ok: true, cc: ccList, bcc: bccList }
}

/**
 * The single refusal for "you may not send as that address".
 *
 * It is a function returning one string so that every caller produces the same bytes. The message
 * deliberately does not say WHY the address is out of reach — whether it exists, who holds it, or
 * whether a grant was revoked rather than never made. A caller who has no access to an address
 * has no business learning its holder, the same reasoning requireGroupRole uses for group ids
 * (chat-members.js:62-66).
 */
function noSenderAccess(senderEmail) {
  return fail(
    ERR.FORBIDDEN_GRAPH,
    `You may not send as ${senderEmail}. It is not on your own profile, and nobody has granted ` +
      'it to you. Being a platform Superadmin grants nothing here — ask the address holder for a ' +
      'grant. Use list_email_senders to see what you can send as.',
    { senderEmail },
  )
}

/**
 * One profile's sending accounts, with credentials reported as PRESENT or ABSENT and never read.
 *
 * `settings.emailAccountPasswords[id]` holds a Cloudflare API token in plaintext in D1
 * (email-worker/index.js:2317-2320). This function is the only place that touches that map, it
 * touches it with `IS NOT NULL`, and nothing it returns can carry the value. Keep it that way:
 * everything upstream of here ends up in a model's context.
 */
async function loadProfileAccounts(env, email) {
  const address = normalizeEmail(email)
  if (!address) return { ok: false, reason: 'not an e-mail address' }
  const row = await env.vegvisr_org
    .prepare('SELECT email, data FROM config WHERE lower(email) = ? LIMIT 1')
    .bind(address)
    .first()
  if (!row?.email) return { ok: false, reason: 'no account row' }

  let settings = {}
  try {
    settings = (JSON.parse(row.data || '{}') || {}).settings || {}
  } catch {
    return { ok: false, reason: 'profile data is not readable' }
  }
  const raw = Array.isArray(settings.emailAccounts) ? settings.emailAccounts : []
  const passwords = settings.emailAccountPasswords || {}
  const verified = settings.emailAccountVerifiedAt || {}

  const accounts = raw
    .filter((a) => a && a.email)
    .map((a) => ({
      id: a.id || null,
      email: String(a.email).toLowerCase(),
      name: a.name || '',
      accountType: a.accountType || 'gmail',
      cfAccountId: a.cfAccountId || '',
      isDefault: !!a.isDefault,
      // Presence only. The value is never read, returned, or logged.
      hasCredential: a.id ? passwords[a.id] != null : false,
      lastVerifiedAt: a.id ? verified[a.id] || null : null,
    }))

  return { ok: true, email: String(row.email).toLowerCase(), accounts }
}

/** The account for one address within a profile's list, or null. */
function findAccount(accounts, senderEmail) {
  return accounts.find((a) => a.email === senderEmail) || null
}

/**
 * Is this account actually usable as a sender right now?
 *
 * v1 is cf-email-service only, and the restriction is not arbitrary. The gmail route on
 * email-worker (`/send-gmail-email`, index.js:1204) has NO ownership check at all and the worker
 * is public, so routing a delegated send through it would hand out a capability that is already
 * reachable without us. `/send-cf-email` at least verifies what we tell it. Widening this is a
 * separate decision that should follow fixing that route, not precede it.
 */
function accountUsable(account) {
  if (!account) return { ok: false, message: 'no such sending account' }
  const type = String(account.accountType || 'gmail').toLowerCase()
  if (type !== 'cf-email-service' && type !== 'gmail') {
    return {
      ok: false,
      message:
        `sending accounts of type "${account.accountType}" cannot be used here — supported types are ` +
        'cf-email-service and gmail (with a stored Google App Password)',
    }
  }
  if (!account.id) return { ok: false, message: 'the stored account has no id' }
  if (type === 'cf-email-service' && !account.cfAccountId) {
    return { ok: false, message: 'the stored account has no Cloudflare account id' }
  }
  if (!account.hasCredential) return { ok: false, message: 'no credential is stored for that account' }
  return { ok: true }
}

/** The live grant letting `grantee` send as `sender`, or null. Expiry is evaluated here, not in SQL. */
async function liveGrant(env, senderEmail, granteeEmail) {
  const row = await env.vegvisr_org
    .prepare(
      `SELECT id, sender_email, holder_email, grantee_email, granted_by, granted_at, expires_at, note
         FROM email_sender_grants
        WHERE sender_email = ? AND grantee_email = ? AND revoked_at IS NULL
        LIMIT 1`,
    )
    .bind(senderEmail, granteeEmail)
    .first()
  if (!row) return null
  if (row.expires_at && new Date(row.expires_at) <= new Date()) {
    return { ...row, expired: true }
  }
  return { ...row, expired: false }
}

// ─────────────────────────────────────────────────────────────────────────────
// The gate
// ─────────────────────────────────────────────────────────────────────────────

/**
 * May this actor send as this address, and on what basis?
 *
 * Order matters. The caller's own profile is checked FIRST and the grant table is not read at
 * all when it hits — so an address you hold yourself keeps working whatever happens to the grant
 * table, and the common case costs one query. post@vegr.ai resolves this way today; post@nibi.no
 * does not, which is the whole reason grants exist.
 *
 * `actor.isSuperadmin` is never consulted. If you are adding a case here, that stays true.
 */
/**
 * Reading a mailbox is a different act from sending as it. Sending is cf-email-service only (see
 * accountUsable). Reading goes over IMAP with a mailbox password held by user-keys-worker, so the
 * account type does not matter — only that the address is on the profile. A Gmail address with an
 * app password is the case this exists for. Without a stored `imap:` password the IMAP step fails
 * on its own, so this check does not need to know about the credential.
 */
function accountReadable(account) {
  if (!account) return { ok: false, message: 'no such account' }
  return { ok: true }
}

export async function resolveSenderAccess(env, { fromEmail, actor, purpose = 'send' }) {
  const check = purpose === 'read' ? accountReadable : accountUsable
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const callerEmail = normalizeEmail(actor.email)
  if (!callerEmail) {
    return fail(ERR.FORBIDDEN_GRAPH, 'This token has no e-mail identity, so it owns no sending addresses.')
  }
  const senderEmail = normalizeEmail(fromEmail)
  if (!senderEmail) return fail(ERR.INVALID_INPUT, 'fromEmail must be a valid e-mail address.')

  // 1. Own profile.
  const mine = await loadProfileAccounts(env, callerEmail)
  if (mine.ok) {
    const account = findAccount(mine.accounts, senderEmail)
    if (account) {
      const usable = check(account)
      if (!usable.ok) {
        return fail(
          ERR.INVALID_INPUT,
          `${senderEmail} is on your profile, but ${usable.message}.`,
          { senderEmail, basis: 'own-profile' },
        )
      }
      return {
        ok: true,
        senderEmail,
        holderEmail: callerEmail,
        account,
        basis: 'own-profile',
        grantId: null,
        grantedBy: null,
        grantExpiresAt: null,
      }
    }
  }

  // 2. A grant.
  const grant = await liveGrant(env, senderEmail, callerEmail)
  if (!grant) return noSenderAccess(senderEmail)
  if (grant.expired) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      `Your grant to send as ${senderEmail} expired on ${grant.expires_at}. Ask ${grant.holder_email} for a new one.`,
      { senderEmail, expiredAt: grant.expires_at },
    )
  }

  // 3. A live grant is a claim about the past. Verify it still describes the present: the holder
  //    may have removed the address, swapped its type, or lost the credential since.
  const holder = await loadProfileAccounts(env, grant.holder_email)
  if (!holder.ok) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      `Your grant to send as ${senderEmail} is stale: ${grant.holder_email} ${holder.reason}.`,
      { senderEmail, holderEmail: grant.holder_email },
    )
  }
  const account = findAccount(holder.accounts, senderEmail)
  const usable = check(account)
  if (!usable.ok) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      `Your grant to send as ${senderEmail} is stale: on ${grant.holder_email}'s profile, ${usable.message}.`,
      { senderEmail, holderEmail: grant.holder_email },
    )
  }

  return {
    ok: true,
    senderEmail,
    holderEmail: holder.email,
    account,
    basis: 'grant',
    grantId: grant.id,
    grantedBy: grant.granted_by,
    grantExpiresAt: grant.expires_at || null,
  }
}

/**
 * Every address this actor may send as, and why each one is allowed.
 *
 * Never returns an accountId, a cfAccountId or a credential — the id is what `/send-gmail-email`
 * needs to impersonate a sender without any ownership check (see accountUsable), so handing one
 * to a model would make that gap reachable from here.
 */
export async function listSendableSenders(env, { actor }) {
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const callerEmail = normalizeEmail(actor.email)
  if (!callerEmail) {
    return fail(ERR.FORBIDDEN_GRAPH, 'This token has no e-mail identity, so it owns no sending addresses.')
  }

  const senders = []
  const seen = new Set()

  const mine = await loadProfileAccounts(env, callerEmail)
  if (mine.ok) {
    for (const a of mine.accounts) {
      const usable = accountUsable(a)
      if (!usable.ok) continue
      seen.add(a.email)
      senders.push({
        email: a.email,
        fromName: a.name || null,
        basis: 'own-profile',
        holderEmail: callerEmail,
        grantedBy: null,
        expiresAt: null,
        note: null,
        lastVerifiedAt: a.lastVerifiedAt,
      })
    }
  }

  const { results } = await env.vegvisr_org
    .prepare(
      `SELECT id, sender_email, holder_email, granted_by, granted_at, expires_at, note
         FROM email_sender_grants
        WHERE grantee_email = ? AND revoked_at IS NULL
        ORDER BY granted_at DESC`,
    )
    .bind(callerEmail)
    .all()

  for (const g of results || []) {
    if (seen.has(g.sender_email)) continue
    if (g.expires_at && new Date(g.expires_at) <= new Date()) continue
    const holder = await loadProfileAccounts(env, g.holder_email)
    if (!holder.ok) continue
    const account = findAccount(holder.accounts, g.sender_email)
    if (!accountUsable(account).ok) continue
    seen.add(g.sender_email)
    senders.push({
      email: g.sender_email,
      fromName: account.name || null,
      basis: 'grant',
      holderEmail: g.holder_email,
      grantedBy: g.granted_by,
      expiresAt: g.expires_at || null,
      note: g.note || null,
      lastVerifiedAt: account.lastVerifiedAt,
    })
  }

  return { ok: true, senders, count: senders.length }
}

// ─────────────────────────────────────────────────────────────────────────────
// Grants
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Delegate one sending address to one person.
 *
 * ONLY THE HOLDER MAY DO THIS. Not a Superadmin, and deliberately not the World Founder of the
 * sender's domain either — the System Owner is a founder on many sites, so founder-on-paper must
 * not be a self-service route into a World's mailbox. If founder-granting is ever added it must
 * exclude self-grant for exactly that reason.
 *
 * The granter is the VALIDATED caller. There is no field in which to name somebody else.
 */
export async function createSenderGrant(env, { senderEmail, granteeEmail, expiresInDays, note, actor }) {
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const callerEmail = normalizeEmail(actor.email)
  if (!callerEmail) return fail(ERR.FORBIDDEN_GRAPH, 'This token has no e-mail identity.')

  const sender = normalizeEmail(senderEmail)
  if (!sender) return fail(ERR.INVALID_INPUT, 'senderEmail must be a valid e-mail address.')
  const grantee = normalizeEmail(granteeEmail)
  if (!grantee) return fail(ERR.INVALID_INPUT, 'granteeEmail must be a valid e-mail address.')
  if (grantee === callerEmail) {
    return fail(ERR.INVALID_INPUT, 'You already hold that address — a grant to yourself would change nothing.')
  }

  // The caller must hold the address. This is the whole authorisation.
  const mine = await loadProfileAccounts(env, callerEmail)
  if (!mine.ok) return fail(ERR.FORBIDDEN_GRAPH, `Your profile could not be read: ${mine.reason}.`)
  const account = findAccount(mine.accounts, sender)
  if (!account) {
    // Same non-enumeration rule as noSenderAccess: do not reveal who does hold it.
    return fail(
      ERR.FORBIDDEN_GRAPH,
      `${sender} is not a sending address on your profile, so it is not yours to delegate. ` +
        'Only the account holder can grant it; being a Superadmin grants nothing here.',
      { senderEmail: sender },
    )
  }
  const usable = accountUsable(account)
  if (!usable.ok) {
    return fail(ERR.INVALID_INPUT, `${sender} cannot be delegated: ${usable.message}.`, { senderEmail: sender })
  }

  // The grantee must be a real registered person, checked before the row is written.
  const target = await env.vegvisr_org
    .prepare('SELECT email FROM config WHERE lower(email) = ? LIMIT 1')
    .bind(grantee)
    .first()
  if (!target?.email) {
    return fail(
      ERR.GRAPH_NOT_FOUND,
      `${grantee} is not a registered user, so there is nobody to grant this to.`,
      { granteeEmail: grantee },
    )
  }

  const existing = await liveGrant(env, sender, grantee)
  if (existing && !existing.expired) {
    // Not an error — the same precedent addGroupMember sets for an existing member.
    return {
      ok: true,
      alreadyGranted: true,
      grantId: existing.id,
      senderEmail: sender,
      granteeEmail: grantee,
      holderEmail: existing.holder_email,
      grantedBy: existing.granted_by,
      grantedAt: existing.granted_at,
      expiresAt: existing.expires_at || null,
    }
  }
  if (existing && existing.expired) {
    // An expired row still occupies the live partial index, so retire it before writing a new one.
    await env.vegvisr_org
      .prepare('UPDATE email_sender_grants SET revoked_at = ?, revoked_by = ? WHERE id = ?')
      .bind(nowIso(), 'system:expired', existing.id)
      .run()
  }

  const days = Number(expiresInDays)
  const expiresAt =
    Number.isFinite(days) && days > 0
      ? new Date(Date.now() + days * 86400000).toISOString()
      : null

  const id = crypto.randomUUID()
  const grantedAt = nowIso()
  await env.vegvisr_org
    .prepare(
      `INSERT INTO email_sender_grants
         (id, sender_email, holder_email, grantee_email, granted_by, granted_at, expires_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, sender, callerEmail, grantee, callerEmail, grantedAt, expiresAt, note ? String(note).slice(0, 500) : null)
    .run()

  return {
    ok: true,
    alreadyGranted: false,
    grantId: id,
    senderEmail: sender,
    granteeEmail: grantee,
    holderEmail: callerEmail,
    grantedBy: callerEmail,
    grantedAt,
    expiresAt,
  }
}

/**
 * Withdraw a grant. The row survives with revoked_at set, so the history is not destroyed.
 *
 * Holder, grantee or Superadmin. The Superadmin asymmetry is deliberate rather than an
 * inconsistency with createSenderGrant: revocation only ever REMOVES capability, so it can never
 * become a bypass. Creation is where Superadmin counts for nothing.
 */
export async function revokeSenderGrant(env, { grantId, actor }) {
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const callerEmail = normalizeEmail(actor.email)
  if (!callerEmail) return fail(ERR.FORBIDDEN_GRAPH, 'This token has no e-mail identity.')
  if (!grantId) return fail(ERR.INVALID_INPUT, 'grantId is required.')

  const row = await env.vegvisr_org
    .prepare('SELECT id, sender_email, holder_email, grantee_email, revoked_at FROM email_sender_grants WHERE id = ? LIMIT 1')
    .bind(grantId)
    .first()
  if (!row) return fail(ERR.GRAPH_NOT_FOUND, 'No such grant.', { grantId })

  const mayRevoke =
    row.holder_email === callerEmail || row.grantee_email === callerEmail || actor.isSuperadmin
  if (!mayRevoke) {
    return fail(ERR.FORBIDDEN_GRAPH, 'That grant is not yours to withdraw.', { grantId })
  }
  if (row.revoked_at) {
    return {
      ok: true,
      alreadyRevoked: true,
      grantId,
      senderEmail: row.sender_email,
      granteeEmail: row.grantee_email,
      revokedAt: row.revoked_at,
    }
  }

  const revokedAt = nowIso()
  await env.vegvisr_org
    .prepare('UPDATE email_sender_grants SET revoked_at = ?, revoked_by = ? WHERE id = ?')
    .bind(revokedAt, callerEmail, grantId)
    .run()

  return {
    ok: true,
    alreadyRevoked: false,
    grantId,
    senderEmail: row.sender_email,
    granteeEmail: row.grantee_email,
    revokedAt,
  }
}

/** Grants this actor is party to — as holder, as grantee, or as the person who made them. */
export async function listSenderGrants(env, { actor, includeRevoked }) {
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const callerEmail = normalizeEmail(actor.email)
  if (!callerEmail) return fail(ERR.FORBIDDEN_GRAPH, 'This token has no e-mail identity.')

  const where = includeRevoked ? '' : ' AND revoked_at IS NULL'
  const { results } = await env.vegvisr_org
    .prepare(
      `SELECT id, sender_email, holder_email, grantee_email, granted_by, granted_at,
              expires_at, revoked_at, revoked_by, note
         FROM email_sender_grants
        WHERE (holder_email = ? OR grantee_email = ? OR granted_by = ?)${where}
        ORDER BY granted_at DESC
        LIMIT 200`,
    )
    .bind(callerEmail, callerEmail, callerEmail)
    .all()

  const now = new Date()
  const grants = (results || []).map((g) => ({
    grantId: g.id,
    senderEmail: g.sender_email,
    holderEmail: g.holder_email,
    granteeEmail: g.grantee_email,
    grantedBy: g.granted_by,
    grantedAt: g.granted_at,
    expiresAt: g.expires_at || null,
    revokedAt: g.revoked_at || null,
    revokedBy: g.revoked_by || null,
    note: g.note || null,
    live: !g.revoked_at && (!g.expires_at || new Date(g.expires_at) > now),
    yourRole:
      g.holder_email === callerEmail ? 'holder' : g.grantee_email === callerEmail ? 'grantee' : 'granter',
  }))

  return { ok: true, grants, count: grants.length }
}

// ─────────────────────────────────────────────────────────────────────────────
// Composing — template + signature + brand, with nothing sent
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The placeholder substitution email-worker performs, with ONE deliberate difference.
 *
 * The original is email-worker/index.js:19-45 and it does NO escaping. On the login path that was
 * harmless: the only substituted value is a magic link the worker generated itself. On this path
 * every value in `variables` comes from a model, so each one is escaped before substitution and
 * `bodyHtml` is the single input declared to be markup.
 *
 * The copy exists because the original is not exported and email-worker's local source is
 * decompiled from its deployed bundle, so editing it costs more than it reads. A parity test pins
 * the two against the same fixture; it is a brake on drift, not a guarantee.
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderTemplate(template, variables, { escape = true } = {}) {
  let subject = template.subject || ''
  let body = template.body || ''
  for (const [key, raw] of Object.entries(variables || {})) {
    const value = escape ? escapeHtml(raw) : String(raw ?? '')
    // Double braces FIRST. email-worker/index.js:23-40 does the single form first, which turns
    // `{{name}}` into `{Tor}` — a stray brace delivered to a person, and a documented form that
    // has never worked. Deliberate divergence, like the escaping above.
    for (const ph of [`{{${key}}}`, `{${key}}`]) {
      const re = new RegExp(ph.replace(/[{}]/g, '\\$&'), 'g')
      subject = subject.replace(re, value)
      body = body.replace(re, value)
    }
  }
  return { subject, body }
}

/** The edit-section markers are an authoring aid; a delivered email never carries them. */
export function stripEditMarkers(html) {
  return String(html || '').replace(/[ \t]*<!--\s*edit:[a-z0-9-]+:(?:start|end)\s*-->[ \t]*\n?/gi, '')
}

/** Every {placeholder} no variable filled. A preview reports them; a send refuses on them. */
export function unresolvedIn(...parts) {
  const found = new Set()
  for (const part of parts) {
    for (const m of String(part || '').matchAll(/\{\{?([a-zA-Z][a-zA-Z0-9_]*)\}?\}/g)) found.add(m[1])
  }
  return [...found].sort()
}

/**
 * The World's email graph for a domain.
 *
 * Read straight from D1 rather than through the KG worker, which buys the one thing email-worker
 * cannot do: `loadWorldEmailNodes` takes `results[0]` from a summaries query
 * (email-worker/index.js:242-246) and so cannot tell one match from three. Two graphs tagged for
 * the same World is a misconfiguration that would otherwise resolve differently depending on row
 * order, and silently sign mail with the wrong World's brand.
 */
export async function loadEmailGraph(env, domain) {
  const marker = `#EMAIL-${String(domain || '').trim().toLowerCase()}`
  const { results } = await env.vegvisr_org
    .prepare("SELECT id, data FROM knowledge_graphs WHERE lower(COALESCE(meta_area,'')) = lower(?)")
    .bind(marker)
    .all()
  const rows = results || []
  if (rows.length === 0) return { ok: false, code: ERR.GRAPH_NOT_FOUND, marker }
  if (rows.length > 1) {
    return { ok: false, code: ERR.INVALID_INPUT, marker, graphIds: rows.map((r) => r.id) }
  }
  let parsed
  try {
    parsed = JSON.parse(rows[0].data || '{}')
  } catch {
    return { ok: false, code: ERR.INTERNAL_ERROR, marker }
  }
  return { ok: true, graphId: rows[0].id, marker, nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [] }
}

const typeOf = (n) => String(n?.type || '').toLowerCase()

export function pickBrand(nodes) {
  return (nodes.find((n) => typeOf(n) === 'email-brand') || {}).metadata || {}
}

export function pickTemplate(nodes, purpose, language) {
  const all = nodes.filter((n) => typeOf(n) === 'email-template')
  const forPurpose = all.filter((n) => String(n.metadata?.purpose || '').toLowerCase() === purpose)
  if (forPurpose.length === 0) {
    return { ok: false, purposes: [...new Set(all.map((n) => n.metadata?.purpose).filter(Boolean))].sort() }
  }
  const byLang = forPurpose.find((n) => String(n.metadata?.language || '').toLowerCase() === language)
  const node = byLang || forPurpose[0]
  return {
    ok: true,
    node,
    subject: node.metadata?.subject || '',
    language: String(node.metadata?.language || language).toLowerCase(),
    exactLanguage: !!byLang,
  }
}

/**
 * Which signature to append.
 *
 * A named signature matches EXACTLY and is never guessed at. `suggestNodeType` (node-types.js:52)
 * resolves a near miss because the cost of being wrong there is a badly-typed node; here the cost
 * is the wrong person's name at the bottom of somebody's e-mail, so a miss is a refusal that lists
 * what does exist.
 *
 * `'none'` means append nothing, which is why a signature may not be named that.
 */
export function pickSignature(nodes, { name, language, senderEmail }) {
  const all = nodes.filter((n) => typeOf(n) === 'email-signature')
  const names = all.map((n) => String(n.metadata?.name || '')).filter(Boolean).sort()

  if (String(name || '').toLowerCase() === 'none') return { ok: true, node: null, reason: 'asked for none' }

  if (name) {
    const hit = all.find((n) => String(n.metadata?.name || '').toLowerCase() === String(name).toLowerCase())
    if (!hit) return { ok: false, names }
    return { ok: true, node: hit, reason: 'named' }
  }

  const defaults = all.filter((n) => n.metadata?.isDefault)
  const pool = defaults.length ? defaults : []
  const bySender = pool.find((n) => String(n.metadata?.senderEmail || '').toLowerCase() === String(senderEmail || '').toLowerCase())
  const byLang = pool.find((n) => String(n.metadata?.language || '').toLowerCase() === String(language || '').toLowerCase())
  const node = bySender || byLang || pool[0] || null
  return { ok: true, node, reason: node ? 'default' : 'no default', names }
}

/**
 * Put the signature where the template says it goes.
 *
 * Preferred: the body carries `<!-- edit:signature:start --> … <!-- edit:signature:end -->` and the
 * signature fills it. Otherwise it is inserted before the footer section, and failing that
 * appended — and BOTH fallbacks are reported as warnings, because a composition the template
 * author did not design is exactly what a preview exists to surface.
 */
export function composeHtml(templateHtml, signatureHtml) {
  const warnings = []
  if (!signatureHtml) return { html: templateHtml, warnings }

  const slot = /<!--\s*edit:signature:start\s*-->[\s\S]*?<!--\s*edit:signature:end\s*-->/i
  if (slot.test(templateHtml)) {
    return {
      html: templateHtml.replace(slot, `<!-- edit:signature:start -->\n${signatureHtml}\n<!-- edit:signature:end -->`),
      warnings,
    }
  }
  const footer = /<!--\s*edit:footer:start\s*-->/i
  if (footer.test(templateHtml)) {
    warnings.push('The template has no signature slot, so the signature was inserted above the footer.')
    return { html: templateHtml.replace(footer, `${signatureHtml}\n<!-- edit:footer:start -->`), warnings }
  }
  warnings.push('The template has no signature slot and no footer, so the signature was appended at the end.')
  return { html: `${templateHtml}\n${signatureHtml}`, warnings }
}

/**
 * Build exactly what a send would deliver, and deliver nothing.
 *
 * No connected MCP client declares the `elicitation` capability, so this server cannot ask a
 * question in the middle of a call. This function is therefore the only way the person on the
 * other end sees the text before it leaves — which is why `sendEmail` is written on top of it
 * rather than beside it, and why a test asserts the two produce byte-identical output.
 */
export async function renderEmail(env, { fromEmail, toEmail, cc, bcc, templatePurpose, language, signature, variables, subject, bodyHtml, actor }) {
  const access = await resolveSenderAccess(env, { fromEmail, actor })
  if (!access.ok) return access

  // After the sender gate, so a refusal on the sender never reveals anything about the copies.
  const copies = normalizeCopies({ toEmail, cc, bcc })
  if (!copies.ok) return copies

  const senderEmail = access.senderEmail
  const domain = senderEmail.split('@')[1]
  const lang = String(language || 'no').trim().toLowerCase()
  const warnings = []

  const graph = await loadEmailGraph(env, domain)
  if (!graph.ok && graph.code === ERR.INVALID_INPUT) {
    return fail(
      ERR.INVALID_INPUT,
      `Two or more knowledge graphs are tagged ${graph.marker}, so there is no single answer for ` +
        `what ${domain}'s email looks like. Merge or retag them: ${graph.graphIds.join(', ')}.`,
      { domain },
    )
  }

  let templateHtml = ''
  let renderedSubject = String(subject || '')
  let templateSource = 'caller-html'
  let signatureName = null

  if (templatePurpose) {
    if (!graph.ok) {
      return fail(
        ERR.GRAPH_NOT_FOUND,
        `${domain} has no email template graph (${graph.marker}), so there is no "${templatePurpose}" ` +
          'template to use. Create one with set_world_email_template in the Agent Builder, or pass ' +
          'subject and bodyHtml to write this email directly.',
        { domain },
      )
    }
    const picked = pickTemplate(graph.nodes, String(templatePurpose).toLowerCase(), lang)
    if (!picked.ok) {
      return fail(
        ERR.GRAPH_NOT_FOUND,
        `${domain} has no "${templatePurpose}" email template. It has: ${picked.purposes.join(', ') || 'none at all'}.`,
        { domain, purposes: picked.purposes },
      )
    }
    if (!picked.exactLanguage) {
      warnings.push(`No "${lang}" version of that template, so the ${picked.language} one was used.`)
    }
    // NOT stripped yet. composeHtml looks for <!-- edit:signature:start --> and the footer
    // marker to decide where the signature goes; stripping first removed both and silently turned
    // every compose into the "appended at the end" fallback.
    templateHtml = String(picked.node.info || '')
    renderedSubject = String(subject || picked.subject || '')
    templateSource = `world-template:${String(templatePurpose).toLowerCase()}/${picked.language}`
  } else {
    if (!renderedSubject.trim()) return fail(ERR.INVALID_INPUT, 'subject is required when no templatePurpose is given.')
    if (!String(bodyHtml || '').trim()) {
      return fail(ERR.INVALID_INPUT, 'bodyHtml is required when no templatePurpose is given.')
    }
    templateHtml = String(bodyHtml)
  }

  // The signature.
  let signatureHtml = ''
  if (graph.ok) {
    const sig = pickSignature(graph.nodes, { name: signature, language: lang, senderEmail })
    if (!sig.ok) {
      return fail(
        ERR.GRAPH_NOT_FOUND,
        `${domain} has no email signature called "${signature}". It has: ${sig.names.join(', ') || 'none at all'}. ` +
          'Pass "none" to send without one.',
        { domain, signatures: sig.names },
      )
    }
    if (sig.node) {
      signatureHtml = String(sig.node.info || '')
      signatureName = sig.node.metadata?.name || null
    } else if (sig.reason === 'no default' && String(signature || '').toLowerCase() !== 'none') {
      warnings.push(`${domain} has no default email signature, so none was added.`)
    }
  } else if (signature && String(signature).toLowerCase() !== 'none') {
    return fail(
      ERR.GRAPH_NOT_FOUND,
      `${domain} has no email template graph, so it has no signature called "${signature}".`,
      { domain },
    )
  }

  // Brand variables, then the caller's. A caller cannot overwrite the World's own brand values.
  const brand = graph.ok ? pickBrand(graph.nodes) : {}
  const vars = {
    ...(variables || {}),
    brandName: brand.name || '',
    brandLogo: brand.logo || '',
    brandAccent: brand.accent || '',
    brandFromName: brand.fromName || '',
    brandFooter: brand.footer || '',
  }

  const composed = composeHtml(templateHtml, signatureHtml)
  warnings.push(...composed.warnings)
  // Markers come off last: they are an authoring aid, they carry no placeholders, and they are
  // what composeHtml needed to find the right slot.
  const rendered = renderTemplate({ subject: renderedSubject, body: stripEditMarkers(composed.html) }, vars)
  const unresolved = unresolvedIn(rendered.subject, rendered.body)

  return {
    ok: true,
    senderEmail,
    // The holder and the account are what sendEmail authenticates with. They are NOT part of what
    // preview_email returns — the tool whitelists its payload against its outputSchema, because an
    // accountId is exactly what email-worker's unauthenticated gmail route needs to impersonate a
    // sender, and everything a tool returns lands in a model's context.
    holderEmail: access.holderEmail,
    account: access.account,
    fromName: brand.fromName || access.account.name || null,
    toEmail: normalizeEmail(toEmail),
    cc: copies.cc,
    bcc: copies.bcc,
    domain,
    subject: rendered.subject,
    html: rendered.body,
    textPreview: rendered.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400),
    basis: access.basis,
    grantId: access.grantId,
    templateSource,
    signatureName,
    unresolvedPlaceholders: unresolved,
    warnings,
    characters: rendered.body.length,
    sent: false,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The log
// ─────────────────────────────────────────────────────────────────────────────

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value || '').toLowerCase())
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Record an attempt — allowed or refused — without copying the message into a second place.
 *
 * The recipient's local part is never stored; the domain is, plus a hash of the full address so
 * "was this person contacted?" stays answerable to somebody who already knows the address, while
 * the log itself never becomes a contact list. Never throws into the request path, same contract
 * as audit() (mcp/server.js:80-81).
 */
export async function logSend(env, row) {
  try {
    const to = normalizeEmail(row.toEmail)
    await env.vegvisr_org
      .prepare(
        `INSERT INTO email_send_log
           (id, ts, actor_email, sender_email, holder_email, basis, grant_id, recipient_domain,
            recipient_hash, subject_chars, body_chars, template_source, signature_name, outcome,
            message_id, surface, client_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        crypto.randomUUID(), nowIso(), row.actorEmail || 'unknown', row.senderEmail || 'unknown',
        row.holderEmail || null, row.basis || null, row.grantId || null,
        to ? to.split('@')[1] : null, to ? await sha256Hex(to) : null,
        row.subjectChars ?? null, row.bodyChars ?? null, row.templateSource || null,
        row.signatureName || null, row.outcome, row.messageId || null, row.surface || 'mcp',
        row.clientId || null,
      )
      .run()
  } catch (e) {
    console.error('[email-service] send log failed:', e.message)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sending
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sends per caller per day. Nothing on this path had a limit, and email-worker has none either.
 *
 * Read from `MCP_DAILY_SEND_CAP` in wrangler.toml so raising it is a config change rather than a
 * code deploy — the first raise (20 → 100, 2026-10-04) came within a day of shipping, which is
 * the signal that the number was never going to be right on the first guess.
 */
const DEFAULT_DAILY_SEND_CAP = 100

function dailySendCap(env) {
  const n = Number(env?.MCP_DAILY_SEND_CAP)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_DAILY_SEND_CAP
}

async function sendsToday(env, actorEmail) {
  const since = new Date(Date.now() - 86400000).toISOString()
  const row = await env.vegvisr_org
    .prepare("SELECT COUNT(*) AS n FROM email_send_log WHERE actor_email = ? AND outcome = 'SENT' AND ts > ?")
    .bind(actorEmail, since)
    .first()
  return row?.n || 0
}

/**
 * Send the e-mail renderEmail just built.
 *
 * THE INVARIANT, and the reason this function is worth reading carefully: the outgoing request's
 * `x-internal-caller` is ALWAYS the holder's address and ALWAYS equal to the body's `userEmail`.
 *
 * email-worker computes `claimedOwner = userEmail || fromEmail` and then `requireOwnership`
 * compares it against whoever `resolveCaller` says we are (index.js:1390-1402, :132-142). The
 * internal branch returns no `role` field at all (index.js:76-94), so `isSuper` is false by
 * construction and ownership can only pass on identity. Setting both to the holder is therefore
 * what makes the Superadmin bypass unreachable from here — and if the two ever diverge we are
 * leaning on that bypass without saying so. A test asserts they match on every success.
 *
 * It also means `requireOwnership` is a tautology for our calls: we supply the value it compares
 * against. The real authorisation is resolveSenderAccess, above, and nothing downstream reviews
 * it. Under-test this module and nothing else will catch you.
 */
export async function sendEmail(env, args) {
  const { actor, clientId } = args
  // Which door the request came through, for the audit row only. MCP is the default because it
  // was the only caller until the REST routes (/email/send) were added for browser apps.
  const surface = args.surface || 'mcp'
  const draft = await renderEmail(env, args)

  const logRefusal = (code, extra = {}) =>
    logSend(env, {
      actorEmail: actor?.email || 'unknown',
      senderEmail: String(args.fromEmail || '').toLowerCase(),
      toEmail: args.toEmail,
      outcome: code,
      surface,
      clientId,
      ...extra,
    })

  if (!draft.ok) {
    await logRefusal(draft.code)
    return draft
  }

  if (!draft.toEmail) {
    await logRefusal(ERR.INVALID_INPUT)
    return fail(ERR.INVALID_INPUT, 'toEmail is required to send, and must be a single valid address.')
  }

  // A literal "{name}" delivered to a person cannot be recalled, so this is a refusal rather than
  // a warning. preview_email reports the same list without refusing, which is the point of it.
  if (draft.unresolvedPlaceholders.length) {
    await logRefusal(ERR.INVALID_INPUT, {
      holderEmail: draft.holderEmail, basis: draft.basis, templateSource: draft.templateSource,
    })
    return fail(
      ERR.INVALID_INPUT,
      `Nothing was sent: ${draft.unresolvedPlaceholders.map((p) => `{${p}}`).join(', ')} had no value, and ` +
        'a recipient must not receive a literal placeholder. Supply them in `variables`, or use a ' +
        'template whose placeholders you can fill.',
      { unresolvedPlaceholders: draft.unresolvedPlaceholders },
    )
  }

  // Every recipient counts against the cap, copies included: the cap protects the platform's
  // standing with mail providers, and a mail with ten copies is ten deliveries to them. The log
  // writes one SENT row per recipient (below), so this count and that table agree.
  const recipients = [draft.toEmail, ...draft.cc, ...draft.bcc]
  const cap = dailySendCap(env)
  const sentToday = await sendsToday(env, actor.email)
  if (sentToday + recipients.length > cap) {
    await logRefusal(ERR.RATE_LIMITED)
    return fail(
      ERR.RATE_LIMITED,
      `You have sent ${sentToday} e-mails in the last 24 hours, and this one has ${recipients.length} ` +
        `recipient(s) against the cap of ${cap}. Try again later.`,
    )
  }

  if (!env.EMAIL_WORKER) {
    await logRefusal(ERR.INTERNAL_ERROR)
    return fail(ERR.INTERNAL_ERROR, 'The e-mail service is not configured on this worker.')
  }
  if (!env.INTERNAL_SHARED_SECRET) {
    await logRefusal(ERR.INTERNAL_ERROR)
    return fail(
      ERR.INTERNAL_ERROR,
      'INTERNAL_SHARED_SECRET is not set on this worker, so it cannot authenticate to the mail ' +
        'service. Nothing was sent.',
    )
  }

  // fromEmail is deliberately NOT sent: email-worker derives it from the account, which removes
  // any chance of the address we name and the credential we use describing different senders.
  const holder = draft.holderEmail
  const isGmail = String(draft.account?.accountType || '').toLowerCase() === 'gmail'
  const sendEndpoint = isGmail ? 'https://email-worker/send-gmail-email' : 'https://email-worker/send-cf-email'
  const res = await env.EMAIL_WORKER.fetch(sendEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-internal-auth': env.INTERNAL_SHARED_SECRET,
      'x-internal-caller': holder,
    },
    body: JSON.stringify({
      userEmail: holder,
      accountId: draft.account?.id || args.accountId,
      toEmail: draft.toEmail,
      // Only present when used, so a plain send is byte-for-byte what it was before copies existed.
      ...(draft.cc.length ? { cc: draft.cc } : {}),
      ...(draft.bcc.length ? { bcc: draft.bcc } : {}),
      subject: draft.subject,
      html: draft.html,
    }),
  })

  // One audit row per recipient — the table has one recipient column, and the cap above counts
  // these rows. All rows of one send share its outcome and message id.
  const logEach = (outcome, messageId = null) =>
    Promise.all(
      recipients.map((to) =>
        logSend(env, {
          actorEmail: actor.email, senderEmail: draft.senderEmail, holderEmail: holder,
          basis: draft.basis, grantId: draft.grantId, toEmail: to,
          subjectChars: draft.subject.length, bodyChars: draft.html.length,
          templateSource: draft.templateSource, signatureName: draft.signatureName,
          outcome, messageId, surface, clientId,
        }),
      ),
    )

  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.success === false) {
    // Status only — the body can carry a provider message naming the recipient.
    console.error('[email-service] send refused by the mail service, status', res.status)
    const code =
      res.status === 403 ? ERR.FORBIDDEN_GRAPH
        : res.status === 404 ? ERR.GRAPH_NOT_FOUND
          : res.status === 429 ? ERR.RATE_LIMITED
            : res.status === 400 ? ERR.INVALID_INPUT
              : ERR.INTERNAL_ERROR
    await logEach(code)
    return fail(code, data.error || `The mail service refused the send (status ${res.status}).`, {
      senderEmail: draft.senderEmail,
    })
  }

  const messageId = data?.result?.messageId || null

  // An email-worker from before copies existed accepts the request and drops cc/bcc without a
  // word. The new one echoes how many it passed on. If copies were asked for and the echo does not
  // match, the To mail has gone but the copies may not have — say so loudly rather than report a
  // success the person would believe.
  const warnings = []
  if (draft.cc.length || draft.bcc.length) {
    const echoed = data?.result || {}
    if (echoed.cc !== draft.cc.length || echoed.bcc !== draft.bcc.length) {
      warnings.push(
        `The mail service did not confirm the copies (asked cc ${draft.cc.length}, bcc ${draft.bcc.length}; ` +
          `confirmed cc ${echoed.cc ?? 'none'}, bcc ${echoed.bcc ?? 'none'}). The mail reached ${draft.toEmail}, ` +
          'but the copies may not have been delivered — email-worker may be an older version.',
      )
    }
  }

  // File a copy in the sender's own Sent folder. Cloudflare Email Sending delivers straight to the
  // recipient and never touches the sender's mailbox, so without this the mail exists nowhere the
  // sender can see it. Best-effort by contract: the mail is already delivered, so a failure here
  // is a missing copy and never a failed send — it is reported beside the result, not thrown.
  //
  // The filer is INJECTED rather than imported at the top of this file. imap-service.js imports
  // `cloudflare:sockets`, which Node cannot load, so a static import here made every test in this
  // module unloadable — 65 assertions gone, caught before deploy. Injecting it keeps the behaviour
  // testable: a test passes a fake and asserts the copy was attempted, instead of the feature
  // being silently absent because the import failed.
  let sentCopy = { filed: false, reason: 'not attempted' }
  if (isGmail && !args.fileSentCopy) {
    // Gmail SMTP automatically files a copy in [Gmail]/Sent Mail; appending over IMAP would duplicate it.
    sentCopy = { filed: true, sentFolder: '[Gmail]/Sent Mail' }
  } else {
    try {
      const filer = args.fileSentCopy || (await import('./imap-service.js')).fileSentCopy
      sentCopy = await filer(env, {
        address: draft.senderEmail,
        holderEmail: holder,
        toEmail: draft.toEmail,
        cc: draft.cc,
        bcc: draft.bcc,
        subject: draft.subject,
        html: draft.html,
        fromName: draft.fromName,
        messageId,
      })
    } catch (e) {
      sentCopy = { filed: false, reason: `unexpected: ${e.message}` }
    }
  }

  await logEach('SENT', messageId)

  return {
    ok: true,
    sent: true,
    sentCopy: sentCopy.filed ? `filed in ${sentCopy.sentFolder}` : `not filed: ${sentCopy.reason}`,
    senderEmail: draft.senderEmail,
    toEmail: draft.toEmail,
    cc: draft.cc,
    bcc: draft.bcc,
    warnings,
    subject: draft.subject,
    messageId,
    basis: draft.basis,
    grantId: draft.grantId,
    templateSource: draft.templateSource,
    signatureName: draft.signatureName,
    characters: draft.characters,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading the inbox
// ─────────────────────────────────────────────────────────────────────────────
//
// WHO MAY READ: the same rule as who may send. The address is on your own profile, or its holder
// has given you a live grant (resolveSenderAccess, above). That is a deliberate choice, made
// 2026-11-04: the person who answers for an address is the person who needs to see the replies to
// what they sent. Superadmin grants nothing here either. If reading should ever need a separate
// grant from sending, this is the one place to change.
//
// The IMAP functions are INJECTED rather than imported at the top, for the reason fileSentCopy is:
// imap-service.js imports `cloudflare:sockets`, which Node cannot load.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-11-01" or an ISO timestamp → the IMAP SEARCH date "1-Nov-2026". */
export function imapSearchDate(value) {
  if (!value) return null
  const d = new Date(String(value))
  if (Number.isNaN(d.getTime())) return undefined
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`
}

// Same gate, and therefore the same refusal bytes as for sending, so probing cannot tell
// "no such mailbox" from "not yours".
const inboxAccess = (env, { address, actor }) => resolveSenderAccess(env, { fromEmail: address, actor, purpose: 'read' })

export async function listInbox(env, { address, folder, limit, unreadOnly, since, actor, imap }) {
  const access = await inboxAccess(env, { address, actor })
  if (!access.ok) return access
  const sinceDate = imapSearchDate(since)
  if (sinceDate === undefined) return fail(ERR.INVALID_INPUT, 'since must be a date such as 2026-11-01.')
  const fn = imap?.listMessages || (await import('./imap-service.js')).imapListMessages
  const r = await fn(env, { address: access.senderEmail, holderEmail: access.holderEmail, folder, limit, unreadOnly: !!unreadOnly, since: sinceDate })
  if (!r.ok) return r
  return { ...r, basis: access.basis }
}

export async function readInboxEmail(env, { address, folder, uid, actor, imap }) {
  const access = await inboxAccess(env, { address, actor })
  if (!access.ok) return access
  const fn = imap?.readMessage || (await import('./imap-service.js')).imapReadMessage
  const r = await fn(env, { address: access.senderEmail, holderEmail: access.holderEmail, folder, uid })
  if (!r.ok) return r
  return { ...r, basis: access.basis }
}
