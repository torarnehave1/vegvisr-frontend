import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { sniffMediaBytes, importWhatsAppMediaToAlbum } from '../images-service.js'
import { registerWorkerTools } from '../mcp/tools.js'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0])
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
const MOV = new Uint8Array([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20])
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81])

describe('sniffMediaBytes', () => {
  test('detects supported image and video formats from magic bytes', () => {
    assert.deepEqual(sniffMediaBytes(JPEG), { ext: 'jpg', mime: 'image/jpeg', kind: 'image' })
    assert.deepEqual(sniffMediaBytes(PNG), { ext: 'png', mime: 'image/png', kind: 'image' })
    assert.deepEqual(sniffMediaBytes(WEBP), { ext: 'webp', mime: 'image/webp', kind: 'image' })
    assert.deepEqual(sniffMediaBytes(GIF), { ext: 'gif', mime: 'image/gif', kind: 'image' })
    assert.deepEqual(sniffMediaBytes(MP4), { ext: 'mp4', mime: 'video/mp4', kind: 'video' })
    assert.deepEqual(sniffMediaBytes(MOV), { ext: 'mov', mime: 'video/quicktime', kind: 'video' })
    assert.deepEqual(sniffMediaBytes(WEBM), { ext: 'webm', mime: 'video/webm', kind: 'video' })
  })

  test('rejects unknown or short byte buffers', () => {
    assert.equal(sniffMediaBytes(new Uint8Array([1, 2, 3])), null)
    assert.equal(sniffMediaBytes(new Uint8Array(16).fill(0x41)), null)
  })
})

function makeMockEnv({ bridgeResponses = {}, uploadResponse = null } = {}) {
  const uploads = []
  return {
    uploads,
    vegvisr_org: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return { emailVerificationToken: 'tok-test-123' }
              },
            }
          },
        }
      },
    },
    PHOTOS_WORKER: {
      async fetch(url, init) {
        const form = init.body
        const file = form.get('file')
        uploads.push({
          url,
          token: init.headers['X-API-Token'],
          album: form.get('album'),
          filename: form.get('filename'),
          displayName: form.get('displayName'),
          tags: form.get('tags'),
          fileName: file?.name,
          fileType: file?.type,
          fileSize: file?.size,
        })
        const ext = String(file?.name || 'file.jpg').split('.').pop()
        const body = uploadResponse || {
          urls: [`https://vegvisr.imgix.net/${form.get('filename')}.${ext}`],
          album: form.get('album'),
        }
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    },
    USER_KEYS_WORKER: {
      async fetch(url, init) {
        const u = new URL(url)
        const key = `${init?.method || 'GET'} ${u.pathname}`
        const hit = bridgeResponses[key]
        if (!hit) return new Response(JSON.stringify({ error: `No mock for ${key}` }), { status: 404 })
        return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { 'Content-Type': 'application/json' } })
      },
    },
  }
}

