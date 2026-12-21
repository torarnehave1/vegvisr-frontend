/**
 * graph-store.js — WHERE a graph's rows live.
 *
 * Until 2026-10-13 every graph lived in the platform D1 (`env.vegvisr_org`) and every function in
 * graph-service.js said so by name, 25 times. A World Founder's graphs are to live in a D1 inside
 * the founder's OWN Cloudflare account, so "which database" has to become a value that is resolved
 * per graph instead of a binding that is spelled out per statement. This file is that seam.
 *
 * A store answers a small set of graph-level questions. It is deliberately NOT "a D1": a World
 * store sits behind an HTTPS hop into another account, where six sequential statements per save
 * would be six round trips and a half-finished save would be a realistic outcome. So the write is
 * ONE call, `commit()`, and each store implements it as well as it can.
 *
 *   getRow(id)            the knowledge_graphs row, or null
 *   exists(id)            cheap existence test (no JSON blob over the wire)
 *   currentVersion(id)    MAX(version) in history — the authoritative version for save/add/metadata
 *   commit({...})         row write + history row + history trim
 *   first(sql, params)    read-only query, first row
 *   all(sql, params)      read-only query, all rows (array)
 *
 * Two implementations: D1GraphStore over a D1 binding (the platform, and — inside the World's
 * graph proxy — the World's own database), and WorldStore, which reaches a World's proxy over
 * signed HTTPS. resolveGraphStore() picks one per graph from graph_locations. The platform SQL is
 * the SQL graph-service.js ran before, statement for statement — see the note on commit() for the
 * one place four variants became one.
 */

import { signWorldGraphToken } from './world-graph-token.js'

export const HISTORY_CAP = 20
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const VERSION_SQL = `COALESCE(CAST(json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.metadata.version') AS INTEGER), 0)`

/**
 * The store methods a World graph proxy exposes over RPC. Anything not listed is unreachable from
 * outside the proxy. `first` and `all` are listed here but the proxy refuses them for anything
 * that is not a read.
 */
export const STORE_RPC_OPS = Object.freeze([
  'getRow', 'exists', 'currentVersion', 'first', 'all', 'commit',
  'insertUnversioned', 'putData', 'getAiInstructions', 'setAiInstructions',
  'historyList', 'historyVersion',
  'trashCopy', 'deleteGraph', 'purgeTrash', 'listTrash', 'getTrashEntry', 'restoreFromTrash',
  'importGraph', 'exportGraph',
])

// The stored columns of a graph row — never the generated ones (meta_area, creator_email, …),
// which SQLite computes and refuses to be given.
const GRAPH_ROW_COLUMNS = ['id', 'title', 'description', 'created_date', 'created_by', 'parent_graph_id', 'data', 'updated_at', 'user_id', 'source_app', 'ai_instructions']
const HISTORY_COLUMNS = ['id', 'graph_id', 'version', 'timestamp', 'data', 'user_id', 'source_app']

/**
 * A graph store over one D1 database holding the three graph tables. The platform's store is one;
 * a World's graph proxy runs the same class over the D1 in the founder's own account, so the SQL
 * for both lives here and only here.
 *
 *   kind     'platform' | 'world'
 *   world    the World's domain, or null
 *   atomic   commit() as one db.batch (a transaction) instead of statements in sequence. The World
 *            proxy sets it. The platform does not yet, because its commit has always been
 *            sequential and changing that is a separate decision from moving where graphs live.
 */
export class D1GraphStore {
  constructor(db, { kind = 'platform', world = null, atomic = false } = {}) {
    this.db = db
    this.kind = kind
    this.world = world
    this.atomic = atomic
  }

  async getRow(id) {
    return this.db
      .prepare('SELECT id, data, created_by, user_id, created_date, updated_at FROM knowledge_graphs WHERE id = ?')
      .bind(id)
      .first()
  }

  async exists(id) {
    const row = await this.db.prepare('SELECT id FROM knowledge_graphs WHERE id = ?').bind(id).first()
    return Boolean(row)
  }

  async currentVersion(id) {
    const row = await this.db
      .prepare('SELECT MAX(version) AS version FROM knowledge_graph_history WHERE graph_id = ?')
      .bind(id)
      .first()
    return row?.version || 0
  }

  async first(sql, params = []) {
    return this.db.prepare(sql).bind(...params).first()
  }

  async all(sql, params = []) {
    const rows = await this.db.prepare(sql).bind(...params).all()
    return rows.results || []
  }

