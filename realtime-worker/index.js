// realtime-worker — handles all /realtime/* endpoints for api.vegvisr.org

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-role, X-API-Token, x-user-email, x-user-id, X-Email, Range',
  // Range responses are useless to a cross-origin caller that cannot read these.
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Disposition',
}

function createResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders, ...headers },
  })
}

async function hashStringSha256(value) {
  const encoder = new TextEncoder()
  const data = encoder.encode(value)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function getUserCloudflareCredentials(email, env) {
  const defaults = {
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.REALTIMEKIT_API_TOKEN,
    appId: env.REALTIMEKIT_APP_ID,
    r2AccountId: null,
    r2Bucket: null,
    r2AccessKeyId: null,
    r2Secret: null,
    r2PublicBase: null,
    kvNamespaceId: null,
    kvToken: null,
  }
  if (!email) return defaults
  try {
    const row = await env.vegvisr_org
      .prepare('SELECT cf_account_id, cf_api_token, cf_rtk_app_id, cf_rtk_token, cf_r2_account_id, cf_r2_bucket, cf_r2_access_key_id, cf_r2_secret, cf_r2_public_base, cf_kv_namespace_id, cf_kv_token FROM config WHERE email = ?')
      .bind(email).first()
    if (!row) return defaults
    // RealtimeKit self-host is opt-in via the RTK-specific columns ONLY: a user
    // is on their own RealtimeKit app only when BOTH cf_rtk_app_id AND
    // cf_rtk_token are set. cf_account_id / cf_api_token are NOT RealtimeKit
    // credentials — the Agent-Builder "World" onboarding (set_world_credentials,
    // tool-executors.js) writes a brand-proxy Workers/KV/DNS token into those two
    // columns, and that token 403s (code=10000) against the RealtimeKit API. They
    // must never leak into RTK resolution; otherwise a World founder's room
    // provisioning breaks (account+app mismatch). When not self-hosting RTK, fall
    // back fully to the shared env app.
    const hasOwnRtk = !!(row.cf_rtk_app_id && row.cf_rtk_token)
    return {
      accountId: hasOwnRtk ? (row.cf_account_id || defaults.accountId) : defaults.accountId,
      apiToken: hasOwnRtk ? row.cf_rtk_token : defaults.apiToken,
      appId: hasOwnRtk ? row.cf_rtk_app_id : defaults.appId,
      r2AccountId: row.cf_r2_account_id || row.cf_account_id || null,
      r2Bucket: row.cf_r2_bucket || null,
      r2AccessKeyId: row.cf_r2_access_key_id || null,
      r2Secret: row.cf_r2_secret || null,
      // Permanent public origin for this owner's recordings bucket (R2 custom
      // domain or r2.dev). Set → node playUrls are permanent; null → fall back
      // to short-lived presigned URLs.
      r2PublicBase: row.cf_r2_public_base || null,
      // Per-owner KV for participant telemetry. KV needs its own token —
      // cf_rtk_token is RealtimeKit-scoped and will NOT authorize KV writes.
      kvNamespaceId: row.cf_kv_namespace_id || null,
      kvToken: row.cf_kv_token || null,
    }
  } catch {
    return defaults
  }
}

// Cloudflare Stream API credentials for a founder's account.
// Resolver shape (per-founder token slots in later without a rewrite): today it
// returns the central secret only. A per-founder override via config.cf_stream_token
// is added when the first own-account World streams — kept OUT of the SELECT for now
// so the column is not required to exist.
async function getStreamCredentials(email, env) {
  return {
    // Optional override; else the account the worker already runs in.
    accountId: env.CF_STREAM_ACCOUNT_ID || env.CF_ACCOUNT_ID || null,
    apiToken: env.CF_STREAM_API_TOKEN || null,
  }
}

// Producer: enqueue a founder's Cloudflare Stream recordings into the existing
// r2-sync-queue, targeting the `stream-recordings/` prefix with type:'stream'
// metadata. The queue consumer (patched to honor keyPrefix + metadata) does the
// actual copy into the owner's R2 (own or shared), byte-for-byte reusing the
// realtime pipeline. opts.liveInputId scopes to one live input; absent = all
// live-origin videos in the account.
async function enqueueStreamRecordings(email, env, opts = {}) {
  let { accountId, apiToken } = await getStreamCredentials(email, env)
  if (!apiToken) {
    return { error: 'Stream API not configured (set CF_STREAM_API_TOKEN)' }
  }
  // Auto-resolve the account from the token when CF_STREAM_ACCOUNT_ID is unset —
  // a Stream-scoped token belongs to exactly one account.
  if (!accountId) {
    try {
      const acctResp = await fetch('https://api.cloudflare.com/client/v4/accounts', {
        headers: { Authorization: `Bearer ${apiToken}` },
      })
      const acctJson = await acctResp.json().catch(() => ({}))
      accountId = acctJson?.result?.[0]?.id || null
    } catch {}
    if (!accountId) {
      return { error: 'Could not resolve Stream account from token; set CF_STREAM_ACCOUNT_ID' }
    }
  }

  // R2 target for this owner — reuse the existing per-owner resolver.
  const creds = await getUserCloudflareCredentials(email, env)
  const { r2AccountId, r2Bucket, r2AccessKeyId, r2Secret, r2PublicBase } = creds
  const useOwnR2 = !!(r2AccessKeyId && r2Secret && r2Bucket && r2AccountId)
  if (!useOwnR2 && !env.MEETING_RECORDINGS) {
    return { error: 'No R2 target configured for user' }
  }

  // 1. List the Stream recordings (videos). Enumerate the live input(s), then
  //    each input's recorded videos — `?type=live` does not reliably return them.
  let liveInputIds = []
  if (opts.liveInputId) {
    liveInputIds = [opts.liveInputId]
  } else {
    const liResp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/live_inputs`,
      { headers: { Authorization: `Bearer ${apiToken}` } }
    )
    const liJson = await liResp.json().catch(() => ({}))
    if (!liResp.ok || liJson.success === false) {
      return { error: `live_inputs_list_failed http=${liResp.status}`, cfErrors: liJson.errors || [] }
    }
    liveInputIds = (liJson.result || []).map(li => li.uid).filter(Boolean)
  }
  const videos = []
  for (const liId of liveInputIds) {
    const vResp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/live_inputs/${liId}/videos`,
      { headers: { Authorization: `Bearer ${apiToken}` } }
    )
    const vJson = await vResp.json().catch(() => ({}))
    if (!vResp.ok || vJson.success === false) continue
    for (const v of (vJson.result || [])) videos.push({ ...v, _liveInputId: liId })
  }

  // 2. Dedupe against what is already in R2 under stream-recordings/.
  const existing = new Set()
  if (useOwnR2) {
    try {
      const res = await r2List(r2Bucket, 'stream-recordings/', r2AccessKeyId, r2Secret, r2AccountId)
      if (res.ok) {
        const xml = await res.text()
        ;[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].forEach(m => existing.add(m[1].replace('stream-recordings/', '')))
      }
    } catch {}
  } else {
    try {
      const p = await env.MEETING_RECORDINGS.list({ prefix: 'stream-recordings/', limit: 1000 })
      for (const o of p.objects || []) existing.add(o.key.replace('stream-recordings/', ''))
    } catch {}
  }

  // 3. For each ready video: enable MP4, enqueue when the download is ready.
  const jobs = []
  for (const v of videos) {
    const uid = v.uid
    if (!uid) continue
    if (v.readyToStream === false) { jobs.push({ uid, status: 'skipped', reason: 'not_ready_to_stream' }); continue }
    const fileName = `${uid}.mp4`
    if (existing.has(fileName)) { jobs.push({ uid, name: fileName, status: 'already_exists' }); continue }

    // Enable/generate the MP4 download (async on Cloudflare's side).
    const dlResp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/${uid}/downloads`,
      { method: 'POST', headers: { Authorization: `Bearer ${apiToken}` } }
    )
    const dlJson = await dlResp.json().catch(() => ({}))
    const dl = dlJson?.result?.default
    if (!dl || !dl.url) { jobs.push({ uid, status: 'skipped', reason: 'no_download_url' }); continue }
    if (dl.status !== 'ready') {
      // MP4 still transcoding — re-run (button or cron) picks it up next pass.
      jobs.push({ uid, name: fileName, status: 'download_processing', percent: dl.percentComplete })
      continue
    }

    // Enqueue into the existing R2 copy queue with stream prefix + metadata.
    const jobId = crypto.randomUUID()
    const liveInputId = v._liveInputId || opts.liveInputId || ''
    const meetingTitle = v.meta?.name || v.meta?.title || liveInputId || uid
    try {
      await env.vegvisr_org.prepare(
        `INSERT INTO r2_sync_jobs (job_id, owner_email, rtk_recording_id, meeting_id, file_name, status, message, bytes_total, r2_target)
         VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`
      ).bind(jobId, email, uid, liveInputId || null, fileName, v.size || null, useOwnR2 ? 'own' : 'shared').run()
      await env.R2_SYNC_QUEUE.send({
        jobId,
        ownerEmail: email,
        fileName,
        downloadUrl: dl.url,
        keyPrefix: 'stream-recordings/',
        metadata: {
          type: 'stream',
          streamVideoId: uid,
          liveInputId,
          meetingTitle,
          duration: v.duration != null ? String(v.duration) : '',
        },
      })
      jobs.push({ jobId, uid, name: fileName, status: 'queued' })
    } catch (err) {
      jobs.push({ uid, name: fileName, status: 'enqueue_failed', error: err.message })
    }
  }

  return {
    ok: true,
    target: useOwnR2 ? 'own' : 'shared',
    publicBase: r2PublicBase || null,
    queued: jobs.filter(j => j.status === 'queued').length,
    processing: jobs.filter(j => j.status === 'download_processing').length,
    skipped: jobs.filter(j => j.status === 'already_exists' || j.status === 'skipped').length,
    total: jobs.length,
    jobs,
  }
}

// ── RealtimeKit meeting recordings → R2 (shared core) ─────────────────────────
// Used by POST /realtime/recordings/sync (one owner, button), the nightly cron
// and POST /realtime/recordings/sync-all (every owner). RealtimeKit deletes a
// recording's file 7 days after upload, so anything not copied in that window
// is lost; the nightly run keeps every owner well inside it.
//
// opts.recordingIds — Set of RTK recording ids to restrict to (button use)
// opts.cache        — Map shared across owners within one run, so owners on the
//                     same RealtimeKit app / R2 target list them only once.
const RTK_SYNC_INFLIGHT = ['queued', 'downloading', 'uploading']

async function listRtkRecordingsAllPages(accountId, appId, apiToken) {
  // The list endpoint pages (default 25). Walk newest-first until a page holds
  // nothing younger than 8 days — everything older has expired in RTK anyway.
  const out = []
  const cutoff = Date.now() - 8 * 24 * 3600 * 1000
  for (let page = 1; page <= 20; page += 1) {
    const resp = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/recordings?page_no=${page}&per_page=100&sort_by=invokedTime&sort_order=DESC`,
      { headers: { Authorization: `Bearer ${apiToken}` } }
    )
    if (!resp.ok) throw new Error(`rtk_list_failed http=${resp.status}`)
    const json = await resp.json()
    const data = json.data || []
    out.push(...data)
    const total = json.paging?.total_count ?? 0
    if (data.length === 0 || out.length >= total) break
    const anyRecent = data.some(r => Date.parse(r.stopped_time || r.started_time || r.invoked_time || 0) >= cutoff)
    if (!anyRecent) break
  }
  return out
}

async function listExistingR2Recordings(useOwnR2, creds, env) {
  const existing = new Set()
  if (useOwnR2) {
    const res = await r2List(creds.r2Bucket, 'recordings/', creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
    if (!res.ok) throw new Error(`r2_list_failed http=${res.status}`)
    const xml = await res.text()
    ;[...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].forEach(m => existing.add(m[1].replace('recordings/', '')))
  } else {
    let cursor
    do {
      const page = await env.MEETING_RECORDINGS.list({ prefix: 'recordings/', limit: 1000, cursor })
      for (const obj of page.objects || []) existing.add(obj.key.replace('recordings/', ''))
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  }
  return existing
}

async function enqueueRealtimeRecordings(email, env, opts = {}) {
  if (!env.R2_SYNC_QUEUE) return { error: 'R2_SYNC_QUEUE binding not configured' }
  const cache = opts.cache || new Map()
  const creds = await getUserCloudflareCredentials(email, env)
  const { appId, accountId, apiToken, r2AccountId, r2Bucket, r2AccessKeyId, r2Secret } = creds
  const useOwnR2 = !!(r2AccessKeyId && r2Secret && r2Bucket && r2AccountId)
  if (!useOwnR2 && !env.MEETING_RECORDINGS) return { error: 'Recordings bucket not configured' }
  if (!appId || !accountId || !apiToken) return { error: 'RealtimeKit not configured' }

  const rtkKey = `rtk:${accountId}/${appId}`
  if (!cache.has(rtkKey)) cache.set(rtkKey, listRtkRecordingsAllPages(accountId, appId, apiToken))
  const rtkRecordings = await cache.get(rtkKey)

  // Ownership is always enforced: only meetings this owner owns. Owning none
  // means syncing nothing (never copy the shared app into one user's bucket).
  const ownedMeetingIds = new Set()
  const ownedRows = await env.vegvisr_org.prepare('SELECT meeting_id FROM meeting_ownership WHERE lower(owner_email) = lower(?)').bind(email).all()
  for (const r of ownedRows.results || []) ownedMeetingIds.add(String(r.meeting_id).toLowerCase())

  // A failed R2 listing must abort, not read as "nothing synced yet" (Lesson 22).
  const r2Key = useOwnR2 ? `r2:own:${r2AccountId}/${r2Bucket}` : 'r2:shared'
  if (!cache.has(r2Key)) cache.set(r2Key, listExistingR2Recordings(useOwnR2, creds, env))
  const existingR2 = await cache.get(r2Key)

  const now = Date.now()
  const jobs = []
  for (const rec of rtkRecordings) {
    if (opts.recordingIds && !opts.recordingIds.has(rec.id)) continue
    if (!ownedMeetingIds.has(String(rec.meeting_id || '').toLowerCase())) {
      jobs.push({ recordingId: rec.id, status: 'skipped', reason: 'not owned by user' }); continue
    }
    if (rec.status !== 'UPLOADED') { jobs.push({ recordingId: rec.id, status: 'skipped', reason: `rtk_status_${rec.status}` }); continue }
    if (!rec.download_url) { jobs.push({ recordingId: rec.id, status: 'skipped', reason: 'no download_url' }); continue }
    const fileName = rec.output_file_name || `${rec.id}.mp4`
    if (existingR2.has(fileName)) { jobs.push({ recordingId: rec.id, name: fileName, status: 'already_exists' }); continue }
    const expiry = Date.parse(rec.download_url_expiry || '')
    if (expiry && expiry <= now) { jobs.push({ recordingId: rec.id, name: fileName, status: 'skipped', reason: 'expired_in_realtimekit' }); continue }

    // Do not double-enqueue a recording that already has a live job (a job
    // stuck for >6h is treated as dead and re-enqueued).
    const inflight = await env.vegvisr_org.prepare(
      `SELECT job_id FROM r2_sync_jobs WHERE rtk_recording_id = ? AND status IN (${RTK_SYNC_INFLIGHT.map(() => '?').join(',')})
         AND updated_at >= datetime('now', '-6 hours') LIMIT 1`
    ).bind(rec.id, ...RTK_SYNC_INFLIGHT).first()
    if (inflight) { jobs.push({ recordingId: rec.id, name: fileName, status: 'in_progress', jobId: inflight.job_id }); continue }

    const jobId = crypto.randomUUID()
    try {
      await env.vegvisr_org.prepare(
        `INSERT INTO r2_sync_jobs (job_id, owner_email, rtk_recording_id, meeting_id, file_name, status, message, bytes_total, r2_target)
         VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`
      ).bind(jobId, email, rec.id, rec.meeting_id || null, fileName, rec.file_size || null, useOwnR2 ? 'own' : 'shared').run()
      await env.R2_SYNC_QUEUE.send({
        jobId,
        ownerEmail: email,
        recordingId: rec.id,
        meetingId: rec.meeting_id || null,
        meetingTitle: rec.meeting?.title || null,
        fileName,
        downloadUrl: rec.download_url,
        fileSize: rec.file_size || null,
        recordingDuration: rec.recording_duration || null,
      })
      // Mark as present so a second owner in the same run never enqueues it again.
      existingR2.add(fileName)
      jobs.push({ jobId, recordingId: rec.id, name: fileName, status: 'queued' })
    } catch (err) {
      jobs.push({ recordingId: rec.id, name: fileName, status: 'enqueue_failed', error: err.message })
    }
  }

  return {
    ok: true,
    target: useOwnR2 ? 'own' : 'shared',
    queued: jobs.filter(j => j.status === 'queued').length,
    inProgress: jobs.filter(j => j.status === 'in_progress').length,
    expired: jobs.filter(j => j.reason === 'expired_in_realtimekit').length,
    skipped: jobs.filter(j => j.status === 'already_exists' || j.status === 'skipped').length,
    failed: jobs.filter(j => j.status === 'enqueue_failed').length,
    total: jobs.length,
    jobs,
  }
}

// Every owner in meeting_ownership, one at a time, sharing list caches.
async function enqueueRealtimeRecordingsAllOwners(env) {
  const rows = await env.vegvisr_org.prepare('SELECT DISTINCT lower(owner_email) AS email FROM meeting_ownership WHERE owner_email IS NOT NULL').all()
  const cache = new Map()
  const owners = []
  for (const { email } of rows.results || []) {
    try {
      const r = await enqueueRealtimeRecordings(email, env, { cache })
      owners.push(r.error
        ? { email, error: r.error }
        : { email, target: r.target, queued: r.queued, inProgress: r.inProgress, expired: r.expired, failed: r.failed })
    } catch (e) {
      owners.push({ email, error: e && e.message })
    }
  }
  return {
    owners,
    queued: owners.reduce((n, o) => n + (o.queued || 0), 0),
    errors: owners.filter(o => o.error).length,
  }
}

// Resolve the RealtimeKit credentials of the app that OWNS a given meeting.
// Meetings live in their creator's app; ownership is tracked in meeting_ownership.
// Falls back to the shared/default app when ownership is unknown (legacy meetings
// created before per-user apps existed).
/**
 * Is this caller allowed into the World that owns this meeting?
 *
 * A World's membership is its MAIN CHAT GROUP (decided 2026-09-22: "World member = main group
 * member"), not the `group_tags` column on config. The two name different sets of people — for
 * NIBI on 2026-10-02 they overlapped almost not at all — so picking the other one would have
 * locked real members out of a live meeting.
 *
 * The chain: meetingId → meeting_ownership.owner_email → world_founders.founder_email →
 * main_chat_group_id → group_members.
 *
 * A meeting whose owner runs no World, or whose World has no main_chat_group_id, is NOT gated.
 * Eight of the nine meeting owners are in that position today, and silently closing their rooms
 * while answering a question about NIBI is not a thing to do by accident.
 *
 * Returns { gated, allowed, world, groupId }. It never throws into the request path: a database
 * that cannot be read answers `gated: false`, because losing the roster must not lock everyone
 * out of a meeting that is about to start.
 */
async function checkWorldMembership(meetingId, auth, env) {
  const miss = { gated: false, allowed: true, world: null, groupId: null }
  if (!env.vegvisr_org || !env.CHAT_DB) return miss

  try {
    const owner = await env.vegvisr_org
      .prepare('SELECT owner_email FROM meeting_ownership WHERE meeting_id = ?')
      .bind(meetingId).first()
    if (!owner?.owner_email) return miss

    const world = await env.vegvisr_org
      .prepare('SELECT world_name, main_chat_group_id FROM world_founders WHERE founder_email = ? AND main_chat_group_id IS NOT NULL LIMIT 1')
      .bind(owner.owner_email).first()
    if (!world?.main_chat_group_id) return miss

    // The caller's user_id is what group_members holds. auth may carry an e-mail instead, so
    // resolve it the same way everything else here does rather than assuming.
    let userId = auth.userId || null
    if (!userId && auth.email) {
      const row = await env.vegvisr_org
        .prepare('SELECT user_id FROM config WHERE email = ? LIMIT 1')
        .bind(auth.email).first()
      userId = row?.user_id || null
    }
    if (!userId) {
      return { gated: true, allowed: false, world: world.world_name, groupId: world.main_chat_group_id }
    }

    const member = await env.CHAT_DB
      .prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ? LIMIT 1')
      .bind(world.main_chat_group_id, userId).first()

    return {
      gated: true,
      allowed: Boolean(member),
      world: world.world_name,
      groupId: world.main_chat_group_id,
    }
  } catch (e) {
    // Fail OPEN, deliberately, and say so. This gate protects a room, not a bank account, and a
    // transient database error at the top of a meeting would otherwise lock out everyone at once.
    console.error('[world-gate] membership check failed, allowing:', e.message)
    return miss
  }
}

async function getMeetingOwnerCredentials(meetingId, env) {
  let ownerEmail = null
  try {
    const row = await env.vegvisr_org
      .prepare('SELECT owner_email FROM meeting_ownership WHERE meeting_id = ?')
      .bind(meetingId).first()
    ownerEmail = row?.owner_email || null
  } catch { /* ignore — fall back to shared defaults */ }
  return getUserCloudflareCredentials(ownerEmail, env)
}

// ── Open rooms ────────────────────────────────────────────────────────────────
// A row in realtime_open_rooms means "anyone holding the link may join this meeting as a guest,
// no login". The row IS the switch: deleting it closes the room to new guests at once.
// `room` is whatever the visitor put after ?openroom= — nothing (the platform default room), a
// custom slug, or a meeting id. Returns { meetingId, ownerEmail, isDefault } or null. null covers
// both "no such room" and "not open", so the public endpoints cannot be used to probe which
// rooms exist. A database error is NOT turned into null — it throws, so "could not look" is never
// reported as "closed".
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
async function resolveOpenRoom(room, env) {
  const key = String(room || '').trim().toLowerCase()
  let row
  if (!key) {
    row = await env.vegvisr_org
      .prepare('SELECT meeting_id, owner_email, is_default FROM realtime_open_rooms WHERE is_default = 1 LIMIT 1')
      .first()
  } else if (UUID_RE.test(key)) {
    row = await env.vegvisr_org
      .prepare('SELECT meeting_id, owner_email, is_default FROM realtime_open_rooms WHERE meeting_id = ?')
      .bind(key).first()
  } else {
    row = await env.vegvisr_org
      .prepare(`SELECT o.meeting_id, o.owner_email, o.is_default
                FROM custom_room_slugs s
                JOIN realtime_open_rooms o ON o.meeting_id = s.meeting_id
                WHERE s.slug = ? AND s.active = 1 LIMIT 1`)
      .bind(key).first()
  }
  if (!row) return null
  return { meetingId: row.meeting_id, ownerEmail: row.owner_email, isDefault: row.is_default === 1 }
}

// ── Per-owner KV (participant telemetry) via Cloudflare REST API ──────────────
// The worker cannot bind a foreign account's KV namespace, so it reads/writes the
// owner's namespace over REST using the owner's KV-edit token. `creds` comes from
// getUserCloudflareCredentials → { accountId, kvNamespaceId, kvToken }.
function kvConfigured(creds) {
  return !!(creds && creds.accountId && creds.kvNamespaceId && creds.kvToken)
}
function kvBaseUrl(creds) {
  return `https://api.cloudflare.com/client/v4/accounts/${creds.accountId}/storage/kv/namespaces/${creds.kvNamespaceId}`
}
async function kvPut(creds, key, value, { expirationTtl } = {}) {
  let url = `${kvBaseUrl(creds)}/values/${encodeURIComponent(key)}`
  if (expirationTtl) url += `?expiration_ttl=${expirationTtl}`
  return fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${creds.kvToken}`, 'Content-Type': 'text/plain' },
    body: typeof value === 'string' ? value : JSON.stringify(value),
  })
}
async function kvGet(creds, key) {
  return fetch(`${kvBaseUrl(creds)}/values/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${creds.kvToken}` },
  })
}
async function kvDelete(creds, key) {
  return fetch(`${kvBaseUrl(creds)}/values/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${creds.kvToken}` },
  })
}
async function kvList(creds, prefix) {
  let url = `${kvBaseUrl(creds)}/keys?limit=1000`
  if (prefix) url += `&prefix=${encodeURIComponent(prefix)}`
  return fetch(url, { headers: { Authorization: `Bearer ${creds.kvToken}` } })
}

// Reduce a session's sorted event log into a per-participant summary. The log is
// a state machine: join/leave bound "present" intervals; speaking/audio/video
// booleans bound talk/mute/video-off intervals inside them. Dangling intervals
// (still open at session end) are closed at endedAt. This is the analytics core
// shared by the rollup endpoint and the future read API (Slice 4).
function computeSessionSummary(meetingId, sessionId, hostEmail, events, startedAt, endedAt) {
  const sorted = events.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0))
  const byId = new Map()
  const ensure = (pid, name) => {
    let s = byId.get(pid)
    if (!s) {
      s = { pid, name: name || '', presentMs: 0, talkMs: 0, mutedMs: 0, videoOffMs: 0,
            joins: 0, firstJoin: null, lastLeave: null,
            _present: false, _joinTs: 0, _speaking: false, _speakTs: 0,
            _muted: false, _muteTs: 0, _videoOff: false, _videoTs: 0 }
      byId.set(pid, s)
    }
    if (name) s.name = name
    return s
  }
  for (const e of sorted) {
    if (!e || !e.pid) continue
    const s = ensure(e.pid, e.name)
    const t = e.ts || 0
    if (e.type === 'join') {
      if (!s._present) { s._present = true; s._joinTs = t; s.joins++; if (s.firstJoin == null) s.firstJoin = t }
    } else if (e.type === 'leave') {
      if (s._present) {
        s.presentMs += t - s._joinTs; s._present = false; s.lastLeave = t
        if (s._speaking) { s.talkMs += t - s._speakTs; s._speaking = false }
        if (s._muted) { s.mutedMs += t - s._muteTs; s._muted = false }
        if (s._videoOff) { s.videoOffMs += t - s._videoTs; s._videoOff = false }
      }
    } else if (e.type === 'speaking') {
      if (e.value && !s._speaking) { s._speaking = true; s._speakTs = t }
      else if (!e.value && s._speaking) { s.talkMs += t - s._speakTs; s._speaking = false }
    } else if (e.type === 'audio') {
      const muted = e.value === false
      if (muted && !s._muted) { s._muted = true; s._muteTs = t }
      else if (!muted && s._muted) { s.mutedMs += t - s._muteTs; s._muted = false }
    } else if (e.type === 'video') {
      const off = e.value === false
      if (off && !s._videoOff) { s._videoOff = true; s._videoTs = t }
      else if (!off && s._videoOff) { s.videoOffMs += t - s._videoTs; s._videoOff = false }
    }
  }
  for (const s of byId.values()) {
    if (s._present) { s.presentMs += endedAt - s._joinTs; if (s.lastLeave == null) s.lastLeave = endedAt }
    if (s._speaking) s.talkMs += endedAt - s._speakTs
    if (s._muted) s.mutedMs += endedAt - s._muteTs
    if (s._videoOff) s.videoOffMs += endedAt - s._videoTs
  }
  const participants = [...byId.values()].map((s) => ({
    pid: s.pid, name: s.name,
    presentMs: s.presentMs, talkMs: s.talkMs, mutedMs: s.mutedMs, videoOffMs: s.videoOffMs,
    talkPct: s.presentMs > 0 ? Math.round((s.talkMs / s.presentMs) * 100) : 0,
    joins: s.joins, firstJoin: s.firstJoin, lastLeave: s.lastLeave,
  }))
  return { meetingId, sessionId, hostEmail, startedAt, endedAt, participants }
}

// `extraHeaders` are signed alongside the standard three (host, date, content-sha256).
// Needed by any request whose semantics live in headers rather than the body —
// r2Copy (x-amz-copy-source, x-amz-metadata-directive) and the multipart
// CreateMultipartUpload call (content-type + x-amz-meta-*). Header names are
// lower-cased because SigV4 canonicalization requires it.
function r2S3Host(accountId, bucket, jurisdiction = null) {
  const j = (jurisdiction || (/-eu$/i.test(String(bucket || '')) ? 'eu' : '')).toLowerCase()
  return j ? `${accountId}.${j}.r2.cloudflarestorage.com` : `${accountId}.r2.cloudflarestorage.com`
}

async function signR2Request(method, bucket, key, accessKeyId, secretKey, accountId, body = null, extraHeaders = null) {
  const host = r2S3Host(accountId, bucket)
  const url = `https://${host}/${bucket}${key ? '/' + key : ''}`
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '')
  const timeStr = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'
  const region = 'auto'
  const service = 's3'

  const payloadHash = body
    ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof body === 'string' ? new TextEncoder().encode(body) : body))).map(b => b.toString(16).padStart(2, '0')).join('')
    : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

  const headers = {
    'host': host,
    'x-amz-date': timeStr,
    'x-amz-content-sha256': payloadHash,
  }
  if (body) headers['content-length'] = String(typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength)
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) headers[k.toLowerCase()] = String(v)
  }

  const signedHeaders = Object.keys(headers).sort().join(';')
  const canonicalHeaders = Object.keys(headers).sort().map(k => `${k}:${headers[k]}`).join('\n') + '\n'
  const canonicalRequest = [method, `/${bucket}${key ? '/' + key : ''}`, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const credentialScope = `${dateStr}/${region}/${service}/aws4_request`
  const encoder = new TextEncoder()
  const stringToSign = ['AWS4-HMAC-SHA256', timeStr, credentialScope,
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest)))).map(b => b.toString(16).padStart(2, '0')).join('')
  ].join('\n')

  const sign = async (key, data) => {
    const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)))
  }

  const signingKey = await sign(await sign(await sign(await sign(encoder.encode('AWS4' + secretKey), dateStr), region), service), 'aws4_request')
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    encoder.encode(stringToSign)
  ))).map(b => b.toString(16).padStart(2, '0')).join('')

  return {
    url,
    headers: {
      ...headers,
      'Authorization': `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}`,
    }
  }
}

