import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';

const schemaSql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

function createD1Mock() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schemaSql);
  return {
    prepare(sql) {
      let bound = [];
      const stmtObj = {
        bind(...args) { bound = args; return stmtObj; },
        async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
        async run() {
          const info = sqlite.prepare(sql).run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return stmtObj;
    },
  };
}

const env = {
  DB: createD1Mock(),
  WORLD_DOMAIN: 'torarnehave.no',
  SKU_PREFIX: 'TAH',
  BRAND_NAME: 'Tor Arne Håve',
  BRAND_SLOGAN: 'Vegvisr Connect – Store',
  BRAND_ACCENT: '#3b82f6',
  CONTACT_EMAIL: 'torarnehave@gmail.com',
  ADMIN_EMAILS: 'torarnehave@gmail.com',
  COMMERCE_SERVICE_KEY: 'test-service-secret-tah',
};

const svcHeaders = {
  'Content-Type': 'application/json',
  'X-Commerce-Service-Key': 'test-service-secret-tah',
  'X-Actor-Email': 'torarnehave@gmail.com',
};

async function callJson(path, opts = {}) {
  const res = await worker.fetch(new Request(`https://commerce.torarnehave.no${path}`, opts), env);
  return { status: res.status, body: await res.json() };
}

// 1. Health & Branding reflect torarnehave.no (zero sodesign leakage)
{
  const h = await callJson('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.world, 'torarnehave.no');
  assert.equal(h.body.sku_prefix, 'TAH');

  const br = await callJson('/branding.json');
  assert.equal(br.status, 200);
  assert.equal(br.body.brand.name, 'Tor Arne Håve');
  assert.equal(br.body.theme.editor.accent, '#3b82f6');
}

// 2. All UI pages render as a clean blank store (zero knitting or sodesign copy) with valid inline JS
{
  for (const path of ['/', '/p/TAH-PRD-0001', '/admin']) {
    const res = await worker.fetch(new Request(`https://commerce.torarnehave.no${path}`), env);
    assert.equal(res.status, 200, `${path} should be 200`);
    const html = await res.text();
    assert.match(html, /Tor Arne Håve/, `${path} should include brand name`);
    assert.ok(!/sodesign\.no|Stine Oksvold|strikke|hefte/i.test(html), `${path} must not contain knitting/sodesign copy`);
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      new Function(m[1]);
    }
  }
  const emb = await worker.fetch(new Request('https://commerce.torarnehave.no/embed.js'), env);
  assert.equal(emb.status, 200);
  const embJs = await emb.text();
  assert.ok(!embJs.includes('sodesign.no'));
  new Function(embJs);
}

// 3. Per-store SKU Types CRUD + creating products with custom SKU types
{
  const put1 = await callJson('/admin/sku-types/PRD', {
    method: 'PUT',
    headers: svcHeaders,
    body: JSON.stringify({ label: 'Digital Product', description: 'Guides, templates, downloads', sort_order: 1 }),
  });
  assert.equal(put1.status, 200);

  const put2 = await callJson('/admin/sku-types/COACH', {
    method: 'PUT',
    headers: svcHeaders,
    body: JSON.stringify({ label: '1-1 Coaching', description: 'Personal sessions', sort_order: 2 }),
  });
  assert.equal(put2.status, 200);

  const pubTypes = await callJson('/public/sku-types');
  assert.equal(pubTypes.status, 200);
  assert.equal(pubTypes.body.count, 2);
  assert.equal(pubTypes.body.sku_types[0].code, 'PRD');
  assert.equal(pubTypes.body.sku_types[1].code, 'COACH');

  const prod = await callJson('/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'TAH-PRD-0001',
      name: 'Systems Thinking Starter Pack',
      status: 'active',
      prices: [{ label: 'Standard', amount_minor: 29000, currency: 'nok', billing: 'once' }],
    }),
  });
  assert.equal(prod.status, 200);
  assert.equal(prod.body.product.type, 'PRD');

  const coach = await callJson('/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'TAH-COACH-0001',
      name: '1-1 Architecture Session',
      status: 'active',
      prices: [{ label: 'Standard', amount_minor: 99000, currency: 'nok', billing: 'once' }],
    }),
  });
  assert.equal(coach.status, 200);
  assert.equal(coach.body.product.type, 'COACH');

  const cat = await callJson('/public/catalog');
  assert.equal(cat.status, 200);
  assert.equal(cat.body.count, 2);
}

console.log('test-world-commerce: all passed');
