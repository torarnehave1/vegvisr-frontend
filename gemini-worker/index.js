// Gemini Worker - Google Gemini API Integration
// Converts OpenAI-style chat payloads into Gemini generateContent requests

import {
  toGeminiTools, toGeminiToolConfig, functionCallParts, functionResponsePart,
  textFromParts, toolCallsFromParts,
} from './chat-tools.js'

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_IMAGE_MODEL = 'gemini-2.5-flash-image'
const GEMINI_API_ROOT = 'https://generativelanguage.googleapis.com'
const GEMINI_API_VERSIONS = ['v1beta', 'v1']
const IMAGEN_MODEL_CANDIDATES = [
  'imagen-3.0-generate-002',
  'imagen-3.0-generate-001',
  'imagen-3.0-fast-generate-001'
]
const DEFAULT_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }
]

/**
 * ENCRYPTION/DECRYPTION UTILITIES
 */
async function decryptApiKey(encryptedBase64, masterKey) {
  const encoder = new TextEncoder()
  const combined = Uint8Array.from(atob(encryptedBase64), c => c.charCodeAt(0))

  const iv = combined.slice(0, 12)
  const encrypted = combined.slice(12)

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(masterKey),
    { name: 'PBKDF2' },
    false,
    ['deriveBits', 'deriveKey']
  )

  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: encoder.encode('vegvisr-user-api-keys'),
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )

  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted)
  return new TextDecoder().decode(decrypted)
}

async function getUserApiKey(env, userId, provider) {
  if (!userId || !env.DB || !env.ENCRYPTION_MASTER_KEY) return null

  try {
    const result = await env.DB.prepare(`
      SELECT encrypted_key FROM user_api_keys
      WHERE user_id = ?1 AND provider = ?2 AND enabled = 1
    `).bind(userId, provider).first()

    if (!result?.encrypted_key) {
      return null
    }

    const plaintextApiKey = await decryptApiKey(result.encrypted_key, env.ENCRYPTION_MASTER_KEY)

    await env.DB.prepare(`
      UPDATE user_api_keys SET last_used = CURRENT_TIMESTAMP
      WHERE user_id = ?1 AND provider = ?2
    `).bind(userId, provider).run()

    return plaintextApiKey
  } catch (error) {
    console.error(`Failed to get user API key: ${error.message}`)
    return null
  }
}

// userOnly (2026-12-02): vegr.ai's chat sends X-Require-User-Key: 1 — access there follows the user's
// own key (or one an administrator gave them), so the platform key must never pay for it.
async function getGeminiApiKeyForUser(env, userId, { userOnly = false } = {}) {
  const providers = ['google', 'gemini']
  for (const provider of providers) {
    const key = await getUserApiKey(env, userId, provider)
    if (key) return key
  }
  if (userOnly) return null
  return env.GOOGLE_GEMINI_API_KEY || env.GEMINI_API_KEY || null
}

function resolveUserId(rawUserId, env) {
  const cleaned = typeof rawUserId === 'string' ? rawUserId.trim() : rawUserId
  const placeholderIds = new Set(['system', 'anonymous', 'anon', 'guest', 'null', 'undefined'])
  const cleanedLower = typeof cleaned === 'string' ? cleaned.toLowerCase() : ''
  if (cleanedLower && placeholderIds.has(cleanedLower)) {
    return env?.DEFAULT_USER_ID || null
  }
  if (cleaned) {
    return cleaned
  }
  if (env?.DEFAULT_USER_ID) {
    return env.DEFAULT_USER_ID
  }
  return null
}

