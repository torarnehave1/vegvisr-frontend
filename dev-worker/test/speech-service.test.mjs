import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AI_VOICES,
  AI_WPM_DEFAULT,
  countWords,
  clampWpm,
  clampParaPause,
  calculateFitRangePlan,
  computeAutoFitSpeed,
  buildSpeechStyle,
  splitTextIntoChunks,
  splitTextIntoSpeechSegments,
  encodeWav,
  parseWav,
  resamplePcm16Mono,
  combineWavBuffers,
  generateVoiceover,
  listVoiceoverVoices,
  listVoiceoverLibrary,
} from '../speech-service.js'

/** Build a valid 16-bit mono PCM WAV ArrayBuffer of the requested duration. */
function makeWav(durationSec, sampleRate = 24000, fillSample = 1000) {
  const numSamples = Math.round(sampleRate * durationSec)
  const pcm = new Uint8Array(numSamples * 2)
  const view = new DataView(pcm.buffer)
  for (let i = 0; i < numSamples; i++) {
    view.setInt16(i * 2, fillSample, true)
  }
  return encodeWav([pcm], sampleRate, 1, 16).buffer
}

function makeFakeDb(token = 'tok-secret-123') {
  return {
    prepare(sql) {
      assert.match(sql, /emailVerificationToken/)
      return {
        bind(email) {
          return {
            async first() {
              if (!token) return null
              return { emailVerificationToken: token, email }
            },
          }
        },
      }
    },
  }
}

const ACTOR = { email: 'torarne@vegvisr.org', userId: 'usr-1', role: 'Superadmin' }

// ── Pure helpers ─────────────────────────────────────────────────────────────

test('countWords, clampWpm, and clampParaPause enforce VidoCut bounds', () => {
  assert.equal(countWords('  Hello   world\nfrom VidoCut  '), 4)
  assert.equal(countWords('   '), 0)
  assert.equal(clampWpm(undefined), AI_WPM_DEFAULT)
  assert.equal(clampWpm(10), 40)
  assert.equal(clampWpm(500), 240)
  assert.equal(clampWpm(142.6), 143)
  assert.equal(clampParaPause(undefined), 1.2)
  assert.equal(clampParaPause(-2), 0)
  assert.equal(clampParaPause(9), 5)
  assert.equal(clampParaPause(1.66), 1.7)
})

test('buildSpeechStyle adapts across WPM bands, punctuation, and paragraph cue', () => {
  const slow = buildSpeechStyle({ wpm: 75, punctuationPauses: true, paraPauseSec: 1.5 }, true)
  assert.match(slow, /slowly and deliberately at around 75 words per minute/i)
  assert.match(slow, /Pause gently and naturally/)
  assert.match(slow, /1.5-second breath pause between paragraphs/)

  const brisk = buildSpeechStyle({ wpm: 170, punctuationPauses: false, paraPauseSec: 1.2 }, false)
  assert.match(brisk, /brisk, energetic, crisp pace of around 170 words per minute/i)
  assert.match(brisk, /brief and continuous/)
  assert.doesNotMatch(brisk, /between paragraphs/)
})

test('calculateFitRangePlan computes targetWpm and warns when pace is extreme', () => {
  const script = Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ')
  const good = calculateFitRangePlan(script, 10, 30, 1.2)
  assert.equal(good.valid, true)
  assert.equal(good.windowSec, 20)
  assert.equal(good.targetWpm, 135)
  assert.equal(good.warning, null)

  const tooFast = calculateFitRangePlan(script, 0, 5, 0)
  assert.equal(tooFast.valid, true)
  assert.equal(tooFast.targetWpm, 240)
  assert.match(tooFast.warning, /Trim text or widen/)

  const invalid = calculateFitRangePlan(script, 10, 10, 1.2)
  assert.equal(invalid.valid, false)
})

test('computeAutoFitSpeed clamps playback multiplier to 0.5x–2.0x', () => {
  assert.deepEqual(computeAutoFitSpeed(12, 10), { speed: 1.2, clamped: false, fittedDurationSec: 10 })
  assert.equal(computeAutoFitSpeed(30, 10).speed, 2)
  assert.equal(computeAutoFitSpeed(30, 10).clamped, true)
  assert.equal(computeAutoFitSpeed(2, 10).speed, 0.5)
  assert.equal(computeAutoFitSpeed(2, 10).clamped, true)
})

test('splitTextIntoChunks and splitTextIntoSpeechSegments split paragraphs and long sentences', () => {
  const segRes = splitTextIntoSpeechSegments('First paragraph.\n\nSecond paragraph.', 1.6, 1800)
  assert.equal(segRes.usedParagraphSplit, true)
  assert.equal(segRes.segments.length, 2)
  assert.equal(segRes.segments[0].gapAfterSec, 1.6)
  assert.equal(segRes.segments[1].gapAfterSec, 0)

  const longChunks = splitTextIntoChunks('Sentence one. Sentence two. Sentence three.', 26)
  assert.ok(longChunks.length >= 2)
  assert.ok(longChunks.every((c) => c.length <= 26))
})

