/**
 * images-service.js — generate an image and put it where a node already asked for one.
 *
 * THE SHAPE OF THIS, AND WHY
 * --------------------------
 * The fulltext element templates already ship with placeholder image URLs — HEADERIMG.png,
 * SIDEIMG.png, FANCYIMG.png — so the system already has a convention for "image not chosen
 * yet". A model that copies an element's format verbatim, which is what get_fulltext_elements
 * tells it to do, therefore writes a node that is already asking for an image and already says
 * where it goes and at what size. This fills that in. No new syntax is invented, and a
 * half-finished node looks half-finished instead of silently wrong.
 *
 * Image bytes never cross MCP. The model supplies a prompt; generation, upload and the swap all
 * happen here. Passing an image through a tool argument would mean base64 through the model's
 * context — a 1 MB image becomes ~1.4 MB of text — and a URL from the model's own image tool is
 * typically short-lived or authenticated, so it cannot be fetched again later.
 */

import * as gs from './graph-service.js'

const { ERR, statusForCode, checkAccess, updateNode } = gs

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

/**
 * The text-to-image models on this account's AI binding, listed by `wrangler ai models`.
 *
 * An enum rather than a free string, for the reason node types are: a model asked to pick from
 * prose invents a plausible value, and an invented model id fails at generation time after the
 * caller has already been told the call is running.
 *
 * The default WAS stable-diffusion-xl-lightning, inherited from Agent-Builder's generate_image
 * without anyone asking whether it suited the job. "Lightning" is a distilled SDXL that trades
 * quality for a 4-8 step run — right for a preview, wrong for a header image in a published
 * article, which is what this tool actually produces. Lucid Origin is the default now.
 *
 * Both SDXL models (lightning and base-1.0) were offered here until 2026-12-05. Cloudflare retired
 * them on 2026-11-20 (their model pages say "Deprecated 11/20/2026"; a call answers "5028: … was
 * deprecated"), and for two weeks this list handed callers two choices that could only fail.
 * They are in RETIRED_MODELS now. Before adding a model, read its page for that word.
 */
export const IMAGE_MODELS = [
  '@cf/leonardo/lucid-origin',
  '@cf/leonardo/phoenix-1.0',
  '@cf/black-forest-labs/flux-2-klein-4b',
  '@cf/black-forest-labs/flux-2-klein-9b',
  '@cf/black-forest-labs/flux-2-dev',
]

export const DEFAULT_IMAGE_MODEL = '@cf/leonardo/lucid-origin'

/**
 * Models that were offered and are not any more, with the reason, so a caller naming one is told
 * something better than "unknown" and nobody re-adds it by working from the Workers AI catalog.
 *
 * flux-1-schnell is a capable model and the wrong one for THIS tool. It accepts no width and no
 * height at all, and every image this tool makes fills a placeholder whose element already
 * declared a size — `![Header|width:800px]`. A model that cannot honour the one thing the
 * surrounding markup already decided does not belong in the list, however good its pictures are.
 * It also has no seed, so nothing made with it can be reproduced.
 */
export const RETIRED_MODELS = {
  '@cf/black-forest-labs/flux-1-schnell':
    'it accepts no width or height, and this tool fills a placeholder whose element already set a size',
  '@cf/stabilityai/stable-diffusion-xl-base-1.0': 'Cloudflare retired it on 2026-11-20',
  '@cf/bytedance/stable-diffusion-xl-lightning': 'Cloudflare retired it on 2026-11-20',
}

/**
 * What each model will actually ACCEPT, read from its published input schema — not guessed.
 *
 * Source: the JSON schema rendered on each model's page under
 * developers.cloudflare.com/workers-ai/models/<name>/, read 2026-09-30. Worth reading before
 * changing a number here, because they disagree in ways a single passthrough cannot survive:
 *
 *   - phoenix-1.0's guidance MINIMUM is 2, not 0. guidance: 1 is valid for lucid-origin and
 *     rejected here.
 *   - the two SDXLs cap num_steps at 20; lucid-origin allows 40 and phoenix 50. The same number
 *     is a modest render on one and above the ceiling on another.
 *   - lucid-origin accepts up to 2500px — larger than the 2048 the others stop at — and is the
 *     only one that takes both `num_steps` and `steps`.
 *   - negative_prompt exists on phoenix and the two SDXLs; lucid-origin has no such parameter.
 *
 * `guidanceRange: null` means the schema documents the parameter with no bounds. The numbers used
 * in that case are OUR guard against an absurd value, not the model's limit, and are marked so.
 *
 * TWO numbers here are not from the schema, both because a side must be divisible by 8:
 *   - the 256 px floor on the two Leonardo models. Their pages give the minimum as 0, which is
 *     not a request anyone means, so the SDXL floor is applied across every model.
 *   - lucid-origin's ceiling reads 2500 in the schema and 2496 here — the largest multiple of 8
 *     below it. A bound that is not itself a multiple of 8 hands back an invalid number to
 *     anyone who clamps to it, which is the same failure as the preset that started this.
 * Every other figure is transcribed.
 */
export const MODEL_CAPABILITIES = {
  '@cf/leonardo/lucid-origin': {
    stepsParam: 'num_steps',
    stepsRange: [1, 40],
    guidanceRange: [0, 10],
    seed: true,
    negativePrompt: false,
    sizeRange: [256, 2496],
    // Omitted for "standard" so Cloudflare's own default applies; the rest are chosen points in
    // the documented range, not a formula.
    qualitySteps: { draft: 10, high: 30, max: 40 },
  },
  '@cf/leonardo/phoenix-1.0': {
    stepsParam: 'num_steps',
    stepsRange: [1, 50],
    guidanceRange: [2, 10],
    seed: true,
    negativePrompt: true,
    sizeRange: [256, 2048],
    qualitySteps: { draft: 10, high: 35, max: 50 },
  },
  // FLUX.2 (added 2026-12-05). Read from Cloudflare's own launch posts, the only place the
  // parameters are written down — the model pages' schema says only `multipart`:
  //   developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/
  //   developers.cloudflare.com/changelog/post/2026-01-28-flux-2-klein-9b-workers-ai/
  //   developers.cloudflare.com/changelog/post/2025-11-25-flux-2-dev-workers-ai/
  // All three: input is MULTIPART form data even for a bare prompt (`multipart: true` below —
  // see runModel); width and height 256-1920; guidance with no documented range; seed; no
  // negative prompt; the answer is { image: "<base64>" }.
  // The two klein models are distilled: steps is FIXED at 4 and cannot be sent (`fixedSteps`).
  // flux-2-dev takes `steps` (not `num_steps`) and documents no range for it: [1, 50] is OUR
  // guard, like UNDOCUMENTED_GUIDANCE_GUARD, not the model's limit.
  // Price per 1024x1024 image, from the pricing page the same day: klein-4b about $0.001,
  // klein-9b $0.015, dev $0.0016 PER STEP (about $0.04 at 25 steps); lucid-origin about $0.03.
  '@cf/black-forest-labs/flux-2-klein-4b': {
    multipart: true,
    stepsParam: null,
    fixedSteps: 4,
    stepsRange: [4, 4],
    guidanceRange: null,
    seed: true,
    negativePrompt: false,
    sizeRange: [256, 1920],
    qualitySteps: {},
  },
  '@cf/black-forest-labs/flux-2-klein-9b': {
    multipart: true,
    stepsParam: null,
    fixedSteps: 4,
    stepsRange: [4, 4],
    guidanceRange: null,
    seed: true,
    negativePrompt: false,
    sizeRange: [256, 1920],
    qualitySteps: {},
  },
  '@cf/black-forest-labs/flux-2-dev': {
    multipart: true,
    stepsParam: 'steps',
    stepsRange: [1, 50], // ours — the model documents none
    guidanceRange: null,
    seed: true,
    negativePrompt: false,
    sizeRange: [256, 1920],
    qualitySteps: { draft: 12, high: 35, max: 50 },
  },
}

