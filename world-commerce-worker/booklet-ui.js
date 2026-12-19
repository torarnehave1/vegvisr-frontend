export function renderBookletBuilderHtml() {
  return `<!DOCTYPE html>
<html lang="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bygg ditt eget strikkehefte – Stine Oksvold Design</title>
<link rel="icon" href="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Alegreya:ital,wght@0,500;0,700;1,400&family=Alegreya+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #fbf7f5;
    --surface: #ffffff;
    --surface-soft: #f6eeea;
    --ink: #2b3445;
    --muted: #64748b;
    --line: #e9dfd9;
    --accent: #a3386b;
    --accent-hover: #8a2c59;
    --accent-soft: #f7e6ee;
    --vipps: #ff5b24;
    --vipps-hover: #e54d1a;
    --ok: #15803d;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: 'Alegreya Sans', system-ui, -apple-system, sans-serif;
    font-size: 16px;
    line-height: 1.5;
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  header {
    position: sticky;
    top: 0;
    z-index: 30;
    background: rgba(251, 247, 245, 0.94);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--line);
  }
  .nav {
    max-width: 1180px;
    margin: 0 auto;
    padding: 12px 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--ink);
    font-family: 'Alegreya', Georgia, serif;
    font-size: 21px;
    font-weight: 700;
  }
  .brand:hover { text-decoration: none; }
  .brand img { width: 34px; height: 34px; border-radius: 50%; object-fit: cover; border: 1px solid var(--line); }
  .nav-links { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-weight: 500; }
  .nav-links a { color: var(--ink); }
  .nav-links a.active { color: var(--accent); font-weight: 700; }
  .nav-links a.cta {
    background: var(--accent-soft);
    color: var(--accent);
    padding: 6px 13px;
    border-radius: 999px;
    font-weight: 700;
  }

  main { max-width: 1180px; margin: 0 auto; padding: 26px 18px 64px; }
  .hero { margin-bottom: 22px; }
  .eyebrow {
    font-size: 12.5px;
    font-weight: 700;
    letter-spacing: .08em;
    text-transform: uppercase;
    color: var(--accent);
    margin-bottom: 6px;
  }
  h1 {
    font-family: 'Alegreya', Georgia, serif;
    font-size: clamp(28px, 4vw, 40px);
    line-height: 1.12;
    margin: 0 0 8px;
  }
  .lead { color: var(--muted); max-width: 68ch; margin: 0; font-size: 16.5px; }

  .tier-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin: 16px 0 22px;
  }
  .tier-pill {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 6px 13px;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .tier-pill.reached {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }

  .builder-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 360px;
    gap: 24px;
    align-items: start;
  }
  @media (max-width: 920px) {
    .builder-layout { grid-template-columns: 1fr; }
  }

  .search-bar {
    display: flex;
    gap: 10px;
    margin-bottom: 16px;
  }
  .search-input {
    flex: 1;
    padding: 10px 14px;
    border-radius: 11px;
    border: 1px solid var(--line);
    background: #fff;
    font: inherit;
    color: var(--ink);
  }
  .search-input:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 16px;
  }
  .card {
    background: var(--surface);
    border: 1.5px solid var(--line);
    border-radius: 15px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    transition: transform .14s ease, box-shadow .14s ease, border-color .14s ease;
  }
  .card:hover { transform: translateY(-2px); box-shadow: 0 10px 24px rgba(43, 52, 69, 0.08); }
  .card.selected { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  .card-img {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    background: #f3eae6;
    display: block;
  }
  .card-img-placeholder {
    width: 100%;
    aspect-ratio: 4 / 3;
    background: linear-gradient(135deg, #f3e4ec 0%, #f5ece6 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent);
    font-family: 'Alegreya', Georgia, serif;
    font-size: 20px;
    font-weight: 700;
    padding: 14px;
    text-align: center;
  }
  .card-body {
    padding: 13px 15px 15px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    flex: 1;
    justify-content: space-between;
  }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .sku { font-size: 11.5px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; }
  .badge {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
  }
  .badge.pilot { background: #fef3c7; color: #92400e; }
  .card h2 { font-family: 'Alegreya', Georgia, serif; font-size: 19px; line-height: 1.2; margin: 4px 0 0; }
  .excerpt { font-size: 13.5px; color: var(--muted); margin: 4px 0 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
  .price { font-weight: 700; font-size: 16px; color: var(--ink); }

  .sidebar {
    position: sticky;
    top: 76px;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 20px;
    box-shadow: 0 8px 26px rgba(43, 52, 69, 0.06);
  }
  .sidebar h2 {
    font-family: 'Alegreya', Georgia, serif;
    font-size: 23px;
    margin: 0 0 12px;
  }
  .field-label { display: block; font-size: 13px; font-weight: 700; color: var(--muted); margin-bottom: 5px; }
  .text-input {
    width: 100%;
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid var(--line);
    font: inherit;
    color: var(--ink);
    background: #fff;
    margin-bottom: 14px;
  }
  .text-input:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }

  .selected-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 10px 0 16px;
    max-height: 300px;
    overflow-y: auto;
  }
  .sel-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    background: var(--surface-soft);
    border-radius: 10px;
    font-size: 14px;
  }
  .sel-row-main { flex: 1; min-width: 0; }
  .sel-row-main strong { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sel-row-main span { font-size: 12.5px; color: var(--muted); }
  .sel-controls { display: flex; gap: 4px; flex-shrink: 0; }
  .icon-btn {
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    border-radius: 7px;
    padding: 3px 7px;
    font-size: 12px;
    cursor: pointer;
    font-weight: 700;
  }
  .icon-btn:hover { border-color: var(--accent); color: var(--accent); }
  .icon-btn:disabled { opacity: 0.4; cursor: default; }

  .summary-box {
    border-top: 1px solid var(--line);
    padding-top: 14px;
    margin-top: 6px;
  }
  .sum-row { display: flex; justify-content: space-between; font-size: 14.5px; margin-bottom: 6px; color: var(--muted); }
  .sum-row.discount { color: var(--ok); font-weight: 600; }
  .sum-row.total { font-size: 19px; font-weight: 700; color: var(--ink); margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); }
  .hint-box {
    background: var(--accent-soft);
    color: var(--accent);
    border-radius: 10px;
    padding: 8px 11px;
    font-size: 13.5px;
    font-weight: 600;
    margin: 10px 0 14px;
  }
  .addons-box {
    border-top: 1px solid var(--line);
    padding-top: 12px;
    margin: 12px 0;
  }
  .addons-title {
    font-size: 12.5px;
    font-weight: 700;
    letter-spacing: .05em;
    text-transform: uppercase;
    color: var(--accent);
    margin: 0 0 8px;
  }
  .addon-opt {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 9px 10px;
    border: 1px solid var(--line);
    border-radius: 10px;
    margin-bottom: 8px;
    cursor: pointer;
    background: #fff;
    font-size: 13.5px;
  }
  .addon-opt.checked { border-color: var(--accent); background: var(--accent-soft); }
  .addon-opt input { margin-top: 3px; accent-color: var(--accent); }
  .addon-meta { flex: 1; }
  .addon-meta strong { display: block; color: var(--ink); line-height: 1.25; }
  .addon-meta small { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; line-height: 1.3; }
  .addon-price { font-weight: 700; color: var(--ink); white-space: nowrap; }
  .yarn-card {
    background: var(--surface-soft);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 10px 12px;
    margin: 10px 0;
    font-size: 13px;
    color: var(--ink);
  }
  .yarn-card strong { display: block; color: var(--accent); font-size: 12px; text-transform: uppercase; letter-spacing: .05em; margin-bottom: 4px; }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: 10px;
    padding: 10px 15px;
    font: inherit;
    font-weight: 700;
    cursor: pointer;
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
  }
  .btn:hover { background: #f8f2ee; text-decoration: none; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { background: var(--accent-hover); }
  .btn.vipps { background: var(--vipps); border-color: var(--vipps); color: #fff; }
  .btn.vipps:hover { background: var(--vipps-hover); }
  .btn.sm { padding: 6px 11px; font-size: 13.5px; }
  .btn.full { width: 100%; }

  .actions-col { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
  .notice {
    border-radius: 12px;
    padding: 12px 15px;
    margin: 12px 0 0;
    font-size: 14px;
    border: 1px solid #bbf7d0;
    background: #f0fdf4;
    color: #166534;
  }
  .notice.err { border-color: #fecaca; background: #fef2f2; color: #991b1b; }
  .hidden { display: none !important; }
  .empty { text-align: center; padding: 28px 12px; color: var(--muted); font-size: 14.5px; }

  footer {
    border-top: 1px solid var(--line);
    padding: 20px 16px;
    text-align: center;
    font-size: 14px;
    color: var(--muted);
  }
</style>
</head>
<body>
<header>
  <nav class="nav" aria-label="Hovedmeny">
    <a class="brand" href="/">
      <img src="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff" alt="S.O. Design">
      <span>Stine Oksvold Design</span>
    </a>
    <div class="nav-links">
      <a href="/">Nettbutikk</a>
      <a class="active" href="/hefte">Bygg eget hefte</a>
      <a class="cta" href="https://minside.sodesign.no/">Min side</a>
    </div>
  </nav>
</header>

<main>
  <div id="return-banner" class="notice hidden" style="margin:0 0 20px"></div>

  <div class="hero">
    <div class="eyebrow">Stine Oksvold Design · Personlig strikkehefte</div>
    <h1>Bygg ditt eget strikkehefte</h1>
    <p class="lead">Velg oppskriftene du vil ha med, gi heftet din egen tittel og rekkefølge, og få en samlet PDF med forside og innholdsfortegnelse.</p>
    <div class="tier-strip" id="tier-strip">
      <span class="tier-pill" data-min="3">3+ oppskrifter: 15 % rabatt</span>
      <span class="tier-pill" data-min="5">5+ oppskrifter: 25 % rabatt</span>
      <span class="tier-pill" data-min="8">8+ oppskrifter: 35 % rabatt</span>
    </div>
  </div>

  <div class="builder-layout">
    <section aria-label="Velg oppskrifter">
      <div class="search-bar">
        <input id="pattern-search" class="search-input" type="search" placeholder="Søk blant oppskrifter…">
      </div>
      <div id="pattern-grid" class="grid">
        <div class="empty">Laster oppskrifter…</div>
      </div>
    </section>

    <aside class="sidebar" aria-label="Ditt strikkehefte">
      <h2>Ditt hefte</h2>
      <label class="field-label" for="booklet-title">Tittel på forsiden</label>
      <input id="booklet-title" class="text-input" type="text" maxlength="90" value="Mitt strikkehefte" placeholder="F.eks. Hyttestrikk 2026">

      <label class="field-label" for="buyer-email">E-post (for kvittering og Min side)</label>
      <input id="buyer-email" class="text-input" type="email" autocomplete="email" placeholder="navn@eksempel.no">

      <div id="selected-list" class="selected-list">
        <div class="empty">Velg oppskrifter fra listen til venstre for å bygge heftet ditt.</div>
      </div>

      <div id="tier-hint" class="hint-box hidden"></div>

      <div id="yarn-box" class="yarn-card hidden"></div>

      <div id="addons-box" class="addons-box hidden">
        <div class="addons-title">Gjør strikkeopplevelsen komplett</div>
        <div id="addons-list"></div>
      </div>

      <div class="summary-box">
        <div class="sum-row">
          <span>Oppskrifter (<span id="sum-count">0</span>)</span>
          <span id="sum-subtotal">0 kr</span>
        </div>
        <div id="sum-discount-row" class="sum-row discount hidden">
          <span id="sum-discount-label">Hefterabatt</span>
          <span id="sum-discount-val">-0 kr</span>
        </div>
        <div id="sum-addons-row" class="sum-row hidden">
          <span>Tillegg (1-1 / Samstrikk)</span>
          <span id="sum-addons-val">+0 kr</span>
        </div>
        <div class="sum-row total">
          <span>Totalt</span>
          <span id="sum-total">0 kr</span>
        </div>
      </div>

      <div class="actions-col">
        <button id="btn-preview-pdf" class="btn full" type="button" disabled>Forhåndsvis hefte (PDF)</button>
        <button id="btn-pay-vipps" class="btn vipps full" type="button" disabled>Betal med Vipps</button>
        <button id="btn-pay-stripe" class="btn primary full" type="button" disabled>Betal med kort (Stripe)</button>
      </div>
      <div id="sidebar-msg" class="notice hidden"></div>
    </aside>
  </div>
</main>

<footer>
  Stine Oksvold Design · Spørsmål? <a href="mailto:post@sodesign.no">post@sodesign.no</a>
</footer>

<script>
(function () {
  var VIPPS_API = 'https://api.vegvisr.org/vipps';
  var WORLD = 'sodesign.no';

  var state = {
    patterns: [],
    addons: [],
    selectedSkus: [],
    selectedAddons: [],
    pricing: null,
    q: ''
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function fmtKr(minor) {
    var n = Math.round((Number(minor) || 0) / 100);
    return n + ' kr';
  }

  function showMsg(text, isErr) {
    var el = document.getElementById('sidebar-msg');
    if (!text) { el.classList.add('hidden'); return; }
    el.textContent = text;
    el.className = 'notice' + (isErr ? ' err' : '');
  }

  function findPattern(sku) {
    for (var i = 0; i < state.patterns.length; i++) {
      if (state.patterns[i].sku === sku) return state.patterns[i];
    }
    return null;
  }

  function toggleSku(sku) {
    var idx = state.selectedSkus.indexOf(sku);
    if (idx >= 0) state.selectedSkus.splice(idx, 1);
    else state.selectedSkus.push(sku);
    renderGrid();
    renderSelected();
    refreshPrice();
  }

  function moveSku(idx, dir) {
    var target = idx + dir;
    if (target < 0 || target >= state.selectedSkus.length) return;
    var tmp = state.selectedSkus[idx];
    state.selectedSkus[idx] = state.selectedSkus[target];
    state.selectedSkus[target] = tmp;
    renderSelected();
  }

  function renderGrid() {
    var grid = document.getElementById('pattern-grid');
    var q = state.q.toLowerCase();
    var list = state.patterns.filter(function (p) {
      if (!q) return true;
      return (p.name || '').toLowerCase().indexOf(q) >= 0 ||
        (p.sku || '').toLowerCase().indexOf(q) >= 0 ||
        (p.family || '').toLowerCase().indexOf(q) >= 0;
    });

    if (!list.length) {
      grid.innerHTML = '<div class="empty">Ingen oppskrifter matchet søket.</div>';
      return;
    }

    grid.innerHTML = list.map(function (p) {
      var selected = state.selectedSkus.indexOf(p.sku) >= 0;
      return '<article class="card' + (selected ? ' selected' : '') + '">' +
        (p.cover_image
          ? '<img class="card-img" src="' + esc(p.cover_image) + '" alt="' + esc(p.name) + '" loading="lazy">'
          : '<div class="card-img-placeholder">' + esc(p.name) + '</div>') +
        '<div class="card-body">' +
          '<div>' +
            '<div class="card-top">' +
              '<span class="badge' + (p.is_pilot ? ' pilot' : '') + '">' + (p.is_pilot ? 'Pilot' : 'Oppskrift') + '</span>' +
              '<span class="sku">' + esc(p.sku) + '</span>' +
            '</div>' +
            '<h2>' + esc(p.name) + '</h2>' +
            (p.excerpt ? '<p class="excerpt">' + esc(p.excerpt) + '</p>' : '') +
          '</div>' +
          '<div class="card-foot">' +
            '<span class="price">' + esc(fmtKr(p.amount_minor)) + '</span>' +
            '<button class="btn sm ' + (selected ? '' : 'primary') + '" data-toggle-sku="' + esc(p.sku) + '" type="button">' +
              (selected ? '✓ Valgt' : '+ Legg i hefte') +
            '</button>' +
          '</div>' +
        '</div>' +
      '</article>';
    }).join('');

    grid.querySelectorAll('[data-toggle-sku]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        toggleSku(btn.getAttribute('data-toggle-sku'));
      });
    });
  }

  function renderAddons() {
    var box = document.getElementById('addons-box');
    var listEl = document.getElementById('addons-list');
    if (!state.addons.length || !state.selectedSkus.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    listEl.innerHTML = state.addons.map(function (a) {
      var checked = state.selectedAddons.indexOf(a.id) >= 0;
      return '<label class="addon-opt' + (checked ? ' checked' : '') + '">' +
        '<input type="checkbox" data-addon-id="' + esc(a.id) + '"' + (checked ? ' checked' : '') + '>' +
        '<span class="addon-meta"><strong>' + esc(a.label) + '</strong><small>' + esc(a.description) + '</small></span>' +
        '<span class="addon-price">+' + esc(fmtKr(a.amount_minor)) + '</span>' +
      '</label>';
    }).join('');
    listEl.querySelectorAll('[data-addon-id]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var id = inp.getAttribute('data-addon-id');
        var idx = state.selectedAddons.indexOf(id);
        if (inp.checked && idx < 0) state.selectedAddons.push(id);
        else if (!inp.checked && idx >= 0) state.selectedAddons.splice(idx, 1);
        renderAddons();
        refreshPrice();
      });
    });
  }

  function renderYarnSummary() {
    var box = document.getElementById('yarn-box');
    if (!state.selectedSkus.length) { box.classList.add('hidden'); return; }
    var lines = [];
    state.selectedSkus.forEach(function (sku) {
      var p = findPattern(sku);
      if (!p) return;
      if (p.yarn || p.needles) {
        lines.push('<strong>' + esc(p.name) + ':</strong> ' + esc([p.yarn, p.needles].filter(Boolean).join(' · ')));
      }
    });
    if (lines.length) {
      box.innerHTML = '<strong>Anbefalt garn &amp; pinner</strong>' + lines.join('<br>');
    } else {
      box.innerHTML = '<strong>Garn &amp; pinner</strong>Detaljert garn- og pinneoversikt følger med i hver oppskrift i heftet.';
    }
    box.classList.remove('hidden');
  }

  function renderSelected() {
    var root = document.getElementById('selected-list');
    var count = state.selectedSkus.length;

    document.querySelectorAll('#tier-strip .tier-pill').forEach(function (pill) {
      var min = Number(pill.getAttribute('data-min') || 0);
      pill.classList.toggle('reached', count >= min);
    });

    if (!count) {
      root.innerHTML = '<div class="empty">Velg oppskrifter fra listen til venstre for å bygge heftet ditt.</div>';
      document.getElementById('btn-preview-pdf').disabled = true;
      document.getElementById('btn-pay-vipps').disabled = true;
      document.getElementById('btn-pay-stripe').disabled = true;
      renderAddons();
      renderYarnSummary();
      return;
    }

    document.getElementById('btn-preview-pdf').disabled = false;
    document.getElementById('btn-pay-vipps').disabled = false;
    document.getElementById('btn-pay-stripe').disabled = false;
    renderAddons();
    renderYarnSummary();

    root.innerHTML = state.selectedSkus.map(function (sku, idx) {
      var p = findPattern(sku) || { sku: sku, name: sku, amount_minor: 0 };
      return '<div class="sel-row">' +
        '<div class="sel-row-main">' +
          '<strong>' + (idx + 1) + '. ' + esc(p.name) + '</strong>' +
          '<span>' + esc(fmtKr(p.amount_minor)) + '</span>' +
        '</div>' +
        '<div class="sel-controls">' +
          '<button class="icon-btn" type="button" data-move-up="' + idx + '"' + (idx === 0 ? ' disabled' : '') + ' title="Flytt opp">↑</button>' +
          '<button class="icon-btn" type="button" data-move-down="' + idx + '"' + (idx === count - 1 ? ' disabled' : '') + ' title="Flytt ned">↓</button>' +
          '<button class="icon-btn" type="button" data-remove="' + esc(sku) + '" title="Fjern">✕</button>' +
        '</div>' +
      '</div>';
    }).join('');

    root.querySelectorAll('[data-move-up]').forEach(function (b) {
      b.addEventListener('click', function () { moveSku(Number(b.getAttribute('data-move-up')), -1); });
    });
    root.querySelectorAll('[data-move-down]').forEach(function (b) {
      b.addEventListener('click', function () { moveSku(Number(b.getAttribute('data-move-down')), 1); });
    });
    root.querySelectorAll('[data-remove]').forEach(function (b) {
      b.addEventListener('click', function () { toggleSku(b.getAttribute('data-remove')); });
    });
  }

  function renderPricing(pr) {
    var countEl = document.getElementById('sum-count');
    var subEl = document.getElementById('sum-subtotal');
    var discRow = document.getElementById('sum-discount-row');
    var discLabel = document.getElementById('sum-discount-label');
    var discVal = document.getElementById('sum-discount-val');
    var addonsRow = document.getElementById('sum-addons-row');
    var addonsVal = document.getElementById('sum-addons-val');
    var totEl = document.getElementById('sum-total');
    var hintEl = document.getElementById('tier-hint');

    if (!pr || !pr.count) {
      countEl.textContent = '0';
      subEl.textContent = '0 kr';
      totEl.textContent = '0 kr';
      discRow.classList.add('hidden');
      addonsRow.classList.add('hidden');
      hintEl.classList.add('hidden');
      return;
    }

    countEl.textContent = String(pr.count);
    subEl.textContent = fmtKr(pr.subtotal_minor);
    totEl.textContent = fmtKr(pr.total_minor);

    if (pr.discount_percent > 0 && pr.discount_minor > 0) {
      discLabel.textContent = 'Hefterabatt (' + pr.discount_percent + ' %)';
      discVal.textContent = '-' + fmtKr(pr.discount_minor);
      discRow.classList.remove('hidden');
    } else {
      discRow.classList.add('hidden');
    }

    if (pr.addons_total_minor > 0) {
      addonsVal.textContent = '+' + fmtKr(pr.addons_total_minor);
      addonsRow.classList.remove('hidden');
    } else {
      addonsRow.classList.add('hidden');
    }

    if (pr.next_tier) {
      var n = pr.next_tier.needed;
      hintEl.textContent = 'Legg til ' + n + ' ' + (n === 1 ? 'oppskrift' : 'oppskrifter') +
        ' til for ' + pr.next_tier.discount_percent + ' % hefterabatt!';
      hintEl.classList.remove('hidden');
    } else if (pr.discount_percent > 0) {
      hintEl.textContent = 'Maks hefterabatt (' + pr.discount_percent + ' %) aktivert!';
      hintEl.classList.remove('hidden');
    } else {
      hintEl.classList.add('hidden');
    }
  }

  async function refreshPrice() {
    if (!state.selectedSkus.length) {
      state.pricing = null;
      renderPricing(null);
      return;
    }
    try {
      var res = await fetch('/public/booklet/price', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: state.selectedSkus, addons: state.selectedAddons })
      });
      var data = await res.json();
      if (res.ok && data.success) {
        state.pricing = data.pricing;
        renderPricing(data.pricing);
      }
    } catch (e) {
      showMsg('Kunne ikke beregne pris: ' + e.message, true);
    }
  }

  async function previewPdf() {
    if (!state.selectedSkus.length) return;
    var btn = document.getElementById('btn-preview-pdf');
    btn.disabled = true;
    btn.textContent = 'Lager PDF-forhåndsvisning…';
    showMsg('');
    try {
      var title = (document.getElementById('booklet-title').value || 'Mitt strikkehefte').trim();
      var res = await fetch('/public/booklet/preview-pdf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title, skus: state.selectedSkus })
      });
      if (!res.ok) {
        var err = await res.json().catch(function () { return {}; });
        throw new Error(err.error || 'PDF-generering feilet (HTTP ' + res.status + ')');
      }
      var blob = await res.blob();
      var url = URL.createObjectURL(blob);
      window.open(url, '_blank');
      showMsg('Forhåndsvisning åpnet i ny fane (' + (res.headers.get('X-Booklet-Pages') || '?') + ' sider).', false);
    } catch (e) {
      showMsg(e.message, true);
    } finally {
      btn.disabled = !state.selectedSkus.length;
      btn.textContent = 'Forhåndsvis hefte (PDF)';
    }
  }

  async function createBookletRecord(requireEmail) {
    var title = (document.getElementById('booklet-title').value || 'Mitt strikkehefte').trim();
    var email = (document.getElementById('buyer-email').value || '').trim().toLowerCase();
    if (requireEmail && (!email || email.indexOf('@') < 1)) {
      throw new Error('Skriv inn e-postadressen din slik at heftet blir tilgjengelig på Min side.');
    }
    var res = await fetch('/public/booklet/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title, skus: state.selectedSkus, addons: state.selectedAddons, email: email || undefined })
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.success) throw new Error(data.error || 'Kunne ikke opprette hefte');
    return { booklet: data.booklet, email: email };
  }

  async function payWithVipps() {
    if (!state.selectedSkus.length) return;
    var btn = document.getElementById('btn-pay-vipps');
    btn.disabled = true;
    btn.textContent = 'Starter Vipps…';
    showMsg('');
    try {
      var created = await createBookletRecord(true);
      var bk = created.booklet;
      var res = await fetch(VIPPS_API + '/commerce-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: WORLD,
          bookletId: bk.id,
          buyerEmail: created.email,
          backUrl: location.origin + '/hefte?vipps=success&booklet_id=' + encodeURIComponent(bk.id)
        })
      });
      var out = await res.json().catch(function () { return {}; });
      if (!res.ok || !out.redirectUrl) throw new Error(out.error || 'Kunne ikke starte Vipps-betaling');
      location.href = out.redirectUrl;
    } catch (e) {
      showMsg(e.message, true);
      btn.disabled = !state.selectedSkus.length;
      btn.textContent = 'Betal med Vipps';
    }
  }

  async function payWithStripe() {
    if (!state.selectedSkus.length) return;
    var btn = document.getElementById('btn-pay-stripe');
    btn.disabled = true;
    btn.textContent = 'Starter Stripe…';
    showMsg('');
    try {
      var created = await createBookletRecord(false);
      var bk = created.booklet;
      var res = await fetch(VIPPS_API + '/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: WORLD,
          bookletId: bk.id,
          customerEmail: created.email || undefined,
          backUrl: location.origin + '/hefte'
        })
      });
      var out = await res.json().catch(function () { return {}; });
      if (!res.ok || !out.url) throw new Error(out.error || 'Kunne ikke starte Stripe Checkout');
      location.href = out.url;
    } catch (e) {
      showMsg(e.message, true);
      btn.disabled = !state.selectedSkus.length;
      btn.textContent = 'Betal med kort (Stripe)';
    }
  }

  function showReturnBanner(html, isErr) {
    var el = document.getElementById('return-banner');
    el.innerHTML = html;
    el.className = 'notice' + (isErr ? ' err' : '');
  }

  async function checkPaymentReturn() {
    var sp = new URLSearchParams(location.search);
    var stripeState = sp.get('stripe');
    var sessionId = sp.get('session_id');
    var vippsState = sp.get('vipps');
    var bookletId = sp.get('booklet_id');

    if (stripeState === 'cancelled' || vippsState === 'cancelled') {
      showReturnBanner('Betalingen ble avbrutt. Du kan fortsette å tilpasse heftet ditt når du vil.', true);
      return;
    }

    if (stripeState === 'success' && sessionId) {
      showReturnBanner('Bekrefter kortbetaling og klargjør strikkeheftet ditt…', false);
      try {
        var res = await fetch(VIPPS_API + '/stripe/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId, worldId: WORLD })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.paid) throw new Error(data.error || 'Betalingen er ikke bekreftet ennå.');
        var dlUrl = data.downloadUrl || (bookletId ? '/booklets/' + encodeURIComponent(bookletId) + '/download' : '');
        showReturnBanner(
          '<strong>Takk for kjøpet!</strong> Strikkeheftet ditt er klart og lagt til på Min side.' +
          (dlUrl ? ' <a class="btn primary sm" style="margin-left:10px" href="' + esc(dlUrl) + '">Last ned hefte (PDF)</a>' : '') +
          ' <a href="https://minside.sodesign.no/" style="font-weight:700;margin-left:10px">Gå til Min side →</a>',
          false
        );
      } catch (e) {
        showReturnBanner('Kunne ikke bekrefte betaling: ' + esc(e.message), true);
      }
      return;
    }

    if (vippsState === 'success' && bookletId) {
      showReturnBanner('Sjekker status på strikkeheftet ditt…', false);
      try {
        var bRes = await fetch('/public/booklet/' + encodeURIComponent(bookletId));
        var bData = await bRes.json().catch(function () { return {}; });
        if (bRes.ok && bData.booklet && bData.booklet.status === 'ready') {
          showReturnBanner(
            '<strong>Takk for kjøpet!</strong> Strikkeheftet «' + esc(bData.booklet.title) + '» er klart på Min side med sikker nedlastingslenke.' +
            ' <a class="btn primary sm" style="margin-left:10px" href="https://minside.sodesign.no/">Åpne Min side og last ned PDF →</a>',
            false
          );
        } else {
          showReturnBanner(
            'Vipps-betalingen registreres. Last siden på nytt om noen sekunder, eller sjekk <a href="https://minside.sodesign.no/" style="font-weight:700">Min side →</a>',
            false
          );
        }
      } catch (e) {
        showReturnBanner('Kunne ikke hente heftestatus: ' + esc(e.message), true);
      }
    }
  }

  async function loadPatterns() {
    var grid = document.getElementById('pattern-grid');
    try {
      var res = await fetch('/public/booklet/patterns');
      var data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Kunne ikke laste oppskrifter');
      state.patterns = data.patterns || [];
      state.addons = data.addons || [];
      renderGrid();
    } catch (e) {
      grid.innerHTML = '<div class="empty">Feil ved lasting av oppskrifter: ' + esc(e.message) + '</div>';
    }
  }

  document.getElementById('pattern-search').addEventListener('input', function (e) {
    state.q = e.target.value.trim();
    renderGrid();
  });
  document.getElementById('btn-preview-pdf').addEventListener('click', previewPdf);
  document.getElementById('btn-pay-vipps').addEventListener('click', payWithVipps);
  document.getElementById('btn-pay-stripe').addEventListener('click', payWithStripe);

  checkPaymentReturn();
  loadPatterns();
})();
</script>
</body>
</html>`;
}
