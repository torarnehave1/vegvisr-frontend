/**
 * speech-service.js — Gemini AI voiceover generation for the MCP surface.
 *
 * Calls gemini-worker (/speech, /speech/voices, /speech/library) over the GEMINI_WORKER
 * service binding using the authenticated caller's own X-API-Token (read from D1 config,
 * never taken from a tool argument, never logged or returned — same pattern as
 * images-service.js).
 *
 * Pure-JS pace/style, Fit Start–End range planning, multi-chunk splitting, and PCM WAV
 * stitching are ported directly from torarnehave1/vidocut (src/services/gemini.ts) so MCP
 * voiceovers match VidoCut's exact behavior and voices (Kore, Puck, Charon, Fenrir, Zephyr).
 * Finished .wav files are uploaded to the caller's Vegvisr R2 album through PHOTOS_WORKER.
 */

import { ERR, statusForCode } from './graph-service.js'
import { albumForActor, uploadImage } from './images-service.js'

export const AI_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr']

export const AI_WPM_MIN = 40
export const AI_WPM_MAX = 240
export const AI_WPM_DEFAULT = 135

export const AI_PACE_PRESETS = [
  { label: 'Slow', wpm: 75 },
  { label: 'Calm', wpm: 100 },
  { label: 'Natural', wpm: 135 },
  { label: 'Brisk', wpm: 170 },
]

export const AI_PARA_PAUSE_OPTIONS = [0, 0.6, 1.0, 1.2, 1.6, 2.0, 2.5, 3.0]

export const MAX_CHUNK_CHARS = 1800
export const CHUNK_GAP_SECONDS = 0.25
export const MAX_SEGMENTS = 6

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

/**
 * The caller's own Vegvisr session token, read on the server from D1 config.
 * Never accepted from a tool argument, never returned, and never logged.
 */
async function apiTokenFor(env, actor) {
  if (!actor?.email || !env.vegvisr_org) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken FROM config WHERE email = ? LIMIT 1')
    .bind(actor.email)
    .first()
  return row?.emailVerificationToken || null
}

// ── Pure-JS speech pace, Fit-Range, chunking, and WAV helpers ────────────────

export function countWords(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).filter(Boolean).length
}

export function clampWpm(wpm) {
  if (typeof wpm !== 'number' || !Number.isFinite(wpm)) return AI_WPM_DEFAULT
  return Math.round(Math.min(AI_WPM_MAX, Math.max(AI_WPM_MIN, wpm)))
}

export function clampParaPause(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return 1.2
  return Math.max(0, Math.min(5, Math.round(sec * 10) / 10))
}

export function calculateFitRangePlan(text, startSec, endSec, paraPauseSec = 1.2) {
  const windowSec = Number.isFinite(startSec) && Number.isFinite(endSec)
    ? Math.round((endSec - startSec) * 100) / 100
    : 0
  const wordCount = countWords(text)
  const paragraphs = String(text || '').trim()
    ? String(text).trim().split(/\n+/).map((p) => p.trim()).filter(Boolean)
    : []
  const paragraphCount = paragraphs.length
  const pause = clampParaPause(paraPauseSec)
  const rawPauseBudget = Math.max(0, paragraphCount - 1) * pause

  if (!Number.isFinite(windowSec) || windowSec <= 0.2) {
    return {
      wordCount,
      paragraphCount,
      windowSec: Math.max(0, windowSec),
      pauseBudgetSec: rawPauseBudget,
      speechSec: 0,
      rawWpm: 0,
      targetWpm: AI_WPM_DEFAULT,
      warning: 'fitEndSec must be greater than fitStartSec by at least 0.2 seconds.',
      valid: false,
    }
  }

  if (wordCount === 0) {
    return {
      wordCount: 0,
      paragraphCount: 0,
      windowSec,
      pauseBudgetSec: 0,
      speechSec: windowSec,
      rawWpm: 0,
      targetWpm: AI_WPM_DEFAULT,
      warning: 'Text is empty.',
      valid: false,
    }
  }

  const pauseBudgetSec = Math.min(rawPauseBudget, windowSec * 0.6)
  const speechSec = Math.max(0.5, windowSec - pauseBudgetSec)
  const rawWpm = Math.round(wordCount / (speechSec / 60))
  const targetWpm = clampWpm(rawWpm)

  let warning = null
  if (rawWpm > 210) {
    warning = `Script needs ~${rawWpm} WPM to fit ${windowSec.toFixed(1)}s. Trim text or widen Start–End.`
  } else if (rawWpm < 60) {
    warning = `Script needs ~${rawWpm} WPM to fill ${windowSec.toFixed(1)}s. Add text or shorten Start–End.`
  } else if (rawPauseBudget > windowSec * 0.5) {
    warning = `Paragraph pauses (${rawPauseBudget.toFixed(1)}s) take over half the window; consider lowering paraPauseSec.`
  }

  return {
    wordCount,
    paragraphCount,
    windowSec,
    pauseBudgetSec: Math.round(pauseBudgetSec * 100) / 100,
    speechSec: Math.round(speechSec * 100) / 100,
    rawWpm,
    targetWpm,
    warning,
    valid: true,
  }
}