/**
 * What Cloudflare charges for each model, so a caller asked "what does it cost" reads a figure
 * instead of guessing one. Added 2026-12-05, when the chat described these models as "free or
 * cheap" — none is free, and the dearest costs about forty times the cheapest.
 *
 * Transcribed from developers.cloudflare.com/workers-ai/platform/pricing/ on IMAGE_PRICES_READ_ON.
 * A "tile" is 512x512 px, so a 1024x1024 image is four. These are the provider's list prices and
 * they change: re-read the page before trusting a number here, and change the date with it.
 */
export const IMAGE_PRICES_READ_ON = '2026-12-05'
export const IMAGE_PRICE_SOURCE = 'https://developers.cloudflare.com/workers-ai/platform/pricing/'
export const MODEL_PRICES = {
  '@cf/leonardo/lucid-origin': { perTile: 0.006996, perStep: 0.000132 },
  '@cf/leonardo/phoenix-1.0': { perTile: 0.00583, perStep: 0.00011 },
  '@cf/black-forest-labs/flux-2-klein-4b': { perTile: 0.000287 },
  '@cf/black-forest-labs/flux-2-klein-9b': { firstMegapixel: 0.015, nextMegapixel: 0.002 },
  '@cf/black-forest-labs/flux-2-dev': { perTilePerStep: 0.00041 },
}

const usd = (n) => `$${Number(n.toPrecision(2))}`

/**
 * One sentence on what a 1024x1024 image costs on `model`, computed from MODEL_PRICES so the
 * sentence cannot drift from the numbers. Null for a model with no price row.
 */
export function imagePriceText(model) {
  const p = MODEL_PRICES[model]
  if (!p) return null
  const TILES = 4 // 1024x1024 in 512x512 tiles
  if (p.perTilePerStep) {
    const perStep = p.perTilePerStep * TILES
    return `about ${usd(perStep)} per step for a 1024x1024 image (about ${usd(perStep * 25)} at 25 steps)`
  }
  if (p.firstMegapixel) {
    return `${usd(p.firstMegapixel)} per image up to 1024x1024, plus ${usd(p.nextMegapixel)} per further megapixel`
  }
  const base = `about ${usd(p.perTile * TILES)} per 1024x1024 image`
  return p.perStep ? `${base}, plus ${usd(p.perStep)} per step` : base
}

/**
 * What one generated image cost at MODEL_PRICES, in USD, or null when it cannot be worked out
 * (no price row, or no size was sent so the model chose its own). Added 2026-12-05 so a flow
 * counts a Workers AI image in its run cost the way it counts an OpenAI one — without it a flow
 * that moved from OpenAI to Lucid looked cheaper while costing several times more.
 * A per-step price is only added when the number of steps is known; left to the model's default
 * it is not, and the figure is then slightly low.
 */
export function estimateImageCostUsd(model, { width, height, steps } = {}) {
  const p = MODEL_PRICES[model]
  const w = Number(width)
  const h = Number(height)
  if (!p || !(w > 0) || !(h > 0)) return null
  const tiles = (w * h) / (512 * 512)
  const n = Number(steps) > 0 ? Number(steps) : null
  let cost
  if (p.perTilePerStep) {
    if (!n) return null
    cost = p.perTilePerStep * tiles * n
  } else if (p.firstMegapixel) {
    cost = p.firstMegapixel + Math.max(0, (w * h) / 1_048_576 - 1) * p.nextMegapixel
  } else {
    cost = p.perTile * tiles + (p.perStep && n ? p.perStep * n : 0)
  }
  return Number(cost.toFixed(6))
}

/** Our own guard where the schema gives none. Not a model limit — see MODEL_CAPABILITIES. */
const UNDOCUMENTED_GUIDANCE_GUARD = [0, 20]

/**
 * A number the caller actually supplied, or null.
 *
 * Number(null) is 0, not NaN — so a bare Number.isFinite(Number(v)) test reads an UNSET
 * parameter as a deliberate zero. That turned "no steps requested" into steps: 0, clamped to the
 * model minimum of 1, and quietly set every image to a one-step render. Caught by the existing
 * payload assertions within a minute of being written; it would not have been visible in a
 * finished picture, only in a worse one.
 */
function suppliedNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export const IMAGE_QUALITY_LEVELS = ['draft', 'standard', 'high', 'max']

/**
 * The prompt vocabulary, copied VERBATIM from IMAGE_*_PRESETS in
 * Agent-Builder/src/components/VegvisrAgentChat.tsx.
 *
 * Copied rather than imported because the two live in different repos and deploy separately —
 * but copied exactly, token for token, so the same choice produces the same picture through the
 * chat UI and through MCP. If the UI's wording changes, change it here too; a style that means
 * one thing in one surface and another elsewhere is worse than no preset at all.
 *
 * WHY presets exist on an MCP tool at all: the UI gives a person dropdowns. A chat gives them
 * nothing, so either the model knows which phrases this model responds to — it does not — or
 * the server does. These enums put the vocabulary in the tool schema where a model can SEE it,
 * which is the same reason node types are an enum and not prose.
 */
