// Clean, domain-neutral Store Admin UI with per-store SKU Types management.
export function renderAdminHtml(cfg) {
  const brandName = cfg.brandName || cfg.domain;
  const accent = cfg.brandAccent || '#3b82f6';
  const skuPrefix = cfg.skuPrefix || 'PRD';
  const logoAttr = cfg.brandLogoUrl ? ` logo="${cfg.brandLogoUrl}"` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${brandName} – Store Admin</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<script type="module" src="https://api.vegvisr.org/components/vegvisr-auth.js"></script>
<style>
  :root {
    --bg: #f8fafc; --card: #ffffff; --ink: #1e293b; --muted: #64748b;
    --line: #e2e8f0; --accent: ${accent}; --ok: #15803d; --ok-bg: #dcfce7;
    --warn: #b45309; --warn-bg: #fef3c7; --danger: #b91c1c; --danger-bg: #fee2e2;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: 'Inter', system-ui, sans-serif; font-size: 14.5px; line-height: 1.45; }
  header { position: sticky; top: 0; z-index: 20; background: #fff; border-bottom: 1px solid var(--line); padding: 12px 20px; display: flex; align-items: center; justify-content: space-between; gap: 14px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; }
  .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; padding: 3px 8px; border-radius: 999px; background: rgba(59,130,246,.12); color: var(--accent); }
  main { max-width: 1160px; margin: 0 auto; padding: 20px; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--line); margin-bottom: 18px; }
  .tab { appearance: none; border: 0; background: transparent; padding: 10px 15px; font: 600 14.5px/1 inherit; color: var(--muted); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; }
  .tab.active { color: var(--accent); border-bottom-color: var(--accent); }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
  input, select { font: inherit; color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 8px 11px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--line); background: #fff; color: var(--ink); padding: 8px 13px; border-radius: 8px; font: 600 13.5px/1 inherit; cursor: pointer; text-decoration: none; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.danger { background: var(--danger-bg); border-color: #fecaca; color: var(--danger); }
  .btn.sm { padding: 5px 9px; font-size: 12.5px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  th { background: #f8fafc; font-weight: 700; font-size: 11.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 700; }
  .pill.active { background: var(--ok-bg); color: var(--ok); }
  .pill.draft { background: var(--warn-bg); color: var(--warn); }
  .pill.ended { background: #f1f5f9; color: #475569; }
  .mono { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; }
  .muted { color: var(--muted); }
  .msg { padding: 11px 14px; border-radius: 8px; margin-bottom: 14px; font-weight: 500; }
  .msg.err { background: var(--danger-bg); color: var(--danger); }
  .msg.ok { background: var(--ok-bg); color: var(--ok); }
  .hidden { display: none !important; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>${brandName}</span>
    <span class="badge">Store Admin · ${skuPrefix}</span>
  </div>
  <div style="padding-right:220px"><span id="actor-label" class="muted"></span></div>
</header>

<main>
  <div id="banner" class="msg hidden"></div>

  <div class="tabs" role="tablist">
    <button class="tab active" data-tab="products">Products</button>
    <button class="tab" data-tab="skutypes">SKU Types</button>
    <button class="tab" data-tab="orders">Orders &amp; Purchases</button>
    <button class="tab" data-tab="grants">Access (Grants)</button>
    <button class="tab" data-tab="memberships">Memberships</button>
    <button class="tab" data-tab="admins">Admins</button>
  </div>

  <section id="tab-products">
    <div class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Quick Add Product</strong>
      <div class="toolbar" style="margin:0">
        <input id="np-sku" type="text" placeholder="${skuPrefix}-PRD-0001" class="mono" style="width:170px">
        <input id="np-name" type="text" placeholder="Product name" style="flex:1;min-width:180px">
        <input id="np-nok" type="number" min="0" step="1" placeholder="Price (NOK)" style="width:120px">
        <select id="np-status"><option value="draft">draft</option><option value="active">active</option></select>
        <button id="btn-create-prod" class="btn primary" type="button">+ Create</button>
      </div>
    </div>
    <div class="toolbar">
      <input id="f-q" type="search" placeholder="Search SKU or name…" style="flex:1;min-width:200px">
      <button id="btn-reload-prods" class="btn" type="button">Refresh</button>
      <a class="btn" href="/" target="_blank" rel="noopener">Open Store ↗</a>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>SKU</th><th>Name</th><th>Status</th><th>Price</th><th>Graph</th><th></th></tr></thead>
      <tbody id="prod-tbody"><tr><td colspan="6" class="muted">Loading…</td></tr></tbody>
    </table></div></div>
  </section>

  <section id="tab-skutypes" class="hidden">
    <div class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Define SKU Type for ${cfg.domain} (Prefix: ${skuPrefix})</strong>
      <div class="toolbar" style="margin:0">
        <input id="st-code" type="text" placeholder="Code (2-5 letters, e.g. PRD)" class="mono" style="width:190px">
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

  <section id="tab-orders" class="hidden">
    <div class="toolbar">
      <input id="p-email" type="search" placeholder="Filter by email…" style="min-width:220px">
      <button id="btn-load-orders" class="btn primary" type="button">Load Orders</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Email</th><th>Product</th><th>Amount</th><th>Provider</th><th>Status</th></tr></thead>
      <tbody id="orders-tbody"><tr><td colspan="6" class="muted">Click Load Orders…</td></tr></tbody>
    </table></div></div>
  </section>

  <section id="tab-grants" class="hidden">
    <div class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Grant manual access (unlocks product on My Page)</strong>
      <div class="toolbar" style="margin:0">
        <input id="ng-email" type="email" placeholder="customer@email.com" style="min-width:210px">
        <input id="ng-sku" type="text" placeholder="SKU (e.g. ${skuPrefix}-PRD-0001)" class="mono" style="width:190px">
        <select id="ng-kind">
          <option value="product">product</option>
          <option value="membership">membership</option>
          <option value="graph">graph</option>
        </select>
        <button id="btn-create-grant" class="btn primary" type="button">Grant Access</button>
      </div>
    </div>
    <div class="toolbar">
      <input id="g-email" type="search" placeholder="Filter by email…" style="min-width:200px">
      <input id="g-sku" type="search" placeholder="Filter by SKU…" class="mono" style="width:170px">
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:13.5px;color:var(--ink)">
        <input id="g-active-only" type="checkbox" checked> Active only
      </label>
      <button id="btn-load-grants" class="btn" type="button">Load Grants</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Email</th><th>Product (SKU/Graph)</th><th>Kind</th><th>Source</th><th>Start</th><th>Status</th><th></th></tr></thead>
      <tbody id="grants-tbody"><tr><td colspan="7" class="muted">Click Load Grants…</td></tr></tbody>
    </table></div></div>
  </section>

  <section id="tab-memberships" class="hidden">
    <div class="toolbar">
      <button id="btn-load-mem" class="btn primary" type="button">Load Memberships</button>
    </div>
    <div class="card"><div class="table-wrap"><table>
      <thead><tr><th>Email</th><th>Plan</th><th>Status</th><th>Provider</th><th>Period End</th></tr></thead>
      <tbody id="mem-tbody"><tr><td colspan="5" class="muted">Click Load Memberships…</td></tr></tbody>
    </table></div></div>
  </section>

  <section id="tab-admins" class="hidden">
    <div id="adm-form-card" class="card" style="padding:14px;margin-bottom:14px">
      <strong style="display:block;margin-bottom:8px">Add World Admin (stored in ${cfg.domain}'s own D1)</strong>
      <div class="toolbar" style="margin:0">
        <input id="adm-email" type="email" placeholder="admin@email.com" style="min-width:210px">
        <input id="adm-name" type="text" placeholder="Name (optional)" style="flex:1;min-width:180px">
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

<script>
(function () {
  var SKU_PREFIX = ${JSON.stringify(skuPrefix)};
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
    var headers = Object.assign({ 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + u.token, 'X-Actor-Email': u.email }, (opts && opts.headers) || {});
    var res = await fetch(path, Object.assign({}, opts || {}, { headers: headers }));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.success === false) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  async function loadProducts() {
    try {
      var q = document.getElementById('f-q').value.trim();
      var data = await api('/admin/products' + (q ? '?q=' + encodeURIComponent(q) : ''));
      var rows = data.products || [];
      document.getElementById('prod-tbody').innerHTML = rows.length
        ? rows.map(function (p) {
            var pr = (p.prices || [])[0];
            var priceStr = pr ? Math.round(pr.amount_minor / 100) + ' ' + String(pr.currency || 'NOK').toUpperCase() : '–';
            return '<tr><td class="mono"><strong>' + esc(p.sku) + '</strong></td><td>' + esc(p.name) + '</td>' +
              '<td><span class="pill ' + esc(p.status) + '">' + esc(p.status) + '</span></td>' +
              '<td>' + esc(priceStr) + '</td><td class="mono muted">' + esc(p.sales_graph_id || p.graph_id || '–') + '</td>' +
              '<td><a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '" target="_blank" rel="noopener">View</a></td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No products yet. Define your SKU types first or create your first product above.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function createProduct() {
    var sku = document.getElementById('np-sku').value.trim().toUpperCase();
    var name = document.getElementById('np-name').value.trim();
    var nok = Number(document.getElementById('np-nok').value || 0);
    var status = document.getElementById('np-status').value;
    if (!sku || !name) { showBanner('SKU and product name are required.', 'err'); return; }
    try {
      await api('/admin/products', {
        method: 'POST',
        body: JSON.stringify({ sku: sku, name: name, status: status, prices: [{ label: 'Standard', amount_minor: Math.round(nok * 100), currency: 'nok', billing: 'once' }] })
      });
      document.getElementById('np-sku').value = '';
      document.getElementById('np-name').value = '';
      showBanner('Created product ' + sku, 'ok');
      loadProducts();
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
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadOrders() {
    try {
      var email = document.getElementById('p-email').value.trim();
      var data = await api('/admin/orders' + (email ? '?email=' + encodeURIComponent(email) : ''));
      document.getElementById('orders-tbody').innerHTML = (data.orders || []).length
        ? data.orders.map(function (o) {
            return '<tr><td class="mono">' + esc((o.created_at || '').slice(0, 10)) + '</td><td>' + esc(o.email) + '</td><td class="mono">' + esc(o.product_ref) + '</td><td>' + (o.amount != null ? Math.round(o.amount / 100) + ' ' + esc((o.currency || 'NOK').toUpperCase()) : '–') + '</td><td>' + esc(o.provider) + '</td><td>' + esc(o.status) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No orders yet.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadGrants() {
    try {
      var email = document.getElementById('g-email').value.trim();
      var sku = document.getElementById('g-sku').value.trim();
      var activeOnly = document.getElementById('g-active-only').checked;
      var qs = [];
      if (activeOnly) qs.push('active_only=1');
      if (email) qs.push('email=' + encodeURIComponent(email));
      if (sku) qs.push('sku=' + encodeURIComponent(sku));
      var data = await api('/admin/grants' + (qs.length ? '?' + qs.join('&') : ''));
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
          if (!confirm('Revoke this access grant?')) return;
          try {
            await api('/admin/grants/' + encodeURIComponent(id) + '/revoke', { method: 'POST', body: '{}' });
            showBanner('Grant revoked', 'ok');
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
    if (!email || !productRef) { showBanner('Email and SKU are required', 'err'); return; }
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
      var data = await api('/admin/memberships');
      document.getElementById('mem-tbody').innerHTML = (data.memberships || []).length
        ? data.memberships.map(function (m) {
            return '<tr><td>' + esc(m.email) + '</td><td class="mono">' + esc(m.plan) + '</td><td>' + esc(m.status) + '</td><td>' + esc(m.provider) + '</td><td class="mono">' + esc((m.current_period_end || '–').slice(0, 10)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="5" class="muted">No memberships yet.</td></tr>';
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
            return '<tr><td>' + esc(a.email) + '</td><td>' + esc(a.name || '–') + '</td><td><span class="pill active">' + esc(a.role || 'admin') + '</span></td><td>' + esc(a.addedBy || '–') + '</td><td class="mono">' + esc((a.updatedAt || '').slice(0, 16)) + '</td><td>' + rmBtn + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">No additional World admins yet.</td></tr>';
      tb.querySelectorAll('[data-rm-admin]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var em = b.getAttribute('data-rm-admin');
          if (!confirm('Remove admin ' + em + '?')) return;
          try {
            await api('/admin/admins/' + encodeURIComponent(em), { method: 'DELETE' });
            showBanner('Removed admin ' + em, 'ok');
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
    if (!email) { showBanner('Email is required', 'err'); return; }
    try {
      await api('/admin/admins', {
        method: 'POST',
        body: JSON.stringify({ email: email, name: name || null, role: role })
      });
      document.getElementById('adm-email').value = '';
      document.getElementById('adm-name').value = '';
      showBanner('Added admin ' + email, 'ok');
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
      if (id === 'orders') loadOrders();
      if (id === 'grants') loadGrants();
      if (id === 'memberships') loadMemberships();
      if (id === 'admins') loadAdmins();
    });
  });

  document.getElementById('btn-reload-prods').addEventListener('click', loadProducts);
  document.getElementById('btn-create-prod').addEventListener('click', createProduct);
  document.getElementById('btn-save-st').addEventListener('click', saveSkuType);
  document.getElementById('btn-load-orders').addEventListener('click', loadOrders);
  document.getElementById('btn-load-grants').addEventListener('click', loadGrants);
  document.getElementById('btn-create-grant').addEventListener('click', createGrant);
  document.getElementById('g-active-only').addEventListener('change', loadGrants);
  document.getElementById('btn-load-mem').addEventListener('click', loadMemberships);
  document.getElementById('btn-add-admin').addEventListener('click', addAdmin);

  function boot() {
    var u = readUser();
    if (!u) return false;
    document.getElementById('actor-label').textContent = u.email;
    loadProducts();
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
