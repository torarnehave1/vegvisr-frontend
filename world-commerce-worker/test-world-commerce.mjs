import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';

const schemaSql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

function createD1Mock(sqlInit = schemaSql) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(sqlInit);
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

const graphsDb = createD1Mock(`
  CREATE TABLE knowledge_graphs (
    id TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    data TEXT,
    updated_at TEXT
  );
`);

await graphsDb.prepare(
  'INSERT INTO knowledge_graphs (id, title, description, data, updated_at) VALUES (?, ?, ?, ?, ?)'
).bind(
  'graph-coach-delivery-1',
  'Delivery: 1-1 Architecture Session',
  'Delivery package',
  JSON.stringify({
    metadata: { title: 'Delivery: 1-1 Architecture Session', description: 'Delivery package' },
    nodes: [
      {
        id: 'n1',
        label: 'Welcome & Materials',
        type: 'fulltext',
        visible: true,
        info: 'Welcome! Download your handbook here: https://cdn.example.org/files/architecture-guide.pdf',
      },
    ],
  }),
  '2026-12-20T12:00:00.000Z'
).run();

const buyerToken = 'tok-buyer-valid';
const otherToken = 'tok-other-valid';

const env = {
  DB: createD1Mock(),
  GRAPHS_DB: graphsDb,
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

// 2. All UI pages & embed.js render full parity (zero knitting or sodesign copy) with valid inline JS
{
  const storefrontRes = await worker.fetch(new Request('https://commerce.torarnehave.no/'), env);
  assert.equal(storefrontRes.status, 200);
  const storefrontHtml = await storefrontRes.text();
  assert.match(storefrontHtml, /Tor Arne Håve/);
  assert.ok(!/sodesign\.no|Stine Oksvold|strikke|hefte/i.test(storefrontHtml), '/ must not contain knitting/sodesign copy');
  assert.ok(storefrontHtml.includes('vegvisr_world_auth_v1'), 'Storefront must include cross-subdomain auth cookie sync');
  assert.ok(storefrontHtml.includes('vegvisr-auth.js'), 'Storefront must load vegvisr-auth.js');
  assert.ok(storefrontHtml.includes('cart-buyer-email'), 'Storefront cart must include Vipps buyerEmail input');
  assert.ok(storefrontHtml.includes('buyer-email'), 'Storefront product detail must include Vipps buyerEmail input');
  assert.ok(storefrontHtml.includes('refreshOwned'), 'Storefront must include Already owned detection');
  assert.ok(storefrontHtml.includes('data-thumb='), 'Storefront must include multi-image gallery thumbnails');
  assert.ok(storefrontHtml.includes('input type="radio" name="price"'), 'Storefront must include multi-price radios');
  assert.ok(storefrontHtml.includes('Recommended products'), 'Storefront must include recommended cross-sell section');
  assert.ok(storefrontHtml.includes('checkStripeReturn'), 'Storefront must include checkStripeReturn');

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

  const adminRes = await worker.fetch(new Request('https://commerce.torarnehave.no/admin'), env);
  const adminHtml = await adminRes.text();
  for (const tab of ['products', 'skutypes', 'orders', 'grants', 'memberships', 'admins']) {
    assert.ok(adminHtml.includes(`data-tab="${tab}"`), `Admin must include tab ${tab}`);
  }
  for (const id of ['prod-stats', 'f-type', 'f-status', 'prod-modal', 'graphs-datalist', 'btn-sync-stripe', 'btn-archive-prod', 'purchases-tbody', 'm-email', 'btn-create-grant', 'btn-add-admin']) {
    assert.ok(adminHtml.includes(`id="${id}"`), `Admin must include #${id}`);
  }
  assert.ok(adminHtml.includes('<world-buy sku='), 'Admin embed snippet must use <world-buy>');

  const emb = await worker.fetch(new Request('https://commerce.torarnehave.no/embed.js'), env);
  assert.equal(emb.status, 200);
  const embJs = await emb.text();
  assert.ok(!embJs.includes('sodesign.no'), 'embed.js must not reference sodesign.no');
  assert.ok(embJs.includes('https://commerce.torarnehave.no'), 'embed.js must use cfg.commerceOrigin');
  assert.ok(embJs.includes('https://minside.torarnehave.no'), 'embed.js must use cfg.minsideOrigin');
  assert.ok(embJs.includes('world-buy[sku]'), 'embed.js must scan <world-buy>');
  assert.ok(embJs.includes('buyerEmail'), 'embed.js must send buyerEmail for Vipps');
  new Function(embJs);
}

// 3. Per-store SKU Types CRUD + auto-registration of 5-letter SKU types
{
  const put1 = await callJson('/admin/sku-types/PRD', {
    method: 'PUT',
    headers: svcHeaders,
    body: JSON.stringify({ label: 'Digital Product', description: 'Guides, templates, downloads', sort_order: 1 }),
  });
  assert.equal(put1.status, 200);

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

  // Create product with 5-letter SKU type WITHOUT pre-defining COACH -> auto-registers in sku_types
  const coach = await callJson('/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'TAH-COACH-0001',
      name: '1-1 Architecture Session',
      graph_id: 'graph-coach-delivery-1',
      status: 'active',
      prices: [{ label: 'Standard', amount_minor: 99000, currency: 'nok', billing: 'once' }],
    }),
  });
  assert.equal(coach.status, 200);
  assert.equal(coach.body.product.type, 'COACH');

  const pubTypes = await callJson('/public/sku-types');
  assert.equal(pubTypes.status, 200);
  assert.equal(pubTypes.body.count, 2);
  assert.ok(pubTypes.body.sku_types.some((t) => t.code === 'COACH'), '5-letter COACH SKU type should auto-register');

  const cat = await callJson('/public/catalog');
  assert.equal(cat.status, 200);
  assert.equal(cat.body.count, 2);
  assert.ok(!JSON.stringify(cat.body).includes('.pdf'), 'Public catalog must never leak raw .pdf URLs');
}

