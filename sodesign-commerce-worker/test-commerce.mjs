import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PDFDocument } from 'pdf-lib';
import worker, { extractSalesContent } from './index.js';
import { calculateBookletPrice, extractPatternFromGraph, resetBookletTableCacheForTest } from './booklet.js';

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

// 7. Custom Booklet Builder (/hefte, pricing, PDF preview, checkout, fulfill, PDF download)
{
  resetBookletTableCacheForTest();

  // Verify /hefte UI HTML & inline JS parse cleanly
  const hefteRes = await worker.fetch(new Request('https://commerce.sodesign.no/hefte'), env);
  assert.equal(hefteRes.status, 200);
  assert.match(hefteRes.headers.get('Content-Type') || '', /text\/html/);
  const hefteHtml = await hefteRes.text();
  assert.match(hefteHtml, /Bygg ditt eget strikkehefte/);
  const hefteScripts = [...hefteHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(hefteScripts.length >= 1);
  for (const m of hefteScripts) new Function(m[1]);

  // Unit test tiered pricing
  const p2 = calculateBookletPrice([
    { sku: 'SOD-OPP-0001', name: 'A', amount_minor: 7500 },
    { sku: 'SOD-OPP-0005', name: 'B', amount_minor: 6000 },
  ]);
  assert.equal(p2.discount_percent, 0);
  assert.equal(p2.total_minor, 13500);
  assert.equal(p2.next_tier.needed, 1);
  assert.equal(p2.next_tier.discount_percent, 15);

  const p3 = calculateBookletPrice([
    { sku: 'SOD-OPP-0001', name: 'A', amount_minor: 7500 },
    { sku: 'SOD-OPP-0005', name: 'B', amount_minor: 6000 },
    { sku: 'SOD-OPP-0007', name: 'C', amount_minor: 6000 },
  ]);
  assert.equal(p3.subtotal_minor, 19500);
  assert.equal(p3.discount_percent, 15);
  assert.equal(p3.total_minor, 16600); // 195 * 0.85 = 165.75 -> 166 kr
  assert.equal(p3.discount_minor, 2900);

  // Unit test graph extraction (opp-pdf + opp-bilde + opp-oversikt)
  const extracted = extractPatternFromGraph({
    id: 'graph-opp-5',
    title: 'SOD-OPP-0005 · Fjell-balaklava',
    data: JSON.stringify({
      nodes: [
        { id: 'opp-oversikt', type: 'fulltext', info: 'Varm balaklava i norsk ull.', metadata: { sku: 'SOD-OPP-0005' } },
        { id: 'opp-pdf', type: 'data-node', metadata: { pdfUrl: 'https://cdn.sodesign.no/pdfs/SOD-OPP-0005.pdf', pages: 3 } },
        { id: 'opp-bilde', type: 'portfolio-image', path: 'https://cdn.sodesign.no/photos/balaklava.jpg' },
      ],
    }),
  });
  assert.equal(extracted.sku, 'SOD-OPP-0005');
  assert.equal(extracted.pdf_url, 'https://cdn.sodesign.no/pdfs/SOD-OPP-0005.pdf');
  assert.equal(extracted.has_pdf, true);
  assert.equal(extracted.pages, 3);
  assert.equal(extracted.cover_image, 'https://cdn.sodesign.no/photos/balaklava.jpg');

  // Plain-Markdown graph (no data-node, no metadata) works as-is for OPP / HEF / SAM / KUR
  const plainGraph = {
    id: 'graph-plain-1',
    title: 'Fjellgenseren Oppskrift',
    data: JSON.stringify({
      nodes: [
        {
          id: 'n1',
          type: 'fulltext',
          label: 'Om oppskriften',
          info: '![Forside](https://cdn.sodesign.no/photos/1797362575901-1.png)\n\nDeilig norsk fjellgenser.\n\n[Last ned oppskrift (PDF)](https://cdn.sodesign.no/photos/1797362580972-1.pdf)',
        },
      ],
    }),
  };
  const plainExtracted = extractPatternFromGraph(plainGraph);
  assert.equal(plainExtracted.pdf_url, 'https://cdn.sodesign.no/photos/1797362580972-1.pdf');
  assert.equal(plainExtracted.has_pdf, true);
  assert.equal(plainExtracted.cover_image, 'https://cdn.sodesign.no/photos/1797362575901-1.png');
  assert.ok(!plainExtracted.excerpt.includes('.pdf'));

  // Public sales page strips .pdf URL on paid products (OPP/HEF/SAM/KUR) but keeps it on free GRA
  const paidSales = extractSalesContent(plainGraph, { allowPdfLinks: false });
  assert.equal(paidSales.has_pdf, true);
  assert.equal(paidSales.cover_image, 'https://cdn.sodesign.no/photos/1797362575901-1.png');
  assert.ok(!paidSales.sections[0].info.includes('1797362580972-1.pdf'));
  assert.match(paidSales.sections[0].info, /Deilig norsk fjellgenser/);

  const freeSales = extractSalesContent(plainGraph, { allowPdfLinks: true });
  assert.match(freeSales.sections[0].info, /1797362580972-1\.pdf/);

  // Seed 3 active/pilot OPP products + mock GRAPHS_DB + mock PDF fetch
  await call(env, '/admin/products/SOD-OPP-0001', {
    method: 'PATCH',
    headers: svcHeaders,
    body: JSON.stringify({ status: 'active' }),
  });
  await call(env, '/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'SOD-OPP-0005',
      name: 'Fjell-balaklava',
      family: 'Fjellgenseren',
      status: 'active',
      prices: [{ label: 'Standard', amount_minor: 6000, currency: 'nok', billing: 'once' }],
    }),
  });
  await call(env, '/admin/products', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      sku: 'SOD-OPP-0007',
      name: 'Fjellvottene',
      family: 'Fjellgenseren',
      status: 'active',
      prices: [{ label: 'Standard', amount_minor: 6000, currency: 'nok', billing: 'once' }],
    }),
  });

  // Create a real 2-page PDF in memory to test merging via pdf-lib
  const samplePdf = await PDFDocument.create();
  samplePdf.addPage([595.28, 841.89]);
  samplePdf.addPage([595.28, 841.89]);
  const samplePdfBytes = await samplePdf.save();

  const graphsSqlite = new DatabaseSync(':memory:');
  graphsSqlite.exec(`CREATE TABLE knowledge_graphs (id TEXT PRIMARY KEY, title TEXT, description TEXT, data TEXT, updated_at TEXT)`);
  graphsSqlite
    .prepare(`INSERT INTO knowledge_graphs (id, title, description, data, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run(
      'g-opp-5',
      'SOD-OPP-0005 · Fjell-balaklava',
      'Balaklava',
      JSON.stringify({
        nodes: [
          { id: 'opp-oversikt', type: 'fulltext', info: 'Varm balaklava.', metadata: { sku: 'SOD-OPP-0005' } },
          { id: 'opp-pdf', type: 'data-node', metadata: { pdfUrl: 'https://cdn.sodesign.no/pdfs/SOD-OPP-0005.pdf', pages: 2 } },
        ],
      }),
      new Date().toISOString()
    );

  const graphsDbMock = {
    prepare(sql) {
      let bound = [];
      const stmtObj = {
        bind(...args) { bound = args; return stmtObj; },
        async first() { return graphsSqlite.prepare(sql).get(...bound) ?? null; },
        async all() { return { results: graphsSqlite.prepare(sql).all(...bound) }; },
      };
      return stmtObj;
    },
  };

  const bookletEnv = {
    ...env,
    GRAPHS_DB: graphsDbMock,
    _pdfFetch: async () => samplePdfBytes,
  };

  // GET /public/booklet/patterns
  const patRes = await call(bookletEnv, '/public/booklet/patterns');
  assert.equal(patRes.status, 200);
  assert.equal(patRes.body.count, 3);
  const pat5 = patRes.body.patterns.find((p) => p.sku === 'SOD-OPP-0005');
  assert.equal(pat5.has_pdf, true);
  assert.equal(pat5.pdf_url, undefined); // Never leak direct PDF URL publicly

  // POST /public/booklet/price
  const priceRes = await call(bookletEnv, '/public/booklet/price', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skus: ['SOD-OPP-0001', 'SOD-OPP-0005', 'SOD-OPP-0007'] }),
  });
  assert.equal(priceRes.status, 200);
  assert.equal(priceRes.body.pricing.discount_percent, 15);
  assert.equal(priceRes.body.pricing.total_minor, 16600);

  // POST /public/booklet/preview-pdf (cover + TOC + 3 overview pages = 5 pages)
  const prevRes = await worker.fetch(
    new Request('https://commerce.sodesign.no/public/booklet/preview-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hyttestrikk på fjellet', skus: ['SOD-OPP-0001', 'SOD-OPP-0005', 'SOD-OPP-0007'] }),
    }),
    bookletEnv
  );
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.headers.get('Content-Type'), 'application/pdf');
  const prevDoc = await PDFDocument.load(new Uint8Array(await prevRes.arrayBuffer()));
  assert.equal(prevDoc.getPageCount(), 5);

  // POST /public/booklet/checkout (with Complete Offer add-on 1on1-quick +490 kr)
  const chkRes = await call(bookletEnv, '/public/booklet/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Fjellserien min',
      skus: ['SOD-OPP-0001', 'SOD-OPP-0005', 'SOD-OPP-0007'],
      addons: ['1on1-quick'],
      email: 'strikker@example.com',
    }),
  });
  assert.equal(chkRes.status, 201);
  const bookletId = chkRes.body.booklet.id;
  assert.equal(chkRes.body.booklet.amount_minor, 16600 + 49000);
  assert.deepEqual(chkRes.body.booklet.addons, ['1on1-quick']);

  // Download before fulfillment must be rejected (403)
  const unreadyRes = await call(bookletEnv, `/booklets/${bookletId}/download`);
  assert.equal(unreadyRes.status, 403);

  // Fulfill booklet order -> marks ready + grants all 3 SKUs + 1 addon + returns signed download_url
  const fulfillBk = await call(bookletEnv, '/internal/fulfill', {
    method: 'POST',
    headers: svcHeaders,
    body: JSON.stringify({
      booklet_id: bookletId,
      email: 'strikker@example.com',
      provider: 'vipps',
      provider_ref: 'vipps-booklet-001',
    }),
  });
  assert.equal(fulfillBk.status, 200);
  assert.equal(fulfillBk.body.fulfilled.skus.length, 3);
  assert.deepEqual(fulfillBk.body.fulfilled.addons, ['1on1-quick']);
  assert.match(fulfillBk.body.fulfilled.download_url, /\?token=/);

  const bkGrants = await call(bookletEnv, '/admin/grants?email=strikker@example.com&active_only=1', { headers: svcHeaders });
  assert.equal(bkGrants.body.count, 4); // 3 SKUs + ADDON:1on1-quick

  // GET /public/booklet/:id returns safe public metadata (no download_url token)
  const pubBk = await call(bookletEnv, `/public/booklet/${bookletId}`);
  assert.equal(pubBk.status, 200);
  assert.equal(pubBk.body.booklet.status, 'ready');
  assert.equal(pubBk.body.booklet.amount_minor, 16600 + 49000);
  assert.equal(pubBk.body.booklet.download_url, undefined);

  // GET /my/booklets returns buyer's ready booklets with signed download_url
  const myBk = await call(bookletEnv, '/my/booklets?email=strikker@example.com', { headers: svcHeaders });
  assert.equal(myBk.status, 200);
  assert.equal(myBk.body.count, 1);
  assert.equal(myBk.body.booklets[0].id, bookletId);
  assert.match(myBk.body.booklets[0].download_url, /\/booklets\/bk_.*\?token=/);

  // GET /my/products returns buyer's granted OPP/HEF/SAM products with signed PDF download_url
  const myProds = await call(bookletEnv, '/my/products?email=strikker@example.com', { headers: svcHeaders });
  assert.equal(myProds.status, 200);
  assert.equal(myProds.body.count, 3);
  const myOpp5 = myProds.body.products.find((p) => p.sku === 'SOD-OPP-0005');
  assert.equal(myOpp5.has_pdf, true);
  assert.match(myOpp5.download_url, /\/products\/SOD-OPP-0005\/download\?token=/);

  // Unsigned single-product PDF download must be rejected (401)
  const unsignedProdDl = await call(bookletEnv, '/products/SOD-OPP-0005/download');
  assert.equal(unsignedProdDl.status, 401);

  // Signed single-product PDF download returns 200 application/pdf
  const signedProdPath = new URL(myOpp5.download_url).pathname + new URL(myOpp5.download_url).search;
  const prodDlRes = await worker.fetch(
    new Request(`https://commerce.sodesign.no${signedProdPath}`),
    bookletEnv
  );
  assert.equal(prodDlRes.status, 200);
  assert.equal(prodDlRes.headers.get('Content-Type'), 'application/pdf');

  // GET /admin/booklets lists booklet orders with addons and signed download_url
  const adminBk = await call(bookletEnv, '/admin/booklets?status=ready', { headers: svcHeaders });
  assert.equal(adminBk.status, 200);
  assert.equal(adminBk.body.count, 1);
  assert.equal(adminBk.body.booklets[0].id, bookletId);
  assert.deepEqual(adminBk.body.booklets[0].addons, ['1on1-quick']);
  assert.match(adminBk.body.booklets[0].download_url, /\?token=/);

  // Unsigned download after fulfillment must be rejected (401)
  const unsignedDl = await call(bookletEnv, `/booklets/${bookletId}/download`);
  assert.equal(unsignedDl.status, 401);

  // Signed download after fulfillment merges real 2-page PDF for SOD-OPP-0005 + 1-page placeholders for 0001 & 0007
  // Total pages = 1 (cover) + 1 (TOC) + 1 (0001) + 2 (0005 real PDF) + 1 (0007) = 6 pages
  const signedPath = new URL(myBk.body.booklets[0].download_url).pathname + new URL(myBk.body.booklets[0].download_url).search;
  const dlRes = await worker.fetch(
    new Request(`https://commerce.sodesign.no${signedPath}`),
    bookletEnv
  );
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('Content-Type'), 'application/pdf');
  const dlDoc = await PDFDocument.load(new Uint8Array(await dlRes.arrayBuffer()));
  assert.equal(dlDoc.getPageCount(), 6);

  // Delegated World admins (/admin/admins)
  const addAdminRes = await call(bookletEnv, '/admin/admins', {
    method: 'POST',
    headers: { ...svcHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'msneeggen@gmail.com', name: 'Maiken Sneeggen', role: 'admin' }),
  });
  assert.equal(addAdminRes.status, 200);
  assert.equal(addAdminRes.body.admins.length, 1);
  assert.equal(addAdminRes.body.admins[0].email, 'msneeggen@gmail.com');

  const listAdminsRes = await call(bookletEnv, '/admin/admins', { headers: svcHeaders });
  assert.equal(listAdminsRes.status, 200);
  assert.equal(listAdminsRes.body.canManage, true);
  assert.equal(listAdminsRes.body.admins.length, 1);

  const delAdminRes = await call(bookletEnv, '/admin/admins/msneeggen%40gmail.com', {
    method: 'DELETE',
    headers: svcHeaders,
  });
  assert.equal(delAdminRes.status, 200);
  assert.equal(delAdminRes.body.admins.length, 0);

  // Storefront product page HTML includes shared .sodesign.no auth sync, vegvisr-auth, and valid inline JS
  const sfRes = await worker.fetch(new Request('https://commerce.sodesign.no/p/SOD-OPP-0008'), bookletEnv);
  assert.equal(sfRes.status, 200);
  const sfHtml = await sfRes.text();
  assert.match(sfHtml, /sod_auth_v1/);
  assert.match(sfHtml, /Domain=\.sodesign\.no/);
  assert.match(sfHtml, /api\.vegvisr\.org\/components\/vegvisr-auth\.js/);
  assert.match(sfHtml, /id="auth-nav-slot"/);
  assert.match(sfHtml, /id="auth-modal"/);
  const scriptBlocks = [...sfHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scriptBlocks.length, 2);
  for (const code of scriptBlocks) {
    new Function(code); // throws SyntaxError if any escaping or JS syntax error exists
  }
}

console.log('test-commerce: all passed');