/**
 * EVERY side here must be divisible by 8. Diffusion latents are 1/8 scale, and SDXL enforces it
 * in the pipeline rather than rounding for you:
 *
 *   ValueError: `height` and `width` have to be divisible by 8 but are 630 and 1120.
 *
 * The 16:9 and 9:16 presets carried 630 — copied from the chat UI, where they had only ever been
 * used against Lucid Origin, which tolerates it. The first real call to SDXL Lightning with a
 * named format failed (2026-09-30 16:34, live). 1152x648 is exactly 16:9 AND divisible by 8, so
 * the fix costs no accuracy in the ratio.
 */
export const IMAGE_FORMATS = {
  'landscape-16:9': { width: 1152, height: 648 },
  'cinematic-4:2': { width: 1200, height: 600 },
  'square-1:1': { width: 1024, height: 1024 },
  'portrait-4:5': { width: 896, height: 1120 },
  'story-9:16': { width: 648, height: 1152 },
}

export const IMAGE_STYLES = {
  photoreal: 'photorealistic rendering, professional clarity, rich textures',
  cinematic: 'cinematic precision, dramatic composition, widescreen film still',
  editorial: 'editorial photography, magazine-quality composition, clean subject separation',
  poster: 'poster design, strong composition, striking visual hierarchy',
  illustration: 'illustrated style, crafted visual storytelling, clean shapes',
  'pixar-3d': 'internal test render, Pixar style, polished 3D animated look',
  'concept-art': 'concept art, artstation quality, atmospheric visual development',
  // Added 2026-09-30. Every style above describes a way of RENDERING a subject; these two are
  // the first that change what a subject even is. They were missing, and it showed the moment
  // anyone asked for the two most ordinary non-photographic requests a person makes — "draw it
  // as a rough sketch" and "something abstract" — which had to be written into the prompt by
  // hand, with no wording this model is known to respond to.
  sketch: 'hand-drawn sketch, loose pen strokes, minimal line work',
  abstract: 'abstract composition, non-representational forms, bold colour fields',
}

/**
 * Camera and film traits, from IMAGE_RENDER_TRAITS and the branch that expands them in
 * composeImagePrompt(). Several may apply at once, which is why this is a list and not a choice.
 */
export const IMAGE_RENDER_TRAITS = {
  'long-exposure': 'long exposure photograph',
  '35mm-lens': '35mm lens',
  '85mm-portrait': '85mm portrait lens',
  'shallow-depth-of-field': 'shallow depth of field',
  'film-grain': 'film grain',
  'anamorphic-lens-flare': 'anamorphic lens flare',
}

/**
 * How lettering should look when the picture is meant to CONTAIN words.
 *
 * Diffusion models render text unreliably at the best of times, so this is worth reaching for
 * only when the words are the point — a poster, a logo, a sign. The tool says so, because a
 * caller who asks for text and gets garbled letters has paid ten seconds to learn it.
 */
export const IMAGE_TEXT_TREATMENTS = {
  'poster-title': 'bold poster title, clean edges',
  logo: 'logo design, crisp letterforms, balanced mark composition',
  neon: 'neon glowing outline, illuminated signage',
  'gold-serif': 'elegant serif lettering, gold foil embossed look',
  'carved-stone': 'chiseled stone inscription, carved letterforms',
}

export const IMAGE_LIGHTING = {
  'golden-hour': 'golden hour, warm diffused natural light',
  'soft-studio': 'softbox lighting, clean studio illumination',
  'low-key': 'low key lighting, moody high contrast shadows',
  overcast: 'diffused overcast light, matte editorial tone',
  candlelight: 'candlelight glow, warm amber practical lighting',
  'nordic-twilight': 'Nordic twilight, cool blue hour atmosphere',
}

/**
 * Assemble the text actually sent to the model: subject first, then style, then lighting —
 * the same order and the same comma joining composeImagePrompt() uses in the chat UI.
 */
export function composeImagePrompt({
  prompt,
  style = null,
  lighting = null,
  renderTraits = null,
  imageText = null,
  textTreatment = null,
}) {
  const parts = [String(prompt || '').trim()]
  if (style && IMAGE_STYLES[style]) parts.push(IMAGE_STYLES[style])
  if (lighting && IMAGE_LIGHTING[lighting]) parts.push(IMAGE_LIGHTING[lighting])

  // Traits are emitted in the table's own order, not the caller's, so the same set of choices
  // always produces the same string — the chat UI checks them in a fixed order for the same
  // reason. Unknown names are dropped rather than passed through as stray prompt words.
  if (Array.isArray(renderTraits)) {
    for (const [name, token] of Object.entries(IMAGE_RENDER_TRAITS)) {
      if (renderTraits.includes(name)) parts.push(token)
    }
  }

  // Text last, and only when there is text: the treatment describes lettering, so it means
  // nothing without words to letter.
  const text = String(imageText || '').trim()
  if (text) {
    parts.push(`the text "${text}"`)
    if (textTreatment && IMAGE_TEXT_TREATMENTS[textTreatment]) parts.push(IMAGE_TEXT_TREATMENTS[textTreatment])
  }

  return parts.filter(Boolean).join(', ').replace(/\s+,/g, ',').trim()
}

/**
 * What kind of picture arrived, sniffed from the bytes rather than assumed per model.
 *
 * Models differ in BOTH the envelope and the format: SDXL streams raw bytes, the Leonardo models
 * return `{ image: "<base64>" }`, and nothing documents which of them emits PNG rather than
 * JPEG. Guessing per model would be another contract written from memory, so the bytes are
 * asked instead. Returning null is how "this is not an image at all" is still caught — the
 * failure that made the original JPEG check worth having.
 */
function sniffImageType(bytes) {
  if (bytes.length < 12) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ext: 'png', mime: 'image/png' }
  const tag = String.fromCharCode(...bytes.slice(0, 4)) + String.fromCharCode(...bytes.slice(8, 12))
  if (tag === 'RIFFWEBP') return { ext: 'webp', mime: 'image/webp' }
  return null
}

/**
 * The placeholder each element family carries, and the name a caller uses for it.
 * These strings come from the live catalog (GET /plugin/fulltext-elements), not from memory.
 * SIDEIMG covers both Leftside and Rightside — the element decided the side, not this tool.
 */
export const PLACEHOLDERS = {
  header: 'https://vegvisr.imgix.net/HEADERIMG.png',
  side: 'https://vegvisr.imgix.net/SIDEIMG.png',
  fancy: 'https://vegvisr.imgix.net/FANCYIMG.png',
}

