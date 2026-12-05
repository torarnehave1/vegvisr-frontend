// Subflow steps (2026-12-05): a flow runs another of the owner's flows once per item of a list,
// one after the other — e.g. a nightly flow that works through the gruppesamtale graphs that have
// no summary yet. Compiler + plan under plain Node, and FlowRunner end to end with a fake D1, a
// fake knowledge-graph-worker and a fake Workflows engine that runs every instance inline.
// Plain Node: node --test flows-worker/test/*.test.mjs
import { register } from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileFlow, dryRun, subflowPlan } from '../compile.js'

register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,' + encodeURIComponent('export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'), shortCircuit: true }
    return next(specifier, context)
  }
`)}`)
const { default: worker, FlowRunner } = await import('../index.js')

const flowNode = (meta = {}) => ({ id: 'f', type: 'flow', label: 'Natt', metadata: { kind: 'vegr-flow', schema: 1, status: 'test', ...meta } })
const step = (id, kind, meta = {}) => ({ id, type: 'flow-step', label: id, metadata: { kind, ...meta } })
const edge = (source, target, label) => ({ source, target, ...(label ? { label } : {}) })

const GRAPHS = [
  { graphId: 'g1', title: '2026-11-09 Tor Arne', metaArea: '#GRPSMT #SAMMENDRAG' },
  { graphId: 'g2', title: '2026-11-16 Hans', metaArea: '#GRPSMT' },
  { graphId: 'g3', title: '2026-11-23 Kari', metaArea: '#GRPSMT' },
  { graphId: 'g4', title: '2026-11-30 Ola', metaArea: '#grpsmt' },
]

// The parent: list the graphs, run the per-graph flow on each one without #SAMMENDRAG.
const parent = (sub = {}, limits = {}) => ({
  id: 'parent', version: 1,
  nodes: [
    flowNode({ limits: { maxCostUsd: 5, ...limits } }),
    step('finn', 'action', { toolName: 'graph_index', params: { metaArea: '#GRPSMT', brief: true } }),
    step('hver', 'subflow', {
      flowId: 'child', inputs: { graphId: '{{item.graphId}}' }, forEach: '{{finn.result.graphs}}',
      where: [[{ path: 'item.metaArea', op: 'notContains', value: '#SAMMENDRAG' }]], maxItems: 2, ...sub,
    }),
  ],
  edges: [edge('f', 'finn'), edge('finn', 'hver')],
})

// The child: one model step per graph (costs money), so the parent's cost limit can be tested.
const CHILD = {
  id: 'child', version: 3,
  nodes: [
    flowNode(),
    step('les', 'action', { toolName: 'get_graph', params: { graphId: '{{inputs.graphId}}' } }),
    step('sum', 'agent', { model: 'fast', instructions: 'Oppsummer', input: { g: '{{les.result.title}}' } }),
  ],
  edges: [edge('f', 'les'), edge('les', 'sum')],
}
const ALIASES = [{ alias: 'fast', model: 'claude-haiku-5-5' }]

test('the compiler checks a subflow step', () => {
  assert.equal(compileFlow(parent(), ALIASES).ok, true, JSON.stringify(compileFlow(parent(), ALIASES).errors))
  const errs = (sub) => compileFlow(parent(sub), ALIASES).errors.join('\n')
  assert.match(errs({ flowId: '' }), /metadata\.flowId .* is required/)
  assert.match(errs({ flowId: 'parent' }), /a flow cannot run itself/)
  assert.match(errs({ forEach: 'finn.result.graphs' }), /forEach must be one reference to a list/)
  assert.match(errs({ maxItems: 0 }), /maxItems must be 1–50/)
  assert.match(errs({ waitMinutes: 999 }), /waitMinutes .* must be 1–180/)
  assert.match(errs({ where: [[{ path: 'finn.result.x', op: 'exists' }]] }), /where paths start with "item\."/)
  assert.match(errs({ where: [[{ path: 'item.metaArea', op: 'has', value: 'x' }]] }), /op "has" is not one of/)
  assert.match(errs({ forEach: undefined, where: undefined }), /refers to \{\{item…\}\} in its inputs, but it has no forEach/)
  assert.match(errs({ inputs: { graphId: '{{nope.result.id}}' } }), /no step with id "nope"/)
})