export function computeAutoFitSpeed(actualDurationSec, targetWindowSec) {
  if (
    !Number.isFinite(actualDurationSec) || actualDurationSec <= 0 ||
    !Number.isFinite(targetWindowSec) || targetWindowSec <= 0.1
  ) {
    return { speed: 1, clamped: false, fittedDurationSec: actualDurationSec > 0 ? actualDurationSec : 0 }
  }
  const raw = actualDurationSec / targetWindowSec
  const clampedVal = Math.min(2, Math.max(0.5, raw))
  const speed = Math.round(clampedVal * 100) / 100
  return {
    speed,
    clamped: raw < 0.5 || raw > 2.0,
    fittedDurationSec: Math.round((actualDurationSec / speed) * 100) / 100,
  }
}

export function buildSpeechStyle(pace = {}, includeParagraphCue = false) {
  const wpm = clampWpm(pace?.wpm)
  const punctuation = pace?.punctuationPauses !== false
  const paraPause = clampParaPause(pace?.paraPauseSec)

  let tempo
  if (wpm <= 80) {
    tempo = `Speak slowly and deliberately at around ${wpm} words per minute, with unhurried articulation and generous breath.`
  } else if (wpm <= 115) {
    tempo = `Speak at a calm, steady, relaxed pace of around ${wpm} words per minute with clear articulation.`
  } else if (wpm <= 150) {
    tempo = `Speak at a natural, conversational pace of around ${wpm} words per minute with clear, effortless flow.`
  } else if (wpm <= 190) {
    tempo = `Speak at a brisk, energetic, crisp pace of around ${wpm} words per minute while staying clear and articulate.`
  } else {
    tempo = `Speak at a fast, lively pace of around ${wpm} words per minute with crisp, clear diction.`
  }

  const punctCue = punctuation
    ? ' Pause gently and naturally at commas, colons, em-dashes, and periods.'
    : ' Keep transitions across punctuation brief and continuous.'
  const paraCue = includeParagraphCue && paraPause > 0
    ? ` Leave about a ${paraPause.toFixed(1)}-second breath pause between paragraphs.`
    : ''

  return `${tempo}${punctCue}${paraCue}`
}

function splitLongUnit(unit, maxLen) {
  const words = unit.trim().split(/\s+/).filter(Boolean)
  const out = []
  let current = ''

  for (const word of words) {
    if (word.length > maxLen) {
      if (current) {
        out.push(current)
        current = ''
      }
      for (let i = 0; i < word.length; i += maxLen) {
        out.push(word.slice(i, i + maxLen))
      }
      continue
    }
    const next = current ? `${current} ${word}` : word
    if (next.length > maxLen) {
      if (current) out.push(current)
      current = word
    } else {
      current = next
    }
  }
  if (current) out.push(current)
  return out
}