async function fetchAvailableImagenPredictModels(geminiKey) {
  const available = []

  for (const version of GEMINI_API_VERSIONS) {
    try {
      const response = await fetch(`${GEMINI_API_ROOT}/${version}/models?key=${geminiKey}`)
      if (!response.ok) continue

      const payload = await response.json()
      const models = payload?.models || []

      for (const model of models) {
        const fullName = model?.name || ''
        const shortName = fullName.replace(/^models\//, '')
        const methods = model?.supportedGenerationMethods || []
        const supportsPredict = methods.includes('predict')
        const isImagen = shortName.toLowerCase().includes('imagen')

        if (isImagen && supportsPredict) {
          available.push({ version, name: shortName })
        }
      }
    } catch (error) {
      console.warn(`Failed listing Gemini models for ${version}:`, error?.message || error)
    }
  }

  return available
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const pathname = url.pathname

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-role, X-API-Token, x-user-email, X-Email'
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders })
    }

    try {
      if (pathname === '/health' && request.method === 'GET') {
        return new Response(JSON.stringify({
          status: 'healthy',
          worker: env.WORKER_NAME || 'gemini-worker',
          timestamp: new Date().toISOString()
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      if ((pathname === '/api/docs' || pathname === '/openapi.json') && request.method === 'GET') {
        return handleApiDocs(corsHeaders)
      }

      if (pathname === '/models' && request.method === 'GET') {
        return handleModels(corsHeaders)
      }

      if (pathname === '/image-models' && request.method === 'GET') {
        return handleImageModels(corsHeaders)
      }

      if (pathname === '/chat' && request.method === 'POST') {
        return await handleChat(request, env, corsHeaders)
      }

      if (pathname === '/images' && request.method === 'POST') {
        return await handleImageGeneration(request, env, corsHeaders)
      }

      // POST /live-config — Return Gemini API key for Live API (WebSocket) connections
      if (pathname === '/speech' && request.method === 'POST') {
        return await handleSpeech(request, env, corsHeaders)
      }

      if (pathname === '/speech/library' && request.method === 'GET') {
        return await handleSpeechLibrary(request, env, corsHeaders)
      }

      if (pathname === '/speech/library' && request.method === 'DELETE') {
        return await handleSpeechPrune(request, env, corsHeaders)
      }

      if (pathname === '/speech/clip' && (request.method === 'GET' || request.method === 'PUT')) {
        return await handleSpeechClip(request, env, corsHeaders)
      }

      if (pathname === '/speech/voices' && request.method === 'GET') {
        return await handleSpeechModels(request, env, corsHeaders)
      }

      if (pathname === '/live-config' && request.method === 'POST') {
        try {
          const body = await request.json().catch(() => ({}))
          const resolvedUserId = resolveUserId(body.userId, env)
          const geminiKey = await getGeminiApiKeyForUser(env, resolvedUserId)

          if (!geminiKey) {
            return new Response(JSON.stringify({ error: 'No Gemini API key configured' }), {
              status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            })
          }

          return new Response(JSON.stringify({
            apiKey: geminiKey,
            model: 'gemini-2.5-flash-native-audio-preview-09-2025'
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          })
        } catch (error) {
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          })
        }
      }

      // Gated /v1 routes (first client: khalle.vegvisr.org). Every one needs X-API-Token.
      if (pathname.startsWith('/v1/')) {
        return await handleV1(request, env, corsHeaders, url)
      }

      if (pathname.match(/^\/gemini-(?:[\w.-]+)$/) && request.method === 'POST') {
        const model = pathname.substring(1)
        return await handleModelEndpoint(request, env, corsHeaders, model)
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    } catch (error) {
      console.error('Gemini worker error:', error)
      return new Response(JSON.stringify({
        error: error.message,
        stack: error.stack
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }
  }
}

async function handleChat(request, env, corsHeaders) {
  try {
    const body = await request.json()
    return await processGeminiChat(body, env, corsHeaders)
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
}

async function handleModelEndpoint(request, env, corsHeaders, modelName) {
  try {
    const body = await request.json()
    body.model = modelName
    return await processGeminiChat(body, env, corsHeaders)
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
}

async function processGeminiChat(body, env, corsHeaders) {
  const {
    messages,
    model = 'gemini-2.5-flash',
    temperature = 0.7,
    top_p = 0.95,
    top_k,
    max_tokens,
    max_completion_tokens,
    stream = false,
    userId,
    safetySettings,
    generationConfig = {},
    tools,        // OpenAI-format function tools (chat-tools.js)
    tool_choice
  } = body || {}

  if (!Array.isArray(messages) || messages.length === 0) {
    return new Response(JSON.stringify({ error: 'messages array is required' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  if (stream) {
    return new Response(JSON.stringify({ error: 'Streaming responses are not supported yet.' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const resolvedUserId = resolveUserId(userId, env)
  if (!resolvedUserId) {
    return new Response(JSON.stringify({
      error: 'userId is required to retrieve your Gemini API key and no DEFAULT_USER_ID fallback is configured'
    }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const userOnly = request.headers.get('X-Require-User-Key') === '1'
  const geminiKey = await getGeminiApiKeyForUser(env, resolvedUserId, { userOnly })

  if (!geminiKey) {
    return new Response(JSON.stringify({
      error: 'Google Gemini API key not configured for this user. Please add a Gemini/Google key.'
    }), {
      status: userOnly ? 403 : 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const { contents, systemInstruction } = convertMessagesForGemini(messages)
  if (!contents.length) {
    return new Response(JSON.stringify({ error: 'At least one non-system message is required.' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const maxOutputTokens = max_completion_tokens ?? max_tokens ?? generationConfig.maxOutputTokens ?? 4096
  const requestBody = {
    contents,
    generationConfig: {
      temperature,
      topK: top_k ?? generationConfig.topK ?? 32,
      topP: top_p ?? generationConfig.topP ?? 0.95,
      maxOutputTokens: Math.min(maxOutputTokens, 32768),
      ...generationConfig
    },
    safetySettings: safetySettings || DEFAULT_SAFETY_SETTINGS
  }

  if (systemInstruction) {
    requestBody.systemInstruction = systemInstruction
  }

  // Function calling: declared only when the caller sent tools, so a plain chat is unchanged.
  const geminiTools = tool_choice === 'none' ? null : toGeminiTools(tools)
  if (geminiTools) {
    requestBody.tools = geminiTools
    const toolConfig = toGeminiToolConfig(tool_choice)
    if (toolConfig) requestBody.toolConfig = toolConfig
  }

  const geminiResponse = await fetch(`${GEMINI_API_BASE}/models/${model}:generateContent?key=${geminiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  })

  const result = await geminiResponse.json()

  if (!geminiResponse.ok) {
    return new Response(JSON.stringify({ error: result.error || result }), {
      status: geminiResponse.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const formatted = mapGeminiResponseToOpenAI(model, result)
  return new Response(JSON.stringify(formatted), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}

async function handleImageGeneration(request, env, corsHeaders) {
  try {
    const body = await request.json()
    const {
      userId,
      prompt,
      model = DEFAULT_IMAGE_MODEL,
      response_format = 'b64_json',
      n = 1,
      temperature = 0.8,
      safetySettings,
      generationConfig = {}
    } = body || {}

    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return new Response(JSON.stringify({ error: 'prompt is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    if (n !== 1) {
      return new Response(JSON.stringify({ error: 'Only n=1 is supported for Gemini image generation.' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const resolvedUserId = resolveUserId(userId, env)
    if (!resolvedUserId) {
      return new Response(JSON.stringify({
        error: 'userId is required to retrieve your Gemini API key and no DEFAULT_USER_ID fallback is configured'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const geminiKey = await getGeminiApiKeyForUser(env, resolvedUserId)
    if (!geminiKey) {
      return new Response(JSON.stringify({
        error: 'Google Gemini API key not configured for this user. Please add a Gemini/Google key.'
      }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // ── Imagen uses predict endpoint; model IDs/methods vary by key + API version ──
    if (model.startsWith('imagen-') || IMAGEN_MODEL_CANDIDATES.includes(model)) {
      const aspectRatio = generationConfig.aspectRatio || '16:9'
      const preferredModels = [model, ...IMAGEN_MODEL_CANDIDATES].filter((value, index, list) => value && list.indexOf(value) === index)
      const availableImagen = await fetchAvailableImagenPredictModels(geminiKey)
      const selected = preferredModels
        .map((candidate) => availableImagen.find((entry) => entry.name === candidate))
        .find(Boolean) || availableImagen[0]

      if (!selected) {
        return new Response(JSON.stringify({
          error: 'No Imagen model with predict support is available for this API key.',
          requested_model: model,
          tried_models: preferredModels,
          hint: 'Use /models on gemini-worker to inspect currently available image models for this key.'
        }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const imagenBody = {
        instances: [{ prompt: prompt.trim() }],
        parameters: {
          sampleCount: 1,
          aspectRatio,
          safetyFilterLevel: 'block_some',
          personGeneration: 'allow_adult'
        }
      }

      const imagenResponse = await fetch(
        `${GEMINI_API_ROOT}/${selected.version}/models/${selected.name}:predict?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(imagenBody)
        }
      )

      const imagenResult = await imagenResponse.json()
      if (!imagenResponse.ok) {
        return new Response(JSON.stringify({ error: imagenResult.error || imagenResult }), {
          status: imagenResponse.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const prediction = imagenResult?.predictions?.[0]
      if (!prediction?.bytesBase64Encoded) {
        return new Response(JSON.stringify({
          error: 'Imagen 3 response did not include image data.',
          details: JSON.stringify(imagenResult)
        }), {
          status: 502,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const mimeType = prediction.mimeType || 'image/png'
      const b64 = prediction.bytesBase64Encoded
      const payload = {
        created: Math.floor(Date.now() / 1000),
        model: selected.name,
        data: [{
          b64_json: b64,
          mime_type: mimeType,
          ...(response_format === 'url' ? { url: `data:${mimeType};base64,${b64}` } : {})
        }],
        text: null
      }
      return new Response(JSON.stringify(payload), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // ── Gemini generateContent image models (flash-image, etc.) ──
    const requestBody = {
      contents: [{ role: 'user', parts: [{ text: prompt.trim() }] }],
      generationConfig: {
        temperature,
        responseModalities: ['TEXT', 'IMAGE'],
        ...generationConfig
      },
      safetySettings: safetySettings || DEFAULT_SAFETY_SETTINGS
    }

    const geminiResponse = await fetch(`${GEMINI_API_BASE}/models/${model}:generateContent?key=${geminiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    })

    const result = await geminiResponse.json()
    if (!geminiResponse.ok) {
      return new Response(JSON.stringify({ error: result.error || result }), {
        status: geminiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const parts = result?.candidates?.[0]?.content?.parts || []
    const imageParts = parts.filter((part) => {
      const mimeType = part?.inlineData?.mimeType || ''
      return Boolean(part?.inlineData?.data) && mimeType.toLowerCase().startsWith('image/')
    })
    const textParts = parts.map((part) => part?.text).filter(Boolean)

    if (!imageParts.length) {
      return new Response(JSON.stringify({
        error: 'Gemini response did not include image data.',
        details: textParts.join('\n') || null
      }), {
        status: 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const firstImage = imageParts[0]
    const mimeType = firstImage.inlineData.mimeType || 'image/png'
    const b64 = firstImage.inlineData.data
    const dataUrl = `data:${mimeType};base64,${b64}`

    const payload = {
      created: Math.floor(Date.now() / 1000),
      model,
      data: [{
        b64_json: b64,
        mime_type: mimeType,
        ...(response_format === 'url' ? { url: dataUrl } : {})
      }],
      text: textParts.join('\n') || null
    }

    return new Response(JSON.stringify(payload), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
}

function convertMessagesForGemini(messages) {
  const contents = []
  let systemInstruction = null
  // Which function each tool-call id named: an OpenAI tool message carries only the id.
  const callNames = new Map()
  // Results of one step's calls go back as ONE user turn, one functionResponse part per call.
  let pendingResponses = []
  const flushResponses = () => {
    if (pendingResponses.length) contents.push({ role: 'user', parts: pendingResponses })
    pendingResponses = []
  }

  for (const message of messages) {
    if (!message || !message.role) continue

    if (message.role === 'tool') {
      pendingResponses.push(functionResponsePart(message, callNames))
      continue
    }
    flushResponses()

    if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      const parts = [...normalizeGeminiParts(message.content), ...functionCallParts(message.tool_calls, callNames)]
      if (parts.length) contents.push({ role: 'model', parts })
      continue
    }

    if (message.role === 'system') {
      const parts = normalizeGeminiParts(message.content)
      if (parts.length) {
        systemInstruction = { role: 'system', parts }
      }
      continue
    }

    const role = message.role === 'assistant' ? 'model' : 'user'
    const parts = normalizeGeminiParts(message.content)
    if (!parts.length) continue

    contents.push({ role, parts })
  }
  flushResponses()

  return { contents, systemInstruction }
}

function normalizeGeminiParts(content) {
  if (content === undefined || content === null) return []

  if (typeof content === 'string') {
    return [{ text: content }]
  }

  if (Array.isArray(content)) {
    const parts = content
      .map(convertPartObject)
      .filter(Boolean)
    return parts.length ? parts : []
  }

  if (typeof content === 'object') {
    const converted = convertPartObject(content)
    return converted ? [converted] : []
  }

  return [{ text: String(content) }]
}

function convertPartObject(part) {
  if (!part) return null

  if (typeof part === 'string') {
    return { text: part }
  }

  if (part.text) {
    return { text: part.text }
  }

  if (part.type === 'text' && part.text) {
    return { text: part.text }
  }

  if (part.type === 'image' && part.source?.data) {
    return {
      inlineData: {
        data: part.source.data,
        mimeType: part.source.media_type || 'image/png'
      }
    }
  }

  if (part.type === 'image_url' && part.image_url?.url) {
    return { text: `[Image: ${part.image_url.url}]` }
  }

  if (part.type === 'tool_result' && typeof part.content === 'string') {
    return { text: part.content }
  }

  if (typeof part === 'object') {
    const serialized = JSON.stringify(part)
    return serialized ? { text: serialized } : null
  }

  return null
}

function mapGeminiResponseToOpenAI(model, result) {
  const candidate = result.candidates?.[0]
  const parts = candidate?.content?.parts || []
  const text = textFromParts(parts)
  const toolCalls = toolCallsFromParts(parts)
  const finishReason = toolCalls.length ? 'tool_calls' : (candidate?.finishReason?.toLowerCase() || 'stop')
  const usage = result.usageMetadata || {}

  return {
    id: result.responseId || `gemini-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        finish_reason: finishReason
      }
    ],
    usage: {
      prompt_tokens: usage.promptTokenCount ?? null,
      completion_tokens: usage.candidatesTokenCount ?? usage.totalTokenCount ?? null,
      total_tokens: usage.totalTokenCount ?? null
    }
  }
}

function handleModels(corsHeaders) {
  const models = {
    chat: [
      {
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        context_length: 1048576,
        max_output_tokens: 65536,
        features: ['chat', 'code', 'multimodal', 'vision', 'thinking'],
        description: 'Latest mid-size multimodal model (June 2025) with 1M token context and fast responses'
      },
      {
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        context_length: 1048576,
        max_output_tokens: 65536,
        features: ['advanced reasoning', 'multimodal', 'vision', 'thinking'],
        description: 'Stable flagship reasoning model released June 2025'
      },
      {
        id: 'gemini-2.0-flash-exp',
        name: 'Gemini 2.0 Flash Experimental',
        context_length: 1048576,
        max_output_tokens: 8192,
        features: ['experimental', 'fast iterative testing'],
        description: 'Experimental Flash variant for early feature access'
      },
      {
        id: 'gemini-1.5-pro',
        name: 'Gemini 1.5 Pro (Legacy)',
        context_length: 2000000,
        max_output_tokens: 32768,
        features: ['chat', 'code', 'multimodal', 'vision'],
        description: 'Legacy reasoning model retained for backward compatibility'
      },
      {
        id: 'gemini-1.5-flash',
        name: 'Gemini 1.5 Flash (Legacy)',
        context_length: 1000000,
        max_output_tokens: 16384,
        features: ['fast responses', 'multimodal'],
        description: 'Legacy speed-focused model retained for compatibility'
      }
    ],
    image: [
      {
        id: DEFAULT_IMAGE_MODEL,
        name: 'Gemini 2.5 Flash Image',
        max_images: 1,
        features: ['text-to-image', 'inline image output'],
        description: 'Gemini native image generation via generateContent responseModalities=[TEXT, IMAGE]'
      },
      {
        id: 'imagen-3.0-generate-002',
        name: 'Imagen 3 (auto-resolved)',
        max_images: 1,
        features: ['text-to-image', 'high-resolution', 'predict endpoint'],
        description: 'Attempts requested Imagen model first, then auto-falls back to any available Imagen predict-capable model for the current key.'
      }
    ]
  }

  return new Response(JSON.stringify({
    models,
    count: { chat: models.chat.length, image: models.image.length, total: models.chat.length + models.image.length }
  }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}

function handleImageModels(corsHeaders) {
  const models = [
    {
      id: DEFAULT_IMAGE_MODEL,
      name: 'Gemini 2.5 Flash Image',
      max_images: 1,
      response_formats: ['b64_json', 'url'],
      features: ['text-to-image', 'inline image output']
    },
    {
      id: 'imagen-3.0-generate-002',
      name: 'Imagen 3 (auto-resolved)',
      max_images: 1,
      response_formats: ['b64_json', 'url'],
      features: ['text-to-image', 'high-resolution', 'predict endpoint', 'auto model/version fallback'],
      generationConfig: {
        aspectRatio: ['1:1', '4:3', '3:4', '16:9', '9:16'],
        default: '16:9'
      }
    }
  ]

  return new Response(JSON.stringify({ models, count: models.length }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}

function handleApiDocs(corsHeaders) {
  const spec = {
    openapi: '3.0.0',
    info: {
      title: 'Gemini Worker API',
      version: '1.0.0',
      description: 'Google Gemini wrapper that accepts OpenAI-style payloads.'
    },
    servers: [{ url: 'https://gemini.vegvisr.org', description: 'Production' }],
    paths: {
      '/health': {
        get: {
          summary: 'Health check',
          description: 'Returns worker health status and timestamp.',
          responses: { 200: { description: 'Worker health status' } }
        }
      },
      '/v1/session': {
        get: {
          summary: 'Who is calling (gated)',
          description: 'Requires X-API-Token (config.emailVerificationToken). Returns { email, role }, or 401.',
          responses: { 200: { description: '{ email, role }' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/generate': {
        post: {
          summary: 'Raw generateContent (gated)',
          description: 'Requires X-API-Token. Body is the Gemini REST models/{model}:generateContent body plus "model". Uses the caller\'s own Gemini key, else the default key. Returns Google\'s raw JSON and status; errors as { error }.',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { model: { type: 'string' }, contents: { type: 'array' }, systemInstruction: { type: 'object' }, generationConfig: { type: 'object' }, safetySettings: { type: 'array' } }, required: ['model', 'contents'] } } } },
          responses: { 200: { description: 'Gemini generateContent response' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/interactions': {
        post: {
          summary: 'Create an interaction, e.g. video generation (gated)',
          description: 'Requires X-API-Token. Body is forwarded unchanged to POST v1beta/interactions (model, input, response_format, background, store, stream). Returns Google\'s raw interaction JSON; video is in steps[].content[] with type "video".',
          responses: { 200: { description: 'Interaction' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/interactions/{id}': {
        get: {
          summary: 'Get an interaction (gated)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Interaction' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/fetch-image': {
        get: {
          summary: 'Fetch a remote image (gated)',
          description: 'Requires X-API-Token. Fetches an http(s) URL and returns its bytes when the Content-Type is image/* and the size is at most 20 MB (415 / 413 otherwise).',
          parameters: [{ name: 'url', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Image bytes' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/stories': {
        get: {
          summary: "Get the caller's saved Khalle stories (gated)",
          description: 'Requires X-API-Token. Returns { history: [...] | null, boards?: [...], updatedAt: number } from R2 (bucket khalle-stories, per user).',
          responses: { 200: { description: 'Story list' }, 401: { description: 'Missing or invalid token' } }
        },
        put: {
          summary: "Replace the caller's story list (gated)",
          description: 'Requires X-API-Token. Body { history: [], boards?: [], updatedAt: number }, at most 5 MB. Without boards, the stored boards are kept. Clip bytes are not in the list; they go to /v1/stories/files/{name}. The replaced list is kept as history-backups/<ms>.json. Refused with 409 when an empty list would replace saved scenes, or when updatedAt is older than the stored one.',
          responses: { 200: { description: '{ ok, updatedAt }' }, 400: { description: 'Bad body' }, 409: { description: 'Refused: empty list over saved scenes, or older than stored' }, 413: { description: 'Too large' } }
        }
      },
      '/v1/stories/files': {
        get: {
          summary: "List the caller's stored clip and image files (gated)",
          description: 'Requires X-API-Token. Returns { files: [{ name, size }] }.',
          responses: { 200: { description: 'File list' }, 401: { description: 'Missing or invalid token' } }
        }
      },
      '/v1/stories/files/{name}': {
        get: {
          summary: 'Download one stored file (gated)',
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string', pattern: '^[\\w.-]{1,160}$' } }],
          responses: { 200: { description: 'File bytes' }, 404: { description: 'Not found' } }
        },
        put: {
          summary: 'Store one file (gated)',
          description: 'Requires X-API-Token. Raw body, Content-Type video/* or image/*, at most 95 MB (415 / 413 otherwise).',
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '{ ok, size }' } }
        },
        delete: {
          summary: 'Move one stored file to the trash (gated)',
          description: 'Never a permanent delete: the file moves to trash/<ms>-<name> under the caller, outside files/.',
          parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: '{ ok, trashed }' }, 500: { description: 'Could not be moved to the trash; the file was kept' } }
        }
      },
      '/models': {
        get: {
          summary: 'List available chat models',
          description: 'Returns all available Gemini chat models with context window sizes.',
          responses: { 200: { description: 'List of chat models' } }
        }
      },
      '/live-config': {
        post: {
          summary: 'Get Live API configuration',
          description: 'Returns Gemini API key and model for WebSocket Live API connections. Requires userId.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', properties: { userId: { type: 'string' }, model: { type: 'string', default: 'gemini-2.5-flash' } }, required: ['userId'] } } }
          },
          responses: { 200: { description: 'API key and model for Live API' } }
        }
      },
      '/chat': {
        post: {
          summary: 'Chat completions via Gemini',
          description: 'Send OpenAI-style messages to Gemini models.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    userId: { type: 'string', description: 'User ID for decrypting the Gemini API key from D1 (falls back to DEFAULT_USER_ID when configured)' },
                    model: { type: 'string', default: 'gemini-2.5-flash' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    temperature: { type: 'number', default: 0.7 },
                    max_tokens: { type: 'integer' }
                  },
                  required: ['userId', 'messages']
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Gemini response in OpenAI format'
            }
          }
        }
      },
      '/images': {
        post: {
          summary: 'Generate images via Gemini',
          description: 'Uses encrypted Gemini API key from D1 for the provided userId.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    userId: { type: 'string' },
                    prompt: { type: 'string' },
                    model: { type: 'string', default: DEFAULT_IMAGE_MODEL },
                    response_format: { type: 'string', enum: ['b64_json', 'url'], default: 'b64_json' },
                    n: { type: 'integer', default: 1 }
                  },
                  required: ['userId', 'prompt']
                }
              }
            }
          },
          responses: {
            200: { description: 'Gemini image response with base64 data' }
          }
        }
      },
      '/image-models': {
        get: {
          summary: 'List Gemini image models',
          responses: { 200: { description: 'Image model list' } }
        }
      },
      '/speech': {
        post: {
          summary: 'Tekst til tale (WAV)',
          description:
            'Returnerer ferdig WAV. Identisk tekst+stemme+stil serveres fra R2-bufferet ' +
            '(X-Speech-Cache: hit) uten nytt modellkall. Bare gemini-3.8-flash-tts og ' +
            'gemini-3.8-flash-lite-tts stoetter style; de oevrige TTS-modellene svarer 400. ' +
            'gemini-3.8-flash-tts har 100 kall per doegn paa Tier 1.',
          security: [{ apiToken: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: {
              type: 'object', required: ['text'],
              properties: {
                text: { type: 'string', maxLength: 2000 },
                voice: { type: 'string', default: 'Kore' },
                style: { type: 'string', description: 'Uttaleinstruksjon. Sendes som speech_metadata og leses ikke hoeyt.' },
                model: { type: 'string', description: 'Pinner modellen. Inngaar da ogsaa i buffernoekkelen.' }
              } } } }
          },
          parameters: [{ name: 'nocache', in: 'query', schema: { type: 'string', enum: ['1'] },
            description: 'Hopp over bufferoppslaget og generer paa nytt.' }],
          responses: {
            200: { description: 'audio/wav. Headere: X-Speech-Cache (hit|miss), X-Speech-Model, X-Speech-Key' },
            401: { description: 'Manglende eller ugyldig X-API-Token' },
            502: { description: 'Ingen TTS-modell lyktes. Kroppen lister forsoekene med status og feilmelding per modell.' }
          }
        }
      },
      '/speech/library': {
        get: {
          summary: 'List lydbufferet',
          security: [{ apiToken: [] }],
          responses: { 200: { description: '{ count, items[] } med key, bytes, text, voice, styled, model, createdAt' } }
        },
        delete: {
          summary: 'Rydd i lydbufferet (prune)',
          description:
            'Toerrkjoering som standard: uten confirm=1 rapporteres treffene uten at noe slettes. ' +
            'Minst ett utvalgskriterium kreves. Krever Superadmin. Klipp som mangler createdAt ' +
            'telles i skippedNoCreatedAt og slettes aldri paa et before-kriterium.',
          security: [{ apiToken: [] }],
          parameters: [
            { name: 'key', in: 'query', schema: { type: 'string' }, description: 'Noeyaktige noekler, komma-separert.' },
            { name: 'before', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'createdAt strengt foer dette.' },
            { name: 'model', in: 'query', schema: { type: 'string' }, description: 'Bare klipp laget av denne modellen.' },
            { name: 'unstyled', in: 'query', schema: { type: 'string', enum: ['1'] }, description: 'Bare klipp uten uttaleinstruksjon.' },
            { name: 'all', in: 'query', schema: { type: 'string', enum: ['1'] }, description: 'Alt. Maa oppgis bevisst.' },
            { name: 'confirm', in: 'query', schema: { type: 'string', enum: ['1'] }, description: 'Uten denne slettes ingenting.' },
            { name: 'max', in: 'query', schema: { type: 'integer', default: 500, maximum: 1000 }, description: 'Tak paa antall. Flere treff gir 409.' }
          ],
          responses: {
            200: { description: '{ dryRun, selector, scanned, matched, bytes, items[], deleted }' },
            400: { description: 'Ingen utvalg oppgitt, eller ugyldig before' },
            403: { description: 'Kalleren er ikke Superadmin' },
            409: { description: 'Flere treff enn max — ingenting slettet' }
          }
        }
      },
      '/speech/clip': {
        get: {
          summary: 'Hent et innspilt klipp (sutra/…)',
          security: [{ apiToken: [] }],
          parameters: [{ name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'Maa begynne med sutra/' }],
          responses: { 200: { description: 'Lydbytene med lagret Content-Type' }, 404: { description: 'Fant ikke klippet' } }
        },
        put: {
          summary: 'Last opp et innspilt klipp (sutra/…)',
          description: 'Kropp = lydbytene. Krever Superadmin. Klippene holdes utenfor /speech/library og prune.',
          security: [{ apiToken: [] }],
          parameters: [{ name: 'key', in: 'query', required: true, schema: { type: 'string' }, description: 'Maa begynne med sutra/' }],
          responses: { 200: { description: '{ ok, key, bytes, contentType }' }, 403: { description: 'Ikke Superadmin' } }
        }
      },
      '/speech/voices': {
        get: {
          summary: 'Hvilke modeller naar denne noekkelen',
          security: [{ apiToken: [] }],
          responses: { 200: { description: '{ tts[], all[], total }' } }
        }
      }
    },
    components: {
      securitySchemes: {
        apiToken: { type: 'apiKey', in: 'header', name: 'X-API-Token',
          description: 'config.emailVerificationToken for brukeren.' }
      },
      schemas: {
        Message: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant'] },
            content: { oneOf: [{ type: 'string' }, { type: 'array' }, { type: 'object' }] }
          }
        }
      }
    }
  }

  return new Response(JSON.stringify(spec, null, 2), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}


/* ============================================================
 * TEXT-TO-SPEECH  (lagt til for lipi.vegr.ai)
 *
 * De øvrige rutene i denne workeren har ingen innkallerautentisering.
 * /speech bruker en Gemini-nøkkel som koster penger per kall, så den
 * gates mot config.emailVerificationToken — samme token nettleseren
 * allerede har fra <vegvisr-auth>, og samme ordning som anthropic-worker.
 * ========================================================== */

async function resolveSpeechCaller(request, env) {
  const token = request.headers.get('X-API-Token')
  if (!token) return { valid: false, error: 'Missing X-API-Token header', status: 401 }
  if (!env.DB) return { valid: false, error: 'DB binding not configured', status: 500 }
  try {
    const row = await env.DB
      .prepare('SELECT email, Role FROM config WHERE emailVerificationToken = ? LIMIT 1')
      .bind(token)
      .first()
    if (!row) return { valid: false, error: 'Invalid X-API-Token', status: 401 }
    return { valid: true, email: row.email, role: row.Role || row.role || null }
  } catch (e) {
    return { valid: false, error: 'Token validation failed', status: 500 }
  }
}

// Gemini returnerer rå PCM (vanligvis 16-bit LE, mono) med samplingsrate i
// mimeType, f.eks. "audio/L16;codec=pcm;rate=24000". Nettleseren kan ikke
// spille det direkte, så vi legger på en RIFF/WAV-header.
function pcmToWav(pcmBytes, sampleRate, channels, bitsPerSample) {
  const blockAlign = (channels * bitsPerSample) / 8
  const byteRate = sampleRate * blockAlign
  const header = new ArrayBuffer(44)
  const dv = new DataView(header)
  const ascii = (off, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i)) }
  ascii(0, 'RIFF');  dv.setUint32(4, 36 + pcmBytes.length, true)
  ascii(8, 'WAVE');  ascii(12, 'fmt ')
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true)
  dv.setUint16(22, channels, true); dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, byteRate, true); dv.setUint16(32, blockAlign, true)
  dv.setUint16(34, bitsPerSample, true)
  ascii(36, 'data'); dv.setUint32(40, pcmBytes.length, true)
  const out = new Uint8Array(44 + pcmBytes.length)
  out.set(new Uint8Array(header), 0)
  out.set(pcmBytes, 44)
  return out
}

function parseAudioMime(mime) {
  const rate = /rate=(\d+)/.exec(mime || '')
  const bits = /L(\d+)/.exec(mime || '')
  return {
    sampleRate: rate ? parseInt(rate[1], 10) : 24000,
    bitsPerSample: bits ? parseInt(bits[1], 10) : 16,
    channels: 1,
  }
}

// Målt mot denne nøkkelen 2026-10-09:
//   gemini-3.8-flash-tts          -> 200, audio/wav direkte (ingen innpakking)
//   gemini-2.5-pro-preview-tts    -> 200, rå PCM L16/24kHz (pakkes til WAV her)
//   gemini-2.5-flash-preview-tts  -> 200 UTEN inlineData — gir ingen lyd, droppet
const SPEECH_DEFAULT_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-2.5-pro-preview-tts',
]

/**
 * POST /speech
 * Body: { text, voice?, style?, model?, userId? }
 * Svar: audio/wav
 *
 * Modellnavnet er ikke verifisert mot denne nøkkelen enda. Derfor prøver
 * ruten kandidatene i rekkefølge og returnerer Googles EGEN feilmelding
 * hvis ingen av dem virker — da vet vi hva nøkkelen faktisk når i stedet
 * for å gjette. GET /speech/voices lister modellene nøkkelen ser.
 */
async function handleSpeech(request, env, corsHeaders) {
  const auth = await resolveSpeechCaller(request, env)
  if (!auth.valid) {
    return new Response(JSON.stringify({ error: auth.error }), {
      status: auth.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  let body
  try { body = await request.json() } catch { body = {} }
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) {
    return new Response(JSON.stringify({ error: 'text is required' }), {
      status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
  if (text.length > 2000) {
    return new Response(JSON.stringify({ error: 'text exceeds 2000 characters' }), {
      status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  const voice = typeof body.voice === 'string' && body.voice ? body.voice : 'Kore'
  const style = typeof body.style === 'string' ? body.style.trim() : ''
  const geminiKey = await getGeminiApiKeyForUser(env, resolveUserId(body.userId, env))
  if (!geminiKey) {
    return new Response(JSON.stringify({ error: 'No Gemini API key available' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }

  // Lydbibliotek: samme tekst + stemme + stil gir samme klipp, så det betales
  // for én gang. På standardstien tar nøkkelen IKKE med modellnavnet — lista kan
  // endres, og et bytte der skal ikke gjøre hele biblioteket ugyldig. Modellen
  // lagres som metadata i stedet.
  // Men pinner kalleren en modell, er modellen en del av bestillingen: uten den i
  // nøkkelen fikk «gi meg 3.1» tilbake et klipp 3.8-lite hadde laget (målt 2026-10-09).
  const pinnedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : ''
  const cacheKey = await speechCacheKey(text, voice, style, pinnedModel)
  const noCache = new URL(request.url).searchParams.get('nocache') === '1'

  if (env.SPEECH_CACHE && !noCache) {
    try {
      const hit = await env.SPEECH_CACHE.get(cacheKey)
      if (hit) {
        return new Response(hit.body, {
          headers: {
            ...corsHeaders,
            'Content-Type': 'audio/wav',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Speech-Cache': 'hit',
            'X-Speech-Key': cacheKey,
            'X-Speech-Model': hit.customMetadata?.model || 'unknown',
          },
        })
      }
    } catch (e) { /* bibliotekfeil skal aldri hindre generering */ }
  }

  const candidates = body.model ? [body.model] : SPEECH_DEFAULT_MODELS
  const attempts = []

  for (const model of candidates) {
    // Interactions API: stilen er METADATA, ikke tekst. Legges den i teksten
    // leser modellen den høyt — Gemini 3.8 behandler text som ordrett manus.
    const content = { type: 'text', text }
    if (style) content.annotations = [{ type: 'speech_metadata', style }]

    let res, data
    try {
      res = await fetch(`${GEMINI_API_ROOT}/v1beta/interactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          model,
          input: [{ type: 'user_input', content: [content] }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: [{ voice }] },
        }),
      })
      data = await res.json()
    } catch (e) {
      attempts.push({ model, api: 'interactions', error: e.message })
      continue
    }

    if (!res.ok) {
      attempts.push({ model, api: 'interactions', status: res.status, error: data?.error?.message || 'unknown' })
      continue
    }

    // steps[] -> model_output -> content[] -> type audio -> siste
    let audio = null
    for (const step of data?.steps || []) {
      for (const c of step?.content || []) {
        if (c?.type === 'audio' && c?.data) audio = c
      }
    }
    if (!audio) {
      attempts.push({ model, api: 'interactions', status: 200, error: 'no audio block in steps[]' })
      continue
    }

    const mime = audio.mime_type || audio.mimeType || 'audio/wav'
    const raw = Uint8Array.from(atob(audio.data), (c) => c.charCodeAt(0))
    const payload = /wav/i.test(mime)
      ? raw
      : (() => { const f = parseAudioMime(mime); return pcmToWav(raw, f.sampleRate, f.channels, f.bitsPerSample) })()

    if (env.SPEECH_CACHE) {
      try {
        await env.SPEECH_CACHE.put(cacheKey, payload, {
          httpMetadata: { contentType: 'audio/wav' },
          customMetadata: {
            model, voice,
            styled: style ? '1' : '0',
            textPreview: text.slice(0, 96),
            createdAt: new Date().toISOString(),
          },
        })
      } catch (e) { /* lagring som feiler skal ikke feile svaret */ }
    }

    return new Response(payload, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'audio/wav',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Speech-Cache': 'miss',
        'X-Speech-Key': cacheKey,
        'X-Speech-Model': model,
        'X-Speech-Api': 'interactions',
        'X-Speech-Styled': style ? 'metadata' : 'none',
        'X-Speech-Source-Mime': mime,
      },
    })
  }

  return new Response(JSON.stringify({
    error: 'No TTS model succeeded',
    hint: 'GET /speech/voices lists the models this key can reach',
    attempts,
  }), { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

/**
 * /speech/clip — innspilte klipp (f.eks. sutraer klippet ut av en lærers video)
 * i samme R2-bøtte som TTS-bufferet, men under prefikset sutra/.
 *   PUT  ?key=sutra/<...>  kropp = lydbytene, Content-Type settes. Krever Superadmin.
 *   GET  ?key=sutra/<...>  gyldig X-API-Token. Opptakene er ikke offentlige.
 */
const CLIP_PREFIX = 'sutra/'
async function handleSpeechClip(request, env, corsHeaders) {
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
  const auth = await resolveSpeechCaller(request, env)
  if (!auth.valid) return json({ error: auth.error }, auth.status)
  if (!env.SPEECH_CACHE) return json({ error: 'SPEECH_CACHE binding not configured' }, 500)
  const key = new URL(request.url).searchParams.get('key') || ''
  if (!key.startsWith(CLIP_PREFIX) || key.includes('..') || key.length > 300) {
    return json({ error: `key må begynne med ${CLIP_PREFIX}` }, 400)
  }
  if (request.method === 'PUT') {
    if ((auth.role || '').toLowerCase() !== 'superadmin') {
      return json({ error: 'Opplasting krever Superadmin' }, 403)
    }
    const body = await request.arrayBuffer()
    if (!body.byteLength) return json({ error: 'Tom kropp' }, 400)
    if (body.byteLength > 20 * 1024 * 1024) return json({ error: 'Over 20 MB' }, 413)
    const contentType = request.headers.get('Content-Type') || 'audio/mp4'
    await env.SPEECH_CACHE.put(key, body, {
      httpMetadata: { contentType },
      customMetadata: { uploadedBy: auth.email, createdAt: new Date().toISOString() },
    })
    return json({ ok: true, key, bytes: body.byteLength, contentType })
  }
  const obj = await env.SPEECH_CACHE.get(key)
  if (!obj) return json({ error: 'Fant ikke klippet', key }, 404)
  return new Response(obj.body, {
    headers: {
      ...corsHeaders,
      'Content-Type': obj.httpMetadata?.contentType || 'audio/mp4',
      'Content-Length': String(obj.size),
      'Cache-Control': 'private, max-age=86400',
    }
  })
}

async function speechCacheKey(text, voice, style, pinnedModel) {
  const basis = `${text}|${voice}|${style || ''}${pinnedModel ? `|model=${pinnedModel}` : ''}`
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(basis))
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex + '.wav'
}

/** GET /speech/library — hva ligger i lydbiblioteket? */
/**
 * R2 list() gir hoeyst 1000 per kall. Uten markoer-loekka ville et bibliotek
 * over 1000 klipp stille vist og prunet bare de foerste — verre enn aa feile.
 */
async function listAllSpeechObjects(env, maxObjects = 10000) {
  const out = []
  let cursor
  do {
    const page = await env.SPEECH_CACHE.list({ limit: 1000, cursor, include: ['customMetadata'] })
    // Sutraklipp (sutra/…) er opptak, ikke TTS-buffer: de skal aldri listes
    // eller prunes sammen med de genererte klippene.
    out.push(...page.objects.filter((o) => !o.key.startsWith(CLIP_PREFIX)))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor && out.length < maxObjects)
  return out
}

function describeSpeechObject(o) {
  return {
    key: o.key,
    bytes: o.size,
    text: o.customMetadata?.textPreview || null,
    voice: o.customMetadata?.voice || null,
    styled: o.customMetadata?.styled === '1',
    model: o.customMetadata?.model || null,
    createdAt: o.customMetadata?.createdAt || null,
  }
}

/**
 * DELETE /speech/library — rydd i lydbufferet.
 *
 * Hvert klipp koster et kall mot en dagskvote paa 100, saa en feilrettet prune
 * er dyr aa angre. Derfor:
 *   - toerrkjoering er STANDARD; ekte sletting krever confirm=1
 *   - minst ett utvalgskriterium kreves, ellers 400 (ingen «slett alt» ved uhell)
 *   - bare Superadmin, der GET noeyer seg med en gyldig token
 *   - et tak paa antall, saa en for vid spoerring stopper framfor aa toemme boetta
 *
 * Utvalg (kan kombineres, og virker som OG):
 *   key=<k>[,<k>…]   noeyaktige noekler
 *   before=<ISO>     createdAt strengt foer dette tidspunktet
 *   model=<navn>     klipp laget av denne modellen
 *   unstyled=1       klipp uten uttaleinstruksjon
 *   all=1            alt (maa staa alene om det er ment)
 * Styring: confirm=1, max=<n> (standard 500)
 */
async function handleSpeechPrune(request, env, corsHeaders) {
  const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })

  const auth = await resolveSpeechCaller(request, env)
  if (!auth.valid) return json({ error: auth.error }, auth.status)
  if ((auth.role || '').toLowerCase() !== 'superadmin') {
    return json({ error: 'Prune krever Superadmin', role: auth.role || null }, 403)
  }
  if (!env.SPEECH_CACHE) return json({ error: 'SPEECH_CACHE binding not configured' }, 500)

  const q = new URL(request.url).searchParams
  const keys = (q.get('key') || '').split(',').map((k) => k.trim()).filter(Boolean)
  const before = q.get('before')
  const model = q.get('model')
  const unstyled = q.get('unstyled') === '1'
  const all = q.get('all') === '1'
  const confirm = q.get('confirm') === '1'
  const max = Math.min(Number(q.get('max')) || 500, 1000)

  if (!keys.length && !before && !model && !unstyled && !all) {
    return json({
      error: 'Ingen utvalg oppgitt',
      hint: 'Bruk key=, before=, model=, unstyled=1 eller all=1. Uten confirm=1 er svaret en toerrkjoering.'
    }, 400)
  }
  let beforeMs = null
  if (before) {
    beforeMs = Date.parse(before)
    if (Number.isNaN(beforeMs)) return json({ error: `Ugyldig before: ${before}` }, 400)
  }

  const objects = await listAllSpeechObjects(env)
  let udatert = 0
  const treff = objects.filter((o) => {
    if (keys.length && !keys.includes(o.key)) return false
    if (model && o.customMetadata?.model !== model) return false
    if (unstyled && o.customMetadata?.styled === '1') return false
    if (beforeMs !== null) {
      const t = Date.parse(o.customMetadata?.createdAt || '')
      // Et klipp uten brukbar createdAt kan ikke vurderes mot before.
      // Det skal ikke slettes paa gjetning — det telles og rapporteres.
      if (Number.isNaN(t)) { udatert++; return false }
      if (t >= beforeMs) return false
    }
    return true
  })

  const svar = {
    dryRun: !confirm,
    selector: { keys: keys.length ? keys : undefined, before, model, unstyled: unstyled || undefined, all: all || undefined },
    scanned: objects.length,
    matched: treff.length,
    bytes: treff.reduce((a, o) => a + o.size, 0),
    skippedNoCreatedAt: beforeMs !== null ? udatert : undefined,
    items: treff.slice(0, 200).map(describeSpeechObject),
  }
  if (treff.length > 200) svar.itemsTruncated = treff.length - 200

  if (treff.length > max) {
    return json({ ...svar, deleted: 0, error: `Treff (${treff.length}) overstiger max (${max})`,
      hint: 'Snevre inn utvalget, eller hev max bevisst.' }, 409)
  }
  if (!confirm) {
    return json({ ...svar, deleted: 0, hint: 'Ingenting er slettet. Gjenta med confirm=1.' })
  }

  let slettet = 0
  const feilet = []
  for (const o of treff) {
    try { await env.SPEECH_CACHE.delete(o.key); slettet++ }
    catch (e) { feilet.push({ key: o.key, error: String(e && e.message || e) }) }
  }
  return json({ ...svar, deleted: slettet, failed: feilet.length ? feilet : undefined,
    deletedBy: auth.email })
}

async function handleSpeechLibrary(request, env, corsHeaders) {
  const auth = await resolveSpeechCaller(request, env)
  if (!auth.valid) {
    return new Response(JSON.stringify({ error: auth.error }), {
      status: auth.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
  if (!env.SPEECH_CACHE) {
    return new Response(JSON.stringify({ error: 'SPEECH_CACHE binding not configured' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
  const objects = await listAllSpeechObjects(env)
  const items = objects.map((o) => ({
    key: o.key,
    bytes: o.size,
    text: o.customMetadata?.textPreview || null,
    voice: o.customMetadata?.voice || null,
    styled: o.customMetadata?.styled === '1',
    model: o.customMetadata?.model || null,
    createdAt: o.customMetadata?.createdAt || null,
  }))
  return new Response(JSON.stringify({ count: items.length, items }, null, 2), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}

/** GET /speech/voices — hvilke modeller når denne nøkkelen? */
async function handleSpeechModels(request, env, corsHeaders) {
  const auth = await resolveSpeechCaller(request, env)
  if (!auth.valid) {
    return new Response(JSON.stringify({ error: auth.error }), {
      status: auth.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
  const geminiKey = await getGeminiApiKeyForUser(env, resolveUserId(null, env))
  if (!geminiKey) {
    return new Response(JSON.stringify({ error: 'No Gemini API key available' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
  try {
    const r = await fetch(`${GEMINI_API_ROOT}/v1beta/models?key=${geminiKey}`)
    const d = await r.json()
    const all = (d.models || []).map((m) => m.name)
    return new Response(JSON.stringify({
      tts: all.filter((n) => /tts|speech/i.test(n)),
      total: all.length,
      all,
    }, null, 2), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
}

/* ==========================================================
 * GATED /v1 ROUTES  (added 2026-11-08, first client: khalle.vegvisr.org)
 *
 * Unlike the older routes above, every /v1 route requires X-API-Token
 * (config.emailVerificationToken). The Gemini key is picked from the
 * caller's own user_api_keys row, falling back to DEFAULT_USER_ID — never
 * from a userId in the request body.
 *
 *   GET  /v1/session                 → { email, role }
 *   POST /v1/generate                → models/{model}:generateContent (raw REST body + model)
 *   POST /v1/interactions            → POST v1beta/interactions (raw body)
 *   GET  /v1/interactions/:id        → GET  v1beta/interactions/:id
 *   GET  /v1/fetch-image?url=        → remote image bytes (image/* only, ≤ 20 MB)
 *   GET|PUT /v1/stories              → the caller's story list { history, boards?, updatedAt } (R2 STORIES)
 *   GET  /v1/stories/files           → { files: [{ name, size }] } stored for the caller
 *   GET|PUT|DELETE /v1/stories/files/:name → one clip or image (video/* or image/*, ≤ 95 MB)
 * ========================================================== */

const V1_MAX_IMAGE_BYTES = 20 * 1024 * 1024

async function resolveV1Caller(request, env) {
  const token = request.headers.get('X-API-Token')
  if (!token) return { valid: false, error: 'Sign in to use this service.', status: 401 }
  if (!env.DB) return { valid: false, error: 'DB binding not configured', status: 500 }
  try {
    const row = await env.DB
      .prepare('SELECT email, Role, user_id FROM config WHERE emailVerificationToken = ? LIMIT 1')
      .bind(token)
      .first()
    if (!row) return { valid: false, error: 'Your session has expired. Sign in again.', status: 401 }
    return { valid: true, email: row.email, role: row.Role || null, userId: row.user_id || null }
  } catch (e) {
    return { valid: false, error: 'Token validation failed', status: 500 }
  }
}

async function resolveV1GeminiKey(env, caller) {
  if (caller.userId) {
    const own = await getGeminiApiKeyForUser(env, caller.userId)
    if (own) return own
  }
  if (env.DEFAULT_USER_ID && env.DEFAULT_USER_ID !== caller.userId) {
    return await getGeminiApiKeyForUser(env, env.DEFAULT_USER_ID)
  }
  return null
}

function v1Json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  })
}

// Pass Google's answer through with its own status. Error bodies become { error }.
async function v1Forward(googleRes, corsHeaders) {
  const text = await googleRes.text()
  let body
  try { body = JSON.parse(text) } catch { body = { error: text.slice(0, 2000) } }
  if (!googleRes.ok && body && !body.error) body = { error: body }
  return v1Json(body, googleRes.status, corsHeaders)
}

async function handleV1(request, env, corsHeaders, url) {
  const caller = await resolveV1Caller(request, env)
  if (!caller.valid) return v1Json({ error: caller.error }, caller.status, corsHeaders)

  const path = url.pathname

  if (path === '/v1/session' && request.method === 'GET') {
    return v1Json({ email: caller.email, role: caller.role }, 200, corsHeaders)
  }

  if (path === '/v1/fetch-image' && request.method === 'GET') {
    return await handleV1FetchImage(url, corsHeaders)
  }

  if (path === '/v1/stories' || path.startsWith('/v1/stories/')) {
    return await handleV1Stories(request, env, caller, path, corsHeaders)
  }

  const geminiKey = await resolveV1GeminiKey(env, caller)
  if (!geminiKey) {
    return v1Json({ error: 'No Gemini API key is configured for your account.' }, 403, corsHeaders)
  }
  const googleHeaders = { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey }

  if (path === '/v1/generate' && request.method === 'POST') {
    const body = await request.json().catch(() => null)
    const model = body?.model
    if (!model || typeof model !== 'string' || !/^[\w.-]+$/.test(model)) {
      return v1Json({ error: 'A valid model is required.' }, 400, corsHeaders)
    }
    const { model: _m, ...rest } = body
    const res = await fetch(`${GEMINI_API_BASE}/models/${model}:generateContent`, {
      method: 'POST', headers: googleHeaders, body: JSON.stringify(rest)
    })
    return await v1Forward(res, corsHeaders)
  }

  if (path === '/v1/interactions' && request.method === 'POST') {
    const body = await request.text()
    const res = await fetch(`${GEMINI_API_BASE}/interactions`, {
      method: 'POST', headers: googleHeaders, body
    })
    return await v1Forward(res, corsHeaders)
  }

  const interactionMatch = path.match(/^\/v1\/interactions\/([\w.-]+)$/)
  if (interactionMatch && request.method === 'GET') {
    const res = await fetch(`${GEMINI_API_BASE}/interactions/${interactionMatch[1]}`, {
      headers: googleHeaders
    })
    return await v1Forward(res, corsHeaders)
  }

  return v1Json({ error: 'Not Found' }, 404, corsHeaders)
}

async function handleV1FetchImage(url, corsHeaders) {
  const target = url.searchParams.get('url') || ''
  let parsed
  try { parsed = new URL(target) } catch { return v1Json({ error: 'A valid url is required.' }, 400, corsHeaders) }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return v1Json({ error: 'Only http and https URLs are allowed.' }, 400, corsHeaders)
  }

  let res
  try {
    res = await fetch(parsed.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VegvisrImageFetch/1.0)', Accept: 'image/*' },
      redirect: 'follow'
    })
  } catch (e) {
    return v1Json({ error: `Could not fetch the image: ${e.message}` }, 502, corsHeaders)
  }
  if (!res.ok) return v1Json({ error: `The image host answered ${res.status}.` }, 502, corsHeaders)

  const type = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase()
  if (!type.startsWith('image/')) {
    return v1Json({ error: `That URL is not an image (${type || 'unknown type'}).` }, 415, corsHeaders)
  }
  const declared = parseInt(res.headers.get('Content-Length') || '0', 10)
  if (declared > V1_MAX_IMAGE_BYTES) return v1Json({ error: 'The image is larger than 20 MB.' }, 413, corsHeaders)

  const bytes = await res.arrayBuffer()
  if (bytes.byteLength > V1_MAX_IMAGE_BYTES) return v1Json({ error: 'The image is larger than 20 MB.' }, 413, corsHeaders)

  return new Response(bytes, {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': type, 'Cache-Control': 'private, max-age=300' }
  })
}

/* ==========================================================
 * /v1/stories — Khalle stories, saved per signed-in user in R2 (binding STORIES,
 * bucket khalle-stories). Keys: users/<user_id>/history.json and
 * users/<user_id>/files/<name>. A caller only ever reaches their own prefix.
 * ========================================================== */

const V1_STORY_FILE_MAX = 95 * 1024 * 1024
const V1_STORY_HISTORY_MAX = 5 * 1024 * 1024

async function v1StoryPrefix(caller) {
  if (caller.userId && /^[\w-]{1,80}$/.test(caller.userId)) return `users/${caller.userId}/`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(caller.email || '').toLowerCase()))
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `users/e-${hex}/`
}

async function handleV1Stories(request, env, caller, path, corsHeaders) {
  if (!env.STORIES) return v1Json({ error: 'Story storage is not configured.' }, 500, corsHeaders)
  const prefix = await v1StoryPrefix(caller)
  const method = request.method

  if (path === '/v1/stories') {
    const key = prefix + 'history.json'
    if (method === 'GET') {
      const obj = await env.STORIES.get(key)
      if (!obj) return v1Json({ history: null, updatedAt: 0 }, 200, corsHeaders)
      return new Response(obj.body, {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      })
    }
    if (method === 'PUT') {
      const text = await request.text()
      if (text.length > V1_STORY_HISTORY_MAX) return v1Json({ error: 'The story list is larger than 5 MB.' }, 413, corsHeaders)
      let body
      try { body = JSON.parse(text) } catch { return v1Json({ error: 'The story list is not valid JSON.' }, 400, corsHeaders) }
      if (!body || !Array.isArray(body.history) || typeof body.updatedAt !== 'number') {
        return v1Json({ error: 'Expected { history: [], updatedAt: number }.' }, 400, corsHeaders)
      }
      // The stored list, read once: it guards this write and is backed up before it is replaced.
      const prevObj = await env.STORIES.get(key)
      const prevText = prevObj ? await prevObj.text() : null
      let old = null
      if (prevText) {
        try { old = JSON.parse(prevText) } catch { /* unreadable old list: nothing to compare or keep */ }
      }
      const oldScenes = Array.isArray(old?.history) ? old.history.length : 0
      // 2026-12-02: a browser holding an empty list overwrote 26 KB of scenes with [] and every
      // clip was then deleted. An empty list never replaces scenes, and an older copy never
      // replaces a newer one; the client keeps its own copy and syncs again later.
      if (oldScenes > 0 && body.history.length === 0) {
        return v1Json({ error: 'Refused: an empty story list would replace saved scenes.' }, 409, corsHeaders)
      }
      if (typeof old?.updatedAt === 'number' && body.updatedAt < old.updatedAt) {
        return v1Json({ error: 'Refused: the stored story list is newer.', updatedAt: old.updatedAt }, 409, corsHeaders)
      }
      // Every replaced list is kept: history-backups/<time it was replaced>.json.
      if (prevText) {
        await env.STORIES.put(`${prefix}history-backups/${Date.now()}.json`, prevText, { httpMetadata: { contentType: 'application/json' } })
      }
      // Story boards (Khalle's scene plans) ride along. A client that sends no `boards`
      // (an older Khalle) must not wipe them, so the stored ones are kept in that case.
      let boards = Array.isArray(body.boards) ? body.boards : undefined
      if (boards === undefined && Array.isArray(old?.boards)) boards = old.boards
      const saved = JSON.stringify(boards ? { history: body.history, boards, updatedAt: body.updatedAt } : { history: body.history, updatedAt: body.updatedAt })
      await env.STORIES.put(key, saved, { httpMetadata: { contentType: 'application/json' } })
      return v1Json({ ok: true, updatedAt: body.updatedAt }, 200, corsHeaders)
    }
    return v1Json({ error: 'Method not allowed' }, 405, corsHeaders)
  }

  if (path === '/v1/stories/files' && method === 'GET') {
    const files = []
    let cursor
    do {
      const page = await env.STORIES.list({ prefix: prefix + 'files/', cursor, limit: 1000 })
      for (const o of page.objects) files.push({ name: o.key.slice(prefix.length + 6), size: o.size })
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return v1Json({ files }, 200, corsHeaders)
  }

  const fileMatch = path.match(/^\/v1\/stories\/files\/([\w.-]{1,160})$/)
  if (fileMatch) {
    const key = prefix + 'files/' + fileMatch[1]
    if (method === 'GET') {
      const obj = await env.STORIES.get(key)
      if (!obj) return v1Json({ error: 'Not found' }, 404, corsHeaders)
      return new Response(obj.body, {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Cache-Control': 'private, no-store'
        }
      })
    }
    if (method === 'PUT') {
      const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase()
      if (!type.startsWith('video/') && !type.startsWith('image/')) {
        return v1Json({ error: 'Only video and image files can be stored.' }, 415, corsHeaders)
      }
      const declared = parseInt(request.headers.get('Content-Length') || '0', 10)
      if (declared > V1_STORY_FILE_MAX) return v1Json({ error: 'The file is larger than 95 MB.' }, 413, corsHeaders)
      const bytes = await request.arrayBuffer()
      if (!bytes.byteLength) return v1Json({ error: 'The file is empty.' }, 400, corsHeaders)
      if (bytes.byteLength > V1_STORY_FILE_MAX) return v1Json({ error: 'The file is larger than 95 MB.' }, 413, corsHeaders)
      await env.STORIES.put(key, bytes, { httpMetadata: { contentType: type } })
      return v1Json({ ok: true, size: bytes.byteLength }, 200, corsHeaders)
    }
    if (method === 'DELETE') {
      // Never a permanent delete: the file moves to trash/<time>-<name> (outside files/, so the
      // client's file list and sync never see or remove it). Restore = move it back.
      const obj = await env.STORIES.get(key)
      if (obj) {
        const trashKey = `${prefix}trash/${Date.now()}-${fileMatch[1]}`
        // Streamed through a FixedLengthStream: a clip can be up to 95 MB, too big to buffer.
        const { readable, writable } = new FixedLengthStream(obj.size)
        const piping = obj.body.pipeTo(writable)
        await env.STORIES.put(trashKey, readable, { httpMetadata: obj.httpMetadata })
        await piping
        const check = await env.STORIES.head(trashKey)
        if (!check || check.size !== obj.size) {
          return v1Json({ error: 'The file could not be moved to the trash, so it was kept.' }, 500, corsHeaders)
        }
        await env.STORIES.delete(key)
      }
      return v1Json({ ok: true, trashed: !!obj }, 200, corsHeaders)
    }
    return v1Json({ error: 'Method not allowed' }, 405, corsHeaders)
  }

  return v1Json({ error: 'Not Found' }, 404, corsHeaders)
}
