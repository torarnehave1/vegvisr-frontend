/**
 * Access in vegr.ai's chat, by KEY (architect, 2026-12-02 — replaces the grant + on/off switch model of
 * 2026-12-01): a user may use a provider when a key for that provider exists under that user —
 *   - a USER key, saved by the user under "My keys", or
 *   - an ADMIN key, saved for the user by a Superadmin in Access (display_name 'assigned:<admin>').
 * No key, no access. The platform's own keys never pay for vegr.ai's chat any more, and there is no
 * switch. Every save and delete of a key is written to api_key_events, so who gave whom a key, and
 * when, can be traced. provider_access now only carries an optional daily limit per user/provider.
 *
 * History (2026-12-01): grants per provider, paid by 'platform' or 'assigned', enforced by a switch.
 *
 * Added 2026-12-01 (slice 1 of the vegr.ai Access panel). The architect's decisions:
 *   - grants are per PROVIDER, not per model;
 *   - each grant is paid either by the platform's own key ('platform') or by a key the Superadmin
 *     enters for that user ('assigned', stored encrypted in user_api_keys under that user);
 *   - a user with no grant will get no chat access — but that check lives in agent-worker and is
 *     NOT switched on in slice 1. This file only stores and lists grants.
 *
 * Only a Superadmin (config.Role = 'Superadmin', found from the X-API-Token session token) may read
 * or change grants. A Superadmin is treated like every other user (architect, 2026-12-01): no grant,
 * no access. Only managing grants (this panel) needs the Superadmin role.
 *
 * The decrypted key never leaves this worker through these routes: the panel can write, replace and
 * delete a key, and sees only when it was saved and last used.
 */
import { storeUserApiKey, deleteUserApiKey, getUserApiKey } from './utils/secretsManager.js'

// The providers the Access panel grants. `google` is the user_api_keys name for Gemini. Kimi runs on
// Cloudflare's model catalog (env.AI) with no key of its own, so it can only be 'platform'.
// Perplexity added 2026-12-01 when the panel replaced the dashboard's key section (it had a Perplexity key option).
export const ACCESS_PROVIDERS = ['anthropic', 'openai', 'grok', 'google', 'perplexity', 'kimi', 'azure']
export const KEY_PROVIDERS = ACCESS_PROVIDERS.filter((p) => p !== 'kimi')
const KEYLESS = new Set(['kimi'])
// Providers whose decrypted key /access/check returns (binding only): the caller makes the API call itself.
export const KEY_OVER_BINDING = new Set(['anthropic', 'openai', 'azure', 'azure-endpoint'])
const ASSIGNED_PREFIX = 'assigned:'

// Dedicated Claude (Anthropic) pool for Bioenergetic Analysis Animator (#NIBI, #IIBA, #EFBAP).
// Stored encrypted under synthetic user_id '__pool:ba' in user_api_keys, with default daily limit
// in access_settings. Never exposed to browsers; only used via /access/check for tagged members.
export const BA_TAGS = ['#NIBI', '#IIBA', '#EFBAP']
const BA_TAG_SET = new Set(BA_TAGS)
const BA_POOL_USER_ID = '__pool:ba'
const BA_POOL_LIMIT_KEY = 'ba_pool_daily_limit_usd'
const DEFAULT_BA_DAILY_LIMIT_USD = 2

export function parseGroupTags(raw) {
  const s = String(raw || '').trim()
  if (!s) return []
  const parts = s.split(/[\s,;]+/)
  const out = []
  const seen = new Set()
  for (let p of parts) {
    p = p.trim().toUpperCase()
    if (!p) continue
    if (!p.startsWith('#')) p = '#' + p
    if (!seen.has(p)) {
      seen.add(p)
      out.push(p)
    }
  }
  return out
}

export function hasBaTag(groupTags) {
  const list = Array.isArray(groupTags) ? groupTags : parseGroupTags(groupTags)
  return list.some((t) => BA_TAG_SET.has(t))
}

async function userProfile(env, userId) {
  const row = await env.DB
    .prepare('SELECT email, Role, group_tags FROM config WHERE user_id = ?1 LIMIT 1')
    .bind(userId)
    .first()
  const groupTags = parseGroupTags(row?.group_tags)
  const role = row?.Role || null
  const roleLower = String(role || '').toLowerCase()
  return {
    email: row?.email || null,
    role,
    isSuperadmin: roleLower === 'superadmin',
    isAdmin: roleLower === 'admin' || roleLower === 'superadmin',
    groupTags,
    isBaMember: hasBaTag(groupTags),
  }
}

