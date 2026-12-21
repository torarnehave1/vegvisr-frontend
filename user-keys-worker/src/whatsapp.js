import { storeUserApiKey, getUserApiKey, deleteUserApiKey } from './utils/secretsManager.js'

const KEY_PROVIDER = 'whatsapp-bridge'
let schemaReady = false

async function ensureSchema(env) {
  if (schemaReady) return
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS whatsapp_bridge_connections (
      user_id TEXT PRIMARY KEY,
      bridge_url TEXT NOT NULL,
      self_jid TEXT,
      status TEXT DEFAULT 'ok',
      last_tested_at TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run()
  schemaReady = true
}

function cleanUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '')
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?(\/.*)?$/i.test(s)) return null
  return s
}

async function probeBridge(bridgeUrl, apiKey) {
  const h = await fetch(`${bridgeUrl}/health`, { method: 'GET' })
  const health = await h.json().catch(() => ({}))
  if (!h.ok || !health.ok) {
    return { ok: false, error: `Bridge /health failed (HTTP ${h.status})` }
  }
  const c = await fetch(`${bridgeUrl}/chats?limit=1`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (c.status === 401) {
    return { ok: false, error: 'Invalid bridge API key (HTTP 401)' }
  }
  if (!c.ok) {
    return { ok: false, error: `Bridge /chats failed (HTTP ${c.status})` }
  }
  return {
    ok: true,
    status: health.status || 'unknown',
    selfJid: health.selfJid || null,
    storedMessages: health.storedMessages ?? 0,
  }
}

export async function getWhatsAppConnection(env, userId) {
  await ensureSchema(env)
  const row = await env.DB.prepare(
    'SELECT bridge_url, self_jid, status, last_tested_at, updated_at FROM whatsapp_bridge_connections WHERE user_id = ?1 LIMIT 1',
  ).bind(userId).first()
  if (!row) return { connected: false, bridgeUrl: null, selfJid: null, status: 'none', lastTestedAt: null, updatedAt: null }
  return {
    connected: true,
    bridgeUrl: row.bridge_url,
    selfJid: row.self_jid || null,
    status: row.status || 'ok',
    lastTestedAt: row.last_tested_at || null,
    updatedAt: row.updated_at || null,
  }
}

export async function saveWhatsAppConnection(env, userId, body) {
  await ensureSchema(env)
  const bridgeUrl = cleanUrl(body.bridgeUrl)
  const apiKey = String(body.apiKey || '').trim()
  if (!bridgeUrl) return { status: 400, body: { error: 'Bridge URL must start with https://' } }
  if (!apiKey) return { status: 400, body: { error: 'Bridge API key is required' } }

  let probe
  try {
    probe = await probeBridge(bridgeUrl, apiKey)
  } catch (e) {
    return { status: 502, body: { error: `Could not reach bridge: ${e.message}` } }
  }
  if (!probe.ok) return { status: 400, body: { error: probe.error } }

  await storeUserApiKey(env, userId, KEY_PROVIDER, apiKey, {
    keyName: 'WhatsApp Bridge API Key',
    displayName: KEY_PROVIDER,
  })
  await env.DB.prepare(`
    INSERT INTO whatsapp_bridge_connections (user_id, bridge_url, self_jid, status, last_tested_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      bridge_url = excluded.bridge_url,
      self_jid = excluded.self_jid,
      status = excluded.status,
      last_tested_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  `).bind(userId, bridgeUrl, probe.selfJid, probe.status).run()

  return {
    status: 200,
    body: {
      ok: true,
      connection: await getWhatsAppConnection(env, userId),
      storedMessages: probe.storedMessages,
    },
  }
}

export async function deleteWhatsAppConnection(env, userId) {
  await ensureSchema(env)
  await env.DB.prepare('DELETE FROM whatsapp_bridge_connections WHERE user_id = ?1').bind(userId).run()
  await deleteUserApiKey(env, userId, KEY_PROVIDER).catch(() => {})
  return { status: 200, body: { ok: true } }
}

async function resolveSavedBridge(env, userId) {
  await ensureSchema(env)
  const row = await env.DB.prepare(
    'SELECT bridge_url FROM whatsapp_bridge_connections WHERE user_id = ?1 LIMIT 1',
  ).bind(userId).first()
  if (!row?.bridge_url) return { ok: false, status: 404, error: 'WhatsApp bridge is not connected' }
  const apiKey = await getUserApiKey(env, userId, KEY_PROVIDER)
  if (!apiKey) return { ok: false, status: 404, error: 'WhatsApp bridge API key is missing' }
  return { ok: true, bridgeUrl: row.bridge_url, apiKey }
}

export async function testWhatsAppConnection(env, userId) {
  const saved = await resolveSavedBridge(env, userId)
  if (!saved.ok) return { status: saved.status, body: { error: saved.error } }
  let probe
  try {
    probe = await probeBridge(saved.bridgeUrl, saved.apiKey)
  } catch (e) {
    return { status: 502, body: { error: `Could not reach bridge: ${e.message}` } }
  }
  if (!probe.ok) return { status: 502, body: { error: probe.error } }
  await env.DB.prepare(`
    UPDATE whatsapp_bridge_connections
    SET self_jid = ?2, status = ?3, last_tested_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE user_id = ?1
  `).bind(userId, probe.selfJid, probe.status).run()
  return {
    status: 200,
    body: {
      ok: true,
      connection: await getWhatsAppConnection(env, userId),
      storedMessages: probe.storedMessages,
    },
  }
}

export async function whatsAppMediaLink(env, userId, messageId) {
  const saved = await resolveSavedBridge(env, userId)
  if (!saved.ok) return { status: saved.status, body: { error: saved.error } }
  const r = await proxyWhatsApp(env, userId, 'POST', '/media-link', { messageId })
  if (r.status !== 200 || !r.body?.path) return r
  return { status: 200, body: { ...r.body, url: `${saved.bridgeUrl}${r.body.path}` } }
}

export async function proxyWhatsApp(env, userId, method, pathWithQuery, body = null) {
  const saved = await resolveSavedBridge(env, userId)
  if (!saved.ok) return { status: saved.status, body: { error: saved.error } }
  try {
    const res = await fetch(`${saved.bridgeUrl}${pathWithQuery}`, {
      method,
      headers: {
        Authorization: `Bearer ${saved.apiKey}`,
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== null ? JSON.stringify(body) : undefined,
    })
    const raw = await res.text()
    try {
      return { status: res.status, body: JSON.parse(raw) }
    } catch {
      return { status: res.status, body: { error: `HTTP ${res.status}: ${raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}` } }
    }
  } catch (e) {
    return { status: 502, body: { error: `Could not reach bridge: ${e.message}` } }
  }
}
