import test from 'node:test'
import assert from 'node:assert/strict'
import { extractGraphHeaderImage, buildGraphPreview } from '../graph-preview.js'

test('extractGraphHeaderImage prefers header-image node path', () => {
  const graph = {
    metadata: { seoOgImage: 'https://example.com/og.png' },
    nodes: [
      { id: 'n1', type: 'image', path: 'https://example.com/other.png' },
      {
        id: 'header-image',
        type: 'markdown-image',
        path: 'https://vegvisr.imgix.net/1797348724338-1.png?w=0.5',
        info: "![Header|height: 600px](https://vegvisr.imgix.net/1797348724338-1.png?w=0.5)",
      },
    ],
  }
  assert.equal(extractGraphHeaderImage(graph), 'https://vegvisr.imgix.net/1797348724338-1.png?w=0.5')
})

test('extractGraphHeaderImage parses markdown-image info when path is absent', () => {
  const graph = {
    nodes: [
      {
        id: 'm1',
        type: 'markdown-image',
        info: "![Header|height: 400px](https://vegvisr.imgix.net/banner.jpg)",
      },
    ],
  }
  assert.equal(extractGraphHeaderImage(graph), 'https://vegvisr.imgix.net/banner.jpg')
})

test('extractGraphHeaderImage falls back to portfolio-image, seoOgImage, image node, and inline markdown', () => {
  assert.equal(
    extractGraphHeaderImage({
      metadata: { seoOgImage: 'https://example.com/og.png' },
      nodes: [{ id: 'p1', type: 'portfolio-image', path: 'https://example.com/portfolio.webp' }],
    }),
    'https://example.com/portfolio.webp',
  )

  assert.equal(
    extractGraphHeaderImage({
      metadata: { seoOgImage: 'https://example.com/og.png' },
      nodes: [{ id: 'f1', type: 'fulltext', info: 'Hello' }],
    }),
    'https://example.com/og.png',
  )

  assert.equal(
    extractGraphHeaderImage({
      nodes: [{ id: 'f1', type: 'fulltext', info: 'Text ![alt](https://example.com/in-text.png)' }],
    }),
    'https://example.com/in-text.png',
  )
})

test('extractGraphHeaderImage skips hidden nodes and returns null when none present', () => {
  const graph = {
    nodes: [
      { id: 'header-image', type: 'markdown-image', path: 'https://example.com/hidden.png', visible: false },
      { id: 'n2', type: 'fulltext', info: 'Plain text only' },
    ],
  }
  assert.equal(extractGraphHeaderImage(graph), null)
})

test('buildGraphPreview shapes lightweight preview payload', () => {
  const preview = buildGraphPreview(
    {
      metadata: {
        title: 'World Builder Strategy',
        description: 'Strategy overview',
        metaArea: '#VEGR #STRATEGY',
        publicationState: 'published',
      },
      nodes: [
        { id: 'header-image', type: 'markdown-image', path: 'https://vegvisr.imgix.net/1797348724338-1.png?w=0.5' },
        { id: 'n2', type: 'fulltext', info: 'Body' },
      ],
      edges: [{ source: 'header-image', target: 'n2' }],
    },
    '10fde67d-0ca4-4529-92e2-86b983496eb6',
    'vegr.ai',
  )
  assert.deepEqual(preview, {
    id: '10fde67d-0ca4-4529-92e2-86b983496eb6',
    title: 'World Builder Strategy',
    description: 'Strategy overview',
    headerImage: 'https://vegvisr.imgix.net/1797348724338-1.png?w=0.5',
    nodeCount: 2,
    edgeCount: 1,
    metaArea: '#VEGR #STRATEGY',
    world: 'vegr.ai',
    publicationState: 'published',
  })
})
