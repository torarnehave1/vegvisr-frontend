import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { execFile } from 'node:child_process'
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import qrcode from 'qrcode-terminal'

const PORT = Number(process.env.PORT || 8787)

// Baileys sometimes throws from background work (e.g. a decrypt retry request answered with
// "bad-request"). Unhandled, that kills the whole bridge and every request in flight gets a 502.
// Log it and keep running; the socket reconnects by itself if the connection really closed.
process.on('unhandledRejection', (reason) => {
  console.error(`${new Date().toISOString()} Unhandled rejection (bridge keeps running):`, reason?.message || reason)
})
process.on('uncaughtException', (err) => {
  console.error(`${new Date().toISOString()} Uncaught exception (bridge keeps running):`, err?.stack || err)
})
const HOST = process.env.HOST || '127.0.0.1'
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth')
const MESSAGES_FILE = path.resolve(process.env.MESSAGES_FILE || './messages.json')
const CONTACTS_FILE = path.resolve(process.env.CONTACTS_FILE || './contacts.json')
const LIDMAP_FILE = path.resolve(process.env.LIDMAP_FILE || './lid-map.json')
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || './media')
const MEDIA_LINK_TTL_SEC = Number(process.env.MEDIA_LINK_TTL_SEC || 900)
const MAX_MESSAGES = Number(process.env.MAX_MESSAGES || 5000)

// Require an API key on all endpoints except /health.
// If WHATSAPP_BRIDGE_KEY is not set, generate one and save it to .env so restarts keep the same key.
let BRIDGE_KEY = (process.env.WHATSAPP_BRIDGE_KEY || '').trim()
if (!BRIDGE_KEY) {
  const envFile = path.resolve('.env')
  if (fs.existsSync(envFile)) {
    const match = fs.readFileSync(envFile, 'utf8').match(/^WHATSAPP_BRIDGE_KEY=(.+)$/m)
    if (match) BRIDGE_KEY = match[1].trim()
  }
  if (!BRIDGE_KEY) {
    BRIDGE_KEY = crypto.randomBytes(24).toString('hex')
    fs.appendFileSync(envFile, `\nWHATSAPP_BRIDGE_KEY=${BRIDGE_KEY}\n`, { mode: 0o600 })
    console.log(`Generated WHATSAPP_BRIDGE_KEY and saved to ${envFile}`)
  }
}

let sock = null
let status = 'starting'
let selfJid = null
let latestQr = null
const messages = loadMessages()
const contacts = loadContacts()

// Phone number (digits) -> WhatsApp LID (e.g. 4797253788 -> 122390059213007@lid). WhatsApp hides
// some numbers from onWhatsApp(); the mapping is learned from incoming messages (sender_pn),
// chats.phoneNumberShare and successful lookups, and kept on disk.
const lidMap = (() => {
  try {
    if (fs.existsSync(LIDMAP_FILE)) return JSON.parse(fs.readFileSync(LIDMAP_FILE, 'utf8')) || {}
  } catch (err) {
    console.warn('Could not load lid-map.json:', err.message)
  }
  return {}
})()

function rememberLid(pnOrJid, lid) {
  const digits = String(pnOrJid || '').split('@')[0].split(':')[0].replace(/[^\d]/g, '')
  if (!digits || !lid || !String(lid).endsWith('@lid')) return
  if (lidMap[digits] === lid) return
  lidMap[digits] = lid
  try {
    fs.writeFileSync(LIDMAP_FILE, JSON.stringify(lidMap, null, 2))
  } catch (err) {
    console.warn('Could not save lid-map.json:', err.message)
  }
}

const NOISE_TYPES = new Set([
  'protocolMessage',
  'messageContextInfo',
  'senderKeyDistributionMessage',
  'reactionMessage',
  'encReactionMessage',
  'keepInChatMessage',
])

function loadContacts() {
  try {
    if (fs.existsSync(CONTACTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed
    }
  } catch (err) {
    console.warn('Could not load contacts.json:', err.message)
  }
  return {}
}

function saveContacts() {
  try {
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify(contacts, null, 2))
  } catch (err) {
    console.warn('Could not save contacts.json:', err.message)
  }
}

