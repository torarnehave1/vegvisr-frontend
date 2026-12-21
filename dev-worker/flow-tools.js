/**
 * flow-tools.js — run ONE MCP tool for a VEGR Flow, as the flow's owner (2026-11-06).
 *
 * Decision (Tor Arne, 6 Nov 2026): flows use the same tools as this MCP server. An action step's
 * toolName is one of these tools, and flows-worker asks for it here over its KG_WORKER service
 * binding. So the tool, its checks and its output are exactly what Claude gets in chat — one
 * catalogue, one access control.
 *
 * How the call is made: the tool is invoked through a real McpServer + in-memory Client, built
 * the way a connected chat session is (registerTools with an auth/props context). Nothing is
 * re-implemented, so a tool cannot behave differently in a flow than in chat.
 *
 * Who the call acts as — the "flow principal":
 *   - the owner named by flows-worker, looked up in config; role from that row, never from the
 *     caller (same rule as validateAuth's x-acting-user-email on the binding path);
 *   - read scopes only (graph:read, contacts:read);
 *   - and only tools annotated readOnlyHint — with ONE exception, an approved send (2026-11-06):
 *     a tool in FLOW_SEND_TOOLS runs when, and only when, D1 shows that THIS run belongs to the
 *     owner, is live and running, has a step at the given seq claimed as "sending" for this very
 *     tool, and an earlier approval step in the same run that the owner approved. The claim is
 *     flipped to "calling" with a conditional UPDATE, so one claim sends one message. A flow
 *     e-mail goes to the owner (no cc/bcc) — or, since 2026-11-16 («Stillerom»), an e-mail or an
 *     SMS goes to a person in the owner's ContactHub: only when the claimed step, in the spec
 *     pinned for this run, is a forEach over the contacts of a list_contacts step with a fixed
 *     label, and the recipient is one of the owner's contacts carrying that label right now.
 *     Recipients are looked up, never taken from model output (VEGR Flows safety rule 3).
 *   - and a second, narrow exception, "write-own" (2026-11-10): the tools in FLOW_WRITE_OWN_TOOLS
 *     change the OWNER'S OWN graphs and nothing else — they reach nobody, publish nothing and set
 *     no password. They run without an approval, with graph:write lent for that one call; which
 *     graph may be changed is still decided by each tool's own ownership check, exactly as in
 *     chat. This is the risk class `write-own` from the VEGR Flows safety plan (rule 1), and it
 *     is what «Samtalerapport» needs to build a conversation graph from a ContactHub recording.
 *   Anything else that writes or sends is refused here, not merely discouraged by the compiler.
 *
 * Reachable only over the binding (hostname knowledge-graph-worker); the route checks that.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerTools, actorFromAuth, TRANSCRIBE_ENGINES } from './mcp/tools.js'
import { requestNodeTypes } from './mcp/server.js'
import * as gs from './graph-service.js'
import { loadModelAliases } from './flows-service.js'
import * as users from './users-service.js'
import { normalizeNoPhone } from './sms-service.js'

export const FLOW_SCOPES = ['graph:read', 'contacts:read']

/**
 * Read-only tools that sit behind a non-read scope in chat, with the scope a flow is lent for
 * that one call. preview_email renders an e-mail and sends nothing (READ_ONLY), but needs
 * chat:write because it shows what may be sent — a flow uses it so the owner approves the
 * real e-mail, not a description of it (Tor Arne, 6 Nov 2026).
 */
export const FLOW_READ_TOOL_SCOPES = {
  preview_email: 'chat:write',
  // Reading a mailbox the owner may read (own profile or granted), never marking anything:
  // the «Sjekk SMS» flow (7 Nov 2026). The tools' own access checks decide WHICH mailbox.
  sms_overview: 'chat:read',
  list_inbox: 'chat:read',
  read_inbox_email: 'chat:read',
}