/**
 * The caller's own upload credential, read on the server.
 *
 * photos-worker's /upload authenticates with X-API-Token resolved against
 * config.emailVerificationToken; it has no service-binding trust path. Verified by probe: with
 * no header it answers 401 "Missing X-API-Token header". So the upload runs as the
 * authenticated user — which also means a World Founder's bytes land in their own R2 account,
 * because photos-worker routes on that same identity.
 *
 * The token is never accepted from a tool argument, never returned, and never logged.
 */
async function uploadTokenFor(env, actor) {
  if (!actor?.email) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken FROM config WHERE email = ? LIMIT 1')
    .bind(actor.email)
    .first()
  return row?.emailVerificationToken || null
}

/**
 * Turn what the caller asked for into a payload the CHOSEN model will accept, and say out loud
 * whatever had to change on the way.
 *
 * CLAMP AND REPORT, rather than refuse. A caller who asks SDXL Lightning for 40 steps has made
 * a reasonable request of the wrong model; failing the call costs a round trip and produces no
 * picture, so the run happens at 20 and the reply says the number moved. Silence is the one
 * option ruled out — Agent-Builder's generate_image advertised width, height and seed in its
 * schema and dropped all three in the executor, and the only way that was ever discovered was
 * the user measuring a file (2026-09-04). A parameter that is ignored must be reported ignored.
 *
 * Returns { payload, applied, notes }. `notes` is caller-facing prose, one line per adjustment.
 */
export function resolveModelParams(model, requested = {}) {
  const caps = MODEL_CAPABILITIES[model]
  if (!caps) return { payload: {}, applied: {}, notes: [] }

  const short = model.split('/').pop()
  const payload = {}
  const applied = {}
  const notes = []

  // ── size ────────────────────────────────────────────────────────────────────
  const { format = null, width = null, height = null } = requested
  const preset = format && IMAGE_FORMATS[format] ? IMAGE_FORMATS[format] : null
  if (caps.sizeRange === false) {
    if (preset || width || height) {
      notes.push(`${short} has no width or height parameter — it generates at its own fixed size, so the size you asked for was not sent.`)
    }
  } else {
    const [minSide, maxSide] = caps.sizeRange
    const clampSide = (value, round) => {
      const n = Number.parseInt(value ?? '', 10)
      if (!Number.isFinite(n)) return null
      const r = round ? Math.round(n / 8) * 8 : n
      return Math.min(maxSide, Math.max(minSide, r))
    }
    // Everything is rounded to a multiple of 8, named formats included. The carve-out that used
    // to exempt them — on the reasoning that a preset's ratio should be honoured exactly — is
    // what let 1120x630 reach SDXL and fail there. Honouring a ratio the model refuses to render
    // is not honouring anything. With the presets corrected this rounding is a no-op for every
    // one of them, so it costs nothing and closes the hole for the next one added.
    const w = preset ? clampSide(preset.width, true) : clampSide(width, true)
    const h = preset ? clampSide(preset.height, true) : clampSide(height, true)
    if (w) { payload.width = w; applied.width = w }
    if (h) { payload.height = h; applied.height = h }
    if (!preset && width && w !== null && Number.parseInt(width, 10) !== w) {
      notes.push(`width ${width} became ${w} — ${short} takes ${minSide}-${maxSide} px in multiples of 8.`)
    }
    if (!preset && height && h !== null && Number.parseInt(height, 10) !== h) {
      notes.push(`height ${height} became ${h} — ${short} takes ${minSide}-${maxSide} px in multiples of 8.`)
    }
  }

  // ── steps ───────────────────────────────────────────────────────────────────
  // An explicit number beats a named level: someone who passes steps knows what it is.
  const [minSteps, maxSteps] = caps.stepsRange
  const askedSteps = suppliedNumber(requested.steps)
  let wantSteps = null
  if (caps.fixedSteps) {
    // A distilled model: the step count is part of the model, not a setting. Nothing is sent,
    // and a caller who asked for more is told why the picture will not change.
    if (askedSteps !== null) {
      notes.push(`${short} always runs ${caps.fixedSteps} steps, so steps ${Math.round(askedSteps)} was not sent.`)
    } else if (requested.quality && requested.quality !== 'standard') {
      notes.push(`${short} always runs ${caps.fixedSteps} steps, so quality "${requested.quality}" changes nothing on this model. Use flux-2-dev or lucid-origin for a quality setting.`)
    }
  } else if (askedSteps !== null) {
    wantSteps = Math.round(askedSteps)
  } else if (requested.quality && requested.quality !== 'standard') {
    wantSteps = caps.qualitySteps[requested.quality] ?? null
  }
  if (wantSteps !== null) {
    const clamped = Math.min(maxSteps, Math.max(minSteps, wantSteps))
    payload[caps.stepsParam] = clamped
    applied[caps.stepsParam] = clamped
    if (clamped !== wantSteps) {
      notes.push(`steps ${wantSteps} became ${clamped} — ${short} accepts ${minSteps}-${maxSteps}.`)
    }
  }

  // ── guidance ────────────────────────────────────────────────────────────────
  const askedGuidance = suppliedNumber(requested.guidance)
  if (askedGuidance !== null) {
    const want = askedGuidance
    if (caps.guidanceRange === false) {
      notes.push(`${short} has no guidance parameter, so guidance ${want} was not sent.`)
    } else {
      const [lo, hi] = caps.guidanceRange === null ? UNDOCUMENTED_GUIDANCE_GUARD : caps.guidanceRange
      const clamped = Math.min(hi, Math.max(lo, want))
      payload.guidance = clamped
      applied.guidance = clamped
      if (clamped !== want) {
        notes.push(`guidance ${want} became ${clamped} — ${short} accepts ${lo}-${hi}.`)
      }
    }
  }

  // ── seed ────────────────────────────────────────────────────────────────────
  // Seed 0 is a legal seed and a falsy number. A truthiness test here would silently discard it
  // and break the one thing a seed is for: asking for the same picture twice.
  const askedSeed = suppliedNumber(requested.seed)
  if (askedSeed !== null) {
    const want = Math.round(askedSeed)
    if (!caps.seed) {
      notes.push(`${short} has no seed parameter, so seed ${want} was not sent and this image cannot be reproduced. Use lucid-origin for a repeatable result.`)
    } else if (want < 0) {
      notes.push(`seed ${want} was not sent — a seed must be 0 or greater.`)
    } else {
      payload.seed = want
      applied.seed = want
    }
  }

  // ── negative prompt ─────────────────────────────────────────────────────────
  const neg = String(requested.negativePrompt || '').trim()
  if (neg) {
    if (!caps.negativePrompt) {
      notes.push(`${short} has no negative_prompt parameter. Say what you DO want in the prompt instead; what to avoid cannot be expressed to this model.`)
    } else {
      payload.negative_prompt = neg
      applied.negativePrompt = neg
    }
  }

  return { payload, applied, notes }
}

