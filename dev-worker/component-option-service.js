/**
 * component-option-service.js — set one option of a served component on a live page, by asking
 * the worker that already knows how (architect 2026-12-06).
 *
 * Like publish-service.js there is NO logic of its own here. agent-worker's
 * executeSetComponentOption is the one implementation: it holds the list of options that may be
 * set (component-options.js there), decides who may (a Superadmin, or the founder of the World the
 * host belongs to), changes exactly one attribute on the component's marker, republishes the page
 * to the host it is already on, and puts the source back if that publish does not verify.
 *
 * What this file owns is the MCP-specific narrowing: the caller's own credential, read
 * server-side. Who the caller is never comes from a tool argument.
 */

import { ERR, statusForCode } from './graph-service.js'

function fail(code, message, extra = {}) {
  return { ok: false, code, status: statusForCode(code), message, ...extra }
}

async function callerToken(env, actor) {
  if (!actor?.email) return null
  const row = await env.vegvisr_org
    .prepare('SELECT emailVerificationToken FROM config WHERE email = ? LIMIT 1')
    .bind(actor.email)
    .first()
  return row?.emailVerificationToken || null
}

export async function setComponentOption(env, { host, component, option, value, instance = null, dryRun = false, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!host || !component || !option || value === undefined || value === null) {
    return fail(ERR.INVALID_INPUT, 'host, component, option and value are required.')
  }
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account for this. Sign in at vegvisr.org once, then try again.')
  }

  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/component/option', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({
        host: String(host).trim(),
        component: String(component).trim(),
        option: String(option).trim(),
        value: String(value),
        ...(Number.isInteger(instance) ? { instance } : {}),
        ...(dryRun === true ? { dryRun: true } : {}),
      }),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[component-option] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the component service: ${e.message}`)
  }

  if (!res.ok || data?.success === false) {
    const refused = /Only the founder|Superadmin|not yours to change|No signed-in user/.test(String(data?.error || ''))
    return fail(refused ? ERR.FORBIDDEN_GRAPH : ERR.INVALID_INPUT, data?.error || `The option was not set (status ${res.status}).`, {
      ...(Array.isArray(data?.options) ? { options: data.options } : {}),
      ...(Number.isInteger(data?.instances) ? { instances: data.instances } : {}),
      ...(typeof data?.sourceRestored === 'boolean' ? { sourceRestored: data.sourceRestored } : {}),
    })
  }

  return {
    ok: true,
    host: data.host || String(host).trim().toLowerCase(),
    siteUrl: data.siteUrl || `https://${String(host).trim().toLowerCase()}/`,
    graphId: data.graphId || null,
    nodeId: data.nodeId || null,
    component: data.component || String(component),
    option: data.option || String(option),
    value: data.value !== undefined ? String(data.value) : String(value),
    previous: data.previous === undefined ? null : data.previous,
    changed: data.changed === true,
    published: data.published === true,
    verified: data.verified === true,
    dryRun: data.dryRun === true,
    // Set when the republish also carried other changes that were saved to the page but not yet
    // published (a Superadmin is allowed that; a founder is refused before it can happen).
    alsoPublished: typeof data.alsoPublished === 'string' && data.alsoPublished ? data.alsoPublished : null,
    message: data.message || null,
  }
}

/**
 * The read half: which listed components are on the page a host serves, and what each option is
 * set to now. agent-worker reads the page as the caller, so who may read is who may read the
 * page's graph. Nothing is changed.
 */
export async function getComponentOptions(env, { host, actor }) {
  if (!actor) return fail(ERR.UNAUTHENTICATED, 'Authentication required.')
  if (!host) return fail(ERR.INVALID_INPUT, 'host is required.')
  if (!env.AGENT_WORKER?.fetch) {
    return fail(ERR.INTERNAL_ERROR, 'The AGENT_WORKER service binding is not configured on this worker.')
  }
  const token = await callerToken(env, actor)
  if (!token) {
    return fail(ERR.FORBIDDEN_GRAPH, 'No credential on your account for this. Sign in at vegvisr.org once, then try again.')
  }
  let res
  let data
  try {
    res = await env.AGENT_WORKER.fetch('https://agent-worker/component/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
      body: JSON.stringify({ host: String(host).trim() }),
    })
    data = await res.json().catch(() => ({}))
  } catch (e) {
    console.error('[component-option] agent-worker unreachable:', e.message)
    return fail(ERR.INTERNAL_ERROR, `Could not reach the component service: ${e.message}`)
  }
  if (!res.ok || data?.success === false) {
    const refused = /not one you can read|No signed-in user/.test(String(data?.error || ''))
    return fail(refused ? ERR.FORBIDDEN_GRAPH : ERR.INVALID_INPUT, data?.error || `The page could not be read (status ${res.status}).`)
  }
  return {
    ok: true,
    host: data.host || String(host).trim().toLowerCase(),
    siteUrl: data.siteUrl || `https://${String(host).trim().toLowerCase()}/`,
    world: data.world || null,
    publishedAt: data.publishedAt || null,
    components: (Array.isArray(data.components) ? data.components : []).map((c) => ({
      component: String(c.component),
      instance: Number(c.instance) || 1,
      instances: Number(c.instances) || 1,
      options: (Array.isArray(c.options) ? c.options : []).map((o) => ({
        option: String(o.option),
        value: String(o.value ?? ''),
        set: o.set === true,
        default: String(o.default ?? ''),
        allowed: String(o.allowed ?? ''),
        about: String(o.about ?? ''),
      })),
    })),
    canChange: data.canChange === true,
    canChangeWhy: data.canChangeWhy || null,
    message: data.message || null,
  }
}
