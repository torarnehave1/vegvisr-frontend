// /getknowgraphs?world=<domain> — the rows a World page's graph-portfolio reads (world-list.js),
// run against a real SQLite engine with the real schema (d1-adapter), 2026-12-06.
//
// Why this exists: the list did not carry metadata.category, so data-categories showed nothing
// on gruppesamtaler.enkelendring.no while the same setting worked against /getknowgraphsummaries.
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { freshDb } from './d1-adapter.mjs'
import { worldListQuery, worldListRow, WORLD_LIST_METADATA_FIELDS } from '../world-list.js'

const WORLD = 'enkelendring.no'

function put(raw, id, data, updatedAt) {
  raw.prepare('INSERT INTO knowledge_graphs (id, title, data, created_date, updated_at, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, `row-${id}`, typeof data === 'string' ? data : JSON.stringify(data), updatedAt, updatedAt, 'test')
}

async function list(env) {
  const r = await env.vegvisr_org.prepare(worldListQuery()).all()
  return (r.results || []).map((row) => worldListRow(row, WORLD))
}

describe('World list rows', () => {
  test('a row carries the graph\'s categories and meta areas as written', async () => {
    const { env, raw } = freshDb()
    put(raw, 'g1', {
      metadata: { title: '2026-06-04 Tor Arne og Dagfinn', description: 'Gruppesamtale', metaArea: '#GRPSMT #SAMMENDRAG', category: '#SUKSESSHISTORIE #Fred #Speilbilder', publicationState: 'draft', version: 14 },
      nodes: [{ id: 'a', type: 'fulltext', info: 'x' }, { id: 'b', type: 'audio' }],
    }, '2026-12-06T18:04:33Z')
    const [row] = await list(env)
    assert.equal(row.id, 'g1')
    assert.equal(row.title, '2026-06-04 Tor Arne og Dagfinn')
    assert.equal(row.metadata.category, '#SUKSESSHISTORIE #Fred #Speilbilder')
    assert.equal(row.metadata.metaArea, '#GRPSMT #SAMMENDRAG')
    assert.equal(row.metadata.description, 'Gruppesamtale')
    assert.equal(row.metadata.publicationState, 'draft')
    assert.equal(row.metadata.version, 14)
    assert.equal(row.nodeCount, 2)
    assert.equal(row.world, WORLD)
  })

  test('every metadata field graph-portfolio reads is on every row, also when the graph has none', async () => {
    const { env, raw } = freshDb()
    put(raw, 'full', { metadata: { title: 'F', description: 'd', metaArea: '#A', category: '#C', publicationState: 'published', version: 2 }, nodes: [] }, '2026-12-06T10:00:00Z')
    put(raw, 'bare', { nodes: [] }, '2026-12-06T09:00:00Z')
    put(raw, 'broken', '{not json', '2026-12-06T08:00:00Z')
    const rows = await list(env)
    assert.deepEqual(rows.map((r) => r.id), ['full', 'bare', 'broken'])
    for (const row of rows) {
      assert.deepEqual(Object.keys(row.metadata).sort(), [...WORLD_LIST_METADATA_FIELDS].sort(), `${row.id}: metadata fields`)
    }
    const bare = rows[1]
    assert.equal(bare.metadata.category, '')
    assert.equal(bare.metadata.metaArea, '')
    assert.equal(bare.metadata.publicationState, 'private')
    assert.equal(bare.title, 'row-bare')
    assert.equal(rows[2].nodeCount, 0)
  })

  test('the fields graph-portfolio needs for a card are named in the list this test holds the row to', () => {
    for (const f of ['title', 'description', 'metaArea', 'category']) {
      assert.ok(WORLD_LIST_METADATA_FIELDS.includes(f), `${f} must be a World list metadata field`)
    }
  })

  test('the card image is the portfolio-image node, else the header image', async () => {
    const { env, raw } = freshDb()
    put(raw, 'pi', { metadata: { title: 'P' }, nodes: [{ id: 'a', type: 'portfolio-image', path: 'https://x/p.jpg' }] }, '2026-12-06T10:00:00Z')
    put(raw, 'hd', { metadata: { title: 'H' }, nodes: [{ id: 'a', type: 'fulltext', info: 'intro ![Header|height: 300px](https://x/h.jpg) text' }] }, '2026-12-06T09:00:00Z')
    put(raw, 'no', { metadata: { title: 'N' }, nodes: [{ id: 'a', type: 'fulltext', info: 'no pictures' }] }, '2026-12-06T08:00:00Z')
    const rows = Object.fromEntries((await list(env)).map((r) => [r.id, r]))
    assert.equal(rows.pi.portfolioImagePath, 'https://x/p.jpg')
    assert.equal(rows.hd.portfolioImagePath, 'https://x/h.jpg')
    assert.equal(rows.no.portfolioImagePath, null)
  })
})