export function splitTextIntoChunks(rawText, maxLen = MAX_CHUNK_CHARS) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return []
  if (trimmed.length <= maxLen) return [trimmed]

  const paragraphs = trimmed.split(/\n+/).map((p) => p.trim()).filter(Boolean)
  const sentences = []
  for (const paragraph of paragraphs) {
    const parts = paragraph.match(/[^.!?…]+[.!?…]*\s*/g) || [paragraph]
    for (const part of parts) {
      const clean = part.trim()
      if (clean) sentences.push(clean)
    }
  }

  const chunks = []
  let current = ''
  for (const sentence of sentences) {
    if (sentence.length > maxLen) {
      if (current) {
        chunks.push(current)
        current = ''
      }
      chunks.push(...splitLongUnit(sentence, maxLen))
      continue
    }
    const next = current ? `${current} ${sentence}` : sentence
    if (next.length > maxLen) {
      if (current) chunks.push(current)
      current = sentence
    } else {
      current = next
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export function splitTextIntoSpeechSegments(rawText, paraPauseSec = 1.2, maxLen = MAX_CHUNK_CHARS) {
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return { segments: [], usedParagraphSplit: false }

  const pause = clampParaPause(paraPauseSec)
  const paragraphs = trimmed.split(/\n+/).map((p) => p.trim()).filter(Boolean)

  if (paragraphs.length > 1 && pause > 0 && paragraphs.length <= MAX_SEGMENTS) {
    const segments = []
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const subChunks = splitTextIntoChunks(paragraphs[pIdx], maxLen)
      for (let cIdx = 0; cIdx < subChunks.length; cIdx++) {
        const isLastSub = cIdx === subChunks.length - 1
        const isLastPara = pIdx === paragraphs.length - 1
        segments.push({
          text: subChunks[cIdx],
          gapAfterSec: isLastPara && isLastSub ? 0 : isLastSub ? pause : CHUNK_GAP_SECONDS,
        })
      }
    }
    return { segments, usedParagraphSplit: true }
  }

  const chunks = splitTextIntoChunks(trimmed, maxLen)
  return {
    segments: chunks.map((text, idx) => ({
      text,
      gapAfterSec: idx === chunks.length - 1 ? 0 : CHUNK_GAP_SECONDS,
    })),
    usedParagraphSplit: false,
  }
}

function readAscii(view, offset, length) {
  let out = ''
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i))
  }
  return out
}

export function parseWav(buffer) {
  if (!buffer || buffer.byteLength < 44) return null
  const view = new DataView(buffer)
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    return null
  }

  let audioFormat = 1
  let channels = 1
  let sampleRate = 24000
  let byteRate = 48000
  let blockAlign = 2
  let bitsPerSample = 16
  let hasFmt = false
  let data = null

  let offset = 12
  while (offset + 8 <= buffer.byteLength) {
    const id = readAscii(view, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const payloadStart = offset + 8
    const payloadEnd = Math.min(payloadStart + size, buffer.byteLength)

    if (id === 'fmt ' && payloadEnd - payloadStart >= 16) {
      audioFormat = view.getUint16(payloadStart, true)
      channels = view.getUint16(payloadStart + 2, true)
      sampleRate = view.getUint32(payloadStart + 4, true)
      byteRate = view.getUint32(payloadStart + 8, true)
      blockAlign = view.getUint16(payloadStart + 12, true)
      bitsPerSample = view.getUint16(payloadStart + 14, true)
      hasFmt = true
    } else if (id === 'data') {
      data = new Uint8Array(buffer, payloadStart, payloadEnd - payloadStart)
    }

    offset = payloadStart + size + (size % 2)
  }

  if (!hasFmt || !data) return null
  const duration = byteRate > 0 ? data.byteLength / byteRate : undefined
  return { audioFormat, channels, sampleRate, byteRate, blockAlign, bitsPerSample, data, duration }
}

export function resamplePcm16Mono(pcmBytes, fromRate, toRate) {
  if (fromRate === toRate) return pcmBytes
  const inSamples = Math.floor(pcmBytes.byteLength / 2)
  if (inSamples === 0) return pcmBytes
  const inView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength)
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate))
  const out = new Uint8Array(new ArrayBuffer(outSamples * 2))
  const outView = new DataView(out.buffer)
  const ratio = fromRate / toRate

  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const s0 = inView.getInt16(Math.min(idx, inSamples - 1) * 2, true)
    const s1 = inView.getInt16(Math.min(idx + 1, inSamples - 1) * 2, true)
    const sample = Math.round(s0 + (s1 - s0) * frac)
    outView.setInt16(i * 2, Math.max(-32768, Math.min(32767, sample)), true)
  }
  return out
}

