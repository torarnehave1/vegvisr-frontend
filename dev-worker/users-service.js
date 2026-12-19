/**
 * users-service.js — register a person on the platform, by asking the worker that already does it.
 *
 * No account logic here. agent-worker's executeAdminRegisterUser already gets the hard parts
 * right: the Superadmin gate, idempotence on email (an existing row is COMPLETED, never
 * replaced, keeping its role and its login token), and the deliberate refusal to return
 * emailVerificationToken because a tool result is sent to the model provider and shown in chat.
 * A second implementation would drift from all three.
 *
 * What this file owns is the MCP-specific narrowing: the caller's own credential, and a role
 * ceiling — a model cannot mint a Superadmin.
 */

import { ERR, statusForCode } from './graph-service.js'

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

/**
 * Roles this surface may assign — only the ones that actually grant something.
 *
 * It used to also offer 'user' and 'Subscriber'. Both were traps. Every `role === 'user'` in the
 * frontend turned out to be a CHAT MESSAGE role (user vs assistant), not a platform role, so the
 * value granted nothing — and because it is the same word as the task ("register a user"), a
 * model asked to register someone picked it every time. Three accounts were created that way
 * before anyone noticed. Subscriber is checked nowhere either.
 *
 * What is left is what the code enforces: Admin (28 checks) and ViewOnly (5). Superadmin (108
 * checks) stays out on purpose — it passes every access check in the system, so letting a model
 * grant it would turn "register a user" into privilege escalation. Promoting someone remains a
 * human action in the Agent Builder.
 */
export const ASSIGNABLE_ROLES = ['Admin', 'ViewOnly']

/** A shape check only — the platform decides what it will actually accept. */
function looksLikeEmail(value) {
  const v = String(value || '').trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
}

export async function callerToken(env, actor) {
  if (!actor?.email) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken FROM config WHERE email = ? LIMIT 1')
    .bind(actor.email)
    .first()
  return row?.emailVerificationToken || null
}

export async function registerUser(env, { email, name = null, phone = null, role = null, groupTags = null, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!looksLikeEmail(email)) {
    return fail(ERR.INVALID_INPUT, 'A valid email address is required to register a user.')
  }

  const normalisedEmail = String(email).trim().toLowerCase()

  // Refuse a duplicate outright, which is DIFFERENT from the Agent Builder on purpose.
  //
  // executeAdminRegisterUser completes an existing row — a vCard filling in an account that is
  // already there. That is right for a human at a console who can see whose record they are
  // touching. Over MCP it is wrong: "add this member" silently patching a stranger's profile is
  // not what anyone asked for, and the caller cannot see what changed. So the existence check
  // happens HERE, before anything is written, and the reply says who already holds the address.
  const clash = await env.vegvisr_org
    .prepare('SELECT email, Role, group_tags FROM config WHERE email = ? LIMIT 1')
    .bind(normalisedEmail)
    .first()
  if (clash) {
    return fail(
      ERR.NODE_EXISTS,
      `${normalisedEmail} is already registered (role ${clash.Role || 'unknown'}` +
        `${clash.group_tags ? `, groups ${clash.group_tags}` : ''}). Nothing was changed. ` +
        'Use list_users to look them up; changing an existing account is done in the Agent Builder.',
      { email: normalisedEmail, existingRole: clash.Role || null, existingGroupTags: clash.group_tags || null },
    )
  }
  if (role && !ASSIGNABLE_ROLES.includes(role)) {
    return fail(
      ERR.INVALID_INPUT,
      `role must be one of: ${ASSIGNABLE_ROLES.join(', ')}. Superadmin cannot be assigned through this connection.`,
    )
  }
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }

  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }

  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/admin/register-user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({
        email: normalisedEmail,
        ...(name ? { name: String(name).trim() } : {}),
        ...(phone ? { phone: String(phone).trim() } : {}),
        ...(role ? { role } : {}),
        ...(groupTags ? { group_tags: normaliseGroupTags(groupTags) } : {}),
      }),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[users] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the registration service: ${e.message}`)
  }

  if (!res.ok || data?.success === false) {
    const msg = data?.error || `Registration failed (status ${res.status}).`
    // The executor throws a plain Error for a non-Superadmin caller; surface it as a permission
    // problem rather than an internal one, so the model tells the user what is actually wrong.
    const code = /Superadmin/i.test(msg) ? ERR.FORBIDDEN_GRAPH : ERR.INVALID_INPUT
    return fail(code, msg)
  }

  // Whitelist the fields that come back. The executor does not return the login token, and this
  // makes sure a future change there cannot start leaking one into a model's context.
  return {
    ok: true,
    userId: data.user_id || null,
    email: data.email || null,
    name: data.name ?? null,
    role: data.role || null,
    groupTags: data.group_tags || null,
    created: data.updated !== true,
    loginUrl: 'https://login.vegvisr.org',
    message: data.message || null,
  }
}


/**
 * Group tags in the house style: space-separated #TAGS, uppercase, deduplicated.
 * The same shape metaArea uses on a graph, so one convention covers both.
 */
export function normaliseGroupTags(raw) {
  const tags = String(raw || '')
    .split(/[\s,]+/)
    .map((t) => t.replace(/^#+/, '').trim().toUpperCase())
    .filter(Boolean)
  return tags.length ? [...new Set(tags)].map((t) => `#${t}`).join(' ') : null
}