async function r2Put(bucket, key, body, contentType, metadata, accessKeyId, secretKey, accountId) {
  const { url, headers } = await signR2Request('PUT', bucket, key, accessKeyId, secretKey, accountId, body)
  return fetch(url, {
    method: 'PUT',
    headers: { ...headers, 'content-type': contentType, ...Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`x-amz-meta-${k}`, v])) },
    body,
  })
}

async function r2Head(bucket, key, accessKeyId, secretKey, accountId) {
  const { url, headers } = await signR2Request('HEAD', bucket, key, accessKeyId, secretKey, accountId)
  return fetch(url, {
    method: 'HEAD',
    headers,
  })
}

// `range` is a raw HTTP Range header value (e.g. "bytes=0-1023"). Signed like any
// other header so R2 answers 206 and the caller can resume or seek a large file.
async function r2Get(bucket, key, accessKeyId, secretKey, accountId, range = null) {
  const { url, headers } = await signR2Request('GET', bucket, key, accessKeyId, secretKey, accountId, null, range ? { range } : null)
  return fetch(url, {
    method: 'GET',
    headers,
  })
}

async function r2Delete(bucket, key, accessKeyId, secretKey, accountId) {
  const { url, headers } = await signR2Request('DELETE', bucket, key, accessKeyId, secretKey, accountId)
  return fetch(url, {
    method: 'DELETE',
    headers,
  })
}

// Streaming PUT — uses S3 UNSIGNED-PAYLOAD so we don't have to buffer/hash the whole body
// in Worker memory. Required for large files (Workers have ~128 MB memory limit).
async function r2PutStream(bucket, key, stream, contentLength, contentType, metadata, accessKeyId, secretKey, accountId) {
  const host = r2S3Host(accountId, bucket)
  const url = `https://${host}/${bucket}/${key}`
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '')
  const timeStr = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'
  const region = 'auto'
  const service = 's3'
  const payloadHash = 'UNSIGNED-PAYLOAD'

  const baseHeaders = {
    'host': host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': timeStr,
  }
  if (contentLength != null) baseHeaders['content-length'] = String(contentLength)

  const signedHeaderKeys = Object.keys(baseHeaders).sort()
  const signedHeaders = signedHeaderKeys.join(';')
  const canonicalHeaders = signedHeaderKeys.map(k => `${k}:${baseHeaders[k]}`).join('\n') + '\n'
  const canonicalRequest = ['PUT', `/${bucket}/${key}`, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const credentialScope = `${dateStr}/${region}/${service}/aws4_request`
  const encoder = new TextEncoder()
  const hashHex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
  const stringToSign = ['AWS4-HMAC-SHA256', timeStr, credentialScope,
    hashHex(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest)))
  ].join('\n')

  const sign = async (key, data) => {
    const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)))
  }
  const signingKey = await sign(await sign(await sign(await sign(encoder.encode('AWS4' + secretKey), dateStr), region), service), 'aws4_request')
  const signature = hashHex(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    encoder.encode(stringToSign)
  ))

  const headers = {
    ...baseHeaders,
    'content-type': contentType,
    'Authorization': `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}`,
    ...Object.fromEntries(Object.entries(metadata || {}).map(([k, v]) => [`x-amz-meta-${k}`, v])),
  }
  return fetch(url, { method: 'PUT', headers, body: stream })
}

// Presign a GET URL for an R2 object using S3 SigV4 query-string signing.
// Returns a fully-formed https URL the browser can use directly (range/seek supported).
// `extraQuery` adds signed query parameters — used for the S3 response-header
// overrides (`response-content-disposition`) that let a browser download straight
// from R2 with an attachment filename instead of streaming through the worker.
async function r2PresignGet(bucket, key, accessKeyId, secretKey, accountId, expiresSec = 3600, extraQuery = null) {
  const host = r2S3Host(accountId, bucket)
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '')
  const timeStr = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'
  const region = 'auto'
  const service = 's3'
  const credentialScope = `${dateStr}/${region}/${service}/aws4_request`
  const signedHeaders = 'host'

  // RFC3986-encode each path segment (R2 keys can contain spaces, parens, etc.)
  const encodePathSegment = (s) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const encodedKey = String(key).split('/').map(encodePathSegment).join('/')
  const canonicalUri = `/${bucket}/${encodedKey}`

  const queryParams = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${credentialScope}`,
    'X-Amz-Date': timeStr,
    'X-Amz-Expires': String(expiresSec),
    'X-Amz-SignedHeaders': signedHeaders,
    ...(extraQuery || {}),
  }
  const canonicalQuery = Object.keys(queryParams).sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
    .join('&')

  const canonicalHeaders = `host:${host}\n`
  const payloadHash = 'UNSIGNED-PAYLOAD'
  const canonicalRequest = ['GET', canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const encoder = new TextEncoder()
  const hashHex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    timeStr,
    credentialScope,
    hashHex(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest))),
  ].join('\n')

  const sign = async (key, data) => {
    const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)))
  }
  const signingKey = await sign(await sign(await sign(await sign(encoder.encode('AWS4' + secretKey), dateStr), region), service), 'aws4_request')
  const signature = hashHex(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    encoder.encode(stringToSign)
  ))

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

// Rewrite an object's metadata in place. S3 has no "patch metadata" verb — the only
// way is a self-referential COPY with metadata-directive REPLACE, which rewrites the
// object with the new x-amz-meta-* set and drops the old one.
async function r2Copy(bucket, key, metadata, contentType, accessKeyId, secretKey, accountId) {
  const sourcePath = `/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
  const extraHeaders = {
    'x-amz-copy-source': sourcePath,
    'x-amz-metadata-directive': 'REPLACE',
    ...Object.fromEntries(Object.entries(metadata || {}).map(([k, v]) => [`x-amz-meta-${k}`, String(v)])),
  }
  if (contentType) extraHeaders['content-type'] = contentType
  const { url, headers } = await signR2Request('PUT', bucket, key, accessKeyId, secretKey, accountId, null, extraHeaders)
  return fetch(url, { method: 'PUT', headers })
}

// SigV4 variant that signs a query string as part of the canonical request.
// signR2Request always signs an empty query, which is fine for plain object ops but
// wrong for the multipart calls below — every one of them carries its state in the
// query (`?uploads=`, `?partNumber=&uploadId=`), so the query must be signed or R2
// rejects the signature. Returns { url, headers } rather than performing the fetch.
async function signR2RequestQS(method, bucket, key, queryString, accessKeyId, secretKey, accountId, body = null, extraHeaders = null) {
  const host = r2S3Host(accountId, bucket)
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '')
  const timeStr = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'

  const payloadHash = body
    ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof body === 'string' ? new TextEncoder().encode(body) : body))).map(b => b.toString(16).padStart(2, '0')).join('')
    : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

  const headers = { host, 'x-amz-date': timeStr, 'x-amz-content-sha256': payloadHash }
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers[k.toLowerCase()] = String(v)

  const signedHeaderKeys = Object.keys(headers).sort()
  const signedHeaders = signedHeaderKeys.join(';')
  const canonicalHeaders = signedHeaderKeys.map(k => `${k}:${headers[k]}`).join('\n') + '\n'
  const canonicalRequest = [method, `/${bucket}/${key}`, queryString || '', canonicalHeaders, signedHeaders, payloadHash].join('\n')

  const encoder = new TextEncoder()
  const credentialScope = `${dateStr}/auto/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', timeStr, credentialScope,
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest)))).map(b => b.toString(16).padStart(2, '0')).join('')
  ].join('\n')

  const sign = async (k, data) => {
    const cryptoKey = await crypto.subtle.importKey('raw', typeof k === 'string' ? encoder.encode(k) : k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(data)))
  }
  const signingKey = await sign(await sign(await sign(await sign(encoder.encode('AWS4' + secretKey), dateStr), 'auto'), 's3'), 'aws4_request')
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    encoder.encode(stringToSign)
  ))).map(b => b.toString(16).padStart(2, '0')).join('')

  return {
    url: `https://${host}/${bucket}/${key}${queryString ? '?' + queryString : ''}`,
    headers: { ...headers, 'Authorization': `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}` },
  }
}

// ── S3 multipart upload over REST ─────────────────────────────────────────────
// The native `env.MEETING_RECORDINGS.createMultipartUpload` binding can only reach
// the shared bucket — a Worker cannot bind a foreign account's R2. Founder uploads
// land in the founder's OWN bucket, so those go over the S3 REST API with the
// founder's own access key, which means hand-rolling the three-call multipart dance.
async function r2CreateMultipartUpload(bucket, key, contentType, metadata, accessKeyId, secretKey, accountId) {
  const extraHeaders = {
    'content-type': contentType,
    ...Object.fromEntries(Object.entries(metadata || {}).map(([k, v]) => [`x-amz-meta-${k}`, String(v)])),
  }
  const { url, headers } = await signR2RequestQS('POST', bucket, key, 'uploads=', accessKeyId, secretKey, accountId, null, extraHeaders)
  const res = await fetch(url, { method: 'POST', headers })
  const text = await res.text()
  if (!res.ok) return { ok: false, status: res.status, error: text.slice(0, 300) }
  const m = text.match(/<UploadId>([^<]+)<\/UploadId>/)
  if (!m) return { ok: false, status: res.status, error: 'No UploadId in CreateMultipartUpload response' }
  return { ok: true, uploadId: m[1] }
}

async function r2UploadPart(bucket, key, uploadId, partNumber, body, accessKeyId, secretKey, accountId) {
  const queryString = `partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`
  const { url, headers } = await signR2RequestQS('PUT', bucket, key, queryString, accessKeyId, secretKey, accountId, body)
  const res = await fetch(url, { method: 'PUT', headers, body })
  if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 300) }
  return { ok: true, etag: res.headers.get('etag') }
}

async function r2CompleteMultipartUpload(bucket, key, uploadId, parts, accessKeyId, secretKey, accountId) {
  const xml = `<CompleteMultipartUpload>${parts.map(p => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join('')}</CompleteMultipartUpload>`
  const queryString = `uploadId=${encodeURIComponent(uploadId)}`
  const { url, headers } = await signR2RequestQS('POST', bucket, key, queryString, accessKeyId, secretKey, accountId, xml)
  const res = await fetch(url, { method: 'POST', headers, body: xml })
  if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 300) }
  return { ok: true }
}

async function r2AbortMultipartUpload(bucket, key, uploadId, accessKeyId, secretKey, accountId) {
  const queryString = `uploadId=${encodeURIComponent(uploadId)}`
  const { url, headers } = await signR2RequestQS('DELETE', bucket, key, queryString, accessKeyId, secretKey, accountId)
  const res = await fetch(url, { method: 'DELETE', headers })
  return { ok: res.ok || res.status === 204 }
}

async function r2List(bucket, prefix, accessKeyId, secretKey, accountId) {
  const host = r2S3Host(accountId, bucket)
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '')
  const timeStr = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'
  // SigV4 requires canonical query params sorted by name: list-type, max-keys, prefix.
  const queryString = `list-type=2&max-keys=1000&prefix=${encodeURIComponent(prefix)}`
  const payloadHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${timeStr}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = ['GET', `/${bucket}`, queryString, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const encoder = new TextEncoder()
  const credentialScope = `${dateStr}/auto/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', timeStr, credentialScope,
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest)))).map(b => b.toString(16).padStart(2, '0')).join('')
  ].join('\n')
  const sign = async (key, data) => {
    const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)))
  }
  const signingKey = await sign(await sign(await sign(await sign(encoder.encode('AWS4' + secretKey), dateStr), 'auto'), 's3'), 'aws4_request')
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    encoder.encode(stringToSign)
  ))).map(b => b.toString(16).padStart(2, '0')).join('')
  const res = await fetch(`https://${host}/${bucket}?${queryString}`, {
    headers: {
      'host': host,
      'x-amz-date': timeStr,
      'x-amz-content-sha256': payloadHash,
      'Authorization': `AWS4-HMAC-SHA256 Credential=${secretKey}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}`.replace(secretKey, accessKeyId),
    }
  })
  return res
}