/**
 * The object env.AI.run takes for `model`, from the plain fields.
 *
 * Most models take the fields as they are. The FLUX.2 models take them as multipart form data,
 * "even if you just have a prompt" (Cloudflare's launch post): each field a form value, the form
 * serialised through a Response so the boundary lands in the content type, and that stream
 * handed over as { multipart: { body, contentType } }.
 */
export function modelInput(model, fields) {
  if (!MODEL_CAPABILITIES[model]?.multipart) return fields
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined) form.append(key, String(value))
  }
  const carrier = new Response(form)
  return { multipart: { body: carrier.body, contentType: carrier.headers.get('content-type') } }
}

/** Generate the bytes. Returns {ok, bytes, type} or a structured failure. */
export async function generateImageBytes(
  env,
  {
    prompt,
    width = null,
    height = null,
    model = null,
    style = null,
    lighting = null,
    format = null,
    renderTraits = null,
    imageText = null,
    textTreatment = null,
    quality = null,
    steps = null,
    guidance = null,
    seed = null,
    negativePrompt = null,
  },
) {
  if (!env.AI) return fail(ERR.INTERNAL_ERROR, 'The AI binding is not configured on this worker.')

  // A model this server does not offer falls back to the default — but says so. A client that
  // connected before the list changed still holds the old enum, so this is a real path, and a
  // silent substitution is the same failure class as a silently dropped parameter: the caller
  // reads `model` in the reply and assumes it was their choice.
  const asked = model || null
  const chosen = asked && IMAGE_MODELS.includes(asked) ? asked : DEFAULT_IMAGE_MODEL
  const substitution =
    asked && asked !== chosen
      ? `${asked.split('/').pop()} is not offered here${RETIRED_MODELS[asked] ? ` — ${RETIRED_MODELS[asked]}` : ''}. Used ${chosen.split('/').pop()} instead.`
      : null
  const finalPrompt = composeImagePrompt({ prompt, style, lighting, renderTraits, imageText, textTreatment })

  // Size, steps, guidance, seed and negative_prompt are all resolved against THIS model's own
  // schema rather than sent blind — the models disagree about which of them even exist.
  const { payload, applied, notes } = resolveModelParams(chosen, {
    format,
    width,
    height,
    quality,
    steps,
    guidance,
    seed,
    negativePrompt,
  })

  let response
  try {
    response = await env.AI.run(chosen, modelInput(chosen, { prompt: finalPrompt, ...payload }))
  } catch (e) {
    console.error('[images] generation failed on', chosen, '-', e.message)
    return fail(ERR.INTERNAL_ERROR, `Image generation failed (${chosen}): ${e.message}`)
  }
  if (!response) return fail(ERR.INTERNAL_ERROR, `${chosen} returned nothing.`)

  // Two envelopes. SDXL streams raw bytes; the Leonardo models answer { image: "<base64>" }.
  // agent-worker's /generate-image already handles both — the same branch, not a new invention.
  let bytes
  if (typeof response === 'object' && response !== null && typeof response.image === 'string') {
    const binary = atob(response.image)
    bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  } else {
    bytes = new Uint8Array(await new Response(response).arrayBuffer())
  }

  if (bytes.length === 0) return fail(ERR.INTERNAL_ERROR, `${chosen} returned an empty image.`)

  // Ask the bytes what they are. An error payload wearing an image's clothes would otherwise be
  // stored and put a permanently broken URL into someone's node — the reason this check exists.
  const type = sniffImageType(bytes)
  if (!type) {
    const preview = new TextDecoder().decode(bytes.slice(0, 120))
    return fail(ERR.INTERNAL_ERROR, `${chosen} returned non-image data: ${preview.slice(0, 100)}`)
  }

  return {
    ok: true,
    bytes,
    type,
    model: chosen,
    width: applied.width || null,
    height: applied.height || null,
    finalPrompt,
    applied,
    notes: substitution ? [substitution, ...notes] : notes,
  }
}

/**
 * The album an MCP upload lands in: one per person, named from the authenticated identity.
 *
 * NOT a shared album. photos-worker's /upload sets `createdBy` on an album it CREATES and leaves
 * an existing one alone (photos-worker/index.js, the comment above the album write) — so a
 * per-user album is owned by that user from its first upload, which is the ownership we want,
 * while a shared one would have no owner at all and belong to nobody.
 *
 * It also answers the question that started this: 981 images in one pool with nothing marking
 * which came from where. `mcp-<local part of the e-mail>` groups them per person and reads
 * clearly in the Photos app's album list.
 *
 * Sanitised rather than trusted: the e-mail comes from a validated OAuth token, but it reaches
 * photos-worker as an album NAME and later as part of a KV key, so only [a-z0-9-] survives and
 * the length is capped. Dots are folded to hyphens deliberately — `tor.arne` reads better as
 * `tor-arne`, and a local part of nothing but dots would otherwise produce `mcp-...`, which
 * raises a question about `..` in a key that is simpler to not have.
 */
export function albumForActor(actor) {
  const source = String(actor?.email || actor?.userId || '').split('@')[0]
  const safe = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
  return safe ? `mcp-${safe}` : 'mcp-uploads'
}

/**
 * Sniff image or video bytes from magic numbers (JPEG, PNG, WebP, GIF, MP4/M4V/MOV, WebM).
 * Returns { ext, mime, kind: 'image' | 'video' } or null.
 */
export function sniffMediaBytes(bytes) {
  if (!bytes || bytes.length < 12) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg', kind: 'image' }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ext: 'png', mime: 'image/png', kind: 'image' }
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
  if (riff === 'RIFF' && webp === 'WEBP') return { ext: 'webp', mime: 'image/webp', kind: 'image' }
  const gif = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5])
  if (gif === 'GIF87a' || gif === 'GIF89a') return { ext: 'gif', mime: 'image/gif', kind: 'image' }
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (brand === 'qt  ') return { ext: 'mov', mime: 'video/quicktime', kind: 'video' }
    if (brand === 'M4V ') return { ext: 'm4v', mime: 'video/mp4', kind: 'video' }
    return { ext: 'mp4', mime: 'video/mp4', kind: 'video' }
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { ext: 'webm', mime: 'video/webm', kind: 'video' }
  }
  return null
}

const MAX_WHATSAPP_MEDIA_BYTES = 40 * 1024 * 1024

