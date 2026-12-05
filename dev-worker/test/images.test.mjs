/**
 * images-service: generating an image into a placeholder a node already carries.
 * Run: node --test dev-worker/test/images.test.mjs
 *
 * Workers AI and photos-worker are faked; D1 is real SQLite with the production schema, so the
 * placeholder search, the ownership check and the version handling are exercised for real.
 *
 * The two things these tests exist to pin:
 *   1. The upload carries the CALLER'S OWN token, read server-side. Agent-Builder's
 *      generate_image sends no header at all and gets 401 from photos-worker in production;
 *      a test that only checked "an image came back" would not have caught that.
 *   2. Nothing is written unless the placeholder was actually there and the image actually
 *      stored. A failed upload must not bump a version.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { freshDb, seedUsers, FakeAI, FakePhotosWorker } from './d1-adapter.mjs'
import * as images from '../images-service.js'
import * as gs from '../graph-service.js'

const ALICE = gs.normalizeActor({
  userId: 'alice@example.com',
  userEmail: 'alice@example.com',
  userRole: 'User',
  scopes: ['graph:read', 'graph:write'],
  authMethod: 'oauth',
  valid: true,
})
const BOB = gs.normalizeActor({
  userId: 'bob@example.com',
  userEmail: 'bob@example.com',
  userRole: 'User',
  scopes: ['graph:read', 'graph:write'],
  authMethod: 'oauth',
  valid: true,
})

const HEADER_EL =
  "![Header|height: 200px; object-fit: 'cover'; object-position: 'center'](https://vegvisr.imgix.net/HEADERIMG.png)"
const SIDE_EL =
  "![Leftside-2|width: 300px; height: 200px; object-fit: 'cover'](https://vegvisr.imgix.net/SIDEIMG.png)"

/** A graph owned by alice with one fulltext node whose info is `info`. */
async function withGraph(info, { owner = ALICE } = {}) {
  const { env, raw } = freshDb()
  seedUsers(raw)
  env.AI = new FakeAI()
  env.PHOTOS_WORKER = new FakePhotosWorker()

  const created = await gs.createGraph(env, {
    title: 'Test',
    description: 'd',
    metaArea: '#TEST',
    nodes: [{ id: 'n1', label: 'Intro', type: 'fulltext', info }],
    edges: [],
    actor: owner,
  })
  assert.ok(created.ok, JSON.stringify(created))
  return { env, raw, graphId: created.graphId }
}

describe('generate_node_image — the happy path', () => {
  test('replaces the header placeholder with the stored URL and bumps the version', async () => {
    const { env, graphId } = await withGraph(`${HEADER_EL}\n\nSome text.`)

    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'a fjord at dawn',
      placement: 'header',
      actor: ALICE,
    })

    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.imageUrl, 'https://vegvisr.imgix.net/mcp-1.jpg')
    assert.equal(r.replaced, images.PLACEHOLDERS.header)
    assert.equal(r.remainingPlaceholders, 0)
    assert.equal(r.newVersion, r.currentVersion + 1)

    const after = await gs.getGraph(env, graphId)
    const info = after.graph.nodes[0].info
    assert.ok(info.includes('mcp-1.jpg'), info)
    assert.ok(!info.includes('HEADERIMG.png'), 'the placeholder must be gone')
    // The element around it is untouched — only the URL moved.
    assert.ok(info.startsWith("![Header|height: 200px;"), info)
    assert.ok(info.includes('Some text.'), 'the rest of the node survives')
  })

  test('the prompt reaches the model, and a size is rounded to a multiple of 8', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'a fjord at dawn',
      width: 1021,
      height: 509,
      actor: ALICE,
    })
    assert.deepEqual(env.AI.calls[0].input, { prompt: 'a fjord at dawn', width: 1024, height: 512 })
  })

  test('an out-of-range size is clamped to the model minimum and the change is reported', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    // This used to drop the number entirely, which let the model fall back to its own default
    // while the caller was told nothing. Clamping guesses too — 40 px was never going to be
    // honoured — but the difference that matters is that the caller now learns the number moved.
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', width: 40, actor: ALICE })
    assert.deepEqual(env.AI.calls[0].input, { prompt: 'x', width: 256 })
    assert.match(r.notes.join(' '), /width 40 became 256/)
  })

  test('the side placeholder is filled without disturbing the wrap count', async () => {
    const { env, graphId } = await withGraph(`${SIDE_EL}\n\nPara one.\n\nPara two.`)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'a boat',
      placement: 'side',
      actor: ALICE,
    })
    assert.ok(r.ok, JSON.stringify(r))
    const after = await gs.getGraph(env, graphId)
    // Leftside-2 is the renderer's paragraphCount — it belongs to the element, not to this tool.
    assert.ok(after.graph.nodes[0].info.startsWith('![Leftside-2|'), after.graph.nodes[0].info)
  })

  test('only the first placeholder is replaced, so two pending images take two calls', async () => {
    const { env, graphId } = await withGraph(`${HEADER_EL}\n\nmid\n\n${HEADER_EL}`)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.remainingPlaceholders, 1)
    const after = await gs.getGraph(env, graphId)
    const info = after.graph.nodes[0].info
    assert.equal(info.indexOf('HEADERIMG.png'), info.lastIndexOf('HEADERIMG.png'), 'exactly one left')
    assert.ok(info.indexOf('mcp-1.jpg') < info.indexOf('HEADERIMG.png'), 'the FIRST one was filled')
  })
})