/**
 * A stored phone number in the form the SMS tools show: "+47 ••••••32". Only the country code
 * (when it is a Norwegian number) and the last two digits survive. Kept here rather than imported
 * from sms-service, which imports this file. The stored value may be "+4798765432", "98765432"
 * or a foreign number, so nothing but the last two digits is ever taken from the subscriber part.
 */
export function maskStoredPhone(raw) {
  const cleaned = String(raw || '').replace(/[\s()-]/g, '')
  const digits = cleaned.replace(/\D/g, '')
  if (digits.length < 4) return '••'
  const norwegian =
    cleaned.startsWith('+47') ||
    digits.startsWith('0047') ||
    (digits.startsWith('47') && digits.length === 10) ||
    (!cleaned.startsWith('+') && digits.length === 8)
  return `${norwegian ? '+47 ' : ''}••••••${digits.slice(-2)}`
}

/**
 * The registered people, for the caller to look up who is already on the platform.
 *
 * Superadmin only — this is other people's contact data, and it lands in a model's context.
 * emailVerificationToken is never selected, so it cannot be returned by accident.
 */
export async function listUsers(env, { actor, groupTag = null, query = null, limit = 100 } = {}) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!actor.isSuperadmin) {
    return fail(ERR.FORBIDDEN_GRAPH, 'Listing the registered users requires the Superadmin role.')
  }

  const lim = Math.min(Math.max(Number.parseInt(limit ?? '', 10) || 100, 1), 500)
  const where = []
  const binds = []

  if (groupTag) {
    const tag = normaliseGroupTags(groupTag)
    if (!tag) return fail(ERR.INVALID_INPUT, 'groupTag must contain at least one tag.')
    // One tag at a time; the column holds "#A #B" so a LIKE on the tag is the membership test.
    where.push('UPPER(COALESCE(group_tags, \'\')) LIKE ?')
    binds.push(`%${tag.split(' ')[0]}%`)
  }
  if (query) {
    where.push('(LOWER(email) LIKE ? OR LOWER(COALESCE(json_extract(data, \'$.profile.name\'), \'\')) LIKE ?)')
    const p = `%${String(query).toLowerCase().trim()}%`
    binds.push(p, p)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const rows = await env.vegvisr_org
    .prepare(`
      SELECT email,
             COALESCE(json_extract(data, '$.profile.name'), display_name, '') AS name,
             Role AS role,
             group_tags,
             phone,
             phone_verified_at
      FROM config
      ${whereSql}
      ORDER BY LOWER(email)
      LIMIT ?
    `)
    .bind(...binds, lim)
    .all()

  const users = (rows.results || []).map((r) => {
    const hasPhone = Boolean(r.phone && String(r.phone).trim())
    return {
      email: r.email,
      name: r.name || null,
      role: r.role || null,
      groupTags: r.group_tags || null,
      // Whether they can receive an SMS code, and the number in MASKED form only: enough to tell
      // which number is on file ("the one ending in 01"), never enough to call or text it. The
      // full number leaves this function in no field (owner's decision 2026-11-19).
      canSignInBySms: hasPhone,
      phoneMasked: hasPhone ? maskStoredPhone(r.phone) : null,
      // Verified = the person completed an SMS code with this number (config.phone_verified_at),
      // or a Superadmin set it. It is what the person-addressed SMS tools and chat groups require.
      phoneVerified: hasPhone && Boolean(r.phone_verified_at),
    }
  })

  return { ok: true, users, count: users.length, limit: lim }
}


