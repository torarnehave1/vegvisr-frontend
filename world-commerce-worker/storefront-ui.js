// Full-parity, domain-neutral storefront UI for any Vegvisr World commerce store.
// Served at GET / (catalog) and GET /p/:sku (product detail).
// Ported copy-first from sodesign-commerce-worker/storefront-ui.js and parameterized via cfg:
//   - Cross-subdomain auth cookie sync (Domain=.<world>) + vegvisr-auth.js + Header Sign In/Out & Magic-Link modal
//   - Dynamic SKU Type filter pills from GET /public/sku-types + debounced catalog search
//   - Product detail with multi-image gallery thumbnails, multiple price option radios,
//     "Already owned" detection & direct PDF/My Page banner, Vipps buyerEmail validation,
//     Stripe Checkout, Markdown content, and recommended cross-sell products
//   - Persistent Cart Drawer with Vipps buyerEmail, Stripe & Vipps checkout, backdrop-click close
//   - Automatic Stripe return verification (?stripe=success&session_id=...) and cancel banner

export function renderStorefrontHtml(initialSku, cfg) {
  const safeInitialSku = initialSku ? JSON.stringify(String(initialSku)) : 'null';
  const brandName = cfg.brandName || cfg.domain;
  const brandSlogan = cfg.brandSlogan || 'Digital Store';
  const accent = cfg.brandAccent || '#3b82f6';
  const ink = cfg.brandInk || '#1e293b';
  const bg = cfg.brandBg || '#f8fafc';
  const safeTitleSku = initialSku ? `${String(initialSku).replace(/[<>&"']/g, '')} – ` : '';
  const logoHtml = cfg.brandLogoUrl
    ? `<img src="${cfg.brandLogoUrl}" alt="${brandName}">`
    : `<span class="brand-dot">${brandName.slice(0, 1).toUpperCase()}</span>`;
  const faviconTag = cfg.brandLogoUrl
    ? `<link rel="icon" href="${cfg.brandLogoUrl}">`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitleSku}${brandName} – Store</title>
