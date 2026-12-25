// vemotion-service.js — VEmotion compositions via agent-worker, render jobs via vemotion-worker.
//
// Pinned: composition tools are forwarded AS the caller (their own token) to agent-worker's one
// implementation, never re-implemented here; a render job is only queued for an Instagram account
// the caller may post to, and carries that account's album as its target.
//
// Run:  node --test test/vemotion-service.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshDb, seedUsers } from './d1-adapter.mjs'
import * as gs from '../graph-service.js'
import * as vm from '../vemotion-service.js'

const ALICE = gs.normalizeActor({ valid: true, userId: 'u-alice', userEmail: 'alice@example.com', userRole: 'User', scopes: ['chat:write'] })

class Recorder {
  constructor(handler) {
    this.calls = []
    this.handler = handler
  }
  async fetch(url, init = {}) {
    const body = init.body ? JSON.parse(init.body) : null
    this.calls.push({ url, method: init.method || 'GET', token: init.headers?.['X-API-Token'], body })
    return this.handler(new URL(url), body)
  }
}
const j = (b, s = 200) => new Response(JSON.stringify(b), { status: s })

function world() {
  const { env, raw } = freshDb()
  seedUsers(raw)
  env.AGENT_WORKER = new Recorder((u, b) =>
    b.tool === 'vemotion_save_composition' && !b.input.composition?.layers?.length
      ? j({ success: false, error: 'Provide either `composition` (with non-empty layers) OR `albumName`' }, 400)
      : j({ success: true, result: { compositionId: 'comp_x', message: 'ok' } }),
  )
  env.BLOTATO_WORKER = new Recorder(() => j({ success: true, data: { items: [{ id: '76189', platform: 'instagram', username: 'alice_ig' }] } }))
  env.VEMOTION_WORKER = new Recorder((u) =>
    u.pathname === '/vemotion/render' && u.searchParams.get('id')
      ? j({ jobId: 'render_abc_1', status: 'done', progress: 100, outputUrl: 'https://vegvisr.imgix.net/r.mp4', target: { album: 'ig-reels-alice_ig', accountId: '76189' } })
      : j({ ok: true, jobId: 'render_abc_1', status: 'queued', renderUrl: 'https://vemotion.vegvisr.org/?renderJob=render_abc_1' }, 202),
  )
  return env
}

test('composition tools forward to agent-worker as the caller, unchanged', async () => {
  const env = world()
  const r = await vm.runCompositionTool(env, { actor: ALICE, tool: 'vemotion_save_composition', input: { name: 'Reel', composition: { layers: [{ id: 'a' }] } } })
  assert.equal(r.ok, true, r.message)
  const [c] = env.AGENT_WORKER.calls
  assert.equal(c.url, 'https://agent-worker/vemotion/tool')
  assert.equal(c.token, 'sess-alice')
  assert.equal(c.body.tool, 'vemotion_save_composition')
  assert.deepEqual(c.body.input.composition.layers, [{ id: 'a' }])
})

test('agent-worker refusals (the composition gate) come back as the error', async () => {
  const env = world()
  const r = await vm.runCompositionTool(env, { actor: ALICE, tool: 'vemotion_save_composition', input: { name: 'x' } })
  assert.equal(r.ok, false)
  assert.match(r.message, /non-empty layers/)
})

test('refit is forwarded like the others, with its arguments unchanged', async () => {
  const env = world()
  const r = await vm.runCompositionTool(env, { actor: ALICE, tool: 'vemotion_refit_composition', input: { compositionId: 'comp_x', targetWidth: 1080, targetHeight: 1920, mode: 'fill', name: 'Reel' } })
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(env.AGENT_WORKER.calls[0].body, { tool: 'vemotion_refit_composition', input: { compositionId: 'comp_x', targetWidth: 1080, targetHeight: 1920, mode: 'fill', name: 'Reel' } })
})

test('only the composition tools are forwarded', async () => {
  const env = world()
  const r = await vm.runCompositionTool(env, { actor: ALICE, tool: 'send_email', input: {} })
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.equal(env.AGENT_WORKER.calls.length, 0)
})

test('a render job targets the account album and only an account the caller may post to', async () => {
  const env = world()
  const r = await vm.queueInstagramRender(env, { actor: ALICE, compositionId: 'comp_x', accountId: '76189' })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.album, 'ig-reels-alice_ig')
  assert.equal(r.renderUrl, 'https://vemotion.vegvisr.org/?renderJob=render_abc_1')
  const [q] = env.VEMOTION_WORKER.calls
  assert.equal(q.token, 'sess-alice')
  assert.deepEqual(q.body, { compositionId: 'comp_x', target: { platform: 'instagram', accountId: '76189', username: 'alice_ig', album: 'ig-reels-alice_ig' } })

  const no = await vm.queueInstagramRender(env, { actor: ALICE, compositionId: 'comp_x', accountId: '45838' })
  assert.equal(no.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(env.VEMOTION_WORKER.calls.length, 1)
})