/**
 * Change which groups a person belongs to.
 *
 * The write goes through the same agent-worker route registration uses: supplying group_tags for
 * an email that already exists is exactly what its completion path is for, so there is still one
 * writer. What lives here is the add/remove arithmetic — the route can only set a whole string,
 * and "add #IIBA to whatever they already have" is the thing a caller actually asks for.
 *
 * Superadmin only, like listing. Changing someone else's record is not an ordinary user action.
 */
export async function setUserGroups(env, { email, groupTags, mode = 'add', actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!actor.isSuperadmin) {
    return fail(ERR.FORBIDDEN_GRAPH, "Changing someone's groups requires the Superadmin role.")
  }
  if (!looksLikeEmail(email)) return fail(ERR.INVALID_INPUT, 'A valid email address is required.')
  if (!['add', 'replace', 'remove'].includes(mode)) {
    return fail(ERR.INVALID_INPUT, "mode must be 'add', 'replace' or 'remove'.")
  }

  const asked = normaliseGroupTags(groupTags)
  if (!asked) return fail(ERR.INVALID_INPUT, 'groupTags must contain at least one tag.')

  const normalisedEmail = String(email).trim().toLowerCase()
  const row = await env.vegvisr_org
    .prepare('SELECT email, group_tags FROM config WHERE email = ? LIMIT 1')
    .bind(normalisedEmail)
    .first()
  if (!row) {
    return fail(
      ERR.GRAPH_NOT_FOUND,
      `${normalisedEmail} is not registered. Use register_user to create the account — it takes groupTags directly.`,
    )
  }

  const before = row.group_tags || null
  const current = before ? before.split(/\s+/).filter(Boolean) : []
  const wanted = asked.split(' ')

  let next
  if (mode === 'replace') next = wanted
  else if (mode === 'add') next = [...new Set([...current, ...wanted])]
  else next = current.filter((t) => !wanted.includes(t))

  const after = next.length ? next.join(' ') : null

  if (after === before) {
    return { ok: true, email: normalisedEmail, groupTags: after, before, changed: false }
  }

  // The route's completion path treats an empty string as "leave alone", so clearing the last
  // tag has to be done here rather than by sending ''.
  if (after === null) {
    await env.vegvisr_org
      .prepare('UPDATE config SET group_tags = NULL WHERE email = ?')
      .bind(normalisedEmail)
      .run()
    return { ok: true, email: normalisedEmail, groupTags: null, before, changed: true }
  }

  const token = await callerToken(env, actor)
  if (!token) return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }

  const res = await env.AGENT_WORKER.fetch('https://agent-worker/admin/register-user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
    body: JSON.stringify({ email: normalisedEmail, group_tags: after }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.success === false) {
    return fail(ERR.INVALID_INPUT, data?.error || `Could not update groups (status ${res.status}).`)
  }

  return { ok: true, email: normalisedEmail, groupTags: data.group_tags || after, before, changed: true }
}


/**
 * World member roles (2026-11-03) — a World Founder gives members of their OWN World a role such
 * as #NIBI-SEKRETAER, without a Superadmin.
 *
 * No role logic lives here. agent-worker's `executeSetWorldMemberRoles` / `executeListWorldMemberRoles`
 * are the one implementation, and they hold the gate: Superadmin or that World's founder, only
 * tags named <World tag>-<ROLE>, only people who already carry the World tag, never the platform
 * role. This file owns the MCP narrowing only — the caller's own credential, read server-side.
 */
