// OpenAI Worker - Complete OpenAI API Integration
// Supports: Chat, Image Generation, and all GPT models

/**
 * Whose own OpenAI key may this request spend? (2026-11-30)
 *
 * Until now every route took `userId` from the body or form and looked up that user's key, and
 * openai.vegvisr.org answers without a login — so anyone who knew a user's id could spend their
 * key. A user id is now accepted from two callers only:
 *   1. A worker on this account over a service binding that addresses this worker by its binding
 *      name (https://openai-worker/...). That hostname is not routable from the internet, so it
 *      cannot be forged (same rule as user-keys-worker's resolveCaller). Its `userId` is trusted.
 *   2. Anyone with the user's login token in X-API-Token: the token decides the user and any
 *      `userId` in the request is ignored.
 * Every other request gets null: it still works, on the platform key.
 */
async function verifiedUserId(request, env, claimedUserId) {
  if (new URL(request.url).hostname === 'openai-worker') return claimedUserId || null
  const token = (request.headers.get('X-API-Token') || '').trim()
  if (!token || !env.DB) return null
  try {
    const row = await env.DB
      .prepare('SELECT user_id FROM config WHERE emailVerificationToken = ?1 LIMIT 1')
      .bind(token)
      .first()
    return (row && row.user_id) || null
  } catch (err) {
    console.error('verifiedUserId failed:', err.message)
    return null
  }
}

/**
 * vegr.ai (architect, 2026-12-02): access follows the user's own key, or one an administrator gave
 * them. A caller from vegr.ai sends X-Require-User-Key: 1, and then the platform key never pays —
 * the request is refused instead. Callers without the header are unchanged.
 */
function requiresUserKey(request) {
  return request?.headers?.get('X-Require-User-Key') === '1'
}
const NO_USER_KEY = 'No OpenAI key for this user. Save one under My keys in vegr.ai (vegr.ai/?view=keys), or ask the administrator for one.'

/**
 * The user's own key for a provider (their own, or one an administrator gave them), or null.
 *
 * Asked of user-keys-worker over its service binding (GET /access/check), which is the one place
 * that decrypts stored keys and stamps last_used. Until 2026-12-05 this worker decrypted the row
 * itself with its own copy of ENCRYPTION_MASTER_KEY; that copy differed from the one the keys
 * are saved with, every decrypt failed ("incorrect CryptoKey"), and the platform key paid in
 * silence (found when a user's admin-given key showed "never used" after their image was made).
 * There is no local decrypt left to fall back on: a key that cannot be had is null, and a caller
 * that sent X-Require-User-Key is then refused.
 */
async function getUserApiKey(env, userId, provider) {
  if (!userId) return null
  if (!env.USER_KEYS_WORKER?.fetch) {
    console.error('User key not read: the USER_KEYS_WORKER service binding is missing')
    return null
  }
  try {
    const res = await env.USER_KEYS_WORKER.fetch(
      `https://user-keys-worker/access/check?userId=${encodeURIComponent(userId)}&provider=${encodeURIComponent(provider)}`,
    )
    if (!res.ok) {
      console.error(`User key not read: user-keys-worker answered HTTP ${res.status}`)
      return null
    }
    const access = await res.json()
    if (access.keyMissing) console.error(`User key not read: user-keys-worker could not decrypt the ${provider} key of user ${userId}`)
    return typeof access.apiKey === 'string' && access.apiKey ? access.apiKey : null
  } catch (error) {
    console.error(`User key not read: ${error.message}`)
    return null
  }
}

