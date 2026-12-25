/**
 * ba-service.js — Bioenergetic Analysis Animator (BA Animator) endpoints in dev-worker.
 *
 * Phase 1:
 *   - GET /ba/templates — lists predefined BA Animator template graphs (read-only for members)
 *     plus the signed-in user's own #BA-ANIMATOR graphs, and returns verified groupTags & isolation rules.
 *
 * Strict graph isolation rule:
 *   Test/member users with #NIBI, #IIBA or #EFBAP may read predefined BA templates and shared
 *   community items, but may NEVER write to another user's graph (enforced by graph-service checkAccess).
 */

import { platformStore } from './graph-store.js'
import { createGraph as gsCreateGraph } from './graph-service.js'

export const BA_TAGS = ['#NIBI', '#IIBA', '#EFBAP']
const BA_TAG_SET = new Set(BA_TAGS)
const BA_COMMUNITY_GROUP_ID = 'ba-community-chat'
const BA_COMMUNITY_GROUP_NAME = 'Bioenergetic Analysis – Felles chat (#NIBI, #IIBA, #EFBAP)'
const ALLOWED_EVENT_TYPES = new Set(['visit', 'preview', 'fork', 'ai_edit', 'share', 'chat_message'])

let baEventsReady = false
async function ensureBaEventsTable(env) {
  if (baEventsReady) return
  await env.vegvisr_org.prepare(`
    CREATE TABLE IF NOT EXISTS ba_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      email TEXT,
      org_tag TEXT,
      event_type TEXT NOT NULL,
      target_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).run()
  await env.vegvisr_org.prepare(
    'CREATE INDEX IF NOT EXISTS idx_ba_events_created ON ba_events (created_at)',
  ).run()
  baEventsReady = true
}

export async function recordBaEvent(env, caller, eventType, targetId = null) {
  try {
    if (!ALLOWED_EVENT_TYPES.has(eventType)) return
    await ensureBaEventsTable(env)
    const orgTag = caller?.groupTags?.find((t) => BA_TAG_SET.has(t)) || null
    await env.vegvisr_org
      .prepare('INSERT INTO ba_events (user_id, email, org_tag, event_type, target_id) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(caller?.userId || null, caller?.email || null, orgTag, eventType, targetId ? String(targetId).slice(0, 128) : null)
      .run()
  } catch (e) {
    console.error('[ba-service] failed to record ba_event:', e?.message || e)
  }
}

async function ensureBaCommunityGroup(env, caller) {
  const now = Date.now()
  await env.CHAT_DB.prepare(
    `INSERT OR IGNORE INTO groups (id, name, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?4)`,
  ).bind(BA_COMMUNITY_GROUP_ID, BA_COMMUNITY_GROUP_NAME, caller.userId || caller.email || 'system', now).run()
  if (caller.userId) {
    await env.CHAT_DB.prepare(
      `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at)
       VALUES (?1, ?2, 'member', ?3)`,
    ).bind(BA_COMMUNITY_GROUP_ID, caller.userId, now).run()
  }
}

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

async function resolveBaCaller(request, env, validateAuth) {
  const tv = await validateAuth(request, env)
  if (!tv?.valid) return { ok: false, status: 401, error: tv?.error || 'Authentication required.' }
  const email = String(tv.userEmail || tv.email || '').trim().toLowerCase()
  const userId = String(tv.userId || '').trim()
  let row = null
  if (userId) {
    row = await env.vegvisr_org
      .prepare('SELECT user_id, email, Role, group_tags FROM config WHERE user_id = ?1 LIMIT 1')
      .bind(userId)
      .first()
  }
  if (!row && email) {
    row = await env.vegvisr_org
      .prepare('SELECT user_id, email, Role, group_tags FROM config WHERE lower(email) = ?1 LIMIT 1')
      .bind(email)
      .first()
  }
  const role = row?.Role || tv.userRole || null
  const roleLower = String(role || '').toLowerCase()
  const groupTags = parseGroupTags(row?.group_tags)
  const isBaMember = hasBaTag(groupTags)
  const isSuperadmin = roleLower === 'superadmin'
  const isAdmin = roleLower === 'admin' || isSuperadmin
  return {
    ok: true,
    userId: row?.user_id || userId || null,
    email: row?.email || email || null,
    role,
    groupTags,
    isBaMember,
    isSuperadmin,
    isAdmin,
  }
}

function summarizeGraphRow(row, isMine, readOnly) {
  let parsed = {}
  try {
    parsed = JSON.parse(row.data || '{}')
  } catch {
    parsed = {}
  }
  const meta = parsed?.metadata || {}
  const nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : []
  const enc = encodeURIComponent(row.id)
  return {
    graphId: row.id,
    title: meta.title || '(untitled)',
    description: meta.description || '',
    metaArea: meta.metaArea || '',
    compositionId: meta.baCompositionId || meta.compositionId || null,
    nodeCount: nodes.length,
    updatedAt: row.updated_at || row.created_date || '',
    isMine,
    readOnly,
    editorUrl: `https://editor.vegvisr.org/?graphId=${enc}`,
    viewerUrl: `https://editor.vegvisr.org/view?graphId=${enc}`,
  }
}