async function worldRoleCall(env, actor, path, payload) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const domain = String(payload.domain || '').trim().toLowerCase()
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return fail(ERR.INVALID_INPUT, 'domain must be a World domain such as "nibi.no".')
  const token = await callerToken(env, actor)
  if (!token) return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  if (!env.AGENT_WORKER?.fetch) return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch(`https://agent-worker${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({ ...payload, domain }),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    return fail(ERR.INTERNAL_ERROR, `Could not reach the role service: ${e.message}`)
  }
  if (!res.ok || data?.success === false) {
    const code = res.status === 403 || /Only a Superadmin or the World Founder/i.test(data?.error || '') ? ERR.FORBIDDEN_GRAPH : ERR.INVALID_INPUT
    return fail(code, data?.error || `The role service refused the request (status ${res.status}).`, { domain })
  }
  return { ok: true, data, domain }
}

export async function listWorldMemberRoles(env, { domain, actor }) {
  const r = await worldRoleCall(env, actor, '/world/member-roles', { domain })
  if (!r.ok) return r
  const d = r.data
  return {
    ok: true,
    domain: r.domain,
    worldTag: d.worldTag || null,
    rolePrefix: d.rolePrefix || null,
    count: Number(d.count) || 0,
    members: (Array.isArray(d.members) ? d.members : []).map((m) => ({
      email: String(m.email || ''),
      name: m.name ? String(m.name) : null,
      roles: Array.isArray(m.roles) ? m.roles.map(String) : [],
    })),
    formerMembersWithRoles: (Array.isArray(d.formerMembersWithRoles) ? d.formerMembersWithRoles : []).map((m) => ({
      email: String(m.email || ''),
      name: m.name ? String(m.name) : null,
      roles: Array.isArray(m.roles) ? m.roles.map(String) : [],
    })),
    message: d.message || null,
  }
}

export async function setWorldMemberRoles(env, { domain, email, roles, mode = 'add', actor }) {
  if (!looksLikeEmail(email)) return fail(ERR.INVALID_INPUT, 'A valid member e-mail is required.')
  const r = await worldRoleCall(env, actor, '/world/member-roles/set', { domain, email, roles: Array.isArray(roles) ? roles : [], mode })
  if (!r.ok) return r
  const d = r.data
  return {
    ok: true,
    domain: r.domain,
    email: String(d.email || email).toLowerCase(),
    changed: !!d.changed,
    verified: d.changed ? d.verified === true : true,
    roles: Array.isArray(d.roles) ? d.roles.map(String) : [],
    rolesBefore: Array.isArray(d.rolesBefore) ? d.rolesBefore.map(String) : [],
    message: d.message || null,
  }
}

/**
 * Update contact info — phone, address, street, postal code, place, city, country, name — for
 * someone who is ALREADY registered.
 *
 * register_user refuses an email that already exists (users-service.js:59-65, deliberately —
 * silently patching a stranger's profile over MCP would be worse than refusing). That left no
 * way to update anyone's contact details once they had an account, which is exactly what a
 * Superadmin needs to do routinely ("add her phone number", "she moved, update the address").
 * Same split as setUserGroups above: a sibling tool for the existing-account case, rather than
 * changing register_user's refuse-on-clash behaviour.
 *
 * The write goes through the same agent-worker route register_user uses — admin/register-user
 * already merges supplied fields into an existing row and leaves role/group_tags alone when
 * they are not sent. This function's own job is just the MCP-specific narrowing: the Superadmin
 * gate, the caller's own credential, and refusing up front when the account does not exist yet
 * (so the tool's name stays honest — it never creates an account as a side effect).
 */
export async function updateUserProfile(env, { email, phone, address, street, postalCode, place, city, country, name, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!actor.isSuperadmin) {
    return fail(ERR.FORBIDDEN_GRAPH, "Updating someone's contact info requires the Superadmin role.")
  }
  if (!looksLikeEmail(email)) return fail(ERR.INVALID_INPUT, 'A valid email address is required.')

  const normalisedEmail = String(email).trim().toLowerCase()
  const row = await env.vegvisr_org
    .prepare('SELECT email FROM config WHERE email = ? LIMIT 1')
    .bind(normalisedEmail)
    .first()
  if (!row) {
    return fail(
      ERR.GRAPH_NOT_FOUND,
      `${normalisedEmail} is not registered. Use register_user to create the account first — it takes the same contact fields.`,
    )
  }

  const fields = { phone, address, street, postal_code: postalCode, place, city, country, name }
  const supplied = Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== ''),
  )
  if (Object.keys(supplied).length === 0) {
    return fail(ERR.INVALID_INPUT, 'Supply at least one field to update (phone, address, street, postal_code, place, city, country, or name).')
  }

  const token = await callerToken(env, actor)
  if (!token) return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }

  // Never forwards role or group_tags — this tool only ever touches the fields named above.
  const res = await env.AGENT_WORKER.fetch('https://agent-worker/admin/register-user', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
    body: JSON.stringify({ email: normalisedEmail, ...supplied }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.success === false) {
    return fail(ERR.INVALID_INPUT, data?.error || `Could not update the profile (status ${res.status}).`)
  }

  return {
    ok: true,
    email: data.email || normalisedEmail,
    name: data.name ?? null,
    phone: data.phone ?? null,
    address: data.address ?? null,
    street: data.street ?? null,
    postalCode: data.postal_code ?? null,
    place: data.place ?? null,
    city: data.city ?? null,
    country: data.country ?? null,
    changed: true,
  }
}


/**
 * Change a registered person's role.
 *
 * Separate from registration because admin_register_user deliberately does NOT re-rank an
 * existing account — completing a profile must not change what someone may do. That left no way
 * to change a role at all, which is how a role passed to registration came back "success" with
 * the ranking untouched (2026-09-28).
 *
 * Two ceilings, both about not letting an assistant restructure who runs the platform:
 * Superadmin cannot be granted, and a current Superadmin cannot be changed — a model that could
 * demote one could lock the owner out. Both are enforced again in agent-worker; this is the
 * friendly half, so the refusal reads well instead of arriving as a 400.
 */
export async function setUserRole(env, { email, role, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!actor.isSuperadmin) {
    return fail(ERR.FORBIDDEN_GRAPH, "Changing someone's role requires the Superadmin role.")
  }
  if (!looksLikeEmail(email)) return fail(ERR.INVALID_INPUT, 'A valid email address is required.')
  if (!ASSIGNABLE_ROLES.includes(role)) {
    return fail(ERR.INVALID_INPUT, `role must be one of: ${ASSIGNABLE_ROLES.join(', ')}. Superadmin cannot be granted through this connection.`)
  }
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }

  const normalisedEmail = String(email).trim().toLowerCase()
  const token = await callerToken(env, actor)
  if (!token) return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')

  const res = await env.AGENT_WORKER.fetch('https://agent-worker/admin/set-user-role', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
    body: JSON.stringify({ email: normalisedEmail, role }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data?.success === false) {
    const msg = data?.error || `Could not change the role (status ${res.status}).`
    const code = /Superadmin|not registered/i.test(msg) ? ERR.FORBIDDEN_GRAPH : ERR.INVALID_INPUT
    return fail(code, msg)
  }

  return {
    ok: true,
    email: data.email || normalisedEmail,
    role: data.role || role,
    previousRole: data.previousRole ?? null,
    changed: data.changed === true,
  }
}

/**
 * The caller's OWN ContactHub address book — list (optionally by label) or search.
 *
 * The table is a per-user drizzle table that agent-worker already knows how to find
 * (resolveContactTableIds), so this goes through its /contacts/* doors with the caller's own
 * token rather than re-deriving the lookup here. Whose book is read is decided there, from the
 * token — nothing in the arguments can point it at someone else's.
 *
 * Whitelisted on the way back, like registerUser: a future field on the agent-worker side (notes,
 * history) must not start flowing into a model's context because it was added there.
 */
async function contactsCall(env, actor, path, payload) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch(`https://agent-worker${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify(payload),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[contacts] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the contacts service: ${e.message}`)
  }
  if (res.status === 404) {
    return fail(ERR.INVALID_INPUT, `You have no ContactHub contacts table yet. ${data?.error || ''}`.trim())
  }
  if (!res.ok || data?.success === false) {
    return fail(ERR.INVALID_INPUT, data?.error || `Contacts request failed (status ${res.status}).`)
  }
  const str = (v) => (v == null || v === '' ? null : String(v))
  const strs = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : [])
  const contacts = (Array.isArray(data.contacts) ? data.contacts : []).map((c) => ({
    id: String(c.id ?? ''),
    name: str(c.name),
    emails: strs(c.emails),
    phones: strs(c.phones),
    labels: strs(c.labels),
    organization: str(c.organization),
    address: c.address
      ? { street: str(c.address.street), postalCode: str(c.address.postalCode), city: str(c.address.city), country: str(c.address.country) }
      : null,
    // When the contact was written to the address book (2026-12-03) — a bulk import shows the import date.
    createdAt: str(c.createdAt),
  }))
  // A window can hold no rows; its total is then 0, not the page length.
  const total = data.total != null && !isNaN(Number(data.total)) ? Number(data.total) : contacts.length
  return { ok: true, count: contacts.length, total, ...(data.world ? { world: String(data.world) } : {}), contacts }
}