/**
 * Store the bytes through photos-worker, as the authenticated user.
 */
export async function uploadImage(
  env,
  { bytes, actor, type = { ext: 'jpg', mime: 'image/jpeg' }, album = null, displayName = null, tags = null, filenamePrefix = 'mcp' },
) {
  if (!env.PHOTOS_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The PHOTOS_WORKER service binding is not configured on this worker.')
  }

  const token = await uploadTokenFor(env, actor)
  if (!token) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      'No upload credential on your account. Sign in at vegvisr.org once, then try again.',
    )
  }

  // photos-worker builds the stored name as `${filename}.${ext of the File's name}`, so the
  // stem must NOT carry .jpg itself — that is where the `.jpg.jpg` keys in the album came from.
  const stem = `${filenamePrefix}-${Date.now()}`
  const form = new FormData()
  form.append('file', new File([bytes], `${stem}.${type.ext}`, { type: type.mime }))
  form.append('filename', stem)
  // `album` lets callers place media in a named album (e.g. Instagram reels or WhatsApp);
  // default images keep the caller's own mcp-* album.
  form.append('album', album || albumForActor(actor))
  if (displayName) form.append('displayName', String(displayName).slice(0, 200))
  if (Array.isArray(tags) && tags.length) form.append('tags', JSON.stringify(tags))

  const res = await env.PHOTOS_WORKER.fetch('https://vegvisr-photos-worker/upload', {
    method: 'POST',
    headers: { 'X-API-Token': token },
    body: form,
  })

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // Status only. The request carried a credential, so nothing from this exchange is echoed
    // beyond the worker's own error string.
    console.error('[images] upload refused, status', res.status)
    // upstreamStatus lets a caller tell a refusal (e.g. 403, album owned by someone else) from an outage.
    return { ...fail(ERR.INTERNAL_ERROR, data.error || `The photo service refused the upload (status ${res.status}).`), upstreamStatus: res.status }
  }

  const url = data.urls?.[0] || null
  if (!url) return fail(ERR.INTERNAL_ERROR, 'The upload succeeded but returned no URL.')
  return { ok: true, url, album: data.album || album || albumForActor(actor) }
}

/**
 * Download an image or video from a signed WhatsApp bridge URL and save it into a Vegvisr photo album.
 */
export async function importWhatsAppMediaToAlbum(
  env,
  { actor, url, album = 'WhatsApp', displayName = null, tags = ['WhatsApp'] },
) {
  if (!actor || actor.anonymous) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  const rawUrl = String(url || '').trim()
  if (!/^https:\/\/\S+$/i.test(rawUrl)) return fail(ERR.INVALID_INPUT, 'Media URL must be an https address.')
  const targetAlbum = String(album || 'WhatsApp').trim().slice(0, 80) || 'WhatsApp'

  let res
  try {
    res = await fetch(rawUrl, { redirect: 'follow' })
  } catch (e) {
    return fail(ERR.INTERNAL_ERROR, `Could not download WhatsApp media: ${e.message}`)
  }
  if (!res.ok) {
    return fail(ERR.INTERNAL_ERROR, `WhatsApp bridge returned HTTP ${res.status} when downloading the media.`)
  }
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > MAX_WHATSAPP_MEDIA_BYTES) {
    return fail(ERR.INVALID_INPUT, `Media file is ${declared} bytes; the maximum supported size is 40 MB.`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (!bytes.byteLength) return fail(ERR.INVALID_INPUT, 'Downloaded WhatsApp media file is empty.')
  if (bytes.byteLength > MAX_WHATSAPP_MEDIA_BYTES) {
    return fail(ERR.INVALID_INPUT, `Media file is ${bytes.byteLength} bytes; the maximum supported size is 40 MB.`)
  }
  const type = sniffMediaBytes(bytes)
  if (!type) {
    return fail(ERR.INVALID_INPUT, 'Unsupported WhatsApp media format (expected JPEG, PNG, WebP, GIF, MP4, MOV, M4V, or WebM).')
  }

  const stored = await uploadImage(env, {
    bytes,
    actor,
    type,
    album: targetAlbum,
    displayName,
    tags,
    filenamePrefix: 'whatsapp',
  })
  if (!stored.ok) return stored
  return {
    ok: true,
    url: stored.url,
    album: stored.album || targetAlbum,
    kind: type.kind,
    contentType: type.mime,
    bytes: bytes.byteLength,
    displayName: displayName || null,
  }
}

function countOccurrences(haystack, needle) {
  let n = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    n += 1
    at = haystack.indexOf(needle, at + needle.length)
  }
  return n
}

/**
 * Find the placeholder a caller wants filled, and the version to write against.
 *
 * Extracted so the two image tools cannot drift. The version rule in particular is subtle enough
 * that a second copy would eventually disagree with the first: updateNode compares against
 * `metadata.version`, NOT the history table's MAX(version), and on some graphs the two differ.
 *
 * `placement` names WHICH placeholder, not where to put anything — position, size and how many
 * paragraphs wrap beside it were all decided by the element the model already wrote.
 */
async function resolvePlaceholder(env, { graphId, nodeId, placement, expectedVersion, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!graphId || !nodeId) return fail(ERR.INVALID_INPUT, 'graphId and nodeId are required.')

  const placeholder = PLACEHOLDERS[String(placement).toLowerCase()]
  if (!placeholder) {
    return fail(ERR.INVALID_INPUT, `placement must be one of: ${Object.keys(PLACEHOLDERS).join(', ')}.`)
  }

  const access = await checkAccess(env, actor, graphId, 'write')
  if (!access.ok) return access

  // checkAccess already read the row; reuse it rather than querying the same graph twice.
  let graphData
  try {
    graphData = JSON.parse(access.graph.data)
  } catch {
    return fail(ERR.INTERNAL_ERROR, 'The stored graph is not valid JSON.')
  }

  const node = (graphData.nodes || []).find((n) => n.id === nodeId)
  if (!node) return fail(ERR.GRAPH_NOT_FOUND, `Node ${nodeId} not found in graph ${graphId}.`, { graphId, nodeId })

  const info = String(node.info || '')
  if (!info.includes(placeholder)) {
    return fail(
      ERR.INVALID_INPUT,
      `That node has no ${placement} placeholder to fill. Write the element first — the format ` +
        `from get_fulltext_elements already contains ${placeholder} — then call this.`,
      { expectedPlaceholder: placeholder },
    )
  }

  const version = Number.isInteger(expectedVersion)
    ? expectedVersion
    : Number(graphData.metadata?.version || 0)

  return { ok: true, placeholder, info, version }
}

