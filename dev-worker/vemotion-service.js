/**
 * vemotion-service.js — VEmotion compositions and render jobs from the MCP surface.
 *
 * COMPOSITIONS: ONE IMPLEMENTATION (decided 2026-10-19)
 * ----------------------------------------------------
 * list / get / save / reference / refit are forwarded to agent-worker's POST /vemotion/tool, which runs
 * Agent-Builder's own vemotion_* executors. That keeps checkVemotionComposition — the gate that
 * refuses compositions the renderer would draw as a blank canvas — and the meta merge on update in
 * one place. This module adds nothing to them; it only carries the caller's own credential.
 *
 * RENDERING: THE APP DOES IT (decided 2026-10-19, render job queue)
 * ----------------------------------------------------------------
 * A composition becomes an MP4 only in the VEmotion app (canvas + ffmpeg.wasm in a browser).
 * queueInstagramRender puts a job on vemotion-worker's /vemotion/render queue with a target —
 * the photos album of the Instagram account (ig-reels-<username>, same as create_media_upload).
 * Someone opens the job's renderUrl in a browser where they are signed in; the app renders,
 * uploads to that album and marks the job done with the public URL. getRenderJob reads it back.
 *
 * PREVIEW FRAMES (2026-10-19): queuePreviewFrames queues the same kind of job with kind "frames" and
 * `times`; the app renders still PNGs (long side ≤ 960 px) into the album "vemotion-previews". When
 * it is done, frameImages fetches them so the MCP tool can hand Claude the pictures themselves.
 */

import { ERR, statusForCode } from './graph-service.js'
import { listInstagramAccounts } from './social-service.js'
import { albumForInstagram } from './media-upload-service.js'

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

export const COMPOSITION_TOOLS = [
  'vemotion_list_compositions',
  'vemotion_get_composition',
  'vemotion_save_composition',
  'get_vemotion_reference',
  'vemotion_refit_composition',
  // 2026-10-19: discover and check — the vocabulary, the libraries and the gate, as read-only tools
  'get_vemotion_catalog',
  'list_vemotion_library',
  'get_vemotion_library_item',
  'check_vemotion_composition',
  // 2026-10-19: the Add Layer tabs' media, run by Agent-Builder's executors like the tools above
  'album_list',
  'get_album_images',
  'search_unsplash',
  'search_pexels',
  'photos_upload_from_url',
  'generate_image',
  'vemotion_list_videos',
  'vemotion_import_video',
  'vemotion_list_audio',
  'get_vemotion_media_info',
  'vemotion_set_drawing_pace',
  'search_album_images',
  'tag_album_images',
]

async function callerToken(env, actor) {
  const email = String(actor?.email || '').trim().toLowerCase()
  if (!email) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken AS t FROM config WHERE lower(email) = ? LIMIT 1')
    .bind(email)
    .first()
  return row?.t || null
}

async function tokenOrFail(env, actor) {
  if (!actor || actor.anonymous) return { error: fail(ERR.UNAUTHENTICATED, 'Authentication required.') }
  let token
  try {
    token = await callerToken(env, actor)
  } catch (e) {
    return { error: fail(ERR.STORE_UNAVAILABLE, `Could not read your account: ${e.message}`) }
  }
  if (!token) return { error: fail(ERR.FORBIDDEN_GRAPH, 'No platform credential on your account. Sign in at vegvisr.org once, then try again.') }
  return { token }
}

/** Run one of Agent-Builder's vemotion_* tools as the caller. Returns { ok, result } or a fail(). */
export async function runCompositionTool(env, { actor, tool, input = {} }) {
  if (!COMPOSITION_TOOLS.includes(tool)) return fail(ERR.INVALID_INPUT, `Unknown VEmotion tool ${tool}.`)
  if (!env.AGENT_WORKER?.fetch) return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  const t = await tokenOrFail(env, actor)
  if (t.error) return t.error
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/vemotion/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': t.token },
      body: JSON.stringify({ tool, input }),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    return fail(ERR.INTERNAL_ERROR, `Could not reach the VEmotion tools: ${e.message}`)
  }
  if (res.status === 401) return fail(ERR.FORBIDDEN_GRAPH, data?.error || 'Not signed in to VEmotion.')
  if (!res.ok || data?.success === false) return fail(ERR.INVALID_INPUT, data?.error || `VEmotion refused the request (status ${res.status}).`)
  return { ok: true, result: data.result ?? {} }
}