export function listContacts(env, { actor, world = null, label = null, limit = 50, offset = 0, createdFrom = null, createdTo = null }) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200)
  const day = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim())
  for (const v of [day(createdFrom), day(createdTo)]) {
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return Promise.resolve(fail(ERR.INVALID_INPUT, `"${v}" is not a date. Use YYYY-MM-DD.`))
  }
  const w = world == null ? '' : String(world).trim().toLowerCase()
  return contactsCall(env, actor, '/contacts/list', {
    ...(w ? { world: w } : {}),
    ...(label ? { label: String(label).trim() } : {}),
    ...(day(createdFrom) ? { createdFrom: day(createdFrom) } : {}),
    ...(day(createdTo) ? { createdTo: day(createdTo) } : {}),
    limit: n,
    offset: Math.max(Number(offset) || 0, 0),
  })
}

export function searchContacts(env, { actor, world = null, query, limit = 20 }) {
  if (!String(query || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'query is required.'))
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200)
  const w = world == null ? '' : String(world).trim().toLowerCase()
  return contactsCall(env, actor, '/contacts/search', {
    ...(w ? { world: w } : {}),
    query: String(query).trim(),
    limit: n,
  })
}

/**
 * Add one person to the caller's OWN ContactHub address book, through agent-worker's
 * /contacts/create — the same executor the Agent-Builder chat uses, which also refuses a
 * duplicate (same e-mail, or same phone by its last 8 digits) instead of writing a second row.
 */
