import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './index.js';

function createD1Mock() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE products (
      sku TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, family TEXT, graph_id TEXT,
      sales_graph_id TEXT, recommended_skus TEXT, status TEXT NOT NULL DEFAULT 'draft', isbn TEXT, stripe_product_id TEXT, legacy_ids TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE product_prices (
      sku TEXT NOT NULL, label TEXT NOT NULL, amount_minor INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'nok',
      billing TEXT NOT NULL DEFAULT 'once', stripe_price_id TEXT, legacy_kajabi_offer TEXT,
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (sku, label)
    );
    CREATE TABLE orders (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, product_ref TEXT NOT NULL, amount INTEGER, currency TEXT,
      provider TEXT NOT NULL, provider_ref TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(provider, provider_ref)
    );
    CREATE TABLE purchases (
      id TEXT PRIMARY KEY, sku TEXT NOT NULL, email TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
      purchased_at TEXT, amount_minor INTEGER, currency TEXT NOT NULL DEFAULT 'nok',
      status TEXT NOT NULL DEFAULT 'paid', imported_at TEXT NOT NULL
    );
    CREATE TABLE grants (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, product_ref TEXT NOT NULL, kind TEXT NOT NULL,
      source TEXT NOT NULL, source_ref TEXT, starts_at TEXT NOT NULL, ends_at TEXT, revoked_at TEXT,
      created_at TEXT NOT NULL, created_by TEXT, UNIQUE(email, product_ref, source, source_ref)
    );
    CREATE TABLE memberships (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, plan TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL,
      provider_ref TEXT, current_period_end TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(provider, provider_ref)
    );
  `);

  return {
    prepare(sql) {
      let bound = [];
      const stmtObj = {
        bind(...args) {
          bound = args;
          return stmtObj;
        },
        async first() {
          const stmt = sqlite.prepare(sql);
          return stmt.get(...bound) ?? null;
        },
        async all() {
          const stmt = sqlite.prepare(sql);
          return { results: stmt.all(...bound) };
        },
        async run() {
          const stmt = sqlite.prepare(sql);
          const info = stmt.run(...bound);
          return { success: true, meta: { changes: info.changes } };
        },
      };
      return stmtObj;
    },
  };
}

function makeEnv(db) {
  return {
    DB: db,
    WORLD_DOMAIN: 'sodesign.no',
    SKU_PREFIX: 'SOD',
    ADMIN_EMAILS: 'stineoksvolddesign@gmail.com,torarnehave@gmail.com',
    COMMERCE_SERVICE_KEY: 'test-service-secret-123',
    _verifyFetch: async (url) => {
      if (url.includes('torarnehave%40gmail.com')) {
        return new Response(JSON.stringify({ email: 'torarnehave@gmail.com', emailVerificationToken: 'valid-token-ta' }), { status: 200 });
      }
      if (url.includes('stineoksvolddesign%40gmail.com')) {
        return new Response(JSON.stringify({ email: 'stineoksvolddesign@gmail.com', emailVerificationToken: 'valid-token-stine' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  };
}

async function call(env, path, opts = {}) {
  const req = new Request(`https://commerce.sodesign.no${path}`, opts);
  const res = await worker.fetch(req, env);
  const body = await res.json();
  return { status: res.status, body, headers: res.headers };
}

const db = createD1Mock();
const env = makeEnv(db);