  /**
   * Write one new version of a graph: the row, its history snapshot, and the history trim.
   *
   *   create       true = INSERT a new row, false = UPDATE the existing one
   *   data         the full graph JSON, already stringified
   *   version      the version number this write produces (goes into the history row)
   *   casVersion   when an integer, the UPDATE only lands if the stored JSON still carries this
   *                version. Zero rows changed returns { ok: false, conflict: true } and writes
   *                NO history — the caller reports VERSION_CONFLICT.
   *   title, description, createdBy, userId, sourceApp, createdDate
   *                column values. On UPDATE each is COALESCE(?, column): null leaves the column
   *                alone. That is what lets one statement stand in for the four that existed —
   *                saveGraph set all five, updateMetadata set two, addNode and updateNode set
   *                none, and passing null for "not mine to set" is the same write.
   *
   * The three statements run in sequence, not in a batch, because that is what ran before and
   * this file's first job is to change nothing. A store that is one network hop away must do
   * them atomically; this one inherits the platform's existing behaviour.
   */
  async commit(input) {
    if (this.atomic) return this.#commitAtomic(input)
    const { id, create = false, data, version, casVersion = null, userId = null, sourceApp = null } = input
    const result = await this.#rowStatement(input).run()
    // Zero rows changed means another request won the race between the caller's read and this write.
    if (!create && Number.isInteger(casVersion) && !result.meta?.changes) return { ok: false, conflict: true }

    await this.db
      .prepare('INSERT INTO knowledge_graph_history (id, graph_id, version, data, user_id, source_app) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), id, version, data, userId, sourceApp)
      .run()

    await this.#trimHistory(id)
    return { ok: true }
  }

  /** The INSERT (create) or UPDATE (with optional compare-and-swap) of the graph row. */
  #rowStatement({ id, create = false, data, casVersion = null, now, title = null, description = null, createdBy = null, userId = null, sourceApp = null, createdDate = null }) {
    if (create) {
      return this.db
        .prepare(
          `INSERT INTO knowledge_graphs (id, title, description, created_by, data, created_date, updated_at, user_id, source_app)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, title, description, createdBy, data, now, now, userId, sourceApp)
    }
    const cas = Number.isInteger(casVersion)
    const sql = `UPDATE knowledge_graphs
         SET data = ?, title = COALESCE(?, title), description = COALESCE(?, description), created_by = COALESCE(?, created_by), updated_at = ?,
             user_id = COALESCE(?, user_id), source_app = COALESCE(?, source_app), created_date = COALESCE(?, created_date)
         WHERE id = ?${cas ? `
           AND ${VERSION_SQL} = ?` : ''}`
    // createdDate: null leaves created_date alone, like the other COALESCE columns. Only
    // updateMetadata passes one (a graph that stands for something published earlier).
    const args = [data, title, description, createdBy, now, userId, sourceApp, createdDate, id]
    if (cas) args.push(casVersion)
    return this.db.prepare(sql).bind(...args)
  }

  /**
   * One transaction: row, history row, trim. The history row is inserted only if the row
   * statement just before it changed a row (`changes()`), so a compare-and-swap that lost its race
   * writes nothing at all, inside the same batch, with no second round trip to find out. Checking
   * the row's version instead is wrong: the winner already moved it to the same number, and the
   * loser then wrote a duplicate history row (caught by the test, 2026-10-15). The trim keeps the newest HISTORY_CAP
   * versions by number, which also catches up after a restore inserted many rows at once.
   */
  async #commitAtomic(input) {
    const { id, create = false, data, version, casVersion = null, userId = null, sourceApp = null } = input
    const results = await this.db.batch([
      this.#rowStatement(input),
      this.db
        .prepare(
          `INSERT INTO knowledge_graph_history (id, graph_id, version, data, user_id, source_app)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE changes() > 0`,
        )
        .bind(crypto.randomUUID(), id, version, data, userId, sourceApp),
      this.db
        .prepare('DELETE FROM knowledge_graph_history WHERE graph_id = ? AND version <= ?')
        .bind(id, version - HISTORY_CAP),
    ])
    if (!create && Number.isInteger(casVersion) && !results[0]?.meta?.changes) return { ok: false, conflict: true }
    return { ok: true }
  }

  // ── Unversioned writes ────────────────────────────────────────────────────────────────────
  // Older endpoints overwrite a graph without bumping its version or writing history
  // (/saveknowgraph, /updateknowgraph, the classifier, work notes). They are kept as they are —
  // changing them is a product decision, not a refactor — but they go through the store so a
  // graph that lives elsewhere is overwritten where it lives.

  /** INSERT a row with no history entry. */
  async insertUnversioned({ id, title = null, description = null, createdBy = null, data, now }) {
    await this.db
      .prepare('INSERT INTO knowledge_graphs (id, title, description, created_by, data, created_date, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, title, description, createdBy, data, now, now)
      .run()
  }

  /** Overwrite the JSON with no history entry. `now` null leaves updated_at untouched. */
  async putData(id, data, now = null) {
    if (now) {
      await this.db.prepare('UPDATE knowledge_graphs SET data = ?, updated_at = ? WHERE id = ?').bind(data, now, id).run()
    } else {
      await this.db.prepare('UPDATE knowledge_graphs SET data = ? WHERE id = ?').bind(data, id).run()
    }
  }

  async getAiInstructions(id) {
    const row = await this.db.prepare('SELECT ai_instructions FROM knowledge_graphs WHERE id = ?').bind(id).first()
    return row?.ai_instructions || ''
  }

  async setAiInstructions(id, instructions, now) {
    await this.db
      .prepare('UPDATE knowledge_graphs SET ai_instructions = ?, updated_at = ? WHERE id = ?')
      .bind(instructions, now, id)
      .run()
  }

  // ── History reads ─────────────────────────────────────────────────────────────────────────

  /**
   * Versions and timestamps, newest first. Returns the D1 result object ({ results, ... }), not
   * a bare array: GET /getknowgraphhistory has always put that whole object on the wire as
   * `history`, and clients read `history.results`.
   */
  async historyList(id) {
    return this.db
      .prepare(`
            SELECT version, timestamp
            FROM knowledge_graph_history
            WHERE graph_id = ?
            ORDER BY version DESC
          `)
      .bind(id)
      .all()
  }

  /** The history row for one version ({ data }), or null. */
  async historyVersion(id, version) {
    return this.db
      .prepare('SELECT data FROM knowledge_graph_history WHERE graph_id = ? AND version = ?')
      .bind(id, version)
      .first()
  }

  // ── Trash ─────────────────────────────────────────────────────────────────────────────────
  // A deleted graph is copied to graph_trash with its whole history and kept for 30 days. The
  // trash lives in the same store as the graph it came from.

  /** Copy a graph and its history into the trash, then purge expired entries. */
  async trashCopy({ id, data, deletedBy }) {
    const historyRows = await this.db
      .prepare('SELECT * FROM knowledge_graph_history WHERE graph_id = ? ORDER BY version ASC')
      .bind(id)
      .all()
    const historyJson = JSON.stringify(historyRows.results || [])

    let title = id
    try {
      const gd = JSON.parse(data)
      title = gd.metadata?.title || gd.title || id
    } catch {}

    const trashId = `trash_${id}_${Date.now()}`
    const expiresAt = new Date(Date.now() + TRASH_RETENTION_MS).toISOString()
    await this.db
      .prepare(
        `INSERT INTO graph_trash (id, graph_id, title, graph_data, graph_history, deleted_by, deleted_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)`,
      )
      .bind(trashId, id, title, data, historyJson, deletedBy, expiresAt)
      .run()
    await this.purgeTrash()
    return { trashId, expiresAt }
  }

  /** Remove a graph's history and then its row. Does not touch the trash. */
  async deleteGraph(id) {
    await this.db.prepare('DELETE FROM knowledge_graph_history WHERE graph_id = ?').bind(id).run()
    await this.db.prepare('DELETE FROM knowledge_graphs WHERE id = ?').bind(id).run()
  }

  async purgeTrash() {
    await this.db.prepare(`DELETE FROM graph_trash WHERE expires_at < datetime('now')`).run()
  }

  /** Unexpired trash entries, newest first, without the graph bodies. */
  async listTrash() {
    await this.purgeTrash()
    const rows = await this.db
      .prepare('SELECT id, graph_id, title, deleted_by, deleted_at, expires_at FROM graph_trash ORDER BY deleted_at DESC')
      .all()
    return rows.results || []
  }

  /** One unexpired trash entry with its bodies, or null. */
  async getTrashEntry(trashId) {
    return this.db
      .prepare(`SELECT * FROM graph_trash WHERE id = ? AND expires_at > datetime('now')`)
      .bind(trashId)
      .first()
  }

  /**
   * Put a trashed graph and its history back, and drop the trash entry.
   *
   * The columns are rebuilt from the graph's own JSON. Until 2026-10-13 this was
   * `INSERT OR REPLACE ... (id, data)`, which names neither `title` nor `created_by` — both
   * NOT NULL — so every restore failed with a constraint error and nothing could leave the trash.
   * The trash keeps the JSON and the history, not the row, so the row's columns have to come
   * from the metadata, the same way saveGraph fills them for a new graph. created_date is the
   * first history entry's timestamp when there is one: the original is not kept anywhere.
   */
  async restoreFromTrash(entry, now = new Date().toISOString()) {
    const history = entry.graph_history ? JSON.parse(entry.graph_history) : []
    let meta = {}
    try {
      meta = JSON.parse(entry.graph_data)?.metadata || {}
    } catch { /* an unparseable graph is restored with empty columns */ }

    await this.db
      .prepare(
        `INSERT OR REPLACE INTO knowledge_graphs (id, title, description, created_by, data, created_date, updated_at, user_id, source_app)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.graph_id,
        meta.title || entry.title || '',
        meta.description || '',
        meta.createdBy || '',
        entry.graph_data,
        history[0]?.timestamp || now,
        now,
        meta.userId || null,
        meta.createdBy || null,
      )
      .run()
    for (const h of history) {
      await this.db
        .prepare(
          'INSERT OR IGNORE INTO knowledge_graph_history (id, graph_id, version, timestamp, data, user_id, source_app) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(h.id, h.graph_id, h.version, h.timestamp, h.data, h.user_id || null, h.source_app || null)
        .run()
    }
    await this.db.prepare('DELETE FROM graph_trash WHERE id = ?').bind(entry.id).run()
  }

  // ── Moving a graph between stores (move_graph_to_world, G6) ─────────────────────────────────

  /**
   * Which of the known stored columns this database's table actually has. The test schema and
   * production have already differed (ai_instructions), so a move reads the table instead of
   * trusting a list. Generated columns are never in GRAPH_ROW_COLUMNS, so never selected.
   */
  async #rowColumns() {
    if (!this.cols) {
      const info = await this.db.prepare("SELECT name FROM pragma_table_info('knowledge_graphs')").all()
      const present = new Set((info.results || []).map((r) => r.name))
      this.cols = GRAPH_ROW_COLUMNS.filter((c) => present.has(c))
    }
    return this.cols
  }

  /** The whole graph as stored: the row's stored columns and every history row, oldest first. */
  async exportGraph(id) {
    const cols = await this.#rowColumns()
    const row = await this.db.prepare(`SELECT ${cols.join(', ')} FROM knowledge_graphs WHERE id = ?`).bind(id).first()
    if (!row) return null
    const h = await this.db
      .prepare(`SELECT ${HISTORY_COLUMNS.join(', ')} FROM knowledge_graph_history WHERE graph_id = ? ORDER BY version ASC, timestamp ASC`)
      .bind(id)
      .all()
    return { row, history: h.results || [] }
  }

  /**
   * Write an exported graph into this store as one batch — row and history, all or nothing — so a
   * move can never leave half a graph behind. Refuses an id that already exists here.
   */
  async importGraph({ row, history = [] }) {
    if (await this.exists(row.id)) throw new Error(`Graph ${row.id} already exists in this store.`)
    const here = new Set(await this.#rowColumns())
    const lost = Object.keys(row).filter((c) => row[c] != null && !here.has(c))
    if (lost.length) throw new Error(`This store's table has no column for ${lost.join(', ')}; importing would drop that data.`)
    const cols = GRAPH_ROW_COLUMNS.filter((c) => c in row && here.has(c))
    const stmts = [
      this.db
        .prepare(`INSERT INTO knowledge_graphs (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...cols.map((c) => row[c] ?? null)),
      ...history.map((h) =>
        this.db
          .prepare(`INSERT INTO knowledge_graph_history (${HISTORY_COLUMNS.join(', ')}) VALUES (${HISTORY_COLUMNS.map(() => '?').join(', ')})`)
          .bind(...HISTORY_COLUMNS.map((c) => h[c] ?? null)),
      ),
    ]
    await this.db.batch(stmts)
    return { ok: true, history: history.length }
  }

  /** History is capped at 20 versions per graph — drop the oldest once over. */
  async #trimHistory(id) {
    const countResult = await this.db
      .prepare('SELECT COUNT(*) AS count FROM knowledge_graph_history WHERE graph_id = ?')
      .bind(id)
      .first()
    if (countResult?.count > HISTORY_CAP) {
      await this.db
        .prepare(
          'DELETE FROM knowledge_graph_history WHERE graph_id = ? AND version = (SELECT MIN(version) FROM knowledge_graph_history WHERE graph_id = ?)',
        )
        .bind(id, id)
        .run()
    }
  }
}

/** The name graph-service and the tests have always used for the platform's store. */
export const PlatformStore = D1GraphStore

/** The platform's own store. Listings and searches that span every graph start here. */
export function platformStore(env) {
  return new D1GraphStore(env.vegvisr_org)
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// World stores — graphs that live in a World Founder's own Cloudflare account (G3, 2026-10-15)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A routing failure with a code graph-service maps to its own error vocabulary. */
export class GraphStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * The same methods as D1GraphStore, each one a signed RPC to the World's graph proxy, which runs
 * D1GraphStore over the World's own database. Errors are thrown, never returned as data: a write
 * that may or may not have landed must stop the caller, not be reported as a result.
 */
export class WorldStore {
  constructor(env, row) {
    this.env = env
    this.kind = 'world'
    this.world = row.domain
    this.endpoint = row.endpoint_base
  }

  async rpc(op, args) {
    // A store reached through a READ share (graph_shares.mode = 'read') carries readOnly: every
    // op that changes the store is refused here, the one place all World store calls pass.
    if (this.readOnly && !readOnlyAllows(op, args)) {
      throw new GraphStoreError('FORBIDDEN_GRAPH', `This graph is in ${this.world} and shared ${this.sharedVia ? `with ${this.sharedVia} ` : ''}for reading only, so it cannot be changed from there.`)
    }
    if (!this.env.WORLD_GRAPH_SIGNING_KEY) {
      throw new GraphStoreError('STORE_UNAVAILABLE', `This worker cannot sign requests to the graph store of ${this.world}.`)
    }
    const body = JSON.stringify({ op, args })
    const token = await signWorldGraphToken(this.env.WORLD_GRAPH_SIGNING_KEY, { aud: this.world, op, body })
    let res, out
    try {
      res = await fetch(`${this.endpoint}/__graphs/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body,
      })
      out = await res.json()
    } catch (e) {
      throw new GraphStoreError('STORE_UNAVAILABLE', `The graph store of ${this.world} did not answer (${e.message}). Nothing was stored anywhere else.`)
    }
    if (!res.ok || !out?.ok) {
      throw new GraphStoreError('STORE_UNAVAILABLE', `The graph store of ${this.world} refused ${op}: ${out?.error || `HTTP ${res.status}`}. Nothing was stored anywhere else.`)
    }
    return out.result
  }
}
for (const op of STORE_RPC_OPS) {
  WorldStore.prototype[op] = function (...args) {
    return this.rpc(op, args)
  }
}

// Reads that treat a table that does not exist yet as "no row": before the first World store is
// provisioned, graph_locations and world_graph_stores simply are not there, and every graph is
// the platform's. Any OTHER failure is an error — rule 2 of the plan: a registry that cannot be
// read must never be taken to mean "platform", or a World graph would be written to the platform.
async function registryRead(env, sql, params) {
  try {
    return await env.vegvisr_org.prepare(sql).bind(...params).first()
  } catch (e) {
    if (/no such table/i.test(e.message)) return null
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
  }
}

const LIVE_STORE_STATES = new Set(['provisioned', 'active'])

async function worldStoreRow(env, domain) {
  const row = await registryRead(env, 'SELECT * FROM world_graph_stores WHERE domain = ?', [String(domain).toLowerCase()])
  if (!row) return null
  if (!LIVE_STORE_STATES.has(row.status)) {
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph store of ${row.domain} is ${row.status}.`)
  }
  return row
}

/**
 * A system owner (a row in system_owners) runs the platform for every World — sets up stores,
 * migrates data, trains founders — so may reach every World's graphs in their own right,
 * whatever their role says (2026-10-15). A missing table means no system owners.
 */
export async function isSystemOwner(env, actor) {
  if (!actor || !actor.email) return false
  const row = await registryRead(env, 'SELECT 1 AS ok FROM system_owners WHERE LOWER(email) = ? LIMIT 1', [actor.email])
  return Boolean(row)
}

/**
 * Strict World ownership: Systemowner or the World's founder/account holder.
 * Only an owner may create, edit, or revoke world_access_grants (prevents transitive re-sharing).
 */
export async function isWorldOwner(env, actor, domain) {
  if (!actor || actor.anonymous || !actor.email) return false
  if (await isSystemOwner(env, actor)) return true
  const row = await registryRead(
    env,
    'SELECT 1 AS ok FROM world_founders WHERE domain = ? AND (LOWER(founder_email) = ? OR LOWER(COALESCE(account_holder_email, \'\')) = ?) LIMIT 1',
    [String(domain).toLowerCase(), actor.email.toLowerCase(), actor.email.toLowerCase()],
  )
  return Boolean(row)
}

/**
 * Who RUNS a World: a system owner, the World's founder or account holder, or a specific named
 * user holding an active delegated 'world' grant with permission = 'manage'. An actor with no
 * identity — a trusted origin, a service binding that names no user — never may.
 */
export async function mayManageWorld(env, actor, domain) {
  if (await isWorldOwner(env, actor, domain)) return true
  const g = await worldGrantFor(env, actor, domain)
  return g?.permission === 'manage'
}

/**
 * The tag that says "member of this World": world_founders.meta_area_tag when the registry names
 * one (#IAMAZING), else the domain's first label by convention (nibi.no → #NIBI). Uppercase, with
 * its hash. `founderRow` is a world_founders row, or null/undefined when there is none.
 */
export function worldTagOf(domain, founderRow) {
  const named = String(founderRow?.meta_area_tag || '').trim().replace(/^#/, '')
  const stem = named || String(domain || '').trim().split('.')[0]
  return stem ? `#${stem.toUpperCase()}` : null
}

/**
 * The group tags on a person's account (config.group_tags, "#NIBI #NIBI-OKONOMI"), as a Set of
 * uppercase tags. Whole tags only: #NIBI-OKONOMI is not #NIBI. A missing table or column means no
 * tags — membership fails closed; any other failure is an error.
 */
async function groupTagsOf(env, email) {
  if (!email) return new Set()
  let row
  try {
    row = await env.vegvisr_org.prepare('SELECT group_tags FROM config WHERE LOWER(email) = ? LIMIT 1').bind(String(email).toLowerCase()).first()
  } catch (e) {
    if (/no such (table|column)/i.test(e.message)) return new Set()
    throw new GraphStoreError('STORE_UNAVAILABLE', `The member registry could not be read: ${e.message}`)
  }
  return new Set(String(row?.group_tags || '').toUpperCase().split(/\s+/).filter(Boolean))
}

/** Does this person carry the World's tag — are they a member of it? */
async function isWorldMember(env, actor, domain) {
  if (!actor?.email) return false
  const d = String(domain).toLowerCase()
  const founderRow = await registryRead(env, 'SELECT * FROM world_founders WHERE domain = ? LIMIT 1', [d])
  const tag = worldTagOf(d, founderRow)
  return Boolean(tag) && (await groupTagsOf(env, actor.email)).has(tag)
}

/**
 * Who may reach a World's graphs: whoever runs it (mayManageWorld), and every MEMBER of it — a
 * person whose account carries the World's tag (owner decision 2026-11-12: the tag gives full
 * access, in every World). A World's graphs are shared by its members: there is no per-graph
 * ownership inside a World store, so a member reads and changes all of them.
 */
export async function mayUseWorld(env, actor, domain) {
  if (!actor || actor.anonymous || (!actor.email && !actor.isSuperadmin)) return false
  if (await mayManageWorld(env, actor, domain)) return true
  return isWorldMember(env, actor, domain)
}

/**
 * A World's store for the PLATFORM's own reads of a World's system graphs — its node-type
 * registry (node-type-registry.js), read for anonymous viewers of a published World page.
 * No actor check: a caller must expose only what is public by contract (approved renderers),
 * and must never write through it. null when the World has no live store.
 */
export async function systemWorldStore(env, domain) {
  const row = await worldStoreRow(env, domain).catch((e) => {
    if (e instanceof GraphStoreError) return null
    throw e
  })
  return row ? new WorldStore(env, row) : null
}

async function authorizedWorldStore(env, row, actor, graphId) {
  if ((await isWorldOwner(env, actor, row.domain)) || (await isWorldMember(env, actor, row.domain))) {
    return new WorldStore(env, row)
  }
  // Delegated full-World grant (scope_type = 'world') for a named user or grantee World.
  const wg = await worldGrantFor(env, actor, row.domain)
  if (wg) {
    const store = new WorldStore(env, row)
    store.sharedVia = wg.via
    store.readOnly = wg.permission === 'read'
    store.blockMedia = !wg.includeMedia
    return store
  }
  // Not a member or delegated user of the World that holds the graph — check graph-level shares
  // (graph_shares) and granular grants (graph, graph_set, meta_area).
  if (graphId) {
    const [share, grant] = await Promise.all([
      shareFor(env, actor, graphId),
      grantForGraph(env, actor, row, graphId),
    ])
    const best = pickBestAccess(
      share ? { via: share.world, permission: share.mode, includeMedia: false } : null,
      grant,
    )
    if (best) {
      const store = new WorldStore(env, row)
      store.sharedVia = best.via
      store.readOnly = best.permission === 'read'
      store.blockMedia = !best.includeMedia
      return store
    }
  }
  throw new GraphStoreError(
    'FORBIDDEN_GRAPH',
    graphId
      ? `Graph ${graphId} is stored in the World ${row.domain}, and this request is not signed in as a member of that World.`
      : `Only members of ${row.domain} (people carrying its tag), its founder or a delegated Superadmin may store graphs there.`,
  )
}

/**
 * The store that holds — or, for a graph about to be created, will hold — a graph.
 *
 *   graphId   route by where the graph lives (graph_locations); no row means the platform
 *   world     a NEW graph is to be created in this World's store (an explicit choice)
 *   actor     who is asking. Required to reach a World store at all; ignored for the platform,
 *             whose own access rules are unchanged. Omitting it is the same as being anonymous.
 *
 * Throws GraphStoreError: FORBIDDEN_GRAPH when the actor may not use that World, INVALID_INPUT
 * for a World with no graph store, STORE_UNAVAILABLE when the registry cannot be read.
 */
export async function resolveGraphStore(env, { graphId = null, world = null, actor = null, allowPublished = false } = {}) {
  if (world) {
    const row = await worldStoreRow(env, world)
    if (!row) throw new GraphStoreError('INVALID_INPUT', `${world} has no graph store. Provision it with provision_world_graphs first.`)
    return authorizedWorldStore(env, row, actor, null)
  }
  if (graphId) {
    const loc = await registryRead(env, 'SELECT world_domain, status FROM graph_locations WHERE graph_id = ?', [graphId])
    if (loc && loc.status !== 'moved_out') {
      const row = await worldStoreRow(env, loc.world_domain)
      if (!row) throw new GraphStoreError('STORE_UNAVAILABLE', `Graph ${graphId} is located in ${loc.world_domain}, which has no graph store registered.`)
      try {
        return await authorizedWorldStore(env, row, actor, graphId)
      } catch (err) {
        if (allowPublished && err instanceof GraphStoreError && err.code === 'FORBIDDEN_GRAPH') {
          const pubStore = new WorldStore(env, row)
          pubStore.readOnly = true
          const graphRow = await pubStore.getRow(graphId)
          if (graphRow) {
            let meta = {}
            try {
              meta = JSON.parse(graphRow.data)?.metadata || {}
            } catch {
              /* unparseable JSON is not published */
            }
            if (meta.publicationState === 'published') {
              pubStore.publishedPublic = true
              return pubStore
            }
          }
        }
        throw err
      }
    }
  }
  return platformStore(env)
}

// ── The locator: which World holds a graph. Ids only — no title, owner or content (decided 2026-10-13).

const LOCATOR_DDL = `CREATE TABLE IF NOT EXISTS graph_locations (
  graph_id TEXT PRIMARY KEY,
  world_domain TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`

/**
 * Claim an id for a World BEFORE its row is written there. A graph whose World commit succeeds
 * but whose locator write fails would be unreachable; a pending locator with no graph behind it
 * is merely a dangling id, and dropLocation() clears it when the commit fails.
 */
export async function reserveLocation(env, graphId, domain, now = new Date().toISOString()) {
  await env.vegvisr_org.prepare(LOCATOR_DDL).run()
  await env.vegvisr_org
    .prepare("INSERT INTO graph_locations (graph_id, world_domain, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)")
    .bind(graphId, domain, now, now)
    .run()
}

export async function activateLocation(env, graphId, now = new Date().toISOString()) {
  await env.vegvisr_org.prepare("UPDATE graph_locations SET status = 'active', updated_at = ? WHERE graph_id = ?").bind(now, graphId).run()
}

// A World-to-World move: point an already-located graph at another World in ONE update, after the
// copy there has been verified. Until this runs every read still goes to the old World.
export async function relocateGraph(env, graphId, domain, now = new Date().toISOString()) {
  const r = await env.vegvisr_org
    .prepare("UPDATE graph_locations SET world_domain = ?, status = 'active', updated_at = ? WHERE graph_id = ?")
    .bind(domain, now, graphId)
    .run()
  if (!r?.meta?.changes) throw new GraphStoreError('STORE_UNAVAILABLE', `Graph ${graphId} has no location row to move.`)
}

export async function dropPendingLocation(env, graphId) {
  await env.vegvisr_org.prepare("DELETE FROM graph_locations WHERE graph_id = ? AND status = 'pending'").bind(graphId).run()
}

export async function setLocationStatus(env, graphId, status, now = new Date().toISOString()) {
  await env.vegvisr_org.prepare('UPDATE graph_locations SET status = ?, updated_at = ? WHERE graph_id = ?').bind(status, now, graphId).run()
}

/**
 * Every World store this actor may use — for listings, searches and the trash, which have no
 * graph id to route by and so must ask each store the actor can see. A Superadmin sees every live
 * store; a founder, account holder or member (see mayUseWorld) sees their own World's; anyone
 * else, none.
 */
export async function worldStoresFor(env, actor) {
  if (!actor || actor.anonymous || !actor.email) return []
  const seesAll = await isSystemOwner(env, actor)
  let rows
  try {
    rows = (await env.vegvisr_org.prepare("SELECT * FROM world_graph_stores WHERE status IN ('provisioned', 'active') ORDER BY domain").all()).results || []
  } catch (e) {
    if (/no such table/i.test(e.message)) return []
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
  }
  const delegated = new Map()
  if (!seesAll && rows.length) {
    // One read of the founder rows and one of the person's tags, not one of each per World.
    let founders
    try {
      founders = (await env.vegvisr_org.prepare('SELECT * FROM world_founders').all()).results || []
    } catch (e) {
      if (!/no such table/i.test(e.message)) throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
      founders = []
    }
    const tags = await groupTagsOf(env, actor.email)
    const grants = await activeWorldGrantsForActor(env, actor)
    for (const g of grants) {
      if (g.scope_type !== 'world') continue
      const d = String(g.source_world || '').toLowerCase()
      const prev = delegated.get(d)
      delegated.set(d, pickBestAccess(prev, { via: g.grantee_type === 'user' ? `delegated:${g.grantee_id}` : g.grantee_id, permission: g.permission, includeMedia: Boolean(g.include_media) }))
    }
    const nativeDomains = new Set()
    rows = rows.filter((row) => {
      const mine = founders.filter((f) => String(f.domain || '').toLowerCase() === row.domain)
      if (mine.some((f) => [f.founder_email, f.account_holder_email].some((e) => String(e || '').toLowerCase() === actor.email))) {
        nativeDomains.add(row.domain)
        return true
      }
      if (tags.has(worldTagOf(row.domain, mine[0]))) {
        nativeDomains.add(row.domain)
        return true
      }
      return delegated.has(row.domain)
    })
    return rows.map((row) => {
      const store = new WorldStore(env, row)
      if (!nativeDomains.has(row.domain) && delegated.has(row.domain)) {
        const d = delegated.get(row.domain)
        store.sharedVia = d.via
        store.readOnly = d.permission === 'read'
        store.blockMedia = !d.includeMedia
      }
      return store
    })
  }
  return rows.map((row) => new WorldStore(env, row))
}

// ── Sharing a World's graph with another World (owner decision 2026-11-19) ──────────────────────
//
// A graph stays in the store of the World that holds it. A row here lets every member of ANOTHER
// World reach it too: mode 'read' through a read-only store (WorldStore.rpc), 'write' as a member
// would. Only graphs in a World store are shared (the platform keeps its own rules). Any member of
// the holding World may share; the row follows the graph id, so a move keeps it.

export const SHARE_READ_OPS = new Set(['getRow', 'exists', 'currentVersion', 'first', 'all', 'getAiInstructions', 'historyList', 'historyVersion', 'exportGraph'])
export const SHARE_MODES = Object.freeze(['read', 'write'])

// first/all take SQL: through a read-only store only a SELECT (or WITH … SELECT) may pass.
// Note: SQLite's REPLACE(str, a, b) is a read-only string function (used by metaAreaTagFilter);
// only REPLACE INTO / OR REPLACE is a write statement.
export function readOnlyAllows(op, args) {
  if (!SHARE_READ_OPS.has(op)) return false
  if (op !== 'first' && op !== 'all') return true
  const sql = String(args?.[0] || '')
  return (
    /^\s*(SELECT|WITH)\b/i.test(sql) &&
    !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(sql) &&
    !/\bREPLACE\s+INTO\b/i.test(sql) &&
    !/\bOR\s+REPLACE\b/i.test(sql)
  )
}

const SHARES_DDL = `CREATE TABLE IF NOT EXISTS graph_shares (
  graph_id TEXT NOT NULL,
  world_domain TEXT NOT NULL,
  mode TEXT NOT NULL,
  shared_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (graph_id, world_domain)
)`

async function sharesRead(env, sql, params = []) {
  try {
    return (await env.vegvisr_org.prepare(sql).bind(...params).all()).results || []
  } catch (e) {
    if (/no such table/i.test(e.message)) return []
    throw new GraphStoreError('STORE_UNAVAILABLE', `The share registry could not be read: ${e.message}`)
  }
}

/** Every World this actor is a member of, founds or holds the account of (lowercase domains). */
export async function worldsOfActor(env, actor) {
  if (!actor || actor.anonymous || !actor.email) return new Set()
  let founders
  try {
    founders = (await env.vegvisr_org.prepare('SELECT * FROM world_founders').all()).results || []
  } catch (e) {
    if (/no such table/i.test(e.message)) return new Set()
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
  }
  const tags = await groupTagsOf(env, actor.email)
  const out = new Set()
  for (const f of founders) {
    const d = String(f.domain || '').toLowerCase()
    if (!d) continue
    if ([f.founder_email, f.account_holder_email].some((e) => String(e || '').toLowerCase() === actor.email) || tags.has(worldTagOf(d, f))) out.add(d)
  }
  // Vegvisr.org Plattform (vegvisr.org) membership: platform Superadmins or users explicitly
  // tagged #VEGVISR / #VEGVISR.ORG. Never all signed-in users, so World graphs shared back to
  // vegvisr.org do not leak into external World members' accounts or #CHAT-REGLER rules.
  if (actor.isSuperadmin || tags.has('#VEGVISR') || tags.has('#VEGVISR.ORG') || tags.has('VEGVISR')) {
    out.add(PLATFORM_WORLD)
  }
  return out
}

/** The share that lets this actor reach a graph, or null. 'write' wins over 'read'. */
export async function shareFor(env, actor, graphId) {
  if (!actor || actor.anonymous || !actor.email) return null
  const rows = await sharesRead(env, 'SELECT world_domain, mode FROM graph_shares WHERE graph_id = ?', [graphId])
  if (!rows.length) return null
  const mine = await worldsOfActor(env, actor)
  const hits = rows.filter((r) => mine.has(String(r.world_domain).toLowerCase()))
  if (!hits.length) return null
  const best = hits.find((r) => r.mode === 'write') || hits[0]
  return { world: best.world_domain, mode: best.mode === 'write' ? 'write' : 'read' }
}

/** Every share of these graphs (all when ids is null): Map graphId → [{ world, mode, sharedBy, createdAt }]. */
export async function sharesOf(env, ids = null) {
  const rows = await sharesRead(env, 'SELECT graph_id, world_domain, mode, shared_by, created_at FROM graph_shares ORDER BY world_domain')
  const want = ids ? new Set(ids) : null
  const out = new Map()
  for (const r of rows) {
    if (want && !want.has(r.graph_id)) continue
    const list = out.get(r.graph_id) || []
    list.push({ world: r.world_domain, mode: r.mode === 'write' ? 'write' : 'read', sharedBy: r.shared_by || null, createdAt: r.created_at })
    out.set(r.graph_id, list)
  }
  return out
}

/**
 * Graphs shared INTO the actor's Worlds that sit in a store the actor cannot otherwise use:
 * Map holdingWorld → [{ graphId, via, mode }]. For listings, which must ask those stores by id.
 */
export async function sharedInFor(env, actor, ownStores) {
  const mine = await worldsOfActor(env, actor)
  if (!mine.size) return new Map()
  const rows = await sharesRead(
    env,
    "SELECT s.graph_id, s.world_domain, s.mode, l.world_domain AS home FROM graph_shares s JOIN graph_locations l ON l.graph_id = s.graph_id WHERE l.status = 'active'",
  )
  const own = new Set(ownStores.map((s) => s.world))
  const out = new Map()
  for (const r of rows) {
    if (!mine.has(String(r.world_domain).toLowerCase()) || own.has(r.home)) continue
    const list = out.get(r.home) || []
    const had = list.find((x) => x.graphId === r.graph_id)
    if (had) {
      if (r.mode === 'write') had.mode = 'write'
      continue
    }
    list.push({ graphId: r.graph_id, via: r.world_domain, mode: r.mode === 'write' ? 'write' : 'read' })
    out.set(r.home, list)
  }
  return out
}

/** A live World store by domain, for reading graphs shared out of it (callers have checked the share). */
export async function sharedWorldStore(env, domain) {
  const row = await worldStoreRow(env, domain).catch((e) => {
    if (e instanceof GraphStoreError) return null
    throw e
  })
  if (!row) return null
  const store = new WorldStore(env, row)
  store.readOnly = true
  return store
}

/** Canonical World id for the shared platform D1 store (Vegvisr.org Plattform). */
export const PLATFORM_WORLD = 'vegvisr.org'

/** Is this a World in the registry (world_founders), or the Vegvisr.org Plattform? Lowercase domain, or null. */
export async function knownWorld(env, domain) {
  const d = String(domain || '').trim().toLowerCase()
  if (!d) return null
  if (d === PLATFORM_WORLD || d === 'vegvisr.org plattform' || d === 'platform') return PLATFORM_WORLD
  const row = await registryRead(env, 'SELECT domain FROM world_founders WHERE LOWER(domain) = ? LIMIT 1', [d])
  return row ? d : null
}

export async function putShare(env, { graphId, world, mode, sharedBy, now = new Date().toISOString() }) {
  await env.vegvisr_org.prepare(SHARES_DDL).run()
  await env.vegvisr_org
    .prepare('INSERT INTO graph_shares (graph_id, world_domain, mode, shared_by, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (graph_id, world_domain) DO UPDATE SET mode = excluded.mode, shared_by = excluded.shared_by, created_at = excluded.created_at')
    .bind(graphId, world, mode, sharedBy || null, now)
    .run()
}

export async function dropShare(env, { graphId, world }) {
  try {
    const r = await env.vegvisr_org.prepare('DELETE FROM graph_shares WHERE graph_id = ? AND world_domain = ?').bind(graphId, world).run()
    return Boolean(r?.meta?.changes)
  } catch (e) {
    if (/no such table/i.test(e.message)) return false
    throw new GraphStoreError('STORE_UNAVAILABLE', `The share registry could not be written: ${e.message}`)
  }
}

// ── Granular World Sharing (world_access_grants, locked 2026-12-11) ─────────────────────────────
//
// Unified grant table covering all four sharing levels:
//   1. 'graph'     — one graphId
//   2. 'graph_set' — JSON array of graphIds
//   3. 'meta_area' — dynamic #META_AREA tag in source_world
//   4. 'world'     — full World delegation to a named Superadmin (default 30-day expiry)
//
// Invariants: default-deny, owner-only grant/revoke (no transitive re-sharing), instant revoke
// and expiry check on every read, audio/recording nodes blocked unless include_media = 1.

export const GRANT_SCOPES = Object.freeze(['graph', 'graph_set', 'meta_area', 'world'])
export const GRANT_GRANTEE_TYPES = Object.freeze(['world', 'user'])
export const GRANT_PERMISSIONS = Object.freeze(['read', 'write', 'manage'])
export const DEFAULT_WORLD_DELEGATION_DAYS = 30

const GRANTS_DDL = `CREATE TABLE IF NOT EXISTS world_access_grants (
  id TEXT PRIMARY KEY,
  source_world TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_value TEXT NOT NULL,
  grantee_type TEXT NOT NULL,
  grantee_id TEXT NOT NULL,
  permission TEXT NOT NULL DEFAULT 'read',
  include_media INTEGER NOT NULL DEFAULT 0,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
)`

const PERM_RANK = { read: 1, write: 2, manage: 3 }

function pickBestAccess(a, b) {
  if (!a) return b || null
  if (!b) return a
  const ra = PERM_RANK[a.permission] || 0
  const rb = PERM_RANK[b.permission] || 0
  const best = rb > ra ? b : a
  return { ...best, includeMedia: Boolean(a.includeMedia || b.includeMedia) }
}

function normGrantTag(s) {
  const t = String(s || '').trim().replace(/^#+/, '').toUpperCase()
  return t ? `#${t}` : ''
}

function metaAreaHasTag(metaArea, wantTag) {
  if (!metaArea || !wantTag) return false
  const want = normGrantTag(wantTag)
  const parts = String(metaArea)
    .split(/[\s,]+/)
    .map((p) => normGrantTag(p))
    .filter(Boolean)
  return parts.includes(want)
}

async function grantsRead(env, sql, params = []) {
  try {
    return (await env.vegvisr_org.prepare(sql).bind(...params).all()).results || []
  } catch (e) {
    if (/no such table/i.test(e.message)) return []
    throw new GraphStoreError('STORE_UNAVAILABLE', `The grant registry could not be read: ${e.message}`)
  }
}

/** All active (non-revoked, non-expired) grants that apply to this actor (by email or member Worlds). */
export async function activeWorldGrantsForActor(env, actor, now = new Date().toISOString()) {
  if (!actor || actor.anonymous || !actor.email) return []
  const email = String(actor.email).toLowerCase()
  const mine = await worldsOfActor(env, actor)
  const rows = await grantsRead(
    env,
    'SELECT * FROM world_access_grants WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    [now],
  )
  return rows.filter((g) => {
    if (g.grantee_type === 'user') return String(g.grantee_id || '').toLowerCase() === email
    if (g.grantee_type === 'world') return mine.has(String(g.grantee_id || '').toLowerCase())
    return false
  })
}

/** Active full-World ('world') grant for this actor on `domain`, or null. */
export async function worldGrantFor(env, actor, domain, now = new Date().toISOString()) {
  const d = String(domain || '').toLowerCase()
  if (!d) return null
  const grants = await activeWorldGrantsForActor(env, actor, now)
  let best = null
  for (const g of grants) {
    if (g.scope_type !== 'world' || String(g.source_world || '').toLowerCase() !== d) continue
    best = pickBestAccess(best, {
      via: g.grantee_type === 'user' ? `delegated:${g.grantee_id}` : g.grantee_id,
      permission: g.permission,
      includeMedia: Boolean(g.include_media),
    })
  }
  return best
}

/** Active graph / graph_set / dynamic meta_area grant for `graphId` in `row.domain`, or null. */
export async function grantForGraph(env, actor, worldRow, graphId, now = new Date().toISOString()) {
  if (!actor || actor.anonymous || !actor.email || !graphId) return null
  const d = String(worldRow.domain || '').toLowerCase()
  const grants = (await activeWorldGrantsForActor(env, actor, now)).filter(
    (g) => String(g.source_world || '').toLowerCase() === d && g.scope_type !== 'world',
  )
  if (!grants.length) return null

  let best = null
  const metaGrants = []
  for (const g of grants) {
    const via = g.grantee_type === 'user' ? `grant:${g.grantee_id}` : g.grantee_id
    if (g.scope_type === 'graph' && g.scope_value === graphId) {
      best = pickBestAccess(best, { via, permission: g.permission, includeMedia: Boolean(g.include_media) })
    } else if (g.scope_type === 'graph_set') {
      try {
        const ids = JSON.parse(g.scope_value || '[]')
        if (Array.isArray(ids) && ids.includes(graphId)) {
          best = pickBestAccess(best, { via, permission: g.permission, includeMedia: Boolean(g.include_media) })
        }
      } catch {
        /* ignore malformed graph_set */
      }
    } else if (g.scope_type === 'meta_area') {
      metaGrants.push({ g, via })
    }
  }

  // Dynamic meta_area check: inspect the graph's live metaArea in its holding WorldStore.
  if (metaGrants.length) {
    try {
      const probe = new WorldStore(env, worldRow)
      probe.readOnly = true
      const rec = await probe.first("SELECT json_extract(data, '$.metadata.metaArea') AS ma FROM knowledge_graphs WHERE id = ?", [graphId])
      const ma = rec?.ma || ''
      for (const { g, via } of metaGrants) {
        if (metaAreaHasTag(ma, g.scope_value)) {
          best = pickBestAccess(best, { via: `${via} (${g.scope_value})`, permission: g.permission, includeMedia: Boolean(g.include_media) })
        }
      }
    } catch {
      /* fail closed if store read fails */
    }
  }
  return best
}

/** Active grant on the platform World ('vegvisr.org') for a platform graph, or null. */
export async function platformGrantForGraph(env, actor, graphId, metaArea = '', now = new Date().toISOString()) {
  if (!actor || actor.anonymous || !actor.email || !graphId) return null
  const grants = (await activeWorldGrantsForActor(env, actor, now)).filter(
    (g) => String(g.source_world || '').toLowerCase() === PLATFORM_WORLD,
  )
  if (!grants.length) return null
  let best = null
  for (const g of grants) {
    const via = g.grantee_type === 'user' ? `grant:${g.grantee_id}` : g.grantee_id
    if (g.scope_type === 'world') {
      best = pickBestAccess(best, { via, permission: g.permission, includeMedia: Boolean(g.include_media) })
    } else if (g.scope_type === 'graph' && g.scope_value === graphId) {
      best = pickBestAccess(best, { via, permission: g.permission, includeMedia: Boolean(g.include_media) })
    } else if (g.scope_type === 'graph_set') {
      try {
        const ids = JSON.parse(g.scope_value || '[]')
        if (Array.isArray(ids) && ids.includes(graphId)) {
          best = pickBestAccess(best, { via, permission: g.permission, includeMedia: Boolean(g.include_media) })
        }
      } catch {
        /* ignore malformed graph_set */
      }
    } else if (g.scope_type === 'meta_area' && metaAreaHasTag(metaArea, g.scope_value)) {
      best = pickBestAccess(best, { via: `${via} (${g.scope_value})`, permission: g.permission, includeMedia: Boolean(g.include_media) })
    }
  }
  return best
}

/**
 * Dynamic meta_area and graph/graph_set grants reaching INTO the actor from Worlds the actor does
 * not otherwise own or belong to (plus grants from the platform World 'vegvisr.org').
 */
export async function grantedInFor(env, actor, ownStores, now = new Date().toISOString()) {
  const own = new Set(ownStores.map((s) => s.world))
  const grants = await activeWorldGrantsForActor(env, actor, now)
  // Map source_world -> { byId: Map<graphId, { via, mode, includeMedia }>, metaAreas: [{ tag, via, mode, includeMedia }], allWorld: { via, mode, includeMedia } | null }
  const out = new Map()
  const ensure = (w) => {
    let entry = out.get(w)
    if (!entry) {
      entry = { byId: new Map(), metaAreas: [], allWorld: null }
      out.set(w, entry)
    }
    return entry
  }
  const addId = (entry, graphId, via, mode, includeMedia) => {
    const prev = entry.byId.get(graphId)
    if (prev) {
      if (mode === 'write') prev.mode = 'write'
      if (includeMedia) prev.includeMedia = true
      return
    }
    entry.byId.set(graphId, { graphId, via, mode, includeMedia })
  }

  for (const g of grants) {
    const home = String(g.source_world || '').toLowerCase()
    if (!home || own.has(home)) continue
    if (g.scope_type === 'world' && home !== PLATFORM_WORLD) continue
    const via = g.grantee_type === 'user' ? `grant:${g.grantee_id}` : g.grantee_id
    const mode = g.permission === 'write' || g.permission === 'manage' ? 'write' : 'read'
    const includeMedia = Boolean(g.include_media)
    const entry = ensure(home)
    if (g.scope_type === 'world' && home === PLATFORM_WORLD) {
      entry.allWorld = entry.allWorld && entry.allWorld.mode === 'write' ? entry.allWorld : { via, mode, includeMedia }
    } else if (g.scope_type === 'graph') {
      addId(entry, g.scope_value, via, mode, includeMedia)
    } else if (g.scope_type === 'graph_set') {
      try {
        const ids = JSON.parse(g.scope_value || '[]')
        if (Array.isArray(ids)) for (const id of ids) if (id) addId(entry, String(id), via, mode, includeMedia)
      } catch {
        /* ignore */
      }
    } else if (g.scope_type === 'meta_area') {
      entry.metaAreas.push({ tag: normGrantTag(g.scope_value), via: `${via} (${normGrantTag(g.scope_value)})`, mode, includeMedia })
    }
  }
  return out
}

export async function putWorldGrant(
  env,
  { id, sourceWorld, scopeType, scopeValue, granteeType, granteeId, permission, includeMedia = false, grantedBy, expiresAt = null, now = new Date().toISOString() },
) {
  await env.vegvisr_org.prepare(GRANTS_DDL).run()
  const grantId = id || crypto.randomUUID()
  await env.vegvisr_org
    .prepare(
      'INSERT INTO world_access_grants (id, source_world, scope_type, scope_value, grantee_type, grantee_id, permission, include_media, granted_by, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)',
    )
    .bind(
      grantId,
      String(sourceWorld).toLowerCase(),
      scopeType,
      scopeValue,
      granteeType,
      String(granteeId).toLowerCase(),
      permission,
      includeMedia ? 1 : 0,
      String(grantedBy || '').toLowerCase(),
      now,
      expiresAt || null,
    )
    .run()
  return {
    id: grantId,
    sourceWorld: String(sourceWorld).toLowerCase(),
    scopeType,
    scopeValue,
    granteeType,
    granteeId: String(granteeId).toLowerCase(),
    permission,
    includeMedia: Boolean(includeMedia),
    grantedBy: String(grantedBy || '').toLowerCase(),
    createdAt: now,
    expiresAt: expiresAt || null,
    revokedAt: null,
  }
}

export async function listWorldGrants(env, sourceWorld, { includeRevoked = false } = {}) {
  const d = String(sourceWorld || '').toLowerCase()
  const sql = includeRevoked
    ? 'SELECT * FROM world_access_grants WHERE source_world = ? ORDER BY created_at DESC'
    : 'SELECT * FROM world_access_grants WHERE source_world = ? AND revoked_at IS NULL ORDER BY created_at DESC'
  const rows = await grantsRead(env, sql, [d])
  return rows.map((r) => ({
    id: r.id,
    sourceWorld: r.source_world,
    scopeType: r.scope_type,
    scopeValue: r.scope_value,
    granteeType: r.grantee_type,
    granteeId: r.grantee_id,
    permission: r.permission,
    includeMedia: Boolean(r.include_media),
    grantedBy: r.granted_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at || null,
    revokedAt: r.revoked_at || null,
  }))
}

export async function revokeWorldGrant(env, { sourceWorld, grantId, now = new Date().toISOString() }) {
  try {
    const r = await env.vegvisr_org
      .prepare('UPDATE world_access_grants SET revoked_at = ? WHERE id = ? AND source_world = ? AND revoked_at IS NULL')
      .bind(now, grantId, String(sourceWorld).toLowerCase())
      .run()
    return Boolean(r?.meta?.changes)
  } catch (e) {
    if (/no such table/i.test(e.message)) return false
    throw new GraphStoreError('STORE_UNAVAILABLE', `The grant registry could not be written: ${e.message}`)
  }
}

/** The graph id inside a trash id ("trash_<graphId>_<epoch ms>"), or null. */
export function graphIdOfTrashId(trashId) {
  const m = /^trash_(.+)_(\d+)$/.exec(String(trashId || ''))
  return m ? m[1] : null
}

/**
 * World stores whose content tag matches `metaArea` — for PUBLISHED-ONLY public listings, such as
 * a member page's portfolio (getknowgraphsummaries?metaArea=#STINE, no credentials). No access
 * rule is applied here, so a caller must restrict every query it runs on these stores to
 * published graphs. Returns [] when nothing matches or the registry does not exist yet.
 */
export async function publicWorldStoresByTag(env, metaArea) {
  const tag = String(metaArea || '').trim().replace(/^#/, '').toUpperCase()
  if (!tag) return []
  try {
    const rows = await env.vegvisr_org
      .prepare(
        `SELECT DISTINCT s.* FROM world_graph_stores s JOIN world_founders f ON f.domain = s.domain
         WHERE s.status IN ('provisioned', 'active') AND UPPER(REPLACE(COALESCE(f.meta_area_tag, ''), '#', '')) = ?`,
      )
      .bind(tag)
      .all()
    return (rows.results || []).map((row) => new WorldStore(env, row))
  } catch (e) {
    if (/no such table/i.test(e.message)) return []
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
  }
}

/**
 * The Worlds with a live graph store that this person founded or holds the account of — by the
 * founder rows, never by role (decided 2026-10-18, V4 A): post@universi.no is a Superadmin and
 * still gets universi.no. Used where a founder acts on "their" World without naming it (the
 * node-type tools). [] when there are none or the registry does not exist yet; throws when it
 * cannot be read.
 */
export async function worldsFoundedBy(env, email) {
  const e = String(email || '').trim().toLowerCase()
  if (!e) return []
  try {
    const rows = await env.vegvisr_org
      .prepare(
        `SELECT DISTINCT s.domain FROM world_graph_stores s JOIN world_founders f ON f.domain = s.domain
         WHERE s.status IN ('provisioned', 'active')
           AND (LOWER(f.founder_email) = ? OR LOWER(COALESCE(f.account_holder_email, '')) = ?)
         ORDER BY s.domain`,
      )
      .bind(e, e)
      .all()
    return (rows.results || []).map((r) => r.domain)
  } catch (err) {
    if (/no such table/i.test(err.message)) return []
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${err.message}`)
  }
}

/**
 * Where a NEW graph goes when the caller names no World (G7). A founder or account holder of
 * exactly ONE World whose store is 'active' gets that World; everyone else — a Superadmin, a
 * founder of several active Worlds, anyone with none — gets null, meaning the platform as before.
 * A Superadmin is never defaulted: acting for many Worlds, the choice must be explicit.
 *
 * Fail closed: a registry that cannot be read throws, so a founder's graph is never quietly
 * written to the platform because the lookup failed.
 */
export async function defaultWorldFor(env, actor) {
  if (!actor || actor.anonymous || actor.isSuperadmin || !actor.email) return null
  // A system owner works across Worlds too: the World is named, never guessed.
  if (await isSystemOwner(env, actor)) return null
  let rows
  try {
    rows = await env.vegvisr_org
      .prepare(
        `SELECT DISTINCT s.domain FROM world_graph_stores s JOIN world_founders f ON f.domain = s.domain
         WHERE s.status = 'active'
           AND (LOWER(f.founder_email) = ? OR LOWER(COALESCE(f.account_holder_email, '')) = ?)`,
      )
      .bind(actor.email, actor.email)
      .all()
  } catch (e) {
    if (/no such table/i.test(e.message)) return null
    throw new GraphStoreError('STORE_UNAVAILABLE', `The graph registry could not be read: ${e.message}`)
  }
  const domains = (rows.results || []).map((r) => r.domain)
  return domains.length === 1 ? domains[0] : null
}