export async function getBaPoolStatus(env) {
  await ensureSchema(env)
  const [keyRowData, limitRow] = await Promise.all([
    env.DB.prepare(
      'SELECT display_name, updated_at, last_used FROM user_api_keys WHERE user_id = ?1 AND provider = ?2 AND enabled = 1 LIMIT 1',
    ).bind(BA_POOL_USER_ID, 'anthropic').first(),
    env.DB.prepare('SELECT value, updated_by, updated_at FROM access_settings WHERE key = ?1 LIMIT 1')
      .bind(BA_POOL_LIMIT_KEY).first(),
  ])
  const parsedLimit = limitRow?.value != null ? Number(limitRow.value) : DEFAULT_BA_DAILY_LIMIT_USD
  const dailyLimitUsd = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : DEFAULT_BA_DAILY_LIMIT_USD
  const setBy = keyRowData?.display_name && String(keyRowData.display_name).startsWith(ASSIGNED_PREFIX)
    ? String(keyRowData.display_name).slice(ASSIGNED_PREFIX.length)
    : (limitRow?.updated_by || null)
  return {
    configured: Boolean(keyRowData),
    provider: 'anthropic',
    tags: BA_TAGS,
    dailyLimitUsd,
    setBy,
    updatedAt: keyRowData?.updated_at || limitRow?.updated_at || null,
    lastUsed: keyRowData?.last_used || null,
  }
}

/** PUT /admin/ba-pool { apiKey?, dailyLimitUsd? } — Superadmin sets/rotates BA Claude key and/or daily limit. */
export async function putBaPool(env, admin, body) {
  await ensureSchema(env)
  const actor = admin.email || admin.userId
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
  const hasLimit = body.dailyLimitUsd !== undefined && body.dailyLimitUsd !== null && body.dailyLimitUsd !== ''
  if (!apiKey && !hasLimit) {
    return { status: 400, body: { error: 'Provide apiKey and/or dailyLimitUsd' } }
  }
  if (hasLimit) {
    const limit = Number(body.dailyLimitUsd)
    if (!Number.isFinite(limit) || limit < 0 || limit > 1000) {
      return { status: 400, body: { error: 'dailyLimitUsd must be a number from 0 to 1000' } }
    }
    await env.DB.prepare(`
      INSERT INTO access_settings (key, value, updated_by, updated_at)
      VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`)
      .bind(BA_POOL_LIMIT_KEY, String(limit), actor)
      .run()
  }
  if (apiKey) {
    await storeUserApiKey(env, BA_POOL_USER_ID, 'anthropic', apiKey, {
      keyName: `BA Animator Claude key (${BA_TAGS.join(' ')})`,
      displayName: `${ASSIGNED_PREFIX}${actor}`,
    })
    await logKeyEvent(env, BA_POOL_USER_ID, 'anthropic', 'ba_pool_saved', actor)
  }
  return { status: 200, body: { success: true, baPool: await getBaPoolStatus(env) } }
}

/** DELETE /admin/ba-pool — Superadmin removes the BA group Claude key. */
export async function deleteBaPool(env, admin) {
  await ensureSchema(env)
  const actor = admin.email || admin.userId
  await deleteUserApiKey(env, BA_POOL_USER_ID, 'anthropic')
  await logKeyEvent(env, BA_POOL_USER_ID, 'anthropic', 'ba_pool_removed', actor)
  return { status: 200, body: { success: true, baPool: await getBaPoolStatus(env) } }
}