describe("generate_node_image — the caller's own credential", () => {
  test("the upload carries the caller's emailVerificationToken, read from D1", async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })

    const [up] = env.PHOTOS_WORKER.uploads
    // This is the assertion that would have caught Agent-Builder's broken generate_image:
    // it sends no X-API-Token at all and photos-worker answers 401.
    assert.equal(up.token, 'sess-alice')
    assert.equal(up.fileName.endsWith('.jpg'), true)
    // The stem must not already carry .jpg — photos-worker appends the File's extension, which
    // is where the `.jpg.jpg` keys in the shared album came from.
    assert.ok(!up.filename.endsWith('.jpg'), up.filename)
    // 12, not 8: sniffImageType needs twelve bytes to rule out WebP's RIFF....WEBP header.
    assert.equal(up.size, 12)
  })

  test('the upload names a per-user album, which is owned by that user from the first write', async () => {
    // This asserted `album === null` until 2026-10-02, on the reasoning that photos-worker claimed
    // a SHARED album for whoever uploaded first and 403'd everyone after. That reasoning went
    // stale: photos-worker sets createdBy on an album it CREATES and leaves an existing one
    // alone. A per-user album is therefore owned correctly from its first upload, where a shared
    // one would be owned by nobody — and the images stop disappearing into a pool of 981.
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(env.PHOTOS_WORKER.uploads[0].album, 'mcp-alice')
  })

  test('a user with no config row cannot upload, and nothing is written', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const stranger = gs.normalizeActor({
      userId: 'ghost@example.com',
      userEmail: 'ghost@example.com',
      userRole: 'Superadmin', // passes checkAccess, still has no upload credential
      scopes: ['graph:write'],
      valid: true,
    })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: stranger })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
    assert.equal(env.PHOTOS_WORKER.uploads.length, 0)

    const after = await gs.getGraph(env, graphId)
    assert.ok(after.graph.nodes[0].info.includes('HEADERIMG.png'), 'the node is untouched')
    assert.equal(after.graph.metadata.version, 1, 'a new graph starts at version 1')
  })
})

describe('generate_node_image — refusals', () => {
  test("a node with no placeholder is refused, and says which one it wanted", async () => {
    const { env, graphId } = await withGraph('Just some prose, no image element.')
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.INVALID_INPUT)
    assert.equal(r.expectedPlaceholder, images.PLACEHOLDERS.header)
    // Nothing was generated: the check runs before the model is called.
    assert.equal(env.AI.calls.length, 0)
  })

  test('asking for a placement the node does not have is refused, not substituted', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'x',
      placement: 'fancy',
      actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.equal(r.expectedPlaceholder, images.PLACEHOLDERS.fancy)
  })

  test("another user's private graph is refused before anything is generated", async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: BOB })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.FORBIDDEN_GRAPH)
    assert.equal(env.AI.calls.length, 0)
    assert.equal(env.PHOTOS_WORKER.uploads.length, 0)
  })

  test('a missing node is a 404, not a silent no-op', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'nope', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.GRAPH_NOT_FOUND)
  })

  test('an unknown placement is rejected by name', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'x',
      placement: 'banner',
      actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.INVALID_INPUT)
    assert.match(r.message, /header, side, fancy/)
  })

  test('an empty prompt is refused', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: '   ', actor: ALICE })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.INVALID_INPUT)
  })

  test('no actor means no work', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: null })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.UNAUTHENTICATED)
  })
})

describe('generate_node_image — failures leave the graph alone', () => {
  test('a non-image body from Workers AI is not stored', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI = new FakeAI({ bytes: new TextEncoder().encode('{"error":"model overloaded"}') })

    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.match(r.message, /non-image data/)
    assert.equal(env.PHOTOS_WORKER.uploads.length, 0)

    const after = await gs.getGraph(env, graphId)
    assert.ok(after.graph.nodes[0].info.includes('HEADERIMG.png'))
    assert.equal(after.graph.metadata.version, 1, 'a new graph starts at version 1')
  })

  test('a generation error is reported, not swallowed', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI = new FakeAI({ throws: 'capacity exceeded' })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.match(r.message, /capacity exceeded/)
  })

  test('a refused upload does not bump the version', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.PHOTOS_WORKER = new FakePhotosWorker({ status: 401, error: 'Invalid authentication token' })

    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.match(r.message, /Invalid authentication token/)

    const after = await gs.getGraph(env, graphId)
    assert.equal(after.graph.metadata.version, 1, 'a new graph starts at version 1')
    assert.ok(after.graph.nodes[0].info.includes('HEADERIMG.png'))
  })

  test('a missing PHOTOS_WORKER binding is named, not reported as a generation failure', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    delete env.PHOTOS_WORKER
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.match(r.message, /PHOTOS_WORKER/)
  })

  test('a stale expectedVersion is a version conflict, and hands back the URL already paid for', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'x',
      expectedVersion: 99,
      actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.VERSION_CONFLICT)
    // The image exists and is addressable. Returning the URL lets the caller retry the swap with
    // update_node instead of paying to generate a second, different picture.
    assert.equal(r.imageUrl, 'https://vegvisr.imgix.net/mcp-1.jpg')
  })
})

describe('generate_node_image — version defaulting', () => {
  test("the default expectedVersion comes from metadata.version, which is what updateNode compares", async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    // Move the graph on once so metadata.version is not 0 any more.
    const bump = await gs.updateNode(env, {
      graphId,
      nodeId: 'n1',
      fields: { label: 'Renamed' },
      expectedVersion: 1, // createGraph leaves a new graph at metadata.version 1

      actor: ALICE,
    })
    assert.ok(bump.ok, JSON.stringify(bump))

    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.currentVersion, bump.newVersion)
  })
})