test('get render job reads the brief record', async () => {
  const env = world()
  const r = await vm.getRenderJob(env, { actor: ALICE, jobId: 'render_abc_1' })
  assert.equal(r.status, 'done')
  assert.equal(r.outputUrl, 'https://vegvisr.imgix.net/r.mp4')
  assert.match(env.VEMOTION_WORKER.calls[0].url, /brief=1/)
  assert.equal((await vm.getRenderJob(env, { actor: ALICE, jobId: '../x' })).ok, false)
})

test('no credential, no call', async () => {
  const env = world()
  const nobody = gs.normalizeActor({ valid: true, userId: 'u-n', userEmail: 'nobody@example.com', userRole: 'User', scopes: [] })
  const r = await vm.runCompositionTool(env, { actor: nobody, tool: 'vemotion_list_compositions' })
  assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
  assert.equal(env.AGENT_WORKER.calls.length, 0)
})

test('the discover and check tools are forwarded like the others (2026-10-19)', async () => {
  for (const tool of ['get_vemotion_catalog', 'list_vemotion_library', 'get_vemotion_library_item', 'check_vemotion_composition']) {
    const env = world()
    const r = await vm.runCompositionTool(env, { actor: ALICE, tool, input: { kind: 'curves' } })
    assert.equal(r.ok, true, `${tool}: ${r.message}`)
    assert.equal(env.AGENT_WORKER.calls[0].body.tool, tool)
    assert.equal(env.AGENT_WORKER.calls[0].token, 'sess-alice')
  }
})

test('preview frames queue a frames job into vemotion-previews, times validated', async () => {
  const env = world()
  const r = await vm.queuePreviewFrames(env, { actor: ALICE, compositionId: 'comp_x', times: [0.5, 2, 4] })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.album, 'vemotion-previews')
  assert.deepEqual(env.VEMOTION_WORKER.calls[0].body, { compositionId: 'comp_x', kind: 'frames', times: [0.5, 2, 4], target: { platform: 'preview', album: 'vemotion-previews' } })
  assert.equal((await vm.queuePreviewFrames(env, { actor: ALICE, compositionId: 'comp_x', times: [] })).code, gs.ERR.INVALID_INPUT)
  assert.equal((await vm.queuePreviewFrames(env, { actor: ALICE, compositionId: 'comp_x', times: Array(13).fill(1) })).code, gs.ERR.INVALID_INPUT)
  assert.equal(env.VEMOTION_WORKER.calls.length, 1)
})

test('frameImages inlines PNGs as MCP image content and skips what it cannot fetch', async () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const fake = async (u) => u.endsWith('a.png')
    ? new Response(png, { headers: { 'content-type': 'image/png' } })
    : new Response('no', { status: 404 })
  const { images, skipped } = await vm.frameImages(['https://x/a.png', 'https://x/b.png'], fake)
  assert.equal(images.length, 1)
  assert.deepEqual(images[0], { type: 'image', data: btoa(String.fromCharCode(...png)), mimeType: 'image/png' })
  assert.equal(skipped.length, 1)
})

test('the Add Layer media tools are forwarded as the caller (2026-10-19)', async () => {
  for (const tool of ['album_list', 'get_album_images', 'search_unsplash', 'search_pexels', 'photos_upload_from_url', 'generate_image', 'vemotion_list_videos', 'vemotion_import_video', 'vemotion_list_audio', 'get_vemotion_media_info']) {
    const env = world()
    const r = await vm.runCompositionTool(env, { actor: ALICE, tool, input: { url: 'https://x/y.png' } })
    assert.equal(r.ok, true, `${tool}: ${r.message}`)
    assert.equal(env.AGENT_WORKER.calls[0].body.tool, tool)
    assert.equal(env.AGENT_WORKER.calls[0].token, 'sess-alice')
  }
})

test('pixel grid queues a no-composition job with validated cols/colors', async () => {
  const env = world()
  const r = await vm.queuePixelGrid(env, { actor: ALICE, imageUrl: 'https://vegvisr.imgix.net/a.png', cols: 30, colors: 6 })
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(env.VEMOTION_WORKER.calls[0].body, { kind: 'pixel-grid', imageUrl: 'https://vegvisr.imgix.net/a.png', cols: 30, colors: 6 })
  assert.equal((await vm.queuePixelGrid(env, { actor: ALICE, imageUrl: 'http://x/a.png' })).code, gs.ERR.INVALID_INPUT)
  assert.equal((await vm.queuePixelGrid(env, { actor: ALICE, imageUrl: 'https://x/a.png', cols: 500 })).code, gs.ERR.INVALID_INPUT)
  assert.equal(env.VEMOTION_WORKER.calls.length, 1)
})