export async function handleBaTemplates(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) {
    return json({ ok: false, error: 'BA Animator requires #NIBI, #IIBA, or #EFBAP membership.' }, 403)
  }

  const store = platformStore(env)
  const db = store.db
  const res = await db
    .prepare(
      `SELECT id, data, created_by, user_id, created_date, updated_at
       FROM knowledge_graphs
       WHERE UPPER(COALESCE(json_extract(data, '$.metadata.metaArea'), '')) LIKE '%#BA-TEMPLATE%'
          OR UPPER(COALESCE(json_extract(data, '$.metadata.metaArea'), '')) LIKE '%#BA-ANIMATOR%'
       ORDER BY updated_at DESC
       LIMIT 100`,
    )
    .all()

  const templates = []
  const myGraphs = []
  const callerEmail = String(caller.email || '').toLowerCase()

  for (const row of res.results || []) {
    let metaArea = ''
    try {
      metaArea = String(JSON.parse(row.data || '{}')?.metadata?.metaArea || '').toUpperCase()
    } catch {
      metaArea = ''
    }
    const rowOwner = String(row.created_by || '').toLowerCase()
    const isMine = Boolean(
      (caller.userId && row.user_id && row.user_id === caller.userId) ||
      (callerEmail && rowOwner && rowOwner === callerEmail),
    )
    if (metaArea.includes('#BA-TEMPLATE')) {
      templates.push(summarizeGraphRow(row, isMine, !caller.isSuperadmin && !isMine))
    } else if (metaArea.includes('#BA-ANIMATOR') && isMine) {
      myGraphs.push(summarizeGraphRow(row, true, false))
    }
  }

  return json({
    ok: true,
    writeRule: 'owner_only',
    groupTags: caller.groupTags,
    isBaMember: caller.isBaMember,
    templates,
    myGraphs,
  })
}

/**
 * POST /ba/templates/fork
 * Body: { sourceGraphId?, compositionId, title?, description?, forkedFromCompositionId? }
 * Creates a brand-new private BA Animator graph OWNED by the signed-in user (never modifies
 * the template or another user's graph), linked to their forked VEmotion compositionId.
 */