/**
 * "write-own" (2026-11-10): tools that only change the flow owner's own graphs — and, since
 * 2026-11-16, add an event without guests to the owner's own calendar — with the scope
 * lent for that call. No approval — nothing here reaches another person or the public web.
 * Deliberately NOT here: publish_html_node (public), set_graph_password, move_graph_to_world,
 * anything about users, groups, contacts or node types, and every tool that sends.
 * transcribe_contact_recording writes a transcript node (and the note on the owner's own
 * ContactHub entry); it sends the audio to OpenAI — or to Cloudflare, when the person who started
 * the run had picked that transcription model in the app — as it does when the owner asks in chat.
 */
export const FLOW_WRITE_OWN_TOOLS = {
  transcribe_contact_recording: 'graph:write',
  realtime_transcribe_recording: 'graph:write',
  // 2026-12-08: copy an audio file from the owner's own connected Dropbox into their own audio
  // portfolio — reads only the owner's Dropbox, writes only the owner's portfolio.
  dropbox_to_portfolio: 'graph:write',
  create_graph: 'graph:write',
  add_node: 'graph:write',
  // 2026-11-18: many nodes and edges in one version — what a flow should use to build a graph.
  add_nodes: 'graph:write',
  update_node: 'graph:write',
  add_edge: 'graph:write',
  update_graph_metadata: 'graph:write',
  // 2026-11-16 («Stillerom»): one plain event in the owner's OWN calendar. The tool takes no
  // guests, so it reaches nobody — the same class as writing in one's own graph.
  create_calendar_event: 'graph:write',
  // 2026-12-05 (architect): images. generate_node_image fills an image placeholder in a node of
  // the owner's own graph (Workers AI, no charge); generate_image_openai stores a picture in the
  // owner's own album and returns its address (OpenAI, a charge per call — flows-worker counts it
  // against limits.maxCostUsd and never retries it). Neither reaches another person: the same
  // class as add_node. Found when a #GRPSMT flow stopped at its header-image step.
  generate_node_image: 'graph:write',
  generate_image_openai: 'graph:write',
  // 2026-12-05 (architect): the reading order of the owner's own graph — e.g. a header-image node
  // moved to the top after it was added. Changes no content.
  reorder_nodes: 'graph:write',
  // 2026-12-16: publish the owner's own graph and manage the owner's World commerce products
  // (sales/delivery graph links + Stripe test/live sync) inside VEGR Flows.
  publish_graph: 'graph:publish',
  world_products_upsert: 'graph:write',
  world_products_sync_stripe: 'graph:write',
  world_products_test_buy: 'graph:write',
  // 2026-12-18: copy an image or PDF from an HTTPS URL (e.g. Canva export) into the owner's own
  // album — writes only the owner's own album, reaches nobody.
  photos_upload_from_url: 'graph:write',
}

/** Tools a flow may run after an approval, with the one scope each needs. */
export const FLOW_SEND_TOOLS = { send_email: 'chat:write', send_sms: 'chat:write' }

/**
 * The ContactHub label a claimed send step takes its recipients from, read from the spec pinned
 * for the run — or null when the step is not a forEach over the contacts of a list_contacts step
 * with a label written in the graph. The same rule as contactSource() in flows-worker/compile.js;
 * repeated here because this worker is the one that sends, and it trusts only what D1 holds.
 */
export function contactLabelOfStep(spec, nodeId) {
  const s = spec?.steps?.[nodeId]
  const m = typeof s?.forEach === 'string' ? s.forEach.match(/^\{\{\s*([a-zA-Z0-9_-]+)\.result\.contacts\s*\}\}$/) : null
  const src = m && Object.hasOwn(spec.steps, m[1]) ? spec.steps[m[1]] : null
  if (!src || src.kind !== 'action' || src.toolName !== 'list_contacts' || src.forEach) return null
  const label = typeof src.params?.label === 'string' ? src.params.label.trim() : ''
  return label && !label.includes('{{') ? label : null
}

/**
 * Is this recipient one of the owner's ContactHub contacts with that label? Read fresh for every
 * send: a person whose label was removed after the flow started is not written to.
 */
async function isLabelledContact(env, actor, label, { email = null, phone = null }) {
  const r = await users.listContacts(env, { actor, label, limit: 200 })
  if (!r.ok) return { ok: false, error: `Could not read your ContactHub contacts with label "${label}": ${r.message || r.code || 'unknown error'}` }
  const hit = (r.contacts || []).some((c) =>
    email ? (c.emails || []).some((e) => String(e).trim().toLowerCase() === email)
      : (c.phones || []).some((p) => normalizeNoPhone(p) === phone))
  return { ok: hit }
}