// 1. Health check & Admin UI HTML
{
  const r = await call(env, '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(r.body.products, 0);

  const adminRes = await worker.fetch(new Request('https://commerce.sodesign.no/admin'), env);
  assert.equal(adminRes.status, 200);
  assert.match(adminRes.headers.get('Content-Type') || '', /text\/html/);
  const html = await adminRes.text();
  assert.match(html, /<vegvisr-auth require-auth/);
  assert.match(html, /Butikk Admin/);

  const storeRes = await worker.fetch(new Request('https://commerce.sodesign.no/'), env);
  assert.equal(storeRes.status, 200);
  assert.match(storeRes.headers.get('Content-Type') || '', /text\/html/);
  const storeHtml = await storeRes.text();
  assert.match(storeHtml, /Nettbutikk – Stine Oksvold Design/);
  assert.match(storeHtml, /\/public\/catalog/);

  const detailRes = await worker.fetch(new Request('https://commerce.sodesign.no/p/SOD-OPP-0001'), env);
  assert.equal(detailRes.status, 200);
  const detailHtml = await detailRes.text();
  assert.match(detailHtml, /"SOD-OPP-0001"/);

  // Verify every inline <script> in /admin, /, and /p/:sku parses as valid JS
  for (const [name, doc] of [['admin', html], ['store', storeHtml], ['detail', detailHtml]]) {
    const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1, `${name} should have inline script`);
    for (const m of scripts) {
      new Function(m[1]);
    }
  }

  const embedRes = await worker.fetch(new Request('https://commerce.sodesign.no/embed.js'), env);
  assert.equal(embedRes.status, 200);
  assert.match(embedRes.headers.get('Content-Type') || '', /javascript/);
  const embedJs = await embedRes.text();
  assert.match(embedJs, /sodesign-buy/);
  new Function(embedJs);
}

// 2. Auth checks on /admin/*
{
  const unauth = await call(env, '/admin/products');
  assert.equal(unauth.status, 401);

  const nonAdmin = await call(env, '/admin/products', {
    headers: { Authorization: 'Bearer some-token', 'X-Actor-Email': 'random@example.com' },
  });
  assert.equal(nonAdmin.status, 403);

  const wrongToken = await call(env, '/admin/products', {
    headers: { Authorization: 'Bearer wrong', 'X-Actor-Email': 'torarnehave@gmail.com' },
  });
  assert.equal(wrongToken.status, 401);

  const okSession = await call(env, '/admin/products', {
    headers: { Authorization: 'Bearer valid-token-stine', 'X-Actor-Email': 'stineoksvolddesign@gmail.com' },
  });
  assert.equal(okSession.status, 200);
  assert.equal(okSession.body.count, 0);
}

const svcHeaders = {
  'Content-Type': 'application/json',
  'X-Commerce-Service-Key': 'test-service-secret-123',
  'X-Actor-Email': 'torarnehave@gmail.com',
};

// 3. Create draft product + prices, verify hidden from /public/catalog
{
  const created = await call(env, '/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'SOD-OPP-0001',
      name: 'Fjellgenseren',
      family: 'Fjellgenseren',
      status: 'draft',
      prices: [{ label: 'Standard', amount_minor: 7500, currency: 'nok', billing: 'once' }],
    }),
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.product.sku, 'SOD-OPP-0001');
  assert.equal(created.body.product.type, 'OPP');
  assert.equal(created.body.product.prices.length, 1);

  // Duplicate SKU rejected with 409
  const dup = await call(env, '/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({ sku: 'SOD-OPP-0001', name: 'Duplicate' }),
  });
  assert.equal(dup.status, 409);

  // Draft must NOT appear in public catalog
  const pubDraft = await call(env, '/public/catalog');
  assert.equal(pubDraft.status, 200);
  assert.equal(pubDraft.body.count, 0);

  const pubSingleDraft = await call(env, '/public/products/SOD-OPP-0001');
  assert.equal(pubSingleDraft.status, 404);
}