describe('choosing an image model', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

  test('defaults to Lucid Origin, not the lightning model it inherited', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(env.AI.calls[0].model, '@cf/leonardo/lucid-origin')
    assert.equal(r.model, '@cf/leonardo/lucid-origin')
  })

  test('an explicit model is honoured', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', actor: ALICE,
      model: '@cf/leonardo/phoenix-1.0',
    })
    assert.equal(env.AI.calls[0].model, '@cf/leonardo/phoenix-1.0')
    assert.equal(r.model, '@cf/leonardo/phoenix-1.0')
  })

  test('a retired SDXL model runs on the default and the caller is told', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', actor: ALICE,
      model: '@cf/bytedance/stable-diffusion-xl-lightning',
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(env.AI.calls[0].model, images.DEFAULT_IMAGE_MODEL)
    assert.match(r.notes.join(' '), /stable-diffusion-xl-lightning is not offered here — Cloudflare retired it on 2026-11-20/)
  })

  test('an unknown model falls back rather than failing at generation time', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE, model: '@cf/made/up' })
    assert.equal(env.AI.calls[0].model, images.DEFAULT_IMAGE_MODEL)
  })

  test('a base64 envelope is decoded — the Leonardo models do not stream', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI = new FakeAI({ envelope: 'base64' })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(env.PHOTOS_WORKER.uploads[0].fileName.endsWith('.jpg'), true)
  })

  test('a PNG is stored as .png, not mislabelled .jpg', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI = new FakeAI({ bytes: PNG })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.ok(r.ok, JSON.stringify(r))
    // photos-worker names the object from the File's extension, so a wrong one would serve a
    // PNG as image/jpeg forever.
    assert.equal(env.PHOTOS_WORKER.uploads[0].fileName.endsWith('.png'), true)
  })

  test('something that is not an image at all is still refused', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI = new FakeAI({ bytes: new TextEncoder().encode('{"error":"model overloaded, try later"}') })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.equal(r.ok, false)
    assert.match(r.message, /non-image data/)
    assert.equal(env.PHOTOS_WORKER.uploads.length, 0)
  })
})

describe('style, lighting and format — the dropdowns a chat does not have', () => {
  test('the tokens match the chat UI verbatim, so both surfaces make the same picture', () => {
    // Copied from IMAGE_STYLE_PRESETS / IMAGE_LIGHTING_PRESETS in VegvisrAgentChat.tsx. If the UI
    // changes its wording, this fails — which is the point: a style that means one thing in one
    // surface and another elsewhere is worse than no preset at all.
    assert.equal(images.IMAGE_STYLES.cinematic, 'cinematic precision, dramatic composition, widescreen film still')
    assert.equal(images.IMAGE_STYLES['concept-art'], 'concept art, artstation quality, atmospheric visual development')
    // Added 2026-09-30 and pinned the same way, because the chat UI holds its own copy in a
    // different repo. A style meaning one thing on one surface and something else on the other
    // is worse than no preset at all.
    assert.equal(images.IMAGE_STYLES.sketch, 'hand-drawn sketch, loose pen strokes, minimal line work')
    assert.equal(images.IMAGE_STYLES.abstract, 'abstract composition, non-representational forms, bold colour fields')
    assert.equal(images.IMAGE_LIGHTING['golden-hour'], 'golden hour, warm diffused natural light')
    assert.deepEqual(images.IMAGE_FORMATS['landscape-16:9'], { width: 1152, height: 648 })
  })

  test('subject first, then style, then lighting — the chat UI order', () => {
    assert.equal(
      images.composeImagePrompt({ prompt: 'en fjord', style: 'cinematic', lighting: 'golden-hour' }),
      'en fjord, cinematic precision, dramatic composition, widescreen film still, golden hour, warm diffused natural light',
    )
  })

  test('an omitted preset adds nothing', () => {
    assert.equal(images.composeImagePrompt({ prompt: 'en fjord' }), 'en fjord')
    assert.equal(images.composeImagePrompt({ prompt: 'en fjord', style: 'nonsense' }), 'en fjord')
  })

  test('the composed prompt is what reaches the model, and is reported back', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'en norsk fjord', style: 'editorial', lighting: 'overcast', actor: ALICE,
    })
    assert.ok(r.ok, JSON.stringify(r))
    const sent = env.AI.calls[0].input.prompt
    assert.match(sent, /^en norsk fjord, editorial photography/)
    assert.match(sent, /matte editorial tone$/)
    assert.equal(r.finalPrompt, sent, 'the caller sees exactly what was sent')
  })

  test('a named format sets exact dimensions and is NOT rounded to a multiple of 8', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', format: 'landscape-16:9', actor: ALICE })
    // This assertion used to read 1120x630, and its comment argued that 630 SHOULD pass through
    // unrounded because "the chat UI sends it and it works". It works against Lucid Origin. SDXL
    // rejects it in the diffusers pipeline, and the test's own reasoning is what kept the invalid
    // preset alive until a real call found it. Both sides are multiples of 8 now, and the ratio
    // is still exactly 16:9.
    assert.deepEqual(env.AI.calls[0].input, { prompt: 'x', width: 1152, height: 648 })
  })

  test('a named format wins over loose width and height', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', format: 'square-1:1', width: 300, height: 300, actor: ALICE,
    })
    assert.equal(env.AI.calls[0].input.width, 1024)
  })
})