/**
 * Is this send approved? Returns null when it may run, otherwise the refusal. Consumes the claim.
 */
async function checkApprovedSend(env, owner, toolName, args, approval, actor) {
  const deny = (error) => ({ ok: false, status: 403, error })
  const runId = String(approval?.runId || '')
  const seq = Number(approval?.seq)
  if (!/^[0-9a-f-]{36}$/.test(runId) || !Number.isInteger(seq) || seq < 1) return deny(`"${toolName}" sends something; a flow can run it only after an approval.`)
  const db = env.vegvisr_org
  const run = await db.prepare('SELECT owner_email, dry_run, status, spec_json FROM flow_runs WHERE id = ?').bind(runId).first().catch(() => null)
  if (!run || String(run.owner_email).toLowerCase() !== owner.email || run.dry_run !== 0 || run.status !== 'running') {
    return deny('That flow run is not a live, running run of yours.')
  }
  const row = await db.prepare('SELECT node_id, kind, status, detail_json FROM flow_run_steps WHERE run_id = ? AND seq = ?').bind(runId, seq).first().catch(() => null)
  let claimedTool = null
  try { claimedTool = JSON.parse(row?.detail_json || '{}').toolName } catch { /* not a claim */ }
  if (!row || row.kind !== 'action' || row.status !== 'sending' || claimedTool !== toolName) {
    return deny('This send was not claimed by the flow run, or it has already been made.')
  }
  const approved = await db.prepare(
    "SELECT seq FROM flow_run_steps WHERE run_id = ? AND kind = 'approval' AND status = 'approved' AND seq < ? LIMIT 1",
  ).bind(runId, seq).first().catch(() => null)
  if (!approved) return deny('No approval in this run said yes before this send.')
  // Who it goes to. The owner (e-mail only) — or a ContactHub contact with the label the claimed
  // step's own list_contacts lookup names, in the spec pinned when the run started.
  const toEmail = toolName === 'send_email' ? String(args?.toEmail || '').trim().toLowerCase() : null
  const toPhone = toolName === 'send_sms' ? normalizeNoPhone(args?.toPhone) : null
  if (toolName === 'send_email' && ((Array.isArray(args?.cc) && args.cc.length) || (Array.isArray(args?.bcc) && args.bcc.length))) {
    return deny('A flow e-mail has one recipient: no cc or bcc.')
  }
  if (toolName === 'send_sms' && !toPhone) return deny('That is not a Norwegian mobile number, so nothing was sent.')
  if (!(toolName === 'send_email' && toEmail === owner.email)) {
    let spec = null
    try { spec = JSON.parse(run.spec_json || '{}') } catch { /* no spec: no label */ }
    const label = contactLabelOfStep(spec, row.node_id)
    if (!label) {
      return deny(toolName === 'send_email'
        ? 'A flow e-mail can go to the flow\'s owner only, or — from a forEach step over a list_contacts step with a fixed label — to your ContactHub contacts with that label.'
        : 'A flow SMS can go only to your ContactHub contacts with one label: from a forEach step over a list_contacts step with a fixed label.')
    }
    const found = await isLabelledContact(env, actor, label, { email: toEmail, phone: toPhone })
    if (found.error) return deny(found.error)
    if (!found.ok) return deny(`That recipient is not one of your ContactHub contacts with label "${label}", so nothing was sent.`)
  }
  const took = await db.prepare(
    "UPDATE flow_run_steps SET status = 'calling' WHERE run_id = ? AND seq = ? AND status = 'sending'",
  ).bind(runId, seq).run().catch(() => null)
  if (!(took?.meta?.changes > 0)) return deny('This send has already been made.')
  return null
}

/** A jsonSchemaValidator that never generates code: it accepts every value (see callToolForFlow). */
const ACCEPT_OUTPUT = { getValidator: () => (input) => ({ valid: true, data: input, errorMessage: undefined }) }
const MAX_RESULT_CHARS = 200_000
const FLOW_TOOL_TIMEOUT_MS = 9 * 60 * 1000