function upsertContact(c) {
  const id = c?.id
  if (!id) return false
  const prev = contacts[id] || { id }
  const name = c.name || c.notify || c.verifiedName || c.subject || prev.name || null
  const phone = c.phoneNumber || prev.phone || (id.endsWith('@s.whatsapp.net') ? id.split('@')[0] : null)
  const changed = name !== prev.name || phone !== prev.phone
  contacts[id] = { id, name, phone }
  return changed
}

function isVisibleMessage(m) {
  if (!m) return false
  if (m.text && m.text.trim()) return true
  return !NOISE_TYPES.has(m.type)
}

function loadMessages() {
  try {
    if (fs.existsSync(MESSAGES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'))
      if (Array.isArray(parsed)) return parsed
    }
  } catch (err) {
    console.warn('Could not load messages.json:', err.message)
  }
  return []
}

function saveMessages() {
  try {
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(messages.slice(-MAX_MESSAGES), null, 2))
  } catch (err) {
    console.warn('Could not save messages.json:', err.message)
  }
}

function unwrapMessage(m) {
  let msg = m?.message
  for (let i = 0; i < 4 && msg; i++) {
    if (msg.ephemeralMessage?.message) msg = msg.ephemeralMessage.message
    else if (msg.viewOnceMessage?.message) msg = msg.viewOnceMessage.message
    else if (msg.viewOnceMessageV2?.message) msg = msg.viewOnceMessageV2.message
    else if (msg.viewOnceMessageV2Extension?.message) msg = msg.viewOnceMessageV2Extension.message
    else if (msg.documentWithCaptionMessage?.message) msg = msg.documentWithCaptionMessage.message
    else break
  }
  return msg || null
}

function extractText(msg) {
  const m = unwrapMessage(msg)
  if (!m) return ''
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  )
}

function normalizeJid(input) {
  const raw = String(input || '').trim()
  if (!raw) return ''
  if (raw.includes('@')) return raw
  const digits = raw.replace(/[^\d]/g, '')
  if (!digits) return ''
  return `${digits}@s.whatsapp.net`
}

function recordMessage(m) {
  const text = extractText(m)
  const chat = m.key?.remoteJid || ''
  if (!chat || !m.key?.id) return
  if (messages.some((x) => x.id === m.key.id)) return
  const media = mediaPartOf(m)
  const rawMsg = unwrapMessage(m) || m.message || {}
  const fallbackType = Object.keys(rawMsg).find((k) => k !== 'messageContextInfo') || Object.keys(rawMsg)[0] || 'unknown'
  const type = media ? `${media.kind}Message` : fallbackType
  const extra = {}
  if (media?.kind === 'audio') {
    extra.audio = { seconds: media.part.seconds || null, mimetype: media.part.mimetype || null, ptt: Boolean(media.part.ptt), file: null }
  } else if (media?.kind === 'image') {
    extra.image = { mimetype: media.part.mimetype || null, width: media.part.width || null, height: media.part.height || null, file: null }
  } else if (media?.kind === 'video') {
    extra.video = {
      seconds: media.part.seconds || null,
      mimetype: media.part.mimetype || null,
      width: media.part.width || null,
      height: media.part.height || null,
      gifPlayback: Boolean(media.part.gifPlayback),
      file: null,
    }
  }
  messages.push({
    id: m.key.id,
    chat,
    fromMe: Boolean(m.key.fromMe),
    sender: m.key.fromMe ? (selfJid || 'me') : (m.key.participant || chat),
    pushName: m.pushName || null,
    text,
    type,
    ...extra,
    timestamp: m.messageTimestamp
      ? new Date(Number(m.messageTimestamp) * 1000).toISOString()
      : new Date().toISOString(),
  })
  if (messages.length > MAX_MESSAGES) {
    messages.splice(0, messages.length - MAX_MESSAGES)
  }
}

// The audio, image, or video part of a message (including document attachments with matching MIME).
function audioPartOf(m) {
  const msg = unwrapMessage(m)
  if (!msg) return null
  if (msg.audioMessage) return msg.audioMessage
  const doc = msg.documentMessage
  if (doc && String(doc.mimetype || '').startsWith('audio/')) return doc
  return null
}