export async function createContact(env, { actor, world = null, name, email, phone, labels, organization, notes }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const clean = (v) => (v == null ? '' : String(v).trim())
  if (!clean(name) || !clean(email) || !clean(phone)) {
    return fail(ERR.INVALID_INPUT, 'name, email and phone are all required. Nothing was created.')
  }
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }
  const labelList = Array.isArray(labels) ? labels : clean(labels) ? clean(labels).split(',') : []
  const w = clean(world).toLowerCase()
  const payload = {
    ...(w ? { world: w } : {}),
    name: clean(name),
    email: clean(email),
    phone: clean(phone),
    // ContactHub labels are stored without '#', exactly as list_contacts filters on them.
    labels: labelList.map((l) => clean(l).replace(/^#/, '')).filter(Boolean).join(',') || undefined,
    company: clean(organization) || undefined,
    notes: clean(notes) || undefined,
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/contacts/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify(payload),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[contacts] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the contacts service: ${e.message}`)
  }
  if (res.status === 409) {
    return fail(ERR.INVALID_INPUT, data?.message || 'A contact with this e-mail or phone already exists.', {
      duplicate: true, existingContactId: data?.contactId ? String(data.contactId) : null,
    })
  }
  if (res.status === 404) {
    return fail(ERR.INVALID_INPUT, `You have no ContactHub contacts table yet. ${data?.error || ''}`.trim())
  }
  if (!res.ok || data?.success === false) {
    return fail(ERR.INVALID_INPUT, data?.error || data?.message || `Creating the contact failed (status ${res.status}).`)
  }
  return {
    ok: true,
    ...(data.world ? { world: String(data.world) } : {}),
    contactId: String(data.contactId || ''),
    name: payload.name,
    email: payload.email,
    phone: payload.phone,
    labels: payload.labels ? payload.labels.split(',') : [],
  }
}

/**
 * Add, remove, set, rename, or globally delete ContactHub labels on the caller's OWN contacts
 * (personal Drizzle table or their World's contacts database) through agent-worker's
 * /contacts/labels door.
 */
export async function updateContactLabels(env, { actor, world = null, action, contactId = null, contactIds = null, label = null, labels = null, fromLabel = null, toLabel = null }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const clean = (v) => (v == null ? '' : String(v).trim())
  const act = clean(action).toLowerCase()
  if (!['add', 'remove', 'set', 'rename', 'delete'].includes(act)) {
    return fail(ERR.INVALID_INPUT, 'action must be one of: add, remove, set, rename, delete.')
  }
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }
  const w = clean(world).toLowerCase()
  const payload = {
    action: act,
    ...(w ? { world: w } : {}),
    ...(clean(contactId) ? { contactId: clean(contactId) } : {}),
    ...(Array.isArray(contactIds) && contactIds.length ? { contactIds: contactIds.map(clean).filter(Boolean) } : {}),
    ...(clean(label) ? { label: clean(label) } : {}),
    ...(Array.isArray(labels) ? { labels: labels.map(clean).filter(Boolean) } : typeof labels === 'string' ? { labels: clean(labels) } : {}),
    ...(clean(fromLabel) ? { fromLabel: clean(fromLabel) } : {}),
    ...(clean(toLabel) ? { toLabel: clean(toLabel) } : {}),
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/contacts/labels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify(payload),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[contacts] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the contacts service: ${e.message}`)
  }
  if (res.status === 403) {
    return fail(ERR.FORBIDDEN_GRAPH, data?.error || 'You do not have access to modify labels in this ContactHub.')
  }
  if (res.status === 404) {
    return fail(ERR.INVALID_INPUT, data?.error || 'Contact or ContactHub table not found.')
  }
  if (!res.ok || data?.success === false) {
    return fail(ERR.INVALID_INPUT, data?.error || data?.message || `Updating contact labels failed (status ${res.status}).`)
  }
  return {
    ok: true,
    ...(data.world ? { world: String(data.world) } : {}),
    action: String(data.action || act),
    matched: Number(data.matched || 0),
    updated: Number(data.updated || 0),
    ...(Array.isArray(data.labels) ? { labels: data.labels.map(String) } : {}),
    ...(data.fromLabel ? { fromLabel: String(data.fromLabel) } : {}),
    ...(data.toLabel ? { toLabel: String(data.toLabel) } : {}),
    ...(data.label ? { label: String(data.label) } : {}),
    ...(data.contact ? {
      contact: {
        id: String(data.contact.id || ''),
        name: data.contact.name ? String(data.contact.name) : null,
        labels: Array.isArray(data.contact.labels) ? data.contact.labels.map(String) : [],
      },
    } : {}),
  }
}