export function encodeWav(pcmChunks, sampleRate, channels, bitsPerSample) {
  const blockAlign = (channels * bitsPerSample) / 8
  const byteRate = sampleRate * blockAlign
  const totalPcmBytes = pcmChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)

  const out = new Uint8Array(new ArrayBuffer(44 + totalPcmBytes))
  const view = new DataView(out.buffer)
  const writeAscii = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i))
  }

  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + totalPcmBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(36, 'data')
  view.setUint32(40, totalPcmBytes, true)

  let offset = 44
  for (const chunk of pcmChunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function combineWavBuffers(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('No audio buffers to combine.')
  }
  if (items.length === 1) {
    const parsed = parseWav(items[0].buffer)
    const copy = new Uint8Array(new ArrayBuffer(items[0].buffer.byteLength))
    copy.set(new Uint8Array(items[0].buffer))
    return { bytes: copy, duration: parsed?.duration }
  }

  const parsedList = items.map((item) => parseWav(item.buffer))
  if (parsedList.some((p) => !p || p.audioFormat !== 1)) {
    throw new Error('Could not combine multi-part AI voice audio (unexpected WAV format).')
  }

  const first = parsedList[0]
  const pcmParts = []

  for (let i = 0; i < parsedList.length; i++) {
    const part = parsedList[i]
    if (part.sampleRate !== first.sampleRate && part.channels === 1 && part.bitsPerSample === 16) {
      pcmParts.push(resamplePcm16Mono(part.data, part.sampleRate, first.sampleRate))
    } else if (part.channels !== first.channels || part.bitsPerSample !== first.bitsPerSample) {
      throw new Error('Could not combine AI voice parts with mismatched audio formats.')
    } else {
      pcmParts.push(part.data)
    }

    if (i < parsedList.length - 1) {
      const gapSec = items[i].gapAfterSec ?? CHUNK_GAP_SECONDS
      const gapBytesLen = Math.max(0, Math.round(first.sampleRate * gapSec) * first.blockAlign)
      if (gapBytesLen > 0) {
        pcmParts.push(new Uint8Array(gapBytesLen))
      }
    }
  }

  const bytes = encodeWav(pcmParts, first.sampleRate, first.channels, first.bitsPerSample)
  const totalPcmBytes = bytes.byteLength - 44
  const duration = first.byteRate > 0 ? totalPcmBytes / first.byteRate : undefined
  return { bytes, duration }
}

// ── Upstream GEMINI_WORKER helpers ───────────────────────────────────────────

function formatUpstreamError(status, parsedBody, fallbackText) {
  const attempts = Array.isArray(parsedBody?.attempts) ? parsedBody.attempts : []
  const attemptSummary = attempts
    .map((a) => `${a.model || 'model'}${a.status ? ` (HTTP ${a.status})` : ''}: ${a.error || 'failed'}`)
    .join(' | ')
  const base = typeof parsedBody?.error === 'string' && parsedBody.error.trim()
    ? parsedBody.error.trim()
    : (fallbackText || '').trim().slice(0, 300) || `Gemini speech service returned HTTP ${status}`
  return attemptSummary ? `${base} — ${attemptSummary}` : base
}

async function requestSpeechChunk(env, { text, voice, token, userId, style, model }) {
  const send = async (styleValue) => {
    const res = await env.GEMINI_WORKER.fetch('https://gemini-worker/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Token': token,
      },
      body: JSON.stringify({
        text,
        voice,
        ...(styleValue ? { style: styleValue } : {}),
        ...(model ? { model } : {}),
        ...(userId ? { userId } : {}),
      }),
    })

    if (!res.ok) {
      const raw = await res.text().catch(() => '')
      let parsed = null
      try { parsed = JSON.parse(raw) } catch { /* not JSON */ }
      return {
        ok: false,
        httpStatus: res.status,
        attempts: Array.isArray(parsed?.attempts) ? parsed.attempts : [],
        error: formatUpstreamError(res.status, parsed, raw),
      }
    }

    const arrayBuffer = await res.arrayBuffer()
    if (arrayBuffer.byteLength <= 44) {
      return { ok: false, httpStatus: 502, attempts: [], error: 'No audio data received from gemini-worker /speech.' }
    }

    return {
      ok: true,
      arrayBuffer,
      model: res.headers.get('X-Speech-Model') || null,
      cached: res.headers.get('X-Speech-Cache') === 'hit',
      styleFallback: false,
    }
  }

  const first = await send(style)
  if (first.ok) return first

  // Only gemini-3.8-flash-tts supports speech_metadata style; fallback models return HTTP 400
  // when style is present. Retry once without style if a 400 attempt occurred.
  if (style && first.attempts.some((a) => a.status === 400)) {
    const retry = await send(undefined)
    if (retry.ok) return { ...retry, styleFallback: true }
    return retry
  }

  return first
}

