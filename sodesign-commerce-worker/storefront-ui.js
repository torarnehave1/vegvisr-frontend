// Responsive live storefront for sodesign-commerce-worker
// Served at GET / (catalog) and GET /p/:sku (product detail).
// Features:
//   - Live catalog & product pages enriched with cover image, gallery, and markdown content from
//     world-graphs-sodesign (products.sales_graph_id) — editable in Vegvisr Editor & via MCP.
//   - Persistent shopping cart (Handlekurv) in localStorage with multi-item Stripe Checkout.
//   - Automatic return verification (?stripe=success&session_id=...) fulfilling all purchased SKUs.

export function renderStorefrontHtml(initialSku = null) {
  const safeInitialSku = initialSku ? JSON.stringify(String(initialSku)) : 'null';
  const pageTitle = initialSku
    ? `${String(initialSku).replace(/[<>&"']/g, '')} – Nettbutikk · Stine Oksvold Design`
    : 'Nettbutikk – Stine Oksvold Design';

  return `<!doctype html>
<html lang="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle}</title>
<link rel="icon" href="https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Alegreya:ital,wght@0,500;0,700;1,400&family=Alegreya+Sans:wght@400;500;700&display=swap" rel="stylesheet">
<script src="https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js"></script>
<script>
(function () {
  var COOKIE = 'sod_auth_v1';
  var TS_KEY = 'sod_auth_ts';
  function domainAttr() {
    var h = location.hostname || '';
    return (h === 'sodesign.no' || h.slice(-12) === '.sodesign.no') ? '; Domain=.sodesign.no' : '';
  }
  function readCookie() {
    try {
      var parts = String(document.cookie || '').split(';');
      for (var i = 0; i < parts.length; i++) {
        var p = parts[i].trim();
        if (p.indexOf(COOKIE + '=') === 0) return JSON.parse(decodeURIComponent(p.slice(COOKIE.length + 1)));
      }
    } catch (e) {}
    return null;
  }
  function writeCookie(u) {
    try {
      var ts = Number(u && u.ts) || Date.now();
      var payload = u && u.email && u.token
        ? { email: String(u.email).trim().toLowerCase(), role: u.role || null, token: String(u.token), ts: ts }
        : { out: 1, ts: ts };
      document.cookie = COOKIE + '=' + encodeURIComponent(JSON.stringify(payload))
        + domainAttr() + '; Path=/; Max-Age=2592000; SameSite=Lax; Secure';
      localStorage.setItem(TS_KEY, String(ts));
    } catch (e) {}
  }
  function readLocal() {
    try {
      var u = JSON.parse(localStorage.getItem('vegvisr_user') || 'null');
      if (u && u.email) return u;
    } catch (e) {}
    return null;
  }
  function authKey(u) {
    return (u && u.email && u.token) ? (String(u.email).trim().toLowerCase() + '|' + String(u.token)) : 'out';
  }
  var c = readCookie();
  var localTs = Number(localStorage.getItem(TS_KEY) || '0') || 0;
  if (c && Number(c.ts) > localTs) {
    if (c.out) {
      try { localStorage.removeItem('vegvisr_user'); localStorage.removeItem('user'); localStorage.removeItem('userStore'); } catch (e) {}
      window.__VEGVISR_USER = null;
    } else if (c.email && c.token) {
      var rec = { email: c.email, role: c.role || null, token: c.token };
      try { localStorage.setItem('vegvisr_user', JSON.stringify(rec)); } catch (e) {}
      window.__VEGVISR_USER = { email: rec.email, role: rec.role };
    }
    try { localStorage.setItem(TS_KEY, String(Number(c.ts))); } catch (e) {}
  }
  var lastKey = authKey(readLocal());
  window.__sodWriteSharedAuth = function (u) {
    writeCookie(u);
    lastKey = authKey(u);
  };
  window.addEventListener('vegvisr-auth-changed', function () {
    var cur = readLocal();
    var k = authKey(cur);
    if (k !== lastKey) {
      writeCookie(cur);
      lastKey = k;
    }
  });
})();
</script>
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
    --radius: 14px;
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
    background: #fff;
    border-bottom: 1px solid var(--line);
    position: sticky;
    top: 0;
    z-index: 20;
  }
  .nav {
    max-width: 1120px;
    margin: 0 auto;
    padding: 12px 16px;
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
    color: var(--ink);
    font-family: 'Alegreya', Georgia, serif;
    font-size: 20px;
    font-weight: 700;
  }
  .brand:hover { text-decoration: none; }
  .brand img { width: 38px; height: 38px; border-radius: 8px; }
  .nav-links { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 15px; font-weight: 500; }
  .nav-links a { color: var(--ink); }
  .nav-links a.cta {
    background: var(--accent-soft);
    color: var(--accent-dark);
    padding: 6px 14px;
    border-radius: 999px;
    font-weight: 700;
  }
  .cart-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: #fff;
    padding: 7px 14px;
    border-radius: 999px;
    font: 700 14px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
  }
  .cart-btn:hover { background: var(--accent-dark); }
  .cart-badge {
    background: #fff;
    color: var(--accent-dark);
    border-radius: 999px;
    padding: 2px 7px;
    font-size: 12px;
    font-weight: 700;
  }
  .auth-nav { display: inline-flex; align-items: center; gap: 6px; }
  .auth-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: #f5eff2;
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 4px 6px 4px 12px;
    font-size: 13.5px;
    color: var(--ink);
  }
  .auth-email {
    max-width: 175px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .auth-out-btn, .auth-in-btn {
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    border-radius: 999px;
    padding: 5px 12px;
    font: 600 13px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
  }
  .auth-out-btn:hover, .auth-in-btn:hover { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-dark); }
  .auth-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(15,23,42,.45);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .auth-modal {
    width: 100%;
    max-width: 400px;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 24px;
    box-shadow: 0 20px 60px rgba(43,52,69,.22);
  }
  .auth-modal h2 { font-family: 'Alegreya', Georgia, serif; margin: 0 0 6px; font-size: 24px; }
  .auth-modal input[type="email"] {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid #d6ccc7;
    border-radius: 10px;
    font: inherit;
    font-size: 15px;
    margin: 12px 0;
  }

  main { max-width: 1120px; margin: 0 auto; padding: 28px 16px 72px; }

  .hero { margin-bottom: 24px; }
  .eyebrow {
    font-size: 12px;
    font-weight: 700;
    letter-spacing: .08em;
    text-transform: uppercase;
    color: var(--accent);
    margin-bottom: 6px;
  }
  h1 {
    font-family: 'Alegreya', Georgia, serif;
    font-size: clamp(28px, 4.5vw, 40px);
    line-height: 1.15;
    margin: 0 0 8px;
  }
  .lead { color: var(--muted); margin: 0; max-width: 640px; }

  .notice {
    padding: 14px 16px;
    border-radius: var(--radius);
    margin-bottom: 20px;
    border: 1px solid var(--line);
    background: #fff;
  }
  .notice.ok { background: var(--ok-bg); border-color: #bbf7d0; color: #14532d; }
  .notice.warn { background: var(--warn-bg); border-color: #fde68a; color: #78350f; }
  .hidden { display: none !important; }

  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    margin-bottom: 20px;
  }
  .search {
    flex: 1;
    min-width: 220px;
    padding: 10px 14px;
    border: 1px solid #d6ccc7;
    border-radius: 999px;
    background: #fff;
    font: inherit;
    color: var(--ink);
  }
  .search:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill-btn {
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    padding: 7px 14px;
    border-radius: 999px;
    font: 600 14px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
  }
  .pill-btn.active { background: var(--accent); border-color: var(--accent); color: #fff; }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 18px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    transition: transform .12s ease, box-shadow .12s ease;
  }
  .card:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(43,52,69,.07); }
  .card-img {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    display: block;
    background: #f3eae6;
  }
  .card-img-placeholder {
    width: 100%;
    aspect-ratio: 4 / 3;
    background: linear-gradient(135deg, #f7e8ef 0%, #f3eae6 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent);
    font-family: 'Alegreya', serif;
    font-size: 18px;
    font-weight: 700;
  }
  .card-body { padding: 16px; display: flex; flex-direction: column; flex: 1; justify-content: space-between; gap: 10px; }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .type-tag {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .05em;
    text-transform: uppercase;
    padding: 3px 8px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-dark);
  }
  .sku { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); }
  .card h2 { font-family: 'Alegreya', Georgia, serif; font-size: 21px; line-height: 1.2; margin: 6px 0 4px; }
  .excerpt { font-size: 14px; color: var(--muted); margin: 4px 0 0; }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 10px; border-top: 1px solid #f3ece8; flex-wrap: wrap; }
  .price { font-family: 'Alegreya', Georgia, serif; font-size: 20px; font-weight: 700; }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    padding: 9px 15px;
    border-radius: 999px;
    font: 700 14px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
    text-decoration: none;
  }
  .btn:hover { background: #f8fafc; text-decoration: none; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { background: var(--accent-dark); }
  .btn.vipps { background: #ff5b24; border-color: #ff5b24; color: #fff; }
  .btn.vipps:hover { background: #e64b17; }
  .btn.sm { padding: 7px 12px; font-size: 13px; }
  .btn:disabled { opacity: .55; cursor: not-allowed; }

  /* Product detail */
  .detail-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 24px;
    align-items: start;
  }
  @media (max-width: 820px) { .detail-layout { grid-template-columns: 1fr; } }
  .detail-card {
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 24px;
  }
  .hero-img {
    width: 100%;
    border-radius: 14px;
    object-fit: cover;
    max-height: 520px;
    display: block;
    background: #f3eae6;
  }
  .thumbs { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .thumbs img {
    width: 72px;
    height: 72px;
    object-fit: cover;
    border-radius: 8px;
    border: 2px solid transparent;
    cursor: pointer;
  }
  .thumbs img.active { border-color: var(--accent); }
  .price-options { display: flex; flex-direction: column; gap: 8px; margin: 16px 0; }
  .price-opt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: 12px;
    cursor: pointer;
  }
  .price-opt.selected { border-color: var(--accent); background: var(--accent-soft); }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  .md-content { margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--line); }
  .md-content h2, .md-content h3 { font-family: 'Alegreya', serif; margin: 16px 0 8px; }
  .md-content img { max-width: 100%; border-radius: 10px; }

  /* Cart Drawer */
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, .48);
    z-index: 60;
    display: flex;
    justify-content: flex-end;
  }
  .drawer {
    background: #fff;
    width: min(420px, 100vw);
    height: 100%;
    display: flex;
    flex-direction: column;
    box-shadow: -8px 0 32px rgba(0,0,0,.18);
  }
  .drawer-head {
    padding: 16px 18px;
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .drawer-head h2 { font-family: 'Alegreya', serif; margin: 0; font-size: 22px; }
  .drawer-body { flex: 1; overflow-y: auto; padding: 14px 18px; }
  .cart-item {
    display: flex;
    gap: 12px;
    align-items: center;
    padding: 10px 0;
    border-bottom: 1px solid #f3ece8;
  }
  .cart-item img { width: 52px; height: 52px; border-radius: 8px; object-fit: cover; flex-shrink: 0; background: #f3eae6; }
  .cart-item-info { flex: 1; min-width: 0; }
  .cart-item-info strong { display: block; }
  .drawer-foot {
    padding: 16px 18px;
    border-top: 1px solid var(--line);
    background: #fdfbfa;
  }
  .total-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; font-size: 18px; font-weight: 700; }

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
      <a href="/hefte">Bygg eget hefte</a>
      <a class="cta" href="https://minside.sodesign.no/">Min side</a>
      <a href="/admin" style="color:var(--muted);font-size:13.5px">Admin</a>
      <span id="auth-nav-slot" class="auth-nav"></span>
      <button id="open-cart-btn" class="cart-btn" type="button">Handlekurv <span id="cart-count" class="cart-badge">0</span></button>
    </div>
  </nav>
</header>

<main>
  <div id="status-banner" class="notice hidden"></div>

  <!-- CATALOG VIEW -->
  <section id="view-catalog" class="hidden">
    <div class="hero">
      <div class="eyebrow">Stine Oksvold Design · Nettbutikk</div>
      <h1>Oppskrifter, hefter og strikkekurs</h1>
      <p class="lead">Alt du kjøper blir tilgjengelig direkte på <a href="https://minside.sodesign.no/">Min side</a> etter betaling.</p>
    </div>

    <div class="controls">
      <input id="q" class="search" type="search" placeholder="Søk etter oppskrift, hefte eller kurs…">
      <div class="pills" id="type-pills" role="group" aria-label="Filtrer etter type">
        <button class="pill-btn active" data-type="">Alle</button>
        <button class="pill-btn" data-type="OPP">Oppskrifter</button>
        <button class="pill-btn" data-type="HEF">Hefter</button>
        <button class="pill-btn" data-type="KUR">Kurs</button>
        <button class="pill-btn" data-type="SAM">Samstrikk</button>
        <button class="pill-btn" data-type="MED">Medlemskap</button>
        <button class="pill-btn" data-type="GRA">Gratis</button>
      </div>
    </div>

    <div id="catalog-grid" class="grid"></div>
  </section>

  <!-- PRODUCT DETAIL VIEW -->
  <section id="view-detail" class="hidden">
    <p style="margin:0 0 14px"><a href="/">← Tilbake til nettbutikken</a></p>
    <div id="detail-root">Laster produkt…</div>
  </section>
</main>

<!-- CART DRAWER -->
<div id="cart-drawer" class="drawer-backdrop hidden" role="dialog" aria-modal="true" aria-label="Handlekurv">
  <div class="drawer">
    <div class="drawer-head">
      <h2>Handlekurv</h2>
      <button id="close-cart-btn" class="btn sm" type="button">Lukk</button>
    </div>
    <div id="cart-items" class="drawer-body"></div>
    <div class="drawer-foot">
      <div class="total-row">
        <span>Totalt</span>
        <span id="cart-total">0 kr</span>
      </div>
      <div style="margin-bottom:10px">
        <label for="cart-buyer-email" style="display:block;font-size:13px;color:var(--muted);margin-bottom:4px">E-post for tilgang på Min side (påkrevd ved Vipps)</label>
        <input id="cart-buyer-email" type="email" autocomplete="email" placeholder="navn@epost.no" style="width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:10px;font:inherit;font-size:14px">
      </div>
      <p id="cart-err" style="color:#b91c1c;font-size:13.5px;margin:0 0 8px" class="hidden"></p>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="cart-vipps-btn" class="btn vipps" style="width:100%" type="button">Betal med Vipps</button>
        <button id="cart-checkout-btn" class="btn primary" style="width:100%" type="button">Betal med kort (Stripe)</button>
      </div>
    </div>
  </div>
</div>

<footer>
  Stine Oksvold Design · Spørsmål? <a href="mailto:post@sodesign.no">post@sodesign.no</a>
</footer>

<!-- AUTH MODAL -->
<div id="auth-modal" class="auth-modal-backdrop hidden" role="dialog" aria-modal="true" aria-label="Logg inn">
  <div class="auth-modal">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <h2>Logg inn</h2>
      <button id="auth-modal-close" class="btn sm" type="button">Lukk</button>
    </div>
    <p class="lead" style="font-size:15px">Skriv inn e-postadressen din for å få en sikker påloggingslenke. Samme innlogging gjelder for hele sodesign.no og Min side.</p>
    <input id="auth-modal-email" type="email" autocomplete="email" placeholder="navn@epost.no">
    <div id="auth-modal-msg" class="notice hidden" style="margin:0 0 12px;font-size:14px"></div>
    <button id="auth-modal-send" class="btn primary" style="width:100%" type="button">Send påloggingslenke</button>
  </div>
</div>

<script>
(function () {
  var INITIAL_SKU = ${safeInitialSku};
  var VIPPS_API = 'https://api.vegvisr.org/vipps';
  var WORLD = 'sodesign.no';
  var CART_KEY = 'sodesign_cart_v1';
  var TYPE_LABELS = { OPP: 'Oppskrift', HEF: 'Hefte', KUR: 'Kurs', SAM: 'Samstrikk', MED: 'Medlemskap', GRA: 'Gratis' };
  var BILLING_LABELS = { once: 'engangskjøp', monthly: 'per mnd', halfyear: 'per halvår', yearly: 'per år' };

  var state = { type: '', q: '', products: [] };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function renderMd(md) {
    var cleaned = String(md || '').replace(/!\\[([^\\]]*?)\\|[^\\]]*\\]\\(/g, '![$1](');
    if (window.marked && window.DOMPurify) {
      return DOMPurify.sanitize(marked.parse(cleaned));
    }
    return '<p>' + esc(cleaned) + '</p>';
  }

  function fmtPrice(pr) {
    if (!pr) return 'Ikke priset';
    if (pr.amount_minor === 0) return 'Gratis';
    var kr = (pr.amount_minor / 100).toFixed(0);
    var suffix = pr.billing && pr.billing !== 'once' ? ' ' + (BILLING_LABELS[pr.billing] || pr.billing) : '';
    return kr + ' kr' + suffix;
  }

  function showBanner(html, kind) {
    var el = document.getElementById('status-banner');
    el.className = 'notice ' + (kind || '');
    el.innerHTML = html;
  }

  // ---- Cart helpers ----
  function readCart() {
    try { return JSON.parse(localStorage.getItem(CART_KEY) || '[]'); } catch (_) { return []; }
  }
  function saveCart(items) {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
    renderCart();
  }
  function addToCart(item) {
    var items = readCart();
    var exists = items.some(function (x) { return x.sku === item.sku && x.priceLabel === item.priceLabel; });
    if (!exists) items.push(item);
    saveCart(items);
    openCart();
  }
  function removeFromCart(idx) {
    var items = readCart();
    items.splice(idx, 1);
    saveCart(items);
  }
  function openCart() { document.getElementById('cart-drawer').classList.remove('hidden'); renderCart(); }
  function closeCart() { document.getElementById('cart-drawer').classList.add('hidden'); }

  function renderCart() {
    var items = readCart();
    document.getElementById('cart-count').textContent = String(items.length);
    var body = document.getElementById('cart-items');
    var totalMinor = items.reduce(function (acc, it) { return acc + (Number(it.amount_minor) || 0); }, 0);
    document.getElementById('cart-total').textContent = (totalMinor / 100).toFixed(0) + ' kr';
    var checkoutBtn = document.getElementById('cart-checkout-btn');
    var vippsBtn = document.getElementById('cart-vipps-btn');
    checkoutBtn.disabled = items.length === 0;
    vippsBtn.disabled = items.length === 0;
    if (!items.length) {
      body.innerHTML = '<p class="lead">Handlekurven er tom.</p>';
      return;
    }
    body.innerHTML = items.map(function (it, idx) {
      return '<div class="cart-item">' +
        (it.cover_image ? '<img src="' + esc(it.cover_image) + '" alt="">' : '') +
        '<div class="cart-item-info">' +
          '<strong>' + esc(it.name) + '</strong>' +
          '<span class="sku">' + esc(it.sku) + ' · ' + esc(it.priceLabel) + '</span>' +
          '<div style="font-weight:700;margin-top:2px">' + ((it.amount_minor || 0) / 100).toFixed(0) + ' kr</div>' +
        '</div>' +
        '<button class="btn sm" data-rm-cart="' + idx + '" type="button">Fjern</button>' +
      '</div>';
    }).join('');
    body.querySelectorAll('[data-rm-cart]').forEach(function (b) {
      b.addEventListener('click', function () { removeFromCart(Number(b.getAttribute('data-rm-cart'))); });
    });
  }

  function readAuthUser() {
    for (var i = 0; i < 2; i++) {
      var k = i === 0 ? 'vegvisr_user' : 'user';
      try {
        var raw = localStorage.getItem(k);
        if (!raw) continue;
        var u = JSON.parse(raw);
        var tok = u && (u.token || u.emailVerificationToken);
        if (u && u.email && tok) return { email: String(u.email).trim().toLowerCase(), token: String(tok) };
      } catch (e) {}
    }
    return null;
  }
  function getSavedEmail() {
    var auth = readAuthUser();
    if (auth && auth.email) return auth.email;
    try {
      var u = JSON.parse(localStorage.getItem('vegvisr_user') || 'null');
      if (u && u.email) return String(u.email).trim();
    } catch (e) {}
    try { return String(localStorage.getItem('sod_buyer_email') || '').trim(); } catch (e) { return ''; }
  }
  function saveEmail(em) {
    try { if (em) localStorage.setItem('sod_buyer_email', em); } catch (e) {}
  }

  var authRefreshDetail = null;

  function renderAuthNav() {
    var slot = document.getElementById('auth-nav-slot');
    if (!slot) return;
    var u = readAuthUser();
    if (u && u.email) {
      slot.innerHTML =
        '<span class="auth-pill" title="Innlogget konto">' +
          '<span class="auth-email">' + esc(u.email) + '</span>' +
          '<button id="auth-logout-btn" class="auth-out-btn" type="button">Logg ut</button>' +
        '</span>';
      var lo = document.getElementById('auth-logout-btn');
      if (lo) {
        lo.addEventListener('click', function () {
          try {
            localStorage.removeItem('vegvisr_user');
            localStorage.removeItem('user');
            localStorage.removeItem('userStore');
            localStorage.removeItem('sod_buyer_email');
          } catch (e) {}
          window.__VEGVISR_USER = null;
          if (typeof window.__sodWriteSharedAuth === 'function') window.__sodWriteSharedAuth(null);
          try { window.dispatchEvent(new Event('vegvisr-auth-changed')); } catch (e) {}
        });
      }
    } else {
      slot.innerHTML = '<button id="auth-login-open-btn" class="auth-in-btn" type="button">Logg inn</button>';
      var li = document.getElementById('auth-login-open-btn');
      if (li) {
        li.addEventListener('click', function () {
          var modal = document.getElementById('auth-modal');
          var msg = document.getElementById('auth-modal-msg');
          var inp = document.getElementById('auth-modal-email');
          if (msg) { msg.className = 'notice hidden'; msg.textContent = ''; }
          if (inp) { inp.value = getSavedEmail(); }
          if (modal) modal.classList.remove('hidden');
          if (inp) setTimeout(function () { inp.focus(); }, 30);
        });
      }
    }
  }

  async function sendStorefrontMagicLink() {
    var inp = document.getElementById('auth-modal-email');
    var btn = document.getElementById('auth-modal-send');
    var msg = document.getElementById('auth-modal-msg');
    var email = String((inp && inp.value) || '').trim().toLowerCase();
    if (!email || email.indexOf('@') === -1) {
      msg.className = 'notice warn';
      msg.textContent = 'Skriv inn en gyldig e-postadresse.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Sender lenke…';
    msg.className = 'notice hidden';
    try {
      var r = await fetch('https://cookie.vegvisr.org/login/magic/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, redirectUrl: location.href })
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok || !d.success) throw new Error(d.error || 'Kunne ikke sende påloggingslenke.');
      saveEmail(email);
      msg.className = 'notice ok';
      msg.textContent = 'Påloggingslenke sendt til ' + email + '. Sjekk innboksen din og klikk lenken.';
    } catch (e) {
      msg.className = 'notice warn';
      msg.textContent = e.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send påloggingslenke';
    }
  }

  async function checkoutCartVipps() {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('cart-err');
    errEl.classList.add('hidden');
    var emailInput = document.getElementById('cart-buyer-email');
    var buyerEmail = String((emailInput && emailInput.value) || getSavedEmail() || '').trim().toLowerCase();
    if (!buyerEmail || buyerEmail.indexOf('@') === -1) {
      errEl.textContent = 'Skriv inn e-postadressen din før du betaler med Vipps, så får du tilgang på Min side.';
      errEl.classList.remove('hidden');
      if (emailInput) emailInput.focus();
      return;
    }
    saveEmail(buyerEmail);
    var btn = document.getElementById('cart-vipps-btn');
    btn.disabled = true;
    btn.textContent = 'Starter Vipps…';
    try {
      var res = await fetch(VIPPS_API + '/commerce-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: WORLD,
          buyerEmail: buyerEmail,
          backUrl: location.origin + '/',
          items: items.map(function (it) { return { sku: it.sku, priceLabel: it.priceLabel }; })
        })
      });
      var out = await res.json().catch(function () { return {}; });
      if (!res.ok || !out.redirectUrl) throw new Error(out.error || 'Kunne ikke starte Vipps-betaling');
      location.href = out.redirectUrl;
    } catch (e) {
      errEl.textContent = e.message;
      errEl.classList.remove('hidden');
      btn.disabled = false;
      btn.textContent = 'Betal med Vipps';
    }
  }

  async function checkoutCart() {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('cart-err');
    errEl.classList.add('hidden');
    var missing = items.filter(function (it) { return !it.stripe_price_id; });
    if (missing.length) {
      errEl.textContent = 'Mangler Stripe-kobling på: ' + missing.map(function (m) { return m.sku; }).join(', ');
      errEl.classList.remove('hidden');
      return;
    }
    var btn = document.getElementById('cart-checkout-btn');
    btn.disabled = true;
    btn.textContent = 'Starter betaling…';
    try {
      var res = await fetch(VIPPS_API + '/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: WORLD,
          backUrl: location.origin + '/',
          items: items.map(function (it) {
            return { priceId: it.stripe_price_id, sku: it.sku, priceLabel: it.priceLabel, quantity: 1 };
          })
        })
      });
      var out = await res.json().catch(function () { return {}; });
      if (!res.ok || !out.url) throw new Error(out.error || 'Kunne ikke starte Stripe Checkout');
      location.href = out.url;
    } catch (e) {
      errEl.textContent = e.message;
      errEl.classList.remove('hidden');
      btn.disabled = false;
      btn.textContent = 'Gå til betaling (Stripe)';
    }
  }

  async function checkStripeReturn() {
    var sp = new URLSearchParams(location.search);
    var st = sp.get('stripe');
    var sessionId = sp.get('session_id');
    if (st === 'cancelled') {
      showBanner('Betalingen ble avbrutt. Varene ligger fortsatt i handlekurven.', 'warn');
      return;
    }
    if (st === 'success' && sessionId) {
      showBanner('Bekrefter betaling og åpner tilgang…', '');
      try {
        var r = await fetch(VIPPS_API + '/stripe/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId, worldId: WORLD })
        });
        var d = await r.json().catch(function () { return {}; });
        if (r.ok && d.paid) {
          saveCart([]);
          var skuList = (d.skus && d.skus.length ? d.skus : (d.sku ? [d.sku] : [])).join(', ');
          showBanner(
            '<strong>Takk for kjøpet!</strong> Betaling bekreftet' +
            (skuList ? ' for <span class="sku">' + esc(skuList) + '</span>' : '') +
            (d.email ? ' (' + esc(d.email) + ')' : '') +
            (d.downloadUrl ? ' <a class="btn primary sm" style="margin-left:8px" href="' + esc(d.downloadUrl) + '" target="_blank" rel="noopener">Last ned oppskrift (PDF)</a>' : '') +
            ' <a href="https://minside.sodesign.no/" style="font-weight:700;margin-left:8px">Gå til Min side →</a>',
            'ok'
          );
        } else {
          showBanner('Betalingen er registrert, men kunne ikke verifiseres automatisk (' + esc(d.error || d.paymentStatus || 'ukjent') + '). Kontakt <a href="mailto:post@sodesign.no">post@sodesign.no</a> ved behov.', 'warn');
        }
      } catch (e) {
        showBanner('Kunne ikke kontakte betalingsverifisering: ' + esc(e.message), 'warn');
      }
    }
  }

  async function loadCatalog() {
    document.getElementById('view-catalog').classList.remove('hidden');
    var qs = new URLSearchParams();
    if (state.type) qs.set('type', state.type);
    if (state.q) qs.set('q', state.q);
    var grid = document.getElementById('catalog-grid');
    grid.innerHTML = '<div class="notice">Laster produkter…</div>';
    try {
      var r = await fetch('/public/catalog' + (qs.toString() ? '?' + qs.toString() : ''));
      var d = await r.json();
      state.products = d.products || [];
      if (!state.products.length) {
        grid.innerHTML = '<div class="notice" style="grid-column:1/-1">Ingen aktive produkter funnet' +
          (state.q || state.type ? ' for valgt filter.' : ' ennå. Produkter aktiveres (<code>status = active</code>) i <a href="/admin">Butikk Admin</a> eller via MCP.') +
          '</div>';
        return;
      }
      grid.innerHTML = state.products.map(function (p, idx) {
        var firstPrice = (p.prices || [])[0];
        var canCart = firstPrice && firstPrice.amount_minor > 0;
        return '<article class="card">' +
          '<a href="/p/' + encodeURIComponent(p.sku) + '">' +
            (p.cover_image
              ? '<img class="card-img" src="' + esc(p.cover_image) + '" alt="' + esc(p.name) + '" loading="lazy">'
              : '<div class="card-img-placeholder">' + esc(p.name) + '</div>') +
          '</a>' +
          '<div class="card-body">' +
            '<div>' +
              '<div class="card-top"><span class="type-tag">' + esc(TYPE_LABELS[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
              '<h2><a href="/p/' + encodeURIComponent(p.sku) + '" style="color:var(--ink)">' + esc(p.name) + '</a></h2>' +
              (p.excerpt ? '<p class="excerpt">' + esc(p.excerpt) + '</p>' : (p.family ? '<p class="excerpt">' + esc(p.family) + '</p>' : '')) +
            '</div>' +
            '<div class="card-foot">' +
              '<span class="price">' + esc(fmtPrice(firstPrice)) + '</span>' +
              '<div style="display:flex;gap:6px">' +
                (canCart ? '<button class="btn primary sm" data-add-cart="' + idx + '" type="button">+ Kurv</button>' : '') +
                '<a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '">Se</a>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</article>';
      }).join('');
      grid.querySelectorAll('[data-add-cart]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var p = state.products[Number(btn.getAttribute('data-add-cart'))];
          var pr = (p.prices || [])[0];
          if (!pr) return;
          addToCart({
            sku: p.sku,
            name: p.name,
            priceLabel: pr.label,
            amount_minor: pr.amount_minor,
            currency: pr.currency,
            stripe_price_id: pr.stripe_price_id,
            cover_image: p.cover_image || null
          });
        });
      });
    } catch (e) {
      grid.innerHTML = '<div class="notice warn">Kunne ikke laste katalogen: ' + esc(e.message) + '</div>';
    }
  }

  async function loadDetail(sku) {
    document.getElementById('view-detail').classList.remove('hidden');
    var root = document.getElementById('detail-root');
    try {
      var r = await fetch('/public/products/' + encodeURIComponent(sku));
      var d = await r.json();
      if (!r.ok || !d.product) {
        root.innerHTML = '<div class="detail-card"><h1>Produktet ble ikke funnet</h1><p class="lead">Varen <code>' + esc(sku) + '</code> er enten ikke aktivert for salg ennå eller finnes ikke.</p></div>';
        return;
      }
      var p = d.product;
      var prices = p.prices || [];
      var images = p.images || (p.cover_image ? [p.cover_image] : []);
      var sections = p.sections || [];
      var recommended = p.recommended || [];
      var selectedIdx = 0;
      var activeImgIdx = 0;
      var ownedItem = null;
      var authUser = null;

      async function refreshOwned() {
        ownedItem = null;
        authUser = readAuthUser();
        if (authUser) {
          try {
            var mr = await fetch('/my/products', {
              headers: { 'Authorization': 'Bearer ' + authUser.token, 'X-Actor-Email': authUser.email }
            });
            if (mr.ok) {
              var md = await mr.json();
              ownedItem = (md.products || []).find(function (x) { return x.sku === p.sku; }) || null;
            }
          } catch (e) {}
        }
      }
      await refreshOwned();
      authRefreshDetail = async function () {
        await refreshOwned();
        render();
      };

      function render() {
        var sel = prices[selectedIdx] || null;
        var isFree = sel && sel.amount_minor === 0;
        var isPaid = sel && sel.amount_minor > 0;
        var canStripe = isPaid && sel.stripe_price_id;
        var ownedBox = ownedItem
          ? '<div class="notice ok" style="margin:14px 0 6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px">' +
              '<span><strong>Du har tilgang til denne oppskriften</strong> (' + esc(authUser.email) + ')</span>' +
              (ownedItem.has_pdf && ownedItem.download_url
                ? '<a class="btn primary sm" href="' + esc(ownedItem.download_url) + '" target="_blank" rel="noopener">Last ned oppskrift (PDF)</a>'
                : '<a class="btn sm" href="https://minside.sodesign.no/">Åpne på Min side →</a>') +
            '</div>'
          : '';
        var mediaCol = images.length
          ? '<div class="detail-card">' +
              '<img id="hero-img" class="hero-img" src="' + esc(images[activeImgIdx]) + '" alt="' + esc(p.name) + '">' +
              (images.length > 1
                ? '<div class="thumbs">' + images.map(function (u, i) {
                    return '<img src="' + esc(u) + '" data-thumb="' + i + '" class="' + (i === activeImgIdx ? 'active' : '') + '" alt="">';
                  }).join('') + '</div>'
                : '') +
            '</div>'
          : '<div class="detail-card"><div class="card-img-placeholder" style="border-radius:12px">' + esc(p.name) + '</div></div>';

        var infoCol = '<div class="detail-card">' +
          '<div class="card-top"><span class="type-tag">' + esc(TYPE_LABELS[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
          '<h1 style="margin-top:8px">' + esc(p.name) + '</h1>' +
          (p.family ? '<p class="lead">Serie: ' + esc(p.family) + '</p>' : '') +
          ownedBox +
          (prices.length
            ? '<div class="price-options">' + prices.map(function (pr, idx) {
                return '<label class="price-opt' + (idx === selectedIdx ? ' selected' : '') + '">' +
                  '<span><input type="radio" name="price" value="' + idx + '"' + (idx === selectedIdx ? ' checked' : '') + ' style="margin-right:8px"><strong>' + esc(pr.label) + '</strong></span>' +
                  '<span class="price">' + esc(fmtPrice(pr)) + '</span>' +
                '</label>';
              }).join('') + '</div>'
            : '<p class="lead" style="margin-top:14px">Ingen aktiv pris er satt for denne varen ennå.</p>') +
          (isPaid
            ? '<div style="margin:14px 0 6px;max-width:380px">' +
                '<label for="buyer-email" style="display:block;font-size:13.5px;color:var(--muted);margin-bottom:4px">E-post for tilgang på Min side (påkrevd ved Vipps)</label>' +
                '<input id="buyer-email" type="email" autocomplete="email" value="' + esc(getSavedEmail()) + '" placeholder="navn@epost.no" style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font:inherit;font-size:15px">' +
              '</div>'
            : '') +
          '<div class="actions">' +
            (isFree
              ? '<a class="btn primary" href="https://minside.sodesign.no/">Gratis – åpne på Min side</a>'
              : isPaid
                ? '<button id="btn-add-cart-detail" class="btn primary" type="button">Legg i handlekurv</button>' +
                  '<button id="btn-vipps" class="btn vipps" type="button">Betal ' + esc(fmtPrice(sel)) + ' med Vipps</button>' +
                  (canStripe
                    ? '<button id="btn-stripe" class="btn" type="button">Betal med kort (Stripe)</button>'
                    : '')
                : '<button class="btn" type="button" disabled>Ikke priset ennå</button>') +
          '</div>' +
          '<p id="checkout-err" style="color:#b91c1c;margin-top:10px" class="hidden"></p>' +
          (sections.length
            ? '<div class="md-content">' + sections.map(function (s) {
                return (s.label ? '<h3>' + esc(s.label) + '</h3>' : '') + renderMd(s.info);
              }).join('') + '</div>'
            : '') +
        '</div>';

        var recSection = recommended.length
          ? '<section style="margin-top:34px">' +
              '<h2 style="font-family:Alegreya,Georgia,serif;font-size:26px;margin:0 0 14px">Andre anbefalte produkter</h2>' +
              '<div class="grid">' +
                recommended.map(function (rc, rIdx) {
                  var rpr = (rc.prices || [])[0];
                  var rPaid = rpr && rpr.amount_minor > 0;
                  return '<article class="card">' +
                    '<a href="/p/' + encodeURIComponent(rc.sku) + '">' +
                      (rc.cover_image
                        ? '<img class="card-img" src="' + esc(rc.cover_image) + '" alt="' + esc(rc.name) + '" loading="lazy">'
                        : '<div class="card-img-placeholder">' + esc(rc.name) + '</div>') +
                    '</a>' +
                    '<div class="card-body">' +
                      '<div><div class="card-top"><span class="type-tag">' + esc(TYPE_LABELS[rc.type] || rc.type) + '</span><span class="sku">' + esc(rc.sku) + '</span></div>' +
                      '<h2><a href="/p/' + encodeURIComponent(rc.sku) + '" style="color:var(--ink)">' + esc(rc.name) + '</a></h2></div>' +
                      '<div class="card-foot"><span class="price">' + esc(fmtPrice(rpr)) + '</span>' +
                      '<div style="display:flex;gap:6px">' +
                        (rPaid ? '<button class="btn primary sm" data-add-rec="' + rIdx + '" type="button">+ Kurv</button>' : '') +
                        '<a class="btn sm" href="/p/' + encodeURIComponent(rc.sku) + '">Se</a>' +
                      '</div></div>' +
                    '</div>' +
                  '</article>';
                }).join('') +
              '</div>' +
            '</section>'
          : '';

        root.innerHTML = '<div class="detail-layout">' + mediaCol + infoCol + '</div>' + recSection;

        root.querySelectorAll('[data-add-rec]').forEach(function (rb) {
          rb.addEventListener('click', function () {
            var rc = recommended[Number(rb.getAttribute('data-add-rec'))];
            var rpr = (rc.prices || [])[0];
            if (!rpr) return;
            addToCart({
              sku: rc.sku,
              name: rc.name,
              priceLabel: rpr.label,
              amount_minor: rpr.amount_minor,
              currency: rpr.currency,
              stripe_price_id: rpr.stripe_price_id,
              cover_image: rc.cover_image || null
            });
          });
        });

        root.querySelectorAll('[data-thumb]').forEach(function (im) {
          im.addEventListener('click', function () {
            activeImgIdx = Number(im.getAttribute('data-thumb'));
            render();
          });
        });

        root.querySelectorAll('input[name="price"]').forEach(function (inp) {
          inp.addEventListener('change', function () {
            selectedIdx = Number(inp.value);
            render();
          });
        });

        var addBtn = document.getElementById('btn-add-cart-detail');
        if (addBtn && sel) {
          addBtn.addEventListener('click', function () {
            addToCart({
              sku: p.sku,
              name: p.name,
              priceLabel: sel.label,
              amount_minor: sel.amount_minor,
              currency: sel.currency,
              stripe_price_id: sel.stripe_price_id,
              cover_image: p.cover_image || null
            });
          });
        }

        var btnVipps = document.getElementById('btn-vipps');
        if (btnVipps && sel) {
          btnVipps.addEventListener('click', async function () {
            var errEl = document.getElementById('checkout-err');
            errEl.classList.add('hidden');
            var emailEl = document.getElementById('buyer-email');
            var buyerEmail = String((emailEl && emailEl.value) || getSavedEmail() || '').trim().toLowerCase();
            if (!buyerEmail || buyerEmail.indexOf('@') === -1) {
              errEl.textContent = 'Skriv inn e-postadressen din før du betaler med Vipps, så får du tilgang på Min side.';
              errEl.classList.remove('hidden');
              if (emailEl) emailEl.focus();
              return;
            }
            saveEmail(buyerEmail);
            btnVipps.disabled = true;
            btnVipps.textContent = 'Starter Vipps…';
            try {
              var res = await fetch(VIPPS_API + '/commerce-checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  worldId: WORLD,
                  buyerEmail: buyerEmail,
                  backUrl: location.origin + '/p/' + encodeURIComponent(p.sku),
                  items: [{ sku: p.sku, priceLabel: sel.label }]
                })
              });
              var out = await res.json().catch(function () { return {}; });
              if (!res.ok || !out.redirectUrl) throw new Error(out.error || 'Kunne ikke starte Vipps-betaling');
              location.href = out.redirectUrl;
            } catch (e) {
              errEl.textContent = e.message;
              errEl.classList.remove('hidden');
              btnVipps.disabled = false;
              btnVipps.textContent = 'Betal ' + fmtPrice(sel) + ' med Vipps';
            }
          });
        }

        var btnStripe = document.getElementById('btn-stripe');
        if (btnStripe && sel) {
          btnStripe.addEventListener('click', async function () {
            btnStripe.disabled = true;
            btnStripe.textContent = 'Starter betaling…';
            var errEl = document.getElementById('checkout-err');
            errEl.classList.add('hidden');
            try {
              var res = await fetch(VIPPS_API + '/stripe/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  priceId: sel.stripe_price_id,
                  sku: p.sku,
                  priceLabel: sel.label,
                  worldId: WORLD,
                  backUrl: location.origin + '/p/' + encodeURIComponent(p.sku)
                })
              });
              var out = await res.json().catch(function () { return {}; });
              if (!res.ok || !out.url) throw new Error(out.error || 'Kunne ikke starte Stripe Checkout');
              location.href = out.url;
            } catch (e) {
              errEl.textContent = e.message;
              errEl.classList.remove('hidden');
              btnStripe.disabled = false;
              btnStripe.textContent = 'Kjøp nå (' + fmtPrice(sel) + ')';
            }
          });
        }
      }
      render();
    } catch (e) {
      root.innerHTML = '<div class="detail-card"><h1>Feil</h1><p>' + esc(e.message) + '</p></div>';
    }
  }

  document.getElementById('open-cart-btn').addEventListener('click', openCart);
  document.getElementById('close-cart-btn').addEventListener('click', closeCart);
  document.getElementById('cart-drawer').addEventListener('click', function (e) { if (e.target === this) closeCart(); });
  document.getElementById('cart-vipps-btn').addEventListener('click', checkoutCartVipps);
  document.getElementById('cart-checkout-btn').addEventListener('click', checkoutCart);

  document.getElementById('type-pills').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-type]');
    if (!btn) return;
    document.querySelectorAll('.pill-btn').forEach(function (b) { b.classList.remove('active'); });
    btn.classList.add('active');
    state.type = btn.getAttribute('data-type') || '';
    loadCatalog();
  });

  var qTimer = null;
  document.getElementById('q').addEventListener('input', function (e) {
    clearTimeout(qTimer);
    qTimer = setTimeout(function () {
      state.q = e.target.value.trim();
      loadCatalog();
    }, 200);
  });

  var authModalEl = document.getElementById('auth-modal');
  document.getElementById('auth-modal-close').addEventListener('click', function () { authModalEl.classList.add('hidden'); });
  authModalEl.addEventListener('click', function (e) { if (e.target === this) authModalEl.classList.add('hidden'); });
  document.getElementById('auth-modal-send').addEventListener('click', sendStorefrontMagicLink);
  document.getElementById('auth-modal-email').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendStorefrontMagicLink(); });

  window.addEventListener('vegvisr-auth-changed', function () {
    renderAuthNav();
    if (typeof authRefreshDetail === 'function') authRefreshDetail();
  });

  renderAuthNav();
  renderCart();
  checkStripeReturn();
  if (INITIAL_SKU) loadDetail(INITIAL_SKU);
  else loadCatalog();
})();
</script>
</body>
</html>`;
}