test('the plan filters with where, takes the first maxItems and counts the rest as left', () => {
  const spec = compileFlow(parent({ maxItems: 2 }), ALIASES).spec
  const st = { inputs: {}, trigger: {}, owner: {}, results: { finn: { result: { graphs: GRAPHS } } } }
  const p = subflowPlan(spec, 'hver', st)
  assert.deepEqual(p.runs, [{ name: '2026-11-16 Hans', inputs: { graphId: 'g2' } }, { name: '2026-11-23 Kari', inputs: { graphId: 'g3' } }])
  assert.equal(p.filtered, 1)
  assert.equal(p.left, 1)

  const none = subflowPlan(spec, 'hver', { ...st, results: { finn: { result: { graphs: [GRAPHS[0]] } } } })
  assert.equal(none.outcome.record.status, 'ok')
  assert.match(none.outcome.record.summary, /nothing to run: 1 item\(s\).*all 1 left out by where/)

  const bad = subflowPlan(spec, 'hver', { ...st, results: { finn: { result: { other: 1 } } } })
  assert.match(bad.outcome.stop, /no value for \{\{finn\.result\.graphs\}\} \(step "finn" returned result with: other\)/)
})

test('a dry run describes the subflow and starts nothing', () => {
  const r = dryRun(compileFlow(parent(), ALIASES).spec)
  const s = r.records.find((x) => x.nodeId === 'hver')
  assert.match(s.summary, /would run flow child once for each item of \{\{finn\.result\.graphs\}\} that passes where \(at most 2\), one after the other/)
})

// ── FlowRunner end to end ──

function fakeD1() {
  const runs = new Map()
  const steps = []
  const db = {
    runs, steps,
    prepare(sql) {
      let a = []
      const st = {
        bind: (...x) => { a = x; return st },
        async run() {
          if (sql.startsWith('INSERT INTO flow_runs')) runs.set(a[0], { id: a[0], flow_graph_id: a[1], flow_version: a[2], owner_email: a[3], dry_run: a[7], trigger_id: a[8], status: 'queued', spec_json: a[4], inputs_json: a[5], created_at: a[6] })
          else if (sql.includes("UPDATE flow_runs SET status = 'running'")) runs.get(a[0]).status = 'running'
          else if (sql.includes("SET status = 'succeeded'")) Object.assign(runs.get(a[0]), { status: 'succeeded', digest: a[1] })
          else if (sql.includes("SET status = 'failed'")) Object.assign(runs.get(a[0]), { status: 'failed', error: a[1] })
          else if (sql.startsWith('INSERT OR REPLACE INTO flow_run_steps')) {
            const i = steps.findIndex((x) => x.run_id === a[0] && x.seq === a[1])
            const row = { run_id: a[0], seq: a[1], node_id: a[2], kind: a[3], status: a[4], summary: a[5], detail_json: a[6], edge: a[7] }
            if (i >= 0) steps[i] = row; else steps.push(row)
          } else throw new Error('unexpected SQL: ' + sql)
          return { success: true }
        },
        async first() {
          if (sql.includes('SUM(CAST')) {
            return { c: steps.filter((x) => x.run_id === a[0]).reduce((n, x) => n + Number(JSON.parse(x.detail_json || '{}').costUsd || 0), 0) }
          }
          if (sql.includes('FROM flow_runs WHERE id')) return runs.get(a[0]) || null
          if (sql.includes('SELECT user_id FROM config')) return { user_id: 'owner-' + a[0] }
          throw new Error('unexpected SQL: ' + sql)
        },
        async all() { throw new Error('unexpected SQL: ' + sql) },
      }
      return st
    },
  }
  return db
}

function fakeRunner(env) {
  const steps = []
  return {
    steps,
    async create({ params }) {
      const wf = new FlowRunner({}, env)
      const step = {
        do: async (name, a, b) => { steps.push(name); return typeof a === 'function' ? a() : b() },
        sleep: async (name) => { steps.push(name) },
        waitForEvent: async () => { throw new Error('no approvals here') },
      }
      await wf.run({ payload: params }, step).catch(() => {})
      return { id: params.runId }
    },
  }
}