describe('render traits and text in the image', () => {
  test('the tokens match the chat UI verbatim', () => {
    assert.equal(images.IMAGE_RENDER_TRAITS['long-exposure'], 'long exposure photograph')
    assert.equal(images.IMAGE_RENDER_TRAITS['anamorphic-lens-flare'], 'anamorphic lens flare')
    assert.equal(images.IMAGE_TEXT_TREATMENTS['gold-serif'], 'elegant serif lettering, gold foil embossed look')
    assert.equal(images.IMAGE_TEXT_TREATMENTS.logo, 'logo design, crisp letterforms, balanced mark composition')
    assert.equal(Object.keys(images.IMAGE_RENDER_TRAITS).length, 6, 'IMAGE_RENDER_TRAITS in the UI has six')
  })

  test('traits are emitted in table order, not the order the caller listed them', () => {
    // Determinism: the same set of choices must always produce the same string, whichever way
    // round a model happens to name them. The chat UI checks them in a fixed order too.
    const a = images.composeImagePrompt({ prompt: 'x', renderTraits: ['film-grain', 'long-exposure'] })
    const b = images.composeImagePrompt({ prompt: 'x', renderTraits: ['long-exposure', 'film-grain'] })
    assert.equal(a, b)
    assert.equal(a, 'x, long exposure photograph, film grain')
  })

  test('an unknown trait is dropped, not passed through as a stray prompt word', () => {
    assert.equal(images.composeImagePrompt({ prompt: 'x', renderTraits: ['tilt-shift', 'film-grain'] }), 'x, film grain')
  })

  test('text comes last and is quoted, with its treatment after it', () => {
    assert.equal(
      images.composeImagePrompt({ prompt: 'a poster', imageText: 'VEGR.AI', textTreatment: 'neon' }),
      'a poster, the text "VEGR.AI", neon glowing outline, illuminated signage',
    )
  })

  test('a treatment without text adds nothing — it describes lettering that is not there', () => {
    assert.equal(images.composeImagePrompt({ prompt: 'a poster', textTreatment: 'neon' }), 'a poster')
    assert.equal(images.composeImagePrompt({ prompt: 'a poster', imageText: '   ' }), 'a poster')
  })

  test('there are nine styles — the count is the only guard against one-sided additions', () => {
    // src/components/VegvisrAgentChat.tsx holds a mirror of this table in another repo, so
    // nothing can import one into the other. Changing this number without changing that file is
    // how the two drift; the failure is meant to be the reminder.
    assert.equal(Object.keys(images.IMAGE_STYLES).length, 9)
  })

  test('a style token is appended to the prompt, not substituted for it', () => {
    assert.equal(
      images.composeImagePrompt({ prompt: 'en katt', style: 'sketch' }),
      'en katt, hand-drawn sketch, loose pen strokes, minimal line work',
    )
    assert.equal(
      images.composeImagePrompt({ prompt: 'blå og oker', style: 'abstract' }),
      'blå og oker, abstract composition, non-representational forms, bold colour fields',
    )
  })

  test('everything together lands in the order the UI uses', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'en fjord', actor: ALICE,
      style: 'cinematic', lighting: 'low-key',
      renderTraits: ['film-grain', 'long-exposure'],
      imageText: 'VEGR.AI', textTreatment: 'gold-serif',
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(
      r.finalPrompt,
      'en fjord, cinematic precision, dramatic composition, widescreen film still, ' +
        'low key lighting, moody high contrast shadows, long exposure photograph, film grain, ' +
        'the text "VEGR.AI", elegant serif lettering, gold foil embossed look',
    )
  })
})

/**
 * The per-model capability table.
 *
 * These numbers are pinned against the input schemas published at
 * developers.cloudflare.com/workers-ai/models/<name>/, read 2026-09-30. A test that only checked
 * "a payload came out" would not catch the thing that makes this table necessary: the models
 * disagree about which parameters EXIST and about their ranges, so a single passthrough sends
 * lucid-origin a negative_prompt it has no field for and phoenix a guidance below its floor.
 */