${faviconTag}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"></script>
<script>
(function () {
  var WORLD = ${JSON.stringify(cfg.domain)};
  var COOKIE = 'vegvisr_world_auth_v1';
  var TS_KEY = 'vegvisr_world_auth_ts_' + WORLD;
  function domainAttr() {
    var h = (location.hostname || '').toLowerCase();
    var suffix = '.' + WORLD.toLowerCase();
    return (h === WORLD.toLowerCase() || h.slice(-suffix.length) === suffix) ? '; Domain=' + suffix : '';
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
  } else if (!c) {
    var initU = readLocal();
    if (initU && initU.email && (initU.token || initU.emailVerificationToken)) {
      writeCookie({ email: initU.email, role: initU.role || null, token: initU.token || initU.emailVerificationToken });
    }
  }
  var lastKey = authKey(readLocal());
  window.__worldWriteSharedAuth = function (u) {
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
    --bg: ${bg};
    --surface: #ffffff;
    --ink: ${ink};
    --muted: #64748b;
    --line: #e2e8f0;
    --accent: ${accent};
    --accent-soft: rgba(59, 130, 246, 0.1);
    --vipps: #ff5b24;
    --ok: #15803d;
    --ok-bg: #dcfce7;
    --warn: #b45309;
    --warn-bg: #fef3c7;
    --radius: 14px;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: 'Inter', system-ui, -apple-system, sans-serif; font-size: 15.5px; line-height: 1.55; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  header { position: sticky; top: 0; z-index: 30; background: rgba(255,255,255,0.94); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
  .nav { max-width: 1120px; margin: 0 auto; padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
  .brand { display: flex; align-items: center; gap: 10px; color: var(--ink); font-weight: 700; font-size: 18px; }
  .brand:hover { text-decoration: none; }
  .brand img { width: 34px; height: 34px; border-radius: 8px; object-fit: cover; }
  .brand-dot { width: 34px; height: 34px; border-radius: 8px; background: var(--accent); color: #fff; display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 15px; }
  .nav-links { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; font-weight: 500; font-size: 14.5px; }
  .nav-links a { color: var(--ink); }
  .nav-links a.cta { background: var(--accent-soft); color: var(--accent); padding: 6px 13px; border-radius: 999px; font-weight: 600; }
  .cart-btn { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--accent); background: var(--accent); color: #fff; border-radius: 999px; padding: 6px 14px; font: inherit; font-weight: 600; font-size: 14px; cursor: pointer; }
  .cart-btn:hover { opacity: 0.92; }
  .cart-badge { background: #fff; color: var(--ink); border-radius: 999px; padding: 1px 7px; font-size: 12px; font-weight: 700; }
  .auth-nav { display: inline-flex; align-items: center; gap: 6px; }
  .auth-pill { display: inline-flex; align-items: center; gap: 8px; background: #f1f5f9; border: 1px solid var(--line); border-radius: 999px; padding: 4px 6px 4px 12px; font-size: 13px; color: var(--ink); }
  .auth-email { max-width: 175px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .auth-out-btn, .auth-in-btn { border: 1px solid var(--line); background: #fff; color: var(--ink); border-radius: 999px; padding: 5px 12px; font: 600 13px/1 inherit; cursor: pointer; }
  .auth-out-btn:hover, .auth-in-btn:hover { border-color: var(--accent); color: var(--accent); }
  .auth-modal-backdrop { position: fixed; inset: 0; z-index: 70; background: rgba(15,23,42,.48); display: flex; align-items: center; justify-content: center; padding: 16px; }
  .auth-modal { width: 100%; max-width: 400px; background: #fff; border: 1px solid var(--line); border-radius: 16px; padding: 24px; box-shadow: 0 20px 60px rgba(15,23,42,.22); }
  .auth-modal h2 { margin: 0 0 6px; font-size: 21px; }
  .auth-modal input[type="email"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 10px; font: inherit; font-size: 15px; margin: 12px 0; }
  main { max-width: 1120px; margin: 0 auto; padding: 28px 18px 68px; }
  .hero { margin-bottom: 24px; }
  .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); margin-bottom: 6px; }
  h1 { font-size: clamp(26px, 4vw, 38px); line-height: 1.15; margin: 0 0 8px; }
  .lead { color: var(--muted); max-width: 64ch; margin: 0; }
  .notice { border-radius: 12px; padding: 13px 16px; margin-bottom: 18px; border: 1px solid var(--line); background: #fff; color: var(--ink); }
  .notice.ok { border-color: #bbf7d0; background: var(--ok-bg); color: #14532d; }
  .notice.warn { border-color: #fde68a; background: var(--warn-bg); color: #78350f; }
  .notice.err { border-color: #fecaca; background: #fef2f2; color: #991b1b; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 20px 0 22px; }
  .search { flex: 1; min-width: 220px; padding: 10px 14px; border-radius: 999px; border: 1px solid var(--line); background: #fff; font: inherit; color: var(--ink); }
  .search:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill-btn { border: 1px solid var(--line); background: #fff; color: var(--ink); padding: 7px 14px; border-radius: 999px; font: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; }
  .pill-btn.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(255px, 1fr)); gap: 18px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; display: flex; flex-direction: column; justify-content: space-between; transition: transform .12s ease, box-shadow .12s ease; }
  .card:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(15,23,42,.07); }
  .card-img { width: 100%; aspect-ratio: 4/3; object-fit: cover; background: #f1f5f9; display: block; }
  .card-img-ph { width: 100%; aspect-ratio: 4/3; background: linear-gradient(135deg, #eef2ff 0%, #f1f5f9 100%); display: flex; align-items: center; justify-content: center; color: var(--accent); font-weight: 700; font-size: 18px; padding: 16px; text-align: center; }
  .card-body { padding: 15px 16px 16px; display: flex; flex-direction: column; gap: 8px; flex: 1; justify-content: space-between; }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .type-tag { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
  .sku { font-size: 11.5px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .card h2 { font-size: 18px; margin: 4px 0 0; line-height: 1.25; }
  .excerpt { font-size: 13.5px; color: var(--muted); margin: 4px 0 0; }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 10px; border-top: 1px solid #f1f5f9; flex-wrap: wrap; }
  .price { font-weight: 700; font-size: 16px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border-radius: 999px; padding: 9px 15px; font: inherit; font-weight: 600; font-size: 14px; cursor: pointer; border: 1px solid var(--line); background: #fff; color: var(--ink); text-decoration: none; }
  .btn:hover { background: #f8fafc; text-decoration: none; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { opacity: 0.92; background: var(--accent); }
  .btn.vipps { background: var(--vipps); border-color: var(--vipps); color: #fff; }
  .btn.vipps:hover { background: #e64b17; }
  .btn.sm { padding: 6px 12px; font-size: 13px; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .empty { background: #fff; border: 1px dashed var(--line); border-radius: var(--radius); padding: 36px 20px; text-align: center; color: var(--muted); }
  .hidden { display: none !important; }
  .detail-layout { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 24px; align-items: start; }
  @media (max-width: 820px) { .detail-layout { grid-template-columns: 1fr; } }
  .detail-card { background: #fff; border: 1px solid var(--line); border-radius: 16px; padding: 22px; }
  .hero-img { width: 100%; border-radius: 12px; object-fit: cover; max-height: 520px; display: block; background: #f1f5f9; }
  .thumbs { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .thumbs img { width: 70px; height: 70px; object-fit: cover; border-radius: 8px; border: 2px solid transparent; cursor: pointer; }
  .thumbs img.active { border-color: var(--accent); }
  .price-options { display: flex; flex-direction: column; gap: 8px; margin: 16px 0; }
  .price-opt { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 11px 14px; border: 1px solid var(--line); border-radius: 12px; cursor: pointer; }
  .price-opt.selected { border-color: var(--accent); background: var(--accent-soft); }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  .md-content { margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--line); }
  .md-content h2, .md-content h3 { margin: 16px 0 8px; }
  .md-content img { max-width: 100%; border-radius: 10px; }
  .drawer-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.48); z-index: 60; display: flex; justify-content: flex-end; }
  .drawer { background: #fff; width: min(420px, 100vw); height: 100%; display: flex; flex-direction: column; box-shadow: -8px 0 32px rgba(0,0,0,.18); }
  .drawer-head { padding: 16px 18px; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; align-items: center; }
  .drawer-head h2 { margin: 0; font-size: 20px; }
  .drawer-foot { padding: 16px 18px; border-top: 1px solid var(--line); background: #f8fafc; }
  .drawer-body { flex: 1; overflow-y: auto; padding: 14px 18px; }
  .cart-item { display: flex; gap: 12px; align-items: center; padding: 10px 0; border-bottom: 1px solid #f1f5f9; }
  .cart-item img { width: 52px; height: 52px; border-radius: 8px; object-fit: cover; flex-shrink: 0; background: #f1f5f9; }
  .cart-item-info { flex: 1; min-width: 0; }
  .cart-item-info strong { display: block; }
  .total-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; font-size: 17px; font-weight: 700; }
  footer { border-top: 1px solid var(--line); padding: 20px 16px; text-align: center; font-size: 13.5px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <nav class="nav" aria-label="Main navigation">
    <a class="brand" href="/">${logoHtml}<span>${brandName}</span></a>
    <div class="nav-links">
      <a href="/">Store</a>
      <a class="cta" href="${cfg.minsideOrigin}/">My Page</a>
      <a href="/admin" style="color:var(--muted);font-size:13.5px">Admin</a>
      <span id="auth-nav-slot" class="auth-nav"></span>
      <button id="open-cart-btn" class="cart-btn" type="button">Cart <span id="cart-count" class="cart-badge">0</span></button>
    </div>
  </nav>
</header>

<main>
  <div id="status-banner" class="notice hidden"></div>

  <!-- CATALOG VIEW -->
  <section id="view-catalog" class="hidden">
    <div class="hero">
      <div class="eyebrow">${brandName} · Store</div>
      <h1>${brandSlogan}</h1>
      <p class="lead">Purchased items are delivered directly to <a href="${cfg.minsideOrigin}/">My Page</a> after payment.</p>
    </div>
    <div class="controls">
      <input id="q" class="search" type="search" placeholder="Search products…">
      <div class="pills" id="type-pills" role="group" aria-label="Filter by category">
        <button class="pill-btn active" data-type="">All</button>
      </div>
    </div>
    <div id="catalog-grid" class="grid"></div>
  </section>

  <!-- PRODUCT DETAIL VIEW -->
  <section id="view-detail" class="hidden">
    <p style="margin:0 0 14px"><a href="/">← Back to store</a></p>
    <div id="detail-root">Loading product…</div>
  </section>
</main>

<!-- CART DRAWER -->
<div id="cart-drawer" class="drawer-backdrop hidden" role="dialog" aria-modal="true" aria-label="Cart">
  <div class="drawer">
    <div class="drawer-head">
      <h2>Cart</h2>
      <button id="close-cart-btn" class="btn sm" type="button">Close</button>
    </div>
    <div id="cart-items" class="drawer-body"></div>
    <div class="drawer-foot">
      <div class="total-row">
        <span>Total</span>
        <span id="cart-total">0 NOK</span>
      </div>
      <div style="margin-bottom:10px">
        <label for="cart-buyer-email" style="display:block;font-size:13px;color:var(--muted);margin-bottom:4px">Email for My Page access (required for Vipps)</label>
        <input id="cart-buyer-email" type="email" autocomplete="email" placeholder="name@email.com" style="width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:10px;font:inherit;font-size:14px">
      </div>
      <p id="cart-err" style="color:#b91c1c;font-size:13.5px;margin:0 0 8px" class="hidden"></p>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="cart-vipps-btn" class="btn vipps" style="width:100%" type="button">Pay with Vipps</button>
        <button id="cart-checkout-btn" class="btn primary" style="width:100%" type="button">Pay with Card (Stripe)</button>
      </div>
    </div>
  </div>
</div>

<footer>${brandName} · Questions? <a href="mailto:${cfg.contactEmail}">${cfg.contactEmail}</a></footer>

<!-- AUTH MODAL -->
<div id="auth-modal" class="auth-modal-backdrop hidden" role="dialog" aria-modal="true" aria-label="Sign in">
  <div class="auth-modal">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <h2>Sign in</h2>
      <button id="auth-modal-close" class="btn sm" type="button">Close</button>
    </div>
    <p class="lead" style="font-size:14.5px">Enter your email address to receive a secure sign-in link. One sign-in works across ${cfg.domain} and My Page.</p>
    <input id="auth-modal-email" type="email" autocomplete="email" placeholder="name@email.com">
    <div id="auth-modal-msg" class="notice hidden" style="margin:0 0 12px;font-size:14px"></div>
    <button id="auth-modal-send" class="btn primary" style="width:100%" type="button">Send sign-in link</button>
  </div>
</div>

<script>
(function () {
  var INITIAL_SKU = ${safeInitialSku};
  var VIPPS_API = ${JSON.stringify(cfg.vippsApiBase)};
  var WORLD = ${JSON.stringify(cfg.domain)};
  var MINSIDE = ${JSON.stringify(cfg.minsideOrigin)};
  var CONTACT_EMAIL = ${JSON.stringify(cfg.contactEmail)};
  var CART_KEY = 'vegvisr_cart_' + WORLD;
  var EMAIL_KEY = 'vegvisr_buyer_email_' + WORLD;
  var BILLING_LABELS = { once: 'one-time', monthly: '/ month', halfyear: '/ 6 months', yearly: '/ year' };
  var state = { type: '', q: '', products: [], typeLabels: {} };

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
    if (!pr) return 'Not priced';
    if (pr.amount_minor === 0) return 'Free';
    var amount = Math.round(pr.amount_minor / 100);
    var cur = String(pr.currency || 'NOK').toUpperCase();
    var suffix = pr.billing && pr.billing !== 'once' ? ' ' + (BILLING_LABELS[pr.billing] || pr.billing) : '';
    return amount + ' ' + cur + suffix;
  }

  function showBanner(html, kind) {
    var el = document.getElementById('status-banner');
    if (!el) return;
    el.className = 'notice ' + (kind || '');
    el.innerHTML = html;
    el.classList.remove('hidden');
  }

  // ---- Auth helpers ----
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
    try { return String(localStorage.getItem(EMAIL_KEY) || '').trim(); } catch (e) { return ''; }
  }

  function saveEmail(em) {
    try { if (em) localStorage.setItem(EMAIL_KEY, em); } catch (e) {}
  }

  var authRefreshDetail = null;

  function renderAuthNav() {
    var slot = document.getElementById('auth-nav-slot');
    if (!slot) return;
    var u = readAuthUser();
    if (u && u.email) {
      slot.innerHTML =
        '<span class="auth-pill" title="Signed-in account">' +
          '<span class="auth-email">' + esc(u.email) + '</span>' +
          '<button id="auth-logout-btn" class="auth-out-btn" type="button">Sign out</button>' +
        '</span>';
      var lo = document.getElementById('auth-logout-btn');
      if (lo) {
        lo.addEventListener('click', function () {
          try {
            localStorage.removeItem('vegvisr_user');
            localStorage.removeItem('user');
            localStorage.removeItem('userStore');
            localStorage.removeItem(EMAIL_KEY);
          } catch (e) {}
          window.__VEGVISR_USER = null;
          if (typeof window.__worldWriteSharedAuth === 'function') window.__worldWriteSharedAuth(null);
          try { window.dispatchEvent(new Event('vegvisr-auth-changed')); } catch (e) {}
        });
      }
    } else {
      slot.innerHTML = '<button id="auth-login-open-btn" class="auth-in-btn" type="button">Sign in</button>';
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
      msg.textContent = 'Please enter a valid email address.';
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Sending link…';
    msg.className = 'notice hidden';
    try {
      var r = await fetch('https://cookie.vegvisr.org/login/magic/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, redirectUrl: location.href })
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok || !d.success) throw new Error(d.error || 'Could not send sign-in link.');
      saveEmail(email);
      msg.className = 'notice ok';
      msg.textContent = 'Sign-in link sent to ' + email + '. Check your inbox and click the link.';
    } catch (e) {
      msg.className = 'notice warn';
      msg.textContent = e.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send sign-in link';
    }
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
  function openCart() {
    var em = document.getElementById('cart-buyer-email');
    if (em && !em.value) em.value = getSavedEmail();
    document.getElementById('cart-drawer').classList.remove('hidden');
    renderCart();
  }
  function closeCart() {
    document.getElementById('cart-drawer').classList.add('hidden');
  }

  function renderCart() {
    var items = readCart();
    document.getElementById('cart-count').textContent = String(items.length);
    var body = document.getElementById('cart-items');
    var totalMinor = items.reduce(function (acc, it) { return acc + (Number(it.amount_minor) || 0); }, 0);
    var cur = String((items[0] && items[0].currency) || 'NOK').toUpperCase();
    document.getElementById('cart-total').textContent = Math.round(totalMinor / 100) + ' ' + cur;
    var checkoutBtn = document.getElementById('cart-checkout-btn');
    var vippsBtn = document.getElementById('cart-vipps-btn');
    checkoutBtn.disabled = items.length === 0;
    vippsBtn.disabled = items.length === 0;
    if (!items.length) {
      body.innerHTML = '<p class="lead">Your cart is empty.</p>';
      return;
    }
    body.innerHTML = items.map(function (it, idx) {
      return '<div class="cart-item">' +
        (it.cover_image ? '<img src="' + esc(it.cover_image) + '" alt="">' : '') +
        '<div class="cart-item-info">' +
          '<strong>' + esc(it.name) + '</strong>' +
          '<span class="sku">' + esc(it.sku) + ' · ' + esc(it.priceLabel) + '</span>' +
          '<div style="font-weight:700;margin-top:2px">' + Math.round((it.amount_minor || 0) / 100) + ' ' + esc(String(it.currency || 'NOK').toUpperCase()) + '</div>' +
        '</div>' +
        '<button class="btn sm" data-rm-cart="' + idx + '" type="button">Remove</button>' +
      '</div>';
    }).join('');
    body.querySelectorAll('[data-rm-cart]').forEach(function (b) {
      b.addEventListener('click', function () { removeFromCart(Number(b.getAttribute('data-rm-cart'))); });
    });
  }

  async function checkoutCartVipps() {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('cart-err');
    errEl.classList.add('hidden');
    var emailInput = document.getElementById('cart-buyer-email');
    var buyerEmail = String((emailInput && emailInput.value) || getSavedEmail() || '').trim().toLowerCase();
    if (!buyerEmail || buyerEmail.indexOf('@') === -1) {
      errEl.textContent = 'Enter your email address before paying with Vipps so access can be unlocked on My Page.';
      errEl.classList.remove('hidden');
      if (emailInput) emailInput.focus();
      return;
    }
    saveEmail(buyerEmail);
    var btn = document.getElementById('cart-vipps-btn');
    btn.disabled = true;
    btn.textContent = 'Starting Vipps…';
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
      if (!res.ok || !out.redirectUrl) throw new Error(out.error || 'Could not start Vipps checkout');
      location.href = out.redirectUrl;
    } catch (e) {
      errEl.textContent = e.message;
      errEl.classList.remove('hidden');
      btn.disabled = false;
      btn.textContent = 'Pay with Vipps';
    }
  }

  async function checkoutCartStripe() {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('cart-err');
    errEl.classList.add('hidden');
    var missing = items.filter(function (it) { return !it.stripe_price_id; });
    if (missing.length) {
      errEl.textContent = 'Missing Stripe price on: ' + missing.map(function (m) { return m.sku; }).join(', ');
      errEl.classList.remove('hidden');
      return;
    }
    var btn = document.getElementById('cart-checkout-btn');
    btn.disabled = true;
    btn.textContent = 'Starting checkout…';
    try {
      var buyerEmail = getSavedEmail();
      var res = await fetch(VIPPS_API + '/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: WORLD,
          customerEmail: buyerEmail || undefined,
          backUrl: location.origin + '/',
          items: items.map(function (it) {
            return { priceId: it.stripe_price_id, sku: it.sku, priceLabel: it.priceLabel, quantity: 1 };
          })
        })
      });
      var out = await res.json().catch(function () { return {}; });
      if (!res.ok || !out.url) throw new Error(out.error || 'Could not start Stripe Checkout');
      location.href = out.url;
    } catch (e) {
      errEl.textContent = e.message;
      errEl.classList.remove('hidden');
      btn.disabled = false;
      btn.textContent = 'Pay with Card (Stripe)';
    }
  }

  async function checkStripeReturn() {
    var sp = new URLSearchParams(location.search);
    var st = sp.get('stripe');
    var sessionId = sp.get('session_id');
    if (st === 'cancelled') {
      showBanner('Payment was cancelled. Your items are still in the cart.', 'warn');
      return;
    }
    if (st === 'success' && sessionId) {
      showBanner('Confirming payment and unlocking your access…', '');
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
            '<strong>Thank you for your purchase!</strong> Payment confirmed' +
            (skuList ? ' for <span class="sku">' + esc(skuList) + '</span>' : '') +
            (d.email ? ' (' + esc(d.email) + ')' : '') +
            (d.downloadUrl ? ' <a class="btn primary sm" style="margin-left:8px" href="' + esc(d.downloadUrl) + '" target="_blank" rel="noopener">Download PDF</a>' : '') +
            ' <a class="btn primary sm" style="margin-left:8px" href="' + esc(MINSIDE) + '/">Go to My Page →</a>',
            'ok'
          );
          try { history.replaceState(null, '', location.pathname); } catch (_) {}
        } else {
          showBanner('Payment received, but could not be confirmed automatically (' + esc(d.error || d.paymentStatus || 'unknown') + '). Contact <a href="mailto:' + esc(CONTACT_EMAIL) + '">' + esc(CONTACT_EMAIL) + '</a> if needed.', 'warn');
        }
      } catch (e) {
        showBanner('Could not reach payment verification: ' + esc(e.message), 'warn');
      }
    }
  }

  async function loadSkuTypes() {
    try {
      var res = await fetch('/public/sku-types');
      var data = await res.json();
      var types = data.sku_types || [];
      var pills = document.getElementById('type-pills');
      types.forEach(function (t) { state.typeLabels[t.code] = t.label; });
      pills.innerHTML = '<button class="pill-btn active" data-type="">All</button>' +
        types.map(function (t) {
          return '<button class="pill-btn" data-type="' + esc(t.code) + '">' + esc(t.label) + '</button>';
        }).join('');
    } catch (_) {}
  }

  async function loadCatalog() {
    document.getElementById('view-catalog').classList.remove('hidden');
    document.getElementById('view-detail').classList.add('hidden');
    var qs = new URLSearchParams();
    if (state.type) qs.set('type', state.type);
    if (state.q) qs.set('q', state.q);
    var grid = document.getElementById('catalog-grid');
    grid.innerHTML = '<div class="notice" style="grid-column:1/-1">Loading products…</div>';
    try {
      var r = await fetch('/public/catalog' + (qs.toString() ? '?' + qs.toString() : ''));
      var d = await r.json();
      state.products = d.products || [];
      if (!state.products.length) {
        grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><strong>No active products found' +
          (state.q || state.type ? ' for the selected filter.' : ' yet.') +
          '</strong><p style="margin:6px 0 0">Define SKU types and activate products in <a href="/admin">Store Admin</a> or via VEGR.AI Chat.</p></div>';
        return;
      }
      grid.innerHTML = state.products.map(function (p, idx) {
        var firstPrice = (p.prices || [])[0];
        var canCart = firstPrice && firstPrice.amount_minor > 0;
        return '<article class="card">' +
          '<a href="/p/' + encodeURIComponent(p.sku) + '">' +
            (p.cover_image
              ? '<img class="card-img" src="' + esc(p.cover_image) + '" alt="' + esc(p.name) + '" loading="lazy">'
              : '<div class="card-img-ph">' + esc(p.name) + '</div>') +
          '</a>' +
          '<div class="card-body">' +
            '<div>' +
              '<div class="card-top"><span class="type-tag">' + esc(state.typeLabels[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
              '<h2><a href="/p/' + encodeURIComponent(p.sku) + '" style="color:var(--ink)">' + esc(p.name) + '</a></h2>' +
              (p.course_count > 0
                ? '<div style="margin:6px 0 2px;font-size:12.5px;font-weight:700;color:var(--accent)">' + p.course_count + (p.course_count === 1 ? ' course' : ' courses') + (p.total_lessons > 0 ? ' · ' + p.total_lessons + ' steps' : '') + '</div>'
                : '') +
              (p.excerpt ? '<p class="excerpt">' + esc(p.excerpt) + '</p>' : (p.family ? '<p class="excerpt">' + esc(p.family) + '</p>' : '')) +
            '</div>' +
            '<div class="card-foot">' +
              '<span class="price">' + esc(fmtPrice(firstPrice)) + '</span>' +
              '<div style="display:flex;gap:6px">' +
                (canCart ? '<button class="btn primary sm" data-add-cart="' + idx + '" type="button">+ Cart</button>' : '') +
                '<a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '">View</a>' +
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
      grid.innerHTML = '<div class="notice warn" style="grid-column:1/-1">Could not load catalog: ' + esc(e.message) + '</div>';
    }
  }

  async function loadDetail(sku) {
    document.getElementById('view-catalog').classList.add('hidden');
    document.getElementById('view-detail').classList.remove('hidden');
    var root = document.getElementById('detail-root');
    try {
      var r = await fetch('/public/products/' + encodeURIComponent(sku));
      var d = await r.json();
      if (!r.ok || !d.product) {
        root.innerHTML = '<div class="detail-card"><h1>Product not found</h1><p class="lead">Item <code>' + esc(sku) + '</code> is not active for sale or does not exist.</p></div>';
        return;
      }
      var p = d.product;
      var prices = p.prices || [];
      var images = p.images || (p.cover_image ? [p.cover_image] : []);
      var sections = p.sections || [];
      var courses = Array.isArray(p.courses) ? p.courses : [];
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
              '<span><strong>You already own this product</strong> (' + esc(authUser.email) + ')</span>' +
              '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
                (ownedItem.has_pdf && ownedItem.download_url
                  ? '<a class="btn primary sm" href="' + esc(ownedItem.download_url) + '" target="_blank" rel="noopener">Download PDF</a>'
                  : '') +
                '<a class="btn sm" href="' + esc(MINSIDE) + '/">Open on My Page →</a>' +
              '</div>' +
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
          : '<div class="detail-card"><div class="card-img-ph" style="border-radius:12px">' + esc(p.name) + '</div></div>';

        var infoCol = '<div class="detail-card">' +
          '<div class="card-top"><span class="type-tag">' + esc(state.typeLabels[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
          '<h1 style="margin-top:8px">' + esc(p.name) + '</h1>' +
          (p.family ? '<p class="lead">' + esc(p.family) + '</p>' : '') +
          ownedBox +
          (prices.length
            ? '<div class="price-options">' + prices.map(function (pr, idx) {
                return '<label class="price-opt' + (idx === selectedIdx ? ' selected' : '') + '">' +
                  '<span><input type="radio" name="price" value="' + idx + '"' + (idx === selectedIdx ? ' checked' : '') + ' style="margin-right:8px"><strong>' + esc(pr.label) + '</strong></span>' +
                  '<span class="price">' + esc(fmtPrice(pr)) + '</span>' +
                '</label>';
              }).join('') + '</div>'
            : '<p class="lead" style="margin-top:14px">No active price set for this item yet.</p>') +
          (isPaid
            ? '<div style="margin:14px 0 6px;max-width:380px">' +
                '<label for="buyer-email" style="display:block;font-size:13px;color:var(--muted);margin-bottom:4px">Email for My Page access (required for Vipps)</label>' +
                '<input id="buyer-email" type="email" autocomplete="email" value="' + esc(getSavedEmail()) + '" placeholder="name@email.com" style="width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font:inherit;font-size:14.5px">' +
              '</div>'
            : '') +
          '<div class="actions">' +
            (isFree
              ? '<a class="btn primary" href="' + esc(MINSIDE) + '/">Free – open on My Page</a>'
              : isPaid
                ? '<button id="btn-add-cart-detail" class="btn primary" type="button">Add to cart</button>' +
                  '<button id="btn-vipps" class="btn vipps" type="button">Pay ' + esc(fmtPrice(sel)) + ' with Vipps</button>' +
                  (canStripe
                    ? '<button id="btn-stripe" class="btn" type="button">Pay with Card (Stripe)</button>'
                    : '')
                : '<button class="btn" type="button" disabled>Not priced yet</button>') +
          '</div>' +
          '<p id="checkout-err" style="color:#b91c1c;margin-top:10px" class="hidden"></p>' +
          (sections.length
            ? '<div class="md-content">' + sections.map(function (s) {
                return (s.label ? '<h3>' + esc(s.label) + '</h3>' : '') + renderMd(s.info);
              }).join('') + '</div>'
            : '') +
        '</div>';

        var programCoursesSection = courses.length
          ? '<section id="program-courses-box" style="margin-top:28px;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:22px 24px">' +
              '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px">' +
                '<h2 style="font-size:22px;margin:0">Included courses in this program</h2>' +
                '<span class="sku" style="font-size:13px">' + courses.length + (courses.length === 1 ? ' course' : ' courses') +
                  (function () {
                    var tot = courses.reduce(function (s, c) { return s + (Number(c.lessons) || 0); }, 0);
                    return tot > 0 ? ' · ' + tot + ' steps total' : '';
                  })() +
                '</span>' +
              '</div>' +
              '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px">' +
                courses.map(function (c, cIdx) {
                  return '<article style="background:var(--surface-soft);border:1px solid var(--line);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:6px">' +
                    '<div class="card-top"><span class="type-tag">Course ' + (cIdx + 1) + (c.section ? ' · ' + esc(c.section) : '') + '</span><span class="sku">' + esc(c.sku) + '</span></div>' +
                    '<h3 style="margin:2px 0;font-size:17px"><a href="/p/' + encodeURIComponent(c.sku) + '" style="color:var(--ink)">' + esc(c.name) + '</a></h3>' +
                    (c.excerpt ? '<p class="excerpt" style="margin:0">' + esc(c.excerpt) + '</p>' : '') +
                    '<div style="margin-top:auto;padding-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;color:var(--muted)">' +
                      '<span>' + (c.lessons > 0 ? c.lessons + ' steps' : 'Course') + (c.level ? ' · ' + esc(c.level) : '') + '</span>' +
                      '<a href="/p/' + encodeURIComponent(c.sku) + '" style="font-weight:700">Details →</a>' +
                    '</div>' +
                  '</article>';
                }).join('') +
              '</div>' +
            '</section>'
          : '';

        var recSection = recommended.length
          ? '<section style="margin-top:34px">' +
              '<h2 style="font-size:22px;margin:0 0 14px">Recommended products</h2>' +
              '<div class="grid">' +
                recommended.map(function (rc, rIdx) {
                  var rpr = (rc.prices || [])[0];
                  var rPaid = rpr && rpr.amount_minor > 0;
                  return '<article class="card">' +
                    '<a href="/p/' + encodeURIComponent(rc.sku) + '">' +
                      (rc.cover_image
                        ? '<img class="card-img" src="' + esc(rc.cover_image) + '" alt="' + esc(rc.name) + '" loading="lazy">'
                        : '<div class="card-img-ph">' + esc(rc.name) + '</div>') +
                    '</a>' +
                    '<div class="card-body">' +
                      '<div><div class="card-top"><span class="type-tag">' + esc(state.typeLabels[rc.type] || rc.type) + '</span><span class="sku">' + esc(rc.sku) + '</span></div>' +
                      '<h2><a href="/p/' + encodeURIComponent(rc.sku) + '" style="color:var(--ink)">' + esc(rc.name) + '</a></h2></div>' +
                      '<div class="card-foot"><span class="price">' + esc(fmtPrice(rpr)) + '</span>' +
                      '<div style="display:flex;gap:6px">' +
                        (rPaid ? '<button class="btn primary sm" data-add-rec="' + rIdx + '" type="button">+ Cart</button>' : '') +
                        '<a class="btn sm" href="/p/' + encodeURIComponent(rc.sku) + '">View</a>' +
                      '</div></div>' +
                    '</div>' +
                  '</article>';
                }).join('') +
              '</div>' +
            '</section>'
          : '';

        root.innerHTML = '<div class="detail-layout">' + mediaCol + infoCol + '</div>' + programCoursesSection + recSection;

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
              errEl.textContent = 'Enter your email address before paying with Vipps so access can be unlocked on My Page.';
              errEl.classList.remove('hidden');
              if (emailEl) emailEl.focus();
              return;
            }
            saveEmail(buyerEmail);
            btnVipps.disabled = true;
            btnVipps.textContent = 'Starting Vipps…';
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
              if (!res.ok || !out.redirectUrl) throw new Error(out.error || 'Could not start Vipps checkout');
              location.href = out.redirectUrl;
            } catch (e) {
              errEl.textContent = e.message;
              errEl.classList.remove('hidden');
              btnVipps.disabled = false;
              btnVipps.textContent = 'Pay ' + fmtPrice(sel) + ' with Vipps';
            }
          });
        }

        var btnStripe = document.getElementById('btn-stripe');
        if (btnStripe && sel) {
          btnStripe.addEventListener('click', async function () {
            btnStripe.disabled = true;
            btnStripe.textContent = 'Starting checkout…';
            var errEl = document.getElementById('checkout-err');
            errEl.classList.add('hidden');
            try {
              var emailEl = document.getElementById('buyer-email');
              var buyerEmail = String((emailEl && emailEl.value) || getSavedEmail() || '').trim().toLowerCase();
              if (buyerEmail && buyerEmail.indexOf('@') !== -1) saveEmail(buyerEmail);
              var res = await fetch(VIPPS_API + '/stripe/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  priceId: sel.stripe_price_id,
                  sku: p.sku,
                  priceLabel: sel.label,
                  worldId: WORLD,
                  customerEmail: buyerEmail || undefined,
                  backUrl: location.origin + '/p/' + encodeURIComponent(p.sku)
                })
              });
              var out = await res.json().catch(function () { return {}; });
              if (!res.ok || !out.url) throw new Error(out.error || 'Could not start Stripe Checkout');
              location.href = out.url;
            } catch (e) {
              errEl.textContent = e.message;
              errEl.classList.remove('hidden');
              btnStripe.disabled = false;
              btnStripe.textContent = 'Pay with Card (Stripe)';
            }
          });
        }
      }
      render();
    } catch (e) {
      root.innerHTML = '<div class="detail-card"><h1>Error</h1><p>' + esc(e.message) + '</p></div>';
    }
  }

  document.getElementById('open-cart-btn').addEventListener('click', openCart);
  document.getElementById('close-cart-btn').addEventListener('click', closeCart);
  document.getElementById('cart-drawer').addEventListener('click', function (e) { if (e.target === this) closeCart(); });
  document.getElementById('cart-vipps-btn').addEventListener('click', checkoutCartVipps);
  document.getElementById('cart-checkout-btn').addEventListener('click', checkoutCartStripe);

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
  loadSkuTypes().then(function () {
    if (INITIAL_SKU) loadDetail(INITIAL_SKU);
    else loadCatalog();
  });
})();
</script>
</body>
</html>`;
}