// ── Change named layers only (2026-12-25) ────────────────────────────────────────────────────────
//
// vemotion_save_composition takes the WHOLE composition, so changing one number in one layer meant
// the client had to send every layer again (a 36-layer dot film is ~27 000 characters; the change
// was ~50). changeCompositionLayers loads the stored composition HERE, applies the named changes,
// and saves it back through the same save tool — so the gate and the meta merge are still the one
// implementation in agent-worker, and every layer that is not named is stored back exactly as it was.

const SETTINGS_KEYS = ['duration', 'fps', 'width', 'height', 'fontFamily']
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
// Named values (composition.meta.defs) — the same rules as VEmotion's dotField.ts cleanFormulaDefs,
// which silently ignores what breaks them; here a broken one is refused so the caller hears of it.
const DEF_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const FORMULA_SAFE = /^[0-9+\-*/%().,\s_a-zA-Z]+$/
const FORMULA_BUILT_INS = [
  't', 'p', 'start', 'end', 'duration', 'x0', 'y0', 'w', 'h', 'amp', 'ampL', 'ampR', 'time',
  'i', 'n', 'u', 'rnd', 'rnd2', 'm', 'r',
  'sin', 'cos', 'tan', 'abs', 'min', 'max', 'pow', 'sqrt', 'pi', 'floor', 'smooth',
]

/** Index of the layer a reference names: its id first, otherwise its name when exactly one layer has it. */
function findLayer(layers, ref) {
  const key = String(ref ?? '').trim()
  if (!key) return { error: 'a layer reference is empty' }
  const byId = layers.findIndex((l) => l?.id === key)
  if (byId >= 0) return { index: byId }
  const byName = layers.map((l, i) => (l?.name === key ? i : -1)).filter((i) => i >= 0)
  if (byName.length === 1) return { index: byName[0] }
  if (byName.length > 1) return { error: `${byName.length} layers are named "${key}" — use the layer id` }
  return { error: `no layer with id or name "${key}"` }
}

/** Shallow merge: a null value removes the key. */
function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k]
    else target[k] = v
  }
}

/**
 * Apply named layer changes to a copy of `composition`. Pure. All or nothing: any problem and
 * nothing is changed. Order: remove, update, add, settings.
 *   update:   [{ layer, properties?, set? }]   properties merges into layer.properties, set into the layer
 *   add:      [{ layer: {id, type, …}, before?, after? }]   default: on top (end of the list)
 *   remove:   [ref]
 *   settings: { duration?, fps?, width?, height?, fontFamily? }
 *   defs:     { name: "formula" | null }   merged into composition.meta.defs — the named values every
 *             dot-field formula may use (VEmotion dotField.ts); null removes a name
 */