describe('model capabilities — what each model will actually accept', () => {
  test('every listed model has a capability row', () => {
    for (const m of images.IMAGE_MODELS) {
      assert.ok(images.MODEL_CAPABILITIES[m], `${m} is offered but has no capability row`)
    }
    assert.equal(Object.keys(images.MODEL_CAPABILITIES).length, images.IMAGE_MODELS.length)
  })

  test('the pinned limits match the published schemas', () => {
    const c = images.MODEL_CAPABILITIES
    assert.deepEqual(c['@cf/leonardo/lucid-origin'].stepsRange, [1, 40])
    assert.deepEqual(c['@cf/leonardo/lucid-origin'].guidanceRange, [0, 10])
    assert.deepEqual(c['@cf/leonardo/lucid-origin'].sizeRange, [256, 2496], 'the schema says 2500; a side must be divisible by 8')
    assert.equal(c['@cf/leonardo/lucid-origin'].negativePrompt, false, 'lucid-origin has no negative_prompt')

    assert.deepEqual(c['@cf/leonardo/phoenix-1.0'].stepsRange, [1, 50])
    assert.deepEqual(c['@cf/leonardo/phoenix-1.0'].guidanceRange, [2, 10], 'phoenix floors guidance at 2, not 0')

    assert.equal(c['@cf/leonardo/phoenix-1.0'].negativePrompt, true)

    // Cloudflare retired both SDXL models on 2026-11-20. They stayed in this list until
    // 2026-12-05, two choices that could only fail. Offered, capable and retired must agree.
    for (const m of ['@cf/stabilityai/stable-diffusion-xl-base-1.0', '@cf/bytedance/stable-diffusion-xl-lightning']) {
      assert.ok(!images.IMAGE_MODELS.includes(m), `${m} is retired and must not be offered`)
      assert.equal(c[m], undefined, `${m} is retired and must have no capabilities row`)
      assert.match(images.RETIRED_MODELS[m], /retired it on 2026-11-20/)
    }
    for (const m of images.IMAGE_MODELS) assert.ok(c[m], `${m} is offered and needs a capabilities row`)
    for (const m of Object.keys(images.RETIRED_MODELS)) assert.ok(!images.IMAGE_MODELS.includes(m), `${m} is both retired and offered`)
    assert.ok(images.IMAGE_MODELS.includes(images.DEFAULT_IMAGE_MODEL), 'the default must be an offered model')
  })

  test('an unrequested parameter sends nothing — Number(null) is 0, not NaN', () => {
    // The regression this pins: a bare Number.isFinite(Number(v)) test read an unset steps as a
    // deliberate 0, clamped it to the model minimum, and silently made every image a one-step
    // render. Nothing in a returned picture would have shown it.
    const { payload, notes } = images.resolveModelParams('@cf/leonardo/lucid-origin', {
      steps: null,
      guidance: null,
      seed: null,
      negativePrompt: null,
      width: null,
      height: null,
    })
    assert.deepEqual(payload, {})
    assert.deepEqual(notes, [])
  })

  test('seed 0 survives — it is a legal seed and a falsy number', () => {
    const { payload } = images.resolveModelParams('@cf/leonardo/lucid-origin', { seed: 0 })
    assert.equal(payload.seed, 0)
  })

  test('a negative seed is refused and said so, not sent', () => {
    const { payload, notes } = images.resolveModelParams('@cf/leonardo/lucid-origin', { seed: -5 })
    assert.equal(payload.seed, undefined)
    assert.match(notes.join(' '), /must be 0 or greater/)
  })

  test('lucid-origin drops a negative prompt it has no field for, and says so', () => {
    // Measured on the live API the same day: Lucid Origin answers 200 and IGNORES a
    // negative_prompt rather than rejecting it. Nothing fails loudly if this gate breaks — the
    // request simply stops doing what the caller asked, which is why it is pinned.
    const { payload, notes } = images.resolveModelParams('@cf/leonardo/lucid-origin', {
      format: 'landscape-16:9',
      quality: 'max',
      negativePrompt: 'blurry, watermark',
    })
    assert.equal(payload.negative_prompt, undefined)
    assert.deepEqual([payload.width, payload.height, payload.num_steps], [1152, 648, 40])
    assert.equal(notes.length, 1)
    assert.match(notes[0], /no negative_prompt parameter/)
  })

  test('every offered model accepts a size and a seed — the tool fills a sized placeholder', () => {
    // The reason flux-1-schnell was retired. generate_node_image only ever writes into an element
    // that already declared its own width, so a model that takes no width cannot serve this tool
    // however good its pictures are. If a future model without a size parameter is added to
    // IMAGE_MODELS, this fails rather than shipping a silently ignored format argument.
    for (const m of images.IMAGE_MODELS) {
      const caps = images.MODEL_CAPABILITIES[m]
      assert.notEqual(caps.sizeRange, false, `${m} cannot honour a format`)
      assert.equal(caps.seed, true, `${m} cannot reproduce an image`)
    }
  })

  test('a retired model is substituted AND reported, never swapped in silence', async () => {
    // A client that connected before the list changed still holds the old enum, so this is a
    // live path. `model` in the reply would otherwise read back as the caller's own choice.
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'en fjord',
      actor: ALICE,
      model: '@cf/black-forest-labs/flux-1-schnell',
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.model, images.DEFAULT_IMAGE_MODEL)
    assert.match(r.notes[0], /flux-1-schnell is not offered here/)
    assert.match(r.notes[0], /no width or height/, 'the reason travels with the substitution')
  })

  test('an unknown model name is substituted and reported too, without a stored reason', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', actor: ALICE, model: '@cf/nobody/invented-2.0',
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.model, images.DEFAULT_IMAGE_MODEL)
    assert.match(r.notes[0], /invented-2\.0 is not offered here\. Used lucid-origin instead\./)
  })

  test("phoenix raises guidance to its own floor rather than failing the call", () => {
    const { payload, notes } = images.resolveModelParams('@cf/leonardo/phoenix-1.0', { guidance: 1 })
    assert.equal(payload.guidance, 2)
    assert.match(notes.join(' '), /guidance 1 became 2/)
  })

  test('steps above the ceiling are lowered and reported, per model', () => {
    const hi = images.resolveModelParams('@cf/leonardo/lucid-origin', { steps: 99 })
    assert.equal(hi.payload.num_steps, 40)
    assert.match(hi.notes.join(' '), /steps 99 became 40/)

    const lo = images.resolveModelParams('@cf/leonardo/phoenix-1.0', { steps: 99 })
    assert.equal(lo.payload.num_steps, 50)
  })

  test('every offered model has a price row, and no price row is for a model that is not offered', () => {
    for (const m of images.IMAGE_MODELS) assert.ok(images.MODEL_PRICES[m], `${m} is offered without a price`)
    for (const m of Object.keys(images.MODEL_PRICES)) assert.ok(images.IMAGE_MODELS.includes(m), `${m} has a price and is not offered`)
    assert.equal(images.imagePriceText('@cf/made/up'), null)
  })

  test('FLUX.2: the parameters each model takes, as Cloudflare documents them', () => {
    const c = images.MODEL_CAPABILITIES
    for (const m of ['@cf/black-forest-labs/flux-2-klein-4b', '@cf/black-forest-labs/flux-2-klein-9b', '@cf/black-forest-labs/flux-2-dev']) {
      assert.ok(images.IMAGE_MODELS.includes(m), `${m} is offered`)
      assert.equal(c[m].multipart, true, 'FLUX.2 takes multipart form data even for a bare prompt')
      assert.deepEqual(c[m].sizeRange, [256, 1920])
      assert.equal(c[m].negativePrompt, false)
      assert.equal(c[m].seed, true)
    }
    // klein: steps fixed at 4, never sent, and the caller is told.
    const k = images.resolveModelParams('@cf/black-forest-labs/flux-2-klein-4b', { steps: 30, width: 4000, height: 1001, seed: 0, negativePrompt: 'text' })
    assert.ok(!('steps' in k.payload) && !('num_steps' in k.payload))
    assert.match(k.notes.join(' '), /always runs 4 steps, so steps 30 was not sent/)
    assert.equal(k.payload.width, 1920)
    assert.equal(k.payload.height, 1000, 'a side is rounded to a multiple of 8')
    assert.equal(k.payload.seed, 0)
    assert.ok(!('negative_prompt' in k.payload))
    assert.match(k.notes.join(' '), /no negative_prompt parameter/)
    assert.deepEqual(images.resolveModelParams('@cf/black-forest-labs/flux-2-klein-9b', {}).notes, [], 'nothing asked, nothing to report')
    // dev: the parameter is `steps`, not `num_steps`.
    const d = images.resolveModelParams('@cf/black-forest-labs/flux-2-dev', { steps: 99 })
    assert.equal(d.payload.steps, 50)
    assert.ok(!('num_steps' in d.payload))
    assert.equal(images.resolveModelParams('@cf/black-forest-labs/flux-2-dev', { quality: 'high' }).payload.steps, 35)
  })

  test('FLUX.2 is sent as multipart form data; the other models as plain fields', async () => {
    const plain = images.modelInput('@cf/leonardo/lucid-origin', { prompt: 'x', width: 1024 })
    assert.deepEqual(plain, { prompt: 'x', width: 1024 })

    const input = images.modelInput('@cf/black-forest-labs/flux-2-klein-4b', { prompt: 'en fjord', width: 1152, height: 648, seed: 0, guidance: null })
    assert.deepEqual(Object.keys(input), ['multipart'])
    assert.match(input.multipart.contentType, /^multipart\/form-data; boundary=/)
    const form = await new Response(input.multipart.body, { headers: { 'content-type': input.multipart.contentType } }).formData()
    assert.equal(form.get('prompt'), 'en fjord')
    assert.equal(form.get('width'), '1152')
    assert.equal(form.get('height'), '648')
    assert.equal(form.get('seed'), '0', 'seed 0 is a seed and must be sent')
    assert.equal(form.has('guidance'), false, 'an unset field is not sent as the text "null"')
  })

  test('a FLUX.2 model fills a node: the binding gets a form, the reply names the model', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    env.AI.envelope = 'base64'
    const r = await images.generateImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'en fjord', actor: ALICE,
      model: '@cf/black-forest-labs/flux-2-klein-4b', format: 'landscape-16:9', quality: 'high',
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.model, '@cf/black-forest-labs/flux-2-klein-4b')
    const sent = env.AI.calls[0]
    assert.equal(sent.model, '@cf/black-forest-labs/flux-2-klein-4b')
    const form = await new Response(sent.input.multipart.body, { headers: { 'content-type': sent.input.multipart.contentType } }).formData()
    assert.match(form.get('prompt'), /en fjord/)
    assert.equal(form.get('width'), '1152')
    assert.equal(form.get('height'), '648')
    assert.equal(form.has('steps'), false)
    assert.match(r.notes.join(' '), /always runs 4 steps/)
  })

  test('quality is named because the ceiling differs — max means each model\'s own ceiling', () => {
    for (const m of images.IMAGE_MODELS) {
      const caps = images.MODEL_CAPABILITIES[m]
      const { payload, notes } = images.resolveModelParams(m, { quality: 'max' })
      if (caps.fixedSteps) {
        // A distilled model has no step count to raise: nothing is sent and the caller is told.
        assert.ok(!('steps' in payload) && !('num_steps' in payload), m)
        assert.match(notes.join(' '), /always runs 4 steps/, m)
        continue
      }
      assert.equal(payload[caps.stepsParam], caps.stepsRange[1], m)
    }
  })

  test('quality standard sends no step count, leaving the model default in place', () => {
    const { payload } = images.resolveModelParams('@cf/leonardo/lucid-origin', { quality: 'standard' })
    assert.equal(payload.num_steps, undefined)
  })

  test('an explicit steps number overrides a named quality level', () => {
    const { payload } = images.resolveModelParams('@cf/leonardo/lucid-origin', { quality: 'draft', steps: 33 })
    assert.equal(payload.num_steps, 33)
  })

  test('lucid-origin goes higher than the others, and every ceiling is itself a multiple of 8', () => {
    const lucid = images.resolveModelParams('@cf/leonardo/lucid-origin', { width: 2400 })
    assert.equal(lucid.payload.width, 2400)

    // Clamping to a ceiling must not hand back a side the model will refuse.
    for (const m of images.IMAGE_MODELS) {
      const { payload } = images.resolveModelParams(m, { width: 99999, height: 99999 })
      assert.equal(payload.width % 8, 0, `${m} ceiling ${payload.width}`)
      assert.equal(payload.height % 8, 0, `${m} ceiling ${payload.height}`)
    }
    const sdxl = images.resolveModelParams('@cf/leonardo/phoenix-1.0', { width: 2400 })
    assert.equal(sdxl.payload.width, 2048)
    assert.match(sdxl.notes.join(' '), /width 2400 became 2048/)
  })

  test('EVERY named format is divisible by 8 — SDXL refuses anything else', () => {
    // The invariant that actually broke. 16:9 and 9:16 carried 630, copied from the chat UI where
    // they had only met Lucid Origin, which tolerates it. The first live call to SDXL Lightning
    // with a named format came back:
    //   ValueError: `height` and `width` have to be divisible by 8 but are 630 and 1120.
    // A ratio is worth nothing if the model will not render it.
    for (const [name, size] of Object.entries(images.IMAGE_FORMATS)) {
      assert.equal(size.width % 8, 0, `${name} width ${size.width}`)
      assert.equal(size.height % 8, 0, `${name} height ${size.height}`)
    }
  })

  test('the named ratios are still exact after the correction', () => {
    const ratio = (n) => images.IMAGE_FORMATS[n].width / images.IMAGE_FORMATS[n].height
    assert.equal(ratio('landscape-16:9').toFixed(4), (16 / 9).toFixed(4))
    assert.equal(ratio('story-9:16').toFixed(4), (9 / 16).toFixed(4))
    assert.equal(ratio('square-1:1'), 1)
    assert.equal(ratio('portrait-4:5'), 4 / 5)
    assert.equal(ratio('cinematic-4:2'), 2)
  })

  test('a named format survives the rounding untouched, and a loose number does not', () => {
    const named = images.resolveModelParams('@cf/leonardo/lucid-origin', { format: 'landscape-16:9' })
    assert.deepEqual([named.payload.width, named.payload.height], [1152, 648])
    assert.deepEqual(named.notes, [], 'naming a format is not an adjustment')

    const loose = images.resolveModelParams('@cf/leonardo/lucid-origin', { width: 1021 })
    assert.equal(loose.payload.width, 1024)
  })

  test('a named format reaches SDXL in a shape it accepts', () => {
    // The exact call that failed live, as a regression: SDXL Lightning plus a named format.
    for (const name of Object.keys(images.IMAGE_FORMATS)) {
      const { payload } = images.resolveModelParams('@cf/leonardo/phoenix-1.0', { format: name })
      assert.equal(payload.width % 8, 0, name)
      assert.equal(payload.height % 8, 0, name)
    }
  })

  test('the node path carries appliedParams and notes back to the caller', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, {
      graphId,
      nodeId: 'n1',
      prompt: 'en fjord',
      actor: ALICE,
      model: '@cf/leonardo/phoenix-1.0',
      quality: 'high',
      steps: 99,
      seed: 7,
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.appliedParams.num_steps, 50, 'clamped to this model\'s ceiling')
    assert.equal(r.appliedParams.seed, 7)
    assert.match(r.notes.join(' '), /steps 99 became 50/)
  })
})