// 4. Activate product + add & deactivate second price
{
  const patched = await call(env, '/admin/products/SOD-OPP-0001', {
    method: 'PATCH',
    headers: svcHeaders,
    body: JSON.stringify({ status: 'active', stripe_product_id: 'prod_VoI9RLhasN8aFO', sales_graph_id: 'g-sales-1' }),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.product.status, 'active');
  assert.equal(patched.body.product.stripe_product_id, 'prod_VoI9RLhasN8aFO');
  assert.equal(patched.body.product.sales_graph_id, 'g-sales-1');

  const putPrice = await call(env, '/admin/products/SOD-OPP-0001/prices/Kampanje', {
    method: 'PUT',
    headers: svcHeaders,
    body: JSON.stringify({ amount_minor: 5000, currency: 'nok', billing: 'once', active: true }),
  });
  assert.equal(putPrice.status, 200);
  assert.equal(putPrice.body.product.prices.length, 2);

  // Public catalog now shows 1 active product with 2 active prices
  const pubActive = await call(env, '/public/catalog?type=OPP&q=fjell');
  assert.equal(pubActive.status, 200);
  assert.equal(pubActive.body.count, 1);
  assert.equal(pubActive.body.products[0].prices.length, 2);

  // Deactivate Kampanje price
  const delPrice = await call(env, '/admin/products/SOD-OPP-0001/prices/Kampanje', {
    method: 'DELETE',
    headers: svcHeaders,
  });
  assert.equal(delPrice.status, 200);

  const pubAfterDeactivate = await call(env, '/public/products/SOD-OPP-0001');
  assert.equal(pubAfterDeactivate.status, 200);
  assert.equal(pubAfterDeactivate.body.product.prices.length, 1);
  assert.equal(pubAfterDeactivate.body.product.prices[0].label, 'Standard');

  // One-click Stripe sync
  const envWithStripe = {
    ...env,
    _stripeFetch: async (url, init) => {
      assert.equal(url, 'https://api.vegvisr.org/vipps/stripe/products');
      assert.equal(init.headers['X-API-Token'], 'valid-token-ta');
      const b = JSON.parse(init.body);
      assert.equal(b.sku, 'SOD-OPP-0001');
      assert.equal(b.amountMinor, 7500);
      return new Response(JSON.stringify({ ok: true, product: { id: 'prod_sync_1', priceId: 'price_sync_1', mode: 'test' } }), { status: 201 });
    },
  };
  const synced = await call(envWithStripe, '/admin/products/SOD-OPP-0001/sync-stripe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer valid-token-ta',
      'X-Actor-Email': 'torarnehave@gmail.com',
    },
    body: JSON.stringify({ mode: 'test' }),
  });
  assert.equal(synced.status, 200);
  assert.equal(synced.body.stripe_product_id, 'prod_sync_1');
  assert.equal(synced.body.stripe_price_id, 'price_sync_1');
  assert.equal(synced.body.product.prices.find((p) => p.label === 'Standard').stripe_price_id, 'price_sync_1');
}

// 5. Internal fulfillment (idempotent) + admin orders/purchases/grants
{
  const payload = {
    email: 'buyer@example.com',
    sku: 'SOD-OPP-0001',
    provider: 'stripe',
    provider_ref: 'cs_test_001',
    amount_minor: 7500,
    currency: 'nok',
  };
  const f1 = await call(env, '/internal/fulfill', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify(payload),
  });
  assert.equal(f1.status, 200);

  // Second identical call must be idempotent
  const f2 = await call(env, '/internal/fulfill', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify(payload),
  });
  assert.equal(f2.status, 200);

  const orders = await call(env, '/admin/orders?email=buyer@example.com', { headers: svcHeaders });
  assert.equal(orders.body.count, 1);

  const purchases = await call(env, '/admin/purchases?sku=SOD-OPP-0001', { headers: svcHeaders });
  assert.equal(purchases.body.count, 1);

  const grants = await call(env, '/admin/grants?email=buyer@example.com&active_only=1', { headers: svcHeaders });
  assert.equal(grants.body.count, 1);
  assert.equal(grants.body.grants[0].product_ref, 'SOD-OPP-0001');
}

// 6. Manual grant + revoke + archive product
{
  const g = await call(env, '/admin/grants', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({ email: 'vip@example.com', product_ref: 'SOD-OPP-0001', kind: 'product' }),
  });
  assert.equal(g.status, 201);
  const grantId = g.body.grant.id;

  const rev = await call(env, `/admin/grants/${grantId}/revoke`, {
    method: 'POST',
    headers: svcHeaders,
  });
  assert.equal(rev.status, 200);
  assert.ok(rev.body.grant.revoked_at);

  const arch = await call(env, '/admin/products/SOD-OPP-0001/archive', {
    method: 'POST',
    headers: svcHeaders,
  });
  assert.equal(arch.status, 200);
  assert.equal(arch.body.product.status, 'ended');

  const pubEnded = await call(env, '/public/catalog');
  assert.equal(pubEnded.body.count, 0);
}

console.log('test-commerce: all passed');