function fakeKG({ child = CHILD, failGraph = null } = {}) {
  const calls = []
  return {
    calls,
    fetch: async (url, init) => {
      const u = new URL(url)
      const body = JSON.parse(init.body)
      calls.push({ path: u.pathname, ...body })
      const j = (o, status = 200) => new Response(JSON.stringify(o), { status })
      if (u.pathname === '/internal/flows/load') {
        if (body.graphId !== child.id) return j({ ok: false, error: 'Flow graph not found.' }, 404)
        return j({ ok: true, graph: child, aliases: ALIASES })
      }
      if (body.toolName === 'graph_index') return j({ ok: true, isError: false, structured: { success: true, graphs: GRAPHS }, text: 'index' })
      if (body.toolName === 'get_graph') {
        if (body.args.graphId === failGraph) return j({ ok: true, isError: true, structured: { code: 'FORBIDDEN_GRAPH', message: 'no access' }, text: 'no access' })
        const g = GRAPHS.find((x) => x.graphId === body.args.graphId)
        return j({ ok: true, isError: false, structured: { success: true, graphId: g.graphId, title: g.title }, text: g.title })
      }
      return j({ ok: false, status: 403, error: `unexpected ${body.toolName}` }, 403)
    },
  }
}

function fakeAI() {
  return { fetch: async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'Kort.' }], usage: { input_tokens: 100000, output_tokens: 1000 } }), { status: 200 }) }
}

function makeEnv(kg = {}) {
  const env = { DB: fakeD1(), KG_WORKER: fakeKG(kg), ANTHROPIC: fakeAI() }
  env.FLOW_RUNNER = fakeRunner(env)
  return env
}
const start = (env, graph) => worker.fetch(new Request('https://flows-worker/flows/run', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ graph, aliases: ALIASES, actor: { email: 'heine@x.no' }, dryRun: false }),
}), env).then((r) => r.json())

test('a live subflow runs the child once per graph without #SAMMENDRAG, one after the other', async () => {
  const env = makeEnv()
  const r = await start(env, parent({ maxItems: 10 }))
  const run = env.DB.runs.get(r.runId)
  assert.equal(run.status, 'succeeded', run.error)
  const children = [...env.DB.runs.values()].filter((x) => x.trigger_id === `subflow:${r.runId}`)
  assert.deepEqual(children.map((c) => JSON.parse(c.inputs_json).graphId), ['g2', 'g3', 'g4'])
  assert.ok(children.every((c) => c.status === 'succeeded' && c.owner_email === 'heine@x.no' && c.dry_run === 0))
  assert.match(run.digest, /hver → 2026-11-16 Hans: succeeded \(run [0-9a-f-]{36}\), ~\$0\.\d+/)
  assert.match(run.digest, /hver → 2026-11-30 Ola: succeeded/)
  assert.doesNotMatch(run.digest, /Tor Arne/)
  // The child flow is read once, as the owner.
  assert.equal(env.KG_WORKER.calls.filter((c) => c.path === '/internal/flows/load').length, 1)
  // Waiting is a sleep, not a step.
  assert.ok(env.FLOW_RUNNER.steps.some((n) => /hver#\d+ wait 0/.test(n)))
})

test('one child that fails is noted, and the next one still runs', async () => {
  const env = makeEnv({ failGraph: 'g2' })
  const r = await start(env, parent({ maxItems: 10 }))
  const run = env.DB.runs.get(r.runId)
  assert.equal(run.status, 'succeeded', run.error)
  assert.match(run.digest, /2026-11-16 Hans: failed \(run [0-9a-f-]{36}\) — Step "les" failed: get_graph: /)
  assert.match(run.digest, /2026-11-23 Kari: succeeded/)
})

test('the children\'s model cost counts toward the parent\'s maxCostUsd: over it, no further child starts', async () => {
  const env = makeEnv()
  // One child costs ~$0.105 (100k in + 1k out on Haiku); the limit stops before the third.
  const r = await start(env, parent({ maxItems: 10 }, { maxCostUsd: 0.15 }))
  const run = env.DB.runs.get(r.runId)
  const children = [...env.DB.runs.values()].filter((x) => x.trigger_id === `subflow:${r.runId}`)
  assert.equal(children.length, 2)
  assert.match(run.digest, /stopped before "2026-11-30 Ola": the run has cost ~\$0\.\d+, over limits\.maxCostUsd \$0\.15/)
})

test('a child flow that cannot be read stops the step before anything starts', async () => {
  const env = makeEnv()
  const r = await start(env, parent({ flowId: 'missing' }))
  const run = env.DB.runs.get(r.runId)
  assert.equal(run.status, 'failed')
  assert.match(run.error, /could not read flow missing: Flow graph not found/)
  assert.equal([...env.DB.runs.values()].length, 1)
})

test('subflows go one level deep: a child with a subflow step is refused', async () => {
  const env = makeEnv({ child: { ...parent({ flowId: 'other' }), id: 'child' } })
  const r = await start(env, parent())
  assert.match(env.DB.runs.get(r.runId).error, /has a subflow step itself; subflows go one level deep only/)
})