function sanitizeStem(raw, fallback) {
  const safe = String(raw || '')
    .replace(/\.wav$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return safe || fallback
}

// ── Public service functions ─────────────────────────────────────────────────

export async function generateVoiceover(
  env,
  {
    actor,
    text,
    voice = 'Kore',
    wpm,
    paraPauseSec = 1.2,
    punctuationPauses = true,
    fitStartSec,
    fitEndSec,
    style,
    model,
    album = null,
    filename = null,
    displayName = null,
  },
) {
  if (!actor || actor.anonymous) {
    return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  }
  const cleanText = String(text || '').trim()
  if (!cleanText) {
    return fail(ERR.INVALID_INPUT, 'text is required and cannot be empty.')
  }
  if (!AI_VOICES.includes(voice)) {
    return fail(ERR.INVALID_INPUT, `Unsupported voice "${voice}". Choose one of: ${AI_VOICES.join(', ')}.`)
  }
  if (!env.GEMINI_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The GEMINI_WORKER service binding is not configured on this worker.')
  }
  if (!env.PHOTOS_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The PHOTOS_WORKER service binding is not configured on this worker.')
  }

  const token = await apiTokenFor(env, actor)
  if (!token) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      'No Vegvisr API token on your account. Sign in at vegvisr.org once, then try again.',
    )
  }

  const hasFitRange = fitStartSec !== undefined || fitEndSec !== undefined
  let fitPlan = null
  let targetWpm = clampWpm(wpm)
  if (hasFitRange) {
    fitPlan = calculateFitRangePlan(cleanText, Number(fitStartSec), Number(fitEndSec), paraPauseSec)
    if (!fitPlan.valid) {
      return fail(ERR.INVALID_INPUT, fitPlan.warning || 'Invalid fitStartSec/fitEndSec range.')
    }
    targetWpm = fitPlan.targetWpm
  }

  const { segments, usedParagraphSplit } = splitTextIntoSpeechSegments(cleanText, paraPauseSec, MAX_CHUNK_CHARS)
  if (segments.length === 0) {
    return fail(ERR.INVALID_INPUT, 'text produced no speakable segments.')
  }
  if (segments.length > MAX_SEGMENTS) {
    return fail(
      ERR.INVALID_INPUT,
      `Text splits into ${segments.length} chunks, which exceeds the limit of ${MAX_SEGMENTS} chunks per call (~${MAX_SEGMENTS * MAX_CHUNK_CHARS} chars). Split into shorter voiceover clips.`,
    )
  }

  const effectiveStyle = typeof style === 'string' && style.trim()
    ? style.trim()
    : buildSpeechStyle({ wpm: targetWpm, paraPauseSec, punctuationPauses }, !usedParagraphSplit)

  const wavItems = []
  let usedModel = null
  let allCached = true
  let anyCached = false
  let styleFallback = false

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const chunkRes = await requestSpeechChunk(env, {
      text: seg.text,
      voice,
      token,
      userId: actor.userId || undefined,
      style: effectiveStyle,
      model: typeof model === 'string' && model.trim() ? model.trim() : undefined,
    })
    if (!chunkRes.ok) {
      const code = chunkRes.httpStatus === 401
        ? ERR.FORBIDDEN_GRAPH
        : chunkRes.httpStatus === 400
          ? ERR.INVALID_INPUT
          : ERR.INTERNAL_ERROR
      return fail(code, `Voiceover generation failed on chunk ${i + 1}/${segments.length}: ${chunkRes.error}`)
    }
    if (chunkRes.model) usedModel = chunkRes.model
    if (chunkRes.cached) anyCached = true
    else allCached = false
    if (chunkRes.styleFallback) styleFallback = true
    wavItems.push({ buffer: chunkRes.arrayBuffer, gapAfterSec: seg.gapAfterSec })
  }

  let combined
  try {
    combined = combineWavBuffers(wavItems)
  } catch (e) {
    return fail(ERR.INTERNAL_ERROR, e instanceof Error ? e.message : 'Failed to stitch WAV audio chunks.')
  }

  const durationSec = typeof combined.duration === 'number' && Number.isFinite(combined.duration)
    ? Math.round(combined.duration * 100) / 100
    : null

  let suggestedSpeed = 1
  let speedClamped = false
  if (fitPlan && durationSec !== null) {
    const fit = computeAutoFitSpeed(durationSec, fitPlan.windowSec)
    suggestedSpeed = fit.speed
    speedClamped = fit.clamped
  }

  const cleanAlbum = typeof album === 'string' && album.trim() ? album.trim().slice(0, 80) : null
  const targetAlbum = cleanAlbum || albumForActor(actor)
  const stem = sanitizeStem(filename, `ai-voice-${voice.toLowerCase()}-${targetWpm}wpm`)
  const label = typeof displayName === 'string' && displayName.trim()
    ? displayName.trim().slice(0, 120)
    : `Voiceover (${voice}, ${targetWpm} WPM)`

  const uploaded = await uploadImage(env, {
    bytes: combined.bytes,
    actor,
    type: { ext: 'wav', mime: 'audio/wav' },
    album: targetAlbum,
    displayName: label,
    tags: ['voiceover', voice],
    filenamePrefix: stem,
  })
  if (!uploaded.ok) return uploaded

  return {
    ok: true,
    url: uploaded.url,
    album: uploaded.album,
    durationSec,
    bytes: combined.bytes.byteLength,
    voice,
    model: usedModel,
    cached: anyCached,
    allCached,
    styleFallback,
    chunks: segments.length,
    wordCount: countWords(cleanText),
    targetWpm,
    suggestedSpeed,
    speedClamped,
    fitWarning: fitPlan?.warning || null,
  }
}