export async function handleBaForkGraph(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) {
    return json({ ok: false, error: 'BA Animator requires #NIBI, #IIBA, or #EFBAP membership.' }, 403)
  }

  const body = await request.json().catch(() => ({}))
  const compositionId = String(body.compositionId || '').trim()
  if (!compositionId) return json({ ok: false, error: 'compositionId is required' }, 400)

  const sourceGraphId = String(body.sourceGraphId || '').trim() || null
  let title = String(body.title || '').trim()
  let description = String(body.description || '').trim()
  let templateNodes = []

  if (sourceGraphId) {
    const store = platformStore(env)
    const row = await store.getRow(sourceGraphId)
    if (row) {
      try {
        const parsed = JSON.parse(row.data || '{}')
        const meta = parsed?.metadata || {}
        const ma = String(meta.metaArea || '').toUpperCase()
        const isTemplateGraph = ma.includes('#BA-TEMPLATE') || ma.includes('#BA-ANIMATOR')
        if (isTemplateGraph) {
          if (!title) title = `${meta.title || 'BA Animasjon'} (min kopi)`
          if (!description) description = meta.description || ''
          if (Array.isArray(parsed.nodes)) {
            templateNodes = parsed.nodes.map((n, idx) => ({
              id: `node-${idx + 1}`,
              label: n.label || `Node ${idx + 1}`,
              type: n.type || 'fulltext',
              color: n.color || '#1d4ed8',
              info: String(n.info || '').replaceAll(meta.baCompositionId || '__NONE__', compositionId),
              position: n.position || { x: idx * 320, y: 0 },
              visible: n.visible !== false,
            }))
          }
        }
      } catch {
        /* ignore malformed template */
      }
    }
  }

  if (!title) title = `BA Animasjon (${compositionId})`
  if (!description) {
    description = `Egen BA Animator-graf knyttet til VEmotion-komposisjon ${compositionId}. Skriv med egne ord i chatten hva du vil endre i animasjonen (f.eks. strekk, skjelving, trykk).`
  }
  if (templateNodes.length === 0) {
    templateNodes = [
      {
        id: 'ba-overview',
        label: title,
        type: 'fulltext',
        color: '#0f766e',
        position: { x: 0, y: 0 },
        visible: true,
        info: [
          `# ${title}`,
          '',
          `- **VEmotion compositionId:** \`${compositionId}\``,
          `- **VEmotion spiller:** https://vemotion.vegvisr.org/?compositionId=${encodeURIComponent(compositionId)}`,
          body.forkedFromCompositionId ? `- **Utgangspunkt:** \`${body.forkedFromCompositionId}\`` : null,
          '',
          '## Slik redigerer du med egne ord',
          'Skriv i chatten hva du vil endre (for eksempel *«mer skjelving i knærne»*, *«roligere strekk i ryggen»*, *«tydeligere trykk ned i føttene»*).',
          'AI-en skal lese komposisjonen med `vemotion_get_composition`, justere bare de navngitte delene du ber om, og lagre på din egen `compositionId` med `vemotion_save_composition`.',
        ].filter((x) => x !== null).join('\n'),
      },
    ]
  }

  const orgTag = caller.groupTags.find((t) => BA_TAG_SET.has(t)) || ''
  const metaArea = ['#BA-ANIMATOR', orgTag].filter(Boolean).join(' ')
  const actor = {
    email: caller.email,
    userId: caller.userId,
    role: caller.role,
    isSuperadmin: caller.isSuperadmin,
    anonymous: false,
  }

  const created = await gsCreateGraph(env, {
    actor,
    title,
    description,
    metaArea,
    nodes: templateNodes,
    edges: [],
  })
  if (!created?.ok) {
    return json({ ok: false, error: created?.message || 'Could not create BA graph' }, created?.status || 500)
  }

  // Stamp baCompositionId in graph metadata so future loads know which VEmotion animation belongs here.
  try {
    const store = platformStore(env)
    const row = await store.getRow(created.graphId)
    if (row) {
      const parsed = JSON.parse(row.data || '{}')
      parsed.metadata = {
        ...(parsed.metadata || {}),
        baCompositionId: compositionId,
        forkedFromGraphId: sourceGraphId,
        forkedFromCompositionId: body.forkedFromCompositionId || null,
      }
      await store.db
        .prepare('UPDATE knowledge_graphs SET data = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(parsed), new Date().toISOString(), created.graphId)
        .run()
    }
  } catch {
    /* non-fatal metadata stamp */
  }

  await recordBaEvent(env, caller, 'fork', created.graphId)

  return json({
    ok: true,
    graphId: created.graphId,
    title,
    compositionId,
    editorUrl: created.editorUrl,
    viewerUrl: created.viewerUrl,
    vemotionUrl: `https://vemotion.vegvisr.org/?compositionId=${encodeURIComponent(compositionId)}`,
  }, 201)
}