test('combineWavBuffers stitches multiple WAVs with silence gap and resamples differing sample rates', () => {
  const wav1 = makeWav(1.0, 24000, 1200)
  const wav2 = makeWav(0.5, 16000, -1200)

  const combined = combineWavBuffers([
    { buffer: wav1, gapAfterSec: 0.5 },
    { buffer: wav2, gapAfterSec: 0 },
  ])
  const parsed = parseWav(combined.bytes.buffer)
  assert.ok(parsed)
  assert.equal(parsed.sampleRate, 24000)
  assert.equal(parsed.channels, 1)
  assert.equal(parsed.bitsPerSample, 16)
  // 1.0s + 0.5s silence + 0.5s resampled = 2.0s
  assert.ok(Math.abs(combined.duration - 2.0) < 0.01, `expected ~2.0s, got ${combined.duration}`)

  // Verify resamplePcm16Mono preserves length ratio
  const resampled = resamplePcm16Mono(new Uint8Array(16000 * 2), 16000, 24000)
  assert.equal(resampled.byteLength, 24000 * 2)

  // Invalid WAV throws
  assert.throws(() => combineWavBuffers([
    { buffer: new ArrayBuffer(64) },
    { buffer: new ArrayBuffer(64) },
  ]), /unexpected WAV format/i)
})

// ── End-to-end service flows ─────────────────────────────────────────────────