export async function listVoiceoverVoices(env, { actor }) {
  if (!actor || actor.anonymous) {
    return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  }
  if (!env.GEMINI_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The GEMINI_WORKER service binding is not configured on this worker.')
  }

  const token = await apiTokenFor(env, actor)
  if (!token) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      'No Vegvisr API token on your account. Sign in at vegvisr.org once, then try again.',
    )
  }

  const res = await env.GEMINI_WORKER.fetch('https://gemini-worker/speech/voices', {
    method: 'GET',
    headers: { 'X-API-Token': token },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const code = res.status === 401 ? ERR.FORBIDDEN_GRAPH : ERR.INTERNAL_ERROR
    return fail(code, data.error || `gemini-worker /speech/voices returned HTTP ${res.status}.`)
  }

  return {
    ok: true,
    voices: [...AI_VOICES],
    pacePresets: AI_PACE_PRESETS.map((p) => ({ ...p })),
    paraPauseOptions: [...AI_PARA_PAUSE_OPTIONS],
    ttsModels: Array.isArray(data.tts) ? data.tts : [],
    totalModels: typeof data.total === 'number' ? data.total : 0,
  }
}

export async function listVoiceoverLibrary(env, { actor, voice = null, limit = 50 }) {
  if (!actor || actor.anonymous) {
    return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  }
  if (!env.GEMINI_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The GEMINI_WORKER service binding is not configured on this worker.')
  }

  const token = await apiTokenFor(env, actor)
  if (!token) {
    return fail(
      ERR.FORBIDDEN_GRAPH,
      'No Vegvisr API token on your account. Sign in at vegvisr.org once, then try again.',
    )
  }

  const res = await env.GEMINI_WORKER.fetch('https://gemini-worker/speech/library', {
    method: 'GET',
    headers: { 'X-API-Token': token },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const code = res.status === 401 ? ERR.FORBIDDEN_GRAPH : ERR.INTERNAL_ERROR
    return fail(code, data.error || `gemini-worker /speech/library returned HTTP ${res.status}.`)
  }

  let allItems = Array.isArray(data.items) ? data.items : []
  if (typeof voice === 'string' && voice.trim()) {
    const wanted = voice.trim().toLowerCase()
    allItems = allItems.filter((item) => String(item.voice || '').toLowerCase() === wanted)
  }
  const capped = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50))
  const items = allItems.slice(0, capped).map((item) => ({
    key: item.key || null,
    bytes: typeof item.bytes === 'number' ? item.bytes : 0,
    text: item.text || null,
    voice: item.voice || null,
    styled: Boolean(item.styled),
    model: item.model || null,
    createdAt: item.createdAt || null,
  }))

  return {
    ok: true,
    total: allItems.length,
    count: items.length,
    items,
  }
}
