// Owner Admin UI for sodesign-commerce-worker — served at https://commerce.sodesign.no/admin
// Protected by vegvisr-auth (magic link) + server-side ADMIN_EMAILS verification on all /admin/* API routes.

export const ADMIN_HTML = `<!doctype html>
<html lang="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Butikk Admin – Stine Oksvold Design</title>
<link rel="icon" href="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Alegreya:wght@500;700&family=Alegreya+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<script src="https://api.vegvisr.org/components/vegvisr-auth.js" defer></script>
<style>
  :root {
    --bg: #fbf7f5;
    --card: #ffffff;
    --ink: #2b3445;
    --muted: #64748b;
    --line: #e7ddd8;
    --accent: #a3386b;
    --accent-dark: #852b56;
    --accent-soft: #f7e8ef;
    --ok: #15803d;
    --ok-bg: #dcfce7;
    --warn: #b45309;
    --warn-bg: #fef3c7;
    --danger: #b91c1c;
    --danger-bg: #fee2e2;
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: 'Alegreya Sans', system-ui, -apple-system, sans-serif;
    font-size: 15px;
    line-height: 1.45;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: #2b3445;
    color: #fff;
    padding: 12px 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: 'Alegreya', Georgia, serif;
    font-size: 19px;
    font-weight: 700;
  }
  .brand img { width: 32px; height: 32px; border-radius: 6px; background: #fff; }
  .badge {
    font-family: 'Alegreya Sans', sans-serif;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .06em;
    text-transform: uppercase;
    padding: 3px 8px;
    border-radius: 999px;
    background: var(--accent);
    color: #fff;
  }
  .user-bar { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #e2e8f0; }
  .user-bar button {
    background: transparent;
    border: 1px solid rgba(255,255,255,.35);
    color: #fff;
    border-radius: 8px;
    padding: 5px 10px;
    cursor: pointer;
    font: inherit;
  }
  .user-bar button:hover { background: rgba(255,255,255,.12); }

  main { max-width: 1240px; margin: 0 auto; padding: 20px 16px 64px; }

  .tabs {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--line);
    padding-bottom: 12px;
    margin-bottom: 18px;
  }
  .tab {
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--ink);
    padding: 8px 16px;
    border-radius: 999px;
    font: 600 14px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
  }
  .tab.active { background: var(--accent); border-color: var(--accent); color: #fff; }

  .stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
    margin-bottom: 18px;
  }
  .stat {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 12px 14px;
  }
  .stat .k { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .stat .v { font-family: 'Alegreya', serif; font-size: 26px; font-weight: 700; margin-top: 2px; }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-bottom: 14px;
  }
  input, select, textarea {
    font: inherit;
    padding: 8px 10px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    background: #fff;
    color: var(--ink);
  }
  input:focus, select:focus, textarea:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    text-decoration: none;
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    padding: 8px 14px;
    border-radius: 8px;
    font: 600 14px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
  }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { background: var(--accent-dark); }
  .btn.danger { background: var(--danger-bg); border-color: #fecaca; color: var(--danger); }
  .btn.sm { padding: 5px 10px; font-size: 13px; }
  .btn:disabled { opacity: .5; cursor: not-allowed; }

  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #f1ece9; vertical-align: top; }
  th { background: #faf6f4; font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); white-space: nowrap; }
  tr:hover td { background: #fdfbfa; }

  .pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
  }
  .pill.active { background: var(--ok-bg); color: var(--ok); }
  .pill.draft { background: var(--warn-bg); color: var(--warn); }
  .pill.buyers_only { background: #e0e7ff; color: #3730a3; }
  .pill.ended { background: #f1f5f9; color: #475569; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  .muted { color: var(--muted); }
  .msg { padding: 12px 14px; border-radius: 8px; margin-bottom: 14px; font-weight: 500; }
  .msg.err { background: var(--danger-bg); color: var(--danger); }
  .msg.ok { background: var(--ok-bg); color: var(--ok); }
  .hidden { display: none !important; }

  /* Modal */
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, .55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 50;
  }
  .modal {
    background: #fff;
    border-radius: 14px;
    max-width: 680px;
    width: 100%;
    max-height: 90vh;
    overflow-y: auto;
    padding: 20px;
    box-shadow: 0 20px 50px rgba(0,0,0,.22);
  }
  .modal h2 { font-family: 'Alegreya', serif; margin: 0 0 14px; font-size: 22px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 600px) { .grid2 { grid-template-columns: 1fr; } }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
  .field label { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
  .price-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    margin-bottom: 6px;
    background: #fdfbfa;
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    <img src="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff" alt="S.O. Design">
    <span>Stine Oksvold Design</span>
    <span class="badge">Butikk Admin</span>
  </div>
  <div class="user-bar" style="padding-right:220px">
    <span id="actor-label"></span>
  </div>
</header>

<main id="app">
  <div id="banner" class="msg hidden"></div>

  <div class="tabs" role="tablist">
    <button class="tab active" data-tab="products">Produkter</button>
    <button class="tab" data-tab="booklets">Strikkehefter</button>
    <button class="tab" data-tab="purchases">Kjøp &amp; Ordre</button>
    <button class="tab" data-tab="grants">Tilganger (Grants)</button>
    <button class="tab" data-tab="memberships">Medlemskap</button>
    <button class="tab" data-tab="admins">Adminer</button>
  </div>

  <!-- TAB 1: PRODUCTS -->
  <section id="tab-products">
    <div class="stats" id="prod-stats"></div>
    <div class="toolbar">
      <input id="f-q" type="search" placeholder="Søk SKU, navn eller familie…" style="min-width:220px;flex:1">
      <select id="f-type">
        <option value="">Alle typer</option>
        <option value="OPP">OPP – Oppskrift</option>
        <option value="HEF">HEF – Hefte/bok</option>
        <option value="KUR">KUR – Kurs</option>
        <option value="SAM">SAM – Samstrikk</option>
        <option value="MED">MED – Medlemskap</option>
        <option value="GRA">GRA – Gratis</option>
      </select>
      <select id="f-status">
        <option value="">Alle statuser</option>
        <option value="active">active</option>
        <option value="draft">draft</option>
        <option value="buyers_only">buyers_only</option>
        <option value="ended">ended</option>
      </select>
      <button id="btn-reload-prods" class="btn" type="button">Oppdater</button>
      <button id="btn-new-prod" class="btn primary" type="button">+ Nytt produkt</button>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Navn / Familie</th>
              <th>Status</th>
              <th>Priser</th>
              <th>Graf / Stripe</th>
              <th>Kjøp</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="prod-tbody"><tr><td colspan="7" class="muted">Laster produkter…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 1B: CUSTOM BOOKLETS -->
  <section id="tab-booklets" class="hidden">
    <div class="toolbar">
      <input id="bk-email" type="search" placeholder="Filtrer på kundens e-post…" style="min-width:220px">
      <select id="bk-status">
        <option value="">Alle statuser</option>
        <option value="ready">ready (betalt)</option>
        <option value="pending_payment">pending_payment</option>
      </select>
      <button id="btn-load-booklets" class="btn primary" type="button">Oppdater</button>
      <a class="btn" href="/hefte" target="_blank" rel="noopener">Åpne hefte-bygger ↗</a>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Dato</th>
              <th>Kunde</th>
              <th>Tittel / Oppskrifter</th>
              <th>Tillegg (1-1 / SAM)</th>
              <th>Beløp</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="booklets-tbody"><tr><td colspan="7" class="muted">Laster strikkehefter…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 2: PURCHASES & ORDERS -->
  <section id="tab-purchases" class="hidden">
    <div class="toolbar">
      <input id="p-email" type="search" placeholder="Kundens e-post…" style="min-width:220px">
      <input id="p-sku" type="search" placeholder="SKU (f.eks. SOD-OPP-0001)" style="width:180px">
      <button id="btn-search-purchases" class="btn primary" type="button">Søk</button>
    </div>
    <h3 style="margin:12px 0 6px;font-family:'Alegreya',serif">Live ordre (orders)</h3>
    <div class="card" style="margin-bottom:18px">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Dato</th><th>E-post</th><th>SKU</th><th>Beløp</th><th>Leverandør</th><th>Status</th></tr></thead>
          <tbody id="orders-tbody"><tr><td colspan="6" class="muted">Trykk Søk for å laste…</td></tr></tbody>
        </table>
      </div>
    </div>
    <h3 style="margin:12px 0 6px;font-family:'Alegreya',serif">Kjøpshistorikk (purchases)</h3>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Dato</th><th>E-post</th><th>SKU</th><th>Beløp</th><th>Kilde</th><th>Status</th></tr></thead>
          <tbody id="purchases-tbody"><tr><td colspan="6" class="muted">Trykk Søk for å laste…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 3: GRANTS -->
  <section id="tab-grants" class="hidden">
    <div class="card" style="padding:14px;margin-bottom:16px">
      <strong style="display:block;margin-bottom:8px">Gi manuell tilgang (åpner produktet på Min side)</strong>
      <div class="toolbar" style="margin:0">
        <input id="g-new-email" type="email" placeholder="kunde@epost.no" style="min-width:220px">
        <input id="g-new-ref" type="text" placeholder="SKU (f.eks. SOD-KUR-0004)" style="width:200px">
        <select id="g-new-kind">
          <option value="product">product</option>
          <option value="course">course</option>
          <option value="membership">membership</option>
        </select>
        <button id="btn-add-grant" class="btn primary" type="button">Gi tilgang</button>
      </div>
    </div>
    <div class="toolbar">
      <input id="g-email" type="search" placeholder="Filtrer på e-post…" style="min-width:200px">
      <input id="g-ref" type="search" placeholder="Filtrer på SKU…" style="width:180px">
      <label style="display:flex;align-items:center;gap:6px;font-size:14px">
        <input id="g-active" type="checkbox" checked> Kun aktive
      </label>
      <button id="btn-load-grants" class="btn" type="button">Hent tilganger</button>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>E-post</th><th>Produkt (SKU/graf)</th><th>Type</th><th>Kilde</th><th>Start</th><th>Status</th><th></th></tr></thead>
          <tbody id="grants-tbody"><tr><td colspan="7" class="muted">Laster…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 4: MEMBERSHIPS -->
  <section id="tab-memberships" class="hidden">
    <div class="toolbar">
      <input id="m-email" type="search" placeholder="Filtrer på e-post…" style="min-width:220px">
      <button id="btn-load-memberships" class="btn" type="button">Hent medlemskap</button>
    </div>
    <div class="card">
      <div class="table-wrap">
        <table>
          <thead><tr><th>E-post</th><th>Plan</th><th>Status</th><th>Leverandør</th><th>Periode utløper</th></tr></thead>
          <tbody id="memberships-tbody"><tr><td colspan="5" class="muted">Laster…</td></tr></tbody>
        </table>
      </div>
    </div>
  </section>

  <!-- TAB 5: ADMINS (stored in world-commerce-sodesign D1) -->
  <section id="tab-admins" class="hidden">
    <div id="admin-add-card" class="card" style="padding:16px;margin-bottom:16px">
      <h3 style="margin:0 0 10px">Legg til World-admin (lagres i Stines egen D1)</h3>
      <div class="toolbar" style="margin:0">
        <input id="a-email" type="email" placeholder="E-post (f.eks. msneeggen@gmail.com)" style="min-width:240px;flex:1">
        <input id="a-name" type="text" placeholder="Navn (f.eks. Maiken Sneeggen)" style="min-width:180px;flex:1">
        <select id="a-role">
          <option value="admin">admin</option>
          <option value="editor">editor</option>
          <option value="viewer">viewer</option>
        </select>
        <button id="btn-add-admin" class="btn primary" type="button">Legg til admin</button>
      </div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <div class="table-wrap">
        <table>
          <thead><tr><th>E-post</th><th>Navn</th><th>Rolle</th><th>Lagt til av</th><th>Oppdatert</th><th></th></tr></thead>
          <tbody id="admins-tbody"><tr><td colspan="6" class="muted">Laster…</td></tr></tbody>
        </table>
      </div>
    </div>
    <div class="card" style="padding:14px 16px">
      <div class="muted" style="font-size:13.5px">
        <strong>Hovedeiere (fra worker-konfig):</strong> <span id="primary-admins-list" class="mono">…</span>
      </div>
    </div>
  </section>
</main>

<!-- PRODUCT CREATE / EDIT MODAL -->
<div id="prod-modal" class="backdrop hidden" role="dialog" aria-modal="true">
  <div class="modal">
    <h2 id="modal-title">Rediger produkt</h2>
    <div class="grid2">
      <div class="field">
        <label for="m-sku">SKU (varenummer)</label>
        <input id="m-sku" type="text" placeholder="SOD-OPP-0047" class="mono">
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
        <label for="m-name">Navn</label>
        <input id="m-name" type="text" placeholder="Produktnavn">
      </div>
      <div class="field">
        <label for="m-family">Familie (valgfritt)</label>
        <input id="m-family" type="text" placeholder="f.eks. Fjellgenseren">
      </div>
    </div>
    <div class="grid2">
      <div class="field">
        <label for="m-sales-graph">Salgsgraf (bilde + tekst i butikk) <a id="link-sales-graph" href="#" target="_blank" class="hidden" style="margin-left:6px;text-transform:none">Åpne i Editor ↗</a></label>
        <input id="m-sales-graph" type="text" list="graphs-datalist" placeholder="Velg eller lim inn graph_id" class="mono">
      </div>
      <div class="field">
        <label for="m-graph">Leveransegraf (betalt innhold på Min side) <a id="link-deliv-graph" href="#" target="_blank" class="hidden" style="margin-left:6px;text-transform:none">Åpne i Editor ↗</a></label>
        <input id="m-graph" type="text" list="graphs-datalist" placeholder="UUID til produkt-/kursgraf" class="mono">
      </div>
    </div>
    <datalist id="graphs-datalist"></datalist>
    <div class="grid2">
      <div class="field">
        <label for="m-stripe">Stripe product_id</label>
        <input id="m-stripe" type="text" placeholder="prod_…" class="mono">
      </div>
      <div class="field">
        <label for="m-isbn">ISBN (valgfritt)</label>
        <input id="m-isbn" type="text" placeholder="">
      </div>
    </div>
    <div class="field">
      <label for="m-recommended">Anbefalte produkter (kommaseparerte SKU-er, valgfritt — fyller automatisk fra samme familie hvis tom)</label>
      <input id="m-recommended" type="text" placeholder="f.eks. SOD-OPP-0002, SOD-OPP-0003" class="mono">
    </div>
    <div id="embed-box" class="field hidden">
      <label for="m-embed">Embed-kode for landingsside (Vegvisr html-node med handlekurv + anbefalte)</label>
      <textarea id="m-embed" rows="2" readonly class="mono" style="background:#f8fafc"></textarea>
    </div>

    <div id="prices-section" style="margin-top:16px;padding-top:14px;border-top:1px solid var(--line)">
      <strong style="display:block;margin-bottom:8px">Priser (product_prices)</strong>
      <div id="modal-prices-list"></div>
      <div class="grid2" style="margin-top:10px">
        <div class="field">
          <label for="pr-label">Prisnavn (label)</label>
          <input id="pr-label" type="text" value="Standard">
        </div>
        <div class="field">
          <label for="pr-nok">Beløp (kr, hele kroner)</label>
          <input id="pr-nok" type="number" min="0" step="1" placeholder="75">
        </div>
      </div>
      <div class="grid2">
        <div class="field">
          <label for="pr-billing">Fakturering</label>
          <select id="pr-billing">
            <option value="once">once (engangskjøp)</option>
            <option value="monthly">monthly</option>
            <option value="halfyear">halfyear</option>
            <option value="yearly">yearly</option>
          </select>
        </div>
        <div class="field">
          <label for="pr-stripe-id">Stripe price_id (valgfritt)</label>
          <input id="pr-stripe-id" type="text" placeholder="price_…" class="mono">
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">
        <button id="btn-save-price" class="btn sm" type="button">Lagre pris</button>
        <span style="flex:1"></span>
        <select id="sync-stripe-mode" style="padding:5px 8px;font-size:13px">
          <option value="test">Stripe: test</option>
          <option value="prod">Stripe: prod (live)</option>
        </select>
        <button id="btn-sync-stripe" class="btn sm primary" type="button">Synk til Stripe</button>
      </div>
    </div>

    <div class="modal-actions">
      <button id="btn-archive-prod" class="btn danger" type="button">Arkiver (ended)</button>
      <a id="btn-open-store" class="btn hidden" href="#" target="_blank" rel="noopener">Åpne i butikk ↗</a>
      <span style="flex:1"></span>
      <button id="btn-close-modal" class="btn" type="button">Lukk</button>
      <button id="btn-save-prod" class="btn primary" type="button">Lagre produkt</button>
    </div>
  </div>
</div>

<script>
(function () {
  var state = { products: [], editingSku: null };

  function readUser() {
    for (var i = 0; i < 2; i++) {
      var k = i === 0 ? 'vegvisr_user' : 'user';
      try {
        var raw = localStorage.getItem(k);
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
    if (!u) throw new Error('Ikke innlogget');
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
      '<div class="stat"><div class="k">Totalt</div><div class="v">' + list.length + '</div></div>' +
      '<div class="stat"><div class="k">Aktive (i butikk)</div><div class="v">' + active + '</div></div>' +
      '<div class="stat"><div class="k">Utkast (draft)</div><div class="v">' + draft + '</div></div>' +
      '<div class="stat"><div class="k">Koblet til graf</div><div class="v">' + graphed + '</div></div>' +
      '<div class="stat"><div class="k">Koblet til Stripe</div><div class="v">' + striped + '</div></div>';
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
        tbody.innerHTML = '<tr><td colspan="7" class="muted">Ingen produkter funnet.</td></tr>';
        return;
      }
      tbody.innerHTML = state.products.map(function (p) {
        var pricesHtml = (p.prices || []).map(function (pr) {
          var kr = (pr.amount_minor / 100).toFixed(0);
          return '<div>' + esc(pr.label) + ': <strong>' + kr + ' ' + esc(pr.currency.toUpperCase()) + '</strong>' +
            (pr.active ? '' : ' <span class="muted">(inaktiv)</span>') + '</div>';
        }).join('') || '<span class="muted">Ingen pris</span>';
        var linksHtml =
          '<div>Salg: ' + (p.sales_graph_id ? '<a class="mono" href="https://editor.sodesign.no/?graphId=' + encodeURIComponent(p.sales_graph_id) + '" target="_blank">' + esc(p.sales_graph_id.slice(0, 8)) + '…</a>' : '<span class="muted">–</span>') + '</div>' +
          '<div>Leveranse: ' + (p.graph_id ? '<a class="mono" href="https://editor.sodesign.no/?graphId=' + encodeURIComponent(p.graph_id) + '" target="_blank">' + esc(p.graph_id.slice(0, 8)) + '…</a>' : '<span class="muted">–</span>') + '</div>' +
          '<div>Stripe: ' + (p.stripe_product_id ? '<span class="mono">' + esc(p.stripe_product_id) + '</span>' : '<span class="muted">–</span>') + '</div>';
        return '<tr>' +
          '<td class="mono"><strong>' + esc(p.sku) + '</strong></td>' +
          '<td><div><strong>' + esc(p.name) + '</strong></div>' + (p.family ? '<div class="muted" style="font-size:12.5px">' + esc(p.family) + '</div>' : '') + '</td>' +
          '<td><span class="pill ' + esc(p.status) + '">' + esc(p.status) + '</span></td>' +
          '<td>' + pricesHtml + '</td>' +
          '<td>' + linksHtml + '</td>' +
          '<td>' + (p.purchase_count || 0) + '</td>' +
          '<td><div style="display:flex;gap:6px;flex-wrap:wrap">' +
            '<a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '" target="_blank" rel="noopener">Butikk ↗</a>' +
            '<button class="btn sm" data-edit="' + esc(p.sku) + '" type="button">Rediger</button>' +
          '</div></td>' +
        '</tr>';
      }).join('');
      tbody.querySelectorAll('[data-edit]').forEach(function (btn) {
        btn.addEventListener('click', function () { openEditModal(btn.getAttribute('data-edit')); });
      });
    } catch (e) {
      showBanner(e.status === 403 ? 'Ingen admin-tilgang for denne e-postadressen.' : ('Feil ved henting av produkter: ' + e.message), 'err');
    }
  }

  function renderModalPrices(prices) {
    var box = document.getElementById('modal-prices-list');
    if (!prices || !prices.length) {
      box.innerHTML = '<div class="muted" style="font-size:13px">Ingen priser registrert ennå.</div>';
      return;
    }
    box.innerHTML = prices.map(function (pr) {
      var kr = (pr.amount_minor / 100).toFixed(0);
      return '<div class="price-row">' +
        '<div><strong>' + esc(pr.label) + '</strong> · ' + kr + ' ' + esc(pr.currency.toUpperCase()) + ' (' + esc(pr.billing) + ')' +
        (pr.stripe_price_id ? ' · <span class="mono">' + esc(pr.stripe_price_id) + '</span>' : '') +
        (pr.active ? '' : ' <span class="pill ended">inaktiv</span>') + '</div>' +
        (pr.active ? '<button class="btn sm danger" data-deact-price="' + esc(pr.label) + '" type="button">Deaktiver</button>' : '') +
      '</div>';
    }).join('');
    box.querySelectorAll('[data-deact-price]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var lbl = b.getAttribute('data-deact-price');
        try {
          var res = await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/prices/' + encodeURIComponent(lbl), { method: 'DELETE' });
          renderModalPrices(res.product.prices);
          loadProducts();
          showBanner('Deaktiverte pris "' + lbl + '" på ' + state.editingSku, 'ok');
        } catch (e) { showBanner(e.message, 'err'); }
      });
    });
  }

  function syncEditorLinks() {
    var sg = document.getElementById('m-sales-graph').value.trim();
    var dg = document.getElementById('m-graph').value.trim();
    var sl = document.getElementById('link-sales-graph');
    var dl = document.getElementById('link-deliv-graph');
    if (sg) { sl.href = 'https://editor.sodesign.no/?graphId=' + encodeURIComponent(sg); sl.classList.remove('hidden'); } else { sl.classList.add('hidden'); }
    if (dg) { dl.href = 'https://editor.sodesign.no/?graphId=' + encodeURIComponent(dg); dl.classList.remove('hidden'); } else { dl.classList.add('hidden'); }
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
    document.getElementById('modal-title').textContent = 'Nytt produkt';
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
    document.getElementById('prices-section').classList.add('hidden');
    document.getElementById('prod-modal').classList.remove('hidden');
  }

  async function openEditModal(sku) {
    try {
      var res = await api('/admin/products/' + encodeURIComponent(sku));
      var p = res.product;
      state.editingSku = p.sku;
      document.getElementById('modal-title').textContent = 'Rediger ' + p.sku;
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
      document.getElementById('m-embed').value = '<sodesign-buy sku="' + p.sku + '" show-recommended></sodesign-buy>' + String.fromCharCode(10) + '<scr' + 'ipt src="https://commerce.sodesign.no/embed.js" defer></scr' + 'ipt>';
      document.getElementById('embed-box').classList.remove('hidden');
      syncEditorLinks();
      document.getElementById('btn-archive-prod').classList.remove('hidden');
      var storeLink = document.getElementById('btn-open-store');
      storeLink.href = '/p/' + encodeURIComponent(p.sku);
      storeLink.classList.remove('hidden');
      document.getElementById('prices-section').classList.remove('hidden');
      renderModalPrices(p.prices || []);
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
        showBanner('Lagret ' + state.editingSku, 'ok');
      } else {
        payload.sku = document.getElementById('m-sku').value.trim().toUpperCase();
        await api('/admin/products', { method: 'POST', body: JSON.stringify(payload) });
        showBanner('Opprettet ' + payload.sku, 'ok');
      }
      document.getElementById('prod-modal').classList.add('hidden');
      loadProducts();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function savePrice() {
    if (!state.editingSku) return;
    var label = document.getElementById('pr-label').value.trim();
    var nok = Number(document.getElementById('pr-nok').value);
    if (!label || !Number.isFinite(nok) || nok < 0) { showBanner('Oppgi gyldig prisnavn og beløp i kr.', 'err'); return; }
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
      showBanner('Lagret pris "' + label + '" på ' + state.editingSku, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function syncToStripe() {
    if (!state.editingSku) return;
    var btn = document.getElementById('btn-sync-stripe');
    var mode = document.getElementById('sync-stripe-mode').value;
    btn.disabled = true;
    btn.textContent = 'Synker…';
    try {
      var res = await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/sync-stripe', {
        method: 'POST',
        body: JSON.stringify({ mode: mode })
      });
      document.getElementById('m-stripe').value = res.stripe_product_id || '';
      renderModalPrices((res.product && res.product.prices) || []);
      loadProducts();
      showBanner('Synket ' + state.editingSku + ' til Stripe (' + res.mode + '): ' + res.stripe_product_id + ' / ' + res.stripe_price_id, 'ok');
    } catch (e) {
      showBanner('Stripe-synk feilet: ' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Synk til Stripe';
    }
  }

  async function archiveProduct() {
    if (!state.editingSku) return;
    if (!confirm('Sette ' + state.editingSku + ' til status "ended"? (SKU slettes aldri.)')) return;
    try {
      await api('/admin/products/' + encodeURIComponent(state.editingSku) + '/archive', { method: 'POST' });
      document.getElementById('prod-modal').classList.add('hidden');
      loadProducts();
      showBanner('Arkiverte ' + state.editingSku + ' (status = ended).', 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadPurchasesAndOrders() {
    var qs = new URLSearchParams({ limit: '100' });
    var email = document.getElementById('p-email').value.trim();
    var sku = document.getElementById('p-sku').value.trim();
    if (email) qs.set('email', email);
    if (sku) qs.set('sku', sku);
    try {
      var [ord, pur] = await Promise.all([api('/admin/orders?' + qs), api('/admin/purchases?' + qs)]);
      document.getElementById('orders-tbody').innerHTML = (ord.orders || []).length
        ? ord.orders.map(function (o) {
            return '<tr><td class="mono">' + esc((o.created_at || '').slice(0, 10)) + '</td><td>' + esc(o.email) + '</td><td class="mono">' + esc(o.product_ref) + '</td><td>' + (o.amount != null ? (o.amount / 100).toFixed(0) + ' ' + esc((o.currency || 'NOK').toUpperCase()) : '–') + '</td><td>' + esc(o.provider) + '</td><td>' + esc(o.status) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">Ingen live ordre funnet.</td></tr>';
      document.getElementById('purchases-tbody').innerHTML = (pur.purchases || []).length
        ? pur.purchases.map(function (p) {
            return '<tr><td class="mono">' + esc((p.purchased_at || p.imported_at || '').slice(0, 10)) + '</td><td>' + esc(p.email) + '</td><td class="mono">' + esc(p.sku) + '</td><td>' + (p.amount_minor != null ? (p.amount_minor / 100).toFixed(0) + ' ' + esc((p.currency || 'NOK').toUpperCase()) : '–') + '</td><td>' + esc(p.source) + '</td><td>' + esc(p.status) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="6" class="muted">Ingen kjøp funnet.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadGrants() {
    var qs = new URLSearchParams();
    var email = document.getElementById('g-email').value.trim();
    var ref = document.getElementById('g-ref').value.trim();
    if (email) qs.set('email', email);
    if (ref) qs.set('product_ref', ref);
    if (document.getElementById('g-active').checked) qs.set('active_only', '1');
    try {
      var data = await api('/admin/grants?' + qs);
      var tbody = document.getElementById('grants-tbody');
      tbody.innerHTML = (data.grants || []).length
        ? data.grants.map(function (g) {
            return '<tr><td>' + esc(g.email) + '</td><td class="mono">' + esc(g.product_ref) + '</td><td>' + esc(g.kind) + '</td><td>' + esc(g.source) + '</td><td class="mono">' + esc((g.starts_at || '').slice(0, 10)) + '</td><td>' + (g.revoked_at ? '<span class="pill ended">trukket</span>' : '<span class="pill active">aktiv</span>') + '</td><td>' + (g.revoked_at ? '' : '<button class="btn sm danger" data-revoke="' + esc(g.id) + '" type="button">Trekk tilbake</button>') + '</td></tr>';
          }).join('')
        : '<tr><td colspan="7" class="muted">Ingen tilganger funnet.</td></tr>';
      tbody.querySelectorAll('[data-revoke]').forEach(function (b) {
        b.addEventListener('click', async function () {
          try {
            await api('/admin/grants/' + encodeURIComponent(b.getAttribute('data-revoke')) + '/revoke', { method: 'POST' });
            loadGrants();
            showBanner('Tilgang trukket tilbake.', 'ok');
          } catch (e) { showBanner(e.message, 'err'); }
        });
      });
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function addGrant() {
    var email = document.getElementById('g-new-email').value.trim();
    var product_ref = document.getElementById('g-new-ref').value.trim();
    var kind = document.getElementById('g-new-kind').value;
    if (!email || !product_ref) { showBanner('Oppgi e-post og SKU/graf.', 'err'); return; }
    try {
      await api('/admin/grants', { method: 'POST', body: JSON.stringify({ email: email, product_ref: product_ref, kind: kind }) });
      document.getElementById('g-new-email').value = '';
      document.getElementById('g-new-ref').value = '';
      loadGrants();
      showBanner('Tilgang gitt til ' + email + ' for ' + product_ref, 'ok');
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadMemberships() {
    var qs = new URLSearchParams();
    var email = document.getElementById('m-email').value.trim();
    if (email) qs.set('email', email);
    try {
      var data = await api('/admin/memberships?' + qs);
      document.getElementById('memberships-tbody').innerHTML = (data.memberships || []).length
        ? data.memberships.map(function (m) {
            return '<tr><td>' + esc(m.email) + '</td><td class="mono">' + esc(m.plan) + '</td><td>' + esc(m.status) + '</td><td>' + esc(m.provider) + '</td><td class="mono">' + esc((m.current_period_end || '–').slice(0, 10)) + '</td></tr>';
          }).join('')
        : '<tr><td colspan="5" class="muted">Ingen medlemskap funnet.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadBooklets() {
    var qs = new URLSearchParams();
    var email = document.getElementById('bk-email').value.trim();
    var status = document.getElementById('bk-status').value;
    if (email) qs.set('email', email);
    if (status) qs.set('status', status);
    try {
      var data = await api('/admin/booklets?' + qs);
      var addonNames = { '1on1-quick': '1-1 strikkehjelp (25 min)', 'sam-cohort': 'Samstrikk (SAM)' };
      var tbody = document.getElementById('booklets-tbody');
      tbody.innerHTML = (data.booklets || []).length
        ? data.booklets.map(function (b) {
            var skus = Array.isArray(b.skus) ? b.skus : [];
            var addons = Array.isArray(b.addons) ? b.addons : [];
            var addonsHtml = addons.length
              ? addons.map(function (a) { return '<span class="pill buyers_only" style="margin:2px 4px 2px 0">' + esc(addonNames[a] || a) + '</span>'; }).join('')
              : '<span class="muted">–</span>';
            var amt = b.amount_minor != null ? Math.round(b.amount_minor / 100) + ' kr' : '–';
            var disc = b.discount_percent ? ' <span class="muted">(-' + b.discount_percent + ' %)</span>' : '';
            return '<tr>' +
              '<td class="mono">' + esc((b.created_at || '').slice(0, 10)) + '</td>' +
              '<td>' + esc(b.buyer_email || '–') + '<div class="mono muted">' + esc(b.id) + '</div></td>' +
              '<td><strong>' + esc(b.title) + '</strong><div class="mono muted">' + esc(skus.join(', ')) + '</div></td>' +
              '<td>' + addonsHtml + '</td>' +
              '<td>' + amt + disc + '<div class="muted">' + esc(b.provider || '–') + '</div></td>' +
              '<td><span class="pill ' + (b.status === 'ready' ? 'active' : 'draft') + '">' + esc(b.status) + '</span></td>' +
              '<td>' + (b.download_url ? '<a class="btn sm primary" href="' + esc(b.download_url) + '" target="_blank" rel="noopener">Last ned PDF</a>' : '') + '</td>' +
            '</tr>';
          }).join('')
        : '<tr><td colspan="7" class="muted">Ingen strikkehefter funnet.</td></tr>';
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function loadAdmins() {
    var tbody = document.getElementById('admins-tbody');
    tbody.innerHTML = '<tr><td colspan="6" class="muted">Laster…</td></tr>';
    try {
      var d = await api('/admin/admins');
      var primary = d.primaryAdmins || [];
      document.getElementById('primary-admins-list').textContent = primary.join(', ') || '—';
      document.getElementById('admin-add-card').classList.toggle('hidden', !d.canManage);
      var rows = d.admins || [];
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="muted">Ingen delegerte adminer lagt til ennå.</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(function (a) {
        return '<tr>' +
          '<td class="mono">' + esc(a.email) + '</td>' +
          '<td>' + esc(a.name || '—') + '</td>' +
          '<td><span class="badge active">' + esc(a.role || 'admin') + '</span></td>' +
          '<td class="muted">' + esc(a.addedBy || '—') + '</td>' +
          '<td class="muted">' + esc(String(a.updatedAt || '').slice(0, 16)) + '</td>' +
          '<td>' + (d.canManage ? '<button class="btn danger" data-remove-admin="' + esc(a.email) + '" type="button">Fjern</button>' : '') + '</td>' +
        '</tr>';
      }).join('');
      tbody.querySelectorAll('[data-remove-admin]').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          var em = btn.getAttribute('data-remove-admin');
          if (!confirm('Fjerne admin-tilgang for ' + em + '?')) return;
          try {
            await api('/admin/admins/' + encodeURIComponent(em), { method: 'DELETE' });
            showBanner('Admin fjernet: ' + em, 'ok');
            loadAdmins();
          } catch (e) { showBanner(e.message, 'err'); }
        });
      });
    } catch (e) { showBanner(e.message, 'err'); }
  }

  async function addAdmin() {
    var email = document.getElementById('a-email').value.trim();
    var name = document.getElementById('a-name').value.trim();
    var role = document.getElementById('a-role').value;
    if (!email) { showBanner('Skriv inn e-postadresse.', 'err'); return; }
    try {
      await api('/admin/admins', { method: 'POST', body: JSON.stringify({ email: email, name: name || undefined, role: role }) });
      document.getElementById('a-email').value = '';
      document.getElementById('a-name').value = '';
      showBanner('Admin lagt til i world-commerce-sodesign: ' + email, 'ok');
      loadAdmins();
    } catch (e) { showBanner(e.message, 'err'); }
  }

  // Tabs
  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
      tab.classList.add('active');
      var id = tab.getAttribute('data-tab');
      ['products', 'booklets', 'purchases', 'grants', 'memberships', 'admins'].forEach(function (name) {
        document.getElementById('tab-' + name).classList.toggle('hidden', name !== id);
      });
      if (id === 'booklets') loadBooklets();
      if (id === 'grants') loadGrants();
      if (id === 'memberships') loadMemberships();
      if (id === 'purchases') loadPurchasesAndOrders();
      if (id === 'admins') loadAdmins();
    });
  });

  document.getElementById('btn-load-booklets').addEventListener('click', loadBooklets);
  document.getElementById('bk-status').addEventListener('change', loadBooklets);
  document.getElementById('bk-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadBooklets(); });

  document.getElementById('btn-reload-prods').addEventListener('click', loadProducts);
  document.getElementById('btn-new-prod').addEventListener('click', openNewModal);
  document.getElementById('btn-close-modal').addEventListener('click', function () { document.getElementById('prod-modal').classList.add('hidden'); });
  document.getElementById('btn-save-prod').addEventListener('click', saveProduct);
  document.getElementById('btn-save-price').addEventListener('click', savePrice);
  document.getElementById('btn-sync-stripe').addEventListener('click', syncToStripe);
  document.getElementById('btn-archive-prod').addEventListener('click', archiveProduct);
  document.getElementById('btn-search-purchases').addEventListener('click', loadPurchasesAndOrders);
  document.getElementById('btn-load-grants').addEventListener('click', loadGrants);
  document.getElementById('btn-add-grant').addEventListener('click', addGrant);
  document.getElementById('btn-load-memberships').addEventListener('click', loadMemberships);
  document.getElementById('btn-add-admin').addEventListener('click', addAdmin);
  document.getElementById('f-type').addEventListener('change', loadProducts);
  document.getElementById('f-status').addEventListener('change', loadProducts);
  document.getElementById('f-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadProducts(); });
  document.getElementById('m-sales-graph').addEventListener('input', syncEditorLinks);
  document.getElementById('m-graph').addEventListener('input', syncEditorLinks);

  function boot() {
    var u = readUser();
    if (!u) return false;
    showBanner('', '');
    document.getElementById('actor-label').textContent = u.email;
    loadProducts();
    loadGraphsDatalist();
    return true;
  }

  var tries = 0;
  (function waitAuth() { if (boot()) return; if (tries++ < 120) setTimeout(waitAuth, 500); })();
})();
</script>
<vegvisr-auth require-auth app-name="Stine Oksvold Design – Butikk Admin" logo="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff" brand="auto"></vegvisr-auth>
</body>
</html>`;
