// Full-parity, domain-neutral Store Admin UI for any Vegvisr World commerce store.
// Served at https://commerce.<world>/admin
// Ported copy-first from sodesign-commerce-worker/admin-ui.js (minus knitting booklets tab)
// plus per-World SKU Types tab:
//   - Products: Summary stats bar, search/SKU type/status filters, full New/Edit Product modal
//     with /admin/graphs datalist + Open in Editor links, Prices manager + Deactivate,
//     Sync to Stripe (test/prod), Archive (ended), Embed code generator (<world-buy>)
//   - SKU Types: Create/Update/Deactivate custom 2–5 letter SKU codes
//   - Orders & Purchases: Email + SKU filters, both live orders and historical purchases tables
//   - Access (Grants): Manual Grant form, Email + SKU filters, Active only toggle, Revoke
//   - Memberships: Email filter + table
//   - Admins: Add World Admin, Admins table + Remove, Primary owners list

export function renderAdminHtml(cfg) {
  const brandName = cfg.brandName || cfg.domain;
  const accent = cfg.brandAccent || '#3b82f6';
  const skuPrefix = cfg.skuPrefix || 'PRD';
  const editorOrigin = cfg.editorOrigin || `https://editor.${cfg.domain}`;
  const commerceOrigin = cfg.commerceOrigin || `https://commerce.${cfg.domain}`;
  const logoAttr = cfg.brandLogoUrl ? ` logo="${cfg.brandLogoUrl}"` : '';
  const faviconTag = cfg.brandLogoUrl ? `<link rel="icon" href="${cfg.brandLogoUrl}">` : '';
  const logoImg = cfg.brandLogoUrl ? `<img src="${cfg.brandLogoUrl}" alt="${brandName}">` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${brandName} – Store Admin</title>
${faviconTag}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<script src="https://api.vegvisr.org/components/vegvisr-auth.js" defer></script>
<style>
  :root {
    --bg: #f8fafc; --card: #ffffff; --ink: #1e293b; --muted: #64748b;
    --line: #e2e8f0; --accent: ${accent}; --accent-soft: rgba(59, 130, 246, 0.12);
    --ok: #15803d; --ok-bg: #dcfce7;
    --warn: #b45309; --warn-bg: #fef3c7;
    --danger: #b91c1c; --danger-bg: #fee2e2;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: 'Inter', system-ui, -apple-system, sans-serif; font-size: 14.5px; line-height: 1.45; }
  header { position: sticky; top: 0; z-index: 20; background: #1e293b; color: #fff; padding: 12px 20px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; }
  .brand img { width: 30px; height: 30px; border-radius: 6px; background: #fff; object-fit: cover; }
  .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; padding: 3px 8px; border-radius: 999px; background: var(--accent); color: #fff; }
  .user-bar { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #e2e8f0; padding-right: 220px; }
  main { max-width: 1240px; margin: 0 auto; padding: 20px 16px 64px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; border-bottom: 1px solid var(--line); padding-bottom: 12px; margin-bottom: 18px; }
  .tab { border: 1px solid var(--line); background: var(--card); color: var(--ink); padding: 8px 16px; border-radius: 999px; font: 600 13.5px/1 inherit; cursor: pointer; }
  .tab.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); padding: 12px 14px; }
  .stat .k { font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; font-weight: 600; }
  .stat .v { font-size: 26px; font-weight: 700; margin-top: 2px; }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
  input, select, textarea { font: inherit; color: var(--ink); background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 11px; }
  input:focus, select:focus, textarea:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
  .btn { display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line); background: #fff; color: var(--ink); padding: 8px 13px; border-radius: 8px; font: 600 13.5px/1 inherit; cursor: pointer; text-decoration: none; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { opacity: 0.92; background: var(--accent); }
  .btn.danger { background: var(--danger-bg); border-color: #fecaca; color: var(--danger); }
  .btn.sm { padding: 5px 10px; font-size: 12.5px; }
  .btn:disabled { opacity: .5; cursor: not-allowed; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  th { background: #f8fafc; font-weight: 700; font-size: 11.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); white-space: nowrap; }
  tr:hover td { background: #f8fafc; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 700; }
  .pill.active { background: var(--ok-bg); color: var(--ok); }
  .pill.draft { background: var(--warn-bg); color: var(--warn); }
  .pill.buyers_only { background: #e0e7ff; color: #3730a3; }
  .pill.ended { background: #f1f5f9; color: #475569; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .muted { color: var(--muted); }
  .msg { padding: 11px 14px; border-radius: 8px; margin-bottom: 14px; font-weight: 500; }
  .msg.err { background: var(--danger-bg); color: var(--danger); }
  .msg.ok { background: var(--ok-bg); color: var(--ok); }
  .hidden { display: none !important; }
  .backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, .55); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
  .modal { background: #fff; border-radius: 14px; max-width: 700px; width: 100%; max-height: 90vh; overflow-y: auto; padding: 20px; box-shadow: 0 20px 50px rgba(0,0,0,.22); }
  .modal h2 { margin: 0 0 14px; font-size: 20px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 600px) { .grid2 { grid-template-columns: 1fr; } }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
  .field label { font-size: 11.5px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
  .price-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; margin-bottom: 6px; background: #f8fafc; }
</style>
</head>
<body>
<header>
  <div class="brand">
    ${logoImg}
    <span>${brandName}</span>
    <span class="badge">Store Admin · ${skuPrefix}</span>
  </div>
  <div class="user-bar">
    <span id="actor-label"></span>
  </div>
</header>

<main id="app">
  <div id="banner" class="msg hidden"></div>

  <div class="tabs" role="tablist">
    <button class="tab active" data-tab="products">Products</button>
    <button class="tab" data-tab="skutypes">SKU Types</button>
    <button class="tab" data-tab="orders">Orders &amp; Purchases</button>
    <button class="tab" data-tab="grants">Access (Grants)</button>
    <button class="tab" data-tab="memberships">Memberships</button>
    <button class="tab" data-tab="admins">Admins</button>
  </div>

  <!-- TAB 1: PRODUCTS -->
  <section id="tab-products">
    <div class="stats" id="prod-stats"></div>
    <div class="toolbar">
      <input id="f-q" type="search" placeholder="Search SKU, name, or family…" style="min-width:220px;flex:1">
      <select id="f-type">
        <option value="">All SKU types</option>
      </select>
      <select id="f-status">
        <option value="">All statuses</option>
        <option value="active">active</option>
        <option value="draft">draft</option>
        <option value="buyers_only">buyers_only</option>
        <option value="ended">ended</option>
      </select>
      <button id="btn-reload-prods" class="btn" type="button">Refresh</button>
      <a class="btn" href="/" target="_blank" rel="noopener">Open Store ↗</a>
      <button id="btn-new-prod" class="btn primary" type="button">+ New Product</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead>
        <tr>
          <th>SKU</th>
          <th>Name / Family</th>
          <th>Status</th>
          <th>Prices</th>
          <th>Graphs / Stripe</th>
          <th>Purchases</th>
          <th></th>
        </tr>
      </thead>
      <tbody id="prod-tbody"><tr><td colspan="7" class="muted">Loading products…</td></tr></tbody>
    </table></div></div>
  </section>

  <!-- TAB 2: SKU TYPES -->
  <section id="tab-skutypes" class="hidden">
    <div class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Define SKU Type for ${cfg.domain} (Prefix: ${skuPrefix})</strong>
      <div class="toolbar" style="margin:0">
        <input id="st-code" type="text" placeholder="Code (2-5 letters, e.g. PRD)" class="mono" style="width:200px">
        <input id="st-label" type="text" placeholder="Display label (e.g. Digital Product)" style="flex:1;min-width:180px">
        <input id="st-desc" type="text" placeholder="Short description (optional)" style="flex:1;min-width:180px">
        <button id="btn-save-st" class="btn primary" type="button">Save SKU Type</button>
      </div>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Code</th><th>Example SKU</th><th>Label</th><th>Description</th><th>Status</th><th></th></tr></thead>
      <tbody id="st-tbody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
  </section>

  <!-- TAB 3: ORDERS & PURCHASES -->
  <section id="tab-orders" class="hidden">
    <div class="toolbar">
      <input id="p-email" type="search" placeholder="Customer email…" style="min-width:220px">
      <input id="p-sku" type="search" placeholder="SKU (e.g. ${skuPrefix}-PRD-0001)" class="mono" style="width:200px">
      <button id="btn-load-orders" class="btn primary" type="button">Search</button>
    </div>
    <h3 style="margin:12px 0 6px">Live Orders (orders)</h3>
    <div class="card" style="margin-bottom:18px"><div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Email</th><th>SKU</th><th>Amount</th><th>Provider</th><th>Status</th></tr></thead>
      <tbody id="orders-tbody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
    <h3 style="margin:12px 0 6px">Purchase History (purchases)</h3>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Email</th><th>SKU</th><th>Amount</th><th>Source</th><th>Status</th></tr></thead>
      <tbody id="purchases-tbody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
  </section>

  <!-- TAB 4: ACCESS (GRANTS) -->
  <section id="tab-grants" class="hidden">
    <div class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Grant manual access (unlocks product on My Page)</strong>
      <div class="toolbar" style="margin:0">
        <input id="ng-email" type="email" placeholder="customer@email.com" style="min-width:220px">
        <input id="ng-sku" type="text" placeholder="SKU (e.g. ${skuPrefix}-PRD-0001)" class="mono" style="width:200px">
        <select id="ng-kind">
          <option value="product">product</option>
          <option value="course">course</option>
          <option value="membership">membership</option>
          <option value="graph">graph</option>
        </select>
        <button id="btn-create-grant" class="btn primary" type="button">Grant Access</button>
      </div>
    </div>
    <div class="toolbar">
      <input id="g-email" type="search" placeholder="Filter by email…" style="min-width:200px">
      <input id="g-sku" type="search" placeholder="Filter by SKU…" class="mono" style="width:180px">
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:13.5px;color:var(--ink)">
        <input id="g-active-only" type="checkbox" checked> Active only
      </label>
      <button id="btn-load-grants" class="btn" type="button">Load Grants</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Email</th><th>Product (SKU/Graph)</th><th>Kind</th><th>Source</th><th>Start</th><th>Status</th><th></th></tr></thead>
      <tbody id="grants-tbody"><tr><td colspan="7" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
  </section>

  <!-- TAB 5: MEMBERSHIPS -->
  <section id="tab-memberships" class="hidden">
    <div class="toolbar">
      <input id="m-email" type="search" placeholder="Filter by email…" style="min-width:220px">
      <button id="btn-load-mem" class="btn primary" type="button">Load Memberships</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Email</th><th>Plan</th><th>Status</th><th>Provider</th><th>Period End</th></tr></thead>
      <tbody id="mem-tbody"><tr><td colspan="5" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
  </section>

  <!-- TAB 6: ADMINS -->
  <section id="tab-admins" class="hidden">
    <div id="adm-form-card" class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Add World Admin (stored in ${cfg.domain}'s own D1)</strong>
      <div class="toolbar" style="margin:0">
        <input id="adm-email" type="email" placeholder="admin@email.com" style="min-width:220px;flex:1">
        <input id="adm-name" type="text" placeholder="Name (optional)" style="min-width:180px;flex:1">
        <select id="adm-role">
          <option value="admin">admin</option>
          <option value="editor">editor</option>
          <option value="viewer">viewer</option>
        </select>
        <button id="btn-add-admin" class="btn primary" type="button">Add Admin</button>
      </div>
    </div>
    <div class="card" style="margin-bottom:14px"><div class="table-wrap"><table>
      <thead><tr><th>Email</th><th>Name</th><th>Role</th><th>Added By</th><th>Updated</th><th></th></tr></thead>
      <tbody id="adm-tbody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
    <div class="card" style="padding:12px 14px;font-size:13.5px;color:var(--muted)">
      <strong>Primary owners (from worker config):</strong> <span id="adm-primary" class="mono">–</span>
    </div>
  </section>
</main>

<!-- PRODUCT CREATE / EDIT MODAL -->
<div id="prod-modal" class="backdrop hidden" role="dialog" aria-modal="true">
  <div class="modal">
    <h2 id="modal-title">Edit Product</h2>
    <div class="grid2">
      <div class="field">
        <label for="m-sku">SKU</label>
        <input id="m-sku" type="text" placeholder="${skuPrefix}-PRD-0001" class="mono">
      </div>
      <div class="field">
        <label for="m-status">Status</label>
        <select id="m-status">
          <option value="draft">draft</option>
          <option value="active">active</option>
          <option value="buyers_only">buyers_only</option>
          <option value="ended">ended</option>
        </select>
      </div>
    </div>
    <div class="grid2">
      <div class="field">
        <label for="m-name">Product Name</label>
        <input id="m-name" type="text" placeholder="Product name">
      </div>
      <div class="field">
        <label for="m-family">Family / Collection (optional)</label>
        <input id="m-family" type="text" placeholder="e.g. Starter Series">
      </div>
    </div>
    <div class="grid2">
      <div class="field">
        <label for="m-sales-graph">Sales Graph (storefront media &amp; copy) <a id="link-sales-graph" href="#" target="_blank" class="hidden" style="margin-left:6px;text-transform:none">Open in Editor ↗</a></label>
        <input id="m-sales-graph" type="text" list="graphs-datalist" placeholder="Select or paste graph_id" class="mono">
      </div>
      <div class="field">
        <label for="m-graph">Delivery Graph (paid content on My Page) <a id="link-deliv-graph" href="#" target="_blank" class="hidden" style="margin-left:6px;text-transform:none">Open in Editor ↗</a></label>
        <input id="m-graph" type="text" list="graphs-datalist" placeholder="UUID of delivery graph" class="mono">
      </div>
    </div>
    <datalist id="graphs-datalist"></datalist>
    <div class="grid2">
      <div class="field">
        <label for="m-stripe">Stripe product_id</label>
        <input id="m-stripe" type="text" placeholder="prod_…" class="mono">
      </div>
      <div class="field">
        <label for="m-isbn">ISBN (optional)</label>
        <input id="m-isbn" type="text" placeholder="">
      </div>
    </div>
    <div class="field">
      <label for="m-recommended">Recommended products (comma-separated SKUs, optional — auto-fills from same family if empty)</label>
      <input id="m-recommended" type="text" placeholder="e.g. ${skuPrefix}-PRD-0002, ${skuPrefix}-PRD-0003" class="mono">
    </div>
    <div id="embed-box" class="field hidden">
      <label for="m-embed">Embed code for landing page (Vegvisr html-node with Cart &amp; Recommended)</label>
      <textarea id="m-embed" rows="2" readonly class="mono" style="background:#f8fafc"></textarea>
    </div>

    <div id="program-courses-section" class="hidden" style="margin-top:16px;padding-top:14px;border-top:1px solid var(--line)">
      <strong style="display:block;margin-bottom:6px">Program Curriculum (Included Courses)</strong>
      <p style="margin:0 0 10px;font-size:13px;color:var(--muted)">Buying or granting this Program automatically unlocks every course listed below in order.</p>
      <div id="modal-program-courses-list"></div>
      <div class="grid2" style="margin-top:10px">
        <div class="field">
          <label for="pc-add-sku">Add course (KUR)</label>
          <select id="pc-add-sku"></select>
        </div>
        <div class="field">
          <label for="pc-add-section">Section / Track (optional)</label>
          <input id="pc-add-section" type="text" placeholder="e.g. Foundation, Testing">
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
        <button id="btn-add-prog-course" class="btn sm primary" type="button">+ Add Course to Program</button>
      </div>
    </div>

    <div id="prices-section" style="margin-top:16px;padding-top:14px;border-top:1px solid var(--line)">
      <strong style="display:block;margin-bottom:8px">Prices (product_prices)</strong>
      <div id="modal-prices-list"></div>
      <div class="grid2" style="margin-top:10px">
        <div class="field">
          <label for="pr-label">Price label</label>
          <input id="pr-label" type="text" value="Standard">
        </div>
        <div class="field">
          <label for="pr-nok">Amount (NOK, whole kroner)</label>
          <input id="pr-nok" type="number" min="0" step="1" placeholder="190">
        </div>
      </div>
      <div class="grid2">
        <div class="field">
          <label for="pr-billing">Billing</label>
          <select id="pr-billing">
            <option value="once">once (one-time)</option>
            <option value="monthly">monthly</option>
            <option value="halfyear">halfyear</option>
            <option value="yearly">yearly</option>
          </select>
        </div>
        <div class="field">
          <label for="pr-stripe-id">Stripe price_id (optional)</label>
          <input id="pr-stripe-id" type="text" placeholder="price_…" class="mono">
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">
        <button id="btn-save-price" class="btn sm" type="button">Save Price</button>
        <span style="flex:1"></span>
        <select id="sync-stripe-mode" style="padding:5px 8px;font-size:13px">
          <option value="test">Stripe: test</option>
          <option value="prod">Stripe: prod (live)</option>
        </select>
        <button id="btn-sync-stripe" class="btn sm primary" type="button">Sync to Stripe</button>
      </div>
    </div>

    <div class="modal-actions">
      <button id="btn-archive-prod" class="btn danger" type="button">Archive (ended)</button>
      <a id="btn-open-store" class="btn hidden" href="#" target="_blank" rel="noopener">Open in Store ↗</a>
      <span style="flex:1"></span>
      <button id="btn-close-modal" class="btn" type="button">Close</button>
      <button id="btn-save-prod" class="btn primary" type="button">Save Product</button>
    </div>
  </div>
</div>

<script>
(function () {
  var SKU_PREFIX = ${JSON.stringify(skuPrefix)};
  var EDITOR_ORIGIN = ${JSON.stringify(editorOrigin)};
  var COMMERCE_ORIGIN = ${JSON.stringify(commerceOrigin)};
  var DOMAIN = ${JSON.stringify(cfg.domain)};
  var state = { products: [], editingSku: null };

  function readUser() {
    for (var i = 0; i < 2; i++) {
      try {
        var raw = localStorage.getItem(i === 0 ? 'vegvisr_user' : 'user');
        if (!raw) continue;
        var u = JSON.parse(raw);
        var tok = u && (u.token || u.emailVerificationToken);
        if (u && u.email && tok) return { email: u.email, token: tok };
      } catch (_) {}
    }
    return null;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function showBanner(text, kind) {
    var el = document.getElementById('banner');
    if (!text) { el.className = 'msg hidden'; el.textContent = ''; return; }
    el.className = 'msg ' + (kind || 'ok');
    el.textContent = text;
  }

  async function api(path, opts) {
    var u = readUser();
    if (!u) throw new Error('Not signed in');
    var headers = Object.assign({
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + u.token,
      'X-Actor-Email': u.email
    }, (opts && opts.headers) || {});
    var res = await fetch(path, Object.assign({}, opts || {}, { headers: headers }));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.success === false) {
      var err = new Error(data.error || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function renderStats(list) {
    var active = list.filter(function (p) { return p.status === 'active'; }).length;
    var draft = list.filter(function (p) { return p.status === 'draft'; }).length;
    var graphed = list.filter(function (p) { return p.graph_id; }).length;
    var striped = list.filter(function (p) { return p.stripe_product_id; }).length;
    document.getElementById('prod-stats').innerHTML =
      '<div class="stat"><div class="k">Total</div><div class="v">' + list.length + '</div></div>' +
      '<div class="stat"><div class="k">Active (in store)</div><div class="v">' + active + '</div></div>' +
      '<div class="stat"><div class="k">Draft</div><div class="v">' + draft + '</div></div>' +
      '<div class="stat"><div class="k">Linked to Graph</div><div class="v">' + graphed + '</div></div>' +
      '<div class="stat"><div class="k">Synced to Stripe</div><div class="v">' + striped + '</div></div>';
  }

  async function refreshTypeFilter() {
    try {
      var data = await api('/admin/sku-types');
      var sel = document.getElementById('f-type');
      var cur = sel.value;
      var types = data.sku_types || [];
      sel.innerHTML = '<option value="">All SKU types</option>' + types.map(function (t) {
        return '<option value="' + esc(t.code) + '">' + esc(t.code) + ' – ' + esc(t.label) + '</option>';
      }).join('');
      sel.value = cur;
    } catch (_) {}
  }

  async function loadProducts() {
    var qs = new URLSearchParams();
    var q = document.getElementById('f-q').value.trim();
    var t = document.getElementById('f-type').value;
    var st = document.getElementById('f-status').value;
    if (q) qs.set('q', q);
    if (t) qs.set('type', t);
    if (st) qs.set('status', st);
    var url = '/admin/products' + (qs.toString() ? '?' + qs.toString() : '');
    try {
      var data = await api(url);
      state.products = data.products || [];
      renderStats(state.products);
      var tbody = document.getElementById('prod-tbody');
      if (!state.products.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="muted">No products found.</td></tr>';
        return;
      }
      tbody.innerHTML = state.products.map(function (p) {
        var pricesHtml = (p.prices || []).map(function (pr) {
          var kr = Math.round(pr.amount_minor / 100);
          return '<div>' + esc(pr.label) + ': <strong>' + kr + ' ' + esc(String(pr.currency || 'NOK').toUpperCase()) + '</strong>' +
            (pr.active ? '' : ' <span class="muted">(inactive)</span>') + '</div>';
        }).join('') || '<span class="muted">No price</span>';
        var linksHtml =
          '<div>Sales: ' + (p.sales_graph_id ? '<a class="mono" href="' + esc(EDITOR_ORIGIN) + '/?graphId=' + encodeURIComponent(p.sales_graph_id) + '" target="_blank" rel="noopener">' + esc(p.sales_graph_id.slice(0, 8)) + '…</a>' : '<span class="muted">–</span>') + '</div>' +
          '<div>Delivery: ' + (p.graph_id ? '<a class="mono" href="' + esc(EDITOR_ORIGIN) + '/?graphId=' + encodeURIComponent(p.graph_id) + '" target="_blank" rel="noopener">' + esc(p.graph_id.slice(0, 8)) + '…</a>' : '<span class="muted">–</span>') + '</div>' +
          '<div>Stripe: ' + (p.stripe_product_id ? '<span class="mono">' + esc(p.stripe_product_id) + '</span>' : '<span class="muted">–</span>') + '</div>';
        return '<tr>' +
          '<td class="mono"><strong>' + esc(p.sku) + '</strong></td>' +
          '<td><div><strong>' + esc(p.name) + '</strong></div>' + (p.family ? '<div class="muted" style="font-size:12.5px">' + esc(p.family) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + esc(p.status) + '">' + esc(p.status) + '</span></td>' +
          '<td>' + pricesHtml + '</td>' +
          '<td>' + linksHtml + '</td>' +
          '<td>' + (p.purchase_count || 0) + '</td>' +
          '<td><div style="display:flex;gap:6px;flex-wrap:wrap">' +
            '<a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '" target="_blank" rel="noopener">Store ↗</a>' +
            '<button class="btn sm" data-edit="' + esc(p.sku) + '" type="button">Edit</button>' +
          '</div></td>' +
        '</tr>';
      }).join('');
      tbody.querySelectorAll('[data-edit]').forEach(function (btn) {
        btn.addEventListener('click', function () { openEditModal(btn.getAttribute('data-edit')); });
      });
    } catch (e) {
      showBanner(e.status === 403 ? 'No admin access for this email address.' : ('Failed to load products: ' + e.message), 'err');
    }
  }

  function renderModalPrices(prices) {
    var box = document.getElementById('modal-prices-list');
    if (!prices || !prices.length) {
      box.innerHTML = '<div class="muted" style="font-size:13px">No prices registered yet.</div>';
      return;
    }
    box.innerHTML = prices.map(function (pr) {
      var kr = Math.round(pr.amount_minor / 100);
      return '<div class="price-row">' +
        '<div><strong>' + esc(pr.label) + '</strong> · ' + kr + ' ' + esc(String(pr.currency || 'NOK').toUpperCase()) + ' (' + esc(pr.billing) + ')' +
        (pr.stripe_price_id ? ' · <span class="mono">' + esc(pr.stripe_price_id) + '</span>' : '') +
        (pr.active ? '' : ' <span class="pill ended">inactive</span>') + '</div>' +
        (pr.active ? '<button class="btn sm danger" data-deact-price="' + esc(pr.label) + '" type="button">Deactivate</button>' : '') +
      '</div>';
    }).join('');
    box.querySelectorAll('[data-deact-price]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var lbl = b.getAttribute('data-deact-price');
        try {
          var res = await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/prices/' + encodeURIComponent(lbl), { method: 'DELETE' });
          renderModalPrices(res.product.prices);
          loadProducts();
          showBanner('Deactivated price "' + lbl + '" on ' + state.editingSku, 'ok');
        } catch (e) { showBanner(e.message, 'err'); }
      });
    });
  }

  function syncEditorLinks() {
    var sg = document.getElementById('m-sales-graph').value.trim();
    var dg = document.getElementById('m-graph').value.trim();
    var sl = document.getElementById('link-sales-graph');
    var dl = document.getElementById('link-deliv-graph');
    if (sg) { sl.href = EDITOR_ORIGIN + '/?graphId=' + encodeURIComponent(sg); sl.classList.remove('hidden'); } else { sl.classList.add('hidden'); }
    if (dg) { dl.href = EDITOR_ORIGIN + '/?graphId=' + encodeURIComponent(dg); dl.classList.remove('hidden'); } else { dl.classList.add('hidden'); }
  }

  async function loadGraphsDatalist() {
    try {
      var res = await api('/admin/graphs');
      var dl = document.getElementById('graphs-datalist');
      dl.innerHTML = (res.graphs || []).map(function (g) {
        return '<option value="' + esc(g.id) + '">' + esc(g.title) + '</option>';
      }).join('');
    } catch (_) {}
  }

  function openNewModal() {
    state.editingSku = null;
    document.getElementById('modal-title').textContent = 'New Product';
    var skuInput = document.getElementById('m-sku');
    skuInput.disabled = false;
    skuInput.value = '';
    document.getElementById('m-status').value = 'draft';
    document.getElementById('m-name').value = '';
    document.getElementById('m-family').value = '';
    document.getElementById('m-sales-graph').value = '';
    document.getElementById('m-graph').value = '';
    document.getElementById('m-stripe').value = '';
    document.getElementById('m-isbn').value = '';
    document.getElementById('m-recommended').value = '';
    document.getElementById('embed-box').classList.add('hidden');
    syncEditorLinks();
    document.getElementById('btn-archive-prod').classList.add('hidden');
    document.getElementById('btn-open-store').classList.add('hidden');
    document.getElementById('program-courses-section').classList.add('hidden');
    document.getElementById('prices-section').classList.add('hidden');
    document.getElementById('prod-modal').classList.remove('hidden');
  }

  var modalProgramCourses = [];

  function populateCourseDropdown() {
    var sel = document.getElementById('pc-add-sku');
    if (!sel) return;
    var used = {};
    modalProgramCourses.forEach(function (c) { used[c.sku] = true; });
    var allProds = Array.isArray(state.products) ? state.products : [];
    var candidates = allProds.filter(function (x) {
      return x.sku !== state.editingSku && !used[x.sku] && (x.type === 'KUR' || x.type === 'PRD' || x.type === 'TES');
    });
    candidates.sort(function (a, b) {
      if (a.type === 'KUR' && b.type !== 'KUR') return -1;
      if (b.type === 'KUR' && a.type !== 'KUR') return 1;
      return String(a.sku).localeCompare(String(b.sku));
    });
    sel.innerHTML = candidates.length
      ? candidates.map(function (c) {
          return '<option value="' + esc(c.sku) + '">' + esc(c.sku) + ' — ' + esc(c.name) + ' [' + esc(c.type) + ']</option>';
        }).join('')
      : '<option value="">No available courses to add</option>';
  }

  function renderModalProgramCourses(list) {
    modalProgramCourses = Array.isArray(list) ? list : [];
    var host = document.getElementById('modal-program-courses-list');
    if (!host) return;
    if (!modalProgramCourses.length) {
      host.innerHTML = '<div style="font-size:13px;color:var(--muted);padding:6px 0">No courses linked to this Program yet.</div>';
    } else {
      host.innerHTML = modalProgramCourses.map(function (c, i) {
        return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px;background:#f8fafc">' +
          '<div style="min-width:0">' +
            '<span class="mono" style="font-weight:700;font-size:12.5px">' + esc(c.sku) + '</span> ' +
            '<span>' + esc(c.name) + '</span>' +
            (c.section ? ' <span class="badge">' + esc(c.section) + '</span>' : '') +
            (c.lessons > 0 ? ' <span style="font-size:12px;color:var(--muted)">(' + c.lessons + ' steps)</span>' : '') +
          '</div>' +
          '<div style="display:flex;gap:4px;flex-shrink:0">' +
            '<button class="btn sm" type="button" data-pc-up="' + i + '"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
            '<button class="btn sm" type="button" data-pc-down="' + i + '"' + (i === modalProgramCourses.length - 1 ? ' disabled' : '') + '>↓</button>' +
            '<button class="btn sm danger" type="button" data-pc-del="' + esc(c.sku) + '">×</button>' +
          '</div>' +
        '</div>';
      }).join('');
      host.querySelectorAll('[data-pc-up]').forEach(function (b) {
        b.addEventListener('click', function () { moveProgramCourse(Number(b.getAttribute('data-pc-up')), -1); });
      });
      host.querySelectorAll('[data-pc-down]').forEach(function (b) {
        b.addEventListener('click', function () { moveProgramCourse(Number(b.getAttribute('data-pc-down')), 1); });
      });
      host.querySelectorAll('[data-pc-del]').forEach(function (b) {
        b.addEventListener('click', function () { removeProgramCourse(b.getAttribute('data-pc-del')); });
      });
    }
    populateCourseDropdown();
  }

  async function saveProgramCourseOrder(nextList) {
    if (!state.editingSku) return;
    try {
      var payload = nextList.map(function (c, i) {
        return { sku: c.sku, sort_order: (i + 1) * 10, section: c.section || undefined };
      });
      var res = await api('/admin/programs/' + encodeURIComponent(state.editingSku) + '/courses', {
        method: 'PUT',
        body: JSON.stringify({ courses: payload })
      });
      renderModalProgramCourses(res.courses || []);
      showBanner('Updated courses for ' + state.editingSku, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function moveProgramCourse(idx, dir) {
    var j = idx + dir;
    if (j < 0 || j >= modalProgramCourses.length) return;
    var next = modalProgramCourses.slice();
    var tmp = next[idx];
    next[idx] = next[j];
    next[j] = tmp;
    await saveProgramCourseOrder(next);
  }

  async function addProgramCourse() {
    if (!state.editingSku) return;
    var sku = document.getElementById('pc-add-sku').value;
    var section = document.getElementById('pc-add-section').value.trim();
    if (!sku) return;
    try {
      var res = await api('/admin/programs/' + encodeURIComponent(state.editingSku) + '/courses', {
        method: 'POST',
        body: JSON.stringify({ course_sku: sku, section: section || undefined })
      });
      document.getElementById('pc-add-section').value = '';
      renderModalProgramCourses(res.courses || []);
      showBanner('Added ' + sku + ' to ' + state.editingSku, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function removeProgramCourse(courseSku) {
    if (!state.editingSku || !courseSku) return;
    try {
      var res = await api('/admin/programs/' + encodeURIComponent(state.editingSku) + '/courses/' + encodeURIComponent(courseSku), {
        method: 'DELETE'
      });
      renderModalProgramCourses(res.courses || []);
      showBanner('Removed ' + courseSku + ' from ' + state.editingSku, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function openEditModal(sku) {
    try {
      var res = await api('/admin/products/' + encodeURIComponent(sku));
      var p = res.product;
      state.editingSku = p.sku;
      document.getElementById('modal-title').textContent = 'Edit ' + p.sku;
      var skuInput = document.getElementById('m-sku');
      skuInput.value = p.sku;
      skuInput.disabled = true;
      document.getElementById('m-status').value = p.status;
      document.getElementById('m-name').value = p.name || '';
      document.getElementById('m-family').value = p.family || '';
      document.getElementById('m-sales-graph').value = p.sales_graph_id || '';
      document.getElementById('m-graph').value = p.graph_id || '';
      document.getElementById('m-stripe').value = p.stripe_product_id || '';
      document.getElementById('m-isbn').value = p.isbn || '';
      document.getElementById('m-recommended').value = Array.isArray(p.recommended_skus) ? p.recommended_skus.join(', ') : '';
      document.getElementById('m-embed').value = '<world-buy sku="' + p.sku + '" show-recommended></world-buy>' + String.fromCharCode(10) + '<scr' + 'ipt src="' + COMMERCE_ORIGIN + '/embed.js" defer></scr' + 'ipt>';
      document.getElementById('embed-box').classList.remove('hidden');
      syncEditorLinks();
      document.getElementById('btn-archive-prod').classList.remove('hidden');
      var storeLink = document.getElementById('btn-open-store');
      storeLink.href = '/p/' + encodeURIComponent(p.sku);
      storeLink.classList.remove('hidden');
      document.getElementById('prices-section').classList.remove('hidden');
      renderModalPrices(p.prices || []);
      var pcSec = document.getElementById('program-courses-section');
      if (p.type === 'PRO') {
        pcSec.classList.remove('hidden');
        try {
          var pcRes = await api('/admin/programs/' + encodeURIComponent(p.sku) + '/courses');
          renderModalProgramCourses(pcRes.courses || []);
        } catch (_) {
          renderModalProgramCourses([]);
        }
      } else {
        pcSec.classList.add('hidden');
      }
      document.getElementById('prod-modal').classList.remove('hidden');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function saveProduct() {
    var payload = {
      name: document.getElementById('m-name').value.trim(),
      status: document.getElementById('m-status').value,
      family: document.getElementById('m-family').value.trim() || null,
      sales_graph_id: document.getElementById('m-sales-graph').value.trim() || null,
      graph_id: document.getElementById('m-graph').value.trim() || null,
      stripe_product_id: document.getElementById('m-stripe').value.trim() || null,
      isbn: document.getElementById('m-isbn').value.trim() || null,
      recommended_skus: document.getElementById('m-recommended').value.trim() || null
    };
    try {
      if (state.editingSku) {
        await api('/admin/products/' + encodeURIComponent(state.editingSku), { method: 'PATCH', body: JSON.stringify(payload) });
        showBanner('Saved ' + state.editingSku, 'ok');
      } else {
        payload.sku = document.getElementById('m-sku').value.trim().toUpperCase();
        await api('/admin/products', { method: 'POST', body: JSON.stringify(payload) });
        showBanner('Created ' + payload.sku, 'ok');
        refreshTypeFilter();
      }
      document.getElementById('prod-modal').classList.add('hidden');
      loadProducts();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function savePrice() {
    if (!state.editingSku) return;
    var label = document.getElementById('pr-label').value.trim();
    var nok = Number(document.getElementById('pr-nok').value);
    if (!label || !Number.isFinite(nok) || nok < 0) { showBanner('Enter a valid price label and amount in NOK.', 'err'); return; }
    try {
      var res = await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/prices/' + encodeURIComponent(label), {
        method: 'PUT',
        body: JSON.stringify({
          amount_minor: Math.round(nok * 100),
          currency: 'nok',
          billing: document.getElementById('pr-billing').value,
          stripe_price_id: document.getElementById('pr-stripe-id').value.trim() || null,
          active: true
        })
      });
      renderModalPrices(res.product.prices);
      loadProducts();
      showBanner('Saved price "' + label + '" on ' + state.editingSku, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function syncToStripe() {
    if (!state.editingSku) return;
    var btn = document.getElementById('btn-sync-stripe');
    var mode = document.getElementById('sync-stripe-mode').value;
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    try {
      var res = await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/sync-stripe', {
        method: 'POST',
        body: JSON.stringify({ mode: mode })
      });
      document.getElementById('m-stripe').value = res.stripe_product_id || '';
      renderModalPrices((res.product && res.product.prices) || []);
      loadProducts();
      showBanner('Synced ' + state.editingSku + ' to Stripe (' + res.mode + '): ' + res.stripe_product_id + ' / ' + res.stripe_price_id, 'ok');
    } catch (e) {
      showBanner('Stripe sync failed: ' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sync to Stripe';
    }
  }

  async function archiveProduct() {
    if (!state.editingSku) return;
    if (!confirm('Set ' + state.editingSku + ' to status "ended"? (SKUs are never deleted.)')) return;
    try {
      await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/archive', { method: 'POST' });
      document.getElementById('prod-modal').classList.add('hidden');
      loadProducts();
      showBanner('Archived ' + state.editingSku + ' (status = ended).', 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadSkuTypes() {
    try {
      var data = await api('/admin/sku-types');
      var rows = data.sku_types || [];
      var tbody = document.getElementById('st-tbody');
      tbody.innerHTML = rows.length
        ? rows.map(function (t) {
            return '<tr><td class="mono"><strong>' + esc(t.code) + '</strong></td>' +
              '<td class="mono muted">' + esc(SKU_PREFIX + '-' + t.code + '-0001') + '</td>' +
              '<td>' + esc(t.label) + '</td><td class="muted">' + esc(t.description || '–') + '</td>' +
              '<td><span class="pill ' + (t.active ? 'active' : 'ended') + '">' + (t.active ? 'active' : 'inactive') + '</span></td>' +
              '<td>' + (t.active ? '<button class="btn sm danger" data-del-st="' + esc(t.code) + '" type="button">Deactivate</button>' : '') + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No SKU types defined yet. Add your own above or run the SKU Definition Flow in VEGR.AI Chat.</td></tr>';
      tbody.querySelectorAll('[data-del-st]').forEach(function (b) {
        b.addEventListener('click', async function () {
          try {
            await api('/admin/sku-types/' + encodeURIComponent(b.getAttribute('data-del-st')), { method: 'DELETE' });
            showBanner('SKU type deactivated.', 'ok');
            loadSkuTypes();
            refreshTypeFilter();
          } catch (e) { showBanner(e.message, 'err'); }
        });
      });
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function saveSkuType() {
    var code = document.getElementById('st-code').value.trim().toUpperCase();
    var label = document.getElementById('st-label').value.trim();
    var description = document.getElementById('st-desc').value.trim();
    if (!code || !label) { showBanner('Code and label are required.', 'err'); return; }
    try {
      await api('/admin/sku-types/' + encodeURIComponent(code), {
        method: 'PUT',
        body: JSON.stringify({ label: label, description: description || null, active: true })
      });
      document.getElementById('st-code').value = '';
      document.getElementById('st-label').value = '';
      document.getElementById('st-desc').value = '';
      showBanner('Saved SKU type ' + code, 'ok');
      loadSkuTypes();
      refreshTypeFilter();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadPurchasesAndOrders() {
    var qs = new URLSearchParams({ limit: '100' });
    var email = document.getElementById('p-email').value.trim();
    var sku = document.getElementById('p-sku').value.trim();
    if (email) qs.set('email', email);
    if (sku) qs.set('sku', sku);
    try {
      var res = await Promise.all([api('/admin/orders?' + qs), api('/admin/purchases?' + qs)]);
      var ord = res[0];
      var pur = res[1];
      document.getElementById('orders-tbody').innerHTML = (ord.orders || []).length
        ? ord.orders.map(function (o) {
            return '<tr><td class="mono">' + esc((o.created_at || '').slice(0, 10)) + '</td><td>' + esc(o.email) + '</td><td class="mono">' + esc(o.product_ref) + '</td><td>' + (o.amount != null ? Math.round(o.amount / 100) + ' ' + esc(String(o.currency || 'NOK').toUpperCase()) : '–') + '</td><td>' + esc(o.provider) + '</td><td>' + esc(o.status) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No live orders found.</td></tr>';
      document.getElementById('purchases-tbody').innerHTML = (pur.purchases || []).length
        ? pur.purchases.map(function (p) {
            return '<tr><td class="mono">' + esc((p.purchased_at || p.imported_at || '').slice(0, 10)) + '</td><td>' + esc(p.email) + '</td><td class="mono">' + esc(p.sku) + '</td><td>' + (p.amount_minor != null ? Math.round(p.amount_minor / 100) + ' ' + esc(String(p.currency || 'NOK').toUpperCase()) : '–') + '</td><td>' + esc(p.source) + '</td><td>' + esc(p.status) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No purchases found.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadGrants() {
    try {
      var qs = new URLSearchParams();
      var email = document.getElementById('g-email').value.trim();
      var ref = document.getElementById('g-sku').value.trim();
      if (email) qs.set('email', email);
      if (ref) qs.set('product_ref', ref);
      if (document.getElementById('g-active-only').checked) qs.set('active_only', '1');
      var data = await api('/admin/grants?' + qs);
      var tb = document.getElementById('grants-tbody');
      tb.innerHTML = (data.grants || []).length
        ? data.grants.map(function (g) {
            var isRevoked = Boolean(g.revoked_at);
            var statusPill = isRevoked
              ? '<span class="pill ended">revoked</span>'
              : '<span class="pill active">active</span>';
            var actBtn = isRevoked
              ? ''
              : '<button class="btn sm danger" data-revoke-grant="' + esc(g.id) + '" type="button">Revoke</button>';
            return '<tr><td>' + esc(g.email) + '</td><td class="mono">' + esc(g.product_ref) + '</td><td>' + esc(g.kind) + '</td><td>' + esc(g.source) + '</td><td class="mono">' + esc((g.starts_at || '').slice(0, 10)) + '</td><td>' + statusPill + '</td><td>' + actBtn + '</td></tr>';
          }).join('')
        : '<tr><td colspan="7" class="muted">No grants found.</td></tr>';
      tb.querySelectorAll('[data-revoke-grant]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var id = b.getAttribute('data-revoke-grant');
          try {
            await api('/admin/grants/' + encodeURIComponent(id) + '/revoke', { method: 'POST', body: '{}' });
            showBanner('Access grant revoked.', 'ok');
            loadGrants();
          } catch (e) { showBanner(e.message, 'err'); }
        });
      });
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function createGrant() {
    var email = document.getElementById('ng-email').value.trim();
    var productRef = document.getElementById('ng-sku').value.trim();
    var kind = document.getElementById('ng-kind').value || 'product';
    if (!email || !productRef) { showBanner('Email and SKU/graph are required.', 'err'); return; }
    try {
      await api('/admin/grants', {
        method: 'POST',
        body: JSON.stringify({ email: email, product_ref: productRef, kind: kind, source: 'manual' })
      });
      document.getElementById('ng-email').value = '';
      document.getElementById('ng-sku').value = '';
      showBanner('Granted ' + productRef + ' to ' + email, 'ok');
      loadGrants();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadMemberships() {
    try {
      var qs = new URLSearchParams();
      var email = document.getElementById('m-email').value.trim();
      if (email) qs.set('email', email);
      var data = await api('/admin/memberships' + (qs.toString() ? '?' + qs.toString() : ''));
      document.getElementById('mem-tbody').innerHTML = (data.memberships || []).length
        ? data.memberships.map(function (m) {
            return '<tr><td>' + esc(m.email) + '</td><td class="mono">' + esc(m.plan) + '</td><td>' + esc(m.status) + '</td><td>' + esc(m.provider) + '</td><td class="mono">' + esc((m.current_period_end || '–').slice(0, 10)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="5" class="muted">No memberships found.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadAdmins() {
    try {
      var data = await api('/admin/admins');
      var canManage = Boolean(data.canManage);
      document.getElementById('adm-form-card').classList.toggle('hidden', !canManage);
      document.getElementById('adm-primary').textContent = (data.primaryAdmins || []).join(', ') || '–';
      var tb = document.getElementById('adm-tbody');
      tb.innerHTML = (data.admins || []).length
        ? data.admins.map(function (a) {
            var rmBtn = canManage
              ? '<button class="btn sm danger" data-rm-admin="' + esc(a.email) + '" type="button">Remove</button>'
              : '';
            return '<tr><td class="mono">' + esc(a.email) + '</td><td>' + esc(a.name || '–') + '</td><td><span class="pill active">' + esc(a.role || 'admin') + '</span></td><td class="muted">' + esc(a.addedBy || '–') + '</td><td class="mono muted">' + esc(String(a.updatedAt || '').slice(0, 16)) + '</td><td>' + rmBtn + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No delegated admins added yet.</td></tr>';
      tb.querySelectorAll('[data-rm-admin]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var em = b.getAttribute('data-rm-admin');
          if (!confirm('Remove admin access for ' + em + '?')) return;
          try {
            await api('/admin/admins/' + encodeURIComponent(em), { method: 'DELETE' });
            showBanner('Removed admin: ' + em, 'ok');
            loadAdmins();
          } catch (e) { showBanner(e.message, 'err'); }
        });
      });
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function addAdmin() {
    var email = document.getElementById('adm-email').value.trim();
    var name = document.getElementById('adm-name').value.trim();
    var role = document.getElementById('adm-role').value || 'admin';
    if (!email) { showBanner('Email is required.', 'err'); return; }
    try {
      await api('/admin/admins', {
        method: 'POST',
        body: JSON.stringify({ email: email, name: name || undefined, role: role })
      });
      document.getElementById('adm-email').value = '';
      document.getElementById('adm-name').value = '';
      showBanner('Added admin to ' + DOMAIN + ': ' + email, 'ok');
      loadAdmins();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
      tab.classList.add('active');
      var id = tab.getAttribute('data-tab');
      ['products', 'skutypes', 'orders', 'grants', 'memberships', 'admins'].forEach(function (name) {
        document.getElementById('tab-' + name).classList.toggle('hidden', name !== id);
      });
      if (id === 'skutypes') loadSkuTypes();
      if (id === 'orders') loadPurchasesAndOrders();
      if (id === 'grants') loadGrants();
      if (id === 'memberships') loadMemberships();
      if (id === 'admins') loadAdmins();
    });
  });

  document.getElementById('btn-reload-prods').addEventListener('click', loadProducts);
  document.getElementById('btn-new-prod').addEventListener('click', openNewModal);
  document.getElementById('btn-close-modal').addEventListener('click', function () { document.getElementById('prod-modal').classList.add('hidden'); });
  document.getElementById('prod-modal').addEventListener('click', function (e) { if (e.target === this) this.classList.add('hidden'); });
  document.getElementById('btn-save-prod').addEventListener('click', saveProduct);
  document.getElementById('btn-add-prog-course').addEventListener('click', addProgramCourse);
  document.getElementById('btn-save-price').addEventListener('click', savePrice);
  document.getElementById('btn-sync-stripe').addEventListener('click', syncToStripe);
  document.getElementById('btn-archive-prod').addEventListener('click', archiveProduct);
  document.getElementById('btn-save-st').addEventListener('click', saveSkuType);
  document.getElementById('btn-load-orders').addEventListener('click', loadPurchasesAndOrders);
  document.getElementById('btn-load-grants').addEventListener('click', loadGrants);
  document.getElementById('btn-create-grant').addEventListener('click', createGrant);
  document.getElementById('g-active-only').addEventListener('change', loadGrants);
  document.getElementById('btn-load-mem').addEventListener('click', loadMemberships);
  document.getElementById('btn-add-admin').addEventListener('click', addAdmin);
  document.getElementById('f-type').addEventListener('change', loadProducts);
  document.getElementById('f-status').addEventListener('change', loadProducts);
  document.getElementById('f-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadProducts(); });
  document.getElementById('p-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadPurchasesAndOrders(); });
  document.getElementById('p-sku').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadPurchasesAndOrders(); });
  document.getElementById('g-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadGrants(); });
  document.getElementById('g-sku').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadGrants(); });
  document.getElementById('m-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadMemberships(); });
  document.getElementById('m-sales-graph').addEventListener('input', syncEditorLinks);
  document.getElementById('m-graph').addEventListener('input', syncEditorLinks);

  function boot() {
    var u = readUser();
    if (!u) return false;
    showBanner('', '');
    document.getElementById('actor-label').textContent = u.email;
    refreshTypeFilter();
    loadProducts();
    loadGraphsDatalist();
    return true;
  }

  var tries = 0;
  (function waitAuth() { if (boot()) return; if (tries++ < 120) setTimeout(waitAuth, 500); })();
})();
</script>
<vegvisr-auth require-auth app-name="${brandName} – Store Admin"${logoAttr} brand="auto"></vegvisr-auth>
</body>
</html>`;
}