describe('importWhatsAppMediaToAlbum & WhatsApp MCP media tools', () => {
  test('importWhatsAppMediaToAlbum uploads image and video to Photos album with metadata', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('.mp4')) return new Response(MP4, { status: 200 })
      return new Response(JPEG, { status: 200 })
    }
    try {
      const env = makeMockEnv()
      const actor = { email: 'torarnehave@gmail.com', userId: 'u1', isSuperadmin: true }

      const img = await importWhatsAppMediaToAlbum(env, {
        actor,
        url: 'https://whatsapp-bridge.vegvisr.org/media/IMG1.jpg',
        album: 'WhatsApp',
        displayName: '2026-12-21 WhatsApp Hale',
        tags: ['WhatsApp', 'image'],
      })
      assert.equal(img.ok, true)
      assert.equal(img.kind, 'image')
      assert.equal(img.album, 'WhatsApp')
      assert.match(img.url, /^https:\/\/vegvisr\.imgix\.net\/whatsapp-\d+\.jpg$/)
      assert.equal(env.uploads[0].album, 'WhatsApp')
      assert.equal(env.uploads[0].displayName, '2026-12-21 WhatsApp Hale')
      assert.deepEqual(JSON.parse(env.uploads[0].tags), ['WhatsApp', 'image'])

      const vid = await importWhatsAppMediaToAlbum(env, {
        actor,
        url: 'https://whatsapp-bridge.vegvisr.org/media/VID1.mp4',
        album: 'WhatsApp',
        displayName: '2026-12-21 Video',
        tags: ['WhatsApp', 'video'],
      })
      assert.equal(vid.ok, true)
      assert.equal(vid.kind, 'video')
      assert.match(vid.url, /^https:\/\/vegvisr\.imgix\.net\/whatsapp-\d+\.mp4$/)
      assert.equal(env.uploads[1].fileType, 'video/mp4')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('list_whatsapp_messages includes image markdown and video playback links', async () => {
    const tools = new Map()
    const env = makeMockEnv({
      bridgeResponses: {
        'GET /whatsapp/messages': {
          body: {
            total: 3,
            messages: [
              {
                id: 'IMG_1',
                chat: '211372587618403@lid',
                fromMe: false,
                pushName: 'Hale Taşlı Have',
                text: 'Se på dette',
                type: 'imageMessage',
                image: { file: 'IMG_1.jpg', url: 'https://whatsapp-bridge.vegvisr.org/media/IMG_1.jpg?exp=999&sig=abc' },
                timestamp: '2026-12-21T15:21:01.000Z',
              },
              {
                id: 'VID_1',
                chat: '211372587618403@lid',
                fromMe: false,
                pushName: 'Hale Taşlı Have',
                text: '',
                type: 'videoMessage',
                video: { seconds: 14, file: 'VID_1.mp4', url: 'https://whatsapp-bridge.vegvisr.org/media/VID_1.mp4?exp=999&sig=def' },
                timestamp: '2026-12-21T15:22:01.000Z',
              },
              {
                id: 'OLD_IMG',
                chat: '211372587618403@lid',
                fromMe: false,
                pushName: 'Hale Taşlı Have',
                text: '',
                type: 'imageMessage',
                image: { file: null },
                timestamp: '2026-12-21T15:00:00.000Z',
              },
            ],
          },
        },
      },
    })
    const ctx = {
      env,
      auth: { scope: ['graph:read', 'graph:write'], clientId: 'test' },
      props: { userId: 'u1', email: 'torarnehave@gmail.com', role: 'Superadmin' },
    }
    registerWorkerTools({ registerTool: (name, cfg, handler) => tools.set(name, { cfg, handler }) }, () => ctx, { tools: [] })

    const res = await tools.get('list_whatsapp_messages').handler({ chat: '211372587618403@lid' })
    const text = res.content[0].text
    assert.match(text, /!\[Bilde fra Hale Taşlı Have\]\(https:\/\/whatsapp-bridge\.vegvisr\.org\/media\/IMG_1\.jpg\?exp=999&sig=abc\)/)
    assert.match(text, /\[▶ Se video 0:14\]\(https:\/\/whatsapp-bridge\.vegvisr\.org\/media\/VID_1\.mp4\?exp=999&sig=def\)/)
    assert.match(text, /\(image not saved\)/)
  })

  test('whatsapp_media_to_album saves image to WhatsApp album and refuses audio with helpful message', async () => {
    const origFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JPEG, { status: 200 })
    try {
      const tools = new Map()
      let mode = 'image'
      const env = makeMockEnv()
      env.USER_KEYS_WORKER = {
        async fetch() {
          return new Response(
            JSON.stringify({
              kind: mode,
              url: 'https://whatsapp-bridge.vegvisr.org/media/IMG_1.jpg?exp=999&sig=abc',
              fileName: mode === 'audio' ? 'AUD_1.ogg' : 'IMG_1.jpg',
              sender: 'Hale Taşlı Have',
              timestamp: '2026-12-21T15:21:01.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        },
      }
      const ctx = {
        env,
        auth: { scope: ['graph:read', 'graph:write'], clientId: 'test' },
        props: { userId: 'u1', email: 'torarnehave@gmail.com', role: 'Superadmin' },
      }
      registerWorkerTools({ registerTool: (name, cfg, handler) => tools.set(name, { cfg, handler }) }, () => ctx, { tools: [] })

      const saved = await tools.get('whatsapp_media_to_album').handler({ messageId: 'IMG_1' })
      assert.equal(saved.isError, undefined)
      assert.equal(saved.structuredContent.album, 'WhatsApp')
      assert.equal(saved.structuredContent.kind, 'image')
      assert.match(saved.content[0].text, /!\[2026-12-21 WhatsApp Hale Taşlı Have IMG_1\]\(https:\/\/vegvisr\.imgix\.net\/whatsapp-\d+\.jpg\)/)

      mode = 'audio'
      const audioRes = await tools.get('whatsapp_media_to_album').handler({ messageId: 'AUD_1' })
      assert.equal(audioRes.isError, true)
      assert.match(audioRes.content[0].text, /whatsapp_audio_to_portfolio/)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