/** GET /ba/chat/bootstrap — ensures BA community room, returns members (#NIBI/#IIBA/#EFBAP) and caller's DMs. */
export async function handleBaChatBootstrap(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) {
    return json({ ok: false, error: 'BA chat requires #NIBI, #IIBA, or #EFBAP membership.' }, 403)
  }
  if (!env.CHAT_DB) return json({ ok: false, error: 'CHAT_DB binding not available' }, 500)

  await ensureBaCommunityGroup(env, caller)

  const [membersRes, dmsRes] = await Promise.all([
    env.vegvisr_org.prepare(
      `SELECT user_id, email, display_name, group_tags FROM config
       WHERE user_id IS NOT NULL AND email IS NOT NULL
         AND (UPPER(COALESCE(group_tags, '')) LIKE '%NIBI%'
           OR UPPER(COALESCE(group_tags, '')) LIKE '%IIBA%'
           OR UPPER(COALESCE(group_tags, '')) LIKE '%EFBAP%'
           OR LOWER(COALESCE(Role, '')) IN ('admin', 'superadmin'))
       ORDER BY lower(COALESCE(display_name, email))
       LIMIT 200`,
    ).all(),
    caller.userId
      ? env.CHAT_DB.prepare(
          `SELECT dc.group_id, dc.user_low, dc.user_high, g.updated_at
           FROM direct_chats dc
           JOIN groups g ON g.id = dc.group_id
           WHERE dc.source_group_id = ?1 AND (dc.user_low = ?2 OR dc.user_high = ?2)
           ORDER BY g.updated_at DESC`,
        ).bind(BA_COMMUNITY_GROUP_ID, caller.userId).all()
      : Promise.resolve({ results: [] }),
  ])

  const members = (membersRes.results || []).map((m) => {
    const tags = parseGroupTags(m.group_tags)
    return {
      userId: m.user_id,
      email: m.email,
      name: m.display_name || m.email.split('@')[0],
      orgTag: tags.find((t) => BA_TAG_SET.has(t)) || null,
      groupTags: tags,
      isMe: m.user_id === caller.userId,
    }
  })
  const byId = new Map(members.map((m) => [m.userId, m]))

  const dmThreads = (dmsRes.results || []).map((dm) => {
    const otherId = dm.user_low === caller.userId ? dm.user_high : dm.user_low
    const other = byId.get(otherId)
    return {
      groupId: dm.group_id,
      otherUserId: otherId,
      otherName: other?.name || otherId,
      otherEmail: other?.email || null,
      otherOrgTag: other?.orgTag || null,
      updatedAt: dm.updated_at || 0,
    }
  })

  return json({
    ok: true,
    communityGroup: { id: BA_COMMUNITY_GROUP_ID, name: BA_COMMUNITY_GROUP_NAME },
    me: { userId: caller.userId, email: caller.email, groupTags: caller.groupTags },
    members,
    dmThreads,
  })
}

async function canAccessBaChatGroup(env, caller, groupId) {
  if (groupId === BA_COMMUNITY_GROUP_ID) return true
  if (!groupId.startsWith('dm_') || !caller.userId) return false
  const row = await env.CHAT_DB.prepare(
    `SELECT 1 FROM direct_chats WHERE group_id = ?1 AND source_group_id = ?2 AND (user_low = ?3 OR user_high = ?3) LIMIT 1`,
  ).bind(groupId, BA_COMMUNITY_GROUP_ID, caller.userId).first()
  return Boolean(row)
}

/** GET /ba/chat/messages?groupId=...&limit=50 */
export async function handleBaChatMessages(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) return json({ ok: false, error: 'Forbidden' }, 403)
  if (!env.CHAT_DB) return json({ ok: false, error: 'CHAT_DB binding not available' }, 500)

  const url = new URL(request.url)
  const groupId = String(url.searchParams.get('groupId') || BA_COMMUNITY_GROUP_ID).trim()
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 60), 1), 150)

  if (groupId === BA_COMMUNITY_GROUP_ID) await ensureBaCommunityGroup(env, caller)
  if (!(await canAccessBaChatGroup(env, caller, groupId))) {
    return json({ ok: false, error: 'Forbidden chat room' }, 403)
  }

  const res = await env.CHAT_DB.prepare(
    `SELECT id, group_id, user_id, body, created_at, message_type
     FROM group_messages
     WHERE group_id = ?1
     ORDER BY id DESC
     LIMIT ?2`,
  ).bind(groupId, limit).all()

  const rows = (res.results || []).reverse()
  const senderIds = Array.from(new Set(rows.map((r) => r.user_id).filter(Boolean)))
  const senderMap = new Map()
  if (senderIds.length > 0) {
    const ph = senderIds.map((_, i) => `?${i + 1}`).join(',')
    const uRes = await env.vegvisr_org
      .prepare(`SELECT user_id, email, display_name, group_tags FROM config WHERE user_id IN (${ph})`)
      .bind(...senderIds)
      .all()
    for (const u of uRes.results || []) {
      const tags = parseGroupTags(u.group_tags)
      senderMap.set(u.user_id, {
        name: u.display_name || (u.email ? u.email.split('@')[0] : u.user_id),
        email: u.email || null,
        orgTag: tags.find((t) => BA_TAG_SET.has(t)) || null,
      })
    }
  }

  return json({
    ok: true,
    groupId,
    messages: rows.map((r) => {
      const s = senderMap.get(r.user_id)
      return {
        id: r.id,
        groupId: r.group_id,
        userId: r.user_id,
        senderName: s?.name || r.user_id,
        senderEmail: s?.email || null,
        senderOrgTag: s?.orgTag || null,
        isMine: r.user_id === caller.userId,
        body: r.body,
        createdAt: r.created_at,
        messageType: r.message_type || 'text',
      }
    }),
  })
}