// 4. Access control (401/403/200) on /my/products/:sku + Grants filtering + world_admins CRUD
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = decodeURIComponent(String(typeof input === 'string' ? input : input.url));
    if (u.includes('dashboard.vegvisr.org/userdata')) {
      if (u.includes('buyer@example.com')) {
        return new Response(JSON.stringify({ email: 'buyer@example.com', emailVerificationToken: buyerToken }), { status: 200 });
      }
      if (u.includes('other@example.com')) {
        return new Response(JSON.stringify({ email: 'other@example.com', emailVerificationToken: otherToken }), { status: 200 });
      }
    }
    return realFetch(input);
  };

  try {
    // Anonymous -> 401
    const r401 = await callJson('/my/products/TAH-COACH-0001');
    assert.equal(r401.status, 401);

    // Grant access to buyer@example.com
    const g = await callJson('/admin/grants', {
      method: 'POST',
      headers: svcHeaders,
      body: JSON.stringify({ email: 'buyer@example.com', product_ref: 'TAH-COACH-0001', kind: 'product' }),
    });
    assert.ok(g.status === 200 || g.status === 201);

    // Filter grants by both product_ref and sku
    const gByRef = await callJson('/admin/grants?product_ref=TAH-COACH-0001', { headers: svcHeaders });
    assert.equal(gByRef.body.count, 1);
    const gBySku = await callJson('/admin/grants?sku=TAH-COACH-0001', { headers: svcHeaders });
    assert.equal(gBySku.body.count, 1);

    // Non-buyer -> 403
    const r403 = await callJson('/my/products/TAH-COACH-0001', {
      headers: { Authorization: `Bearer ${otherToken}`, 'X-Actor-Email': 'other@example.com' },
    });
    assert.equal(r403.status, 403);

    // Buyer -> 200 with Delivery graph nodes + signed download_url
    const r200 = await callJson('/my/products/TAH-COACH-0001', {
      headers: { Authorization: `Bearer ${buyerToken}`, 'X-Actor-Email': 'buyer@example.com' },
    });
    assert.equal(r200.status, 200);
    assert.equal(r200.body.product.has_pdf, true);
    assert.ok(r200.body.product.download_url.includes('/products/TAH-COACH-0001/download?token='));
    assert.equal(r200.body.graph.nodes.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }

  // world_admins table exists directly from schema.sql and supports CRUD
  const addAdm = await callJson('/admin/admins', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({ email: 'delegate@torarnehave.no', name: 'Delegate', role: 'admin' }),
  });
  assert.ok(addAdm.status === 200 || addAdm.status === 201);
  const listAdm = await callJson('/admin/admins', { headers: svcHeaders });
  assert.equal(listAdm.status, 200);
  assert.ok(listAdm.body.admins.some((a) => a.email === 'delegate@torarnehave.no'));
  const delAdm = await callJson('/admin/admins/delegate@torarnehave.no', { method: 'DELETE', headers: svcHeaders });
  assert.equal(delAdm.status, 200);
}

console.log('test-world-commerce: all passed');