function imagePartOf(m) {
  const msg = unwrapMessage(m)
  if (!msg) return null
  if (msg.imageMessage) return msg.imageMessage
  const doc = msg.documentMessage
  if (doc && String(doc.mimetype || '').startsWith('image/')) return doc
  return null
}

function videoPartOf(m) {
  const msg = unwrapMessage(m)
  if (!msg) return null
  if (msg.videoMessage) return msg.videoMessage
  const doc = msg.documentMessage
  if (doc && String(doc.mimetype || '').startsWith('video/')) return doc
  return null
}

function mediaPartOf(m) {
  const audio = audioPartOf(m)
  if (audio) return { kind: 'audio', part: audio }
  const image = imagePartOf(m)
  if (image) return { kind: 'image', part: image }
  const video = videoPartOf(m)
  if (video) return { kind: 'video', part: video }
  return null
}

const MEDIA_MIME_BY_EXT = {
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  webm: 'audio/webm',
  flac: 'audio/flac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  '3gp': 'video/3gpp',
}

function extFor(mimetype, kind = 'audio') {
  const t = String(mimetype || '').split(';')[0].trim().toLowerCase()
  const map = {
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a',
    'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/flac': 'flac',
    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/3gpp': '3gp',
  }
  if (map[t]) return map[t]
  if (kind === 'image') return 'jpg'
  if (kind === 'video') return 'mp4'
  return 'ogg'
}

const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_BYTES || 100 * 1024 * 1024)

// Download audio, images, and videos right away (WhatsApp media links expire) and keep them under ./media.
async function saveMedia(m) {
  const media = mediaPartOf(m)
  if (!media || !m.key?.id) return
  const { kind, part } = media
  const declaredLen = Number(part.fileLength || 0)
  if (declaredLen > MAX_MEDIA_BYTES) {
    console.warn(`${new Date().toISOString()} Skipping ${kind} ${m.key.id}: ${declaredLen} bytes exceeds ${MAX_MEDIA_BYTES}`)
    return
  }
  try {
    const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage })
    if (!buf?.length || buf.length > MAX_MEDIA_BYTES) {
      console.warn(`${new Date().toISOString()} Skipping ${kind} ${m.key.id}: downloaded size ${buf?.length || 0} invalid`)
      return
    }
    fs.mkdirSync(MEDIA_DIR, { recursive: true })
    const safeId = String(m.key.id).replace(/[^A-Za-z0-9_-]/g, '')
    const file = `${safeId}.${extFor(part.mimetype, kind)}`
    fs.writeFileSync(path.join(MEDIA_DIR, file), buf)
    const entry = messages.find((x) => x.id === m.key.id)
    if (entry) {
      entry[kind] = { ...(entry[kind] || {}), file, bytes: buf.length }
      saveMessages()
    }
    console.log(`${new Date().toISOString()} Saved ${kind} ${file} (${buf.length} bytes)`)
  } catch (e) {
    console.error(`${new Date().toISOString()} Could not download ${kind} ${m.key.id}:`, e?.message || e)
  }
}

function signMedia(file, exp) {
  return crypto.createHmac('sha256', BRIDGE_KEY).update(`${file}.${exp}`).digest('hex')
}

const FFMPEG = process.env.FFMPEG || '/opt/homebrew/bin/ffmpeg'
const FFPROBE = process.env.FFPROBE || '/opt/homebrew/bin/ffprobe'
const MAX_VOICE_BYTES = 80 * 1024 * 1024

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().split('\n').slice(-2).join(' ')))
      resolve(String(stdout))
    })
  })
}