/**
 * ContactHub meeting reports → Enkel endring CMS, through agent-worker's /contacts/report/* doors
 * — the one implementation, which mirrors the Contacts app's "Save report fields" / "Send rapport".
 * Whose book is used, and whether the caller is on the CMS allowlist, is decided there from the
 * caller's own token. The reply is passed back as-is: it carries only the report fields, the
 * matched samtale and the outcome, never other contact data.
 */
async function reportCall(env, actor, path, payload) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch(`https://agent-worker${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify(payload),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[contacts/report] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the contacts service: ${e.message}`)
  }
  if (res.status === 403) return fail(ERR.FORBIDDEN_GRAPH, data?.error || 'Not allowed.')
  // preview answers success:false + ready:false when a field is missing — that is a result, not a failure.
  if (!res.ok || (data?.success === false && data?.ready === undefined)) {
    return fail(ERR.INVALID_INPUT, data?.error || `Report request failed (status ${res.status}).`)
  }
  const { success: _s, ...rest } = data || {}
  return { ok: true, ...rest }
}

export function setMeetingReport(env, { actor, contactId, meetingQuality, meetingDate, criticalNote }) {
  if (!String(contactId || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'contactId is required.'))
  return reportCall(env, actor, '/contacts/report/set', { contactId: String(contactId).trim(), meetingQuality, meetingDate, criticalNote })
}

export function previewMeetingReport(env, { actor, contactId }) {
  if (!String(contactId || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'contactId is required.'))
  return reportCall(env, actor, '/contacts/report/preview', { contactId: String(contactId).trim() })
}

export function sendMeetingReport(env, { actor, contactId, coachingId }) {
  if (!String(contactId || '').trim() || !coachingId) {
    return Promise.resolve(fail(ERR.INVALID_INPUT, 'contactId and coachingId are both required. Nothing was sent.'))
  }
  return reportCall(env, actor, '/contacts/report/send', { contactId: String(contactId).trim(), coachingId: Number(coachingId) })
}

/**
 * A contact's interaction history, the recordings among it, and server-side transcription of one,
 * through agent-worker's /contacts/logs, /contacts/recordings and /contacts/transcribe doors — the
 * same executors the Agent-Builder chat uses. Whose tables are read or written is decided there
 * from the caller's own token.
 */
async function contactHistoryCall(env, actor, path, payload) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account. Sign in at vegvisr.org once, then try again.')
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch(`https://agent-worker${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify(payload),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error(`[contacts${path}] agent-worker unreachable:`, e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the contacts service: ${e.message}`)
  }
  if (res.status === 404) return fail(ERR.INVALID_INPUT, data?.error || 'Not found.')
  if (!res.ok || data?.success === false) {
    return fail(res.status === 400 ? ERR.INVALID_INPUT : ERR.INTERNAL_ERROR, data?.error || `Request failed (status ${res.status}).`)
  }
  const { success: _s, ...rest } = data || {}
  return { ok: true, ...rest }
}