export function applyLayerChanges(composition, { update = [], add = [], remove = [], settings, defs } = {}) {
  const problems = []
  if (!isPlainObject(composition) || !Array.isArray(composition.layers)) return { ok: false, problems: ['the stored composition has no layers'] }
  if (!Array.isArray(update) || !Array.isArray(add) || !Array.isArray(remove)) return { ok: false, problems: ['update, add and remove must be lists'] }
  const hasKeys = (v) => isPlainObject(v) && Object.keys(v).length > 0
  if (!update.length && !add.length && !remove.length && !hasKeys(settings) && !hasKeys(defs)) {
    return { ok: false, problems: ['nothing to change: give update, add, remove, settings or defs'] }
  }
  const next = JSON.parse(JSON.stringify(composition))
  const layers = next.layers
  const before = new Map(layers.map((l) => [l?.id, JSON.stringify(l)]))
  const removed = []
  const added = []

  for (const ref of remove) {
    const f = findLayer(layers, ref)
    if (f.error) { problems.push(`remove: ${f.error}`); continue }
    removed.push(layers[f.index].id)
    layers.splice(f.index, 1)
  }

  for (const item of update) {
    if (!isPlainObject(item)) { problems.push('update: each entry is { layer, properties?, set? }'); continue }
    const f = findLayer(layers, item.layer)
    if (f.error) { problems.push(`update: ${f.error}`); continue }
    const layer = layers[f.index]
    const hasProps = item.properties !== undefined
    const hasSet = item.set !== undefined
    if (!hasProps && !hasSet) { problems.push(`update "${item.layer}": give properties or set`); continue }
    if (hasProps) {
      if (!isPlainObject(item.properties)) { problems.push(`update "${item.layer}": properties must be an object`); continue }
      if (!isPlainObject(layer.properties)) layer.properties = {}
      mergeInto(layer.properties, item.properties)
    }
    if (hasSet) {
      if (!isPlainObject(item.set)) { problems.push(`update "${item.layer}": set must be an object`); continue }
      if ('id' in item.set) { problems.push(`update "${item.layer}": a layer's id cannot be changed`); continue }
      if ('properties' in item.set) { problems.push(`update "${item.layer}": change properties with "properties", not "set"`); continue }
      mergeInto(layer, item.set)
    }
  }

  for (const item of add) {
    const layer = isPlainObject(item) ? item.layer : null
    if (!isPlainObject(layer) || !String(layer.id || '').trim() || !String(layer.type || '').trim()) {
      problems.push('add: each entry is { layer: { id, type, … }, before?, after? }')
      continue
    }
    if (layers.some((l) => l?.id === layer.id)) { problems.push(`add: a layer with id "${layer.id}" already exists — update it instead`); continue }
    if (item.before !== undefined && item.after !== undefined) { problems.push(`add "${layer.id}": give before or after, not both`); continue }
    let at = layers.length
    if (item.before !== undefined || item.after !== undefined) {
      const f = findLayer(layers, item.before ?? item.after)
      if (f.error) { problems.push(`add "${layer.id}": ${f.error}`); continue }
      at = item.before !== undefined ? f.index : f.index + 1
    }
    layers.splice(at, 0, JSON.parse(JSON.stringify(layer)))
    added.push(layer.id)
  }

  const settingsChanged = []
  if (settings !== undefined) {
    if (!isPlainObject(settings)) problems.push('settings must be an object')
    else {
      for (const [k, v] of Object.entries(settings)) {
        if (!SETTINGS_KEYS.includes(k)) { problems.push(`settings: "${k}" is not one of ${SETTINGS_KEYS.join(', ')}`); continue }
        if (JSON.stringify(next[k]) !== JSON.stringify(v)) { next[k] = v; settingsChanged.push(k) }
      }
    }
  }

  const defsChanged = []
  if (defs !== undefined) {
    if (!isPlainObject(defs)) problems.push('defs must be an object of name: "formula" (null removes a name)')
    else {
      const meta = isPlainObject(next.meta) ? next.meta : {}
      const current = isPlainObject(meta.defs) ? { ...meta.defs } : {}
      for (const [name, value] of Object.entries(defs)) {
        if (!DEF_NAME.test(name)) { problems.push(`defs: "${name}" is not a plain name (letters, digits, _; not starting with a digit)`); continue }
        if (FORMULA_BUILT_INS.includes(name)) { problems.push(`defs: "${name}" is already part of the formula vocabulary — choose another name`); continue }
        if (value === null) {
          if (name in current) { delete current[name]; defsChanged.push(name) }
          continue
        }
        if (typeof value !== 'string' || !value.trim()) { problems.push(`defs: "${name}" must be a formula (a non-empty string) or null`); continue }
        if (!FORMULA_SAFE.test(value.trim())) { problems.push(`defs: "${name}" may only hold letters, digits, + - * / % ( ) and commas — no ^, use pow(a, b)`); continue }
        if (current[name] !== value.trim()) { current[name] = value.trim(); defsChanged.push(name) }
      }
      if (defsChanged.length) next.meta = { ...meta, defs: current }
    }
  }

  if (problems.length) return { ok: false, problems }
  const changed = layers.filter((l) => before.has(l?.id) && before.get(l.id) !== JSON.stringify(l)).map((l) => l.id)
  const untouched = layers.filter((l) => before.has(l?.id) && before.get(l.id) === JSON.stringify(l)).length
  return { ok: true, composition: next, changed, added, removed, settingsChanged, defsChanged, untouched }
}