// Download an audio file and turn it into a WhatsApp voice note (OGG/Opus, mono, 48 kHz), so it
// shows with the microphone and waveform like one recorded in the app.
async function voiceNoteFromUrl(audioUrl) {
  const res = await fetch(audioUrl, { redirect: 'follow' })
  if (!res.ok) throw new Error(`download answered HTTP ${res.status}`)
  const len = Number(res.headers.get('content-length') || 0)
  if (len > MAX_VOICE_BYTES) throw new Error('the file is larger than 80 MB')
  const input = Buffer.from(await res.arrayBuffer())
  if (!input.length) throw new Error('the file is empty')
  if (input.length > MAX_VOICE_BYTES) throw new Error('the file is larger than 80 MB')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-voice-'))
  const inFile = path.join(tmp, 'in')
  const outFile = path.join(tmp, 'out.ogg')
  try {
    fs.writeFileSync(inFile, input)
    await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inFile, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', outFile])
    const dur = Number((await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', outFile])).trim())
    return { audio: fs.readFileSync(outFile), mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: Number.isFinite(dur) ? Math.round(dur) : undefined }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function startWhatsApp() {
  fs.mkdirSync(AUTH_DIR, { recursive: true })
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr) {
      latestQr = qr
      status = 'qr_pending'
      console.log(`\nOpen http://${HOST}:${PORT}/qr in your browser for a crisp QR code (auto-updates).\n`)
      qrcode.generate(qr, { small: true })
    }
    if (connection === 'open') {
      latestQr = null
      status = 'connected'
      selfJid = sock.user?.id || null
      console.log(`WhatsApp connected as ${selfJid}`)
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      status = 'disconnected'
      const shouldReconnect = code !== DisconnectReason.loggedOut
      console.log(`WhatsApp connection closed (code=${code}, reconnect=${shouldReconnect})`)
      if (shouldReconnect) {
        setTimeout(() => {
          startWhatsApp().catch((e) => console.error('Reconnect error:', e))
        }, 3000)
      } else {
        console.log('Logged out. Delete ./auth and restart to link again.')
      }
    }
  })

  sock.ev.on('contacts.upsert', (list) => {
    let changed = false
    for (const c of list || []) if (upsertContact(c)) changed = true
    if (changed) saveContacts()
  })

  sock.ev.on('contacts.update', (list) => {
    let changed = false
    for (const c of list || []) if (upsertContact(c)) changed = true
    if (changed) saveContacts()
  })

  sock.ev.on('chats.upsert', (list) => {
    let changed = false
    for (const c of list || []) if (upsertContact(c)) changed = true
    if (changed) saveContacts()
  })

  sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => rememberLid(jid, lid))

  sock.ev.on('messages.upsert', ({ messages: incoming }) => {
    let added = false
    let cChanged = false
    for (const m of incoming || []) {
      const rj = m.key?.remoteJid || ''
      if (rj.endsWith('@lid') && m.key?.senderPn) rememberLid(m.key.senderPn, rj)
      if (m.key?.participant?.endsWith?.('@lid') && m.key?.participantPn) rememberLid(m.key.participantPn, m.key.participant)
      if (m.key?.remoteJid && m.pushName && !m.key.fromMe) {
        if (upsertContact({ id: m.key.remoteJid, notify: m.pushName })) cChanged = true
      }
      const before = messages.length
      recordMessage(m)
      if (messages.length > before) added = true
      if (mediaPartOf(m)) saveMedia(m)
    }
    if (added) saveMessages()
    if (cChanged) saveContacts()
  })

  sock.ev.on('messaging-history.set', ({ messages: history, contacts: histContacts, chats: histChats }) => {
    let added = false
    let cChanged = false
    for (const c of histContacts || []) if (upsertContact(c)) cChanged = true
    for (const c of histChats || []) if (upsertContact(c)) cChanged = true
    for (const m of history || []) {
      const before = messages.length
      recordMessage(m)
      if (messages.length > before) added = true
    }
    if (added) saveMessages()
    if (cChanged) saveContacts()
  })
}

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Bridge-Key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  })
  res.end(JSON.stringify(data))
}