/**
 * compose_node_image — the one image path that leaves Cloudflare.
 *
 * Workers AI cannot hold onto a specific subject across a new scene, so this goes out to
 * gpt-image-2.5 through openai-worker. What is pinned here is the boundary: what this layer
 * refuses before anything is sent, and what it does with what comes back.
 */
describe('composing from reference images', () => {
  /** openai-worker's /images/edits, as far as this module can see it. */
  class FakeOpenAiWorker {
    constructor(reply = null) {
      this.calls = []
      // A 1x1 PNG, so the byte sniffer has something real to recognise.
      this.png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      this.reply = reply
    }
    async fetch(url, init) {
      const body = JSON.parse(init.body)
      this.calls.push({ url, body })
      if (this.reply) return new Response(JSON.stringify(this.reply.body), { status: this.reply.status })
      return new Response(
        JSON.stringify({
          data: [{ b64_json: this.png }],
          model: 'gpt-image-2.5-sunburst',
          size: body.size,
          cost_usd: 0.0306,
          duration_ms: 13024,
        }),
        { status: 200 },
      )
    }
  }

  async function withCompose(info = HEADER_EL, reply = null) {
    const { env, graphId } = await withGraph(info)
    env.OPENAI_WORKER = new FakeOpenAiWorker(reply)
    return { env, graphId, openai: env.OPENAI_WORKER }
  }

  const REF = 'https://vegvisr.imgix.net/kalle.jpg'

  test('max is refused HERE, with the reason and where to go instead', async () => {
    const { env, graphId, openai } = await withCompose()
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], quality: 'max', actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.equal(r.code, gs.ERR.INVALID_INPUT)
    // 99 seconds measured on the real API — longer than an MCP client waits. A tool that can hang
    // its own caller is not a tool, so the refusal says where that quality IS available.
    assert.match(r.message, /99 seconds/)
    assert.match(r.message, /Agent Builder/)
    assert.equal(openai.calls.length, 0, 'refused before anything left this worker')
  })

  test('only low and high are offered, and low is the default', async () => {
    assert.deepEqual(images.COMPOSE_QUALITIES, ['low', 'high'])
    const { env, graphId, openai } = await withCompose()
    await images.composeImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], actor: ALICE })
    assert.equal(openai.calls[0].body.quality, 'low')
  })

  test('between one and four references, counted before the call', async () => {
    const { env, graphId, openai } = await withCompose()
    const none = await images.composeImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [], actor: ALICE })
    assert.equal(none.code, gs.ERR.INVALID_INPUT)

    const many = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: Array(5).fill(REF), actor: ALICE,
    })
    assert.match(many.message, /At most 4/)
    assert.equal(openai.calls.length, 0)
  })

  test('a node with no placeholder is refused before the expensive part', async () => {
    const { env, graphId, openai } = await withCompose('Just prose, no element.')
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], actor: ALICE,
    })
    assert.equal(r.code, gs.ERR.INVALID_INPUT)
    assert.match(r.message, /no header placeholder/)
    assert.equal(openai.calls.length, 0, 'nothing is paid for a node that cannot receive it')
  })

  test('every named format resolves to a size this model can actually render', async () => {
    // gpt-image-2.5 needs both edges a multiple of 16; IMAGE_FORMATS is built for Workers AI,
    // which needs 8. Three of the five fail that, so COMPOSE_FORMATS carries its own sizes —
    // otherwise asking for 16:9 by name would quietly produce some other shape.
    for (const [name, size] of Object.entries(images.COMPOSE_FORMATS)) {
      assert.equal(size.width % 16, 0, `${name} width ${size.width}`)
      assert.equal(size.height % 16, 0, `${name} height ${size.height}`)
      const pixels = size.width * size.height
      assert.ok(pixels >= 655360 && pixels <= 8294400, `${name} ${pixels} px`)
      const ratio = size.width / size.height
      assert.ok(ratio <= 3 && ratio >= 1 / 3, `${name} ratio ${ratio}`)
    }
    // And the named ratios are still exact, which is the whole point of naming them.
    const r = (n) => images.COMPOSE_FORMATS[n].width / images.COMPOSE_FORMATS[n].height
    assert.equal(r('landscape-16:9').toFixed(4), (16 / 9).toFixed(4))
    assert.equal(r('story-9:16').toFixed(4), (9 / 16).toFixed(4))
    assert.equal(r('cinematic-4:2'), 2)
    assert.equal(r('square-1:1'), 1)
    assert.equal(r('portrait-4:5'), 0.8)

    // The names match IMAGE_FORMATS, so a caller can use one vocabulary across both tools.
    assert.deepEqual(Object.keys(images.COMPOSE_FORMATS).sort(), Object.keys(images.IMAGE_FORMATS).sort())
  })

  test('a named format reaches the service as exact pixels, not auto', async () => {
    const { env, graphId, openai } = await withCompose()
    await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], format: 'landscape-16:9', actor: ALICE,
    })
    assert.equal(openai.calls[0].body.size, '1280x720')

    const { env: e2, openai: o2, graphId: g2 } = await withCompose()
    await images.composeImageForNode(e2, { graphId: g2, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], actor: ALICE })
    assert.equal(o2.calls[0].body.size, 'auto', 'no format named means the model chooses')
  })

  test('the reference URLs and prompt reach the service unchanged, in order', async () => {
    const { env, graphId, openai } = await withCompose()
    const refs = ['https://vegvisr.imgix.net/a.png', 'https://vegvisr.imgix.net/b.png']
    await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: '  the first and the second  ', referenceImageUrls: refs, actor: ALICE,
    })
    assert.deepEqual(openai.calls[0].body.referenceImageUrls, refs, 'order is what tells them apart')
    assert.equal(openai.calls[0].body.prompt, 'the first and the second')
  })

  test('a refusal from the image service is passed through, not flattened', async () => {
    // "that host is not allowed" and "both edges must be multiples of 16" both live there, and
    // both are things the caller can act on.
    const { env, graphId } = await withCompose(HEADER_EL, { status: 400, body: { error: 'host evil.example is not allowed' } })
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: ['https://evil.example/a.png'], actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.match(r.message, /host evil\.example is not allowed/)
  })

  test('non-image data is caught by the sniffer, never stored', async () => {
    const { env, graphId } = await withCompose(HEADER_EL, {
      status: 200,
      body: { data: [{ b64_json: btoa('<html>an error page</html>') }] },
    })
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], actor: ALICE,
    })
    assert.equal(r.ok, false)
    assert.match(r.message, /not an image/)
  })

  test('the happy path fills the placeholder and reports what it cost', async () => {
    const { env, graphId } = await withCompose()
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF, REF], quality: 'high', actor: ALICE,
    })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(r.referenceImages, 2)
    assert.equal(r.quality, 'high')
    assert.equal(r.costUsd, 0.0306, 'not guessable from the request, so it is stated')
    assert.equal(r.durationMs, 13024)
    assert.match(r.imageUrl, /^https:/)
    assert.equal(r.remainingPlaceholders, 0)
  })

  test('without the service binding it says so rather than failing obscurely', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.composeImageForNode(env, {
      graphId, nodeId: 'n1', prompt: 'x', referenceImageUrls: [REF], actor: ALICE,
    })
    assert.match(r.message, /OPENAI_WORKER service binding/)
  })
})