/** Load a stored composition, change only the named layers, save it back through the one save tool. */
export async function changeCompositionLayers(env, { actor, compositionId, update, add, remove, settings, defs }) {
  const id = String(compositionId || '').trim()
  if (!id) return fail(ERR.INVALID_INPUT, 'compositionId is required.')
  const loaded = await runCompositionTool(env, { actor, tool: 'vemotion_get_composition', input: { compositionId: id } })
  if (!loaded.ok) return loaded
  const stored = loaded.result?.composition
  const applied = applyLayerChanges(stored, { update, add, remove, settings, defs })
  if (!applied.ok) {
    return fail(ERR.INVALID_INPUT, `Nothing was changed. ${applied.problems.map((p, i) => `${i + 1}. ${p}`).join(' ')}`, {
      layers: Array.isArray(stored?.layers) ? stored.layers.map((l) => ({ id: l?.id, name: l?.name, type: l?.type })) : [],
    })
  }
  if (!applied.changed.length && !applied.added.length && !applied.removed.length && !applied.settingsChanged.length && !applied.defsChanged.length) {
    return { ok: true, compositionId: id, name: loaded.result?.name ?? null, saved: false, changed: [], added: [], removed: [], settingsChanged: [], defsChanged: [], untouched: applied.untouched, layerCount: applied.composition.layers.length, editorUrl: loaded.result?.editorUrl ?? null }
  }
  const input = { compositionId: id, composition: applied.composition }
  if (loaded.result?.name) input.name = loaded.result.name
  const saved = await runCompositionTool(env, { actor, tool: 'vemotion_save_composition', input })
  if (!saved.ok) return saved
  return {
    ok: true,
    compositionId: id,
    name: saved.result?.name ?? loaded.result?.name ?? null,
    saved: true,
    changed: applied.changed,
    added: applied.added,
    removed: applied.removed,
    settingsChanged: applied.settingsChanged,
    defsChanged: applied.defsChanged,
    untouched: applied.untouched,
    layerCount: applied.composition.layers.length,
    editorUrl: saved.result?.editorUrl ?? loaded.result?.editorUrl ?? null,
  }
}

