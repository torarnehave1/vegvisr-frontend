/**
 * Access grants: which user may use which AI provider, which key pays, and how much a day.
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
export const ACCESS_PROVIDERS = ['anthropic', 'openai', 'grok', 'google', 'perplexity', 'kimi']
export const KEY_PROVIDERS = ACCESS_PROVIDERS.filter((p) => p !== 'kimi')
const KEYLESS = new Set(['kimi'])
const ASSIGNED_PREFIX = 'assigned:'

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
  schemaReady = true
}

/** Is the access check switched on? Off until the Superadmin turns it on in the panel (slice 2). */
export async function isEnforced(env) {
  await ensureSchema(env)
  const row = await env.DB.prepare("SELECT value FROM access_settings WHERE key = 'enforced'").first()
  return row?.value === '1'
}

/** PUT /admin/settings { enforced } — the on/off switch for the access check. */
export async function putSettings(env, admin, body) {
  await ensureSchema(env)
  if (typeof body.enforced !== 'boolean') return { status: 400, body: { error: 'enforced must be true or false' } }
  await env.DB.prepare(`
    INSERT INTO access_settings (key, value, updated_by) VALUES ('enforced', ?1, ?2)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`)
    .bind(body.enforced ? '1' : '0', admin.email || admin.userId).run()
  return { status: 200, body: { success: true, enforced: body.enforced } }
}

/**
 * GET /access/check?userId=&provider= — SERVICE BINDING ONLY (agent-worker, before each call).
 * Answers whether the user may use the provider, the daily limit, and — when the grant says the
 * user's assigned key pays — that key, decrypted. This is the only place an assigned key leaves the
 * worker, and only over a binding (hostname not routable from the internet).
 */
export async function checkAccess(env, userId, provider) {
  await ensureSchema(env)
  const enforced = await isEnforced(env)
  const g = await env.DB.prepare(
    'SELECT allowed, key_source, daily_limit_usd FROM provider_access WHERE user_id = ?1 AND provider = ?2 LIMIT 1',
  ).bind(userId, provider).first()
  const allowed = Boolean(g && g.allowed)
  const out = {
    enforced, granted: allowed, keySource: g?.key_source || null,
    dailyLimitUsd: g && g.daily_limit_usd != null ? g.daily_limit_usd : null, apiKey: null, keyMissing: false,
  }
  if (allowed && g.key_source === 'assigned') {
    try {
      out.apiKey = await getUserApiKey(env, userId, provider)
    } catch {
      out.keyMissing = true
    }
  }
  return out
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
  const [users, grants, keys] = await Promise.all([
    env.DB.prepare(`SELECT user_id, email, display_name, Role FROM config
                    WHERE user_id IS NOT NULL AND email IS NOT NULL ORDER BY lower(email)`).all(),
    env.DB.prepare(`SELECT user_id, provider, allowed, key_source, daily_limit_usd, granted_by, updated_at
                    FROM provider_access`).all(),
    env.DB.prepare(`SELECT user_id, provider, display_name, updated_at, last_used FROM user_api_keys
                    WHERE provider IN ('anthropic','openai','grok','google','perplexity')`).all(),
  ])
  return {
    enforced: await isEnforced(env),
    providers: ACCESS_PROVIDERS,
    users: (users.results || []).map((u) => ({
      userId: u.user_id, email: u.email, name: u.display_name || null, role: u.Role || null,
    })),
    grants: (grants.results || []).map((g) => ({
      userId: g.user_id, provider: g.provider, allowed: Boolean(g.allowed), keySource: g.key_source,
      dailyLimitUsd: g.daily_limit_usd, grantedBy: g.granted_by, updatedAt: g.updated_at,
    })),
    // Both kinds of key: one the Superadmin assigned, and one the user saved themselves (UserDashboard).
    keys: (keys.results || []).map((k) => ({
      userId: k.user_id, provider: k.provider, assigned: isAssigned(k.display_name),
      updatedAt: k.updated_at, lastUsed: k.last_used,
    })),
  }
}

async function userExists(env, userId) {
  const row = await env.DB.prepare('SELECT user_id FROM config WHERE user_id = ?1 LIMIT 1').bind(userId).first()
  return Boolean(row)
}

/** PUT /admin/access — upsert one grant. */
export async function putAccess(env, admin, body) {
  await ensureSchema(env)
  const userId = String(body.userId || '').trim()
  const provider = String(body.provider || '').trim().toLowerCase()
  if (!userId) return { status: 400, body: { error: 'userId is required' } }
  if (!ACCESS_PROVIDERS.includes(provider)) {
    return { status: 400, body: { error: `provider must be one of: ${ACCESS_PROVIDERS.join(', ')}` } }
  }
  if (!(await userExists(env, userId))) return { status: 404, body: { error: `No user with id ${userId}` } }
  const allowed = body.allowed !== false
  const keySource = body.keySource === 'assigned' ? 'assigned' : 'platform'
  if (keySource === 'assigned' && KEYLESS.has(provider)) {
    return { status: 400, body: { error: `${provider} has no key of its own; it can only run on the platform.` } }
  }
  let limit = null
  if (body.dailyLimitUsd !== undefined && body.dailyLimitUsd !== null && body.dailyLimitUsd !== '') {
    limit = Number(body.dailyLimitUsd)
    if (!Number.isFinite(limit) || limit < 0 || limit > 1000) {
      return { status: 400, body: { error: 'dailyLimitUsd must be a number from 0 to 1000' } }
    }
  }
  await env.DB.prepare(`
    INSERT INTO provider_access (user_id, provider, allowed, key_source, daily_limit_usd, granted_by)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(user_id, provider) DO UPDATE SET
      allowed = excluded.allowed, key_source = excluded.key_source,
      daily_limit_usd = excluded.daily_limit_usd, granted_by = excluded.granted_by,
      updated_at = CURRENT_TIMESTAMP`)
    .bind(userId, provider, allowed ? 1 : 0, keySource, limit, admin.email || admin.userId)
    .run()
  return { status: 200, body: { success: true, userId, provider, allowed, keySource, dailyLimitUsd: limit } }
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
  return { status: 200, body: { success: true, userId, provider } }
}

/** DELETE /admin/user-api-keys/:provider?userId= */
export async function deleteAssignedKey(env, userId, provider) {
  if (!userId || !provider) return { status: 400, body: { error: 'userId and provider are required' } }
  await deleteUserApiKey(env, userId, provider)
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
  const [grants, keys] = await Promise.all([
    env.DB.prepare(`SELECT provider, allowed, key_source, daily_limit_usd FROM provider_access WHERE user_id = ?1`).bind(userId).all(),
    env.DB.prepare(`SELECT provider, display_name, updated_at, last_used FROM user_api_keys WHERE user_id = ?1
                    AND provider IN ('anthropic','openai','grok','google','perplexity')`).bind(userId).all(),
  ])
  return {
    enforced: await isEnforced(env),
    providers: ACCESS_PROVIDERS,
    grants: (grants.results || []).map((g) => ({
      provider: g.provider, allowed: Boolean(g.allowed), keySource: g.key_source, dailyLimitUsd: g.daily_limit_usd,
    })),
    keys: (keys.results || []).map((k) => isAssigned(k.display_name)
      ? { provider: k.provider, assigned: true, updatedAt: null, lastUsed: null }
      : { provider: k.provider, assigned: false, updatedAt: k.updated_at, lastUsed: k.last_used }),
  }
}