function sanitizeUploadName(value) {
  return String(value || '')
    .trim()
    .replace(/[^\w.\- ]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
}

// What may be uploaded into recordings/. Audio is allowed alongside video so a
// podcast/voice recording made in the browser lands in the same library, with the
// same listing, sharing, download and transcription paths as a meeting video —
// nothing downstream inspects the media type, it keys off the R2 object.
function isUploadableRecordingType(contentType) {
  const t = String(contentType || '').toLowerCase()
  return t.startsWith('video/') || t.startsWith('audio/')
}

function buildManualRecordingTarget(filename, contentType, subFolder = '') {
  const originalName = sanitizeUploadName(filename || 'upload.mp4')
  const fallbackBase = `manual-upload-${Date.now()}`
  const preferredName = originalName || fallbackBase
  const hasExtension = /\.[A-Za-z0-9]{2,6}$/.test(preferredName)
  const defaultExt = (String(contentType || 'video/mp4').split('/')[1] || 'mp4').replace(/[^A-Za-z0-9]/g, '') || 'mp4'
  const finalName = hasExtension ? preferredName : `${preferredName}.${defaultExt}`
  // Optional sub-folder under recordings/ (e.g. 'academy' for training videos shown in the Learn tab).
  const folder = String(subFolder || '').replace(/[^a-z0-9-]/gi, '').toLowerCase()
  const prefix = folder ? `recordings/${folder}/` : 'recordings/'
  return {
    name: finalName,
    key: `${prefix}${finalName}`,
  }
}

function normalizeRecordingMetadata(customMetadata = {}) {
  const title = String(customMetadata.title || '').trim()
  const labels = String(customMetadata.labels || '')
    .split(',')
    .map((label) => label.trim())
    .filter(Boolean)
  const thumbnailUrl = String(customMetadata.thumbnailUrl || '').trim()
  return { title, labels, thumbnailUrl }
}

async function validateWorkerApiToken(request, env) {
  const apiToken = request.headers.get('X-API-Token')
  if (!apiToken) return { valid: false, error: 'Missing X-API-Token header' }

  if (env.GEMINI_STUDIO_API_TOKEN && apiToken === env.GEMINI_STUDIO_API_TOKEN) {
    return { valid: true, userId: 'studio-integration', role: 'Service', source: 'env', scopes: ['ai:chat'] }
  }

  try {
    const configUser = await env.vegvisr_org
      .prepare('SELECT email, user_id, Role, Systemowner FROM config WHERE emailVerificationToken = ?')
      .bind(apiToken)
      .first()
    if (configUser) {
      return {
        valid: true,
        userId: configUser.user_id,
        email: configUser.email,
        role: configUser.Role,
        isSystemOwner: configUser.Systemowner === 1,
        source: 'config',
        scopes: ['ai:chat'],
      }
    }

    const tokenHash = await hashStringSha256(apiToken)
    const tokenRecord = await env.vegvisr_org
      .prepare('SELECT id, user_id, scopes, is_active, expires_at FROM api_tokens WHERE token = ?')
      .bind(tokenHash)
      .first()
    if (!tokenRecord) return { valid: false, error: 'Invalid X-API-Token' }
    if (!tokenRecord.is_active) return { valid: false, error: 'API token is inactive' }
    if (tokenRecord.expires_at && new Date(tokenRecord.expires_at) <= new Date()) return { valid: false, error: 'API token has expired' }

    let scopes = []
    try { scopes = tokenRecord.scopes ? JSON.parse(tokenRecord.scopes) : [] } catch { scopes = [] }

    return { valid: true, userId: tokenRecord.user_id, source: 'api_tokens', scopes }
  } catch (e) {
    return { valid: false, error: 'Token validation error: ' + e.message }
  }
}

// Resolve which user's data this request should operate on.
// - If no `asUser` is supplied (query param or body), use the caller's own email.
// - If `asUser` is supplied AND caller is Superadmin, use that email.
// - Otherwise refuse.
async function resolveEffectiveEmail(request, auth, asUserOverride) {
  let asUser = asUserOverride
  if (!asUser) {
    try {
      const url = new URL(request.url)
      asUser = url.searchParams.get('asUser')
    } catch {}
  }
  if (!asUser || asUser === auth.email) {
    return { ok: true, email: auth.email, isImpersonating: false }
  }
  if (auth.role !== 'Superadmin') {
    return { ok: false, status: 403, error: 'Superadmin access required to act on behalf of another user' }
  }
  return { ok: true, email: asUser, isImpersonating: true }
}

// ── Transcript sidecars ─────────────────────────────────────────────────────
// A transcript is stored as its own small object NEXT TO the recording:
//   recordings/<name>.mp4  ->  recordings/<name>.mp4.transcript.json
// Why a sidecar and not metadata on the recording: R2 custom metadata is capped around 2 KB (a
// meeting transcript is tens of KB), and the metadata route updates a field by downloading and
// re-uploading the whole object — 799 MB of video rewritten to save a text field. The sidecar also
// lands in the OWNER'S account: own-R2 users keep their transcripts in their own bucket, which is
// the whole point of per-user Cloudflare accounts. RealtimeKit-only recordings have no bucket at
// all, so saving refuses and says to sync to R2 first rather than writing somewhere else.
const TRANSCRIPT_SUFFIX = '.transcript.json'
function transcriptKeyFor(recordingKey) {
  return `${String(recordingKey || '')}${TRANSCRIPT_SUFFIX}`
}
function isTranscriptKey(key) {
  return String(key || '').endsWith(TRANSCRIPT_SUFFIX)
}
function recordingKeyFromTranscriptKey(key) {
  const k = String(key || '')
  return isTranscriptKey(k) ? k.slice(0, -TRANSCRIPT_SUFFIX.length) : k
}
// Split a raw R2 listing into the recordings to show and the set of keys that HAVE a transcript,
// so the listing never shows a sidecar as if it were a recording (it would have no playable video)
// and the UI can tell which recordings already carry saved text — both from the one listing call
// that already happens.
function partitionTranscriptKeys(keys) {
  const recordings = [], transcripts = new Set()
  for (const key of keys || []) {
    if (isTranscriptKey(key)) transcripts.add(recordingKeyFromTranscriptKey(key))
    else recordings.push(key)
  }
  return { recordings, transcripts }
}

// ── Ownership gate for the LEGACY shared bucket ─────────────────────────────
// Objects in the shared MEETING_RECORDINGS bucket are commingled from the era
// when the whole system ran in one central account. Neither the listing nor the
// download checked who was asking, so any account holding an API token could
// enumerate and fetch every file in it. Recording keys are
// `<prefix>/<meetingId>_<timestamp>.<ext>`, so meeting_ownership resolves the
// real owner. Keys carrying no meeting id (manual uploads, named legacy files)
// have no owner to check against and stay Superadmin-only — which is also the
// only way they can have got into that bucket.
//
// The rule deliberately mirrors the RealtimeKit branch's `filterByOwnership`:
// a Superadmin viewing their own (non-impersonated) account keeps the full
// legacy view; everyone else, impersonation included, sees only what they own.
const SHARED_KEY_MEETING_ID = /(?:^|\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\d+\./i

function meetingIdFromSharedKey(key) {
  const m = SHARED_KEY_MEETING_ID.exec(String(key || ''))
  return m ? m[1].toLowerCase() : null
}

async function canReadSharedRecording(key, auth, eff, env) {
  if (auth.role === 'Superadmin' && !eff.isImpersonating) return true
  const meetingId = meetingIdFromSharedKey(key)
  if (!meetingId) return false
  try {
    const row = await env.vegvisr_org
      .prepare('SELECT 1 AS ok FROM meeting_ownership WHERE meeting_id = ? AND lower(owner_email) = lower(?) LIMIT 1')
      .bind(meetingId, eff.email || '').first()
    return !!row
  } catch (e) {
    // Fail closed — an unavailable ownership table must not open the bucket.
    console.error('meeting_ownership check failed:', e)
    return false
  }
}

// Recording-management actions (rename, edit metadata, delete) operate ONLY on
// the caller's own bucket (asUser stays Superadmin-only) and are allowed for
// both Admin and Superadmin. Manual multipart upload stays Superadmin-only
// until it supports per-user buckets.
function canManageRecordings(role) {
  return role === 'Superadmin' || role === 'Admin'
}

// Parse JSON, returning null instead of throwing on malformed input.
function safeJsonParse(str) {
  try { return JSON.parse(str) } catch { return null }
}

// Coerce a date input to an ISO 8601 string, or '' when empty/invalid.
// Accepts ISO strings, date-only strings, or epoch ms.
function normalizeIsoOrEmpty(value) {
  if (value === null || value === undefined || value === '') return ''
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString()
}

// Custom room slugs are owner-scoped (create stamps owner_email = caller; list
// filters by owner_email; update/delete/share-token re-check ownership), so an
// Admin may manage their OWN slugs alongside Superadmin without seeing others'.
// Does this caller own the meeting a slug is about to point at? A slug is a door into a meeting:
// its allowlist and its share links let people in WITHOUT login, with a participant token minted
// by this worker. Until 2026-11-15 slugs/create and slugs/update accepted ANY meetingId, so an
// Admin could put a door on someone else's room. Owning means the caller's personal or team room,
// or a meeting_ownership row. No Superadmin exception (as for open-room/toggle). Fails CLOSED.
async function callerOwnsMeeting(email, meetingId, env) {
  const id = String(meetingId || '')
  if (!email || !id) return false
  try {
    const own = await env.vegvisr_org
      .prepare('SELECT 1 AS ok FROM meeting_ownership WHERE meeting_id = ? AND lower(owner_email) = lower(?) LIMIT 1')
      .bind(id, email).first()
    if (own) return true
    const row = await env.vegvisr_org
      .prepare("SELECT json_extract(data, '$.realtime') as realtime FROM config WHERE lower(email) = lower(?)")
      .bind(email).first()
    if (!row?.realtime) return false
    const rt = JSON.parse(row.realtime)
    return rt.personalMeetingId === id || rt.teamMeetingId === id
  } catch (e) {
    console.error('callerOwnsMeeting failed (refusing):', e)
    return false
  }
}

function canManageSlugs(role) {
  return role === 'Superadmin' || role === 'Admin'
}

// ── Removals: preview, then confirm (decision D3 = B, 2026-11-15) ───────────────────────────────
// Three actions take something away: revoking a share link, deleting a slug, closing a meeting.
// The app does them behind a button a person presses. A chat tool (Agent-Builder rt_*, MCP
// realtime_*) has no button, so for tools they exist ONLY as this pair:
//
//   POST /realtime/removals/preview  { action, id }      → what would happen + confirmToken
//   POST /realtime/removals/confirm  { confirmToken }    → does exactly that
//
// The confirm step cannot be reached without a preview: the token is an HMAC keyed with the
// caller's own session token (which no tool ever shows a model), it names one action on one
// target, it dies after 10 minutes, and it is refused when the target changed after the preview.
// confirm does not carry its own rules — it calls the app's endpoint (DELETE /realtime/slugs/{id},
// DELETE /realtime/share-tokens/{id}, POST /realtime/close-meeting), so who may remove what is
// decided in one place. Those three raw endpoints are deliberately NOT in the OpenAPI spec
// (test-openapi-surface.mjs): in the spec they would become chat tools with no confirm step.
const REMOVAL_ACTIONS = ['revoke_share_link', 'delete_slug', 'close_meeting']
const REMOVAL_TTL_MS = 10 * 60 * 1000

function b64urlFromBytes(bytes) {
  let bin = ''
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function textFromB64url(s) {
  const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}
async function removalSignature(sessionToken, payload) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`removal-confirm-v1:${sessionToken}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return b64urlFromBytes(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)))
}
async function removalStateHash(state) {
  return b64urlFromBytes(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(state)))).slice(0, 22)
}

// Who may close a meeting. Shared by POST /realtime/close-meeting and the removal preview.
// Returns null when allowed, else { status, error }.
async function closeMeetingRefusal(auth, meetingId, env) {
  if (auth.email && env.vegvisr_org) {
    try {
      const configRow = await env.vegvisr_org.prepare("SELECT json_extract(data, '$.realtime') as realtime FROM config WHERE email = ?").bind(auth.email).first()
      if (configRow?.realtime) {
        const rt = JSON.parse(configRow.realtime)
        if (rt.personalMeetingId === meetingId || rt.teamMeetingId === meetingId) {
          return { status: 403, error: 'Cannot close a permanent room (personal or team).' }
        }
      }
    } catch (_) {}
  }
  // The meeting's owner (meeting_ownership) or a Superadmin. Until 2026-11-15 there was no check
  // at all — any signed-in user could set any meeting INACTIVE by id. Fails CLOSED: no ownership
  // row, or an unreadable table, is a refusal. A meeting created before ownership was recorded
  // can be closed by a Superadmin only.
  if (auth.role !== 'Superadmin') {
    let owns = false
    try {
      const row = await env.vegvisr_org
        .prepare('SELECT 1 AS ok FROM meeting_ownership WHERE meeting_id = ? AND lower(owner_email) = lower(?) LIMIT 1')
        .bind(String(meetingId), auth.email || '').first()
      owns = !!row
    } catch (e) { console.error('/realtime/close-meeting: meeting_ownership check failed:', e) }
    if (!owns) return { status: 403, error: 'Only the owner of this meeting can close it.' }
  }
  return null
}

// What a removal would do, read fresh. Returns { status, error } or
// { targetId, summary, effects, details, done, state } — `state` is everything that, if it
// changed between preview and confirm, makes the preview a description of something else.
async function describeRemoval(auth, action, rawId, env) {
  const nowIso = new Date().toISOString()
  const when = (iso) => String(iso || '').replace('T', ' ').slice(0, 16) + ' UTC'

  if (action === 'revoke_share_link' || action === 'delete_slug') {
    if (!canManageSlugs(auth.role)) return { status: 403, error: 'Forbidden: Admin or Superadmin role required' }
  }

  if (action === 'revoke_share_link') {
    // Accepts the token id or the whole share link (…/<slug>?t=<id>).
    let tokenId = String(rawId).trim()
    const m = tokenId.match(/[?&]t=([^&#\s]+)/)
    if (m) tokenId = decodeURIComponent(m[1])
    const row = await env.vegvisr_org
      .prepare(`SELECT t.id, t.valid_from, t.valid_until, t.revoked_at, s.slug, s.owner_email, s.active
                FROM slug_share_tokens t JOIN custom_room_slugs s ON s.id = t.slug_id WHERE t.id = ?`)
      .bind(tokenId).first()
    if (!row) return { status: 404, error: 'Share link not found' }
    if (row.owner_email !== auth.email) return { status: 403, error: 'Forbidden: You do not own this share link' }
    if (row.revoked_at) return { status: 409, error: 'This share link is already revoked. Nothing to do.' }
    const linkState = !row.active ? 'dead already — its slug is deleted'
      : nowIso < row.valid_from ? 'not valid yet'
      : nowIso > row.valid_until ? 'expired already'
      : 'VALID RIGHT NOW'
    return {
      targetId: row.id,
      summary: `Revoke the share link for realtime.vegvisr.org/${row.slug} (window ${when(row.valid_from)} – ${when(row.valid_until)}; ${linkState}).`,
      effects: [
        'The link stops working at once for everyone who has it.',
        "People on the slug's list still get in with their e-mail address.",
        'Other share links for the same slug keep working.',
        'A revoked link cannot be restored. A new one can be made.',
      ],
      details: { slug: row.slug, url: `https://realtime.vegvisr.org/${row.slug}?t=${row.id}`, validFrom: row.valid_from, validUntil: row.valid_until, linkState },
      done: `Share link for realtime.vegvisr.org/${row.slug} revoked.`,
      state: `${row.id}|${row.revoked_at || ''}`,
    }
  }

  if (action === 'delete_slug') {
    const slugId = String(rawId).trim()
    const row = await env.vegvisr_org
      .prepare('SELECT id, slug, meeting_id, owner_email, allowed_emails, active, scheduled_start_at FROM custom_room_slugs WHERE id = ?')
      .bind(slugId).first()
    if (!row) return { status: 404, error: 'Slug not found' }
    if (row.owner_email !== auth.email) return { status: 403, error: 'Forbidden: You do not own this slug' }
    if (!row.active) return { status: 409, error: 'This slug is already deleted. Nothing to do.' }
    let allowed = []
    try { allowed = JSON.parse(row.allowed_emails) || [] } catch (_) {}
    const links = await env.vegvisr_org
      .prepare('SELECT COUNT(*) AS n FROM slug_share_tokens WHERE slug_id = ? AND revoked_at IS NULL AND valid_until > ?')
      .bind(slugId, nowIso).first()
    const liveLinks = Number(links?.n || 0)
    return {
      targetId: row.id,
      summary: `Delete the invitation address realtime.vegvisr.org/${row.slug} (${allowed.length} ${allowed.length === 1 ? 'person' : 'people'} on its list).`,
      effects: [
        `The address stops letting anyone in at once: ${allowed.length ? allowed.join(', ') : 'nobody is on the list'}.`,
        ...(liveLinks ? [`${liveLinks} share link${liveLinks === 1 ? '' : 's'} not yet expired stop${liveLinks === 1 ? 's' : ''} working too.`] : []),
        `The name "${row.slug}" can never be used again, also not by you.`,
        'The room itself, its meetings and its recordings are not touched.',
        'There is no undo.',
      ],
      details: { slug: row.slug, url: `https://realtime.vegvisr.org/${row.slug}`, meetingId: row.meeting_id, allowedEmails: allowed, scheduledStartAt: row.scheduled_start_at || null, liveShareLinks: liveLinks },
      done: `Invitation address realtime.vegvisr.org/${row.slug} deleted.`,
      state: `${row.id}|${row.active}|${row.meeting_id}|${row.allowed_emails}`,
    }
  }

  if (action === 'close_meeting') {
    const meetingId = String(rawId).trim()
    const refusal = await closeMeetingRefusal(auth, meetingId, env)
    if (refusal) return refusal
    const { appId, accountId, apiToken } = await getMeetingOwnerCredentials(meetingId, env)
    if (!appId || !accountId || !apiToken) return { status: 500, error: 'RealtimeKit not configured on server' }
    const rt = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(meetingId)}`,
      { headers: { Authorization: `Bearer ${apiToken}` } }
    )
    if (rt.status === 404) return { status: 404, error: 'Meeting not found' }
    if (!rt.ok) return { status: 502, error: 'RealtimeKit API error' }
    const meeting = (await rt.json().catch(() => ({})))?.data || {}
    if (meeting.status === 'INACTIVE') return { status: 409, error: 'This meeting is already closed. Nothing to do.' }
    let owner = null
    let slugs = []
    let openRoom = null
    try { owner = await env.vegvisr_org.prepare('SELECT owner_email, room_type FROM meeting_ownership WHERE meeting_id = ?').bind(meetingId).first() } catch (_) {}
    try { slugs = ((await env.vegvisr_org.prepare('SELECT slug FROM custom_room_slugs WHERE meeting_id = ? AND active = 1').bind(meetingId).all()).results || []).map((r) => r.slug) } catch (_) {}
    try { openRoom = await env.vegvisr_org.prepare('SELECT is_default FROM realtime_open_rooms WHERE meeting_id = ?').bind(meetingId).first() } catch (_) {}
    const title = meeting.title ? `"${meeting.title}"` : 'the untitled meeting'
    const others = owner?.owner_email && String(owner.owner_email).toLowerCase() !== String(auth.email || '').toLowerCase()
    return {
      targetId: meetingId,
      summary: `Close ${title} (${meetingId}).`,
      effects: [
        ...(others ? [`WARNING: this meeting belongs to ${owner.owner_email}, not to you${owner.room_type && owner.room_type !== 'adhoc' ? ` — it is their permanent ${owner.room_type} room` : ''}.`] : []),
        ...(!owner ? ['WARNING: no owner is recorded for this meeting.'] : []),
        'The meeting is set INACTIVE: nobody can join it through any link.',
        ...(slugs.length ? [`These invitation addresses lead to it and stop letting people in: ${slugs.map((x) => `realtime.vegvisr.org/${x}`).join(', ')}.`] : []),
        ...(openRoom ? [`It is an open room${openRoom.is_default ? ' and the platform default' : ''}: the guest link stops working.`] : []),
        'Recordings already made are kept.',
        'Nothing in the app or in these tools opens a closed meeting again.',
      ],
      details: { meetingId, title: meeting.title || null, status: meeting.status || null, ownerEmail: owner?.owner_email || null, roomType: owner?.room_type || null, slugs, openRoom: !!openRoom },
      done: `Meeting ${title} closed.`,
      // The slugs and the open room are in the state too: the preview names what dies with the
      // meeting, so a slug added after the preview makes it a description of something else.
      state: `${meetingId}|${meeting.status || ''}|${[...slugs].sort().join(',')}|${openRoom ? `open${openRoom.is_default ? '-default' : ''}` : ''}`,
    }
  }

  return { status: 400, error: `action must be one of: ${REMOVAL_ACTIONS.join(', ')}` }
}

// OpenAPI 3.1 spec — curated READ subset, so this worker can be registered in
// graph_system_registry and its read endpoints auto-exposed as agent tools.
// operationId → tool name (with the registry node's tool_prefix, e.g. rt_).
// Auth is X-API-Token (the caller's emailVerificationToken); the endpoints
// resolve the user from the token via validateWorkerApiToken.
function buildRealtimeOpenApiSpec(origin) {
  const okJson = (desc) => ({ 200: { description: desc, content: { 'application/json': { schema: { type: 'object' } } } } })
  // A response whose fields are spelled out. The MCP realtime_* tools (dev-worker/realtime-service.js)
  // are written from these shapes, so a field renamed in a handler must be renamed here too.
  const jsonBody = (properties, required = []) => ({ required: true, content: { 'application/json': { schema: { type: 'object', properties, ...(required.length ? { required } : {}) } } } })
  const okShape = (desc, properties) => ({ 200: { description: desc, content: { 'application/json': { schema: { type: 'object', properties } } } } })
  return {
    openapi: '3.1.0',
    info: {
      title: 'Realtime Worker API (documented subset)',
      version: '1.0.0',
      description: 'The endpoints of the Vegvisr realtime worker whose request and response shapes are written down: rooms, meetings, open rooms, waiting room, recordings, transcripts, slugs. The MCP realtime_* tools are built from this document. Auth: X-API-Token header (the caller\'s emailVerificationToken).',
    },
    servers: [{ url: origin }],
    security: [{ apiToken: [] }],
    paths: {
      '/realtime/openapi.json': {
        get: { operationId: 'getRealtimeOpenApiSpec', summary: 'This OpenAPI spec', security: [], responses: okJson('OpenAPI 3.1 specification') },
      },
      '/realtime/recordings/academy': {
        get: {
          operationId: 'getAcademyRecordings',
          summary: 'List academy recordings — the World Founder Learn-tab video feed',
          parameters: [{ name: 'admin', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional admin flag' }],
          responses: okJson('Academy recordings list'),
        },
      },
      '/realtime/recordings': {
        get: {
          operationId: 'listRecordings',
          summary: 'List the authenticated user\'s recordings. A Superadmin\'s own view is unfiltered over the shared store. Three kinds of item, told apart by `source`: "r2" / "r2-own" (stored file), "stream" (stored Cloudflare Stream copy), "realtimekit" (still in RealtimeKit cloud, not synced; `key` is the RealtimeKit recording id and there is no playUrl)',
          responses: okShape('Recordings list', {
            success: { type: 'boolean' },
            recordings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  key: { type: 'string', description: 'R2 key ("recordings/…", "stream-recordings/…"), or the RealtimeKit recording id when source is "realtimekit"' },
                  name: { type: 'string' },
                  size: { type: 'integer', description: 'Bytes' },
                  uploaded: { type: 'string', description: 'ISO time the file was stored, or the recording stopped' },
                  source: { type: 'string', enum: ['r2', 'r2-own', 'stream', 'realtimekit'] },
                  type: { type: 'string', description: 'Stored items only: "stream" or "realtime"; absent on plain shared-bucket files' },
                  playUrl: { type: 'string', description: 'Stored items only' },
                  playUrlPermanent: { type: 'boolean', description: 'Stored items only. false = playUrl is a 1 h presign' },
                  title: { type: 'string', description: 'Stored items only; empty when unset' },
                  labels: { type: 'array', items: { type: 'string' }, description: 'Stored items only' },
                  thumbnailUrl: { type: 'string' },
                  hasTranscript: { type: 'boolean', description: 'Own-bucket items only' },
                  duration: { type: 'number', description: 'realtimekit only: seconds' },
                  meetingId: { type: 'string', description: 'realtimekit only' },
                  meetingTitle: { type: ['string', 'null'], description: 'realtimekit only' },
                  status: { type: 'string', description: 'realtimekit only, e.g. UPLOADED' },
                  download_url: { type: 'string', description: 'realtimekit only: expiring bearer link' },
                  download_url_expiry: { type: 'string' },
                  error: { type: ['string', 'null'], description: 'realtimekit only' },
                  ownerEmail: { type: ['string', 'null'], description: 'realtimekit only' },
                },
              },
            },
          }),
        },
      },
      '/realtime/recordings/play-url': {
        get: {
          operationId: 'getRecordingPlayUrl',
          summary: 'A playback URL for a stored recording key. The key is not checked for existence, and any key not starting with "recordings/" gets that prefix added — so pass only "recordings/…" keys taken from the recordings list',
          parameters: [
            { name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'Recording R2 key' },
            { name: 'expires', in: 'query', required: false, schema: { type: 'integer' }, description: 'URL TTL in seconds, 60–86400, default 3600. Only applies to a presigned URL' },
          ],
          responses: okShape('Playback URL', {
            success: { type: 'boolean' },
            url: { type: 'string' },
            source: { type: 'string', enum: ['r2', 'r2-own'] },
            expiresAt: { type: ['string', 'null'], description: 'null = the URL does not expire' },
          }),
        },
      },
      '/realtime/recordings/transcript': {
        get: {
          operationId: 'getRecordingTranscript',
          summary: 'The transcript saved beside a stored recording. found=false when none is saved. 409 when the recording has no storage bucket (RealtimeKit cloud only)',
          parameters: [
            { name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'R2 key of the recording, not of the transcript' },
          ],
          responses: okShape('Transcript, or found=false', {
            success: { type: 'boolean' },
            key: { type: 'string' },
            found: { type: 'boolean' },
            text: { type: 'string' },
            chars: { type: 'integer' },
            model: { type: ['string', 'null'] },
            source: { type: ['string', 'null'] },
            savedBy: { type: 'string' },
            savedAt: { type: 'string' },
          }),
        },
      },
      '/realtime/slugs': {
        get: {
          operationId: 'listSlugs',
          summary: 'The authenticated user\'s active custom room slugs. Admin or Superadmin role required (403 otherwise)',
          responses: okShape('Active slugs, newest first', {
            success: { type: 'boolean' },
            slugs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  slug: { type: 'string' },
                  meetingId: { type: 'string' },
                  ownerEmail: { type: 'string' },
                  allowedEmails: { type: 'array', items: { type: 'string' } },
                  active: { type: 'boolean' },
                  createdAt: { type: 'string' },
                  scheduledStartAt: { type: ['string', 'null'] },
                },
              },
            },
          }),
        },
      },
      '/realtime/list-meetings': {
        get: {
          operationId: 'listMeetings',
          summary: 'The authenticated user\'s ad-hoc meetings (the personal and team room are left out — see my-rooms). On the shared RealtimeKit app a caller sees only meetings meeting_ownership records as theirs; a Superadmin, and a user on their own RealtimeKit app, see every meeting in the app',
          responses: okShape('Meetings list', {
            success: { type: 'boolean' },
            filteredByOwner: { type: 'boolean', description: 'true = only the caller\'s own meetings are listed' },
            meetings: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string', description: 'Absent when the meeting has no title' },
                  status: { type: 'string', enum: ['ACTIVE', 'INACTIVE'] },
                  created_at: { type: 'string' },
                  updated_at: { type: 'string' },
                },
              },
            },
          }),
        },
      },
      '/realtime/slugs/create': {
        post: {
          operationId: 'createSlug',
          summary: 'Create a custom room address (realtime.vegvisr.org/<slug>) that lets the listed e-mail addresses into one of the caller\'s OWN rooms or meetings. Admin or Superadmin. 403 for a meeting the caller does not own, 409 when the slug is taken (a deleted slug stays taken)',
          requestBody: jsonBody({
            slug: { type: 'string', description: '3-50 characters: a-z, 0-9 and single hyphens, not at the ends' },
            meetingId: { type: 'string' },
            allowedEmails: { type: 'array', items: { type: 'string' }, description: 'At least one' },
            scheduledStartAt: { type: ['string', 'null'], description: 'Meeting time, ISO 8601. Needed before a share link can be made' },
          }, ['slug', 'meetingId', 'allowedEmails']),
          responses: { 201: { description: 'The new slug', content: { 'application/json': { schema: { type: 'object', properties: {
            success: { type: 'boolean' }, slugId: { type: 'string' }, slug: { type: 'string' }, meetingId: { type: 'string' },
            url: { type: 'string' }, scheduledStartAt: { type: ['string', 'null'] },
          } } } } } },
        },
      },
      '/realtime/slugs/{slugId}/update': {
        post: {
          operationId: 'updateSlug',
          summary: 'Change one of the caller\'s own slugs. Only the fields sent are changed. allowedEmails REPLACES the whole list; addEmails / removeEmails change it without resending it (not together with allowedEmails). scheduledStartAt null or "" clears the meeting time. meetingId must be a room the caller owns',
          parameters: [{ name: 'slugId', in: 'path', required: true, schema: { type: 'string' }, description: 'The slug id (not the slug text), from the slugs list' }],
          requestBody: jsonBody({
            allowedEmails: { type: 'array', items: { type: 'string' } },
            addEmails: { type: 'array', items: { type: 'string' } },
            removeEmails: { type: 'array', items: { type: 'string' } },
            scheduledStartAt: { type: ['string', 'null'] },
            meetingId: { type: 'string' },
          }),
          responses: okShape('The slug as it now stands', {
            success: { type: 'boolean' },
            slug: { type: 'object', properties: {
              id: { type: 'string' }, slug: { type: 'string' }, meetingId: { type: 'string' },
              allowedEmails: { type: 'array', items: { type: 'string' } }, scheduledStartAt: { type: ['string', 'null'] },
            } },
          }),
        },
      },
      '/realtime/slugs/{slugId}/share-token': {
        post: {
          operationId: 'mintSlugShareToken',
          summary: 'Make a share link for one of the caller\'s own slugs. ANYONE holding the link can enter the meeting without login and without being on the allowlist, from 1 hour before to 1 hour after the slug\'s meeting time. 400 when the slug has no meeting time. Each call makes a new link; earlier ones stay valid',
          parameters: [{ name: 'slugId', in: 'path', required: true, schema: { type: 'string' }, description: 'The slug id, from the slugs list' }],
          requestBody: jsonBody({}),
          responses: { 201: { description: 'The share link', content: { 'application/json': { schema: { type: 'object', properties: {
            success: { type: 'boolean' }, token: { type: 'string' }, url: { type: 'string' },
            validFrom: { type: 'string' }, validUntil: { type: 'string' }, scheduledStartAt: { type: 'string' },
          } } } } } },
        },
      },
      '/realtime/slugs/{slugId}/share-tokens': {
        get: {
          operationId: 'listSlugShareLinks',
          summary: 'The share links of one of the caller\'s own slugs that have not been revoked (expired ones are included — compare validUntil with now). Each url lets ANYONE holding it into the meeting inside its window, so show one only to the slug\'s owner. id is what removals/preview takes for revoke_share_link',
          parameters: [{ name: 'slugId', in: 'path', required: true, schema: { type: 'string' }, description: 'The slug id, from the slugs list' }],
          responses: okShape('Share links, newest first', {
            success: { type: 'boolean' },
            tokens: { type: 'array', items: { type: 'object', properties: {
              id: { type: 'string' }, url: { type: 'string' }, validFrom: { type: 'string' }, validUntil: { type: 'string' }, createdAt: { type: 'string' },
            } } },
          }),
        },
      },
      '/realtime/removals/preview': {
        post: {
          operationId: 'previewRemoval',
          summary: 'STEP 1 of removing something — changes nothing. Says exactly what a removal would do and returns a confirmToken (good for 10 minutes). action revoke_share_link: id is the share link\'s id or the whole link. action delete_slug: id is the slug id (the name can never be reused). action close_meeting: id is the meetingId (a closed meeting cannot be opened again; the personal and team room cannot be closed). Show the user summary and every line of effects, and wait for their yes. 409 when it is already removed',
          requestBody: jsonBody({
            action: { type: 'string', enum: ['revoke_share_link', 'delete_slug', 'close_meeting'] },
            id: { type: 'string', description: 'Share link id or URL, slug id, or meetingId — according to action' },
          }, ['action', 'id']),
          responses: okShape('What would happen', {
            success: { type: 'boolean' },
            nothingChanged: { type: 'boolean', description: 'Always true: a preview removes nothing' },
            action: { type: 'string' },
            targetId: { type: 'string' },
            summary: { type: 'string' },
            effects: { type: 'array', items: { type: 'string' }, description: 'Every consequence, one per line. Show all of them to the user' },
            details: { type: 'object' },
            confirmToken: { type: 'string' },
            expiresAt: { type: 'string' },
          }),
        },
      },
      '/realtime/removals/confirm': {
        post: {
          operationId: 'confirmRemoval',
          summary: 'STEP 2 of removing something — THIS REMOVES IT AND CANNOT BE UNDONE. Takes only the confirmToken from removals/preview and does exactly what that preview described. Call it only after the user has seen the preview\'s summary and effects and said yes to that. 410 when the preview is older than 10 minutes, 409 when the target changed after the preview — preview again in both cases',
          requestBody: jsonBody({ confirmToken: { type: 'string' } }, ['confirmToken']),
          responses: okShape('What was removed', {
            success: { type: 'boolean' },
            action: { type: 'string' },
            targetId: { type: 'string' },
            done: { type: 'string' },
            details: { type: 'object' },
          }),
        },
      },
      '/realtime/create-meeting': {
        post: {
          operationId: 'createMeeting',
          summary: 'Create an ad-hoc meeting in the caller\'s RealtimeKit app and record the caller as its owner. Takes no fields — the meeting has no title until rename-room sets one',
          requestBody: jsonBody({}),
          responses: okShape('The new meeting', {
            success: { type: 'boolean' },
            meetingId: { type: 'string' },
            status: { type: 'string', description: 'ACTIVE' },
          }),
        },
      },
      '/realtime/rename-room': {
        post: {
          operationId: 'renameRoom',
          summary: 'Set the title of a room or meeting the caller owns (personal room, team room, or a meeting in meeting_ownership). 403 otherwise. `asUser` is Superadmin-only',
          requestBody: jsonBody({ meetingId: { type: 'string' }, title: { type: 'string', description: 'Non-empty; trimmed' } }, ['meetingId', 'title']),
          responses: okShape('The room with its new title', {
            success: { type: 'boolean' },
            meetingId: { type: 'string' },
            title: { type: 'string' },
          }),
        },
      },
      '/realtime/toggle-waiting-room': {
        post: {
          operationId: 'toggleWaitingRoom',
          summary: 'Turn the caller\'s waiting room on or off. One setting per account, for all of the caller\'s rooms. Anything but enabled=true turns it off',
          requestBody: jsonBody({ enabled: { type: 'boolean' } }, ['enabled']),
          responses: okShape('The setting', { success: { type: 'boolean' }, waitingRoomEnabled: { type: 'boolean' } }),
        },
      },
      '/realtime/update-waiting-screen': {
        post: {
          operationId: 'updateWaitingScreen',
          summary: 'Set what a guest sees while waiting. A field left out keeps its value; null or an empty string clears it',
          requestBody: jsonBody({
            title: { type: ['string', 'null'] },
            image: { type: ['string', 'null'], description: 'http(s) URL' },
          }),
          responses: okShape('The waiting screen', {
            success: { type: 'boolean' },
            waitingScreen: { type: 'object', properties: { title: { type: ['string', 'null'] }, image: { type: ['string', 'null'] } } },
          }),
        },
      },
      '/realtime/open-room/toggle': {
        post: {
          operationId: 'toggleOpenRoom',
          summary: 'Open one of the caller\'s own meetings to guests without login, or close it. 403 for a meeting the caller does not own. isDefault: true = make it the room the bare ?openroom link leads to (one per platform, System Owner only), false = not the default, omitted = leave the flag as it is. enabled=false on the default room removes the platform default',
          requestBody: jsonBody({
            meetingId: { type: 'string' },
            enabled: { type: 'boolean' },
            isDefault: { type: 'boolean' },
          }, ['meetingId', 'enabled']),
          responses: okShape('The room\'s open state', {
            success: { type: 'boolean' },
            meetingId: { type: 'string' },
            open: { type: 'boolean' },
            isDefault: { type: 'boolean' },
          }),
        },
      },
      '/realtime/my-rooms': {
        get: {
          operationId: 'getMyRooms',
          summary: 'The authenticated user\'s personal and team room. A room id RealtimeKit answers 404 for is cleared from the account by this call; on any other lookup failure the id is kept and its title is null',
          responses: okShape('Personal and team room', {
            success: { type: 'boolean' },
            personalMeetingId: { type: ['string', 'null'] },
            teamMeetingId: { type: ['string', 'null'] },
            personalTitle: { type: ['string', 'null'] },
            teamTitle: { type: ['string', 'null'] },
            displayName: { type: ['string', 'null'] },
            waitingScreen: { type: ['object', 'null'] },
            waitingRoomEnabled: { type: 'boolean' },
          }),
        },
      },
      '/realtime/open-room/status': {
        get: {
          operationId: 'getOpenRoomStatus',
          summary: 'The authenticated user\'s open rooms (joinable by guests without login) and the slugs pointing at them',
          responses: okShape('Open rooms, slugs by meeting id, canSetDefault', {
            success: { type: 'boolean' },
            rooms: {
              type: 'array',
              items: { type: 'object', properties: { meetingId: { type: 'string' }, isDefault: { type: 'boolean' } } },
            },
            slugs: { type: 'object', description: 'Active slugs keyed by meeting id', additionalProperties: { type: 'array', items: { type: 'string' } } },
            canSetDefault: { type: 'boolean' },
          }),
        },
      },
      '/realtime/open-room/info': {
        get: {
          operationId: 'getOpenRoomInfo',
          summary: 'Public: title and host of an open room. 404 when the room does not exist or is not open',
          security: [],
          parameters: [{ name: 'room', in: 'query', required: false, schema: { type: 'string' }, description: 'Slug or meeting id; omit for the platform default open room' }],
          responses: okJson('Open room info'),
        },
      },
    },
    components: {
      securitySchemes: { apiToken: { type: 'apiKey', in: 'header', name: 'X-API-Token' } },
    },
  }
}

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url)
    const pathname = url.pathname

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...corsHeaders, 'Access-Control-Max-Age': '86400' } })
    }

    // ── GET /realtime/openapi.json — spec for registry auto-discovery ──────────
    if ((pathname === '/realtime/openapi.json' || pathname === '/openapi.json') && request.method === 'GET') {
      const origin = request.headers.get('origin') || `https://${url.hostname}`
      return createResponse(JSON.stringify(buildRealtimeOpenApiSpec(origin)))
    }

    // ── GET /realtime/my-rooms ─────────────────────────────────────────────────
    if (pathname === '/realtime/my-rooms' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)

        const row = await env.vegvisr_org
          .prepare("SELECT json_extract(data, '$.realtime') as realtime, display_name FROM config WHERE email = ?")
          .bind(auth.email)
          .first()

        if (!row?.realtime) {
          return createResponse(JSON.stringify({ success: true, personalMeetingId: null, teamMeetingId: null, displayName: row?.display_name || null }))
        }

        const rt = JSON.parse(row.realtime)
        let personalId = rt.personalMeetingId || null
        let teamId = rt.teamMeetingId || null
        let personalTitle = null
        let teamTitle = null

        // Validate the caller's rooms against THEIR OWN RealtimeKit app
        // (falls back to the shared app for users without their own).
        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(auth.email, env)

        if (appId && accountId && apiToken) {
          // `gone` is true ONLY when RealtimeKit answers 404 — the meeting does not exist in this
          // app (measured 2026-11-11: missing meeting → 404, rejected token → 400). Any other
          // failure (auth error, 5xx, network) says nothing about the room, so the id is kept.
          // Before 2026-11-11 every non-OK answer cleared the id, so one temporary Cloudflare
          // error — or a wrong credential, as in the 2026-06-15 incident — erased a user's rooms.
          const fetchRoomInfo = async (meetingId) => {
            if (!meetingId) return { gone: false, title: null }
            try {
              const r = await fetch(
                `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${meetingId}`,
                { headers: { Authorization: `Bearer ${apiToken}` } }
              )
              if (r.status === 404) return { gone: true, title: null }
              if (!r.ok) {
                console.warn(`/realtime/my-rooms: RealtimeKit answered ${r.status} for meeting ${meetingId}; id kept`)
                return { gone: false, title: null }
              }
              const d = await r.json()
              return { gone: false, title: d?.data?.title || null }
            } catch (e) {
              console.warn(`/realtime/my-rooms: RealtimeKit lookup failed for meeting ${meetingId} (${e.message}); id kept`)
              return { gone: false, title: null }
            }
          }

          const [personalInfo, teamInfo] = await Promise.all([fetchRoomInfo(personalId), fetchRoomInfo(teamId)])
          personalTitle = personalInfo.title
          teamTitle = teamInfo.title

          let needsUpdate = false
          if (personalId && personalInfo.gone) { personalId = null; needsUpdate = true }
          if (teamId && teamInfo.gone) { teamId = null; needsUpdate = true }
          if (needsUpdate) {
            const updatedRt = { ...rt, personalMeetingId: personalId, teamMeetingId: teamId }
            await env.vegvisr_org.prepare("UPDATE config SET data = json_set(data, '$.realtime', json(?)) WHERE email = ?")
              .bind(JSON.stringify(updatedRt), auth.email).run()
          }
        }

        return createResponse(JSON.stringify({
          success: true,
          personalMeetingId: personalId,
          teamMeetingId: teamId,
          personalTitle,
          teamTitle,
          displayName: row.display_name || null,
          waitingScreen: rt.waitingScreen || null,
          waitingRoomEnabled: rt.waitingRoomEnabled || false,
        }))
      } catch (e) {
        console.error('Error in /realtime/my-rooms:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/provision-rooms ─────────────────────────────────────────
    if (pathname === '/realtime/provision-rooms' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)

        // Provision the caller's permanent rooms in THEIR OWN RealtimeKit app.
        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(auth.email, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        let bodyDisplayName = null
        try { const body = await request.json(); bodyDisplayName = body?.displayName || null } catch (_) {}

        const row = await env.vegvisr_org
          .prepare("SELECT json_extract(data, '$.realtime') as realtime, display_name FROM config WHERE email = ?")
          .bind(auth.email).first()

        let existing = {}
        if (row?.realtime) { try { existing = JSON.parse(row.realtime) } catch (_) {} }

        const userName = bodyDisplayName || row?.display_name || auth.email.split('@')[0]
        let personalMeetingId = existing.personalMeetingId || null
        let teamMeetingId = existing.teamMeetingId || null

        const isRoomValid = async (meetingId) => {
          if (!meetingId) return false
          try {
            const r = await fetch(
              `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${meetingId}`,
              { headers: { Authorization: `Bearer ${apiToken}` } }
            )
            return r.ok
          } catch { return false }
        }

        const createMeetingId = async () => {
          const resp = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings`,
            { method: 'POST', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }
          )
          if (!resp.ok) {
            // Surface the Cloudflare error code/message so a stale/expired
            // user token (code 10000 = "Authentication error") is diagnosable
            // from the browser console instead of looking like a generic 500.
            const body = await resp.text()
            let cfMsg = body
            try {
              const j = JSON.parse(body)
              const e = j?.errors?.[0]
              if (e) cfMsg = `Cloudflare ${resp.status} code=${e.code} ${e.message}`
            } catch { /* leave raw */ }
            throw new Error(`Failed to create meeting in user's RealtimeKit app (account=${accountId}, app=${appId}): ${cfMsg}`)
          }
          const d = await resp.json()
          return d?.data?.id
        }

        const patchMeetingTitle = async (meetingId, title) => {
          try {
            await fetch(
              `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${meetingId}`,
              { method: 'PATCH', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) }
            )
          } catch (_) {}
        }

        const [personalValid, teamValid] = await Promise.all([isRoomValid(personalMeetingId), isRoomValid(teamMeetingId)])
        if (!personalValid) {
          personalMeetingId = await createMeetingId()
          await patchMeetingTitle(personalMeetingId, `${userName} Personal Meeting Room`)
          try {
            await env.vegvisr_org.prepare('INSERT OR REPLACE INTO meeting_ownership (meeting_id, owner_email, room_type) VALUES (?, ?, ?)')
              .bind(personalMeetingId, auth.email, 'personal').run()
          } catch (e) { console.error('meeting_ownership insert (personal) failed:', e) }
        }
        if (!teamValid) {
          teamMeetingId = await createMeetingId()
          await patchMeetingTitle(teamMeetingId, `${userName} Team Room`)
          try {
            await env.vegvisr_org.prepare('INSERT OR REPLACE INTO meeting_ownership (meeting_id, owner_email, room_type) VALUES (?, ?, ?)')
              .bind(teamMeetingId, auth.email, 'team').run()
          } catch (e) { console.error('meeting_ownership insert (team) failed:', e) }
        }

        const updatedRealtime = { ...existing, personalMeetingId, teamMeetingId }
        await env.vegvisr_org.prepare("UPDATE config SET data = json_set(data, '$.realtime', json(?)) WHERE email = ?")
          .bind(JSON.stringify(updatedRealtime), auth.email).run()

        return createResponse(JSON.stringify({ success: true, personalMeetingId, teamMeetingId }))
      } catch (e) {
        console.error('Error in /realtime/provision-rooms:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/rename-room ─────────────────────────────────────────────
    if (pathname === '/realtime/rename-room' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)

        const body = await request.json()
        const { meetingId, title, asUser } = body || {}
        if (!meetingId || typeof title !== 'string' || !title.trim()) return createResponse(JSON.stringify({ error: 'meetingId and title are required' }), 400)

        const eff = await resolveEffectiveEmail(request, auth, asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const effectiveEmail = eff.email

        // Allow rename if meeting is one of the effective user's permanent rooms…
        const row = await env.vegvisr_org
          .prepare("SELECT json_extract(data, '$.realtime') as realtime FROM config WHERE email = ?")
          .bind(effectiveEmail).first()
        let rt = {}
        if (row?.realtime) { try { rt = JSON.parse(row.realtime) } catch (_) {} }
        let allowed = (meetingId === rt.personalMeetingId || meetingId === rt.teamMeetingId)

        // …or any meeting they own (e.g. ad-hoc meetings recorded under this user).
        if (!allowed) {
          try {
            const ownRow = await env.vegvisr_org
              .prepare('SELECT 1 FROM meeting_ownership WHERE owner_email = ? AND meeting_id = ?')
              .bind(effectiveEmail, meetingId).first()
            if (ownRow) allowed = true
          } catch (_) {}
        }

        if (!allowed) return createResponse(JSON.stringify({ error: 'You can only rename rooms you own' }), 403)

        // The meeting lives in its owner's app — operate there.
        const { appId, accountId, apiToken } = await getMeetingOwnerCredentials(meetingId, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        const patchResp = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${meetingId}`,
          { method: 'PATCH', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title.trim() }) }
        )
        if (!patchResp.ok) {
          const errText = await patchResp.text()
          return createResponse(JSON.stringify({ error: 'Failed to rename room', details: errText }), 502)
        }
        return createResponse(JSON.stringify({ success: true, meetingId, title: title.trim() }))
      } catch (e) {
        console.error('Error in /realtime/rename-room:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/meeting-info ─────────────────────────────────────────────
    if (pathname === '/realtime/meeting-info' && request.method === 'GET') {
      try {
        const meetingId = url.searchParams.get('meetingId')
        if (!meetingId) return createResponse(JSON.stringify({ error: 'meetingId query parameter is required' }), 400)
        if (!env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Database not available' }), 500)

        const rows = await env.vegvisr_org.prepare(
          `SELECT email, display_name, json_extract(data, '$.realtime') as realtime
           FROM config
           WHERE json_extract(data, '$.realtime.personalMeetingId') = ?
              OR json_extract(data, '$.realtime.teamMeetingId') = ?
           LIMIT 1`
        ).bind(meetingId, meetingId).all()

        let hostName = null, waitingTitle = null, waitingImage = null, roomType = null, waitingRoomEnabled = false
        if (rows.results && rows.results.length > 0) {
          const owner = rows.results[0]
          hostName = owner.display_name || owner.email.split('@')[0]
          if (owner.realtime) {
            try {
              const rt = JSON.parse(owner.realtime)
              if (rt.personalMeetingId === meetingId) roomType = 'personal'
              else if (rt.teamMeetingId === meetingId) roomType = 'team'
              const ws = rt.waitingScreen || {}
              waitingTitle = ws.title || null
              waitingImage = ws.image || null
              waitingRoomEnabled = !!rt.waitingRoomEnabled
            } catch {}
          }
        }

        let meetingTitle = null, hostOnline = null
        const { appId, accountId, apiToken } = await getMeetingOwnerCredentials(meetingId, env)

        if (appId && accountId && apiToken) {
          const fetchMeetingTitle = fetch(
            `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(meetingId)}`,
            { headers: { Authorization: `Bearer ${apiToken}` } }
          )
          const fetchLiveSessions = waitingRoomEnabled
            ? fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/sessions?status=LIVE`, { headers: { Authorization: `Bearer ${apiToken}` } })
            : Promise.resolve(null)

          const [titleResp, sessionsResp] = await Promise.all([fetchMeetingTitle, fetchLiveSessions])
          if (titleResp.ok) { const d = await titleResp.json(); meetingTitle = d?.data?.title || null }
          if (sessionsResp !== null) {
            try {
              if (sessionsResp.ok) {
                const sessionsData = await sessionsResp.json()
                const liveSessions = sessionsData?.data?.sessions || []
                const matchingSession = liveSessions.find((s) => s.associated_id === meetingId && (s.live_participants || 0) > 0)
                hostOnline = !!matchingSession
              }
            } catch { hostOnline = null }
          }
        }

        return createResponse(JSON.stringify({ success: true, meetingId, meetingTitle, hostName, roomType, waitingTitle, waitingImage, waitingRoomEnabled, hostOnline }))
      } catch (e) {
        console.error('Error in /realtime/meeting-info:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/update-waiting-screen ───────────────────────────────────
    if (pathname === '/realtime/update-waiting-screen' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)

        const body = await request.json()
        const { title, image } = body || {}

        if (image && typeof image === 'string' && image.trim()) {
          try {
            const parsed = new URL(image.trim())
            if (!['http:', 'https:'].includes(parsed.protocol)) return createResponse(JSON.stringify({ error: 'Image URL must use http or https' }), 400)
          } catch { return createResponse(JSON.stringify({ error: 'Invalid image URL' }), 400) }
        }

        const row = await env.vegvisr_org.prepare('SELECT data FROM config WHERE email = ?').bind(auth.email).first()
        let configData = {}
        if (row?.data) { try { configData = JSON.parse(row.data) } catch { configData = {} } }
        if (!configData.realtime) configData.realtime = {}
        // A field that is OMITTED keeps its value; null or '' clears it (since 2026-11-15). Before,
        // an omitted field was cleared too, so "change the title" from a caller that sent only the
        // title wiped the image. The app always sends both fields.
        const prev = configData.realtime.waitingScreen || {}
        const has = (k) => body && Object.prototype.hasOwnProperty.call(body, k)
        configData.realtime.waitingScreen = {
          title: has('title') ? (title && typeof title === 'string' ? title.trim() : null) : (prev.title ?? null),
          image: has('image') ? (image && typeof image === 'string' ? image.trim() : null) : (prev.image ?? null),
        }
        await env.vegvisr_org.prepare('UPDATE config SET data = ? WHERE email = ?').bind(JSON.stringify(configData), auth.email).run()
        return createResponse(JSON.stringify({ success: true, waitingScreen: configData.realtime.waitingScreen }))
      } catch (e) {
        console.error('Error in /realtime/update-waiting-screen:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/toggle-waiting-room ─────────────────────────────────────
    if (pathname === '/realtime/toggle-waiting-room' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)

        const body = await request.json()
        const enabled = body?.enabled === true

        const row = await env.vegvisr_org.prepare('SELECT data FROM config WHERE email = ?').bind(auth.email).first()
        let configData = {}
        if (row?.data) { try { configData = JSON.parse(row.data) } catch { configData = {} } }
        if (!configData.realtime) configData.realtime = {}
        configData.realtime.waitingRoomEnabled = enabled
        await env.vegvisr_org.prepare('UPDATE config SET data = ? WHERE email = ?').bind(JSON.stringify(configData), auth.email).run()
        return createResponse(JSON.stringify({ success: true, waitingRoomEnabled: enabled }))
      } catch (e) {
        console.error('Error in /realtime/toggle-waiting-room:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/open-room/status ─────────────────────────────────────────
    // The caller's own open rooms, plus the active slugs pointing at their meetings (so the UI
    // can show a ?openroom=<slug> link instead of a bare meeting id).
    if (pathname === '/realtime/open-room/status' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)
        const [open, slugRows] = await Promise.all([
          env.vegvisr_org.prepare('SELECT meeting_id, is_default FROM realtime_open_rooms WHERE lower(owner_email) = lower(?)').bind(auth.email).all(),
          env.vegvisr_org.prepare('SELECT slug, meeting_id FROM custom_room_slugs WHERE lower(owner_email) = lower(?) AND active = 1 ORDER BY slug').bind(auth.email).all(),
        ])
        const slugs = {}
        for (const s of slugRows.results || []) (slugs[s.meeting_id] ||= []).push(s.slug)
        return createResponse(JSON.stringify({
          success: true,
          rooms: (open.results || []).map((r) => ({ meetingId: r.meeting_id, isDefault: r.is_default === 1 })),
          slugs,
          canSetDefault: !!auth.isSystemOwner,
        }))
      } catch (e) {
        console.error('Error in /realtime/open-room/status:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/open-room/toggle ────────────────────────────────────────
    // Owner opens or closes one of their own meetings. `isDefault` makes it the room the bare
    // ?openroom link resolves to — one per platform, so System Owner only.
    if (pathname === '/realtime/open-room/toggle' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email || !env.vegvisr_org) return createResponse(JSON.stringify({ error: 'Could not resolve user email or database' }), 400)
        const { meetingId, enabled, isDefault } = await request.json()
        if (!meetingId || typeof enabled !== 'boolean') return createResponse(JSON.stringify({ error: 'meetingId and enabled (boolean) required' }), 400)

        const own = await env.vegvisr_org
          .prepare('SELECT 1 AS ok FROM meeting_ownership WHERE meeting_id = ? AND lower(owner_email) = lower(?) LIMIT 1')
          .bind(meetingId, auth.email).first()
        if (!own) return createResponse(JSON.stringify({ error: 'You can only open or close your own rooms' }), 403)

        if (!enabled) {
          await env.vegvisr_org.prepare('DELETE FROM realtime_open_rooms WHERE meeting_id = ?').bind(meetingId).run()
          return createResponse(JSON.stringify({ success: true, meetingId, open: false, isDefault: false }))
        }

        // isDefault is three-valued since 2026-11-15: true = make it the platform default (System
        // Owner only), false = it is not the default, OMITTED = leave the flag as it is. Before,
        // omitted meant false, so "open this room" sent without the field silently took the
        // default flag off the platform default room and broke the bare ?openroom link. The app
        // always sends a boolean; the Agent-Builder rt_ tool and MCP callers may not.
        let wantDefault = isDefault === true
        if (typeof isDefault !== 'boolean') {
          const cur = await env.vegvisr_org.prepare('SELECT is_default FROM realtime_open_rooms WHERE meeting_id = ?').bind(meetingId).first()
          wantDefault = cur?.is_default === 1
        } else if (wantDefault && !auth.isSystemOwner) {
          return createResponse(JSON.stringify({ error: 'Only the System Owner can set the default open room' }), 403)
        }

        const upsert = env.vegvisr_org
          .prepare(`INSERT INTO realtime_open_rooms (meeting_id, owner_email, is_default) VALUES (?, ?, ?)
                    ON CONFLICT(meeting_id) DO UPDATE SET owner_email = excluded.owner_email, is_default = excluded.is_default`)
          .bind(meetingId, auth.email, wantDefault ? 1 : 0)
        if (wantDefault && isDefault === true) {
          // One default per platform (also enforced by a unique partial index); the batch is atomic.
          await env.vegvisr_org.batch([
            env.vegvisr_org.prepare('UPDATE realtime_open_rooms SET is_default = 0 WHERE is_default = 1 AND meeting_id != ?').bind(meetingId),
            upsert,
          ])
        } else {
          await upsert.run()
        }
        return createResponse(JSON.stringify({ success: true, meetingId, open: true, isDefault: wantDefault }))
      } catch (e) {
        console.error('Error in /realtime/open-room/toggle:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/open-room/info  (PUBLIC) ─────────────────────────────────
    // What the guest's name screen shows. No auth by design.
    if (pathname === '/realtime/open-room/info' && request.method === 'GET') {
      try {
        if (!env.vegvisr_org) return createResponse(JSON.stringify({ success: false, error: 'Database not available' }), 500)
        const room = await resolveOpenRoom(url.searchParams.get('room'), env)
        if (!room) return createResponse(JSON.stringify({ success: false, error: 'This room is not open' }), 404)

        let hostName = null, meetingTitle = null
        const owner = await env.vegvisr_org.prepare('SELECT display_name FROM config WHERE lower(email) = lower(?)').bind(room.ownerEmail).first()
        hostName = owner?.display_name || room.ownerEmail.split('@')[0]
        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(room.ownerEmail, env)
        if (appId && accountId && apiToken) {
          try {
            const r = await fetch(
              `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(room.meetingId)}`,
              { headers: { Authorization: `Bearer ${apiToken}` } }
            )
            if (r.ok) { const d = await r.json(); meetingTitle = d?.data?.title || null }
          } catch (e) { console.error('[open-room] title lookup failed:', e.message) }
        }
        return createResponse(JSON.stringify({ success: true, meetingId: room.meetingId, meetingTitle, hostName }))
      } catch (e) {
        console.error('Error in /realtime/open-room/info:', e)
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    // ── POST /realtime/open-room/join  (PUBLIC) ────────────────────────────────
    // Mints a participant-preset token for an open room. No auth by design: the open-room row is
    // the authorisation. Skips the World gate and the waiting room — that is what "open" means.
    // The preset is fixed server-side; nothing the caller sends can raise it.
    if (pathname === '/realtime/open-room/join' && request.method === 'POST') {
      try {
        if (!env.vegvisr_org) return createResponse(JSON.stringify({ success: false, error: 'Database not available' }), 500)
        const body = await request.json().catch(() => ({}))
        // eslint-disable-next-line no-control-regex
        const name = String(body?.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
        if (!name) return createResponse(JSON.stringify({ success: false, error: 'Please enter your name' }), 400)

        const room = await resolveOpenRoom(body?.room, env)
        if (!room) return createResponse(JSON.stringify({ success: false, error: 'This room is not open' }), 404)

        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(room.ownerEmail, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit not configured for room owner' }), 500)

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(room.meetingId)}/participants`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              custom_participant_id: `open-guest-${crypto.randomUUID()}`,
              preset_name: env.REALTIMEKIT_PRESET_NAME || 'group_call_participant',
              name,
            }),
          }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          console.error('[open-room] RealtimeKit refused participant:', rtResponse.status, errText)
          return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit API error' }), 502)
        }
        const rtData = await rtResponse.json()
        const authToken = rtData?.data?.token
        if (!authToken) return createResponse(JSON.stringify({ success: false, error: 'No token in RealtimeKit response' }), 502)

        console.log(`[open-room] guest "${name}" → ${room.meetingId} (owner ${room.ownerEmail})`)
        return createResponse(JSON.stringify({ success: true, authToken, meetingId: room.meetingId, displayName: name }))
      } catch (e) {
        console.error('Error in /realtime/open-room/join:', e)
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    // ── POST /realtime/create-meeting ──────────────────────────────────────────
    if (pathname === '/realtime/create-meeting' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        // Ad-hoc meetings are created in the caller's OWN app (ownership row below).
        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(auth.email, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings`,
          { method: 'POST', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          return createResponse(JSON.stringify({ error: 'RealtimeKit API error', details: errText }), 502)
        }
        const rtData = await rtResponse.json()
        const meetingId = rtData?.data?.id
        if (!meetingId) return createResponse(JSON.stringify({ error: 'No meetingId in RealtimeKit response', raw: rtData }), 502)

        try {
          await env.vegvisr_org.prepare('INSERT OR REPLACE INTO meeting_ownership (meeting_id, owner_email, room_type) VALUES (?, ?, ?)')
            .bind(meetingId, auth.email, 'adhoc').run()
        } catch (e) { console.error('meeting_ownership insert failed for adhoc meeting:', e) }

        return createResponse(JSON.stringify({ success: true, meetingId, status: rtData.data.status }))
      } catch (e) {
        console.error('Error in /realtime/create-meeting:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/close-meeting ───────────────────────────────────────────
    if (pathname === '/realtime/close-meeting' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const body = await request.json()
        const { meetingId } = body
        if (!meetingId) return createResponse(JSON.stringify({ error: 'meetingId is required' }), 400)

        const refusal = await closeMeetingRefusal(auth, meetingId, env)
        if (refusal) return createResponse(JSON.stringify({ error: refusal.error }), refusal.status)

        // Close the meeting in its owner's app.
        const { appId, accountId, apiToken } = await getMeetingOwnerCredentials(meetingId, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(meetingId)}`,
          { method: 'PATCH', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'INACTIVE' }) }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          return createResponse(JSON.stringify({ error: 'RealtimeKit API error', details: errText }), 502)
        }
        return createResponse(JSON.stringify({ success: true, meetingId, status: 'INACTIVE' }))
      } catch (e) {
        console.error('Error in /realtime/close-meeting:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/list-meetings ────────────────────────────────────────────
    if (pathname === '/realtime/list-meetings' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        // List meetings from the caller's OWN app.
        const { appId, accountId, apiToken } = await getUserCloudflareCredentials(auth.email, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings`,
          { headers: { Authorization: `Bearer ${apiToken}` } }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          return createResponse(JSON.stringify({ error: 'RealtimeKit API error', details: errText }), 502)
        }
        const rtData = await rtResponse.json()
        const allMeetings = rtData?.result || rtData?.data || []

        let permanentIds = []
        if (auth.email && env.vegvisr_org) {
          try {
            const configRow = await env.vegvisr_org.prepare("SELECT json_extract(data, '$.realtime') as realtime FROM config WHERE email = ?").bind(auth.email).first()
            if (configRow?.realtime) {
              const rt = JSON.parse(configRow.realtime)
              if (rt.personalMeetingId) permanentIds.push(rt.personalMeetingId)
              if (rt.teamMeetingId) permanentIds.push(rt.teamMeetingId)
            }
          } catch (_) {}
        }

        // Whose meetings. The shared RealtimeKit app holds EVERY user's meetings, and until
        // 2026-11-15 this endpoint returned all of them to any signed-in user — ids and titles of
        // other people's rooms (measured 2026-11-13: 24 listed for one user, 11 owned by others,
        // 12 with no owner on record). Now a caller on the shared app sees only meetings
        // meeting_ownership says are theirs — the rule /realtime/recordings already applies.
        // Unfiltered: a Superadmin (the platform view, as for recordings), and a user on their OWN
        // RealtimeKit app, where every meeting is theirs by construction.
        // Fails CLOSED: if ownership cannot be read, nothing is listed.
        const onSharedApp = appId === env.REALTIMEKIT_APP_ID
        const filterByOwnership = onSharedApp && auth.role !== 'Superadmin'
        let visible = allMeetings
        if (filterByOwnership) {
          const owned = new Set()
          try {
            const ownedRows = await env.vegvisr_org
              .prepare('SELECT meeting_id FROM meeting_ownership WHERE lower(owner_email) = lower(?)')
              .bind(auth.email || '').all()
            for (const r of ownedRows.results || []) owned.add(String(r.meeting_id).toLowerCase())
          } catch (e) { console.error('/realtime/list-meetings: meeting_ownership lookup failed:', e) }
          visible = allMeetings.filter((m) => owned.has(String(m.id).toLowerCase()))
        }

        const meetings = visible.filter((m) => !permanentIds.includes(m.id))
        return createResponse(JSON.stringify({ success: true, meetings, filteredByOwner: filterByOwnership }))
      } catch (e) {
        console.error('Error in /realtime/list-meetings:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/join-token ──────────────────────────────────────────────
    if (pathname === '/realtime/join-token' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const body = await request.json()
        const { meetingId, clientData } = body
        if (!meetingId) return createResponse(JSON.stringify({ error: 'meetingId is required' }), 400)

        // Authentication was checked above; this checks BELONGING. Until now any signed-in
        // VEGR.AI user who knew a meetingId could mint a token for someone else's World meeting.
        //
        // Deployed in log-only mode first. WORLD_GATE_ENFORCE must be set to "true" to refuse,
        // and until then a denial is only recorded — because the roster this measures against is
        // maintained by hand, and turning the gate on before it is right would lock real members
        // out of a live room. The /join route took the same two-step route today for the same
        // reason: you cannot close what you have not measured.
        const gate = await checkWorldMembership(meetingId, auth, env)
        if (gate.gated && !gate.allowed) {
          const who = auth.userId || auth.email || 'unknown'
          if (String(env.WORLD_GATE_ENFORCE) === 'true') {
            console.log(`[world-gate] REFUSED ${who} → ${gate.world} (${meetingId})`)
            return createResponse(
              JSON.stringify({ error: `This meeting belongs to ${gate.world}. Ask the host to add you to the ${gate.world} group.` }),
              403,
            )
          }
          console.log(`[world-gate] would refuse ${who} → ${gate.world} (${meetingId}) — not enforcing`)
        }

        // Mint the join token in the app that OWNS this meeting (where it lives),
        // not the caller's app — a guest joining another user's room must get a
        // token for the owner's app.
        const { appId, accountId, apiToken } = await getMeetingOwnerCredentials(meetingId, env)
        if (!appId || !accountId || !apiToken) return createResponse(JSON.stringify({ error: 'RealtimeKit not configured on server' }), 500)

        const clientPayload = clientData && typeof clientData === 'object' ? clientData : {}
        const participantId = clientPayload.customParticipantId || clientPayload.custom_participant_id || auth.userId

        let presetName = env.REALTIMEKIT_PRESET_NAME || 'group_call_participant'
        let isOwner = false

        const lookupId = auth.userId || auth.email
        if (lookupId && env.vegvisr_org) {
          try {
            const lookupCol = auth.userId ? 'user_id' : 'email'
            const cfgRow = await env.vegvisr_org.prepare(
              `SELECT json_extract(data, '$.realtime') as realtime FROM config WHERE ${lookupCol} = ?`
            ).bind(lookupId).first()
            if (cfgRow?.realtime) {
              const rt = JSON.parse(cfgRow.realtime)
              if (rt.personalMeetingId === meetingId || rt.teamMeetingId === meetingId) {
                presetName = 'group_call_host'
                isOwner = true
              }
            }
          } catch (e) { console.error('Preset lookup error (falling back to participant):', e) }
        }

        // A caller-supplied preset is honoured only for the meeting's owner. Before 2026-10-07 it
        // was honoured for anyone, so any signed-in user could ask for `group_call_host` on a
        // meeting they did not own. Ownership is the personal/team match above OR a
        // meeting_ownership row (ad-hoc meetings). The lookup fails CLOSED: no proof, no host.
        if (clientPayload.presetName) {
          let ownsMeeting = isOwner
          if (!ownsMeeting && auth.email && env.vegvisr_org) {
            try {
              const own = await env.vegvisr_org
                .prepare('SELECT 1 AS ok FROM meeting_ownership WHERE meeting_id = ? AND lower(owner_email) = lower(?) LIMIT 1')
                .bind(meetingId, auth.email).first()
              ownsMeeting = !!own
            } catch (e) { console.error('[join-token] ownership lookup failed, preset override refused:', e.message) }
          }
          if (ownsMeeting) presetName = clientPayload.presetName
          else console.log(`[join-token] ignored preset override "${clientPayload.presetName}" from non-owner ${auth.email || auth.userId} (${meetingId})`)
        }

        const payload = {
          custom_participant_id: participantId,
          preset_name: presetName,
          name: clientPayload.name,
          picture: clientPayload.picture,
        }
        Object.keys(payload).forEach((key) => {
          if (payload[key] === undefined || payload[key] === null || payload[key] === '') delete payload[key]
        })

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(meetingId)}/participants`,
          { method: 'POST', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          return createResponse(JSON.stringify({ error: 'RealtimeKit API error', details: errText }), 502)
        }
        const rtData = await rtResponse.json()
        const authToken = rtData?.data?.token
        if (!authToken) return createResponse(JSON.stringify({ error: 'No token in RealtimeKit response', raw: rtData }), 502)

        console.log('[join-token] SUCCESS — preset:', presetName, '| isOwner:', isOwner)
        return createResponse(JSON.stringify({ success: true, authToken, isOwner }))
      } catch (e) {
        console.error('Error in /realtime/join-token:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/admin/superadmins ────────────────────────────────────────
    // Returns the list of Superadmin users (email + display data) so the UI can
    // show an account switcher. Caller MUST be a Superadmin.
    if (pathname === '/realtime/admin/superadmins' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)

        const rows = await env.vegvisr_org
          .prepare("SELECT email, user_id FROM config WHERE Role = 'Superadmin' ORDER BY email ASC")
          .all()
        const users = (rows.results || []).map(r => ({ email: r.email, userId: r.user_id }))
        return createResponse(JSON.stringify({
          success: true,
          users,
          currentEmail: auth.email,
          isSystemOwner: !!auth.isSystemOwner,
        }))
      } catch (e) {
        console.error('Error in /realtime/admin/superadmins:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/admin/users ──────────────────────────────────────────────
    // Systemowner-only: list every user in the config table for the
    // "Login as…" picker. Returns email, role, display_name, isSystemOwner.
    if (pathname === '/realtime/admin/users' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.isSystemOwner) return createResponse(JSON.stringify({ error: 'System Owner access required' }), 403)

        const rows = await env.vegvisr_org
          .prepare('SELECT email, user_id, Role, Systemowner, display_name FROM config ORDER BY Systemowner DESC, Role DESC, email ASC')
          .all()
        const worldMap = new Map()
        try {
          const wfRows = await env.vegvisr_org
            .prepare('SELECT domain, founder_email, account_holder_email FROM world_founders ORDER BY domain ASC')
            .all()
          for (const w of wfRows.results || []) {
            const dom = String(w.domain || '').trim().toLowerCase()
            if (!dom) continue
            for (const em of [w.founder_email, w.account_holder_email]) {
              const key = String(em || '').trim().toLowerCase()
              if (!key) continue
              if (!worldMap.has(key)) worldMap.set(key, new Set())
              worldMap.get(key).add(dom)
            }
          }
        } catch (wfErr) {
          console.error('world_founders lookup failed:', wfErr)
        }
        const onlyWorlds = url.searchParams.get('worlds') === '1'
        let users = (rows.results || []).map(r => {
          const worlds = [...(worldMap.get(String(r.email || '').trim().toLowerCase()) || [])]
          return {
            email: r.email,
            userId: r.user_id,
            role: r.Role,
            displayName: r.display_name || null,
            isSystemOwner: r.Systemowner === 1,
            worlds,
          }
        })
        if (onlyWorlds) {
          users = users
            .filter(u => u.worlds.length > 0)
            .sort((a, b) => a.worlds[0].localeCompare(b.worlds[0]) || a.email.localeCompare(b.email))
        }
        return createResponse(JSON.stringify({ success: true, users, total: users.length }))
      } catch (e) {
        console.error('Error in /realtime/admin/users:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/admin/impersonate ───────────────────────────────────────
    // Systemowner-only: returns the full auth payload of another user so the
    // frontend can store it in localStorage and "log in" as that user without
    // requiring a magic-link round-trip. The caller's original token is NOT
    // returned — the frontend keeps it in `originalUser` localStorage so the
    // user can return to their own account.
    if (pathname === '/realtime/admin/impersonate' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.isSystemOwner) return createResponse(JSON.stringify({ error: 'System Owner access required' }), 403)

        const body = await request.json().catch(() => ({}))
        const targetEmail = (body?.email || '').trim()
        if (!targetEmail) return createResponse(JSON.stringify({ error: 'email is required' }), 400)
        if (targetEmail === auth.email) return createResponse(JSON.stringify({ error: 'Cannot impersonate yourself' }), 400)

        const target = await env.vegvisr_org
          .prepare('SELECT email, user_id, Role, Systemowner, display_name, emailVerificationToken, phone, phone_verified_at FROM config WHERE email = ?')
          .bind(targetEmail).first()
        if (!target) return createResponse(JSON.stringify({ error: 'User not found' }), 404)
        if (!target.emailVerificationToken) {
          return createResponse(JSON.stringify({ error: 'Target user has no auth token (never logged in via magic link). Send them a magic link first.' }), 400)
        }

        console.log(`[impersonate] systemowner=${auth.email} took over account=${target.email} (role=${target.Role})`)

        // Phone is consumer-app specific (chat reads localStorage.user.phone
        // to decide whether to render the messaging UI). Include it so an
        // impersonated user actually gets the same view they would on their
        // own login — without it, every impersonated session looks "no phone
        // linked" even when the target's row has one.
        return createResponse(JSON.stringify({
          success: true,
          impersonatedBy: auth.email,
          user: {
            email: target.email,
            user_id: target.user_id,
            role: target.Role,
            displayName: target.display_name || null,
            emailVerificationToken: target.emailVerificationToken,
            isSystemOwner: target.Systemowner === 1,
            phone: target.phone || null,
            phoneVerifiedAt: target.phone_verified_at || null,
          },
        }))
      } catch (e) {
        console.error('Error in /realtime/admin/impersonate:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/debug/rtk-recordings ────────────────────────────────────
    // Raw RealtimeKit API response for debugging
    if (pathname === '/realtime/debug/rtk-recordings' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const eff = await resolveEffectiveEmail(request, auth)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const effectiveEmail = eff.email

        const creds = await getUserCloudflareCredentials(effectiveEmail, env)
        const { appId, accountId, apiToken } = creds

        if (!appId || !accountId || !apiToken) {
          return createResponse(JSON.stringify({ error: 'RealtimeKit not configured', creds: { appId: !!appId, accountId: !!accountId, apiToken: !!apiToken } }), 400)
        }

        const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/recordings`
        console.error(`[DEBUG] Calling RealtimeKit API: ${url}`)
        const rtkResp = await fetch(url, { headers: { Authorization: `Bearer ${apiToken}` } })
        const rtkData = await rtkResp.json()

        console.error(`[DEBUG] RTK Response status: ${rtkResp.status}, recordings count: ${(rtkData.data || []).length}`)

        return createResponse(JSON.stringify({
          status: rtkResp.status,
          ok: rtkResp.ok,
          url,
          user: effectiveEmail,
          credentials: { appId: creds.appId, accountId: creds.accountId },
          realtimekit_response: rtkData,
        }), 200, { 'Content-Type': 'application/json' })
      } catch (e) {
        console.error('Error in /realtime/debug/rtk-recordings:', e)
        return createResponse(JSON.stringify({ error: e.message, stack: e.stack }), 500)
      }
    }

    // ── GET /realtime/recordings ───────────────────────────────────────────────
    if (pathname === '/realtime/recordings' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const eff = await resolveEffectiveEmail(request, auth)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const effectiveEmail = eff.email

        const recordings = []
        const creds = await getUserCloudflareCredentials(effectiveEmail, env)

        // Hoisted so the shared-bucket branch below and the RealtimeKit branch
        // further down apply one and the same ownership rule. A Superadmin's own
        // (non-impersonated) view stays unfiltered over the legacy central store.
        const filterByOwnership = eff.isImpersonating || auth.role !== 'Superadmin'
        const ownedMeetingIds = new Set()
        if (filterByOwnership) {
          try {
            const ownedRows = await env.vegvisr_org.prepare('SELECT meeting_id FROM meeting_ownership WHERE lower(owner_email) = lower(?)').bind(effectiveEmail || '').all()
            for (const r of ownedRows.results || []) ownedMeetingIds.add(String(r.meeting_id).toLowerCase())
          } catch (e) { console.error('meeting_ownership lookup failed:', e) }
        }

        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          // User has their own R2 bucket — list via S3 API
          try {
            // List realtime recordings AND stream recordings (Cloudflare Stream
            // broadcasts copied in under stream-recordings/). type distinguishes them.
            for (const prefix of ['recordings/', 'stream-recordings/']) {
              const isStream = prefix === 'stream-recordings/'
              const res = await r2List(creds.r2Bucket, prefix, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
              if (!res.ok) continue
              const xml = await res.text()
              const allKeys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1])
              // Sidecar transcripts share the prefix; they are not recordings.
              const { recordings: keys, transcripts: keysWithTranscript } = partitionTranscriptKeys(allKeys)
              for (const key of keys) {
                // Skip the folder placeholder (a 0-byte marker object).
                if (!key || key === prefix || key.endsWith('/')) continue
                let playUrl = null
                let metadata = { title: '', labels: [], thumbnailUrl: '' }
                let size = 0
                let uploaded = null
                if (creds.r2PublicBase) {
                  // Permanent public URL (custom domain / r2.dev) — safe to embed in a node.
                  playUrl = `${creds.r2PublicBase.replace(/\/+$/, '')}/${key}`
                } else {
                  try {
                    playUrl = await r2PresignGet(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId, 3600)
                  } catch (presignErr) { console.error('presign failed for', key, presignErr) }
                }
                try {
                  const headResp = await r2Head(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
                  if (headResp.ok) {
                    metadata = normalizeRecordingMetadata({
                      title: headResp.headers.get('x-amz-meta-title') || '',
                      labels: headResp.headers.get('x-amz-meta-labels') || '',
                      thumbnailUrl: headResp.headers.get('x-amz-meta-thumbnailurl') || '',
                    })
                    size = Number(headResp.headers.get('content-length') || '0') || 0
                    uploaded = headResp.headers.get('last-modified') || null
                  }
                } catch (headErr) { console.error('own R2 head failed for', key, headErr) }
                recordings.push({
                  key,
                  name: key.replace(prefix, ''),
                  size,
                  uploaded,
                  source: isStream ? 'stream' : 'r2-own',
                  type: isStream ? 'stream' : 'realtime',
                  playUrl,
                  // With a public base the URL never expires, so the UI can share it
                  // directly; without one it is a 1 h presign and needs a share token.
                  playUrlPermanent: !!creds.r2PublicBase,
                  title: metadata.title,
                  labels: metadata.labels,
                  thumbnailUrl: metadata.thumbnailUrl,
                  hasTranscript: keysWithTranscript.has(key),
                })
              }
            }
          } catch (r2Err) { console.error('R2 own list error:', r2Err) }
        } else if (env.MEETING_RECORDINGS) {
          // Fall back to shared R2 binding
          try {
            const listed = await env.MEETING_RECORDINGS.list({ prefix: 'recordings/', limit: 200 })
            for (const obj of listed.objects || []) {
              // Same gate as the download endpoint — never enumerate another
              // person's legacy recordings to a non-Superadmin caller.
              if (filterByOwnership) {
                const mid = meetingIdFromSharedKey(obj.key)
                if (!mid || !ownedMeetingIds.has(mid)) continue
              }
              const name = obj.key.replace('recordings/', '')
              const meta = normalizeRecordingMetadata(obj.customMetadata || {})
              recordings.push({
                key: obj.key,
                name,
                size: obj.size,
                uploaded: obj.uploaded,
                etag: obj.etag,
                customMetadata: obj.customMetadata || {},
                source: 'r2',
                playUrl: `https://realtimevideos.vegvisr.org/recordings/${encodeURIComponent(name)}`,
                playUrlPermanent: true,
                title: meta.title,
                labels: meta.labels,
                thumbnailUrl: meta.thumbnailUrl,
              })
            }
            const rootListed = await env.MEETING_RECORDINGS.list({ limit: 200, include: ['customMetadata'] })
            for (const obj of rootListed.objects || []) {
              if (obj.key.startsWith('recordings/') || obj.key.endsWith('/')) continue
              if (filterByOwnership) {
                const mid = meetingIdFromSharedKey(obj.key)
                if (!mid || !ownedMeetingIds.has(mid)) continue
              }
              const isStream = obj.key.startsWith('stream-recordings/')
              const name = isStream ? obj.key.replace('stream-recordings/', '') : obj.key
              const meta = normalizeRecordingMetadata(obj.customMetadata || {})
              recordings.push({
                key: obj.key,
                name,
                size: obj.size,
                uploaded: obj.uploaded,
                etag: obj.etag,
                customMetadata: obj.customMetadata || {},
                source: isStream ? 'stream' : 'r2',
                type: isStream ? 'stream' : 'realtime',
                // Build the URL without encoding the '/' between prefix and file.
                playUrl: isStream
                  ? `https://realtimevideos.vegvisr.org/stream-recordings/${encodeURIComponent(name)}`
                  : `https://realtimevideos.vegvisr.org/${encodeURIComponent(obj.key)}`,
                playUrlPermanent: true,
                title: meta.title,
                labels: meta.labels,
                thumbnailUrl: meta.thumbnailUrl,
              })
            }
          } catch (r2Err) { console.error('R2 list error:', r2Err) }
        }

        const { appId, accountId, apiToken } = creds
        if (appId && accountId && apiToken) {
          try {
            const rtkResp = await fetch(
              `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/recordings`,
              { headers: { Authorization: `Bearer ${apiToken}` } }
            )
            if (rtkResp.ok) {
              const rtkData = await rtkResp.json()
              console.error(`[DEBUG] RealtimeKit API returned ${(rtkData.data || []).length} recordings for user ${effectiveEmail}`)
              const r2Keys = new Set(recordings.map((r) => r.name))
              const userHasOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)

              // `filterByOwnership` / `ownedMeetingIds` are computed once above and
              // shared with the R2 branches: restrict this listing to meetings the
              // effective user owns, for impersonation AND for any non-Superadmin.
              // Only a Superadmin's own (non-impersonated) view sees the full
              // shared account.

              // Lookup meeting owners for all meetings in this batch
              let meetingOwners = {};
              try {
                const meetingIds = Array.from(new Set((rtkData.data || []).map(r => r.meeting_id).filter(Boolean)))
                if (meetingIds.length > 0) {
                  const placeholders = meetingIds.map(() => '?').join(',')
                  const ownerRows = await env.vegvisr_org.prepare(`SELECT meeting_id, owner_email FROM meeting_ownership WHERE meeting_id IN (${placeholders})`).bind(...meetingIds).all()
                  for (const row of ownerRows.results || []) {
                    meetingOwners[row.meeting_id] = row.owner_email
                  }
                }
              } catch (e) { console.error('meeting_ownership batch lookup failed:', e) }

              for (const rec of rtkData.data || []) {
                if (!rec.meeting_id) {
                  console.error(`[DEBUG] Skipping recording ${rec.id}: no meeting_id`)
                  continue
                }
                // Show only recordings from owned meetings (except a Superadmin's
                // own unfiltered view — see filterByOwnership above).
                if (filterByOwnership && !ownedMeetingIds.has(String(rec.meeting_id).toLowerCase())) {
                  console.error(`[DEBUG] Skipping recording ${rec.id} for meeting ${rec.meeting_id}: not owned by ${effectiveEmail}`)
                  continue
                }
                // The R2 listing above (own bucket OR shared MEETING_RECORDINGS) is
                // authoritative and carries a PERMANENT public playUrl. Skip the
                // RealtimeKit duplicate of a file already synced to R2 — its key is the
                // RTK recording id (not the R2 object key), and for shared-R2 users it
                // also carries RealtimeKit's own stale err_message (e.g. ERROR:0003
                // external-bucket upload), which the UI renders as "R2 failed" even
                // though the sync to R2 succeeded.
                if (rec.output_file_name && r2Keys.has(rec.output_file_name)) {
                  console.error(`[DEBUG] Skipping RealtimeKit dup ${rec.id}: ${rec.output_file_name} already in ${userHasOwnR2 ? 'own' : 'shared'} R2`)
                  continue
                }
                console.error(`[DEBUG] Adding recording ${rec.id} from meeting ${rec.meeting_id} (${rec.meeting?.title})`)
                recordings.push({
                  key: rec.id, name: rec.output_file_name || rec.id, size: rec.file_size || 0,
                  uploaded: rec.stopped_time || rec.started_time, duration: rec.recording_duration,
                  meetingId: rec.meeting_id, meetingTitle: rec.meeting?.title || null, status: rec.status,
                  download_url: rec.download_url || null, download_url_expiry: rec.download_url_expiry || null,
                  error: userHasOwnR2 ? null : (rec.err_message || null), source: 'realtimekit',
                  ownerEmail: meetingOwners[rec.meeting_id] || null,
                })
              }
            }
          } catch (rtkErr) { console.error('RealtimeKit recordings API error:', rtkErr) }
        }

        return createResponse(JSON.stringify({ success: true, recordings }))
      } catch (e) {
        console.error('Error in /realtime/recordings:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/sync ─────────────────────────────────────────
    // Async (Option A): enqueue jobs and return immediately. The queue consumer
    // (see queue() handler below) does the actual transfer in the background.
    // Poll GET /realtime/recordings/sync-status?jobIds=... for progress.
    if (pathname === '/realtime/recordings/sync' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email) return createResponse(JSON.stringify({ error: 'No email on token' }), 401)
        if (!env.R2_SYNC_QUEUE) return createResponse(JSON.stringify({ error: 'R2_SYNC_QUEUE binding not configured' }), 500)

        let bodyJson = {}
        try { bodyJson = await request.json() } catch {}
        const eff = await resolveEffectiveEmail(request, auth, bodyJson?.asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const effectiveEmail = eff.email

        const recordingIds = Array.isArray(bodyJson.recordingIds) ? new Set(bodyJson.recordingIds) : null
        const result = await enqueueRealtimeRecordings(effectiveEmail, env, { recordingIds })
        if (result.error) return createResponse(JSON.stringify({ error: result.error }), 500)
        return createResponse(JSON.stringify({ success: true, ...result }))
      } catch (e) {
        console.error('Error in /realtime/recordings/sync:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/sync-all ─────────────────────────────────────
    // Superadmin-only manual run of the nightly sweep (every meeting owner).
    if (pathname === '/realtime/recordings/sync-all' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)
        const result = await enqueueRealtimeRecordingsAllOwners(env)
        return createResponse(JSON.stringify({ success: true, ...result }))
      } catch (e) {
        console.error('Error in /realtime/recordings/sync-all:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/stream-sync ──────────────────────────────────
    // Manual "sync now" for Cloudflare Stream recordings → R2 (mirrors /sync).
    // Body: { ownerEmail?, liveInputId? }. Defaults ownerEmail to the caller.
    if (pathname === '/realtime/recordings/stream-sync' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error }), 401)
        const body = await request.json().catch(() => ({}))
        const email = body.ownerEmail || auth.email
        if (!email) return createResponse(JSON.stringify({ success: false, error: 'No owner email' }), 400)
        const result = await enqueueStreamRecordings(email, env, { liveInputId: body.liveInputId || null })
        if (result.error) return createResponse(JSON.stringify({ success: false, ...result }), 400)
        return createResponse(JSON.stringify({ success: true, ...result }))
      } catch (e) {
        console.error('Error in /realtime/recordings/stream-sync:', e)
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    // ── GET /realtime/recordings/sync-status ───────────────────────────────────
    // Poll job status. Pass ?jobIds=a,b,c to get specific jobs, or no param to
    // get the user's most recent jobs (last 50).
    if (pathname === '/realtime/recordings/sync-status' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!auth.email) return createResponse(JSON.stringify({ error: 'No email on token' }), 401)

        const eff = await resolveEffectiveEmail(request, auth)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const effectiveEmail = eff.email

        const jobIdsParam = url.searchParams.get('jobIds')
        let rows
        if (jobIdsParam) {
          const ids = jobIdsParam.split(',').map(s => s.trim()).filter(Boolean).slice(0, 100)
          if (ids.length === 0) return createResponse(JSON.stringify({ success: true, jobs: [] }))
          const placeholders = ids.map(() => '?').join(',')
          const stmt = env.vegvisr_org.prepare(
            `SELECT job_id, owner_email, rtk_recording_id, meeting_id, file_name, status, message, bytes_total, r2_target, created_at, updated_at
             FROM r2_sync_jobs WHERE owner_email = ? AND job_id IN (${placeholders})`
          ).bind(effectiveEmail, ...ids)
          rows = await stmt.all()
        } else {
          rows = await env.vegvisr_org.prepare(
            `SELECT job_id, owner_email, rtk_recording_id, meeting_id, file_name, status, message, bytes_total, r2_target, created_at, updated_at
             FROM r2_sync_jobs WHERE owner_email = ? ORDER BY created_at DESC LIMIT 50`
          ).bind(effectiveEmail).all()
        }

        const jobs = (rows.results || []).map(r => ({
          jobId: r.job_id,
          recordingId: r.rtk_recording_id,
          meetingId: r.meeting_id,
          fileName: r.file_name,
          status: r.status,
          message: r.message,
          bytesTotal: r.bytes_total,
          r2Target: r.r2_target,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }))
        return createResponse(JSON.stringify({ success: true, jobs }))
      } catch (e) {
        console.error('Error in /realtime/recordings/sync-status:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/recordings/play-url ──────────────────────────────────────
    // Returns a short-lived URL the browser/agent can put directly into <video src>.
    // - r2-own users get a SigV4 presigned R2 URL (cross-account, range/seek works).
    // - Shared bucket users get the public realtimevideos.vegvisr.org URL.
    if (pathname === '/realtime/recordings/play-url' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const key = url.searchParams.get('key')
        if (!key) return createResponse(JSON.stringify({ error: 'Missing key parameter' }), 400)

        const eff = await resolveEffectiveEmail(request, auth)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)

        const expiresSec = Math.min(Math.max(parseInt(url.searchParams.get('expires') || '3600', 10) || 3600, 60), 24 * 3600)
        const creds = await getUserCloudflareCredentials(eff.email, env)
        const normalizedKey = key.startsWith('recordings/') ? key : `recordings/${key}`

        if (creds.r2PublicBase) {
          // Permanent public URL (custom domain / r2.dev) — no expiry, safe to embed.
          return createResponse(JSON.stringify({
            success: true,
            url: `${creds.r2PublicBase.replace(/\/+$/, '')}/${normalizedKey}`,
            source: 'r2-own',
            expiresAt: null,
          }))
        }

        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          const presigned = await r2PresignGet(creds.r2Bucket, normalizedKey, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId, expiresSec)
          return createResponse(JSON.stringify({
            success: true,
            url: presigned,
            source: 'r2-own',
            expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
          }))
        }

        // Shared-bucket fallback (public Custom Domain)
        return createResponse(JSON.stringify({
          success: true,
          url: `https://realtimevideos.vegvisr.org/${encodeURIComponent(normalizedKey)}`,
          source: 'r2',
          expiresAt: null,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/play-url:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload/init ──────────────────────────────────
    // Creates a multipart upload session for a manual Superadmin upload.
    if (pathname === '/realtime/recordings/upload/init' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const { filename, contentType, size, folder, title, labels } = await request.json()
        if (!filename || typeof filename !== 'string') return createResponse(JSON.stringify({ error: 'filename is required' }), 400)
        if (!size || typeof size !== 'number') return createResponse(JSON.stringify({ error: 'size is required' }), 400)
        const effectiveSize = Math.trunc(size)
        if (effectiveSize <= 0) return createResponse(JSON.stringify({ error: 'Uploaded file is empty' }), 400)
        if (effectiveSize > 25 * 1024 * 1024 * 1024) return createResponse(JSON.stringify({ error: 'Upload exceeds 25 GB limit' }), 400)
        const effectiveType = typeof contentType === 'string' && contentType.trim() ? contentType.trim() : 'video/mp4'
        if (!isUploadableRecordingType(effectiveType)) {
          return createResponse(JSON.stringify({ error: 'Only video or audio uploads are supported' }), 400)
        }

        // Only 'academy' (training videos for the Learn tab) is an allowed sub-folder; anything else
        // falls back to the flat recordings/ prefix.
        const subFolder = String(folder || '').trim().toLowerCase() === 'academy' ? 'academy' : ''
        const target = buildManualRecordingTarget(filename, effectiveType, subFolder)
        const customMetadata = {
          uploadedBy: auth.email || '',
          uploadedAt: new Date().toISOString(),
          source: subFolder === 'academy' ? 'vemotion-training' : 'manual',
          originalFilename: filename || target.name,
        }
        if (typeof title === 'string' && title.trim()) customMetadata.title = title.trim().slice(0, 200)
        const labelStr = typeof labels === 'string' && labels.trim() ? labels.trim() : (subFolder === 'academy' ? 'academy' : '')
        if (labelStr) customMetadata.labels = labelStr.slice(0, 200)
        const upload = await env.MEETING_RECORDINGS.createMultipartUpload(target.key, {
          httpMetadata: { contentType: effectiveType },
          customMetadata,
        })

        return createResponse(JSON.stringify({
          success: true,
          uploadId: upload.uploadId,
          key: target.key,
          name: target.name,
          size: effectiveSize,
          contentType: effectiveType,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/init:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload/part ──────────────────────────────────
    // Uploads a single multipart chunk through the worker to R2.
    if (pathname === '/realtime/recordings/upload/part' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const url = new URL(request.url)
        const key = String(url.searchParams.get('key') || '')
        const uploadId = String(url.searchParams.get('uploadId') || '')
        const partNumber = Number(url.searchParams.get('partNumber') || '')
        if (!key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Invalid upload key' }), 400)
        if (!uploadId) return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
          return createResponse(JSON.stringify({ error: 'partNumber must be an integer between 1 and 10000' }), 400)
        }

        const body = await request.arrayBuffer()
        if (!body.byteLength) return createResponse(JSON.stringify({ error: 'Upload part is empty' }), 400)

        const upload = env.MEETING_RECORDINGS.resumeMultipartUpload(key, uploadId)
        const uploadedPart = await upload.uploadPart(partNumber, body)

        return createResponse(JSON.stringify({
          success: true,
          part: uploadedPart,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/part:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload/complete ──────────────────────────────
    // Completes a multipart upload after the client has uploaded all parts.
    if (pathname === '/realtime/recordings/upload/complete' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const { key, uploadId, parts, name, size, contentType } = await request.json()
        if (!key || typeof key !== 'string' || !key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Valid key is required' }), 400)
        if (!uploadId || typeof uploadId !== 'string') return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)
        if (!Array.isArray(parts) || !parts.length) return createResponse(JSON.stringify({ error: 'parts are required' }), 400)

        const normalizedParts = parts
          .map((part) => ({
            partNumber: Number(part?.partNumber),
            etag: String(part?.etag || ''),
          }))
          .filter((part) => Number.isInteger(part.partNumber) && part.partNumber > 0 && part.etag)
          .sort((a, b) => a.partNumber - b.partNumber)

        if (!normalizedParts.length) return createResponse(JSON.stringify({ error: 'No valid parts were provided' }), 400)

        const upload = env.MEETING_RECORDINGS.resumeMultipartUpload(key, uploadId)
        await upload.complete(normalizedParts)

        return createResponse(JSON.stringify({
          success: true,
          key,
          name: typeof name === 'string' && name ? name : key.replace(/^recordings\//, ''),
          size: typeof size === 'number' ? size : null,
          contentType: typeof contentType === 'string' && contentType ? contentType : 'video/mp4',
          playUrl: `https://realtimevideos.vegvisr.org/${key}`,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/complete:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload/abort ─────────────────────────────────
    // Best-effort cleanup for an interrupted multipart upload.
    if (pathname === '/realtime/recordings/upload/abort' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (auth.role !== 'Superadmin') return createResponse(JSON.stringify({ error: 'Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const { key, uploadId } = await request.json()
        if (!key || typeof key !== 'string' || !key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Valid key is required' }), 400)
        if (!uploadId || typeof uploadId !== 'string') return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)

        const upload = env.MEETING_RECORDINGS.resumeMultipartUpload(key, uploadId)
        await upload.abort()

        return createResponse(JSON.stringify({ success: true }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/abort:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload/direct/* ─────────────────────────────
    // The founder twin of the /upload/* flow above. Identical wire shape (init →
    // part → complete, abort on failure), but writes into the CALLER'S OWN R2
    // bucket over the S3 REST API instead of the shared MEETING_RECORDINGS
    // binding — a Worker cannot bind a foreign account's bucket, so the native
    // multipart API is unavailable here. Open to Admin as well as Superadmin,
    // since this is exactly the path a World Founder uses for their own library.
    if (pathname === '/realtime/recordings/upload/direct/init' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        const creds = await getUserCloudflareCredentials(auth.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)
        if (!useOwnR2) {
          return createResponse(JSON.stringify({ error: 'No own R2 bucket configured for this account — ask a Superadmin to set it up, or use the shared upload flow.' }), 400)
        }
        const { filename, contentType, size, folder, title, labels } = await request.json()
        if (!filename || typeof filename !== 'string') return createResponse(JSON.stringify({ error: 'filename is required' }), 400)
        if (!size || typeof size !== 'number') return createResponse(JSON.stringify({ error: 'size is required' }), 400)
        const effectiveSize = Math.trunc(size)
        if (effectiveSize <= 0) return createResponse(JSON.stringify({ error: 'Uploaded file is empty' }), 400)
        if (effectiveSize > 25 * 1024 * 1024 * 1024) return createResponse(JSON.stringify({ error: 'Upload exceeds 25 GB limit' }), 400)
        const effectiveType = typeof contentType === 'string' && contentType.trim() ? contentType.trim() : 'video/mp4'
        if (!isUploadableRecordingType(effectiveType)) {
          return createResponse(JSON.stringify({ error: 'Only video or audio uploads are supported' }), 400)
        }
        const subFolder = String(folder || '').trim().toLowerCase() === 'academy' ? 'academy' : ''
        const target = buildManualRecordingTarget(filename, effectiveType, subFolder)
        const customMetadata = {
          uploadedBy: auth.email || '',
          uploadedAt: new Date().toISOString(),
          source: 'manual-direct',
          originalFilename: filename || target.name,
        }
        if (typeof title === 'string' && title.trim()) customMetadata.title = title.trim().slice(0, 200)
        const labelStr = typeof labels === 'string' && labels.trim() ? labels.trim() : ''
        if (labelStr) customMetadata.labels = labelStr.slice(0, 200)
        const created = await r2CreateMultipartUpload(creds.r2Bucket, target.key, effectiveType, customMetadata, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
        if (!created.ok) return createResponse(JSON.stringify({ error: `R2 CreateMultipartUpload failed (${created.status}): ${created.error}` }), 502)
        return createResponse(JSON.stringify({
          success: true,
          uploadId: created.uploadId,
          key: target.key,
          name: target.name,
          size: effectiveSize,
          contentType: effectiveType,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/direct/init:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/recordings/upload/direct/part' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        const creds = await getUserCloudflareCredentials(auth.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)
        if (!useOwnR2) return createResponse(JSON.stringify({ error: 'No own R2 bucket configured for this account.' }), 400)
        const partUrl = new URL(request.url)
        const key = String(partUrl.searchParams.get('key') || '')
        const uploadId = String(partUrl.searchParams.get('uploadId') || '')
        const partNumber = Number(partUrl.searchParams.get('partNumber') || '')
        if (!key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Invalid upload key' }), 400)
        if (!uploadId) return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)
        if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
          return createResponse(JSON.stringify({ error: 'partNumber must be an integer between 1 and 10000' }), 400)
        }
        const body = await request.arrayBuffer()
        if (!body.byteLength) return createResponse(JSON.stringify({ error: 'Upload part is empty' }), 400)
        const part = await r2UploadPart(creds.r2Bucket, key, uploadId, partNumber, body, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
        if (!part.ok) return createResponse(JSON.stringify({ error: `R2 UploadPart failed (${part.status}): ${part.error}` }), 502)
        return createResponse(JSON.stringify({ success: true, part: { partNumber, etag: part.etag } }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/direct/part:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/recordings/upload/direct/complete' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        const creds = await getUserCloudflareCredentials(auth.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)
        if (!useOwnR2) return createResponse(JSON.stringify({ error: 'No own R2 bucket configured for this account.' }), 400)
        const { key, uploadId, parts, name, size, contentType } = await request.json()
        if (!key || typeof key !== 'string' || !key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Valid key is required' }), 400)
        if (!uploadId || typeof uploadId !== 'string') return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)
        if (!Array.isArray(parts) || !parts.length) return createResponse(JSON.stringify({ error: 'parts are required' }), 400)
        const normalizedParts = parts
          .map(part => ({ partNumber: Number(part?.partNumber), etag: String(part?.etag || '') }))
          .filter(part => Number.isInteger(part.partNumber) && part.partNumber > 0 && part.etag)
          .sort((a, b) => a.partNumber - b.partNumber)
        if (!normalizedParts.length) return createResponse(JSON.stringify({ error: 'No valid parts were provided' }), 400)
        const completed = await r2CompleteMultipartUpload(creds.r2Bucket, key, uploadId, normalizedParts, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
        if (!completed.ok) return createResponse(JSON.stringify({ error: `R2 CompleteMultipartUpload failed (${completed.status}): ${completed.error}` }), 502)
        const playUrl = creds.r2PublicBase ? `${creds.r2PublicBase.replace(/\/+$/, '')}/${key}` : null
        return createResponse(JSON.stringify({
          success: true,
          key,
          name: typeof name === 'string' && name ? name : key.replace(/^recordings\//, ''),
          size: typeof size === 'number' ? size : null,
          contentType: typeof contentType === 'string' && contentType ? contentType : 'video/mp4',
          playUrl,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/direct/complete:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/recordings/upload/direct/abort' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        const creds = await getUserCloudflareCredentials(auth.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)
        if (!useOwnR2) return createResponse(JSON.stringify({ error: 'No own R2 bucket configured for this account.' }), 400)
        const { key, uploadId } = await request.json()
        if (!key || typeof key !== 'string' || !key.startsWith('recordings/')) return createResponse(JSON.stringify({ error: 'Valid key is required' }), 400)
        if (!uploadId || typeof uploadId !== 'string') return createResponse(JSON.stringify({ error: 'uploadId is required' }), 400)
        await r2AbortMultipartUpload(creds.r2Bucket, key, uploadId, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
        return createResponse(JSON.stringify({ success: true }))
      } catch (e) {
        console.error('Error in /realtime/recordings/upload/direct/abort:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/upload ───────────────────────────────────────
    // Kept for compatibility; large uploads should use the multipart flow above.
    if (pathname === '/realtime/recordings/upload' && request.method === 'POST') {
      try {
        return createResponse(JSON.stringify({
          error: 'Use /realtime/recordings/upload/init for multipart uploads',
        }), 410)
      } catch (e) {
        console.error('Error in /realtime/recordings/upload:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/rename ───────────────────────────────────────
    if (pathname === '/realtime/recordings/rename' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)

        const body = await request.json()
        const { key, newName } = body || {}
        if (!key || !newName || typeof newName !== 'string' || !newName.trim()) return createResponse(JSON.stringify({ error: 'key and newName are required' }), 400)

        // Operate on the caller's own bucket; asUser is Superadmin-only.
        const eff = await resolveEffectiveEmail(request, auth, body?.asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const creds = await getUserCloudflareCredentials(eff.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)

        const newKey = 'recordings/' + newName.trim()
        if (useOwnR2) {
          const getResp = await r2Get(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!getResp.ok) return createResponse(JSON.stringify({ error: 'Recording not found in user R2 bucket' }), 404)
          const contentType = getResp.headers.get('content-type') || 'video/mp4'
          const bodyBuffer = await getResp.arrayBuffer()
          const meta = {}
          for (const [hk, hv] of getResp.headers.entries()) {
            if (hk.startsWith('x-amz-meta-')) meta[hk.slice('x-amz-meta-'.length)] = hv
          }
          const putResp = await r2Put(creds.r2Bucket, newKey, bodyBuffer, contentType, meta, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!putResp.ok) {
            const t = await putResp.text()
            return createResponse(JSON.stringify({ error: 'Failed to write renamed object to user R2 bucket', details: t }), 502)
          }
          const delResp = await r2Delete(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!delResp.ok && delResp.status !== 404) {
            const t = await delResp.text()
            return createResponse(JSON.stringify({ error: 'Renamed copy created but failed to delete original', details: t }), 502)
          }
        } else {
          if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)
          const sourceObj = await env.MEETING_RECORDINGS.get(key)
          if (!sourceObj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
          await env.MEETING_RECORDINGS.put(newKey, sourceObj.body, { httpMetadata: sourceObj.httpMetadata, customMetadata: sourceObj.customMetadata || {} })
          await env.MEETING_RECORDINGS.delete(key)
        }
        return createResponse(JSON.stringify({ success: true, oldKey: key, newKey }))
      } catch (e) {
        console.error('Error in /realtime/recordings/rename:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/metadata ─────────────────────────────────────
    if (pathname === '/realtime/recordings/metadata' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)

        const body = await request.json()
        const key = String(body.key || '')
        const title = String(body.title || '').trim()
        const thumbnailUrl = String(body.thumbnailUrl || '').trim()
        const labelsInput = Array.isArray(body.labels) ? body.labels : String(body.labels || '').split(',')
        const labels = labelsInput
          .map((label) => String(label || '').trim())
          .filter(Boolean)
          .slice(0, 20)

        if (!key) return createResponse(JSON.stringify({ error: 'key is required' }), 400)
        const effEm = await resolveEffectiveEmail(request, auth, body?.asUser)
        if (!effEm.ok) return createResponse(JSON.stringify({ error: effEm.error }), effEm.status)
        const effectiveEmail = effEm.email
        const creds = await getUserCloudflareCredentials(effectiveEmail, env)

        if (thumbnailUrl) {
          let parsed
          try {
            parsed = new URL(thumbnailUrl)
          } catch {
            return createResponse(JSON.stringify({ error: 'thumbnailUrl must be a valid URL' }), 400)
          }
          if (!['http:', 'https:'].includes(parsed.protocol)) {
            return createResponse(JSON.stringify({ error: 'thumbnailUrl must use http or https' }), 400)
          }
        }

        const customMetadata = {
          title,
          labels: labels.join(', '),
          thumbnailUrl,
          updatedBy: auth.email || '',
          updatedAt: new Date().toISOString(),
        }

        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          const getResp = await r2Get(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!getResp.ok) return createResponse(JSON.stringify({ error: 'Recording not found in user R2 bucket' }), 404)
          const contentType = getResp.headers.get('content-type') || 'video/mp4'
          const bodyBuffer = await getResp.arrayBuffer()
          const putResp = await r2Put(
            creds.r2Bucket,
            key,
            bodyBuffer,
            contentType,
            customMetadata,
            creds.r2AccessKeyId,
            creds.r2Secret,
            creds.r2AccountId
          )
          if (!putResp.ok) {
            const errText = await putResp.text()
            return createResponse(JSON.stringify({ error: 'Failed to update user R2 metadata', details: errText }), 502)
          }
        } else {
          if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)
          const obj = await env.MEETING_RECORDINGS.get(key)
          if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)

          await env.MEETING_RECORDINGS.put(key, obj.body, {
            httpMetadata: obj.httpMetadata,
            customMetadata: {
              ...(obj.customMetadata || {}),
              ...customMetadata,
            },
          })
        }

        return createResponse(JSON.stringify({
          success: true,
          key,
          title,
          labels,
          thumbnailUrl,
          customMetadata,
        }))
      } catch (e) {
        console.error('Error in /realtime/recordings/metadata:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── Academy (training-video) lifecycle ─────────────────────────────────────
    // Academy videos always live in the shared MEETING_RECORDINGS bucket under
    // recordings/academy/ (the upload endpoints force that bucket). These three
    // endpoints therefore operate ONLY on MEETING_RECORDINGS — they do NOT branch
    // on per-user R2 creds, so an admin who has personal R2 creds can still manage
    // academy videos. Lifecycle fields live in the R2 object's customMetadata:
    //   status     'draft' | 'published'   (absent ⇒ treated as 'published')
    //   audience   JSON string: {"mode":"all"} | {"mode":"founders"} | {"mode":"emails","list":[...]}
    //   releaseAt  ISO 8601 or ''           (hidden before this instant)
    //   endAt      ISO 8601 or ''           (hidden after this instant)

    // ── POST /realtime/recordings/describe ────────────────────────────────────
    // Transcript → { description, category, metaArea } via Claude, so a recording
    // can be filed in the library without the owner writing metadata by hand. The
    // model is asked for raw JSON; a fenced or malformed reply degrades to using
    // the raw text as the description rather than failing the request.
    if (pathname === '/realtime/recordings/describe' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        if (!env.ANTHROPIC) return createResponse(JSON.stringify({ error: 'ANTHROPIC service binding not configured' }), 500)
        const body = await request.json()
        const transcript = String(body.transcript || '').trim()
        const currentTitle = String(body.title || '').trim()
        if (!transcript) return createResponse(JSON.stringify({ error: 'transcript is required' }), 400)
        const MAX_TRANSCRIPT = 12000
        const clipped = transcript.length > MAX_TRANSCRIPT ? transcript.slice(0, MAX_TRANSCRIPT) : transcript
        const system = 'You label meeting/video recordings for a searchable library. Given a transcript, respond with ONLY a raw JSON object — no markdown, no code fences, no prose. Shape exactly: {"description": string (one clear sentence, max 200 chars), "category": string (one or two words, e.g. "Onboarding"), "metaArea": string (2-4 space-separated hashtag tags, e.g. "#Onboarding #HR")}.'
        const userMsg = (currentTitle ? `Working title: ${currentTitle}\n\n` : '') + `Transcript:\n${clipped}`
        const aiResp = await env.ANTHROPIC.fetch('https://anthropic.vegvisr.org/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: auth.email || 'recordings-describe',
            model: 'claude-haiku-4-5-20251001',
            max_tokens: 400,
            temperature: 0.3,
            system,
            messages: [{ role: 'user', content: userMsg }],
          }),
        })
        const aiData = await aiResp.json().catch(() => ({}))
        if (!aiResp.ok) {
          return createResponse(JSON.stringify({ error: 'AI describe failed', details: aiData?.error || aiData }), 502)
        }
        const textBlock = (aiData?.content || []).find(b => b?.type === 'text')
        let raw = String(textBlock?.text || '').trim()
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
        let parsed = null
        try { parsed = JSON.parse(raw) } catch { /* fall through to raw-text fallback */ }
        const result = parsed && typeof parsed === 'object'
          ? {
              description: String(parsed.description || '').trim().slice(0, 200),
              category: String(parsed.category || '').trim().slice(0, 100),
              metaArea: String(parsed.metaArea || '').trim().slice(0, 200),
            }
          : { description: raw.slice(0, 200), category: '', metaArea: '' }
        return createResponse(JSON.stringify({ success: true, ...result, model: aiData?.model || 'claude-haiku-4-5-20251001' }))
      } catch (e) {
        console.error('Error in /realtime/recordings/describe:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // GET /realtime/recordings/academy[?admin=1]
    // Viewer mode (default): any authenticated caller; returns only videos visible
    // to them (published + in-window + audience match). admin=1: Admin/Superadmin
    // only; returns ALL academy videos with their full lifecycle metadata.
    if (pathname === '/realtime/recordings/academy' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const url = new URL(request.url)
        const adminMode = url.searchParams.get('admin') === '1'
        if (adminMode && !canManageRecordings(auth.role)) {
          return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        }

        // List the academy prefix with customMetadata. The academy set is small,
        // so a single (paginated) listing with client-side filtering is fine.
        const items = []
        let cursor
        do {
          const page = await env.MEETING_RECORDINGS.list({
            prefix: 'recordings/academy/',
            include: ['customMetadata', 'httpMetadata'],
            limit: 1000,
            cursor,
          })
          for (const obj of page.objects) {
            if (obj.key.endsWith('/')) continue // skip folder placeholder
            items.push(obj)
          }
          cursor = page.truncated ? page.cursor : undefined
        } while (cursor)

        const viewerEmail = String(auth.email || '').trim().toLowerCase()
        let viewerIsFounder = null // resolved lazily, once, only if a 'founders' video is seen
        const isFounder = async () => {
          if (viewerIsFounder !== null) return viewerIsFounder
          if (!viewerEmail) { viewerIsFounder = false; return false }
          try {
            const row = await env.vegvisr_org
              .prepare("SELECT 1 AS ok FROM world_founders WHERE lower(founder_email) = ? AND status = 'active' LIMIT 1")
              .bind(viewerEmail)
              .first()
            viewerIsFounder = !!row
          } catch (e) {
            console.error('world_founders lookup failed:', e)
            viewerIsFounder = false
          }
          return viewerIsFounder
        }

        const nowMs = Date.now()
        const out = []
        for (const obj of items) {
          const meta = obj.customMetadata || {}
          const status = (meta.status || 'published').toLowerCase() // absent ⇒ published
          let audience = { mode: 'all' }
          if (meta.audience) {
            try {
              const parsed = JSON.parse(meta.audience)
              if (parsed && typeof parsed.mode === 'string') audience = parsed
            } catch { /* malformed ⇒ treat as all */ }
          }
          const releaseAt = String(meta.releaseAt || '')
          const endAt = String(meta.endAt || '')
          const name = obj.key.replace(/^recordings\//, '')
          const labels = String(meta.labels || '')
            .split(',').map((s) => s.trim()).filter(Boolean)
          const playUrl = `https://realtimevideos.vegvisr.org/${obj.key}`
          const base = {
            key: obj.key,
            name,
            // `url` / `fileName` / `thumbnailUrl` / `duration` mirror the field
            // names the me-page Learn-tab template already renders, so swapping it
            // to this endpoint needs no template-render changes.
            url: playUrl,
            fileName: name,
            title: meta.title || name,
            labels,
            playUrl,
            thumbnailUrl: meta.thumbnailUrl || '',
            duration: meta.duration ? Number(meta.duration) : undefined,
            uploaded: obj.uploaded,
            size: obj.size,
          }

          if (adminMode) {
            out.push({
              ...base,
              status,
              audience,
              releaseAt,
              endAt,
              uploadedBy: meta.uploadedBy || '',
            })
            continue
          }

          // Viewer mode — apply the full visibility gate.
          if (status === 'draft') continue
          if (releaseAt && nowMs < Date.parse(releaseAt)) continue
          if (endAt && nowMs > Date.parse(endAt)) continue
          let visible = false
          if (audience.mode === 'all') {
            visible = true
          } else if (audience.mode === 'founders') {
            visible = await isFounder()
          } else if (audience.mode === 'emails') {
            const list = Array.isArray(audience.list) ? audience.list.map((e) => String(e).trim().toLowerCase()) : []
            visible = !!viewerEmail && list.includes(viewerEmail)
          }
          if (visible) out.push(base)
        }

        // Newest first.
        out.sort((a, b) => new Date(b.uploaded).getTime() - new Date(a.uploaded).getTime())
        return createResponse(JSON.stringify({ success: true, recordings: out }))
      } catch (e) {
        console.error('Error in GET /realtime/recordings/academy:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // POST /realtime/recordings/academy/meta — patch lifecycle fields on one academy
    // video. Only the provided fields are changed; existing customMetadata (title,
    // labels, uploadedBy, …) is preserved (Lesson 21: merge, never rebuild).
    if (pathname === '/realtime/recordings/academy/meta' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const body = await request.json()
        const key = String(body.key || '')
        if (!key.startsWith('recordings/academy/')) {
          return createResponse(JSON.stringify({ error: 'key must be an academy recording (recordings/academy/…)' }), 400)
        }

        // Build a patch of ONLY the provided fields.
        const patch = {}
        if (body.status !== undefined) {
          const status = String(body.status).toLowerCase()
          if (status !== 'draft' && status !== 'published') {
            return createResponse(JSON.stringify({ error: "status must be 'draft' or 'published'" }), 400)
          }
          patch.status = status
        }
        if (body.audience !== undefined) {
          const a = typeof body.audience === 'string' ? safeJsonParse(body.audience) : body.audience
          if (!a || typeof a.mode !== 'string' || !['all', 'founders', 'emails'].includes(a.mode)) {
            return createResponse(JSON.stringify({ error: "audience.mode must be 'all', 'founders', or 'emails'" }), 400)
          }
          const normalized = { mode: a.mode }
          if (a.mode === 'emails') {
            const list = Array.isArray(a.list) ? a.list : []
            normalized.list = list
              .map((e) => String(e || '').trim().toLowerCase())
              .filter((e) => e.includes('@'))
              .slice(0, 500)
          }
          patch.audience = JSON.stringify(normalized)
        }
        if (body.releaseAt !== undefined) {
          patch.releaseAt = normalizeIsoOrEmpty(body.releaseAt)
        }
        if (body.endAt !== undefined) {
          patch.endAt = normalizeIsoOrEmpty(body.endAt)
        }
        if (Object.keys(patch).length === 0) {
          return createResponse(JSON.stringify({ error: 'No fields to update' }), 400)
        }
        patch.updatedBy = auth.email || ''
        patch.updatedAt = new Date().toISOString()

        const obj = await env.MEETING_RECORDINGS.get(key)
        if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
        await env.MEETING_RECORDINGS.put(key, obj.body, {
          httpMetadata: obj.httpMetadata,
          customMetadata: {
            ...(obj.customMetadata || {}), // preserve title/labels/uploadedBy/etc
            ...patch,
          },
        })

        const merged = { ...(obj.customMetadata || {}), ...patch }
        return createResponse(JSON.stringify({
          success: true,
          key,
          status: merged.status || 'published',
          audience: merged.audience ? safeJsonParse(merged.audience) || { mode: 'all' } : { mode: 'all' },
          releaseAt: merged.releaseAt || '',
          endAt: merged.endAt || '',
        }))
      } catch (e) {
        console.error('Error in POST /realtime/recordings/academy/meta:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // POST /realtime/recordings/academy/delete — delete one academy video from the
    // shared bucket (no per-user R2 branch, unlike /recordings/delete).
    if (pathname === '/realtime/recordings/academy/delete' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)

        const body = await request.json()
        const key = String(body.key || '')
        if (!key.startsWith('recordings/academy/')) {
          return createResponse(JSON.stringify({ error: 'key must be an academy recording (recordings/academy/…)' }), 400)
        }
        await env.MEETING_RECORDINGS.delete(key)
        return createResponse(JSON.stringify({ success: true, key }))
      } catch (e) {
        console.error('Error in POST /realtime/recordings/academy/delete:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/delete ───────────────────────────────────────
    if (pathname === '/realtime/recordings/delete' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)

        const body = await request.json()
        const { key } = body || {}
        if (!key) return createResponse(JSON.stringify({ error: 'key is required' }), 400)

        // Operate on the caller's own bucket; asUser is Superadmin-only.
        const eff = await resolveEffectiveEmail(request, auth, body?.asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const creds = await getUserCloudflareCredentials(eff.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)

        if (useOwnR2) {
          const headResp = await r2Head(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!headResp.ok) return createResponse(JSON.stringify({ error: 'Recording not found in user R2 bucket' }), 404)
          const delResp = await r2Delete(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!delResp.ok && delResp.status !== 404) {
            const t = await delResp.text()
            return createResponse(JSON.stringify({ error: 'Failed to delete from user R2 bucket', details: t }), 502)
          }
        } else {
          if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)
          const obj = await env.MEETING_RECORDINGS.head(key)
          if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
          await env.MEETING_RECORDINGS.delete(key)
        }
        return createResponse(JSON.stringify({ success: true, deleted: key }))
      } catch (e) {
        console.error('Error in /realtime/recordings/delete:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/recordings/download ──────────────────────────────────────
    if (pathname === '/realtime/recordings/download' && request.method === 'GET') {
      try {
        const queryToken = url.searchParams.get('token')
        let downloadRequest = request
        if (queryToken && !request.headers.get('X-API-Token')) {
          downloadRequest = new Request(request.url, {
            method: request.method,
            headers: new Headers([...request.headers.entries(), ['X-API-Token', queryToken]]),
          })
        }
        const auth = await validateWorkerApiToken(downloadRequest, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)

        const key = url.searchParams.get('key')
        const rtkUrl = url.searchParams.get('rtk_url')
        if (rtkUrl) {
          let parsedRtkUrl
          try {
            parsedRtkUrl = new URL(rtkUrl)
          } catch {
            return createResponse(JSON.stringify({ error: 'Invalid rtk_url parameter' }), 400)
          }
          if (parsedRtkUrl.protocol !== 'https:') return createResponse(JSON.stringify({ error: 'rtk_url must use https' }), 400)

          const upstream = await fetch(parsedRtkUrl.toString())
          if (!upstream.ok) {
            return createResponse(JSON.stringify({ error: `RealtimeKit download failed: ${upstream.status}` }), upstream.status)
          }
          const upstreamType = upstream.headers.get('content-type') || 'video/mp4'
          const contentDisposition = upstream.headers.get('content-disposition')
          const fallbackName = parsedRtkUrl.pathname.split('/').pop() || 'recording.mp4'
          return new Response(upstream.body, {
            headers: {
              ...corsHeaders,
              'Content-Type': upstreamType,
              'Content-Disposition': contentDisposition || `attachment; filename="${fallbackName}"`,
              ...(upstream.headers.get('content-length') ? { 'Content-Length': upstream.headers.get('content-length') } : {}),
            },
          })
        }

        if (!key) return createResponse(JSON.stringify({ error: 'key query parameter is required' }), 400)

        const fileName = key.split('/').pop() || 'recording'
        // Forwarded to R2 so a browser can resume or seek a multi-hundred-MB
        // recording instead of restarting the whole transfer.
        const rangeHeader = request.headers.get('range')

        // A World Founder's recordings live in their OWN R2 bucket, not the
        // shared binding — resolve that first (asUser honoured for Superadmin),
        // exactly as /realtime/recordings lists them and /recordings/shared serves them.
        const eff = await resolveEffectiveEmail(request, auth)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const creds = await getUserCloudflareCredentials(eff.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)

        // `redirect=1` — a browser navigation (the Download button), not a fetch.
        // Hand the browser a presigned R2 URL and let it pull the bytes directly:
        // no worker egress, no 128 MB memory ceiling, native resume. Only for
        // navigations: a cross-origin *fetch* could not read the redirected
        // response without a bucket CORS policy, so the callers that decode the
        // bytes in JS (transcribe, audio extract) deliberately omit the flag.
        if (useOwnR2 && url.searchParams.get('redirect') === '1') {
          try {
            const signed = await r2PresignGet(
              creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId, 3600,
              { 'response-content-disposition': `attachment; filename="${fileName}"` }
            )
            return new Response(null, { status: 302, headers: { ...corsHeaders, Location: signed } })
          } catch (presignErr) {
            console.error('download presign failed, streaming instead:', presignErr)
          }
        }

        if (useOwnR2) {
          const getResp = await r2Get(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId, rangeHeader)
          if (getResp.ok) {
            return new Response(getResp.body, {
              status: getResp.status, // 206 when a Range was satisfied
              headers: {
                ...corsHeaders,
                'Content-Type': getResp.headers.get('content-type') || 'video/mp4',
                'Content-Disposition': `attachment; filename="${fileName}"`,
                'Accept-Ranges': 'bytes',
                ...(getResp.headers.get('content-range') ? { 'Content-Range': getResp.headers.get('content-range') } : {}),
                ...(getResp.headers.get('content-length') ? { 'Content-Length': getResp.headers.get('content-length') } : {}),
              },
            })
          }
        }

        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recordings bucket not configured' }), 500)
        // The shared bucket is commingled — prove ownership before reading a key
        // out of it. (The own-bucket path above needs no such check: that bucket
        // belongs to the effective user by definition.)
        if (!(await canReadSharedRecording(key, auth, eff, env))) {
          return createResponse(JSON.stringify({ error: 'You do not have access to this recording' }), 403)
        }
        // The R2 binding parses the Range header itself when handed the Headers object.
        const obj = await env.MEETING_RECORDINGS.get(key, rangeHeader ? { range: request.headers } : undefined)
        if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)

        const outHeaders = {
          ...corsHeaders,
          'Content-Type': obj.httpMetadata?.contentType || 'video/mp4',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Accept-Ranges': 'bytes',
        }
        let status = 200
        if (rangeHeader && obj.range) {
          // `suffix` ranges ("bytes=-500") resolve from the end of the object.
          const start = obj.range.suffix != null ? obj.size - obj.range.suffix : (obj.range.offset || 0)
          const length = obj.range.suffix != null ? obj.range.suffix : (obj.range.length ?? obj.size - start)
          outHeaders['Content-Range'] = `bytes ${start}-${start + length - 1}/${obj.size}`
          outHeaders['Content-Length'] = String(length)
          status = 206
        } else {
          outHeaders['Content-Length'] = String(obj.size)
        }
        return new Response(obj.body, { status, headers: outHeaders })
      } catch (e) {
        console.error('Error in /realtime/recordings/download:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/share-token ─────────────────────────────────
    // Mint a 7-day public link for one recording. The recording is verified to
    // exist first (own R2, then shared bucket) so a share link can never point at
    // nothing. The token row in `recording_share_tokens` carries owner_email, so
    // the redeeming GET below can resolve the right bucket without any auth.
    if (pathname === '/realtime/recordings/share-token' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!canManageRecordings(auth.role)) return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        const body = await request.json().catch(() => ({}))
        const { key, fileName } = body
        if (!key) return createResponse(JSON.stringify({ error: 'key is required' }), 400)
        const eff = await resolveEffectiveEmail(request, auth, body.asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        let found = false
        const creds = await getUserCloudflareCredentials(eff.email, env)
        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          const headResp = await r2Head(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (headResp.ok) found = true
        }
        if (!found && env.MEETING_RECORDINGS) {
          const head = await env.MEETING_RECORDINGS.head(key)
          if (head) found = true
        }
        if (!found) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
        const tokenId = crypto.randomUUID()
        const now = new Date()
        const validUntil = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
        await env.vegvisr_org.prepare(
          'INSERT INTO recording_share_tokens (id, owner_email, r2_key, file_name, valid_until, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).bind(tokenId, eff.email, key, fileName || key.split('/').pop() || 'recording', validUntil.toISOString(), auth.email, now.toISOString()).run()
        const shareUrl = `https://api.vegvisr.org/realtime/recordings/shared?token=${tokenId}`
        return createResponse(JSON.stringify({ success: true, token: tokenId, url: shareUrl, validUntil: validUntil.toISOString() }))
      } catch (e) {
        console.error('Error in /realtime/recordings/share-token:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/recordings/shared?token=… ───────────────────────────────
    // Public redemption of the link minted above — deliberately unauthenticated;
    // possession of the token IS the authorization. Streams the object inline so
    // a browser plays it rather than downloading. Revoked and expired tokens are
    // rejected before any bucket read.
    if (pathname === '/realtime/recordings/shared' && request.method === 'GET') {
      try {
        const tokenId = url.searchParams.get('token')
        if (!tokenId) return createResponse(JSON.stringify({ error: 'token query parameter is required' }), 400)
        const row = await env.vegvisr_org.prepare(
          'SELECT owner_email, r2_key, file_name, valid_until, revoked_at FROM recording_share_tokens WHERE id = ?'
        ).bind(tokenId).first()
        if (!row) return createResponse(JSON.stringify({ error: 'Invalid share link' }), 404)
        if (row.revoked_at) return createResponse(JSON.stringify({ error: 'This share link has been revoked' }), 403)
        if (new Date(row.valid_until).getTime() < Date.now()) return createResponse(JSON.stringify({ error: 'This share link has expired' }), 403)
        const key = row.r2_key
        const fileName = row.file_name || key.split('/').pop() || 'recording'
        const creds = await getUserCloudflareCredentials(row.owner_email, env)
        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          const getResp = await r2Get(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (getResp.ok) {
            return new Response(getResp.body, {
              headers: {
                ...corsHeaders,
                'Content-Type': getResp.headers.get('content-type') || 'video/mp4',
                'Content-Disposition': `inline; filename="${fileName}"`,
                ...(getResp.headers.get('content-length') ? { 'Content-Length': getResp.headers.get('content-length') } : {}),
              },
            })
          }
        }
        if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
        const obj = await env.MEETING_RECORDINGS.get(key)
        if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
        return new Response(obj.body, {
          headers: {
            ...corsHeaders,
            'Content-Type': obj.httpMetadata?.contentType || 'video/mp4',
            'Content-Disposition': `inline; filename="${fileName}"`,
            'Content-Length': obj.size,
          },
        })
      } catch (e) {
        console.error('Error in /realtime/recordings/shared:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/recordings/transcribe ───────────────────────────────────
    if (pathname === '/realtime/recordings/transcribe' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        if (!env.WHISPER_WORKER) return createResponse(JSON.stringify({ error: 'WHISPER_WORKER service binding not configured' }), 500)

        const body = await request.json()
        const { key } = body
        if (!key) return createResponse(JSON.stringify({ error: 'key is required (R2 key of the recording)' }), 400)

        // Own bucket first, shared binding as fallback — same resolution as
        // /realtime/recordings/download. Without it every own-bucket owner 404s.
        const eff = await resolveEffectiveEmail(request, auth, body.asUser)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const creds = await getUserCloudflareCredentials(eff.email, env)

        let audioBuffer = null
        let contentType = null
        const ext = key.split('.').pop()?.toLowerCase() || 'mp4'
        if (creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId) {
          const getResp = await r2Get(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (getResp.ok) {
            audioBuffer = await getResp.arrayBuffer()
            contentType = getResp.headers.get('content-type') || null
          }
        }
        if (!audioBuffer) {
          if (!env.MEETING_RECORDINGS) return createResponse(JSON.stringify({ error: `Recording not found: ${key}` }), 404)
          if (!(await canReadSharedRecording(key, auth, eff, env))) {
            return createResponse(JSON.stringify({ error: 'You do not have access to this recording' }), 403)
          }
          const obj = await env.MEETING_RECORDINGS.get(key)
          if (!obj) return createResponse(JSON.stringify({ error: `Recording not found: ${key}` }), 404)
          audioBuffer = await obj.arrayBuffer()
          contentType = obj.httpMetadata?.contentType || null
        }
        contentType = contentType || (ext === 'webm' ? 'audio/webm' : 'audio/mp4')
        const sizeMB = (audioBuffer.byteLength / 1024 / 1024).toFixed(2)

        const whisperResponse = await env.WHISPER_WORKER.fetch(
          new Request('https://whisper.vegvisr.org/transcribe', {
            method: 'POST',
            headers: { 'Content-Type': contentType, 'X-File-Name': key.split('/').pop() || `recording.${ext}` },
            body: audioBuffer,
          })
        )
        const result = await whisperResponse.json()
        if (!whisperResponse.ok) return createResponse(JSON.stringify({ error: 'Transcription failed', details: result.error || result, sizeMB }), whisperResponse.status)
        return createResponse(JSON.stringify({ success: true, key, sizeMB, text: result.text || '', transcription: result.transcription || result, model: result.model || '@cf/openai/whisper' }))
      } catch (e) {
        console.error('Error in /realtime/recordings/transcribe:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET/POST /realtime/recordings/transcript ───────────────────────────────
    // Save or read the transcript sidecar for one recording. The text is produced in the browser
    // (chunked Whisper) or by /recordings/transcribe; before this endpoint existed there was NO
    // save step at all — the transcript lived in React state and a reload lost it (2026-09-12).
    if (pathname === '/realtime/recordings/transcript' && (request.method === 'POST' || request.method === 'GET')) {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const isWrite = request.method === 'POST'
        if (isWrite && !canManageRecordings(auth.role)) {
          return createResponse(JSON.stringify({ error: 'Admin or Superadmin access required' }), 403)
        }
        const body = isWrite ? await request.json().catch(() => ({})) : {}
        const url = new URL(request.url)
        const key = String((isWrite ? body.key : url.searchParams.get('key')) || '').trim()
        if (!key) return createResponse(JSON.stringify({ error: 'key is required (the R2 key of the recording)' }), 400)
        if (isTranscriptKey(key)) return createResponse(JSON.stringify({ error: 'key must be the recording, not its transcript sidecar' }), 400)

        const eff = await resolveEffectiveEmail(request, auth, isWrite ? body.asUser : undefined)
        if (!eff.ok) return createResponse(JSON.stringify({ error: eff.error }), eff.status)
        const creds = await getUserCloudflareCredentials(eff.email, env)
        const useOwnR2 = !!(creds.r2AccessKeyId && creds.r2Secret && creds.r2Bucket && creds.r2AccountId)
        const sidecarKey = transcriptKeyFor(key)

        // A RealtimeKit cloud recording has no bucket: its "key" is an RTK recording id, so there is
        // nothing to put a sidecar beside. Say that, instead of writing the text somewhere it will
        // never be found again.
        if (!useOwnR2 && !env.MEETING_RECORDINGS) {
          return createResponse(JSON.stringify({ error: 'This recording has no storage bucket (RealtimeKit cloud only). Sync it to R2 first, then save the transcript.' }), 409)
        }

        if (isWrite) {
          const text = typeof body.text === 'string' ? body.text : ''
          if (!text.trim()) return createResponse(JSON.stringify({ error: 'text is required' }), 400)
          const payload = JSON.stringify({
            key,
            text,
            chars: text.length,
            model: String(body.model || '').slice(0, 80) || null,
            source: String(body.source || '').slice(0, 40) || null,
            savedBy: auth.email || '',
            savedAt: new Date().toISOString(),
          })
          if (useOwnR2) {
            // Confirm the recording exists in THIS bucket before writing beside it — otherwise a
            // wrong key silently creates an orphan sidecar nobody will ever open.
            const head = await r2Head(creds.r2Bucket, key, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
            if (!head.ok) return createResponse(JSON.stringify({ error: 'Recording not found in your R2 bucket' }), 404)
            const put = await r2Put(creds.r2Bucket, sidecarKey, payload, 'application/json', { recordingkey: key, savedby: auth.email || '' }, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
            if (!put.ok) {
              const details = await put.text()
              return createResponse(JSON.stringify({ error: 'Failed to write the transcript to your R2 bucket', details }), 502)
            }
          } else {
            if (!(await canReadSharedRecording(key, auth, eff, env))) {
              return createResponse(JSON.stringify({ error: 'You do not have access to this recording' }), 403)
            }
            const obj = await env.MEETING_RECORDINGS.head(key)
            if (!obj) return createResponse(JSON.stringify({ error: 'Recording not found' }), 404)
            await env.MEETING_RECORDINGS.put(sidecarKey, payload, {
              httpMetadata: { contentType: 'application/json' },
              customMetadata: { recordingKey: key, savedBy: auth.email || '' },
            })
          }
          return createResponse(JSON.stringify({ success: true, key, transcriptKey: sidecarKey, chars: text.length }))
        }

        // READ
        if (useOwnR2) {
          const get = await r2Get(creds.r2Bucket, sidecarKey, creds.r2AccessKeyId, creds.r2Secret, creds.r2AccountId)
          if (!get.ok) return createResponse(JSON.stringify({ success: true, key, found: false }), 200)
          const saved = safeJsonParse(await get.text())
          if (!saved) return createResponse(JSON.stringify({ success: true, key, found: false }), 200)
          return createResponse(JSON.stringify({ success: true, key, found: true, ...saved }))
        }
        if (!(await canReadSharedRecording(key, auth, eff, env))) {
          return createResponse(JSON.stringify({ error: 'You do not have access to this recording' }), 403)
        }
        const obj = await env.MEETING_RECORDINGS.get(sidecarKey)
        if (!obj) return createResponse(JSON.stringify({ success: true, key, found: false }), 200)
        const saved = safeJsonParse(await obj.text())
        if (!saved) return createResponse(JSON.stringify({ success: true, key, found: false }), 200)
        return createResponse(JSON.stringify({ success: true, key, found: true, ...saved }))
      } catch (e) {
        console.error('Error in /realtime/recordings/transcript:', e)
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/waiting-room/knock ──────────────────────────────────────
    if (pathname === '/realtime/waiting-room/knock' && request.method === 'POST') {
      try {
        const { meetingId, guestEmail, guestName } = await request.json()
        if (!meetingId || !guestEmail) return createResponse(JSON.stringify({ error: 'meetingId and guestEmail required' }), 400)
        const name = guestName || guestEmail
        const id = crypto.randomUUID()
        await env.vegvisr_org.prepare(
          `INSERT INTO realtime_waiting_room (id, meeting_id, guest_email, guest_name, status)
           VALUES (?, ?, ?, ?, 'waiting')
           ON CONFLICT(meeting_id, guest_email) DO UPDATE SET
             status = 'waiting', guest_name = excluded.guest_name, updated_at = unixepoch()`
        ).bind(id, meetingId, guestEmail, name).run()
        return createResponse(JSON.stringify({ success: true, guestEmail }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/waiting-room/status ──────────────────────────────────────
    if (pathname === '/realtime/waiting-room/status' && request.method === 'GET') {
      try {
        const meetingId = url.searchParams.get('meetingId')
        const guestEmail = url.searchParams.get('guestEmail')
        if (!meetingId || !guestEmail) return createResponse(JSON.stringify({ error: 'meetingId and guestEmail required' }), 400)
        const row = await env.vegvisr_org.prepare(
          `SELECT status FROM realtime_waiting_room WHERE meeting_id = ? AND guest_email = ? LIMIT 1`
        ).bind(meetingId, guestEmail).first()
        return createResponse(JSON.stringify({ success: true, status: row?.status || 'unknown' }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/waiting-room/list ────────────────────────────────────────
    if (pathname === '/realtime/waiting-room/list' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const meetingId = url.searchParams.get('meetingId')
        if (!meetingId) return createResponse(JSON.stringify({ error: 'meetingId required' }), 400)
        const rows = await env.vegvisr_org.prepare(
          `SELECT id, guest_email, guest_name, status, created_at FROM realtime_waiting_room
           WHERE meeting_id = ? AND status = 'waiting' ORDER BY created_at ASC`
        ).bind(meetingId).all()
        return createResponse(JSON.stringify({ success: true, guests: rows.results || [] }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/waiting-room/admit ──────────────────────────────────────
    if (pathname === '/realtime/waiting-room/admit' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const { meetingId, guestEmail } = await request.json()
        if (!meetingId || !guestEmail) return createResponse(JSON.stringify({ error: 'meetingId and guestEmail required' }), 400)
        await env.vegvisr_org.prepare(
          `UPDATE realtime_waiting_room SET status = 'admitted', updated_at = unixepoch() WHERE meeting_id = ? AND guest_email = ?`
        ).bind(meetingId, guestEmail).run()
        return createResponse(JSON.stringify({ success: true }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/waiting-room/deny ───────────────────────────────────────
    if (pathname === '/realtime/waiting-room/deny' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const { meetingId, guestEmail } = await request.json()
        if (!meetingId || !guestEmail) return createResponse(JSON.stringify({ error: 'meetingId and guestEmail required' }), 400)
        await env.vegvisr_org.prepare(
          `UPDATE realtime_waiting_room SET status = 'denied', updated_at = unixepoch() WHERE meeting_id = ? AND guest_email = ?`
        ).bind(meetingId, guestEmail).run()
        return createResponse(JSON.stringify({ success: true }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── GET /realtime/telemetry/selftest ─ Slice 1: per-owner KV provisioning check
    // Proves KV access with a PUT → GET → DELETE round-trip against the owner's own
    // namespace. Superadmin / System Owner may target another owner via ?email=;
    // everyone else tests their own creds. No "done" without this passing (Lesson 1).
    if (pathname === '/realtime/telemetry/selftest' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const isPriv = auth.isSystemOwner || auth.role === 'Superadmin'
        const targetEmail = (isPriv && url.searchParams.get('email')) || auth.email
        const creds = await getUserCloudflareCredentials(targetEmail, env)
        if (!kvConfigured(creds)) {
          return createResponse(JSON.stringify({
            success: false, configured: false, email: targetEmail,
            error: `No KV creds for ${targetEmail} — set cf_kv_namespace_id + cf_kv_token in config`,
          }), 400)
        }
        const probeKey = `tel:selftest:${targetEmail}`
        const probeVal = JSON.stringify({ ok: true, by: auth.email })
        const put = await kvPut(creds, probeKey, probeVal)
        if (!put.ok) {
          return createResponse(JSON.stringify({ success: false, step: 'put', status: put.status, body: await put.text() }), 502)
        }
        const get = await kvGet(creds, probeKey)
        const got = get.ok ? await get.text() : null
        const del = await kvDelete(creds, probeKey)
        const after = await kvGet(creds, probeKey)
        return createResponse(JSON.stringify({
          success: put.ok && get.ok && got === probeVal && del.ok && after.status === 404,
          email: targetEmail, namespaceId: creds.kvNamespaceId,
          put: put.status, get: get.status, matched: got === probeVal,
          delete: del.status, afterDelete: after.status,
        }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/telemetry ─ Slice 2: host-browser capture sink ─────────
    // The host's browser batches participant events (join/leave/mute/video/
    // speaking) and flushes them here every ~10 s. Events land in the MEETING
    // OWNER's KV (getMeetingOwnerCredentials), keyed by meetingId + sessionId, as
    // an append-only batch (new key per flush — no read-modify-write race on the
    // log). Owners without KV creds are a silent no-op, not an error.
    // Trust model (PLAN anti-goal): we trust the host client; any valid token may
    // POST for a meetingId. Tightening to verified-host is a later slice.
    if (pathname === '/realtime/telemetry' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const { meetingId, sessionId, events } = await request.json()
        if (!meetingId || !sessionId || !Array.isArray(events)) {
          return createResponse(JSON.stringify({ error: 'meetingId, sessionId, events[] required' }), 400)
        }
        if (events.length === 0) return createResponse(JSON.stringify({ success: true, stored: 0 }))
        const creds = await getMeetingOwnerCredentials(meetingId, env)
        if (!kvConfigured(creds)) {
          return createResponse(JSON.stringify({ success: true, stored: 0, reason: 'owner has no telemetry KV' }))
        }
        const batchTs = Date.now()
        const key = `tel:${meetingId}:${sessionId}:events:${batchTs}`
        const put = await kvPut(creds, key, JSON.stringify({ meetingId, sessionId, writtenAt: batchTs, by: auth.email, events }))
        if (!put.ok) {
          return createResponse(JSON.stringify({ success: false, step: 'put', status: put.status, body: await put.text() }), 502)
        }
        // Lightweight session index so the read API (Slice 4) can enumerate
        // sessions without a full KV list. RMW is safe under 1A (single host).
        try {
          const idxKey = `tel:${meetingId}:index`
          const idxResp = await kvGet(creds, idxKey)
          let idx = { sessions: {} }
          if (idxResp.ok) { try { idx = JSON.parse(await idxResp.text()) } catch { idx = { sessions: {} } } }
          if (!idx.sessions) idx.sessions = {}
          const s = idx.sessions[sessionId] || { startedAt: batchTs, hostEmail: auth.email }
          s.lastSeen = batchTs
          s.eventCount = (s.eventCount || 0) + events.length
          idx.sessions[sessionId] = s
          await kvPut(creds, idxKey, JSON.stringify(idx))
        } catch (e) { console.error('[telemetry] index upsert failed:', e) }
        return createResponse(JSON.stringify({ success: true, stored: events.length, key }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── POST /realtime/telemetry/rollup ─ Slice 3: session summary on close ────
    // Called when the host leaves/closes. Optional `events` = the host's final
    // un-flushed buffer (written as a last batch so nothing is lost). Then reads
    // every events:* batch for the session, computes the per-participant summary,
    // writes `tel:{meetingId}:{sessionId}:summary`, and stamps `endedAt` on the
    // session index. Idempotent — re-running just recomputes from the same log.
    if (pathname === '/realtime/telemetry/rollup' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ error: auth.error }), 401)
        const { meetingId, sessionId, events, endedAt: bodyEndedAt } = await request.json()
        if (!meetingId || !sessionId) {
          return createResponse(JSON.stringify({ error: 'meetingId and sessionId required' }), 400)
        }
        const creds = await getMeetingOwnerCredentials(meetingId, env)
        if (!kvConfigured(creds)) {
          return createResponse(JSON.stringify({ success: true, stored: false, reason: 'owner has no telemetry KV' }))
        }
        // Persist the final tail batch first, so the rollup sees the last events.
        if (Array.isArray(events) && events.length) {
          const ts = Date.now()
          await kvPut(creds, `tel:${meetingId}:${sessionId}:events:${ts}`,
            JSON.stringify({ meetingId, sessionId, writtenAt: ts, by: auth.email, events }))
        }
        // Gather the whole event log for this session.
        const listResp = await kvList(creds, `tel:${meetingId}:${sessionId}:events:`)
        let keys = []
        if (listResp.ok) { try { keys = ((await listResp.json()).result || []).map((k) => k.name) } catch { keys = [] } }
        const all = []
        for (const k of keys) {
          const r = await kvGet(creds, k)
          if (r.ok) { try { const b = JSON.parse(await r.text()); if (Array.isArray(b.events)) all.push(...b.events) } catch { /* skip bad batch */ } }
        }
        // startedAt / hostEmail from the index when available.
        let startedAt = null, hostEmail = auth.email
        let idx = { sessions: {} }
        try {
          const ir = await kvGet(creds, `tel:${meetingId}:index`)
          if (ir.ok) { idx = JSON.parse(await ir.text()); if (!idx.sessions) idx.sessions = {} }
          const si = idx.sessions[sessionId]
          if (si) { startedAt = si.startedAt ?? null; hostEmail = si.hostEmail || hostEmail }
        } catch { idx = { sessions: {} } }
        const tsList = all.map((e) => e && e.ts).filter((n) => typeof n === 'number')
        const maxTs = tsList.length ? Math.max(...tsList) : null
        if (startedAt == null) startedAt = tsList.length ? Math.min(...tsList) : Date.now()
        // endedAt: client's close time wins (true tail), else a prior rollup's
        // value (stable on recompute), else last event. Never before last event.
        const existingEnded = idx.sessions?.[sessionId]?.endedAt
        let endedAt = (typeof bodyEndedAt === 'number') ? bodyEndedAt
          : (existingEnded != null ? existingEnded : (maxTs != null ? maxTs : startedAt))
        if (maxTs != null) endedAt = Math.max(endedAt, maxTs)
        const summary = computeSessionSummary(meetingId, sessionId, hostEmail, all, startedAt, endedAt)
        await kvPut(creds, `tel:${meetingId}:${sessionId}:summary`, JSON.stringify(summary))
        // Stamp endedAt + summarized on the index.
        try {
          if (!idx.sessions) idx.sessions = {}
          const si = idx.sessions[sessionId] || { startedAt, hostEmail }
          si.endedAt = endedAt; si.summarized = true
          idx.sessions[sessionId] = si
          await kvPut(creds, `tel:${meetingId}:index`, JSON.stringify(idx))
        } catch (e) { console.error('[telemetry] rollup index stamp failed:', e) }
        return createResponse(JSON.stringify({ success: true, batches: keys.length, events: all.length, summary }))
      } catch (e) {
        return createResponse(JSON.stringify({ error: e.message }), 500)
      }
    }

    // ── Custom Slug Endpoints ─────────────────────────────────────────────────
    if (pathname === '/realtime/validate-slug' && request.method === 'POST') {
      try {
        const { slug, userEmail, requestJoinToken, shareToken } = await request.json()
        if (!slug) {
          return createResponse(JSON.stringify({ success: false, error: 'Missing slug' }), 400)
        }

        // ── Share-token path: bypasses email allowlist entirely ───────────────
        // The token is valid only inside [valid_from, valid_until] and only if
        // the slug is still active. We snapshot meeting_id at mint time so
        // re-pointing the slug afterwards doesn't change behaviour for tokens
        // already in the wild.
        if (shareToken) {
          const tokRow = await env.vegvisr_org
            .prepare(`SELECT t.id, t.meeting_id, t.valid_from, t.valid_until, t.revoked_at,
                             s.slug as slug_name, s.owner_email, s.active
                      FROM slug_share_tokens t
                      JOIN custom_room_slugs s ON s.id = t.slug_id
                      WHERE t.id = ?`)
            .bind(shareToken).first()
          if (!tokRow) {
            return createResponse(JSON.stringify({ success: false, error: 'Invalid or unknown share link' }), 403)
          }
          if (tokRow.revoked_at) {
            return createResponse(JSON.stringify({ success: false, error: 'This share link has been revoked' }), 403)
          }
          if (!tokRow.active) {
            return createResponse(JSON.stringify({ success: false, error: 'This room has been deactivated' }), 403)
          }
          if (tokRow.slug_name !== slug) {
            return createResponse(JSON.stringify({ success: false, error: 'Share link does not match this room' }), 403)
          }
          const nowIso = new Date().toISOString()
          if (nowIso < tokRow.valid_from) {
            return createResponse(JSON.stringify({ success: false, error: 'This share link is not active yet', validFrom: tokRow.valid_from }), 403)
          }
          if (nowIso > tokRow.valid_until) {
            return createResponse(JSON.stringify({ success: false, error: 'This share link has expired', validUntil: tokRow.valid_until }), 403)
          }

          // Mint a RealtimeKit participant token using the owner's RTK config
          const ownerCreds = await getUserCloudflareCredentials(tokRow.owner_email, env)
          if (!ownerCreds.appId || !ownerCreds.accountId || !ownerCreds.apiToken) {
            return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit not configured for room owner' }), 500)
          }
          const guestSuffix = shareToken.slice(0, 8)
          const presetName = env.REALTIMEKIT_PRESET_NAME || 'group_call_participant'
          const payload = {
            custom_participant_id: `slug-share-${guestSuffix}`,
            preset_name: presetName,
            name: 'Guest',
          }
          const rtResponse = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${ownerCreds.accountId}/realtime/kit/${ownerCreds.appId}/meetings/${encodeURIComponent(tokRow.meeting_id)}/participants`,
            { method: 'POST', headers: { Authorization: `Bearer ${ownerCreds.apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
          )
          if (!rtResponse.ok) {
            const errText = await rtResponse.text()
            return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit API error', details: errText }), 502)
          }
          const rtData = await rtResponse.json()
          const authToken = rtData?.data?.token
          if (!authToken) {
            return createResponse(JSON.stringify({ success: false, error: 'No token in RealtimeKit response' }), 502)
          }
          return createResponse(JSON.stringify({
            success: true,
            meetingId: tokRow.meeting_id,
            ownerEmail: tokRow.owner_email,
            authToken,
            displayName: 'Guest',
            isRegisteredUser: false,
            viaShareToken: true,
          }), 200)
        }

        // ── Email-allowlist path (original behaviour) ──────────────────────────
        if (!userEmail) {
          return createResponse(JSON.stringify({ success: false, error: 'Missing userEmail' }), 400)
        }
        const normalizedEmail = String(userEmail).trim().toLowerCase()
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
          return createResponse(JSON.stringify({ success: false, error: 'Invalid email format' }), 400)
        }
        const row = await env.vegvisr_org
          .prepare('SELECT id, meeting_id, owner_email, allowed_emails FROM custom_room_slugs WHERE slug = ? AND active = 1')
          .bind(slug).first()
        if (!row) {
          return createResponse(JSON.stringify({ success: false, error: 'Slug not found' }), 400)
        }
        const allowedEmails = JSON.parse(row.allowed_emails).map(e => String(e).trim().toLowerCase())
        if (!allowedEmails.includes(normalizedEmail)) {
          return createResponse(JSON.stringify({
            success: false,
            ownerEmail: row.owner_email,
            error: 'Not approved for this slug',
          }), 403)
        }

        // Look up the email in config table — if registered, use their display_name and user_id.
        // Otherwise use email's local-part and a guest-prefixed participant id.
        let displayName = normalizedEmail.split('@')[0]
        let registeredUserId = null
        let isRegisteredUser = false
        try {
          const userRow = await env.vegvisr_org
            .prepare('SELECT user_id, display_name FROM config WHERE LOWER(email) = ?')
            .bind(normalizedEmail).first()
          if (userRow) {
            isRegisteredUser = true
            registeredUserId = userRow.user_id || null
            if (userRow.display_name) displayName = userRow.display_name
          }
        } catch (e) {
          console.error('config lookup error (falling back to email local-part):', e)
        }

        // Only generate a RealtimeKit participant token when the caller asks for it (guest flow).
        // Logged-in users will fetch their own token via /realtime/join-token afterwards.
        if (!requestJoinToken) {
          return createResponse(JSON.stringify({
            success: true,
            meetingId: row.meeting_id,
            ownerEmail: row.owner_email,
            displayName,
            isRegisteredUser,
          }), 200)
        }

        // Approved + guest mode — generate RealtimeKit participant token using owner's RealtimeKit config
        const ownerCreds = await getUserCloudflareCredentials(row.owner_email, env)
        const appId = ownerCreds.appId
        const accountId = ownerCreds.accountId
        const apiToken = ownerCreds.apiToken
        if (!appId || !accountId || !apiToken) {
          return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit not configured for room owner' }), 500)
        }

        const presetName = env.REALTIMEKIT_PRESET_NAME || 'group_call_participant'
        const participantId = registeredUserId || `slug-guest-${normalizedEmail}`
        const payload = {
          custom_participant_id: participantId,
          preset_name: presetName,
          name: displayName,
        }

        const rtResponse = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/realtime/kit/${appId}/meetings/${encodeURIComponent(row.meeting_id)}/participants`,
          { method: 'POST', headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
        )
        if (!rtResponse.ok) {
          const errText = await rtResponse.text()
          return createResponse(JSON.stringify({ success: false, error: 'RealtimeKit API error', details: errText }), 502)
        }
        const rtData = await rtResponse.json()
        const authToken = rtData?.data?.token
        if (!authToken) {
          return createResponse(JSON.stringify({ success: false, error: 'No token in RealtimeKit response' }), 502)
        }

        return createResponse(JSON.stringify({
          success: true,
          meetingId: row.meeting_id,
          ownerEmail: row.owner_email,
          authToken,
          displayName,
          isRegisteredUser,
        }), 200)
      } catch (e) {
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/slugs/create' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) {
          return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
        }
        if (!canManageSlugs(auth.role)) {
          return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
        }
        const user = { email: auth.email }
        const { slug, meetingId, allowedEmails, scheduledStartAt } = await request.json()
        if (!slug || !meetingId || !allowedEmails) {
          return createResponse(JSON.stringify({ success: false, error: 'Missing required fields' }), 400)
        }
        if (!/^[a-z0-9\-]{3,50}$/.test(slug) || /^-|-$|--/.test(slug)) {
          return createResponse(JSON.stringify({ success: false, error: 'Invalid slug format' }), 400)
        }
        if (!Array.isArray(allowedEmails) || allowedEmails.length === 0) {
          return createResponse(JSON.stringify({ success: false, error: 'allowedEmails must be a non-empty array' }), 400)
        }
        for (const email of allowedEmails) {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return createResponse(JSON.stringify({ success: false, error: `Invalid email format: ${email}` }), 400)
          }
        }
        // Optional scheduledStartAt: ISO datetime string. We just store what we're given.
        let scheduledIso = null
        if (scheduledStartAt != null && scheduledStartAt !== '') {
          const d = new Date(scheduledStartAt)
          if (isNaN(d.getTime())) {
            return createResponse(JSON.stringify({ success: false, error: 'Invalid scheduledStartAt (not a date)' }), 400)
          }
          scheduledIso = d.toISOString()
        }
        if (!(await callerOwnsMeeting(user.email, meetingId, env))) {
          return createResponse(JSON.stringify({ success: false, error: 'Forbidden: a slug can only point at a room or meeting you own' }), 403)
        }
        const existing = await env.vegvisr_org.prepare('SELECT id FROM custom_room_slugs WHERE slug = ?').bind(slug).first()
        if (existing) {
          return createResponse(JSON.stringify({ success: false, error: 'Slug already exists' }), 409)
        }
        const slugId = crypto.randomUUID()
        const now = new Date().toISOString()
        await env.vegvisr_org
          .prepare('INSERT INTO custom_room_slugs (id, slug, meeting_id, owner_email, allowed_emails, created_at, updated_at, active, scheduled_start_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)')
          .bind(slugId, slug, meetingId, user.email, JSON.stringify(allowedEmails), now, now, scheduledIso).run()
        return createResponse(JSON.stringify({ success: true, slugId, slug, meetingId, url: `https://realtime.vegvisr.org/${slug}`, scheduledStartAt: scheduledIso }), 201)
      } catch (e) {
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/slugs' && request.method === 'GET') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) {
          return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
        }
        if (!canManageSlugs(auth.role)) {
          return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
        }
        const user = { email: auth.email }
        const result = await env.vegvisr_org
          .prepare('SELECT id, slug, meeting_id, owner_email, allowed_emails, active, created_at, scheduled_start_at FROM custom_room_slugs WHERE owner_email = ? AND active = 1 ORDER BY created_at DESC')
          .bind(user.email).all()
        const rawSlugs = result.results.map(row => ({
          row,
          allowedEmails: JSON.parse(row.allowed_emails),
        }))
        const emails = [...new Set(rawSlugs.flatMap(x => x.allowedEmails).map(e => String(e).trim().toLowerCase()).filter(Boolean))]
        const nameByEmail = new Map()
        if (emails.length) {
          try {
            const placeholders = emails.map(() => '?').join(', ')
            const q = await env.vegvisr_org
              .prepare(`SELECT LOWER(email) AS email, json_extract(data, '$.profile.name') AS name FROM config WHERE LOWER(email) IN (${placeholders})`)
              .bind(...emails)
              .all()
            for (const r of q?.results || []) {
              if (r?.email && r?.name) nameByEmail.set(String(r.email).toLowerCase(), String(r.name))
            }
          } catch {
            /* proceed with email-only if config lookup fails */
          }
        }
        const slugs = rawSlugs.map(({ row, allowedEmails }) => ({
          id: row.id,
          slug: row.slug,
          meetingId: row.meeting_id,
          ownerEmail: row.owner_email,
          allowedEmails,
          allowedUsers: allowedEmails.map(email => ({ email, name: nameByEmail.get(String(email).trim().toLowerCase()) || null })),
          active: row.active === 1,
          createdAt: row.created_at,
          scheduledStartAt: row.scheduled_start_at,
        }))
        return createResponse(JSON.stringify({ success: true, slugs }), 200)
      } catch (e) {
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    {
      const updateMatch = pathname.match(/^\/realtime\/slugs\/([^/]+)\/update$/)
      if (updateMatch && request.method === 'POST') {
        try {
          const slugId = updateMatch[1]
          const auth = await validateWorkerApiToken(request, env)
          if (!auth.valid) {
            return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
          }
          if (!canManageSlugs(auth.role)) {
            return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
          }
          const user = { email: auth.email }
          const ownerRow = await env.vegvisr_org.prepare('SELECT owner_email FROM custom_room_slugs WHERE id = ?').bind(slugId).first()
          if (!ownerRow) return createResponse(JSON.stringify({ success: false, error: 'Slug not found' }), 404)
          if (ownerRow.owner_email !== user.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: You do not own this slug' }), 403)
          const reqBody = await request.json()
          const { meetingId, scheduledStartAt, addEmails, removeEmails } = reqBody
          let { allowedEmails } = reqBody
          // addEmails / removeEmails (since 2026-11-15) change the allowlist without the caller
          // having to send the whole list. allowedEmails REPLACES the list, so a caller asked to
          // "add one person" that sent only that person used to lock everyone else out.
          if (addEmails !== undefined || removeEmails !== undefined) {
            if (allowedEmails !== undefined) {
              return createResponse(JSON.stringify({ success: false, error: 'Send either allowedEmails (replaces the list) or addEmails/removeEmails, not both' }), 400)
            }
            for (const list of [addEmails, removeEmails]) {
              if (list !== undefined && !Array.isArray(list)) {
                return createResponse(JSON.stringify({ success: false, error: 'addEmails and removeEmails must be arrays' }), 400)
              }
            }
            const curRow = await env.vegvisr_org.prepare('SELECT allowed_emails FROM custom_room_slugs WHERE id = ?').bind(slugId).first()
            let current = []
            try { current = JSON.parse(curRow?.allowed_emails || '[]') } catch { current = [] }
            const norm = (e) => String(e).trim().toLowerCase()
            const drop = new Set((removeEmails || []).map(norm))
            const next = current.filter((e) => !drop.has(norm(e)))
            const have = new Set(next.map(norm))
            for (const e of addEmails || []) {
              const v = String(e).trim()
              if (!have.has(norm(v))) { next.push(v); have.add(norm(v)) }
            }
            if (next.length === 0) {
              return createResponse(JSON.stringify({ success: false, error: 'That would leave the slug with nobody allowed. Keep at least one e-mail address' }), 400)
            }
            allowedEmails = next
          }
          if (meetingId !== undefined && !(await callerOwnsMeeting(user.email, meetingId, env))) {
            return createResponse(JSON.stringify({ success: false, error: 'Forbidden: a slug can only point at a room or meeting you own' }), 403)
          }
          const updates = []
          const binds = []
          if (allowedEmails !== undefined) {
            if (!Array.isArray(allowedEmails) || allowedEmails.length === 0) {
              return createResponse(JSON.stringify({ success: false, error: 'allowedEmails must be a non-empty array' }), 400)
            }
            for (const email of allowedEmails) {
              if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                return createResponse(JSON.stringify({ success: false, error: `Invalid email format: ${email}` }), 400)
              }
            }
            updates.push('allowed_emails = ?')
            binds.push(JSON.stringify(allowedEmails))
          }
          if (meetingId !== undefined) {
            updates.push('meeting_id = ?')
            binds.push(meetingId)
          }
          if (scheduledStartAt !== undefined) {
            if (scheduledStartAt === null || scheduledStartAt === '') {
              updates.push('scheduled_start_at = NULL')
            } else {
              const d = new Date(scheduledStartAt)
              if (isNaN(d.getTime())) {
                return createResponse(JSON.stringify({ success: false, error: 'Invalid scheduledStartAt (not a date)' }), 400)
              }
              updates.push('scheduled_start_at = ?')
              binds.push(d.toISOString())
            }
          }
          if (updates.length === 0) {
            return createResponse(JSON.stringify({ success: false, error: 'No fields to update' }), 400)
          }
          updates.push('updated_at = ?')
          binds.push(new Date().toISOString())
          binds.push(slugId)
          await env.vegvisr_org.prepare(`UPDATE custom_room_slugs SET ${updates.join(', ')} WHERE id = ?`).bind(...binds).run()
          const after = await env.vegvisr_org
            .prepare('SELECT id, slug, meeting_id, allowed_emails, scheduled_start_at FROM custom_room_slugs WHERE id = ?')
            .bind(slugId).first()
          let afterEmails = []
          try { afterEmails = JSON.parse(after?.allowed_emails || '[]') } catch { afterEmails = [] }
          return createResponse(JSON.stringify({
            success: true,
            slug: { id: after?.id, slug: after?.slug, meetingId: after?.meeting_id, allowedEmails: afterEmails, scheduledStartAt: after?.scheduled_start_at || null },
          }), 200)
        } catch (e) {
          return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
        }
      }
    }

    {
      const deleteMatch = pathname.match(/^\/realtime\/slugs\/([^/]+)$/)
      if (deleteMatch && request.method === 'DELETE') {
        try {
          const slugId = deleteMatch[1]
          const auth = await validateWorkerApiToken(request, env)
          if (!auth.valid) {
            return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
          }
          if (!canManageSlugs(auth.role)) {
            return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
          }
          const user = { email: auth.email }
          const ownerRow = await env.vegvisr_org.prepare('SELECT owner_email FROM custom_room_slugs WHERE id = ?').bind(slugId).first()
          if (!ownerRow) return createResponse(JSON.stringify({ success: false, error: 'Slug not found' }), 404)
          if (ownerRow.owner_email !== user.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: You do not own this slug' }), 403)
          await env.vegvisr_org.prepare('UPDATE custom_room_slugs SET active = 0, updated_at = ? WHERE id = ?').bind(new Date().toISOString(), slugId).run()
          return createResponse(JSON.stringify({ success: true }), 200)
        } catch (e) {
          return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
        }
      }
    }

    // POST /realtime/slugs/{slugId}/share-token — owner mints a new share link
    {
      const mintMatch = pathname.match(/^\/realtime\/slugs\/([^/]+)\/share-token$/)
      if (mintMatch && request.method === 'POST') {
        try {
          const slugId = mintMatch[1]
          const auth = await validateWorkerApiToken(request, env)
          if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
          if (!canManageSlugs(auth.role)) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
          const slugRow = await env.vegvisr_org
            .prepare('SELECT slug, meeting_id, owner_email, active, scheduled_start_at FROM custom_room_slugs WHERE id = ?')
            .bind(slugId).first()
          if (!slugRow) return createResponse(JSON.stringify({ success: false, error: 'Slug not found' }), 404)
          if (slugRow.owner_email !== auth.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: You do not own this slug' }), 403)
          if (!slugRow.active) return createResponse(JSON.stringify({ success: false, error: 'Slug is inactive' }), 400)
          if (!slugRow.scheduled_start_at) {
            return createResponse(JSON.stringify({ success: false, error: 'Set a meeting time on this slug before generating a share link' }), 400)
          }
          const startMs = new Date(slugRow.scheduled_start_at).getTime()
          if (isNaN(startMs)) {
            return createResponse(JSON.stringify({ success: false, error: 'Slug has an invalid scheduled_start_at value' }), 500)
          }
          const validFrom = new Date(startMs - 60 * 60 * 1000).toISOString()
          const validUntil = new Date(startMs + 60 * 60 * 1000).toISOString()
          const tokenId = crypto.randomUUID()
          const nowIso = new Date().toISOString()
          await env.vegvisr_org
            .prepare('INSERT INTO slug_share_tokens (id, slug_id, meeting_id, valid_from, valid_until, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(tokenId, slugId, slugRow.meeting_id, validFrom, validUntil, auth.email, nowIso).run()
          const url = `https://realtime.vegvisr.org/${slugRow.slug}?t=${tokenId}`
          return createResponse(JSON.stringify({
            success: true,
            token: tokenId,
            url,
            validFrom,
            validUntil,
            scheduledStartAt: slugRow.scheduled_start_at,
          }), 201)
        } catch (e) {
          return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
        }
      }
    }

    // GET /realtime/slugs/{slugId}/share-tokens — list active share tokens for a slug
    {
      const listMatch = pathname.match(/^\/realtime\/slugs\/([^/]+)\/share-tokens$/)
      if (listMatch && request.method === 'GET') {
        try {
          const slugId = listMatch[1]
          const auth = await validateWorkerApiToken(request, env)
          if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
          if (!canManageSlugs(auth.role)) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
          const slugRow = await env.vegvisr_org
            .prepare('SELECT slug, owner_email FROM custom_room_slugs WHERE id = ?')
            .bind(slugId).first()
          if (!slugRow) return createResponse(JSON.stringify({ success: false, error: 'Slug not found' }), 404)
          if (slugRow.owner_email !== auth.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: You do not own this slug' }), 403)
          const result = await env.vegvisr_org
            .prepare('SELECT id, valid_from, valid_until, created_at FROM slug_share_tokens WHERE slug_id = ? AND revoked_at IS NULL ORDER BY created_at DESC')
            .bind(slugId).all()
          const tokens = (result.results || []).map(r => ({
            id: r.id,
            url: `https://realtime.vegvisr.org/${slugRow.slug}?t=${r.id}`,
            validFrom: r.valid_from,
            validUntil: r.valid_until,
            createdAt: r.created_at,
          }))
          return createResponse(JSON.stringify({ success: true, tokens }), 200)
        } catch (e) {
          return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
        }
      }
    }

    // DELETE /realtime/share-tokens/{tokenId} — owner revokes a share token
    {
      const revokeMatch = pathname.match(/^\/realtime\/share-tokens\/([^/]+)$/)
      if (revokeMatch && request.method === 'DELETE') {
        try {
          const tokenId = revokeMatch[1]
          const auth = await validateWorkerApiToken(request, env)
          if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
          if (!canManageSlugs(auth.role)) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: Admin or Superadmin role required' }), 403)
          const tokRow = await env.vegvisr_org
            .prepare(`SELECT t.id, t.revoked_at, s.owner_email
                      FROM slug_share_tokens t
                      JOIN custom_room_slugs s ON s.id = t.slug_id
                      WHERE t.id = ?`)
            .bind(tokenId).first()
          if (!tokRow) return createResponse(JSON.stringify({ success: false, error: 'Share token not found' }), 404)
          if (tokRow.owner_email !== auth.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: You do not own this share token' }), 403)
          if (tokRow.revoked_at) {
            return createResponse(JSON.stringify({ success: true, alreadyRevoked: true }), 200)
          }
          await env.vegvisr_org
            .prepare('UPDATE slug_share_tokens SET revoked_at = ? WHERE id = ?')
            .bind(new Date().toISOString(), tokenId).run()
          return createResponse(JSON.stringify({ success: true }), 200)
        } catch (e) {
          return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
        }
      }
    }

    // POST /realtime/removals/preview and /realtime/removals/confirm — see "Removals" above.
    if (pathname === '/realtime/removals/preview' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
        if (!auth.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: a user account is required' }), 403)
        const body = await request.json().catch(() => ({}))
        const action = String(body?.action || '')
        const id = String(body?.id || '').trim()
        if (!REMOVAL_ACTIONS.includes(action)) return createResponse(JSON.stringify({ success: false, error: `action must be one of: ${REMOVAL_ACTIONS.join(', ')}` }), 400)
        if (!id) return createResponse(JSON.stringify({ success: false, error: 'id is required' }), 400)
        const d = await describeRemoval(auth, action, id, env)
        if (d.error) return createResponse(JSON.stringify({ success: false, error: d.error }), d.status)
        const expiresAt = Date.now() + REMOVAL_TTL_MS
        const payload = b64urlFromBytes(new TextEncoder().encode(JSON.stringify({
          a: action, id: d.targetId, e: String(auth.email).toLowerCase(), x: expiresAt, s: await removalStateHash(d.state),
        })))
        const confirmToken = `${payload}.${await removalSignature(request.headers.get('X-API-Token'), payload)}`
        return createResponse(JSON.stringify({
          success: true,
          nothingChanged: true,
          action,
          targetId: d.targetId,
          summary: d.summary,
          effects: d.effects,
          details: d.details,
          confirmToken,
          expiresAt: new Date(expiresAt).toISOString(),
        }), 200)
      } catch (e) {
        console.error('Error in /realtime/removals/preview:', e)
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/removals/confirm' && request.method === 'POST') {
      try {
        const auth = await validateWorkerApiToken(request, env)
        if (!auth.valid) return createResponse(JSON.stringify({ success: false, error: auth.error || 'Unauthorized' }), 401)
        if (!auth.email) return createResponse(JSON.stringify({ success: false, error: 'Forbidden: a user account is required' }), 403)
        const body = await request.json().catch(() => ({}))
        const sessionToken = request.headers.get('X-API-Token')
        const [payload, signature, extra] = String(body?.confirmToken || '').split('.')
        const again = 'Call the preview again, show the user what it says, and confirm with the new token.'
        if (!payload || !signature || extra !== undefined) return createResponse(JSON.stringify({ success: false, error: `confirmToken is missing or malformed. It comes from /realtime/removals/preview. ${again}` }), 400)
        if (signature !== await removalSignature(sessionToken, payload)) return createResponse(JSON.stringify({ success: false, error: `This confirmToken was not issued to you by the preview. ${again}` }), 403)
        let claim
        try { claim = JSON.parse(textFromB64url(payload)) } catch (_) { claim = null }
        if (!claim || !REMOVAL_ACTIONS.includes(claim.a) || !claim.id) return createResponse(JSON.stringify({ success: false, error: `confirmToken is malformed. ${again}` }), 400)
        if (claim.e !== String(auth.email).toLowerCase()) return createResponse(JSON.stringify({ success: false, error: `This confirmToken was issued to another account. ${again}` }), 403)
        if (!(Number(claim.x) > Date.now())) return createResponse(JSON.stringify({ success: false, error: `This confirmation has expired (a preview is good for 10 minutes). ${again}` }), 410)

        // Read the target again: refuse if it is gone, already removed, or not what was shown.
        const d = await describeRemoval(auth, claim.a, claim.id, env)
        if (d.error) return createResponse(JSON.stringify({ success: false, error: d.error }), d.status)
        if (claim.s !== await removalStateHash(d.state)) return createResponse(JSON.stringify({ success: false, error: `It has changed since the preview, so the preview no longer describes it. ${again}` }), 409)

        // Do it through the app's own endpoint — its rules decide, not a copy of them.
        const origin = new URL(request.url).origin
        const headers = { 'Content-Type': 'application/json', 'X-API-Token': sessionToken }
        const inner = claim.a === 'revoke_share_link'
          ? new Request(`${origin}/realtime/share-tokens/${encodeURIComponent(claim.id)}`, { method: 'DELETE', headers })
          : claim.a === 'delete_slug'
            ? new Request(`${origin}/realtime/slugs/${encodeURIComponent(claim.id)}`, { method: 'DELETE', headers })
            : new Request(`${origin}/realtime/close-meeting`, { method: 'POST', headers, body: JSON.stringify({ meetingId: claim.id }) })
        const res = await worker.fetch(inner, env)
        const out = await res.json().catch(() => ({}))
        if (!res.ok || out?.success === false) {
          return createResponse(JSON.stringify({ success: false, error: out?.error || `The removal failed (${res.status}). Nothing was confirmed as done.` }), res.ok ? 500 : res.status)
        }
        return createResponse(JSON.stringify({ success: true, action: claim.a, targetId: claim.id, done: d.done, details: d.details }), 200)
      } catch (e) {
        console.error('Error in /realtime/removals/confirm:', e)
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    if (pathname === '/realtime/slug-contact-owner' && request.method === 'POST') {
      try {
        const { slug, ownerEmail, visitorEmail, message } = await request.json()
        if (!slug || !ownerEmail || !visitorEmail || !message) {
          return createResponse(JSON.stringify({ success: false, error: 'Missing required fields' }), 400)
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(visitorEmail)) {
          return createResponse(JSON.stringify({ success: false, error: 'Invalid visitor email format' }), 400)
        }
        if (typeof message !== 'string' || message.trim().length === 0) {
          return createResponse(JSON.stringify({ success: false, error: 'Message cannot be empty' }), 400)
        }
        const messageId = crypto.randomUUID()
        const now = new Date().toISOString()
        await env.vegvisr_org
          .prepare('INSERT INTO slug_contact_messages (id, slug, from_email, to_email, message, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
          .bind(messageId, slug, visitorEmail, ownerEmail, message, now).run()
        return createResponse(JSON.stringify({ success: true }), 200)
      } catch (e) {
        return createResponse(JSON.stringify({ success: false, error: e.message }), 500)
      }
    }

    // ── 404 ────────────────────────────────────────────────────────────────────
    return createResponse(JSON.stringify({ error: 'Not found', pathname }), 404)
  },

  // ─── Cloudflare Queues consumer for r2-sync-queue ─────────────────────────
  // Each message is one recording to copy from RealtimeKit → R2.
  // Status is tracked in D1 r2_sync_jobs so the UI can poll progress.
  async queue(batch, env) {
    for (const msg of batch.messages) {
      const { jobId, ownerEmail, recordingId, meetingId, meetingTitle, fileName, downloadUrl, fileSize, recordingDuration, keyPrefix, metadata: metaOverride } = msg.body || {}
      const setStatus = async (status, message) => {
        try {
          await env.vegvisr_org.prepare(
            `UPDATE r2_sync_jobs SET status = ?, message = ?, updated_at = CURRENT_TIMESTAMP WHERE job_id = ?`
          ).bind(status, message || null, jobId).run()
        } catch (e) { console.error('[r2-sync-queue] D1 update failed:', e) }
      }

      try {
        if (!jobId || !ownerEmail || !downloadUrl || !fileName) {
          await setStatus('failed', 'Missing required fields in queue message')
          msg.ack()
          continue
        }
        await setStatus('downloading', null)

        const creds = await getUserCloudflareCredentials(ownerEmail, env)
        const { r2AccountId, r2Bucket, r2AccessKeyId, r2Secret } = creds
        const useOwnR2 = !!(r2AccessKeyId && r2Secret && r2Bucket && r2AccountId)
        if (!useOwnR2 && !env.MEETING_RECORDINGS) {
          await setStatus('failed', 'No R2 target configured for user')
          msg.ack()
          continue
        }

        const dlResp = await fetch(downloadUrl)
        if (!dlResp.ok) {
          await setStatus('failed', `download_failed http=${dlResp.status}`)
          // Retry on 5xx, give up on 4xx
          if (dlResp.status >= 500) msg.retry()
          else msg.ack()
          continue
        }

        await setStatus('uploading', null)
        // keyPrefix + metaOverride let non-realtime producers (e.g. Cloudflare
        // Stream recordings) target a different prefix / metadata shape.
        // Absent ⇒ legacy realtime behavior, byte-for-byte unchanged.
        const r2Key = `${keyPrefix || 'recordings/'}${fileName}`
        const metadata = {
          ...(metaOverride || {
            meetingId: meetingId || '',
            meetingTitle: meetingTitle || '',
            duration: String(recordingDuration || ''),
            rtkRecordingId: recordingId || '',
          }),
          syncedAt: new Date().toISOString(),
        }

        if (useOwnR2) {
          const contentLength = dlResp.headers.get('content-length')
          const putResp = await r2PutStream(r2Bucket, r2Key, dlResp.body, contentLength, 'video/mp4', metadata, r2AccessKeyId, r2Secret, r2AccountId)
          if (!putResp.ok) {
            const errText = await putResp.text().catch(() => '')
            await setStatus('failed', `r2_put_failed http=${putResp.status} ${errText.slice(0, 300)}`)
            msg.retry()
            continue
          }
        } else {
          await env.MEETING_RECORDINGS.put(r2Key, dlResp.body, { httpMetadata: { contentType: 'video/mp4' }, customMetadata: metadata })
        }

        await setStatus('done', `Uploaded to ${useOwnR2 ? 'own' : 'shared'} R2 at ${r2Key}`)
        msg.ack()
      } catch (err) {
        console.error('[r2-sync-queue] error:', err)
        await setStatus('failed', err.message?.slice(0, 500) || 'unknown error')
        // Allow Cloudflare to retry up to max_retries
        msg.retry()
      }
    }
  },

  // Scheduled safety-net sweep: copy Cloudflare Stream recordings → R2 before the
  // auto-delete window, catching anything the manual button missed. Today sweeps
  // the central account (one Stream token) for CF_STREAM_SWEEP_OWNER; iterate
  // world_founders here once per-founder Stream tokens exist. Reuses the same
  // proven enqueueStreamRecordings core as the manual /stream-sync route.
  async scheduled(event, env, ctx) {
    // 1. RealtimeKit meeting recordings → R2 for every meeting owner. RTK deletes
    //    the file 7 days after upload; this nightly run is the safety net.
    try {
      const r = await enqueueRealtimeRecordingsAllOwners(env)
      console.log('[rtk-cron]', JSON.stringify(r))
    } catch (e) {
      console.error('[rtk-cron] error:', e && e.message)
    }

    // 2. Cloudflare Stream recordings.
    const owner = env.CF_STREAM_SWEEP_OWNER || null
    if (!owner) { console.log('[stream-cron] CF_STREAM_SWEEP_OWNER unset; skipping'); return }
    try {
      const r = await enqueueStreamRecordings(owner, env, {})
      console.log('[stream-cron]', JSON.stringify({
        owner, queued: r.queued, processing: r.processing, skipped: r.skipped, error: r.error || null,
      }))
    } catch (e) {
      console.error('[stream-cron] error:', e && e.message)
    }
  },
}

export default worker