export function getContactLogs(env, { actor, contactId, limit }) {
  if (!String(contactId || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'contactId is required.'))
  return contactHistoryCall(env, actor, '/contacts/logs', { contactId: String(contactId).trim(), limit })
}

/** Save a note on one contact — a contact_log row of type 'Note', what the Contacts app's Note button writes. */
export function addContactNote(env, { actor, contactId, note }) {
  if (!String(contactId || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'contactId is required. Nothing was saved.'))
  if (!String(note || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'note is required. Nothing was saved.'))
  return contactHistoryCall(env, actor, '/contacts/notes/add', { contactId: String(contactId).trim(), note: String(note) })
}

export function listRecordings(env, { actor, query, limit, portfolioOnly }) {
  // portfolioOnly: the caller holds no contacts:read — agent-worker reads no ContactHub table.
  return contactHistoryCall(env, actor, '/contacts/recordings', { query, limit, ...(portfolioOnly ? { portfolioOnly: true } : {}) })
}

/**
 * Copy an audio file from an https URL into the caller's own audio portfolio, through
 * agent-worker's /contacts/recordings/import door (the upload_portfolio_recording executor).
 * The URL is only checked for shape here; the fetch, the 80 MB cap and the storing are there.
 */
export async function importRecordingFromUrl(env, { actor, url, name, tags }) {
  const u = String(url || '').trim()
  if (!/^https:\/\/\S+$/i.test(u)) {
    return fail(ERR.INVALID_INPUT, 'url must be an https URL of an audio file. Nothing was imported.')
  }
  const payload = { url: u }
  if (String(name || '').trim()) payload.name = String(name).trim()
  if (Array.isArray(tags) && tags.length) payload.tags = tags.map((t) => String(t))
  const r = await contactHistoryCall(env, actor, '/contacts/recordings/import', payload)
  // An agent-worker from before 2026-11-15 has no such door and answers a bare 404.
  if (!r.ok && r.message === 'Not found.') {
    return fail(ERR.INTERNAL_ERROR, 'Importing a recording from a URL is not available yet: agent-worker has to be deployed with the /contacts/recordings/import door. Nothing was imported.')
  }
  return r
}

/**
 * Copy an audio file from the caller's connected Dropbox into their audio portfolio, through
 * agent-worker's /contacts/recordings/import-dropbox door.
 */
export async function importRecordingFromDropbox(env, { actor, path, name, tags }) {
  const p = String(path || '').trim()
  if (!p) {
    return fail(ERR.INVALID_INPUT, 'path is required: the Dropbox file id ("id:…") or path ("/Folder/file.m4a"). Nothing was imported.')
  }
  const payload = { path: p }
  if (String(name || '').trim()) payload.name = String(name).trim()
  if (Array.isArray(tags) && tags.length) payload.tags = tags.map((t) => String(t))
  const r = await contactHistoryCall(env, actor, '/contacts/recordings/import-dropbox', payload)
  if (!r.ok && r.message === 'Not found.') {
    return fail(ERR.INTERNAL_ERROR, 'Importing a recording from Dropbox is not available yet: agent-worker has to be deployed with the /contacts/recordings/import-dropbox door. Nothing was imported.')
  }
  return r
}

export function transcribeContactRecording(env, { actor, recordingId, graphId, language, portfolioOnly, engine, world }) {
  if (!String(recordingId || '').trim()) return Promise.resolve(fail(ERR.INVALID_INPUT, 'recordingId is required.'))
  // requireUserKey (2026-12-02): transcription is paid with the caller's own OpenAI key, never the platform's.
  // portfolioOnly (2026-12-05): no contacts:read — agent-worker reads no interaction, writes no note.
  // engine (2026-12-06): 'cloudflare' = Whisper on Workers AI, paid by the platform; the key rule above applies to OpenAI only.
  return contactHistoryCall(env, actor, '/contacts/transcribe', { recordingId: String(recordingId).trim(), graphId, language, requireUserKey: true, ...(portfolioOnly ? { portfolioOnly: true } : {}), ...(engine === 'cloudflare' || engine === 'gpt-transcribe' || engine === 'azure-eu-transcribe' ? { engine } : {}), ...(world ? { world: String(world).trim().toLowerCase() } : {}) })
}