/**
 * Put a stored image URL where the placeholder was, replacing only the FIRST match.
 *
 * A node with two pending images therefore fills one call at a time, and the caller can see which
 * one moved. When the node edit fails the URL is handed back anyway: the image exists and is
 * addressable, so a retry belongs in update_node rather than in paying to make it again.
 */
async function swapPlaceholder(env, { graphId, nodeId, placement, info, placeholder, url, version, actor }) {
  const at = info.indexOf(placeholder)
  const newInfo = info.slice(0, at) + url + info.slice(at + placeholder.length)

  const patched = await updateNode(env, {
    graphId,
    nodeId,
    fields: { info: newInfo },
    expectedVersion: version,
    actor,
  })
  if (!patched.ok) return { ...patched, imageUrl: url }

  return {
    ok: true,
    graphId,
    nodeId,
    placement,
    imageUrl: url,
    replaced: placeholder,
    remainingPlaceholders: countOccurrences(newInfo, placeholder),
    currentVersion: patched.currentVersion,
    newVersion: patched.newVersion,
    // updateNode built these from the store the graph lives in, so a World graph links to its own editor.
    editorUrl: patched.editorUrl,
    viewerUrl: patched.viewerUrl,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Composition from reference images — a different provider, and deliberately so
// ─────────────────────────────────────────────────────────────────────────────
//
// Everything above runs on Workers AI, where nothing can hold onto a SPECIFIC subject across a
// new scene. Verified against the published schemas on 2026-09-30: lucid-origin and phoenix-1.0
// take no image input at all, and the SDXL family's img2img transforms one picture rather than
// composing from several. What this does — "that exact plush rabbit, in a meadow, with this logo
// on its chest" — needs gpt-image-2.5, so it goes out through openai-worker's /images/edits.
//
// TWO QUALITIES, NOT SIX. Measured on the real API: low answers in 13 seconds and high in 33,
// while max took 99 — longer than an MCP client will wait, and 15x the cost of low. A tool that
// can hang its own caller is not a tool, so max is reachable from Agent-Builder, where a person
// is watching a progress indicator, and not from here.
export const COMPOSE_QUALITIES = ['low', 'high']
export const MAX_REFERENCE_IMAGES = 4

/**
 * The same five named formats, at sizes gpt-image-2.5 will actually render.
 *
 * It needs both edges to be a multiple of 16; IMAGE_FORMATS is built for Workers AI, which needs
 * 8. Three of the five fail that — 648, 600 and 648 are multiples of 8 and not of 16 — so reusing
 * the table would quietly drop landscape-16:9, cinematic-4:2 and story-9:16 to the model's own
 * "auto" and hand back some other shape than the one asked for by name.
 *
 * These are exact: 1280x720 is 16:9 to the pixel, 1280x640 is 2:1, 720x1280 is 9:16. Every one
 * also clears OpenAI's other rules — ratio within 1:3 to 3:1, and 655,360 to 8,294,400 pixels,
 * which is why 1024x576 could not be used for 16:9 despite dividing cleanly.
 */
export const COMPOSE_FORMATS = {
  'landscape-16:9': { width: 1280, height: 720 },
  'cinematic-4:2': { width: 1280, height: 640 },
  'square-1:1': { width: 1024, height: 1024 },
  'portrait-4:5': { width: 896, height: 1120 },
  'story-9:16': { width: 720, height: 1280 },
}

/**
 * Compose an image from one to four reference images and swap it into a node's placeholder.
 *
 * References are URLs, never bytes: a URL is a short string, where base64 in a tool argument
 * would put a megabyte of noise through the model's context — the same reason generate_node_image
 * never accepts an image either. openai-worker holds the allowlist of hosts it will fetch from;
 * this layer does not second-guess it, it reports what comes back.
 */
/** The caller's user_id (user_api_keys is keyed by it), from the MCP actor's e-mail. */
async function actorUserId(env, actor) {
  if (actor?.userId) return actor.userId
  if (!actor?.email || !env.vegvisr_org) return null
  const row = await env.vegvisr_org.prepare('SELECT user_id FROM config WHERE email = ?1 LIMIT 1').bind(actor.email).first()
  return row?.user_id || null
}

export async function composeImageForNode(
  env,
  { graphId, nodeId, prompt, referenceImageUrls, placement = 'header', format = null, quality = 'low', expectedVersion = null, actor },
) {
  if (!env.OPENAI_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The OPENAI_WORKER service binding is not configured on this worker.')
  }
  if (!prompt || !String(prompt).trim()) return fail(ERR.INVALID_INPUT, 'prompt is required.')

  const refs = Array.isArray(referenceImageUrls) ? referenceImageUrls.filter(Boolean) : []
  if (refs.length === 0) {
    return fail(ERR.INVALID_INPUT, 'referenceImageUrls must name at least one image.')
  }
  if (refs.length > MAX_REFERENCE_IMAGES) {
    return fail(ERR.INVALID_INPUT, `At most ${MAX_REFERENCE_IMAGES} reference images.`)
  }
  if (!COMPOSE_QUALITIES.includes(quality)) {
    return fail(
      ERR.INVALID_INPUT,
      `quality must be ${COMPOSE_QUALITIES.join(' or ')} here. "max" exists but takes about 99 seconds, ` +
        'which is longer than this connection will wait — use the Agent Builder for that.',
    )
  }

  const slot = await resolvePlaceholder(env, { graphId, nodeId, placement, expectedVersion, actor })
  if (!slot.ok) return slot

  // The named format decides the output size, from COMPOSE_FORMATS rather than IMAGE_FORMATS:
  // same names, sizes this model can actually render.
  const preset = format && COMPOSE_FORMATS[format] ? COMPOSE_FORMATS[format] : null
  const size = preset ? `${preset.width}x${preset.height}` : 'auto'

  let res
  try {
    // userId + X-Require-User-Key (2026-12-02): paid with the caller's own OpenAI key, never the platform's.
    res = await env.OPENAI_WORKER.fetch('https://openai-worker/images/edits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Require-User-Key': '1' },
      body: JSON.stringify({ prompt: String(prompt).trim(), referenceImageUrls: refs, size, quality, userId: await actorUserId(env, actor) }),
    })
  } catch (e) {
    console.error('[images] openai-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the image service: ${e.message}`)
  }

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    // Passed through rather than flattened: this is where "that host is not allowed" and "both
    // edges must be multiples of 16" live, and both are things the caller can act on.
    return fail(ERR.INVALID_INPUT, data.error || `The image service refused the request (status ${res.status}).`)
  }

  const b64 = data?.data?.[0]?.b64_json
  if (!b64) return fail(ERR.INTERNAL_ERROR, 'The image service returned no image.')

  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)

  // Ask the bytes what they are, the same as every other path here. An error payload wearing an
  // image's clothes would otherwise be stored and put a permanently broken URL into a node.
  const type = sniffImageType(bytes)
  if (!type) return fail(ERR.INTERNAL_ERROR, 'The image service returned data that is not an image.')

  const stored = await uploadImage(env, { bytes, type, actor })
  if (!stored.ok) return stored

  const swapped = await swapPlaceholder(env, {
    graphId, nodeId, placement, info: slot.info, placeholder: slot.placeholder,
    url: stored.url, version: slot.version, actor,
  })
  if (!swapped.ok) return swapped

  return {
    ...swapped,
    model: data.model || 'gpt-image-2.5-sunburst',
    quality,
    size: data.size || size,
    referenceImages: refs.length,
    // Reported because it is not guessable and differs by an order of magnitude between the two
    // qualities. A caller that cannot see the bill cannot choose sensibly.
    costUsd: data.cost_usd ?? null,
    durationMs: data.duration_ms ?? null,
  }
}