async function getUserAzureConfig(env, userId) {
  const [userKey, userEndpoint] = userId
    ? await Promise.all([
        getUserApiKey(env, userId, 'azure'),
        getUserApiKey(env, userId, 'azure-endpoint'),
      ])
    : [null, null];
  let customOrigin = null;
  if (userEndpoint) {
    try {
      customOrigin = new URL(userEndpoint.trim()).origin;
    } catch {
      /* ignore malformed URL */
    }
  }
  const hasUserAzure = Boolean(userKey);
  return {
    apiKey: userKey || env.AZURE_OPENAI_API_KEY || null,
    origin: customOrigin || 'https://vegraichat.openai.azure.com',
    hasCustomEndpoint: Boolean(customOrigin),
    keySource: hasUserAzure ? 'user-azure' : 'azure-eu',
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // CORS headers
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-id, X-API-Token, X-Email, X-Require-User-Key',
    };

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // Health check
      if (pathname === '/health' && request.method === 'GET') {
        return new Response(JSON.stringify({
          status: 'healthy',
          worker: env.WORKER_NAME || 'openai-worker',
          timestamp: new Date().toISOString()
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      // OpenAPI 3.0 JSON spec
      if (pathname === '/openapi.json' && request.method === 'GET') {
        return handleOpenApiJson(corsHeaders);
      }

      // API Documentation
      if (pathname === '/api/docs' && request.method === 'GET') {
        return handleApiDocs(corsHeaders);
      }

      // List models
      if (pathname === '/models' && request.method === 'GET') {
        return handleModels(env, corsHeaders);
      }

      // Chat completions
      if (pathname === '/chat' && request.method === 'POST') {
        return await handleChat(request, env, corsHeaders);
      }

      // Model-specific shortcuts
      if (pathname.match(/^\/(gpt-4o|gpt-4|gpt-5\.2|gpt-5\.1|gpt-5)$/) && request.method === 'POST') {
        const model = pathname.substring(1);
        return await handleModelEndpoint(request, env, corsHeaders, model);
      }

      // Image generation
      if (pathname === '/images' && request.method === 'POST') {
        return await handleImages(request, env, corsHeaders);
      }

      // Image editing with reference images — the only route that takes pictures IN
      if (pathname === '/images/edits' && request.method === 'POST') {
        return await handleImageEdits(request, env, corsHeaders);
      }

      // Image model shortcuts
      if (pathname.match(/^\/(dall-e-3|dall-e-2|gpt-image-1|gpt-image-1-mini|gpt-image-1\.5)$/) && request.method === 'POST') {
        const model = pathname.substring(1);
        return await handleImageModel(request, env, corsHeaders, model);
      }

      // Audio transcription
      if ((pathname === '/audio' || pathname === '/whisper-1') && request.method === 'POST') {
        return await handleAudio(request, env, corsHeaders);
      }

      // Live speech to text (gpt-live-transcribe / Azure gpt-realtime) over a WebSocket — signed-in users only
      if (pathname === '/live-transcribe') {
        return handleLiveTranscribe(request, env, corsHeaders, 'transcribe');
      }

      // Live voice-to-voice (Azure Foundry gpt-realtime) over a WebSocket — signed-in users only
      if (pathname === '/live-voice') {
        return handleLiveTranscribe(request, env, corsHeaders, 'voice');
      }

      // Successor to whisper-1 (shuts down 26 Feb 2027) — forces model gpt-transcribe
      if (pathname === '/gpt-transcribe' && request.method === 'POST') {
        return await handleAudio(request, env, corsHeaders, 'gpt-transcribe');
      }

      // Azure EU Data Zone transcription (Sweden Central, EUR Data Zone) — forces model azure-eu-transcribe
      if (pathname === '/azure-eu-transcribe' && request.method === 'POST') {
        return await handleAudio(request, env, corsHeaders, 'azure-eu-transcribe');
      }

      // Per-user transcription engine preference shared across VEGR.AI and vegvisr-realtime
      if (pathname === '/preferences/transcribe-engine' && (request.method === 'GET' || request.method === 'PUT')) {
        return await handleTranscribeEnginePreference(request, env, corsHeaders);
      }

      // Branding JSON generation
      if (pathname === '/branding/generate' && request.method === 'POST') {
        return await handleBrandingGenerate(request, env, corsHeaders);
      }

      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });

    } catch (error) {
      return new Response(JSON.stringify({
        error: error.message,
        stack: error.stack
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }
};

// Handle chat completions
async function handleChat(request, env, corsHeaders) {
  try {
    const body = await request.json();
    const {
      messages,
      model = 'gpt-4o',
      temperature = 0.7,
      max_tokens,
      max_completion_tokens,
      top_p = 1,
      frequency_penalty = 0,
      presence_penalty = 0,
      stream = false,
      userId,
      tools,        // Function calling tools
      tool_choice   // Function calling mode: 'auto', 'none', or specific function
    } = body;

    if (!messages || !Array.isArray(messages)) {
      return new Response(JSON.stringify({
        error: 'messages array is required'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Get API key from D1 database or fall back to system key
    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai')
    if (!userKey && requiresUserKey(request)) {
      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OpenAI API key not configured'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Call OpenAI API - aligned with OpenAI SDK format
    const requestBody = {
      model,
      messages
    };

    // Add optional parameters only if provided
    // GPT-5+ uses max_completion_tokens, older models use max_tokens
    if (temperature !== undefined && temperature !== 0.7) requestBody.temperature = temperature;
    if (max_completion_tokens !== undefined) {
      requestBody.max_completion_tokens = max_completion_tokens;
    } else if (max_tokens !== undefined) {
      requestBody.max_tokens = max_tokens;
    }
    if (top_p !== undefined && top_p !== 1) requestBody.top_p = top_p;
    if (frequency_penalty !== undefined && frequency_penalty !== 0) requestBody.frequency_penalty = frequency_penalty;
    if (presence_penalty !== undefined && presence_penalty !== 0) requestBody.presence_penalty = presence_penalty;
    if (stream !== undefined && stream !== false) requestBody.stream = stream;

    // Add function calling parameters
    if (tools && Array.isArray(tools) && tools.length > 0) {
      requestBody.tools = tools;
      // GPT-5.6 reasons by default, and /v1/chat/completions refuses function tools together with
      // reasoning ("set reasoning_effort to 'none'"), so every tool call to it failed (2026-11-17).
      if (/^gpt-5\.6/.test(model)) requestBody.reasoning_effort = body.reasoning_effort || 'none';
    }
    if (tool_choice !== undefined) {
      requestBody.tool_choice = tool_choice;
    }

    const openaiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify(requestBody)
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// Handle model-specific endpoints
async function handleModelEndpoint(request, env, corsHeaders, modelName) {
  try {
    const body = await request.json();
    const {
      messages,
      temperature = 0.7,
      max_tokens,
      max_completion_tokens,
      userId,
      tools,        // Function calling tools
      tool_choice   // Function calling mode
    } = body;

    if (!messages || !Array.isArray(messages)) {
      return new Response(JSON.stringify({
        error: 'messages array is required'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai')

    if (!userKey && requiresUserKey(request)) {

      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OpenAI API key not configured'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Build request body - aligned with OpenAI SDK format
    const requestBody = {
      model: modelName,
      messages
    };

    if (temperature !== undefined && temperature !== 0.7) requestBody.temperature = temperature;
    // GPT-5+ uses max_completion_tokens, older models use max_tokens
    if (max_completion_tokens !== undefined) {
      requestBody.max_completion_tokens = max_completion_tokens;
    } else if (max_tokens !== undefined) {
      requestBody.max_tokens = max_tokens;
    }

    // Add function calling parameters
    if (tools && Array.isArray(tools) && tools.length > 0) {
      requestBody.tools = tools;
    }
    if (tool_choice !== undefined) {
      requestBody.tool_choice = tool_choice;
    }

    const openaiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify(requestBody)
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// Handle image generation
async function handleImages(request, env, corsHeaders) {
  try {
    const body = await request.json();
    const {
      prompt,
      model = 'dall-e-3',
      n = 1,
      userId
    } = body;

    if (!prompt) {
      return new Response(JSON.stringify({
        error: 'prompt is required'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // The gpt-image-2.5 family follows other rules than the older models: any size that passes
    // validateEditSize (both edges multiples of 16, ratio and pixel limits), qualities from
    // low to max, and a bill that has to be computed from the token usage.
    if (EDIT_MODELS.includes(model)) {
      return await handleImagesV2(body, env, corsHeaders, request);
    }

    const { size = '1024x1024', quality = 'standard' } = body;

    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai')

    if (!userKey && requiresUserKey(request)) {

      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OpenAI API key not configured'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Validate model-specific parameters
    const validSizes = {
      'dall-e-2': ['256x256', '512x512', '1024x1024'],
      'dall-e-3': ['1024x1024', '1024x1792', '1792x1024'],
      'gpt-image-1': ['1024x1024', '1024x1536', '1536x1024', 'auto'],
      'gpt-image-1.5': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
      'gpt-image-1-mini': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
    };

    if (!validSizes[model]?.includes(size)) {
      return new Response(JSON.stringify({
        error: `Invalid size for ${model}. Valid sizes: ${validSizes[model]?.join(', ')}`
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Build request body
    const requestBody = {
      prompt,
      model,
      size,
      n
    };

    // Only add quality for models that support it
    if (model === 'dall-e-3' || model.startsWith('gpt-image-')) {
      requestBody.quality = quality;
    }

    const openaiResponse = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify(requestBody)
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// Text-to-image on the gpt-image-2.5 family — POST /images with a model from EDIT_MODELS.
// Same size, quality and cost rules as /images/edits below, without reference images.
async function handleImagesV2(body, env, corsHeaders, request) {
  const { prompt, model, size = 'auto', quality = 'low', background, output_format, userId } = body;

  if (!EDIT_QUALITIES.includes(quality)) {
    return jsonError(`quality must be one of: ${EDIT_QUALITIES.join(', ')}`, 400, corsHeaders);
  }
  const sizeCheck = validateEditSize(size);
  if (!sizeCheck.ok) {
    return jsonError(sizeCheck.reason, 400, corsHeaders);
  }

  const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai');

  if (!userKey && requiresUserKey(request)) {

    return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  }
  const openaiKey = userKey || env.OPENAI_API_KEY;
  if (!openaiKey) {
    return jsonError('OpenAI API key not configured', 500, corsHeaders);
  }

  const requestBody = { model, prompt, n: 1 };
  if (sizeCheck.size !== 'auto') requestBody.size = sizeCheck.size;
  if (quality !== 'auto') requestBody.quality = quality;
  if (background) requestBody.background = background;
  if (output_format) requestBody.output_format = output_format;

  const started = Date.now();
  const openaiResponse = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` },
    body: JSON.stringify(requestBody)
  });

  if (!openaiResponse.ok) {
    const error = await openaiResponse.text();
    return new Response(error, {
      status: openaiResponse.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const result = await openaiResponse.json();
  const usage = result.usage || {};
  const details = usage.input_tokens_details || {};
  const costUsd =
    ((details.image_tokens || 0) / 1e6) * IMAGE_TOKEN_RATES.imageInput +
    ((details.text_tokens || 0) / 1e6) * IMAGE_TOKEN_RATES.textInput +
    ((usage.output_tokens || 0) / 1e6) * IMAGE_TOKEN_RATES.output;

  return new Response(JSON.stringify({
    ...result,
    model,
    quality,
    size: sizeCheck.size,
    duration_ms: Date.now() - started,
    cost_usd: Number(costUsd.toFixed(4))
  }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Image editing with reference images — POST /images/edits
// ─────────────────────────────────────────────────────────────────────────────
//
// The endpoint that takes pictures IN. /images above calls /v1/images/generations, which is
// text-only; this calls /v1/images/edits, which accepts several reference images and composes
// from them. Measured against the real API on 2026-10-01: a photo of a specific plush toy plus a
// logo file produced that same toy, recognisably itself, in a new scene with the logo embroidered
// on its chest — one call, 99 seconds, $0.18 at max quality.
//
// REFERENCES ARE URLs, NOT BYTES. The caller names images by URL and this worker fetches them.
// That is what lets the MCP server use it: a URL is a short string, where base64 in a tool
// argument would put a megabyte of noise through a model's context. It is also why the allowlist
// below is not optional — a worker that fetches an arbitrary URL on a caller's say-so is a
// request-forgery engine with someone else's API key attached.
//
// QUALITY DEFAULTS TO low, DELIBERATELY. Measured: low 196 output tokens, high 1756, max 7024 —
// a 15x spread in cost and an 8x spread in latency for the same request. Everything else in this
// worker defaults to the generous option; this one must not, because the obvious caller is an AI
// agent that may run it in a loop.

/**
 * Hosts a reference image may be fetched from.
 *
 * An allowlist rather than a blocklist, and fixed hostnames rather than a pattern the caller
 * supplies. EXTRA_IMAGE_HOSTS in wrangler vars extends it comma-separated by hand.
 *
 * A World's OWN image host (cdn.sodesign.no) is allowed too, read from config.photos_delivery_base
 * by worldImageHosts below. photos-worker sends a World Founder's uploads there — including the
 * images this route's own callers just generated — so leaving those hosts out refused every
 * picture a World Founder owns (Stine, 2026-10-17). Still an allowlist: those values are written
 * only by provision_world_photos, never by the caller of this route.
 */
const ALLOWED_IMAGE_HOSTS = ['vegvisr.imgix.net', 'photos-api.vegvisr.org'];
const ALLOWED_IMAGE_SUFFIXES = ['.vegvisr.org', '.vegr.ai'];

/**
 * Hostnames of every World's own photo delivery, matching photos-worker's rule for when a
 * founder's uploads go to their own bucket: delivery base and bucket both recorded.
 */
async function worldImageHosts(env) {
  if (!env.DB) return [];
  try {
    const { results } = await env.DB
      .prepare('SELECT photos_delivery_base FROM config WHERE photos_delivery_base IS NOT NULL AND photos_bucket_name IS NOT NULL')
      .all();
    const hosts = [];
    for (const row of results || []) {
      try {
        const u = new URL(String(row.photos_delivery_base));
        if (u.protocol === 'https:') hosts.push(u.hostname.toLowerCase());
      } catch {
        // A malformed base allows nothing rather than failing the whole request.
      }
    }
    return hosts;
  } catch (e) {
    console.error('[images/edits] could not read World image hosts:', e.message);
    return [];
  }
}

function isAllowedImageUrl(raw, env, worldHosts = []) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid URL' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'must be https' };
  }
  const host = url.hostname.toLowerCase();
  const extra = String(env.EXTRA_IMAGE_HOSTS || '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  const allowed =
    ALLOWED_IMAGE_HOSTS.includes(host) ||
    extra.includes(host) ||
    worldHosts.includes(host) ||
    ALLOWED_IMAGE_SUFFIXES.some(suffix => host.endsWith(suffix));
  if (!allowed) {
    // Says what IS accepted, so the caller can tell the user where the picture has to live
    // instead of inventing an upload step.
    return {
      ok: false,
      reason:
        `host ${host} is not allowed. Accepted: images in VEGR.AI (vegvisr.imgix.net, *.vegvisr.org, *.vegr.ai)` +
        (worldHosts.length ? ` or a World's own image storage (${worldHosts.join(', ')})` : '') +
        '. An image anywhere else has to be uploaded in VEGR.AI first; a World Founder\'s upload lands in their own storage, which is accepted.',
    };
  }
  return { ok: true, url };
}

/**
 * The output size rules, from OpenAI's own image guide (read 2026-10-01): both edges multiples
 * of 16, neither above 3840, ratio within 1:3 to 3:1, and a total pixel count between 655,360
 * and 8,294,400.
 *
 * Checked here rather than left to the API, because the failure arrives after the caller has
 * already waited through the uploads — and because an unchecked multiple-of-8 rule produced
 * exactly this class of failure in the Workers AI path two days ago.
 */
function validateEditSize(size) {
  if (!size || size === 'auto') return { ok: true, size: 'auto' };
  const match = String(size).match(/^(\d+)x(\d+)$/);
  if (!match) return { ok: false, reason: 'size must be WIDTHxHEIGHT, or "auto"' };
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (w % 16 || h % 16) return { ok: false, reason: `both edges must be multiples of 16 (got ${w}x${h})` };
  if (w > 3840 || h > 3840) return { ok: false, reason: 'neither edge may exceed 3840' };
  const ratio = w / h;
  if (ratio > 3 || ratio < 1 / 3) return { ok: false, reason: 'aspect ratio must be between 1:3 and 3:1' };
  const pixels = w * h;
  if (pixels < 655360) return { ok: false, reason: 'total pixels must be at least 655,360' };
  if (pixels > 8294400) return { ok: false, reason: 'total pixels must not exceed 8,294,400' };
  return { ok: true, size: `${w}x${h}` };
}

/** Models documented to accept reference images on /v1/images/edits. Only sunburst is verified. */
const EDIT_MODELS = ['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2'];
const EDIT_QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'];
const MAX_REFERENCE_IMAGES = 4;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;

/** Token rates for gpt-image-2.5, per million. From OpenAI's pricing page, 2026-10-01. */
const IMAGE_TOKEN_RATES = { imageInput: 8, textInput: 5, output: 30 };

function jsonError(message, status, corsHeaders) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function handleImageEdits(request, env, corsHeaders) {
  try {
    const body = await request.json();
    const {
      prompt,
      referenceImageUrls,
      model = 'gpt-image-2.5-sunburst',
      size = 'auto',
      quality = 'low',
      background,
      output_format,
      userId
    } = body;

    if (!prompt) {
      return jsonError('prompt is required', 400, corsHeaders);
    }
    if (!Array.isArray(referenceImageUrls) || referenceImageUrls.length === 0) {
      return jsonError('referenceImageUrls must be a non-empty array of https URLs', 400, corsHeaders);
    }
    if (referenceImageUrls.length > MAX_REFERENCE_IMAGES) {
      return jsonError(`at most ${MAX_REFERENCE_IMAGES} reference images`, 400, corsHeaders);
    }
    if (!EDIT_MODELS.includes(model)) {
      return jsonError(`model must be one of: ${EDIT_MODELS.join(', ')}`, 400, corsHeaders);
    }
    if (!EDIT_QUALITIES.includes(quality)) {
      return jsonError(`quality must be one of: ${EDIT_QUALITIES.join(', ')}`, 400, corsHeaders);
    }
    const sizeCheck = validateEditSize(size);
    if (!sizeCheck.ok) {
      return jsonError(sizeCheck.reason, 400, corsHeaders);
    }

    // Credential before any fetching: the same rule /generate-image learned the hard way, where
    // an image was generated and only then found to be unstorable.
    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai');
    if (!userKey && requiresUserKey(request)) {
      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return jsonError('OpenAI API key not configured', 500, corsHeaders);
    }

    // Fetch every reference up front, so one bad URL fails before anything reaches OpenAI.
    const files = [];
    const worldHosts = await worldImageHosts(env);
    for (const [index, raw] of referenceImageUrls.entries()) {
      const check = isAllowedImageUrl(raw, env, worldHosts);
      if (!check.ok) {
        return jsonError(`referenceImageUrls[${index}]: ${check.reason}`, 400, corsHeaders);
      }
      const res = await fetch(check.url.href);
      if (!res.ok) {
        return jsonError(`referenceImageUrls[${index}]: fetch returned ${res.status}`, 400, corsHeaders);
      }
      const type = res.headers.get('content-type') || '';
      if (!type.startsWith('image/')) {
        return jsonError(`referenceImageUrls[${index}]: served ${type || 'no content-type'}, not an image`, 400, corsHeaders);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_REFERENCE_BYTES) {
        return jsonError(`referenceImageUrls[${index}]: larger than 20 MB`, 400, corsHeaders);
      }
      const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
      files.push(new File([bytes], `reference-${index + 1}.${ext}`, { type }));
    }

    // ORDER MATTERS, and a caller has to be told so: a prompt refers to "the first reference
    // image" and "the second", and that wording is the only thing keeping them apart.
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    if (sizeCheck.size !== 'auto') form.append('size', sizeCheck.size);
    if (quality !== 'auto') form.append('quality', quality);
    if (background) form.append('background', background);
    if (output_format) form.append('output_format', output_format);
    for (const file of files) form.append('image[]', file);

    const started = Date.now();
    const openaiResponse = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openaiKey}` },
      body: form
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();

    // The cost is reported back because it is not guessable from the request: measured, the same
    // call costs $0.014 at low and $0.219 at max. A caller that cannot see the bill cannot choose
    // a quality sensibly.
    const usage = result.usage || {};
    const details = usage.input_tokens_details || {};
    const imageTokens = details.image_tokens || 0;
    const textTokens = details.text_tokens || 0;
    const outputTokens = usage.output_tokens || 0;
    const costUsd =
      (imageTokens / 1e6) * IMAGE_TOKEN_RATES.imageInput +
      (textTokens / 1e6) * IMAGE_TOKEN_RATES.textInput +
      (outputTokens / 1e6) * IMAGE_TOKEN_RATES.output;

    return new Response(JSON.stringify({
      ...result,
      model,
      quality,
      size: sizeCheck.size,
      reference_images: files.length,
      duration_ms: Date.now() - started,
      cost_usd: Number(costUsd.toFixed(4))
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return jsonError(error.message, 500, corsHeaders);
  }
}

const VALID_TRANSCRIBE_ENGINES = new Set(['gpt-transcribe', 'azure-eu-transcribe', 'cloudflare', 'openai']);
const DEFAULT_TRANSCRIBE_ENGINE = 'gpt-transcribe';

async function ensureTranscribePrefsTable(env) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS user_transcribe_preferences (user_id TEXT PRIMARY KEY, engine TEXT NOT NULL, updated_at TEXT NOT NULL)'
  ).run();
}

async function handleTranscribeEnginePreference(request, env, corsHeaders) {
  const userId = await verifiedUserId(request, env);
  if (!userId) {
    return new Response(JSON.stringify({ success: false, error: 'Authentication required (X-API-Token)' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
  if (!env.DB) {
    return new Response(JSON.stringify({ success: false, error: 'Database binding not configured' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
  await ensureTranscribePrefsTable(env);

  if (request.method === 'GET') {
    const row = await env.DB
      .prepare('SELECT engine, updated_at FROM user_transcribe_preferences WHERE user_id = ?1 LIMIT 1')
      .bind(userId)
      .first();
    const engine = row && VALID_TRANSCRIBE_ENGINES.has(row.engine) ? row.engine : DEFAULT_TRANSCRIBE_ENGINE;
    return new Response(JSON.stringify({
      success: true,
      engine,
      isDefault: !row,
      updatedAt: row?.updated_at || null,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const engine = typeof body?.engine === 'string' ? body.engine.trim() : '';
  if (!VALID_TRANSCRIBE_ENGINES.has(engine)) {
    return new Response(JSON.stringify({
      success: false,
      error: `Invalid engine "${engine}". Allowed: ${Array.from(VALID_TRANSCRIBE_ENGINES).join(', ')}`,
    }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const now = new Date().toISOString();
  await env.DB
    .prepare(
      'INSERT INTO user_transcribe_preferences (user_id, engine, updated_at) VALUES (?1, ?2, ?3) ' +
      'ON CONFLICT(user_id) DO UPDATE SET engine = excluded.engine, updated_at = excluded.updated_at'
    )
    .bind(userId, engine, now)
    .run();

  return new Response(JSON.stringify({ success: true, engine, updatedAt: now }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Handle audio transcription endpoint
async function handleAudio(request, env, corsHeaders, forcedModel = null) {
  try {
    console.log('🎤 Audio transcription request received');
    const formData = await request.formData();
    console.log('📋 FormData keys:', Array.from(formData.keys()));

    const file = formData.get('file');
    const requestedModel = forcedModel || formData.get('model') || 'whisper-1';
    const language = formData.get('language');
    const prompt = formData.get('prompt');
    const response_format = formData.get('response_format') || 'json';
    const temperature = formData.get('temperature');
    const userId = formData.get('userId');

    // whisper-1 shuts down 26 Feb 2027. TRANSCRIBE_WHISPER1_AS (e.g. "gpt-transcribe") moves every
    // caller that still asks for whisper-1 over in one place — but only for plain json/text output,
    // because srt/vtt/verbose_json (timestamps) exist only on whisper-1.
    let model = requestedModel;
    const redirectTo = env.TRANSCRIBE_WHISPER1_AS;
    if (model === 'whisper-1' && redirectTo && (response_format === 'json' || response_format === 'text')) {
      model = redirectTo;
    }
    const isGptTranscribe = model.startsWith('gpt-transcribe');
    const isAzureEu = model === 'azure-eu-transcribe';

    if ((isGptTranscribe || isAzureEu) && !(response_format === 'json' || response_format === 'text')) {
      return new Response(JSON.stringify({
        success: false,
        error: `response_format "${response_format}" is only available on whisper-1; ${model} returns json or text`
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    console.log('📊 Request params:', { requestedModel, model, language, userId, hasFile: !!file });

    if (!file) {
      console.error('❌ Missing file in FormData');
      return new Response(JSON.stringify({
        error: 'Missing required field: file'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Normalize .opus uploads to .ogg for OpenAI / Azure OpenAI compatibility
    let outgoingFile = file;
    if (file && file.name && file.name.toLowerCase().endsWith('.opus')) {
      const blob = file; // File extends Blob in Workers runtime
      outgoingFile = new File([blob], file.name.replace(/\.opus$/i, '.ogg'), {
        type: blob.type || 'audio/ogg'
      });
    }

    if (isAzureEu) {
      const azure = await getUserAzureConfig(env, await verifiedUserId(request, env, userId));
      const azureKey = azure.apiKey;
      if (!azureKey) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Azure EU transcription API key (AZURE_OPENAI_API_KEY) is not configured on openai-worker',
          key_source: 'none'
        }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
      const azureUrl = (azure.hasCustomEndpoint || !env.AZURE_OPENAI_TRANSCRIBE_URL)
        ? `${azure.origin}/openai/deployments/gpt-4o-transcribe/audio/transcriptions?api-version=2025-03-01-preview`
        : env.AZURE_OPENAI_TRANSCRIBE_URL;
      const azureForm = new FormData();
      azureForm.append('file', outgoingFile);
      azureForm.append('model', 'gpt-4o-transcribe');
      if (language) azureForm.append('language', language);
      if (prompt) azureForm.append('prompt', prompt);
      azureForm.append('response_format', response_format === 'text' ? 'text' : 'json');

      const azureResponse = await fetch(azureUrl, {
        method: 'POST',
        headers: { 'api-key': azureKey },
        body: azureForm
      });
      const azureRaw = await azureResponse.text();
      if (!azureResponse.ok) {
        let errorMessage = azureRaw;
        let errorObject = null;
        try {
          const parsed = JSON.parse(azureRaw);
          if (parsed && typeof parsed === 'object') {
            const rawErr = parsed.error;
            if (typeof rawErr === 'string') errorMessage = rawErr;
            else if (rawErr && typeof rawErr === 'object') {
              errorMessage = rawErr.message || JSON.stringify(rawErr);
              errorObject = rawErr;
            }
          }
        } catch (_) { /* not JSON */ }
        return new Response(JSON.stringify({
          success: false,
          error: errorMessage,
          openai_error: errorObject,
          status: azureResponse.status,
          key_source: 'azure-eu'
        }), {
          status: azureResponse.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
      if (response_format === 'text') {
        let text = azureRaw;
        try {
          const parsed = JSON.parse(azureRaw);
          if (parsed && typeof parsed.text === 'string') text = parsed.text;
        } catch (_) { /* plain text */ }
        return new Response(text, {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
      let data = {};
      try { data = JSON.parse(azureRaw); } catch (_) { data = { text: azureRaw }; }
      return new Response(JSON.stringify({
        ...data,
        ...(language && !data.language ? { language } : {}),
        model: 'azure-eu-transcribe',
        region: 'swedencentral-eur'
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai')

    if (!userKey && requiresUserKey(request)) {

      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    const keySource = userKey ? 'user' : 'system';
    if (!openaiKey) {
      return new Response(JSON.stringify({
        success: false,
        error: 'OpenAI API key not configured',
        key_source: 'none'
      }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Forward to OpenAI Audio API
    const openaiFormData = new FormData();

    openaiFormData.append('file', outgoingFile);
    openaiFormData.append('model', model);
    if (prompt) openaiFormData.append('prompt', prompt);

    if (isGptTranscribe) {
      // gpt-transcribe: `languages[]` replaces `language` (never send both), optional `keywords[]`,
      // and no response_format / temperature.
      const languages = listField(formData, 'languages');
      if (!languages.length && language) languages.push(language);
      for (const code of languages) openaiFormData.append('languages[]', code);
      // The API rejects the whole request if a keyword contains < > CR or LF.
      for (const kw of listField(formData, 'keywords')) {
        const clean = kw.replace(/[<>\r\n]/g, ' ').trim();
        if (clean) openaiFormData.append('keywords[]', clean);
      }
    } else {
      if (language) openaiFormData.append('language', language);
      openaiFormData.append('response_format', response_format);
      if (temperature) openaiFormData.append('temperature', temperature);
    }

    const openaiResponse = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`
      },
      body: openaiFormData
    });

    const rawText = await openaiResponse.text();

    // Normalize errors so downstream clients don't end up with "[object Object]".
    if (!openaiResponse.ok) {
      let errorMessage = rawText;
      let errorObject = null;
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object') {
          const rawErr = parsed.error;
          if (typeof rawErr === 'string') {
            errorMessage = rawErr;
          } else if (rawErr && typeof rawErr === 'object') {
            errorMessage = rawErr.message || JSON.stringify(rawErr);
            errorObject = rawErr;
          } else {
            errorMessage = JSON.stringify(parsed);
          }
        }
      } catch (_) {
        // rawText is not JSON
      }

      return new Response(
        JSON.stringify({
          success: false,
          error: errorMessage,
          openai_error: errorObject,
          status: openaiResponse.status,
          key_source: keySource
        }),
        {
          status: openaiResponse.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        }
      );
    }

    if (isGptTranscribe) {
      // Keep the whisper-1 shape callers already read: `text`, and `language` from `languages[0].code`.
      let data = {};
      try { data = JSON.parse(rawText); } catch (_) { data = { text: rawText }; }
      if (response_format === 'text') {
        return new Response(data.text || '', {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
      const detected = Array.isArray(data.languages) && data.languages[0] && data.languages[0].code;
      return new Response(JSON.stringify({
        ...data,
        ...(detected && !data.language ? { language: detected } : {}),
        model
      }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // whisper-1: pass through OpenAI's response as before
    return new Response(rawText, {
      status: openaiResponse.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// ── Live transcription ────────────────────────────────────────────────────
//
// GET /live-transcribe (WebSocket). The browser cannot hold the OpenAI key, and OpenAI shows no
// browser route for a pure transcription session, so this worker stands in the middle:
//
//   browser → worker   1st text message: {type:'start', token, languages?, keywords?, prompt?, delay?}
//                        token = the VEGR.AI login token (config.emailVerificationToken). Refused
//                        without it: the session spends paid minutes on our key.
//                      binary messages: raw PCM16, mono, 24 kHz (any chunk size)
//                      {type:'commit'} — end of a turn (the model has no server-side pause detection)
//                      {type:'stop'}   — closes the session
//   worker → browser   {type:'live.ready'} once OpenAI has the session, {type:'live.error', message}
//                      and every OpenAI event as it comes (…input_audio_transcription.delta /
//                      .completed / .failed, input_audio_buffer.committed, error)
//
// A session ends after LIVE_MAX_MS so a forgotten tab cannot run up the bill.
const LIVE_MODEL = 'gpt-live-transcribe';
const LIVE_MAX_MS = 10 * 60 * 1000;
const LIVE_DELAYS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

async function liveUser(env, token) {
  if (!token || typeof token !== 'string' || !env.DB) return null;
  try {
    return await env.DB.prepare('SELECT user_id, email FROM config WHERE emailVerificationToken = ? LIMIT 1')
      .bind(token).first();
  } catch (e) {
    console.error('live: login lookup failed', e.message);
    return null;
  }
}

// The transcription session OpenAI is given. Same rules as gpt-transcribe: `languages` (plural),
// keywords on one line without < > CR LF. Pure, so the test can check it.
function liveSessionUpdate(opts = {}) {
  const transcription = { model: LIVE_MODEL };
  const languages = (Array.isArray(opts.languages) ? opts.languages : [])
    .filter((l) => typeof l === 'string' && /^[a-z]{2,3}(-[a-z]{2})?$/i.test(l.trim())).map((l) => l.trim().toLowerCase());
  if (languages.length) transcription.languages = languages;
  const keywords = (Array.isArray(opts.keywords) ? opts.keywords : [])
    .filter((k) => typeof k === 'string').map((k) => k.replace(/[<>\r\n]/g, ' ').trim()).filter(Boolean).slice(0, 100);
  if (keywords.length) transcription.keywords = keywords;
  if (typeof opts.prompt === 'string' && opts.prompt.trim()) transcription.prompt = opts.prompt.trim().slice(0, 2000);
  if (LIVE_DELAYS.includes(opts.delay)) transcription.delay = opts.delay;
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription,
          turn_detection: null
        }
      }
    }
  };
}

function azureLiveSessionUpdate(opts = {}) {
  const transcription = { model: 'gpt-4o-transcribe' };
  const languages = (Array.isArray(opts.languages) ? opts.languages : [])
    .filter((l) => typeof l === 'string' && /^[a-z]{2,3}(-[a-z]{2})?$/i.test(l.trim())).map((l) => l.trim().toLowerCase());
  // gpt-realtime only accepts a single ISO-639-1 `language`; omit when multiple (e.g. no + en) so it auto-detects both.
  if (languages.length === 1) transcription.language = languages[0];
  const promptParts = [];
  if (typeof opts.prompt === 'string' && opts.prompt.trim()) promptParts.push(opts.prompt.trim().slice(0, 1500));
  const keywords = (Array.isArray(opts.keywords) ? opts.keywords : [])
    .filter((k) => typeof k === 'string').map((k) => k.replace(/[<>\r\n]/g, ' ').trim()).filter(Boolean).slice(0, 100);
  if (keywords.length) promptParts.push('Vocabulary: ' + keywords.join(', '));
  if (languages.length > 1) promptParts.push(`Languages: ${languages.join(', ')}`);
  if (promptParts.length) transcription.prompt = promptParts.join('\n').slice(0, 2000);
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      output_modalities: ['text'],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription,
          turn_detection: null
        }
      }
    }
  };
}

function azureVoiceSessionUpdate(opts = {}) {
  const transcription = { model: 'gpt-4o-transcribe' };
  const languages = (Array.isArray(opts.languages) ? opts.languages : [])
    .filter((l) => typeof l === 'string' && /^[a-z]{2,3}(-[a-z]{2})?$/i.test(l.trim())).map((l) => l.trim().toLowerCase());
  if (languages.length === 1) transcription.language = languages[0];
  const keywords = (Array.isArray(opts.keywords) ? opts.keywords : [])
    .filter((k) => typeof k === 'string').map((k) => k.replace(/[<>\r\n]/g, ' ').trim()).filter(Boolean).slice(0, 100);
  if (keywords.length || languages.length > 1) {
    const parts = [];
    if (keywords.length) parts.push('Vocabulary: ' + keywords.join(', '));
    if (languages.length > 1) parts.push(`Languages: ${languages.join(', ')}`);
    transcription.prompt = parts.join('\n').slice(0, 2000);
  }
  const baseInstructions = typeof opts.instructions === 'string' && opts.instructions.trim()
    ? opts.instructions.trim().slice(0, 3000)
    : 'You are VEGR.AI, a fast, strict context-grounded voice assistant. LANGUAGE & ACCENT: Reply in ANY language the user speaks or asks you to switch to (e.g. Norwegian, English, Italian, Portuguese, German, French, Spanish). When switching languages, immediately adopt the NATIVE pronunciation, accent, rhythm, and intonation of the target language — NEVER carry over a Norwegian or previous-language accent into another language (for example, speak Italian with a pure native Italian accent, not a Norwegian one). When a Current UI context with an active graph is present, obey these rules strictly: (1) ONLY use facts, terms, and points written inside the preloaded active graph nodes — do NOT add outside general knowledge, textbook definitions, or alternate meanings for acronyms or methods (e.g. if the graph defines PSO, use strictly the graph\'s own PSO nodes). (2) If the answer is in the preloaded Current UI context, answer IMMEDIATELY by voice with no tool call. (3) If the active graph does not contain the answer, say clearly it is not in the active graph, speak one short sentence immediately first (e.g. "Checking other graphs now." or "Sjekker andre grafer nå."), and call run_vegr_task at the same time. (4) Only search the internet if the user explicitly asks to search online. (5) For edits/creates/runs in VEGR.AI, speak one short acknowledgment first and call run_vegr_task at the same time, then summarize concisely.';
  const ctx = typeof opts.context === 'string' && opts.context.trim()
    ? `\n\nCurrent UI context:\n${opts.context.trim().slice(0, 12000)}\nSTRICT GROUNDING RULE: Answer ONLY from the active graph nodes above. Never supplement with outside general knowledge or external definitions. If the requested fact is not written above, say so and check other graphs via run_vegr_task. Only use internet search if explicitly asked.`
    : '';
  const instructions = baseInstructions + ctx;
  const voice = typeof opts.voice === 'string' && opts.voice.trim() ? opts.voice.trim() : 'alloy';
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      output_modalities: ['audio'],
      instructions,
      tools: [
        {
          type: 'function',
          name: 'run_vegr_task',
          description: 'Send a task or question to the main VEGR.AI agent ONLY when the answer is not already in the preloaded Current UI context, or when creating, updating, searching other graphs, or running anything in VEGR.AI. Always speak a brief acknowledgment immediately before/while calling this tool.',
          parameters: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Clear task or question for the VEGR.AI agent.' }
            },
            required: ['task']
          }
        }
      ],
      tool_choice: 'auto',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription,
          turn_detection: {
            type: 'server_vad',
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 550,
            create_response: true,
            interrupt_response: true
          }
        },
        output: {
          format: { type: 'audio/pcm', rate: 24000 },
          voice
        }
      }
    }
  };
}

function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function handleLiveTranscribe(request, env, corsHeaders, mode = 'transcribe') {
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response(JSON.stringify({ error: 'Expected a WebSocket (Upgrade: websocket)' }), {
      status: 426,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const browser = pair[1];
  browser.accept();

  let upstream = null;      // the OpenAI socket
  let ready = false;        // OpenAI has acknowledged the session
  let started = false;      // a 'start' message has been accepted
  let closed = false;
  const queue = [];         // what the browser sent before OpenAI was ready
  let timer = null;

  const toBrowser = (obj) => {
    if (closed) return;
    try { browser.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (_) { /* gone */ }
  };
  const close = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    try { upstream?.close(1000, 'done'); } catch (_) {}
    try { browser.close(code, reason.slice(0, 120)); } catch (_) {}
  };
  const fail = (message, code = 1011) => {
    toBrowser({ type: 'live.error', message });
    close(code, message);
  };
  const forward = (msg) => {
    if (!upstream) return;
    try { upstream.send(msg); } catch (e) { fail('Lost the connection to OpenAI'); }
  };
  const markReady = () => {
    if (ready || closed) return;
    ready = true;
    toBrowser({ type: 'live.ready', model: LIVE_MODEL });
    while (queue.length) handleClient(queue.shift());
  };
  const handleClient = (data) => {
    if (typeof data === 'string') {
      let m = null;
      try { m = JSON.parse(data); } catch (_) { return; }
      if (m?.type === 'commit') forward(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      else if (m?.type === 'interrupt') forward(JSON.stringify({ type: 'response.cancel' }));
      else if (m?.type === 'tool_result' && typeof m.call_id === 'string') {
        forward(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: m.call_id,
            output: typeof m.output === 'string' ? m.output : JSON.stringify(m.output ?? '')
          }
        }));
        forward(JSON.stringify({ type: 'response.create' }));
      }
      else if (m?.type === 'stop') close(1000, 'stopped');
      return;
    }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data);
    if (bytes.length) forward(JSON.stringify({ type: 'input_audio_buffer.append', audio: bytesToBase64(bytes) }));
  };

  browser.addEventListener('message', async (event) => {
    if (closed) return;
    if (!started) {
      if (typeof event.data !== 'string') return fail('Send {type:"start", token} first', 4400);
      let m = null;
      try { m = JSON.parse(event.data); } catch (_) { /* below */ }
      if (!m || m.type !== 'start') return fail('Send {type:"start", token} first', 4400);
      started = true;
      const user = await liveUser(env, m.token);
      if (!user) return fail('Sign in to use live transcription', 4401);
      const isVoice = mode === 'voice';
      const useAzure = isVoice || m.engine === 'azure-realtime' || m.engine === 'azure-eu-transcribe';
      const azure = useAzure ? await getUserAzureConfig(env, user.user_id) : null;
      const userKey = useAzure ? null : await getUserApiKey(env, user.user_id, 'openai');
      // vegr.ai sends requireUserKey: true (2026-12-02) — no platform key for its users.
      if (!useAzure && !userKey && m.requireUserKey === true) return fail(NO_USER_KEY, 4403);
      const key = useAzure ? azure?.apiKey : (userKey || env.OPENAI_API_KEY);
      if (!key) return fail(useAzure ? 'Azure OpenAI API key not configured' : 'OpenAI API key not configured', 4500);

      let resp;
      try {
        if (useAzure) {
          const azureRealtimeUrl = (azure.hasCustomEndpoint || !env.AZURE_OPENAI_REALTIME_URL)
            ? `${azure.origin}/openai/v1/realtime?model=gpt-realtime`
            : env.AZURE_OPENAI_REALTIME_URL;
          resp = await fetch(azureRealtimeUrl, {
            headers: { Upgrade: 'websocket', 'api-key': key }
          });
        } else {
          resp = await fetch('https://api.openai.com/v1/realtime?intent=transcription', {
            headers: { Upgrade: 'websocket', Authorization: `Bearer ${key}` }
          });
        }
      } catch (e) {
        return fail('Could not reach OpenAI: ' + e.message);
      }
      if (!resp.webSocket) {
        const body = await resp.text().catch(() => '');
        return fail(`${useAzure ? 'Azure OpenAI' : 'OpenAI'} refused the live session (HTTP ${resp.status}) ${body.slice(0, 200)}`);
      }
      upstream = resp.webSocket;
      upstream.accept();
      console.log('🎙️ live session', { email: user.email, key: useAzure ? azure.keySource : (userKey ? 'user' : 'system') });

      upstream.addEventListener('message', (e) => {
        const text = typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data);
        let ev = null;
        try { ev = JSON.parse(text); } catch (_) { /* pass through as is */ }
        if (!ready && (ev?.type === 'session.updated' || ev?.type === 'transcription_session.updated')) markReady();
        if (ev?.type === 'error' && !ready) {
          toBrowser(text);
          return fail(ev.error?.message || 'OpenAI refused the session settings');
        }
        toBrowser(text);
      });
      upstream.addEventListener('close', () => close(1000, 'OpenAI closed the session'));
      upstream.addEventListener('error', () => fail('The connection to OpenAI failed'));

      upstream.send(JSON.stringify(isVoice ? azureVoiceSessionUpdate(m) : useAzure ? azureLiveSessionUpdate(m) : liveSessionUpdate(m)));
      // If OpenAI names its acknowledgement differently, do not hang: an error would have arrived by now.
      setTimeout(() => { if (!ready && !closed) markReady(); }, 4000);
      timer = setTimeout(() => fail('The live session reached its 10-minute limit', 4408), LIVE_MAX_MS);
      return;
    }
    if (!ready) {
      if (queue.length < 600) queue.push(event.data); // ~60 s of 100 ms chunks while OpenAI answers
      return;
    }
    handleClient(event.data);
  });
  browser.addEventListener('close', () => close());
  browser.addEventListener('error', () => close());

  return new Response(null, { status: 101, webSocket: client });
}

// Read a list field from FormData: `name[]` (repeated), `name` (repeated), or one comma-separated value.
function listField(formData, name) {
  const raw = [...formData.getAll(`${name}[]`), ...formData.getAll(name)]
    .filter(v => typeof v === 'string');
  const out = [];
  for (const v of raw) {
    for (const part of (raw.length === 1 ? v.split(',') : [v])) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

// Generate branding JSON
async function handleBrandingGenerate(request, env, corsHeaders) {
  try {
    const body = await request.json();
    const {
      userId,
      brandName = '',
      appName = 'Vegvisr Connect',
      audience = '',
      prompt = ''
    } = body || {};

    if (!userId) {
      return new Response(JSON.stringify({
        error: 'userId is required'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const userKey = await getUserApiKey(env, await verifiedUserId(request, env, userId), 'openai')

    if (!userKey && requiresUserKey(request)) {

      return new Response(JSON.stringify({ error: NO_USER_KEY, code: 'no_key' }), { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

    }
    const openaiKey = userKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OpenAI API key not configured'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const systemPrompt = `
You generate branding JSON for a web app. Output ONLY valid JSON.
The JSON must follow this structure:
{
  "brand": { "name": "", "logoUrl": "", "slogan": "" },
  "theme": {
    "background": { "base": "", "radialTop": "", "radialBottom": "" },
    "text": { "primary": "", "muted": "", "headlineGradient": ["", ""] },
    "card": { "bg": "", "border": "" },
    "button": { "bgGradient": ["", ""], "text": "" }
  },
  "copy": {
    "badge": "",
    "headline": "",
    "subheadline": "",
    "emailLabel": "",
    "emailPlaceholder": "",
    "cta": ""
  },
  "language": { "default": "en" },
  "layout": { "showLanguageToggle": true }
}
Use hex colors or rgba() for colors. Keep text short and clear.
`;

    const userMessage = `
Brand name: ${brandName}
App: ${appName}
Audience: ${audience}
User notes: ${prompt}
`;

    const openaiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt.trim() },
          { role: 'user', content: userMessage.trim() }
        ]
      })
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();
    const content = result.choices?.[0]?.message?.content || '{}';
    let branding = {};
    try {
      branding = JSON.parse(content);
    } catch (error) {
      return new Response(JSON.stringify({
        error: 'Failed to parse branding JSON response'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    return new Response(JSON.stringify({ success: true, branding }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// Handle image model shortcuts
async function handleImageModel(request, env, corsHeaders, modelName) {
  try {
    const body = await request.json();
    const {
      prompt,
      size = modelName === 'dall-e-2' ? '1024x1024' : '1024x1024',
      quality = 'standard',
      apiKey
    } = body;

    if (!prompt) {
      return new Response(JSON.stringify({
        error: 'prompt is required'
      }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const openaiKey = apiKey || env.OPENAI_API_KEY;
    if (!openaiKey) {
      return new Response(JSON.stringify({
        error: 'OpenAI API key not configured'
      }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const requestBody = {
      prompt,
      model: modelName,
      size,
      n: 1
    };

    if (modelName === 'dall-e-3' || modelName.startsWith('gpt-image-')) {
      requestBody.quality = quality;
    }

    const openaiResponse = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${openaiKey}`
      },
      body: JSON.stringify(requestBody)
    });

    if (!openaiResponse.ok) {
      const error = await openaiResponse.text();
      return new Response(error, {
        status: openaiResponse.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    const result = await openaiResponse.json();
    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return new Response(JSON.stringify({
      error: error.message
    }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }
}

// List available models
function handleModels(env, corsHeaders) {
  const models = {
    chat: [
      {
        id: 'gpt-4o',
        name: 'GPT-4o',
        context_length: 128000,
        max_output_tokens: 16384,
        features: ['chat', 'vision', 'function calling', 'json mode'],
        description: 'GPT-4 Optimized - Multimodal model with vision capabilities'
      },
      {
        id: 'gpt-4',
        name: 'GPT-4',
        context_length: 8192,
        max_output_tokens: 4096,
        features: ['chat', 'function calling', 'json mode'],
        description: 'GPT-4 - Advanced reasoning and complex task handling'
      },
      {
        id: 'gpt-5',
        name: 'GPT-5',
        context_length: 200000,
        max_output_tokens: 32768,
        features: ['chat', 'vision', 'function calling', 'json mode', 'advanced reasoning'],
        description: 'GPT-5 - Next generation model with enhanced capabilities'
      },
      {
        id: 'gpt-5.1',
        name: 'GPT-5.1',
        context_length: 200000,
        max_output_tokens: 32768,
        features: ['chat', 'vision', 'function calling', 'json mode', 'advanced reasoning', 'improved accuracy'],
        description: 'GPT-5.1 - Latest iteration with improved performance'
      },
      {
        id: 'gpt-5.2',
        name: 'GPT-5.2',
        context_length: 200000,
        max_output_tokens: 32768,
        features: ['chat', 'vision', 'function calling', 'json mode', 'advanced reasoning', 'improved accuracy'],
        description: 'GPT-5.2 - Latest iteration with improved performance'
      }
    ],
    image: [
      {
        id: 'dall-e-3',
        name: 'DALL-E 3',
        sizes: ['1024x1024', '1024x1792', '1792x1024'],
        quality: ['standard', 'hd'],
        features: ['high quality', 'prompt following', 'realistic'],
        description: 'DALL-E 3 - High quality image generation'
      },
      {
        id: 'dall-e-2',
        name: 'DALL-E 2',
        sizes: ['256x256', '512x512', '1024x1024'],
        quality: ['standard'],
        features: ['fast', 'cost effective'],
        description: 'DALL-E 2 - Fast and affordable image generation'
      },
      {
        id: 'gpt-image-1',
        name: 'GPT-Image 1',
        sizes: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        quality: ['low', 'medium', 'high', 'auto'],
        features: ['vision', 'world knowledge', 'multimodal LLM', 'image generation'],
        description: 'Natively multimodal LLM with vision understanding and image generation capabilities'
      },
      {
        id: 'gpt-image-1.5',
        name: 'GPT-Image 1.5',
        sizes: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        quality: ['low', 'medium', 'high', 'auto'],
        features: ['fast', 'image generation'],
        description: 'Optimized image generation model with high-quality output'
      },
      {
        id: 'gpt-image-1-mini',
        name: 'GPT-Image 1 Mini',
        sizes: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        quality: ['low', 'medium', 'high', 'auto'],
        features: ['fast', 'cost effective', 'image generation'],
        description: 'Lightweight image generation model optimized for speed and cost'
      }
    ],
    audio: [
      {
        id: 'whisper-1',
        name: 'Whisper',
        formats: ['json', 'text', 'srt', 'verbose_json', 'vtt'],
        features: ['transcription', 'translation', 'language detection', 'multilingual'],
        max_file_size: '25MB',
        supported_formats: ['mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'wav', 'webm'],
        pricing: '$0.006 per minute',
        description: 'General-purpose speech recognition model for transcription and translation. Deprecated by OpenAI — shuts down 26 Feb 2027.'
      },
      {
        id: 'gpt-transcribe',
        name: 'GPT Transcribe',
        formats: ['json', 'text'],
        features: ['transcription', 'language detection', 'multilingual', 'keywords', 'languages hint'],
        max_file_size: '25MB',
        supported_formats: ['flac', 'mp3', 'mp4', 'mpeg', 'mpga', 'm4a', 'ogg', 'wav', 'webm'],
        pricing: '$0.0045 per minute',
        description: 'Successor to whisper-1 for recorded audio. Send language (one) or languages[], and optional keywords[]. No timestamps/srt/vtt.'
      }
    ]
  };

  return new Response(JSON.stringify({
    models,
    count: {
      chat: models.chat.length,
      image: models.image.length,
      audio: models.audio.length,
      total: models.chat.length + models.image.length + models.audio.length
    }
  }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

// Handle /openapi.json — complete OpenAPI 3.0 specification
function handleOpenApiJson(corsHeaders) {
  const spec = {
    openapi: '3.0.0',
    info: {
      title: 'OpenAI Worker API',
      version: '1.0.0',
      description: 'Proxy API for OpenAI services including chat completions (GPT-4, GPT-4o, GPT-5, GPT-5.1, GPT-5.2), image generation (DALL-E 2, DALL-E 3, GPT-Image-1, GPT-Image-1.5, GPT-Image-1 Mini), audio transcription (Whisper-1), and branding generation. Supports per-user encrypted API key retrieval from D1 database with fallback to system key.'
    },
    servers: [
      {
        url: 'https://openai.vegvisr.org',
        description: 'Production'
      }
    ],
    tags: [
      { name: 'Meta', description: 'Health checks, model listings, and documentation' },
      { name: 'Chat', description: 'Chat completion endpoints for GPT models' },
      { name: 'Images', description: 'Image generation with DALL-E and GPT-Image models' },
      { name: 'Audio', description: 'Audio transcription with Whisper' },
      { name: 'Branding', description: 'AI-generated branding JSON' }
    ],
    paths: {
      '/health': {
        get: {
          tags: ['Meta'],
          summary: 'Health check',
          description: 'Returns worker health status, name, and current timestamp.',
          responses: {
            200: {
              description: 'Worker is healthy',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', example: 'healthy' },
                      worker: { type: 'string', example: 'openai-worker' },
                      timestamp: { type: 'string', format: 'date-time' }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/openapi.json': {
        get: {
          tags: ['Meta'],
          summary: 'OpenAPI 3.0 specification',
          description: 'Returns this OpenAPI 3.0 JSON specification documenting all endpoints.',
          responses: {
            200: {
              description: 'OpenAPI spec',
              content: {
                'application/json': {
                  schema: { type: 'object' }
                }
              }
            }
          }
        }
      },
      '/api/docs': {
        get: {
          tags: ['Meta'],
          summary: 'API documentation (legacy)',
          description: 'Returns OpenAPI-style documentation. See /openapi.json for the canonical spec.',
          responses: {
            200: {
              description: 'API documentation JSON',
              content: {
                'application/json': {
                  schema: { type: 'object' }
                }
              }
            }
          }
        }
      },
      '/models': {
        get: {
          tags: ['Meta'],
          summary: 'List all available models',
          description: 'Returns all supported chat, image, and audio models with their capabilities, supported sizes, quality levels, and features.',
          responses: {
            200: {
              description: 'Models list with counts',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      models: {
                        type: 'object',
                        properties: {
                          chat: { type: 'array', items: { $ref: '#/components/schemas/ChatModel' } },
                          image: { type: 'array', items: { $ref: '#/components/schemas/ImageModel' } },
                          audio: { type: 'array', items: { $ref: '#/components/schemas/AudioModel' } }
                        }
                      },
                      count: {
                        type: 'object',
                        properties: {
                          chat: { type: 'integer' },
                          image: { type: 'integer' },
                          audio: { type: 'integer' },
                          total: { type: 'integer' }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/chat': {
        post: {
          tags: ['Chat'],
          summary: 'Chat completions (all models)',
          description: 'Generic chat endpoint supporting all GPT models. Specify model in request body. API key retrieved from D1 using userId, falls back to system key.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ChatRequest' }
              }
            }
          },
          responses: {
            200: { description: 'Chat completion response', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing or invalid messages array' },
            500: { description: 'API key not configured or upstream OpenAI error' }
          }
        }
      },
      '/gpt-4o': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-4o shortcut',
          description: 'Direct endpoint for GPT-4o (128K context, vision, function calling). Model is set automatically. Uses max_tokens.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelChatRequest' } } } },
          responses: {
            200: { description: 'Chat completion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-4': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-4 shortcut',
          description: 'Direct endpoint for GPT-4 (8K context). Model is set automatically. Uses max_tokens.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelChatRequest' } } } },
          responses: {
            200: { description: 'Chat completion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-5': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5 shortcut',
          description: 'Direct endpoint for GPT-5 (200K context, vision). Model is set automatically. Uses max_completion_tokens (not max_tokens).',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelChatRequest' } } } },
          responses: {
            200: { description: 'Chat completion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-5.1': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5.1 shortcut',
          description: 'Direct endpoint for GPT-5.1 (200K context). Model is set automatically. Uses max_completion_tokens (not max_tokens).',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelChatRequest' } } } },
          responses: {
            200: { description: 'Chat completion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-5.2': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5.2 shortcut',
          description: 'Direct endpoint for GPT-5.2 (200K context). Model is set automatically. Uses max_completion_tokens (not max_tokens).',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelChatRequest' } } } },
          responses: {
            200: { description: 'Chat completion', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/images/edits': {
        post: {
          tags: ['Images'],
          summary: 'Image editing with reference images',
          description:
            'Edit or compose using one to four REFERENCE IMAGES, named by https URL — the only route here that takes pictures in. ' +
            'The worker fetches each URL itself, so a caller sends short strings rather than base64; the hosts it will fetch from ' +
            'are allowlisted (vegvisr.imgix.net, photos-api.vegvisr.org, *.vegvisr.org, *.vegr.ai, every World\'s own photo host from config.photos_delivery_base, plus EXTRA_IMAGE_HOSTS). ' +
            'ORDER MATTERS: refer to them in the prompt as "the first reference image", "the second", and so on. ' +
            'Size must have both edges a multiple of 16, each at most 3840, a ratio within 1:3 to 3:1, and 655,360 to 8,294,400 total pixels. ' +
            'Quality defaults to "low" on purpose — measured, "max" costs about 15x more and takes about 8x longer for the same request ' +
            '(low $0.014, high $0.061, max $0.219 at 1024x1024). The reply carries usage, duration_ms and cost_usd so a caller can see the bill. ' +
            'Expect 30-120 seconds; a max-quality call with two references measured 99 seconds.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['prompt', 'referenceImageUrls'],
                  properties: {
                    prompt: { type: 'string', description: 'What to make. Name each reference by position, and list every feature that must be preserved.' },
                    referenceImageUrls: {
                      type: 'array',
                      items: { type: 'string', format: 'uri' },
                      minItems: 1,
                      maxItems: 4,
                      description: 'https URLs on an allowlisted host. Order is the order the prompt refers to.'
                    },
                    model: { type: 'string', enum: ['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2'], default: 'gpt-image-2.5-sunburst' },
                    size: { type: 'string', default: 'auto', description: 'WIDTHxHEIGHT with both edges a multiple of 16, or "auto".' },
                    quality: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'], default: 'low' },
                    background: { type: 'string', description: 'Set "transparent" with output_format png or webp.' },
                    output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
                    userId: { type: 'string', description: 'Resolves a per-user OpenAI key; falls back to the worker key.' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Image produced, with usage, duration_ms and cost_usd', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt, a disallowed reference host, an unfetchable reference, or an invalid size' },
            500: { description: 'API key not configured or upstream error' }
          }
        }
      },
      '/images': {
        post: {
          tags: ['Images'],
          summary: 'Image generation (all models)',
          description: 'Generate images with DALL-E 2, DALL-E 3, GPT-Image-1, GPT-Image-1.5, or GPT-Image-1 Mini. Validates model-specific size constraints.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ImageRequest' }
              }
            }
          },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt or invalid size for model' },
            500: { description: 'API key not configured or upstream error' }
          }
        }
      },
      '/dall-e-3': {
        post: {
          tags: ['Images'],
          summary: 'DALL-E 3 shortcut',
          description: 'Direct endpoint for DALL-E 3 image generation. Model is set automatically. Sizes: 1024x1024, 1024x1792, 1792x1024.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageModelRequest' } } } },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/dall-e-2': {
        post: {
          tags: ['Images'],
          summary: 'DALL-E 2 shortcut',
          description: 'Direct endpoint for DALL-E 2 image generation. Model is set automatically. Sizes: 256x256, 512x512, 1024x1024.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageModelRequest' } } } },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-image-1': {
        post: {
          tags: ['Images'],
          summary: 'GPT-Image-1 shortcut',
          description: 'Direct endpoint for GPT-Image-1. Multimodal LLM with vision and image generation. Sizes: 1024x1024, 1536x1024, 1024x1536, auto.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageModelRequest' } } } },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-image-1-mini': {
        post: {
          tags: ['Images'],
          summary: 'GPT-Image-1 Mini shortcut',
          description: 'Direct endpoint for GPT-Image-1 Mini. Lightweight, fast image generation. Sizes: 1024x1024, 1536x1024, 1024x1536, auto.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageModelRequest' } } } },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-image-1.5': {
        post: {
          tags: ['Images'],
          summary: 'GPT-Image-1.5 shortcut',
          description: 'Direct endpoint for GPT-Image-1.5. High-quality image generation. Sizes: 1024x1024, 1536x1024, 1024x1536, auto.',
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageModelRequest' } } } },
          responses: {
            200: { description: 'Image generated', content: { 'application/json': { schema: { $ref: '#/components/schemas/ImageResponse' } } } },
            400: { description: 'Missing prompt' },
            500: { description: 'API key not configured' }
          }
        }
      },
      '/audio': {
        post: {
          tags: ['Audio'],
          summary: 'Audio transcription',
          description: 'Transcribe audio files using Whisper-1. Supports mp3, mp4, mpeg, mpga, m4a, wav, webm. Max 25MB. Normalizes .opus to .ogg for OpenAI compatibility.',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary', description: 'Audio file (mp3, mp4, mpeg, mpga, m4a, wav, webm). Max 25MB.' },
                    model: { type: 'string', default: 'whisper-1', description: 'Transcription model' },
                    language: { type: 'string', description: 'ISO-639-1 language code (e.g. "en", "no", "es")' },
                    prompt: { type: 'string', description: 'Optional prompt to guide transcription style' },
                    response_format: { type: 'string', enum: ['json', 'text', 'srt', 'verbose_json', 'vtt'], default: 'json' },
                    temperature: { type: 'number', minimum: 0, maximum: 1, description: 'Sampling temperature' },
                    userId: { type: 'string', description: 'User ID for D1 key lookup' }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Transcription result',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      text: { type: 'string', description: 'Transcribed text' }
                    }
                  }
                }
              }
            },
            400: { description: 'Missing file in form data' },
            401: { description: 'API key not configured (no user key and no system key)' },
            500: { description: 'Server error' }
          }
        }
      },
      '/whisper-1': {
        post: {
          tags: ['Audio'],
          summary: 'Whisper-1 shortcut',
          description: 'Alias for /audio. Same parameters and behavior.',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary' },
                    model: { type: 'string', default: 'whisper-1' },
                    language: { type: 'string' },
                    prompt: { type: 'string' },
                    response_format: { type: 'string', enum: ['json', 'text', 'srt', 'verbose_json', 'vtt'], default: 'json' },
                    temperature: { type: 'number' },
                    userId: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Transcription result', content: { 'application/json': { schema: { type: 'object', properties: { text: { type: 'string' } } } } } },
            400: { description: 'Missing file' },
            401: { description: 'API key not configured' }
          }
        }
      },
      '/gpt-transcribe': {
        post: {
          tags: ['Audio'],
          summary: 'Transcribe with gpt-transcribe (whisper-1 successor)',
          description: 'Forces model gpt-transcribe. `language` (one code) is turned into `languages[]`; `keywords` help with names and terms. Returns json (text, languages, language = first detected code, model) or plain text. No timestamps, srt or vtt.',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary' },
                    language: { type: 'string', description: 'One ISO 639-1 code, e.g. no' },
                    'languages[]': { type: 'array', items: { type: 'string' }, description: 'Several expected languages' },
                    'keywords[]': { type: 'array', items: { type: 'string' }, description: 'Literal terms expected in the audio (no < > or line breaks)' },
                    prompt: { type: 'string' },
                    response_format: { type: 'string', enum: ['json', 'text'], default: 'json' },
                    userId: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Transcription result', content: { 'application/json': { schema: { type: 'object', properties: { text: { type: 'string' }, language: { type: 'string' }, languages: { type: 'array', items: { type: 'object', properties: { code: { type: 'string' } } } }, model: { type: 'string' } } } } } },
            400: { description: 'Missing file, or a response_format only whisper-1 has' },
            401: { description: 'API key not configured' }
          }
        }
      },
      '/branding/generate': {
        post: {
          tags: ['Branding'],
          summary: 'Generate branding JSON',
          description: 'Uses GPT-4o-mini to generate a complete branding JSON configuration including theme colors, copy text, and layout settings for a web app.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId'],
                  properties: {
                    userId: { type: 'string', description: 'User ID for D1 API key lookup (required)' },
                    brandName: { type: 'string', description: 'Name of the brand', default: '' },
                    appName: { type: 'string', description: 'Name of the application', default: 'Vegvisr Connect' },
                    audience: { type: 'string', description: 'Target audience description', default: '' },
                    prompt: { type: 'string', description: 'Additional user instructions for branding', default: '' }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Generated branding configuration',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      success: { type: 'boolean', example: true },
                      branding: {
                        type: 'object',
                        description: 'Complete branding JSON with brand, theme, copy, language, and layout sections',
                        properties: {
                          brand: {
                            type: 'object',
                            properties: {
                              name: { type: 'string' },
                              logoUrl: { type: 'string' },
                              slogan: { type: 'string' }
                            }
                          },
                          theme: {
                            type: 'object',
                            properties: {
                              background: { type: 'object' },
                              text: { type: 'object' },
                              card: { type: 'object' },
                              button: { type: 'object' }
                            }
                          },
                          copy: {
                            type: 'object',
                            properties: {
                              badge: { type: 'string' },
                              headline: { type: 'string' },
                              subheadline: { type: 'string' },
                              emailLabel: { type: 'string' },
                              emailPlaceholder: { type: 'string' },
                              cta: { type: 'string' }
                            }
                          },
                          language: { type: 'object', properties: { default: { type: 'string' } } },
                          layout: { type: 'object', properties: { showLanguageToggle: { type: 'boolean' } } }
                        }
                      }
                    }
                  }
                }
              }
            },
            400: { description: 'Missing userId' },
            500: { description: 'API key not configured, upstream error, or failed to parse branding JSON' }
          }
        }
      }
    },
    components: {
      schemas: {
        Message: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant'] },
            content: { type: 'string' }
          }
        },
        ChatRequest: {
          type: 'object',
          required: ['messages'],
          properties: {
            userId: { type: 'string', description: 'User ID for retrieving encrypted API key from D1. Falls back to system key if absent.' },
            model: { type: 'string', enum: ['gpt-4o', 'gpt-4', 'gpt-5', 'gpt-5.1', 'gpt-5.2'], default: 'gpt-4o', description: 'GPT model to use' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/Message' }, description: 'Array of chat messages' },
            temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.7 },
            max_tokens: { type: 'integer', description: 'Max tokens for GPT-4/GPT-4o. Do NOT use with GPT-5.x.' },
            max_completion_tokens: { type: 'integer', description: 'Max completion tokens for GPT-5.x models.' },
            top_p: { type: 'number', minimum: 0, maximum: 1, default: 1 },
            frequency_penalty: { type: 'number', minimum: -2, maximum: 2, default: 0 },
            presence_penalty: { type: 'number', minimum: -2, maximum: 2, default: 0 },
            stream: { type: 'boolean', default: false, description: 'Enable streaming response' },
            tools: { type: 'array', items: { type: 'object' }, description: 'Function calling tool definitions' },
            tool_choice: { description: 'Function calling mode: "auto", "none", or specific function object' }
          }
        },
        ModelChatRequest: {
          type: 'object',
          required: ['messages'],
          description: 'Request body for model-specific shortcut endpoints. Model is set by the URL path.',
          properties: {
            userId: { type: 'string', description: 'User ID for D1 key lookup' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
            temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.7 },
            max_tokens: { type: 'integer', description: 'For GPT-4/GPT-4o only' },
            max_completion_tokens: { type: 'integer', description: 'For GPT-5.x only' },
            tools: { type: 'array', items: { type: 'object' }, description: 'Function calling tool definitions' },
            tool_choice: { description: 'Function calling mode' }
          }
        },
        ChatResponse: {
          type: 'object',
          description: 'Standard OpenAI chat completion response (proxied directly)',
          properties: {
            id: { type: 'string', example: 'chatcmpl-abc123' },
            object: { type: 'string', example: 'chat.completion' },
            model: { type: 'string' },
            choices: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer' },
                  message: {
                    type: 'object',
                    properties: {
                      role: { type: 'string' },
                      content: { type: 'string' }
                    }
                  },
                  finish_reason: { type: 'string', enum: ['stop', 'length', 'tool_calls', 'content_filter'] }
                }
              }
            },
            usage: {
              type: 'object',
              properties: {
                prompt_tokens: { type: 'integer' },
                completion_tokens: { type: 'integer' },
                total_tokens: { type: 'integer' }
              }
            }
          }
        },
        ImageRequest: {
          type: 'object',
          required: ['prompt'],
          properties: {
            userId: { type: 'string', description: 'User ID for D1 key retrieval' },
            model: { type: 'string', enum: ['dall-e-2', 'dall-e-3', 'gpt-image-1', 'gpt-image-1.5', 'gpt-image-1-mini'], default: 'dall-e-3' },
            prompt: { type: 'string', maxLength: 4000 },
            size: { type: 'string', description: 'DALL-E 2: 256x256|512x512|1024x1024. DALL-E 3: 1024x1024|1024x1792|1792x1024. GPT-Image: 1024x1024|1536x1024|1024x1536|auto.', default: '1024x1024' },
            quality: { type: 'string', enum: ['standard', 'hd', 'low', 'medium', 'high', 'auto'], default: 'standard', description: 'DALL-E 3: standard|hd. GPT-Image: low|medium|high|auto.' },
            n: { type: 'integer', minimum: 1, maximum: 10, default: 1, description: 'Number of images. DALL-E 3 always generates 1.' }
          }
        },
        ImageModelRequest: {
          type: 'object',
          required: ['prompt'],
          description: 'Request body for image model shortcut endpoints. Model is set by the URL path.',
          properties: {
            prompt: { type: 'string', maxLength: 4000 },
            size: { type: 'string', default: '1024x1024' },
            quality: { type: 'string', default: 'standard' },
            apiKey: { type: 'string', description: 'Direct API key (alternative to userId-based lookup)' }
          }
        },
        ImageResponse: {
          type: 'object',
          description: 'Standard OpenAI image generation response (proxied directly)',
          properties: {
            created: { type: 'integer' },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', format: 'uri' },
                  revised_prompt: { type: 'string', description: 'Present for DALL-E 3 and GPT-Image-1' }
                }
              }
            }
          }
        },
        ChatModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            context_length: { type: 'integer' },
            max_output_tokens: { type: 'integer' },
            features: { type: 'array', items: { type: 'string' } },
            description: { type: 'string' }
          }
        },
        ImageModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            sizes: { type: 'array', items: { type: 'string' } },
            quality: { type: 'array', items: { type: 'string' } },
            features: { type: 'array', items: { type: 'string' } },
            description: { type: 'string' }
          }
        },
        AudioModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            formats: { type: 'array', items: { type: 'string' } },
            features: { type: 'array', items: { type: 'string' } },
            max_file_size: { type: 'string' },
            supported_formats: { type: 'array', items: { type: 'string' } },
            pricing: { type: 'string' },
            description: { type: 'string' }
          }
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            error: { type: 'string', description: 'Error message' },
            stack: { type: 'string', description: 'Stack trace (only on 500 errors)' }
          }
        }
      }
    }
  };

  return new Response(JSON.stringify(spec, null, 2), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

// Handle API documentation
function handleApiDocs(corsHeaders) {
  const openApiSpec = {
    openapi: '3.0.0',
    info: {
      title: 'OpenAI Worker API Documentation',
      version: '1.0.0',
      description: 'Complete OpenAI API integration with 11 models: 5 chat (GPT-4o, GPT-4, GPT-5, GPT-5.1, GPT-5.2), 5 image (DALL-E 2, DALL-E 3, GPT-Image-1, GPT-Image-1.5, GPT-Image-1 Mini), 1 audio (Whisper-1). Features userId-based encrypted key retrieval from D1 database.',
      contact: {
        name: 'Vegvisr Platform',
        url: 'https://openai.vegvisr.org'
      }
    },
    servers: [
      {
        url: 'https://openai.vegvisr.org',
        description: 'OpenAI Worker (Production)'
      }
    ],
    tags: [
      { name: 'Chat', description: 'Chat completion endpoints for GPT models' },
      { name: 'Images', description: 'Image generation with DALL-E and GPT-Image-1' },
      { name: 'Audio', description: 'Audio transcription with Whisper' },
      { name: 'Meta', description: 'Health checks and model listings' }
    ],
    paths: {
      '/health': {
        get: {
          tags: ['Meta'],
          summary: 'Health check',
          description: 'Check if worker is running',
          responses: {
            200: {
              description: 'Worker is healthy',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', example: 'healthy' },
                      worker: { type: 'string', example: 'openai-worker' },
                      timestamp: { type: 'string', format: 'date-time' }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/models': {
        get: {
          tags: ['Meta'],
          summary: 'List all available models',
          description: 'Get complete list of 8 OpenAI models with capabilities, parameters, and pricing',
          responses: {
            200: {
              description: 'Models list',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      models: {
                        type: 'object',
                        properties: {
                          chat: { type: 'array', items: { $ref: '#/components/schemas/ChatModel' } },
                          image: { type: 'array', items: { $ref: '#/components/schemas/ImageModel' } },
                          audio: { type: 'array', items: { $ref: '#/components/schemas/AudioModel' } }
                        }
                      },
                      count: { type: 'object' }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/chat': {
        post: {
          tags: ['Chat'],
          summary: 'Chat completions (all models)',
          description: 'Generic chat endpoint supporting all 5 GPT models. API key retrieved from D1 using userId.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ChatRequest' },
                examples: {
                  'gpt-4o': {
                    summary: 'GPT-4o example',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'gpt-4o',
                      messages: [{ role: 'user', content: 'Explain quantum computing in one sentence' }],
                      max_tokens: 100
                    }
                  },
                  'gpt-5.2': {
                    summary: 'GPT-5.2 example (uses max_completion_tokens)',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'gpt-5.2',
                      messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'What is AI?' }],
                      max_completion_tokens: 150
                    }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Chat completion response',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ChatResponse' }
                }
              }
            },
            400: { description: 'Missing messages array' },
            500: { description: 'API key not configured or OpenAI error' }
          }
        }
      },
      '/gpt-4o': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-4o endpoint',
          description: 'Direct endpoint for GPT-4o (128K context, vision, function calling). Uses max_tokens parameter.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'messages'],
                  properties: {
                    userId: { type: 'string', description: 'User ID for D1 key lookup' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    temperature: { type: 'number', default: 0.7, minimum: 0, maximum: 2 },
                    max_tokens: { type: 'integer', description: 'GPT-4o uses max_tokens (not max_completion_tokens)' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } }
          }
        }
      },
      '/gpt-4': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-4 endpoint',
          description: 'Direct endpoint for GPT-4 (8K context). Uses max_tokens parameter.',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'messages'],
                  properties: {
                    userId: { type: 'string' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    max_tokens: { type: 'integer' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } }
          }
        }
      },
      '/gpt-5': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5 endpoint',
          description: 'Direct endpoint for GPT-5 (200K context, vision). IMPORTANT: Uses max_completion_tokens (not max_tokens).',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'messages'],
                  properties: {
                    userId: { type: 'string' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    max_completion_tokens: { type: 'integer', description: 'GPT-5+ uses max_completion_tokens' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } }
          }
        }
      },
      '/gpt-5.1': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5.1 endpoint (Latest)',
          description: 'Direct endpoint for GPT-5.1 (200K context, latest release). IMPORTANT: Uses max_completion_tokens (not max_tokens).',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'messages'],
                  properties: {
                    userId: { type: 'string', description: 'User ID for encrypted key retrieval from D1' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    max_completion_tokens: { type: 'integer', description: 'CRITICAL: GPT-5.1 requires max_completion_tokens (max_tokens will error)' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Error if max_tokens used instead of max_completion_tokens' }
          }
        }
      },
      '/gpt-5.2': {
        post: {
          tags: ['Chat'],
          summary: 'GPT-5.2 endpoint (Latest)',
          description: 'Direct endpoint for GPT-5.2 (200K context, latest release). IMPORTANT: Uses max_completion_tokens (not max_tokens).',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['userId', 'messages'],
                  properties: {
                    userId: { type: 'string', description: 'User ID for encrypted key retrieval from D1' },
                    messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                    max_completion_tokens: { type: 'integer', description: 'CRITICAL: GPT-5.2 requires max_completion_tokens (max_tokens will error)' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatResponse' } } } },
            400: { description: 'Error if max_tokens used instead of max_completion_tokens' }
          }
        }
      },
      '/images': {
        post: {
          tags: ['Images'],
          summary: 'Image generation',
          description: 'Generate images with DALL-E 2, DALL-E 3, GPT-Image-1, GPT-Image-1.5, or GPT-Image-1 Mini. GPT Image models support size 1024x1024, 1536x1024, 1024x1536, or auto; quality low/medium/high/auto.',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ImageRequest' },
                examples: {
                  'dall-e-3': {
                    summary: 'DALL-E 3 example',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'dall-e-3',
                      prompt: 'A photorealistic sunset over mountains',
                      size: '1024x1024',
                      quality: 'hd'
                    }
                  },
                  'gpt-image-1': {
                    summary: 'GPT-Image-1 (multimodal LLM)',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'gpt-image-1',
                      prompt: 'A minimalist logo with geometric shapes',
                      size: '1024x1024'
                    }
                  },
                  'gpt-image-1.5': {
                    summary: 'GPT-Image-1.5 (high quality)',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'gpt-image-1.5',
                      prompt: 'A cinematic portrait of a fox in a misty forest',
                      size: '1024x1024',
                      quality: 'high'
                    }
                  },
                  'gpt-image-1-mini': {
                    summary: 'GPT-Image-1 Mini (fast & lightweight)',
                    value: {
                      userId: 'ca3d9d93-3b02-4e49-a4ee-43552ec4ca2b',
                      model: 'gpt-image-1-mini',
                      prompt: 'A friendly robot sketch in pencil style',
                      size: '512x512'
                    }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Image generated',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      created: { type: 'integer' },
                      data: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            url: { type: 'string', format: 'uri' },
                            revised_prompt: { type: 'string', description: 'Only for GPT-Image-1 and DALL-E 3' }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      },
      '/audio': {
        post: {
          tags: ['Audio'],
          summary: 'Audio transcription',
          description: 'Transcribe audio files using Whisper-1. Supports mp3, mp4, wav, webm. Max 25MB. API key from D1.',
          requestBody: {
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file', 'userId'],
                  properties: {
                    file: { type: 'string', format: 'binary', description: 'Audio file (mp3, mp4, wav, webm)' },
                    userId: { type: 'string', description: 'User ID for D1 key lookup' },
                    model: { type: 'string', default: 'whisper-1' },
                    language: { type: 'string', description: 'ISO-639-1 code (e.g., "en", "es")' },
                    response_format: { type: 'string', enum: ['json', 'text', 'srt', 'vtt', 'verbose_json'], default: 'json' }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'Transcription complete',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      text: { type: 'string', description: 'Transcribed text' }
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    components: {
      schemas: {
        Message: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant'] },
            content: { type: 'string' }
          }
        },
        ChatRequest: {
          type: 'object',
          required: ['userId', 'messages'],
          properties: {
            userId: {
              type: 'string',
              description: 'User ID for retrieving encrypted API key from D1 database. Falls back to system key if user has none.'
            },
            model: { type: 'string', enum: ['gpt-4o', 'gpt-4', 'gpt-5', 'gpt-5.1', 'gpt-5.2'], default: 'gpt-4o' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
            temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.7 },
            max_tokens: {
              type: 'integer',
              description: 'For GPT-4 and GPT-4o only. Do NOT use with GPT-5.x.'
            },
            max_completion_tokens: {
              type: 'integer',
              description: 'For GPT-5.x only. Required for these models.'
            },
            top_p: { type: 'number', minimum: 0, maximum: 1, default: 1 },
            frequency_penalty: { type: 'number', minimum: -2, maximum: 2, default: 0 },
            presence_penalty: { type: 'number', minimum: -2, maximum: 2, default: 0 }
          }
        },
        ChatResponse: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            model: { type: 'string' },
            choices: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  message: {
                    type: 'object',
                    properties: {
                      role: { type: 'string' },
                      content: { type: 'string' }
                    }
                  },
                  finish_reason: { type: 'string' }
                }
              }
            },
            usage: {
              type: 'object',
              properties: {
                prompt_tokens: { type: 'integer' },
                completion_tokens: { type: 'integer' },
                total_tokens: { type: 'integer' },
                completion_tokens_details: {
                  type: 'object',
                  properties: {
                    reasoning_tokens: { type: 'integer', description: 'GPT-5+ only: tokens used for reasoning' }
                  }
                }
              }
            }
          }
        },
        ImageRequest: {
          type: 'object',
          required: ['userId', 'prompt'],
          properties: {
            userId: { type: 'string', description: 'User ID for D1 key retrieval' },
            model: { type: 'string', enum: ['dall-e-2', 'dall-e-3', 'gpt-image-1', 'gpt-image-1.5', 'gpt-image-1-mini'], default: 'dall-e-3' },
            prompt: { type: 'string', maxLength: 4000 },
            size: {
              type: 'string',
              enum: [
                '256x256', '512x512', '1024x1024',
                '1024x1792', '1792x1024',
                '1024x1536', '1536x1024',
                'auto'
              ],
              description: 'DALL-E 2: 256x256, 512x512, 1024x1024. DALL-E 3: 1024x1024, 1024x1792, 1792x1024. GPT Image (1/1.5/mini): 1024x1024, 1536x1024, 1024x1536, or auto.'
            },
            quality: { type: 'string', enum: ['standard', 'hd', 'low', 'medium', 'high', 'auto'], description: 'DALL-E 3: standard|hd. GPT Image: low|medium|high|auto.' },
            n: { type: 'integer', minimum: 1, maximum: 10, description: 'DALL-E 2 only (1-10). DALL-E 3: always 1' }
          }
        },
        ChatModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            context_length: { type: 'string' },
            max_output: { type: 'string' },
            features: { type: 'array', items: { type: 'string' } },
            pricing: { type: 'object' }
          }
        },
        ImageModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            sizes: { type: 'array', items: { type: 'string' } },
            quality: { type: 'array', items: { type: 'string' } },
            features: { type: 'array', items: { type: 'string' } }
          }
        },
        AudioModel: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            formats: { type: 'array', items: { type: 'string' } },
            features: { type: 'array', items: { type: 'string' } },
            max_file_size: { type: 'string' },
            pricing: { type: 'string' }
          }
        }
      },
      securitySchemes: {
        D1Database: {
          type: 'apiKey',
          in: 'body',
          name: 'userId',
          description: 'User ID used to retrieve encrypted OpenAI API key from D1 database (vegvisr_org.user_api_keys). The key is read through user-keys-worker and used for OpenAI API calls. Falls back to env.OPENAI_API_KEY if the user has no key stored, unless the caller sent X-Require-User-Key: 1 (then the request is refused).'
        }
      }
    }
  };

  return new Response(JSON.stringify(openApiSpec, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders
    }
  });
}