async function loadOwner(env, email) {
  const e = String(email || '').trim().toLowerCase()
  if (!e) return null
  const row = await env.vegvisr_org
    .prepare('SELECT user_id, email, Role FROM config WHERE LOWER(email) = ? LIMIT 1')
    .bind(e)
    .first()
    .catch(() => null)
  if (!row) return null
  return { userId: row.user_id || String(row.email).toLowerCase(), email: String(row.email).toLowerCase(), role: row.Role || 'User' }
}

/**
 * Run toolName with args as `email`. Returns
 *   { ok: true, isError, structured, text }           the tool ran (it may still report an error)
 *   { ok: false, status, error }                       refused before running
 */
/**
 * May the engine e-mail the owner that a scheduled run waits for them? (Phase 2.) Only
 * send_email, only to the owner, only while THIS run is live and waiting at an approval at that
 * seq, and only once per approval (flow_notifications, INSERT OR IGNORE). This is the one send a
 * flow makes without an approval: to its owner, about itself (VEGR Flows safety rule 2).
 */
async function checkOwnerNotice(env, owner, toolName, args, notify) {
  const deny = (error) => ({ ok: false, status: 403, error })
  if (toolName !== 'send_email') return deny('Only send_email can notify the owner.')
  const runId = String(notify?.runId || '')
  const seq = Number(notify?.seq)
  if (!/^[0-9a-f-]{36}$/.test(runId) || !Number.isInteger(seq) || seq < 1) return deny('A notice names its run and step.')
  const to = String(args?.toEmail || '').trim().toLowerCase()
  if (to !== owner.email || (Array.isArray(args?.cc) && args.cc.length) || (Array.isArray(args?.bcc) && args.bcc.length)) {
    return deny('A notice goes to the flow\'s owner only.')
  }
  const db = env.vegvisr_org
  const run = await db.prepare('SELECT owner_email, dry_run, status FROM flow_runs WHERE id = ?').bind(runId).first().catch(() => null)
  if (!run || String(run.owner_email).toLowerCase() !== owner.email || run.dry_run !== 0 || run.status !== 'waiting') {
    return deny('That run is not a live run of yours waiting for an approval.')
  }
  const step = await db.prepare('SELECT kind, status FROM flow_run_steps WHERE run_id = ? AND seq = ?').bind(runId, seq).first().catch(() => null)
  if (!step || step.kind !== 'approval' || step.status !== 'waiting') return deny('That step is not an approval waiting for you.')
  const once = await db.prepare('INSERT OR IGNORE INTO flow_notifications (run_id, seq, at) VALUES (?, ?, ?)')
    .bind(runId, seq, new Date().toISOString()).run().catch(() => null)
  if (!(once?.meta?.changes > 0)) return deny('You have already been told about this approval.')
  return null
}

/**
 * The flow graph and model aliases for a SCHEDULED run (phase 2), read as the owner with the same
 * access check run_flow makes — so a flow whose graph the owner can no longer act on stops running.
 */
export async function loadFlowForOwner(env, { email, graphId }) {
  const owner = await loadOwner(env, email)
  if (!owner) return { ok: false, status: 403, error: 'The flow owner is not a registered user.' }
  if (!graphId || typeof graphId !== 'string') return { ok: false, status: 400, error: 'graphId is required.' }
  const actor = gs.normalizeActor({ valid: true, userId: owner.userId, userEmail: owner.email, userRole: owner.role, scopes: FLOW_SCOPES, authMethod: 'flow' })
  const access = await gs.checkAccess(env, actor, graphId, 'run')
  if (!access.ok) return { ok: false, status: access.status || 403, error: access.message || 'No access to the flow graph.' }
  const read = await gs.getGraph(env, graphId, { caller: actor })
  if (!read.ok) return { ok: false, status: read.status || 404, error: read.message || 'Flow graph not found.' }
  const g = read.graph
  return {
    ok: true,
    graph: { id: graphId, version: g.metadata?.version ?? null, title: g.metadata?.title || null, nodes: g.nodes, edges: g.edges },
    aliases: await loadModelAliases(env),
  }
}