function authorized(req) {
  const auth = req.headers.authorization || ''
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const headerKey = String(req.headers['x-bridge-key'] || '').trim()
  const provided = bearer || headerKey
  if (!provided || !BRIDGE_KEY) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(BRIDGE_KEY)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) {
        req.destroy()
        reject(new Error('Body too large'))
      }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const started = Date.now()
  res.on('finish', () => {
    console.log(`${new Date().toISOString()} ${req.method} ${(req.url || '').split('?')[0]} -> ${res.statusCode} (${Date.now() - started} ms)`)
  })
  if (req.method === 'OPTIONS') return sendJson(res, 204, {})
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

  if (url.pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      status,
      selfJid,
      hasQr: Boolean(latestQr),
      storedMessages: messages.length,
    })
  }

  // Signed, short-lived media download (no bearer): /media/<file>?exp=<unix>&sig=<hmac>.
  // Serves audio, images, and videos with inline disposition and HTTP Range support for smooth playback.
  const mediaMatch = url.pathname.match(/^\/media\/([A-Za-z0-9_-]+\.(ogg|mp3|m4a|wav|webm|flac|jpg|jpeg|png|webp|gif|mp4|m4v|mov|3gp))$/i)
  if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const file = mediaMatch[1]
    const ext = mediaMatch[2].toLowerCase()
    const exp = Number(url.searchParams.get('exp') || 0)
    const sig = String(url.searchParams.get('sig') || '')
    const good = signMedia(file, exp)
    if (!exp || exp < Math.floor(Date.now() / 1000) || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) {
      return sendJson(res, 403, { error: 'Link expired or invalid' })
    }
    const full = path.join(MEDIA_DIR, file)
    if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'Media file not found' })
    const size = fs.statSync(full).size
    let contentType = MEDIA_MIME_BY_EXT[ext] || 'application/octet-stream'
    if (ext === 'webm') {
      const entry = messages.find((x) => x.video?.file === file)
      if (entry) contentType = 'video/webm'
    }
    const commonHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'private, max-age=3600',
      'Content-Disposition': `inline; filename="${file}"`,
    }
    const range = req.headers.range
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${size}` })
        return res.end()
      }
      let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
      let end = m[2] && m[1] ? Number(m[2]) : size - 1
      if (start >= size || start > end || end < 0) {
        res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${size}` })
        return res.end()
      }
      end = Math.min(end, size - 1)
      res.writeHead(206, {
        ...commonHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': end - start + 1,
      })
      if (req.method === 'HEAD') return res.end()
      return fs.createReadStream(full, { start, end }).pipe(res)
    }
    res.writeHead(200, { ...commonHeaders, 'Content-Length': size })
    if (req.method === 'HEAD') return res.end()
    return fs.createReadStream(full).pipe(res)
  }

  if (url.pathname === '/qr' && req.method === 'GET') {
    let body = ''
    if (status === 'connected') {
      body = `<h1>Connected</h1><p>WhatsApp is linked as <code>${selfJid || ''}</code>.</p>`
    } else if (!latestQr) {
      body = `<h1>Waiting for QR code…</h1><p>Status: <code>${status}</code>. This page refreshes automatically.</p><meta http-equiv="refresh" content="2">`
    } else {
      const svg = await QRCode.toString(latestQr, { type: 'svg', margin: 4, width: 360 })
      body = `<h1>Scan with WhatsApp</h1><p>WhatsApp → Linked Devices → Link a Device</p><div style="display:inline-block;background:#fff;padding:12px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.12)">${svg}</div><p style="color:#666">Auto-refreshes every 3 seconds.</p><meta http-equiv="refresh" content="3">`
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>WhatsApp QR</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;background:#f5f5f5">${body}</body></html>`)
  }

  if (!authorized(req)) {
    return sendJson(res, 401, { error: 'Unauthorized: provide Authorization: Bearer <WHATSAPP_BRIDGE_KEY>' })
  }

  // POST /media-link { messageId } -> a signed path to the saved audio, image, or video of that message.
  if (url.pathname === '/media-link' && req.method === 'POST') {
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      return sendJson(res, 400, { error: e.message })
    }
    const entry = messages.find((x) => x.id === String(body.messageId || ''))
    if (!entry) return sendJson(res, 404, { error: 'No message with that id' })
    const kind =
      entry.audio || entry.type === 'audioMessage'
        ? 'audio'
        : entry.image || entry.type === 'imageMessage'
          ? 'image'
          : entry.video || entry.type === 'videoMessage'
            ? 'video'
            : null
    if (!kind) return sendJson(res, 400, { error: 'That message has no audio, image, or video' })
    const media = entry[kind]
    if (!media?.file || !fs.existsSync(path.join(MEDIA_DIR, media.file))) {
      return sendJson(res, 404, { error: `The ${kind} of this message was not saved (it arrived before ${kind} saving was turned on, or the download failed). Forward it again.` })
    }
    const exp = Math.floor(Date.now() / 1000) + MEDIA_LINK_TTL_SEC
    const file = media.file
    return sendJson(res, 200, {
      kind,
      path: `/media/${file}?exp=${exp}&sig=${signMedia(file, exp)}`,
      fileName: file,
      mimetype: media.mimetype || null,
      seconds: media.seconds ?? null,
      width: media.width ?? null,
      height: media.height ?? null,
      bytes: media.bytes || null,
      caption: entry.text || '',
      chat: entry.chat,
      sender: entry.pushName || entry.sender,
      timestamp: entry.timestamp,
      expiresAt: new Date(exp * 1000).toISOString(),
    })
  }

  if (url.pathname === '/lookup' && req.method === 'GET') {
    if (status !== 'connected' || !sock) return sendJson(res, 503, { error: `WhatsApp is not connected (status: ${status})` })
    const digits = String(url.searchParams.get('phone') || '').replace(/[^\d]/g, '')
    if (!digits) return sendJson(res, 400, { error: 'phone is required' })
    try {
      const result = await sock.onWhatsApp(digits)
      return sendJson(res, 200, { phone: digits, result: result || [] })
    } catch (e) {
      return sendJson(res, 500, { error: `Lookup failed: ${e.message}` })
    }
  }

  if (url.pathname === '/contacts' && req.method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500)
    const query = (url.searchParams.get('q') || '').trim().toLowerCase()
    let list = Object.values(contacts)
    if (query) {
      list = list.filter(
        (c) =>
          (c.name || '').toLowerCase().includes(query) ||
          (c.phone || '').toLowerCase().includes(query) ||
          (c.id || '').toLowerCase().includes(query),
      )
    }
    list.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id))
    return sendJson(res, 200, { contacts: list.slice(0, limit), total: list.length })
  }

  if (url.pathname === '/chats' && req.method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 30), 200)
    const byChat = new Map()
    for (const m of messages) {
      if (!isVisibleMessage(m)) continue
      const prev = byChat.get(m.chat)
      const contactName = contacts[m.chat]?.name || null
      if (!prev || m.timestamp > prev.lastTimestamp) {
        byChat.set(m.chat, {
          chat: m.chat,
          name: contactName || m.pushName || prev?.name || null,
          lastText: m.text || `[${m.type}]`,
          lastTimestamp: m.timestamp,
          count: (prev?.count || 0) + 1,
        })
      } else {
        prev.count += 1
        if (!prev.name && (contactName || m.pushName)) prev.name = contactName || m.pushName
      }
    }
    const chats = [...byChat.values()]
      .sort((a, b) => (b.lastTimestamp || '').localeCompare(a.lastTimestamp || ''))
      .slice(0, limit)
    return sendJson(res, 200, { chats })
  }

  if (url.pathname === '/messages' && req.method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 30), 200)
    const chatParam = url.searchParams.get('chat')
    const query = (url.searchParams.get('q') || '').trim().toLowerCase()

    let filtered = messages.filter(isVisibleMessage)
    if (chatParam) {
      const raw = String(chatParam).trim()
      const targets = new Set([normalizeJid(raw)])
      if (!raw.endsWith('@g.us')) {
        const digits = raw.split('@')[0].split(':')[0].replace(/[^\d]/g, '')
        if (digits) {
          if (lidMap[digits]) targets.add(lidMap[digits])
          if (digits.length === 8) {
            targets.add(`47${digits}@s.whatsapp.net`)
            if (lidMap[`47${digits}`]) targets.add(lidMap[`47${digits}`])
          }
        }
      }
      filtered = filtered.filter((m) => targets.has(m.chat))
    }
    if (query) {
      filtered = filtered.filter((m) => (m.text || '').toLowerCase().includes(query))
    }
    // Saved audio, images, and videos get a signed path (24 h), so the chat can render them directly.
    const playExp = Math.floor(Date.now() / 1000) + Number(process.env.PLAY_LINK_TTL_SEC || 86400)
    const withPlay = (m) => {
      let out = m
      for (const k of ['audio', 'image', 'video']) {
        const f = out[k]?.file
        if (f && fs.existsSync(path.join(MEDIA_DIR, f))) {
          out = { ...out, [k]: { ...out[k], path: `/media/${f}?exp=${playExp}&sig=${signMedia(f, playExp)}` } }
        }
      }
      return out
    }
    return sendJson(res, 200, {
      messages: filtered.slice(-limit).reverse().map(withPlay),
      total: filtered.length,
    })
  }

  if (url.pathname === '/send' && req.method === 'POST') {
    if (status !== 'connected' || !sock) {
      return sendJson(res, 503, { error: `WhatsApp is not connected (status: ${status})` })
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      return sendJson(res, 400, { error: e.message })
    }
    const rawTo = String(body.to || '').trim()
    let to = normalizeJid(rawTo)
    const text = String(body.text || '').trim()
    const audioUrl = String(body.audioUrl || '').trim()
    if (!to || (!text && !audioUrl)) {
      return sendJson(res, 400, { error: '"to" (phone or JID) and either "text" or "audioUrl" are required' })
    }
    if (audioUrl && !/^https:\/\/\S+$/i.test(audioUrl)) {
      return sendJson(res, 400, { error: 'audioUrl must be an https URL' })
    }
    // Resolve plain phone numbers (e.g. +4747339259) via WhatsApp lookup. A number that is not on
    // WhatsApp gets a clear 404 instead of Baileys' "bad-request".
    if (!rawTo.includes('@')) {
      const digits = rawTo.replace(/[^\d]/g, '')
      if (lidMap[digits]) {
        to = lidMap[digits]
      } else {
        let resLookup
        try {
          resLookup = await sock.onWhatsApp(digits)
        } catch (lookupErr) {
          return sendJson(res, 500, { error: `Could not check ${rawTo} on WhatsApp: ${lookupErr.message}` })
        }
        const hit = resLookup?.[0]
        if (!hit?.exists) {
          return sendJson(res, 404, {
            error: `WhatsApp did not return an ID for ${rawTo}. The number may not be on WhatsApp, or WhatsApp hides it until it has messaged you. If you have a chat with it, use the chat ID from list_whatsapp_chats (ends in @lid). Nothing was sent.`,
            to: rawTo,
          })
        }
        if (hit.lid) rememberLid(digits, hit.lid)
        to = hit.lid || hit.jid
      }
    }
    let content = { text }
    if (audioUrl) {
      try {
        content = await voiceNoteFromUrl(audioUrl)
      } catch (e) {
        console.error(`Voice note from ${audioUrl.split('?')[0]} failed:`, e?.message || e)
        return sendJson(res, 400, { error: `Could not prepare the audio: ${e.message}. Nothing was sent.` })
      }
    }
    try {
      const sent = await sock.sendMessage(to, content)
      if (sent) {
        recordMessage(sent)
        saveMessages()
      }
      return sendJson(res, 200, {
        ok: true,
        id: sent?.key?.id || null,
        to,
        ...(audioUrl ? { voiceNote: true, seconds: content.seconds } : {}),
      })
    } catch (e) {
      console.error(`Send to ${to} failed:`, e?.stack || e)
      // 500, not 502: Cloudflare replaces an origin 502 body with its own "error code: 502" page.
      return sendJson(res, 500, { error: `Send failed: ${e.message}`, to })
    }
  }

  return sendJson(res, 404, { error: 'Not found' })
})

server.listen(PORT, HOST, () => {
  console.log(`WhatsApp bridge listening on http://${HOST}:${PORT}`)
  startWhatsApp().catch((e) => console.error('Failed to start WhatsApp socket:', e))
})