/**
 * Which album an MCP upload lands in.
 *
 * It used to be none at all, on the reasoning that photos-worker claimed a shared album for
 * whoever uploaded first and 403'd everyone after. That reasoning is now out of date:
 * photos-worker sets createdBy on an album it CREATES and leaves an existing one alone. A
 * per-user album is therefore owned by that user from its first upload, which is the ownership
 * we actually want — and it answers the question that prompted this, which was 981 images in one
 * pool with nothing marking which came from where.
 */
describe('the album an upload lands in', () => {
  test('one album per person, named from the authenticated identity', () => {
    assert.equal(images.albumForActor({ email: 'torarnehave@gmail.com' }), 'mcp-torarnehave')
    assert.equal(images.albumForActor({ email: 'msneeggen@gmail.com' }), 'mcp-msneeggen')
    // Two people never share an album, which is the whole point: no album has an ambiguous owner.
    assert.notEqual(
      images.albumForActor({ email: 'a@x.no' }),
      images.albumForActor({ email: 'b@x.no' }),
    )
  })

  test('the name is sanitised, because it becomes part of a KV key', () => {
    assert.equal(images.albumForActor({ email: 'Tor.Arne+test@VEGVISR.org' }), 'mcp-tor-arne-test')
    assert.equal(images.albumForActor({ email: 'ab--cd@x.no' }), 'mcp-ab-cd', 'runs of junk collapse')
    assert.equal(images.albumForActor({ email: 'a'.repeat(80) + '@x.no' }).length, 52, 'capped')
    assert.ok(/^mcp-[a-z0-9-]+$/.test(images.albumForActor({ email: 'Æ Ø Å!!@x.no' })))
    // A local part of nothing but dots would have produced "mcp-...", which raises a question
    // about ".." in a key that is simpler not to have.
    assert.equal(images.albumForActor({ email: '...@x.no' }), 'mcp-uploads')
  })

  test('an identity that yields nothing still gets a real album, never an empty name', () => {
    for (const actor of [{}, null, undefined, { email: '' }, { email: '--@x.no' }]) {
      assert.equal(images.albumForActor(actor), 'mcp-uploads')
    }
  })

  test('falls back to the user id when there is no e-mail', () => {
    assert.equal(images.albumForActor({ userId: 'u-abc' }), 'mcp-u-abc')
  })

  test('the upload actually carries it, and it matches the caller', async () => {
    const { env, graphId } = await withGraph(HEADER_EL)
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: ALICE })
    assert.ok(r.ok, JSON.stringify(r))
    const up = env.PHOTOS_WORKER.uploads.at(-1)
    assert.equal(up.album, 'mcp-alice', `alice@example.com → mcp-alice, got ${up.album}`)
  })

  test('a different caller uploads to a different album', async () => {
    const { env, graphId } = await withGraph(HEADER_EL, { owner: BOB })
    const r = await images.generateImageForNode(env, { graphId, nodeId: 'n1', prompt: 'x', actor: BOB })
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(env.PHOTOS_WORKER.uploads.at(-1).album, 'mcp-bob')
  })
})

test('estimateImageCostUsd prices one image from MODEL_PRICES (2026-12-05)', () => {
  const header = { width: 1152, height: 648 }
  // 1152x648 is 2.8477 tiles of 512x512.
  assert.ok(Math.abs(images.estimateImageCostUsd('@cf/black-forest-labs/flux-2-klein-4b', header) - 0.000817) < 1e-6)
  assert.ok(Math.abs(images.estimateImageCostUsd('@cf/leonardo/lucid-origin', header) - 0.019922) < 1e-6)
  assert.ok(Math.abs(images.estimateImageCostUsd('@cf/leonardo/lucid-origin', { ...header, steps: 25 }) - 0.023222) < 1e-6)
  assert.equal(images.estimateImageCostUsd('@cf/black-forest-labs/flux-2-klein-9b', { width: 1024, height: 1024 }), 0.015)
  assert.equal(images.estimateImageCostUsd('@cf/black-forest-labs/flux-2-dev', header), null)
  assert.equal(images.estimateImageCostUsd('@cf/made/up', header), null)
  assert.equal(images.estimateImageCostUsd('@cf/leonardo/lucid-origin', {}), null)
})