export async function callToolForFlow(env, { email, toolName, args = {}, approval = null, notify = null, picks = null }) {
  if (!toolName || typeof toolName !== 'string') return { ok: false, status: 400, error: 'toolName is required.' }
  const owner = await loadOwner(env, email)
  if (!owner) return { ok: false, status: 403, error: 'The flow owner is not a registered user.' }

  // An approved send gets the one extra scope its tool needs — checked and consumed below, before it runs.
  const sendScope = (approval || notify) && FLOW_SEND_TOOLS[toolName] ? FLOW_SEND_TOOLS[toolName] : null
  // Object.hasOwn: a tool name is caller text — "constructor" must not find Object.prototype.
  const writeOwnScope = Object.hasOwn(FLOW_WRITE_OWN_TOOLS, toolName) ? FLOW_WRITE_OWN_TOOLS[toolName] : null
  const lentScope = sendScope || writeOwnScope || FLOW_READ_TOOL_SCOPES[toolName] || null
  const auth = { token: 'flow-principal', audience: 'flows-worker', scope: [...FLOW_SCOPES, ...(lentScope ? [lentScope] : [])], userId: owner.userId, clientId: 'flows-worker' }
  const props = { userId: owner.userId, email: owner.email, role: owner.role, authMethod: 'flow' }

  const server = new McpServer({ name: 'vegr-flows', version: '1.0.0' })
  // The same node types as a chat session: the built-in ones plus those registered in
  // graph_system_registry and the owner's Worlds. Without this a flow could not write a registered
  // type such as samtale-rapport, though the owner can in chat (found 2026-11-10, before it ran).
  // The picks the run was started with (the transcription model the person had chosen in the app):
  // the same thing a chat connection carries on its address. Only names on the list count.
  const runPicks = TRANSCRIBE_ENGINES.includes(picks?.transcribeEngine) ? { transcribeEngine: picks.transcribeEngine } : {}
  registerTools(server, () => ({ auth, env, props, picks: runPicks }), { nodeTypes: await requestNodeTypes(env, actorFromAuth(auth, props)) })
  // The client's default output validator is Ajv, which compiles schemas with `new Function` —
  // refused by the Workers runtime ("Code generation from strings disallowed", seen live
  // 2026-11-06). Here the client only checks what our own server, in this same process, just
  // produced from zod-validated code, so that check adds nothing: accept the output as given.
  const client = new Client({ name: 'flows-worker', version: '1.0.0' }, { jsonSchemaValidator: ACCEPT_OUTPUT })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    const { tools } = await client.listTools()
    const tool = tools.find((t) => t.name === toolName)
    if (!tool) return { ok: false, status: 404, error: `There is no tool named "${toolName}".` }
    if (tool.annotations?.readOnlyHint !== true) {
      if (sendScope) {
        const refused = approval
          ? await checkApprovedSend(env, owner, toolName, args, approval, actorFromAuth(auth, props))
          : await checkOwnerNotice(env, owner, toolName, args, notify)
        if (refused) return refused
      } else if (!writeOwnScope) {
        return { ok: false, status: 403, error: `"${toolName}" changes or sends something, so a flow cannot run it. Flows run read-only tools, tools that only change your own graphs (${Object.keys(FLOW_WRITE_OWN_TOOLS).join(', ')}), and ${Object.keys(FLOW_SEND_TOOLS).join(', ')} after an approval.` }
      }
    }
    // The MCP client gives up after 60 s by default — a long recording takes longer to transcribe
    // (seen live 2026-11-10: "MCP error -32001: Request timed out", 35 MB). A Workflow step may run
    // 10 minutes, so the tool gets just under that.
    const r = await client.callTool({ name: toolName, arguments: args && typeof args === 'object' ? args : {} }, undefined, { timeout: FLOW_TOOL_TIMEOUT_MS })
    let text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
    if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)}… [cut at ${MAX_RESULT_CHARS} chars]`
    return { ok: true, isError: r.isError === true, structured: r.structuredContent ?? null, text }
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  }
}
