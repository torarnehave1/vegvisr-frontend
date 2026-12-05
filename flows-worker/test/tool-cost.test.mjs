// Image steps (2026-12-05): a tool that reports what it cost (generate_image_openai) counts toward
// the run's limits.maxCostUsd, and is never tried twice in one step.
// Plain Node: node --test flows-worker/test/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileFlow, liveStep } from '../compile.js'
// That it is never retried (a second try is a second charge) is tested in worker.test.mjs, which
// loads index.js with the cloudflare: stub.

const graph = (toolName, params) => ({
  id: 'g',
  nodes: [
    { id: 'f', type: 'flow', label: 'Bilde', metadata: { kind: 'vegr-flow', schema: 1, status: 'test' } },
    { id: 'bilde', type: 'flow-step', label: 'Lag bilde', metadata: { kind: 'action', toolName, params } },
  ],
  edges: [{ source: 'f', target: 'bilde' }],
})
const state = () => ({ inputs: {}, trigger: { type: 'manual' }, owner: { email: 'o@x.no' }, results: {}, approved: false, sends: 0, costUsd: 0 })

test('an OpenAI image step reports its cost in detail.costUsd, which the runner adds to the run', async () => {
  const c = compileFlow(graph('generate_image_openai', { prompt: 'En stille innsjø' }), [])
  assert.ok(c.ok, (c.errors || []).join('; '))
  const done = await liveStep(c.spec, 'bilde', state(), {
    callTool: async () => ({ ok: true, structured: { success: true, url: 'https://x/y.png', costUsd: 0.006 } }),
  })
  assert.equal(done.record.status, 'ok')
  assert.equal(done.record.detail.costUsd, 0.006)
  assert.match(done.record.summary, /~\$0\.0060/)
  assert.equal(done.result.url, 'https://x/y.png')
})

test('a free image step adds no cost', async () => {
  const c = compileFlow(graph('generate_node_image', { graphId: 'g1', nodeId: 'n1', prompt: 'En innsjø', placement: 'header' }), [])
  assert.ok(c.ok, (c.errors || []).join('; '))
  const done = await liveStep(c.spec, 'bilde', state(), { callTool: async () => ({ ok: true, structured: { success: true, imageUrl: 'https://x/z.png' } }) })
  assert.equal(done.record.status, 'ok')
  assert.equal('costUsd' in done.record.detail, false)
})