/** POST /ba/chat/messages { groupId?, body } */
export async function handleBaChatPost(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) return json({ ok: false, error: 'Forbidden' }, 403)
  if (!caller.userId) return json({ ok: false, error: 'Missing userId on account' }, 400)
  if (!env.CHAT_DB) return json({ ok: false, error: 'CHAT_DB binding not available' }, 500)

  const input = await request.json().catch(() => ({}))
  const groupId = String(input.groupId || BA_COMMUNITY_GROUP_ID).trim()
  const bodyText = String(input.body || '').trim()
  if (!bodyText) return json({ ok: false, error: 'Message body is required' }, 400)
  if (bodyText.length > 4000) return json({ ok: false, error: 'Message too long (max 4000 chars)' }, 400)

  if (groupId === BA_COMMUNITY_GROUP_ID) await ensureBaCommunityGroup(env, caller)
  if (!(await canAccessBaChatGroup(env, caller, groupId))) {
    return json({ ok: false, error: 'Forbidden chat room' }, 403)
  }

  const now = Date.now()
  const insert = await env.CHAT_DB.prepare(
    `INSERT INTO group_messages (group_id, user_id, body, created_at, message_type)
     VALUES (?1, ?2, ?3, ?4, 'text')`,
  ).bind(groupId, caller.userId, bodyText, now).run()
  await env.CHAT_DB.prepare('UPDATE groups SET updated_at = ?1 WHERE id = ?2').bind(now, groupId).run()
  await recordBaEvent(env, caller, 'chat_message', groupId)

  return json({
    ok: true,
    id: insert.meta?.last_row_id || null,
    groupId,
    createdAt: now,
  }, 201)
}