// ── vemotion_change_layers (2026-12-25): change the named layers, leave the rest as stored ──────

const FILM = () => ({
  duration: 10, fps: 30, width: 1080, height: 1920,
  meta: { audioTrack: { sampleRate: 30, mono: [0.1, 0.2] } },
  layers: [
    { id: 'bg', type: 'shape', name: 'Background', properties: { color: '#000' } },
    { id: 'arms', type: 'dot-field', name: 'Body flow, arms', properties: { count: 180, radius: 3.6, xFormula: 'x0+i' } },
    { id: 'voice1', type: 'audio', name: 'Charon voice 1', startTime: 1, properties: { r2Url: 'https://x/a.wav', volume: 1 } },
  ],
})

test('applyLayerChanges: only the named layer changes, by id or by unique name; null removes a key', () => {
  const film = FILM()
  const r = vm.applyLayerChanges(film, { update: [{ layer: 'Body flow, arms', properties: { radius: 5, xFormula: null }, set: { startTime: 2 } }] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.changed, ['arms'])
  assert.equal(r.untouched, 2)
  const arms = r.composition.layers[1]
  assert.deepEqual(arms.properties, { count: 180, radius: 5 })
  assert.equal(arms.startTime, 2)
  assert.deepEqual(r.composition.layers[0], film.layers[0])
  assert.deepEqual(r.composition.layers[2], film.layers[2])
  assert.deepEqual(r.composition.meta, film.meta, 'meta rides along untouched')
  assert.equal(film.layers[1].properties.radius, 3.6, 'the input is not mutated')
})

test('applyLayerChanges: add before/after/on top, remove, settings', () => {
  const r = vm.applyLayerChanges(FILM(), {
    remove: ['voice1'],
    add: [
      { layer: { id: 'legs', type: 'dot-field', properties: { count: 1 } }, before: 'arms' },
      { layer: { id: 'head', type: 'dot-field', properties: { count: 1 } }, after: 'arms' },
      { layer: { id: 'top', type: 'text', properties: { text: 'x' } } },
    ],
    settings: { duration: 12, fps: 30 },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.composition.layers.map((l) => l.id), ['bg', 'legs', 'arms', 'head', 'top'])
  assert.deepEqual(r.added, ['legs', 'head', 'top'])
  assert.deepEqual(r.removed, ['voice1'])
  assert.deepEqual(r.settingsChanged, ['duration'], 'an unchanged setting is not reported')
  assert.equal(r.composition.duration, 12)
  assert.equal(r.untouched, 2)
})

test('applyLayerChanges: all or nothing — any problem and nothing is applied', () => {
  for (const bad of [
    {},
    { update: [{ layer: 'nope', properties: { radius: 1 } }] },
    { update: [{ layer: 'arms' }] },
    { update: [{ layer: 'arms', set: { id: 'other' } }] },
    { update: [{ layer: 'arms', set: { properties: {} } }] },
    { add: [{ layer: { id: 'arms', type: 'text' } }] },
    { add: [{ layer: { type: 'text' } }] },
    { add: [{ layer: { id: 'n', type: 'text' }, before: 'bg', after: 'arms' }] },
    { remove: ['ghost'] },
    { settings: { layers: [] } },
    { update: [{ layer: 'arms', properties: { radius: 9 } }, { layer: 'ghost', properties: { a: 1 } }] },
  ]) {
    const r = vm.applyLayerChanges(FILM(), bad)
    assert.equal(r.ok, false, JSON.stringify(bad))
    assert.ok(r.problems.length >= 1)
    assert.equal(r.composition, undefined)
  }
  const twins = FILM()
  twins.layers[2].name = 'Background'
  assert.equal(vm.applyLayerChanges(twins, { remove: ['Background'] }).ok, false, 'an ambiguous name is refused')
})

function filmWorld(saveAnswer) {
  const { env, raw } = freshDb()
  seedUsers(raw)
  env.AGENT_WORKER = new Recorder((u, b) => {
    if (b.tool === 'vemotion_get_composition') return j({ success: true, result: { compositionId: 'comp_x', name: 'Film', composition: FILM(), editorUrl: 'https://vemotion.vegvisr.org/?compositionId=comp_x' } })
    return saveAnswer ? saveAnswer(b) : j({ success: true, result: { compositionId: 'comp_x', name: 'Film', editorUrl: 'https://vemotion.vegvisr.org/?compositionId=comp_x' } })
  })
  return env
}

test('changeCompositionLayers: loads, changes one layer, saves the whole stored film back through the save tool', async () => {
  const env = filmWorld()
  const r = await vm.changeCompositionLayers(env, { actor: ALICE, compositionId: 'comp_x', update: [{ layer: 'arms', properties: { radius: 5 } }] })
  assert.equal(r.ok, true)
  assert.equal(r.saved, true)
  assert.deepEqual(r.changed, ['arms'])
  assert.equal(r.untouched, 2)
  assert.equal(r.layerCount, 3)
  assert.deepEqual(env.AGENT_WORKER.calls.map((c) => c.body.tool), ['vemotion_get_composition', 'vemotion_save_composition'])
  const sent = env.AGENT_WORKER.calls[1].body.input
  assert.equal(sent.compositionId, 'comp_x')
  assert.equal(sent.name, 'Film')
  const want = FILM()
  want.layers[1].properties.radius = 5
  assert.deepEqual(sent.composition, want, 'everything not named goes back exactly as stored, meta included')
})

test('changeCompositionLayers: a problem saves nothing and lists the layers that exist', async () => {
  const env = filmWorld()
  const r = await vm.changeCompositionLayers(env, { actor: ALICE, compositionId: 'comp_x', update: [{ layer: 'arm', properties: { radius: 5 } }] })
  assert.equal(r.ok, false)
  assert.equal(r.code, gs.ERR.INVALID_INPUT)
  assert.match(r.message, /Nothing was changed/)
  assert.deepEqual(r.layers.map((l) => l.id), ['bg', 'arms', 'voice1'])
  assert.equal(env.AGENT_WORKER.calls.length, 1, 'no save call')
})

test('changeCompositionLayers: values already stored → no save; the gate refusing the result is passed on', async () => {
  const same = filmWorld()
  const r = await vm.changeCompositionLayers(same, { actor: ALICE, compositionId: 'comp_x', update: [{ layer: 'arms', properties: { radius: 3.6 } }] })
  assert.equal(r.ok, true)
  assert.equal(r.saved, false)
  assert.equal(same.AGENT_WORKER.calls.length, 1)

  const refused = filmWorld(() => j({ success: false, error: '1. layer arms: unknown property colour' }, 400))
  const r2 = await vm.changeCompositionLayers(refused, { actor: ALICE, compositionId: 'comp_x', update: [{ layer: 'arms', properties: { colour: 'red' } }] })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /unknown property colour/)

  const r3 = await vm.changeCompositionLayers(filmWorld(), { actor: ALICE, compositionId: ' ' })
  assert.equal(r3.ok, false)
})

test('applyLayerChanges: defs merge into meta.defs beside the stored meta; null removes; bad ones are refused', () => {
  const film = FILM()
  film.meta.defs = { open: 'smooth(1,2,time)', old: '1' }
  const r = vm.applyLayerChanges(film, { defs: { armAngle: ' 0.15+2.25*open ', old: null, open: 'smooth(1,2,time)' } })
  assert.equal(r.ok, true)
  assert.deepEqual(r.defsChanged, ['armAngle', 'old'], 'an unchanged name is not reported')
  assert.deepEqual(r.composition.meta.defs, { open: 'smooth(1,2,time)', armAngle: '0.15+2.25*open' })
  assert.deepEqual(r.composition.meta.audioTrack, film.meta.audioTrack, 'the rest of meta is kept')
  assert.equal(r.untouched, 3)
  for (const bad of [{ 'two words': '1' }, { sin: '2' }, { time: '2' }, { a: 'pow(2,3)^2' }, { a: '' }, { a: 5 }]) {
    assert.equal(vm.applyLayerChanges(FILM(), { defs: bad }).ok, false, JSON.stringify(bad))
  }
  const noMeta = FILM(); delete noMeta.meta
  assert.deepEqual(vm.applyLayerChanges(noMeta, { defs: { a: 'i*2' } }).composition.meta, { defs: { a: 'i*2' } })
})

test('changeCompositionLayers: a named value and the layer that uses it are saved in one call', async () => {
  const env = filmWorld()
  const r = await vm.changeCompositionLayers(env, { actor: ALICE, compositionId: 'comp_x', defs: { sway: 'sin(time)*20' }, update: [{ layer: 'arms', properties: { xFormula: 'x0+i+sway' } }] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.defsChanged, ['sway'])
  assert.deepEqual(r.changed, ['arms'])
  const sent = env.AGENT_WORKER.calls[1].body.input.composition
  assert.deepEqual(sent.meta.defs, { sway: 'sin(time)*20' })
  assert.deepEqual(sent.meta.audioTrack, FILM().meta.audioTrack)
})