let schemaReady = false
async function ensureSchema(env) {
  if (schemaReady) return
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS provider_access (
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      allowed INTEGER NOT NULL DEFAULT 1,
      key_source TEXT NOT NULL DEFAULT 'platform',
      daily_limit_usd REAL,
      granted_by TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, provider)
    )`).run()
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS access_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_by TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).run()
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS api_key_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT,
      at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).run()
  schemaReady = true
}

/**
 * Record a key change. action: 'user_saved' | 'user_deleted' | 'admin_assigned' | 'admin_removed'.
 * actor: the e-mail (or user id) of whoever made the change. Never throws: a failed log line must
 * not undo a saved key, but it is logged to the console.
 */
export async function logKeyEvent(env, userId, provider, action, actor) {
  try {
    await ensureSchema(env)
    await env.DB.prepare('INSERT INTO api_key_events (user_id, provider, action, actor) VALUES (?1, ?2, ?3, ?4)')
      .bind(userId, String(provider).toLowerCase(), action, actor || null).run()
  } catch (e) {
    console.error('[access] key event not logged', action, provider, e?.message || e)
  }
}

/** The e-mail for a user id, for the event log. */
export async function emailOf(env, userId) {
  const row = await env.DB.prepare('SELECT email FROM config WHERE user_id = ?1 LIMIT 1').bind(userId).first()
  return row?.email || userId
}

// Gemini keys are saved as 'google'; gemini-worker also reads 'gemini'.
const KEY_NAMES = { google: ['google', 'gemini'] }
const keyNamesOf = (provider) => KEY_NAMES[provider] || [provider]

/** The user's key row for a provider (any of its stored names), or null. */
async function keyRow(env, userId, provider) {
  for (const name of keyNamesOf(provider)) {
    const row = await env.DB.prepare(
      'SELECT provider, display_name FROM user_api_keys WHERE user_id = ?1 AND provider = ?2 AND enabled = 1 LIMIT 1',
    ).bind(userId, name).first()
    if (row) return row
  }
  return null
}

/**
 * GET /access/check?userId=&provider= — SERVICE BINDING ONLY (agent-worker, before each call).
 * granted = a key for this provider exists under this user (user key or admin key). For Anthropic the
 * key is returned decrypted, because agent-worker calls Anthropic itself. For OpenAI too (2026-12-05):
 * openai-worker asks here instead of decrypting with its own copy of the master key, which differed
 * from this worker's — every user key failed to decrypt there and the platform key paid in silence.
 * The remaining providers' workers still decrypt the user's key themselves from the userId. Kimi has
 * no key, so it is never granted.
 * `enforced` is always true: kept so an agent-worker from before 2026-12-02 reads this answer right.
 */
export async function checkAccess(env, userId, provider) {
  await ensureSchema(env)
  const g = await env.DB.prepare(
    'SELECT daily_limit_usd FROM provider_access WHERE user_id = ?1 AND provider = ?2 LIMIT 1',
  ).bind(userId, provider).first()
  const row = KEYLESS.has(provider) ? null : await keyRow(env, userId, provider)
  if (row) {
    const out = {
      enforced: true,
      granted: true,
      source: isAssigned(row.display_name) ? 'admin' : 'user',
      keySource: 'assigned',
      dailyLimitUsd: g && g.daily_limit_usd != null ? g.daily_limit_usd : null,
      apiKey: null,
      keyMissing: false,
    }
    if (KEY_OVER_BINDING.has(provider)) {
      try {
        out.apiKey = await getUserApiKey(env, userId, row.provider)
      } catch {
        out.keyMissing = true
      }
    }
    return out
  }

  // Dedicated BA group Claude key fallback for #NIBI, #IIBA, #EFBAP members without their own key.
  if (provider === 'anthropic') {
    const [profile, baPool] = await Promise.all([userProfile(env, userId), getBaPoolStatus(env)])
    if (profile.isBaMember && baPool.configured) {
      const out = {
        enforced: true,
        granted: true,
        source: 'ba_group',
        keySource: 'ba_pool',
        dailyLimitUsd: g && g.daily_limit_usd != null ? g.daily_limit_usd : baPool.dailyLimitUsd,
        apiKey: null,
        keyMissing: false,
      }
      try {
        out.apiKey = await getUserApiKey(env, BA_POOL_USER_ID, 'anthropic')
      } catch {
        out.keyMissing = true
      }
      return out
    }
  }

  return {
    enforced: true,
    granted: false,
    source: null,
    keySource: null,
    dailyLimitUsd: g && g.daily_limit_usd != null ? g.daily_limit_usd : null,
    apiKey: null,
    keyMissing: false,
  }
}

/** The Superadmin behind X-API-Token, or a ready error response. */
export async function resolveSuperadmin(request, env, jsonResponse) {
  const token = (request.headers.get('X-API-Token') || '').trim()
  if (!token) return { ok: false, response: jsonResponse({ error: 'Not logged in: X-API-Token header is required' }, 401) }
  const row = await env.DB
    .prepare('SELECT user_id, email, Role FROM config WHERE emailVerificationToken = ?1 LIMIT 1')
    .bind(token)
    .first()
  if (!row || !row.user_id) return { ok: false, response: jsonResponse({ error: 'Invalid or expired session token' }, 401) }
  if (String(row.Role || '').toLowerCase() !== 'superadmin') {
    return { ok: false, response: jsonResponse({ error: 'Only a Superadmin may manage access.' }, 403) }
  }
  return { ok: true, userId: row.user_id, email: row.email }
}

const isAssigned = (displayName) => String(displayName || '').startsWith(ASSIGNED_PREFIX)
export const hideAssigned = (keys) => keys.filter((k) => !isAssigned(k.displayName))

/** GET /admin/access — every user, every grant, and every assigned key's dates (never the key). */
export async function listAccess(env) {
  await ensureSchema(env)
  const [users, grants, keys, events, baPool] = await Promise.all([
    env.DB.prepare(`SELECT user_id, email, display_name, Role, group_tags FROM config
                    WHERE user_id IS NOT NULL AND email IS NOT NULL ORDER BY lower(email)`).all(),
    env.DB.prepare(`SELECT user_id, provider, allowed, key_source, daily_limit_usd, granted_by, updated_at
                    FROM provider_access`).all(),
    env.DB.prepare(`SELECT user_id, provider, display_name, updated_at, last_used FROM user_api_keys
                    WHERE provider IN ('anthropic','openai','grok','google','perplexity','azure')`).all(),
    env.DB.prepare(`SELECT e.user_id, c.email, e.provider, e.action, e.actor, e.at FROM api_key_events e
                    LEFT JOIN config c ON c.user_id = e.user_id ORDER BY e.id DESC LIMIT 200`).all(),
    getBaPoolStatus(env),
  ])
  return {
    providers: ACCESS_PROVIDERS,
    baPool,
    users: (users.results || []).map((u) => ({
      userId: u.user_id, email: u.email, name: u.display_name || null, role: u.Role || null,
      groupTags: parseGroupTags(u.group_tags),
    })),
    grants: (grants.results || []).map((g) => ({
      userId: g.user_id, provider: g.provider, allowed: Boolean(g.allowed), keySource: g.key_source,
      dailyLimitUsd: g.daily_limit_usd, grantedBy: g.granted_by, updatedAt: g.updated_at,
    })),
    // Both kinds of key: one the Superadmin assigned, and one the user saved themselves (UserDashboard).
    keys: (keys.results || []).map((k) => ({
      userId: k.user_id, provider: k.provider, assigned: isAssigned(k.display_name),
      assignedBy: isAssigned(k.display_name) ? String(k.display_name).slice(ASSIGNED_PREFIX.length) : null,
      updatedAt: k.updated_at, lastUsed: k.last_used,
    })),
    // Who saved or deleted which key, newest first (traceability, 2026-12-02).
    events: (events.results || []).map((e) => ({
      userId: e.user_id, email: e.email || null, provider: e.provider, action: e.action, actor: e.actor, at: e.at,
    })),
  }
}

async function userExists(env, userId) {
  const row = await env.DB.prepare('SELECT user_id FROM config WHERE user_id = ?1 LIMIT 1').bind(userId).first()
  return Boolean(row)
}

/** PUT /admin/access { userId, provider, dailyLimitUsd } — the optional daily limit for one user/provider. */
export async function putAccess(env, admin, body) {
  await ensureSchema(env)
  const userId = String(body.userId || '').trim()
  const provider = String(body.provider || '').trim().toLowerCase()
  if (!userId) return { status: 400, body: { error: 'userId is required' } }
  if (!ACCESS_PROVIDERS.includes(provider)) {
    return { status: 400, body: { error: `provider must be one of: ${ACCESS_PROVIDERS.join(', ')}` } }
  }
  if (!(await userExists(env, userId))) return { status: 404, body: { error: `No user with id ${userId}` } }
  let limit = null
  if (body.dailyLimitUsd !== undefined && body.dailyLimitUsd !== null && body.dailyLimitUsd !== '') {
    limit = Number(body.dailyLimitUsd)
    if (!Number.isFinite(limit) || limit < 0 || limit > 1000) {
      return { status: 400, body: { error: 'dailyLimitUsd must be a number from 0 to 1000' } }
    }
  }
  await env.DB.prepare(`
    INSERT INTO provider_access (user_id, provider, allowed, key_source, daily_limit_usd, granted_by)
    VALUES (?1, ?2, 1, 'key', ?3, ?4)
    ON CONFLICT(user_id, provider) DO UPDATE SET
      daily_limit_usd = excluded.daily_limit_usd, granted_by = excluded.granted_by, updated_at = CURRENT_TIMESTAMP`)
    .bind(userId, provider, limit, admin.email || admin.userId)
    .run()
  return { status: 200, body: { success: true, userId, provider, dailyLimitUsd: limit } }
}

/** PUT /admin/user-api-keys — the Superadmin saves (or replaces) a key for another user. */
export async function putAssignedKey(env, admin, body) {
  const userId = String(body.userId || '').trim()
  const provider = String(body.provider || '').trim().toLowerCase()
  const apiKey = String(body.apiKey || '').trim()
  if (!userId || !apiKey) return { status: 400, body: { error: 'userId and apiKey are required' } }
  if (!ACCESS_PROVIDERS.includes(provider) || KEYLESS.has(provider)) {
    return { status: 400, body: { error: `provider must be one of: ${KEY_PROVIDERS.join(', ')}` } }
  }
  if (!(await userExists(env, userId))) return { status: 404, body: { error: `No user with id ${userId}` } }
  await storeUserApiKey(env, userId, provider, apiKey, {
    keyName: `${provider} key assigned by ${admin.email || admin.userId}`,
    displayName: `${ASSIGNED_PREFIX}${admin.email || admin.userId}`,
  })
  await logKeyEvent(env, userId, provider, 'admin_assigned', admin.email || admin.userId)
  return { status: 200, body: { success: true, userId, provider } }
}

/** DELETE /admin/user-api-keys/:provider?userId= */
export async function deleteAssignedKey(env, admin, userId, provider) {
  if (!userId || !provider) return { status: 400, body: { error: 'userId and provider are required' } }
  await deleteUserApiKey(env, userId, provider)
  await logKeyEvent(env, userId, provider, 'admin_removed', admin.email || admin.userId)
  return { status: 200, body: { success: true, userId, provider } }
}

/** Is this user's key for this provider one a Superadmin assigned? The user may not change or delete it. */
export async function isAssignedKey(env, userId, provider) {
  const row = await env.DB.prepare('SELECT display_name FROM user_api_keys WHERE user_id = ?1 AND provider = ?2 LIMIT 1')
    .bind(userId, String(provider || '').toLowerCase()).first()
  return Boolean(row && isAssigned(row.display_name))
}

/**
 * GET /access/me — the signed-in user's own view ("My keys" in vegr.ai): their grants, read-only, and
 * their keys. A key the Superadmin assigned shows only that it exists (assigned: true), never its
 * dates or name; the user's own keys show when they were saved and last used.
 */
export async function myAccess(env, userId) {
  await ensureSchema(env)
  const [limits, keys, profile, baPool] = await Promise.all([
    env.DB.prepare(`SELECT provider, daily_limit_usd FROM provider_access WHERE user_id = ?1`).bind(userId).all(),
    env.DB.prepare(`SELECT provider, display_name, updated_at, last_used FROM user_api_keys WHERE user_id = ?1
                    AND provider IN ('anthropic','openai','grok','google','gemini','perplexity','azure','azure-endpoint')`).bind(userId).all(),
    userProfile(env, userId),
    getBaPoolStatus(env),
  ])
  // Access follows the key: a provider is open when a key for it exists (theirs, administrator's, or BA group Claude pool).
  const has = new Set((keys.results || []).map((k) => k.provider))
  if (has.has('gemini')) has.add('google')
  const limitOf = Object.fromEntries((limits.results || []).map((l) => [l.provider, l.daily_limit_usd]))
  const baEligible = profile.isBaMember
  const baAnthropicGrant = !has.has('anthropic') && baEligible && baPool.configured
  return {
    providers: ACCESS_PROVIDERS,
    groupTags: profile.groupTags,
    isBaMember: baEligible,
    baPool: {
      configured: baPool.configured,
      eligible: baEligible,
      dailyLimitUsd: baPool.dailyLimitUsd,
      tags: baPool.tags,
    },
    grants: ACCESS_PROVIDERS.map((p) => {
      if (p === 'anthropic' && baAnthropicGrant) {
        return { provider: p, allowed: true, source: 'ba_group', dailyLimitUsd: limitOf[p] ?? baPool.dailyLimitUsd }
      }
      return {
        provider: p, allowed: has.has(p), dailyLimitUsd: limitOf[p] ?? null,
      }
    }),
    keys: (keys.results || []).map((k) => isAssigned(k.display_name)
      ? { provider: k.provider === 'gemini' ? 'google' : k.provider, assigned: true, updatedAt: null, lastUsed: null }
      : { provider: k.provider === 'gemini' ? 'google' : k.provider, assigned: false, updatedAt: k.updated_at, lastUsed: k.last_used }),
  }
}