/** POST /ba/chat/dm { targetUserId } — finds or creates a 1-to-1 DM in hallo_vegvisr_chat. */
export async function handleBaChatDm(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) return json({ ok: false, error: 'Forbidden' }, 403)
  if (!caller.userId) return json({ ok: false, error: 'Missing userId' }, 400)
  if (!env.CHAT_DB) return json({ ok: false, error: 'CHAT_DB binding not available' }, 500)

  const input = await request.json().catch(() => ({}))
  const targetUserId = String(input.targetUserId || '').trim()
  if (!targetUserId || targetUserId === caller.userId) {
    return json({ ok: false, error: 'A different targetUserId is required' }, 400)
  }

  await ensureBaCommunityGroup(env, caller)
  const [userLow, userHigh] = caller.userId < targetUserId ? [caller.userId, targetUserId] : [targetUserId, caller.userId]
  const existing = await env.CHAT_DB.prepare(
    `SELECT group_id FROM direct_chats WHERE source_group_id = ?1 AND user_low = ?2 AND user_high = ?3 LIMIT 1`,
  ).bind(BA_COMMUNITY_GROUP_ID, userLow, userHigh).first()
  if (existing?.group_id) {
    return json({ ok: true, groupId: existing.group_id, created: false })
  }

  const now = Date.now()
  const groupId = `dm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  await env.CHAT_DB.prepare(
    `INSERT INTO groups (id, name, created_by, created_at, updated_at) VALUES (?1, 'BA DM', ?2, ?3, ?3)`,
  ).bind(groupId, caller.userId, now).run()
  await env.CHAT_DB.prepare(
    `INSERT INTO direct_chats (group_id, source_group_id, user_low, user_high) VALUES (?1, ?2, ?3, ?4)`,
  ).bind(groupId, BA_COMMUNITY_GROUP_ID, userLow, userHigh).run()
  await env.CHAT_DB.prepare(
    `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?1, ?2, 'member', ?3), (?1, ?4, 'member', ?3)`,
  ).bind(groupId, userLow, now, userHigh).run()

  return json({ ok: true, groupId, created: true }, 201)
}

/** POST /ba/events { eventType, targetId? } */
export async function handleBaEventLog(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isBaMember && !caller.isAdmin) return json({ ok: false, error: 'Forbidden' }, 403)

  const input = await request.json().catch(() => ({}))
  const eventType = String(input.eventType || '').trim()
  if (!ALLOWED_EVENT_TYPES.has(eventType)) {
    return json({ ok: false, error: `eventType must be one of: ${Array.from(ALLOWED_EVENT_TYPES).join(', ')}` }, 400)
  }
  await recordBaEvent(env, caller, eventType, input.targetId || null)
  return json({ ok: true, eventType })
}

/** GET /ba/engagement — Superadmin/Admin only: engagement metrics overall and by #NIBI / #IIBA / #EFBAP. */
export async function handleBaEngagement(request, env, { validateAuth, corsHeaders }) {
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

  const caller = await resolveBaCaller(request, env, validateAuth)
  if (!caller.ok) return json({ ok: false, error: caller.error }, caller.status)
  if (!caller.isAdmin) {
    return json({ ok: false, error: 'Only Superadmin/Admin may view BA engagement analytics.' }, 403)
  }

  await ensureBaEventsTable(env)

  const [membersRes, eventsByTypeRes, active7Res, active30Res, byOrgRes, recentRes, chatCountRes] = await Promise.all([
    env.vegvisr_org.prepare(
      `SELECT group_tags FROM config
       WHERE UPPER(COALESCE(group_tags, '')) LIKE '%NIBI%'
          OR UPPER(COALESCE(group_tags, '')) LIKE '%IIBA%'
          OR UPPER(COALESCE(group_tags, '')) LIKE '%EFBAP%'`,
    ).all(),
    env.vegvisr_org.prepare(
      `SELECT event_type, COUNT(*) AS cnt FROM ba_events GROUP BY event_type`,
    ).all(),
    env.vegvisr_org.prepare(
      `SELECT COUNT(DISTINCT COALESCE(user_id, email)) AS cnt FROM ba_events WHERE created_at >= datetime('now', '-7 days')`,
    ).first(),
    env.vegvisr_org.prepare(
      `SELECT COUNT(DISTINCT COALESCE(user_id, email)) AS cnt FROM ba_events WHERE created_at >= datetime('now', '-30 days')`,
    ).first(),
    env.vegvisr_org.prepare(
      `SELECT COALESCE(org_tag, 'OTHER') AS org_tag,
              COUNT(*) AS total_events,
              COUNT(DISTINCT COALESCE(user_id, email)) AS active_users,
              SUM(CASE WHEN event_type = 'fork' THEN 1 ELSE 0 END) AS forks,
              SUM(CASE WHEN event_type = 'ai_edit' THEN 1 ELSE 0 END) AS ai_edits,
              SUM(CASE WHEN event_type = 'share' THEN 1 ELSE 0 END) AS shares,
              SUM(CASE WHEN event_type = 'chat_message' THEN 1 ELSE 0 END) AS chat_messages
       FROM ba_events
       GROUP BY COALESCE(org_tag, 'OTHER')`,
    ).all(),
    env.vegvisr_org.prepare(
      `SELECT id, email, org_tag, event_type, target_id, created_at FROM ba_events ORDER BY id DESC LIMIT 30`,
    ).all(),
    env.CHAT_DB
      ? env.CHAT_DB.prepare('SELECT COUNT(*) AS cnt FROM group_messages WHERE group_id = ?1').bind(BA_COMMUNITY_GROUP_ID).first()
      : Promise.resolve({ cnt: 0 }),
  ])

  const memberCounts = { '#NIBI': 0, '#IIBA': 0, '#EFBAP': 0 }
  for (const r of membersRes.results || []) {
    const tags = parseGroupTags(r.group_tags)
    for (const tag of BA_TAGS) {
      if (tags.includes(tag)) memberCounts[tag] += 1
    }
  }

  const eventCounts = Object.fromEntries((eventsByTypeRes.results || []).map((r) => [r.event_type, Number(r.cnt || 0)]))
  const orgEventMap = new Map((byOrgRes.results || []).map((r) => [r.org_tag, r]))
  const byOrg = BA_TAGS.map((tag) => {
    const row = orgEventMap.get(tag)
    return {
      orgTag: tag,
      members: memberCounts[tag] || 0,
      activeUsers: Number(row?.active_users || 0),
      totalEvents: Number(row?.total_events || 0),
      forks: Number(row?.forks || 0),
      aiEdits: Number(row?.ai_edits || 0),
      shares: Number(row?.shares || 0),
      chatMessages: Number(row?.chat_messages || 0),
    }
  })

  return json({
    ok: true,
    totals: {
      registeredBaMembers: (membersRes.results || []).length,
      activeUsers7d: Number(active7Res?.cnt || 0),
      activeUsers30d: Number(active30Res?.cnt || 0),
      communityChatMessages: Number(chatCountRes?.cnt || 0),
      events: eventCounts,
    },
    byOrg,
    recentEvents: recentRes.results || [],
  })
}