async function callVemotion(env, token, path, init = {}) {
  if (!env.VEMOTION_WORKER?.fetch) return fail(ERR.INTERNAL_ERROR, 'The VEMOTION_WORKER service binding is not configured on this worker.')
  let res
  let data
  try {
    res = await env.VEMOTION_WORKER.fetch(`https://vemotion-worker${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token, ...(init.headers || {}) },
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    return fail(ERR.INTERNAL_ERROR, `Could not reach vemotion-worker: ${e.message}`)
  }
  if (res.status === 404) return fail(ERR.GRAPH_NOT_FOUND, data?.error || 'Not found.')
  if (res.status === 401 || res.status === 403) return fail(ERR.FORBIDDEN_GRAPH, data?.error || 'Not yours.')
  if (!res.ok) return fail(ERR.INVALID_INPUT, data?.error || `vemotion-worker answered ${res.status}.`)
  return { ok: true, data }
}

/** Queue a render of a saved composition to MP4, bound for an Instagram account's album or a generic Blotato/reels album. */
export async function queueInstagramRender(env, { actor, compositionId, accountId, album: requestedAlbum, platform }) {
  const id = String(compositionId || '').trim()
  const acct = String(accountId || '').trim()
  if (!id) return fail(ERR.INVALID_INPUT, 'compositionId is required — vemotion_list_compositions gives it.')
  const t = await tokenOrFail(env, actor)
  if (t.error) return t.error

  let target
  let album
  let username = null
  if (acct) {
    const list = await listInstagramAccounts(env, { actor })
    if (!list.ok) return list
    const account = list.accounts.find((a) => a.accountId === acct)
    if (!account) return fail(ERR.FORBIDDEN_GRAPH, `Instagram account ${acct} is not one you may post to. Call list_instagram_accounts, or omit accountId to render for Blotato.`)
    username = account.username || null
    album = albumForInstagram(account.username) || `ig-reels-${acct}`
    target = { platform: 'instagram', accountId: acct, username, album }
  } else {
    const cleanAlbum = String(requestedAlbum || 'vemotion-reels').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
    album = cleanAlbum || 'vemotion-reels'
    const cleanPlatform = String(platform || 'blotato').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '').slice(0, 20) || 'blotato'
    target = { platform: cleanPlatform, accountId: null, username: null, album }
  }

  const r = await callVemotion(env, t.token, '/vemotion/render', {
    method: 'POST',
    body: JSON.stringify({
      compositionId: id,
      target,
    }),
  })
  if (!r.ok) return r
  return {
    ok: true,
    jobId: r.data.jobId,
    status: r.data.status || 'queued',
    renderUrl: r.data.renderUrl || `https://vemotion.vegvisr.org/?renderJob=${r.data.jobId}`,
    album,
    username,
  }
}

/** Queue still frames of a saved composition at `times` (seconds) — a preview Claude can look at. */
export async function queuePreviewFrames(env, { actor, compositionId, times }) {
  const id = String(compositionId || '').trim()
  if (!id) return fail(ERR.INVALID_INPUT, 'compositionId is required — vemotion_save_composition or vemotion_list_compositions gives it.')
  const list = (Array.isArray(times) ? times : []).map(Number).filter((t) => Number.isFinite(t) && t >= 0)
  if (list.length === 0 || list.length > 12) return fail(ERR.INVALID_INPUT, 'times: 1–12 moments in seconds, e.g. [0.5, 2, 4].')
  const t = await tokenOrFail(env, actor)
  if (t.error) return t.error
  const r = await callVemotion(env, t.token, '/vemotion/render', {
    method: 'POST',
    body: JSON.stringify({ compositionId: id, kind: 'frames', times: list, target: { platform: 'preview', album: 'vemotion-previews' } }),
  })
  if (!r.ok) return r
  return {
    ok: true,
    jobId: r.data.jobId,
    status: r.data.status || 'queued',
    renderUrl: r.data.renderUrl || `https://vemotion.vegvisr.org/?renderJob=${r.data.jobId}`,
    times: list,
    album: 'vemotion-previews',
  }
}

// What one tool result may carry as pictures. A preview frame is ≤ 960 px on its long side, usually
// well under 1 MB; the caps keep a busy photo composition from producing an oversized response.
const FRAME_MAX_BYTES = 2_000_000
const FRAMES_MAX_TOTAL = 8_000_000

function toBase64(bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** Fetch finished preview frames as MCP image content: [{ type:'image', data, mimeType }] (+ skipped). */
export async function frameImages(urls, fetchImpl = fetch) {
  const images = []
  const skipped = []
  let total = 0
  for (const url of urls || []) {
    try {
      const res = await fetchImpl(url)
      if (!res.ok) { skipped.push(`${url} (HTTP ${res.status})`); continue }
      const bytes = new Uint8Array(await res.arrayBuffer())
      if (bytes.length > FRAME_MAX_BYTES || total + bytes.length > FRAMES_MAX_TOTAL) { skipped.push(`${url} (too large to inline — open the URL)`); continue }
      total += bytes.length
      images.push({ type: 'image', data: toBase64(bytes), mimeType: (res.headers.get('content-type') || 'image/png').split(';')[0] })
    } catch (e) {
      skipped.push(`${url} (${e.message})`)
    }
  }
  return { images, skipped }
}

/** Queue a pixel-grid job: the app turns one image into a knitting-chart grid (Pixel Grid tab). */
export async function queuePixelGrid(env, { actor, imageUrl, cols, colors }) {
  const url = String(imageUrl || '').trim()
  if (!/^https:\/\//.test(url)) return fail(ERR.INVALID_INPUT, 'imageUrl must be an https image URL.')
  const c = Math.round(Number(cols) || 40)
  const k = Math.round(Number(colors) || 8)
  if (c < 4 || c > 200) return fail(ERR.INVALID_INPUT, 'cols must be 4–200.')
  if (k < 2 || k > 32) return fail(ERR.INVALID_INPUT, 'colors must be 2–32.')
  const t = await tokenOrFail(env, actor)
  if (t.error) return t.error
  const r = await callVemotion(env, t.token, '/vemotion/render', {
    method: 'POST',
    body: JSON.stringify({ kind: 'pixel-grid', imageUrl: url, cols: c, colors: k }),
  })
  if (!r.ok) return r
  return {
    ok: true,
    jobId: r.data.jobId,
    status: r.data.status || 'queued',
    renderUrl: r.data.renderUrl || `https://vemotion.vegvisr.org/?renderJob=${r.data.jobId}`,
    cols: c,
    colors: k,
  }
}

/** Where a render job stands; outputUrl is set once the app has uploaded the MP4. */
export async function getRenderJob(env, { actor, jobId }) {
  const id = String(jobId || '').trim()
  if (!/^render_[a-z0-9_]+$/i.test(id)) return fail(ERR.INVALID_INPUT, 'jobId is the id render_vemotion_for_instagram, preview_vemotion_frames or pixelate_image_for_vemotion returned.')
  const t = await tokenOrFail(env, actor)
  if (t.error) return t.error
  const r = await callVemotion(env, t.token, `/vemotion/render?id=${encodeURIComponent(id)}&brief=1`)
  if (!r.ok) return r
  const d = r.data
  return {
    ok: true,
    jobId: d.jobId || id,
    status: d.status || 'unknown',
    progress: typeof d.progress === 'number' ? d.progress : 0,
    outputUrl: d.outputUrl || null,
    error: d.error || null,
    compositionId: d.compositionId || null,
    album: d.target?.album || null,
    accountId: d.target?.accountId || null,
    kind: d.kind || 'video',
    times: Array.isArray(d.times) ? d.times : null,
    outputUrls: Array.isArray(d.outputUrls) ? d.outputUrls : null,
    result: d.result && typeof d.result === 'object' ? d.result : null,
  }
}