test('generateVoiceover calls GEMINI_WORKER /speech and uploads stitched WAV to PHOTOS_WORKER', async () => {
  const geminiCalls = []
  const photoCalls = []

  const env = {
    vegvisr_org: makeFakeDb('secret-token-xyz'),
    GEMINI_WORKER: {
      async fetch(url, init) {
        geminiCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
        return new Response(makeWav(1.5, 24000), {
          status: 200,
          headers: {
            'Content-Type': 'audio/wav',
            'X-Speech-Model': 'gemini-3.8-flash-tts',
            'X-Speech-Cache': 'miss',
          },
        })
      },
    },
    PHOTOS_WORKER: {
      async fetch(url, init) {
        const form = init.body
        photoCalls.push({
          url,
          token: init.headers['X-API-Token'],
          album: form.get('album'),
          filename: form.get('filename'),
          file: form.get('file'),
        })
        return new Response(JSON.stringify({
          urls: ['https://vegvisr.imgix.net/voiceover-1.wav'],
          album: form.get('album'),
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    },
  }

  const res = await generateVoiceover(env, {
    actor: ACTOR,
    text: 'Welcome to VEGR.AI.\n\nLet us explore the graph.',
    voice: 'Charon',
    fitStartSec: 0,
    fitEndSec: 5,
    paraPauseSec: 1.0,
    album: 'voiceovers',
    filename: 'intro-charon',
  })

  assert.equal(res.ok, true)
  assert.equal(res.voice, 'Charon')
  assert.equal(res.chunks, 2)
  assert.equal(res.album, 'voiceovers')
  assert.equal(res.url, 'https://vegvisr.imgix.net/voiceover-1.wav')
  // 1.5s + 1.0s pause + 1.5s = 4.0s; target window 5.0s -> suggestedSpeed = 0.8
  assert.equal(res.durationSec, 4)
  assert.equal(res.suggestedSpeed, 0.8)
  assert.equal(res.model, 'gemini-3.8-flash-tts')
  assert.equal(res.cached, false)

  assert.equal(geminiCalls.length, 2)
  assert.equal(geminiCalls[0].headers['X-API-Token'], 'secret-token-xyz')
  assert.equal(geminiCalls[0].body.voice, 'Charon')
  assert.equal(geminiCalls[0].body.userId, 'usr-1')
  assert.ok(geminiCalls[0].body.style.includes('words per minute'))

  assert.equal(photoCalls.length, 1)
  assert.equal(photoCalls[0].token, 'secret-token-xyz')
  assert.equal(photoCalls[0].album, 'voiceovers')
  assert.match(photoCalls[0].filename, /^intro-charon-/)
  assert.equal(photoCalls[0].file.type, 'audio/wav')
})

test('generateVoiceover retries without style when fallback model rejects speech_metadata with 400', async () => {
  const seenStyles = []
  const env = {
    vegvisr_org: makeFakeDb('tok-1'),
    GEMINI_WORKER: {
      async fetch(_url, init) {
        const body = JSON.parse(init.body)
        seenStyles.push(body.style ?? null)
        if (body.style) {
          return new Response(JSON.stringify({
            error: 'No TTS model succeeded',
            attempts: [{ model: 'gemini-2.5-pro-preview-tts', status: 400, error: 'speech_metadata unsupported' }],
          }), { status: 502, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response(makeWav(1.0), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav', 'X-Speech-Model': 'gemini-2.5-pro-preview-tts', 'X-Speech-Cache': 'hit' },
        })
      },
    },
    PHOTOS_WORKER: {
      async fetch(_url, init) {
        return new Response(JSON.stringify({ urls: ['https://cdn.example/a.wav'], album: init.body.get('album') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    },
  }

  const res = await generateVoiceover(env, { actor: ACTOR, text: 'Fallback test.', voice: 'Puck' })
  assert.equal(res.ok, true)
  assert.equal(res.styleFallback, true)
  assert.equal(res.allCached, true)
  assert.equal(res.album, 'mcp-torarne')
  assert.equal(seenStyles.length, 2)
  assert.ok(seenStyles[0])
  assert.equal(seenStyles[1], null)
})

test('generateVoiceover validates inputs, bindings, token, and chunk limit cleanly', async () => {
  const baseEnv = {
    vegvisr_org: makeFakeDb('tok-1'),
    GEMINI_WORKER: { async fetch() { return new Response(makeWav(0.5), { status: 200 }) } },
    PHOTOS_WORKER: { async fetch() { return new Response(JSON.stringify({ urls: ['https://x/a.wav'] }), { status: 200 }) } },
  }

  const anon = await generateVoiceover(baseEnv, { actor: { anonymous: true }, text: 'Hi' })
  assert.equal(anon.ok, false)
  assert.equal(anon.code, 'UNAUTHENTICATED')

  const empty = await generateVoiceover(baseEnv, { actor: ACTOR, text: '   ' })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'INVALID_INPUT')

  const badVoice = await generateVoiceover(baseEnv, { actor: ACTOR, text: 'Hi', voice: 'InvalidVoice' })
  assert.equal(badVoice.ok, false)
  assert.equal(badVoice.code, 'INVALID_INPUT')

  const noBinding = await generateVoiceover({ ...baseEnv, GEMINI_WORKER: null }, { actor: ACTOR, text: 'Hi' })
  assert.equal(noBinding.ok, false)
  assert.match(noBinding.message, /GEMINI_WORKER/)

  const noToken = await generateVoiceover({ ...baseEnv, vegvisr_org: makeFakeDb(null) }, { actor: ACTOR, text: 'Hi' })
  assert.equal(noToken.ok, false)
  assert.equal(noToken.code, 'FORBIDDEN_GRAPH')

  const tooLong = await generateVoiceover(baseEnv, { actor: ACTOR, text: 'word '.repeat(3000) })
  assert.equal(tooLong.ok, false)
  assert.equal(tooLong.code, 'INVALID_INPUT')
  assert.match(tooLong.message, /exceeds the limit of 6 chunks/)
})

test('listVoiceoverVoices and listVoiceoverLibrary forward caller token and filter cleanly', async () => {
  const env = {
    vegvisr_org: makeFakeDb('tok-lib'),
    GEMINI_WORKER: {
      async fetch(url, init) {
        assert.equal(init.headers['X-API-Token'], 'tok-lib')
        if (url.endsWith('/speech/voices')) {
          return new Response(JSON.stringify({
            tts: ['models/gemini-3.8-flash-tts', 'models/gemini-2.5-pro-preview-tts'],
            total: 42,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url.endsWith('/speech/library')) {
          return new Response(JSON.stringify({
            count: 3,
            items: [
              { key: 'a.wav', bytes: 1000, text: 'Hello', voice: 'Charon', styled: true, model: 'gemini-3.8-flash-tts', createdAt: '2026-12-23T10:00:00Z' },
              { key: 'b.wav', bytes: 2000, text: 'World', voice: 'Kore', styled: false, model: 'gemini-3.8-flash-tts', createdAt: '2026-12-23T11:00:00Z' },
              { key: 'c.wav', bytes: 3000, text: 'Again', voice: 'Charon', styled: true, model: 'gemini-3.8-flash-tts', createdAt: '2026-12-23T12:00:00Z' },
            ],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response('not found', { status: 404 })
      },
    },
  }

  const voicesRes = await listVoiceoverVoices(env, { actor: ACTOR })
  assert.equal(voicesRes.ok, true)
  assert.deepEqual(voicesRes.voices, AI_VOICES)
  assert.equal(voicesRes.ttsModels.length, 2)
  assert.equal(voicesRes.totalModels, 42)

  const libRes = await listVoiceoverLibrary(env, { actor: ACTOR, voice: 'Charon', limit: 1 })
  assert.equal(libRes.ok, true)
  assert.equal(libRes.total, 2)
  assert.equal(libRes.count, 1)
  assert.equal(libRes.items[0].key, 'a.wav')
})
