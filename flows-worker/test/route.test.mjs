// Route steps (2026-12-05): OR-of-AND conditions on the run's state pick the edge, live and in a
// dry run. Before this they were simulated and always took the default edge.
// Plain Node: node --test flows-worker/test/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileFlow, liveStep, dryRun, checkCondition, normalizeRoutes } from '../compile.js'

const flowNode = () => ({ id: 'f', type: 'flow', label: 'Test', metadata: { kind: 'vegr-flow', schema: 1, status: 'test' } })
const step = (id, kind, meta = {}) => ({ id, type: 'flow-step', label: id, metadata: { kind, ...meta } })
const edge = (source, target, label) => ({ source, target, ...(label ? { label } : {}) })
const state = (results = {}, inputs = {}) => ({ inputs, trigger: { type: 'manual' }, owner: { email: 'o@x.no' }, results, approved: false, sends: 0, costUsd: 0 })
const never = () => { throw new Error('must not be called') }

// The shape a chat agent wrote for "skip a graph that already has #SAMMENDRAG".
const skipDone = (meta = {}) => step('sjekk', 'route', {
  routes: [{ value: 'ferdig', when: [[{ path: 'hent.result.metaArea', op: 'contains', value: '#SAMMENDRAG' }]] }],
  default: 'ny',
  ...meta,
})
const graph = (routeStep = skipDone()) => ({
  id: 'g',
  nodes: [flowNode(), step('hent', 'action', { toolName: 'get_graph', params: { graphId: '{{inputs.graphId}}' } }), routeStep, step('jobb', 'note'), step('hopp', 'note')],
  edges: [edge('f', 'hent'), edge('hent', 'sjekk', 'next'), edge('sjekk', 'jobb', 'ny'), edge('sjekk', 'hopp', 'ferdig')],
})
const compiled = (g = graph()) => {
  const c = compileFlow(g, [])
  assert.ok(c.ok, (c.errors || []).join('; '))
  return c.spec
}