/**
 * Text-to-image on OpenAI's gpt-image-2.5 (ChatGPT's image model), stored in the caller's album.
 *
 * The OpenAI counterpart of generate_image: a prompt in, a permanent vegvisr URL out. It goes
 * through openai-worker's /images, which routes the gpt-image-2.5 family to
 * /v1/images/generations and reports the cost. Verified 2026-11-06: 1024x1024 at low quality
 * answered in 17 seconds for $0.006. Same two qualities and the same named formats as
 * compose_node_image, for the same reason — max outlasts an MCP client's patience.
 */
export const OPENAI_IMAGE_MODEL = 'gpt-image-2.5-sunburst'

export async function generateImageWithOpenAI(env, { prompt, format = null, quality = 'low', actor }) {
  if (!env.OPENAI_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The OPENAI_WORKER service binding is not configured on this worker.')
  }
  if (!prompt || !String(prompt).trim()) return fail(ERR.INVALID_INPUT, 'prompt is required.')
  if (!COMPOSE_QUALITIES.includes(quality)) {
    return fail(
      ERR.INVALID_INPUT,
      `quality must be ${COMPOSE_QUALITIES.join(' or ')} here. Higher settings take longer than this connection will wait.`,
    )
  }
  if (format && !COMPOSE_FORMATS[format]) {
    return fail(ERR.INVALID_INPUT, `format must be one of: ${Object.keys(COMPOSE_FORMATS).join(', ')}.`)
  }

  const preset = format ? COMPOSE_FORMATS[format] : null
  const size = preset ? `${preset.width}x${preset.height}` : 'auto'

  let res
  try {
    // userId + X-Require-User-Key (2026-12-02): paid with the caller's own OpenAI key, never the platform's.
    res = await env.OPENAI_WORKER.fetch('https://openai-worker/images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Require-User-Key': '1' },
      body: JSON.stringify({ prompt: String(prompt).trim(), model: OPENAI_IMAGE_MODEL, size, quality, userId: await actorUserId(env, actor) }),
    })
  } catch (e) {
    console.error('[images] openai-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the image service: ${e.message}`)
  }

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message
    return fail(ERR.INVALID_INPUT, message || `The image service refused the request (status ${res.status}).`)
  }

  const b64 = data?.data?.[0]?.b64_json
  if (!b64) return fail(ERR.INTERNAL_ERROR, 'The image service returned no image.')

  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)

  const type = sniffImageType(bytes)
  if (!type) return fail(ERR.INTERNAL_ERROR, 'The image service returned data that is not an image.')

  const stored = await uploadImage(env, { bytes, type, actor })
  if (!stored.ok) return stored

  return {
    ok: true,
    url: stored.url,
    album: albumForActor(actor),
    model: data.model || OPENAI_IMAGE_MODEL,
    quality,
    size: data.size || size,
    costUsd: data.cost_usd ?? null,
    durationMs: data.duration_ms ?? null,
  }
}

/**
 * Generate an image from a prompt and swap it into a node that already carries a placeholder.
 */
export async function generateImageForNode(
  env,
  {
    graphId,
    nodeId,
    prompt,
    placement = 'header',
    expectedVersion = null,
    actor,
    width = null,
    height = null,
    model = null,
    style = null,
    lighting = null,
    format = null,
    renderTraits = null,
    imageText = null,
    textTreatment = null,
    quality = null,
    steps = null,
    guidance = null,
    seed = null,
    negativePrompt = null,
  },
) {
  if (!prompt || !String(prompt).trim()) return fail(ERR.INVALID_INPUT, 'prompt is required.')

  const slot = await resolvePlaceholder(env, { graphId, nodeId, placement, expectedVersion, actor })
  if (!slot.ok) return slot

  // Generate and store BEFORE touching the graph. A failed upload must not bump a version or
  // leave a node half-edited.
  const generated = await generateImageBytes(env, {
    prompt,
    width,
    height,
    model,
    style,
    lighting,
    format,
    renderTraits,
    imageText,
    textTreatment,
    quality,
    steps,
    guidance,
    seed,
    negativePrompt,
  })
  if (!generated.ok) return generated

  const stored = await uploadImage(env, { bytes: generated.bytes, type: generated.type, actor })
  if (!stored.ok) return stored

  const swapped = await swapPlaceholder(env, {
    graphId, nodeId, placement, info: slot.info, placeholder: slot.placeholder,
    url: stored.url, version: slot.version, actor,
  })
  if (!swapped.ok) return swapped

  const costUsd = estimateImageCostUsd(generated.model, {
    width: generated.width,
    height: generated.height,
    steps: generated.applied?.num_steps ?? generated.applied?.steps ?? null,
  })
  return {
    ...swapped,
    model: generated.model,
    // A flow adds a tool's costUsd to its run cost (flows-worker compile.js).
    ...(costUsd != null ? { costUsd } : {}),
    // What was actually sent, the way the chat UI shows "FINAL PROMPT SENT TO LUCID" — so a
    // caller can see how a style choice changed the wording instead of guessing.
    finalPrompt: generated.finalPrompt,
    // What the model was actually given, and every request that had to be bent to fit it. A
    // caller reads `notes` aloud to the user rather than reporting a setting as applied when the
    // chosen model has no such parameter.
    appliedParams: generated.applied,
    ...(generated.notes?.length ? { notes: generated.notes } : {}),
  }
}