test('a live route takes the matching edge, and says why', async () => {
  const spec = compiled()
  const done = await liveStep(spec, 'sjekk', state({ hent: { result: { metaArea: '#GRPSMT #SAMMENDRAG' } } }), { callTool: never, callModel: never })
  assert.equal(done.nextId, 'hopp')
  assert.equal(done.record.status, 'ok')
  assert.equal(done.record.edge, 'ferdig')
  assert.match(done.record.summary, /took "ferdig": hent\.result\.metaArea contains "#SAMMENDRAG" \(was #GRPSMT #SAMMENDRAG\)/)
  assert.deepEqual(done.result, { route: 'ferdig', viaDefault: false })

  const fresh = await liveStep(spec, 'sjekk', state({ hent: { result: { metaArea: '#GRPSMT' } } }), { callTool: never, callModel: never })
  assert.equal(fresh.nextId, 'jobb')
  assert.equal(fresh.record.edge, 'ny')
  assert.match(fresh.record.summary, /no route matched/)
})

test('OR of AND: any alternative whose conditions all hold', async () => {
  const spec = compiled(graph(skipDone({
    routes: [{ value: 'ferdig', when: [
      [{ path: 'hent.result.metaArea', op: 'contains', value: '#SAMMENDRAG' }, { path: 'hent.result.nodeCount', op: 'gt', value: 3 }],
      [{ path: 'inputs.force', op: 'equals', value: 'skip' }],
    ] }],
  })))
  const r = (res, inputs) => liveStep(spec, 'sjekk', state({ hent: { result: res } }, inputs), {})
  assert.equal((await r({ metaArea: '#SAMMENDRAG', nodeCount: 2 }, {})).record.edge, 'ny') // AND fails
  assert.equal((await r({ metaArea: '#SAMMENDRAG', nodeCount: 9 }, {})).record.edge, 'ferdig')
  assert.equal((await r({ metaArea: '', nodeCount: 9 }, { force: 'skip' })).record.edge, 'ferdig') // second alternative
})

test('a flat list is one AND group; a single object is one condition', () => {
  const flat = normalizeRoutes({ routes: [{ value: 'a', when: [{ path: 'x.result.y', op: 'exists' }, { path: 'x.result.z', op: 'empty' }] }] }, 's')
  assert.deepEqual(flat.errors, [])
  assert.equal(flat.routes[0].when.length, 1)
  assert.equal(flat.routes[0].when[0].length, 2)
  const one = normalizeRoutes({ routes: [{ value: 'a', when: { path: '{{x.result.y}}', op: 'exists' } }] }, 's')
  assert.deepEqual(one.routes[0].when, [[{ path: 'x.result.y', op: 'exists' }]])
})

test('conditions: missing values, lists, numbers, case', () => {
  const st = state({ s: { result: { tags: ['#A', '#B'], n: '7', text: 'Hei Verden', none: null, obj: {} } } })
  const ck = (c) => checkCondition(c, st).ok
  assert.equal(ck({ path: 's.result.tags', op: 'contains', value: '#B' }), true)
  assert.equal(ck({ path: 's.result.tags', op: 'contains', value: '#b' }), false)
  assert.equal(ck({ path: 's.result.tags', op: 'contains', value: '#b', ignoreCase: true }), true)
  assert.equal(ck({ path: 's.result.text', op: 'contains', value: 'verden', ignoreCase: true }), true)
  assert.equal(ck({ path: 's.result.n', op: 'gte', value: 7 }), true)
  assert.equal(ck({ path: 's.result.missing', op: 'gt', value: 0 }), false)
  assert.equal(ck({ path: 's.result.missing', op: 'notContains', value: 'x' }), true)
  assert.equal(ck({ path: 's.result.missing', op: 'equals', value: null }), false)
  assert.equal(ck({ path: 's.result.none', op: 'exists' }), false)
  assert.equal(ck({ path: 's.result.obj', op: 'empty' }), true)
  assert.equal(ck({ path: 's.result.text', op: 'in', value: ['a', 'Hei Verden'] }), true)
  assert.equal(ck({ path: 'other.result.x', op: 'notExists' }), true)
  assert.equal(checkCondition({ path: 's.result.missing', op: 'exists' }, st).actual, '(missing)')
})

test('the compiler refuses a route it could not run', () => {
  const errs = (routeStep, extraEdges) => {
    const g = graph(routeStep)
    if (extraEdges) g.edges = extraEdges
    const c = compileFlow(g, [])
    assert.equal(c.ok, false)
    return c.errors.join('\n')
  }
  assert.match(errs(step('sjekk', 'route', { conditions: { x: 1 } })), /metadata\.routes is required.*conditions is not read/)
  assert.match(errs(skipDone({ routes: [{ value: 'ferdig', when: [[{ path: 'hent.result.metaArea', op: 'has', value: 'x' }]] }] })), /op "has" is not one of/)
  assert.match(errs(skipDone({ routes: [{ value: 'ferdig', when: [[{ path: 'hent.result.metaArea', op: 'contains' }]] }] })), /op "contains" needs a value/)
  assert.match(errs(skipDone({ routes: [{ value: 'ferdig', when: [[{ path: 'hent.result.n', op: 'gt', value: '3' }]] }] })), /needs a number/)
  assert.match(errs(skipDone({ routes: [{ value: 'ferdig', when: [[{ path: 'nope.result.x', op: 'exists' }]] }] })), /starts with "nope", which is no step id/)
  assert.match(errs(skipDone({ routes: [{ value: 'ferdig', when: [[{ path: 'hent.metaArea', op: 'exists' }]] }] })), /must go through result/)
  assert.match(errs(skipDone({ routes: [{ value: 'kanskje', when: [[{ path: 'hent.result.x', op: 'exists' }]] }] })), /route "kanskje" has no outgoing edge labelled "kanskje"/)
  assert.match(errs(skipDone({ default: undefined })), /takes the edge labelled "next", and there is none/)
})

test('a dry run checks the conditions too, on its placeholder results', () => {
  const spec = compiled()
  const r = dryRun(spec, { inputs: { graphId: 'g1' } })
  const route = r.records.find((s) => s.nodeId === 'sjekk')
  assert.equal(route.edge, 'ny')
  assert.match(route.summary, /would take "ny" \(no route matched — in a dry run earlier results are placeholders\)/)
})
