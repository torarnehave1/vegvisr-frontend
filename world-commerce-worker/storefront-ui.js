// Clean, domain-neutral blank storefront UI for any Vegvisr World commerce store.
// Dynamically loads product categories/types from GET /public/sku-types and products from GET /public/catalog.
export function renderStorefrontHtml(initialSku, cfg) {
  const safeInitialSku = initialSku ? JSON.stringify(String(initialSku)) : 'null';
  const brandName = cfg.brandName || cfg.domain;
  const brandSlogan = cfg.brandSlogan || 'Digital Store';
  const accent = cfg.brandAccent || '#3b82f6';
  const ink = cfg.brandInk || '#1e293b';
  const bg = cfg.brandBg || '#f8fafc';
  const logoHtml = cfg.brandLogoUrl
    ? `<img src="${cfg.brandLogoUrl}" alt="${brandName}">`
    : `<span class="brand-dot">${brandName.slice(0, 1).toUpperCase()}</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${brandName} – Store</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js"></script>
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
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: 'Inter', system-ui, -apple-system, sans-serif; font-size: 15.5px; line-height: 1.55; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  header { position: sticky; top: 0; z-index: 30; background: rgba(255,255,255,0.92); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
  .nav { max-width: 1120px; margin: 0 auto; padding: 12px 18px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
  .brand { display: flex; align-items: center; gap: 10px; color: var(--ink); font-weight: 700; font-size: 18px; }
  .brand:hover { text-decoration: none; }
  .brand img { width: 32px; height: 32px; border-radius: 8px; object-fit: cover; }
  .brand-dot { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); color: #fff; display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 15px; }
  .nav-links { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-weight: 500; font-size: 14.5px; }
  .nav-links a { color: var(--ink); }
  .cart-btn { display: inline-flex; align-items: center; gap: 7px; border: 1px solid var(--line); background: #fff; color: var(--ink); border-radius: 999px; padding: 6px 13px; font: inherit; font-weight: 600; cursor: pointer; }
  .cart-badge { background: var(--accent); color: #fff; border-radius: 999px; padding: 1px 7px; font-size: 12px; }
  main { max-width: 1120px; margin: 0 auto; padding: 28px 18px 64px; }
  .hero { margin-bottom: 24px; }
  .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); margin-bottom: 6px; }
  h1 { font-size: clamp(26px, 4vw, 38px); line-height: 1.15; margin: 0 0 8px; }
  .lead { color: var(--muted); max-width: 64ch; margin: 0; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 20px 0 22px; }
  .search { flex: 1; min-width: 220px; padding: 10px 14px; border-radius: 10px; border: 1px solid var(--line); background: #fff; font: inherit; color: var(--ink); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill-btn { border: 1px solid var(--line); background: #fff; color: var(--ink); padding: 7px 13px; border-radius: 999px; font: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; }
  .pill-btn.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(255px, 1fr)); gap: 18px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; display: flex; flex-direction: column; }
  .card-img { width: 100%; aspect-ratio: 4/3; object-fit: cover; background: #f1f5f9; display: block; }
  .card-img-ph { width: 100%; aspect-ratio: 4/3; background: linear-gradient(135deg, #eef2ff 0%, #f1f5f9 100%); display: flex; align-items: center; justify-content: center; color: var(--accent); font-weight: 700; font-size: 18px; padding: 16px; text-align: center; }
  .card-body { padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 8px; flex: 1; justify-content: space-between; }
  .card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .type-tag { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); }
  .sku { font-size: 11.5px; color: var(--muted); font-family: ui-monospace, monospace; }
  .card h2 { font-size: 18px; margin: 4px 0 0; line-height: 1.25; }
  .excerpt { font-size: 13.5px; color: var(--muted); margin: 4px 0 0; }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
  .price { font-weight: 700; font-size: 15.5px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border-radius: 9px; padding: 9px 14px; font: inherit; font-weight: 600; cursor: pointer; border: 1px solid var(--line); background: #fff; color: var(--ink); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.vipps { background: var(--vipps); border-color: var(--vipps); color: #fff; }
  .btn.sm { padding: 6px 11px; font-size: 13px; }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .notice { border-radius: 12px; padding: 12px 15px; margin-bottom: 18px; border: 1px solid #bbf7d0; background: #f0fdf4; color: #166534; }
  .notice.err { border-color: #fecaca; background: #fef2f2; color: #991b1b; }
  .empty { background: #fff; border: 1px dashed var(--line); border-radius: 14px; padding: 36px 20px; text-align: center; color: var(--muted); }
  .hidden { display: none !important; }
  .detail-layout { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); gap: 24px; align-items: start; }
  @media (max-width: 820px) { .detail-layout { grid-template-columns: 1fr; } }
  .detail-card { background: #fff; border: 1px solid var(--line); border-radius: 16px; padding: 22px; }
  .hero-img { width: 100%; border-radius: 12px; object-fit: cover; max-height: 480px; display: block; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  .md-content { margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--line); }
  .drawer-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,.45); z-index: 60; display: flex; justify-content: flex-end; }
  .drawer { background: #fff; width: min(400px, 100vw); height: 100%; display: flex; flex-direction: column; }
  .drawer-head, .drawer-foot { padding: 16px 18px; border-bottom: 1px solid var(--line); }
  .drawer-foot { border-bottom: 0; border-top: 1px solid var(--line); }
  .drawer-body { flex: 1; overflow-y: auto; padding: 14px 18px; }
  .cart-item { display: flex; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #f1f5f9; }
  footer { border-top: 1px solid var(--line); padding: 20px 16px; text-align: center; font-size: 13.5px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <nav class="nav" aria-label="Main navigation">
    <a class="brand" href="/">${logoHtml}<span>${brandName}</span></a>
    <div class="nav-links">
      <a href="/">Store</a>
      <a href="${cfg.minsideOrigin}/">My Page</a>
      <a href="/admin" style="color:var(--muted)">Admin</a>
      <button id="open-cart-btn" class="cart-btn" type="button">Cart <span id="cart-count" class="cart-badge">0</span></button>
    </div>
  </nav>
</header>

<main>
  <div id="status-banner" class="notice hidden"></div>

  <section id="view-catalog" class="hidden">
    <div class="hero">
      <div class="eyebrow">${brandName}</div>
      <h1>${brandSlogan}</h1>
      <p class="lead">Purchased items are delivered directly to <a href="${cfg.minsideOrigin}/">My Page</a>.</p>
    </div>
    <div class="controls">
      <input id="q" class="search" type="search" placeholder="Search products…">
      <div class="pills" id="type-pills" role="group" aria-label="Filter by category">
        <button class="pill-btn active" data-type="">All</button>
      </div>
    </div>
    <div id="catalog-grid" class="grid"></div>
  </section>

  <section id="view-detail" class="hidden">
    <p style="margin:0 0 14px"><a href="/">← Back to store</a></p>
    <div id="detail-root">Loading…</div>
  </section>
</main>

<div id="cart-drawer" class="drawer-backdrop hidden" role="dialog" aria-modal="true" aria-label="Cart">
  <div class="drawer">
    <div class="drawer-head" style="display:flex;justify-content:space-between;align-items:center">
      <strong>Cart</strong>
      <button id="close-cart-btn" class="btn sm" type="button">Close</button>
    </div>
    <div id="cart-items" class="drawer-body"></div>
    <div class="drawer-foot">
      <div style="display:flex;justify-content:space-between;font-weight:700;font-size:17px;margin-bottom:12px">
        <span>Total</span><span id="cart-total">0 NOK</span>
      </div>
      <p id="cart-err" style="color:#b91c1c;font-size:13px;margin:0 0 8px" class="hidden"></p>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="cart-vipps-btn" class="btn vipps" type="button">Pay with Vipps</button>
        <button id="cart-stripe-btn" class="btn primary" type="button">Pay with Card (Stripe)</button>
      </div>
    </div>
  </div>
</div>

<footer>${brandName} · <a href="mailto:${cfg.contactEmail}">${cfg.contactEmail}</a></footer>

<script>
(function () {
  var INITIAL_SKU = ${safeInitialSku};
  var VIPPS_API = ${JSON.stringify(cfg.vippsApiBase)};
  var WORLD = ${JSON.stringify(cfg.domain)};
  var MINSIDE = ${JSON.stringify(cfg.minsideOrigin)};
  var CART_KEY = 'vegvisr_cart_' + WORLD;
  var state = { type: '', q: '', products: [], typeLabels: {} };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function renderMd(md) {
    return window.marked && window.DOMPurify ? DOMPurify.sanitize(marked.parse(String(md || ''))) : '<p>' + esc(md) + '</p>';
  }
  function fmtPrice(pr) {
    if (!pr) return '–';
    if (pr.amount_minor === 0) return 'Free';
    return Math.round(pr.amount_minor / 100) + ' ' + String(pr.currency || 'NOK').toUpperCase();
  }
  function getCart() { try { return JSON.parse(localStorage.getItem(CART_KEY) || '[]'); } catch (_) { return []; } }
  function saveCart(c) { localStorage.setItem(CART_KEY, JSON.stringify(c)); renderCart(); }
  function addToCart(item) {
    var c = getCart();
    if (!c.some(function (x) { return x.sku === item.sku && x.priceLabel === item.priceLabel; })) {
      c.push(item); saveCart(c);
    }
    document.getElementById('cart-drawer').classList.remove('hidden');
  }
  function renderCart() {
    var c = getCart();
    document.getElementById('cart-count').textContent = String(c.length);
    var listEl = document.getElementById('cart-items');
    var total = 0;
    if (!c.length) {
      listEl.innerHTML = '<p style="color:var(--muted)">Your cart is empty.</p>';
      document.getElementById('cart-total').textContent = '0 NOK';
      return;
    }
    listEl.innerHTML = c.map(function (it, idx) {
      total += it.amount_minor || 0;
      return '<div class="cart-item"><div><strong>' + esc(it.name) + '</strong><div style="font-size:13px;color:var(--muted)">' + esc(fmtPrice(it)) + '</div></div>' +
        '<button class="btn sm" data-rm="' + idx + '" type="button">Remove</button></div>';
    }).join('');
    document.getElementById('cart-total').textContent = Math.round(total / 100) + ' NOK';
    listEl.querySelectorAll('[data-rm]').forEach(function (b) {
      b.addEventListener('click', function () {
        var next = getCart(); next.splice(Number(b.getAttribute('data-rm')), 1); saveCart(next);
      });
    });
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
    var res = await fetch('/public/catalog?' + qs);
    var data = await res.json();
    state.products = data.products || [];
    var grid = document.getElementById('catalog-grid');
    if (!state.products.length) {
      grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><strong>No products published yet.</strong><p style="margin:6px 0 0">Define your SKU types and add your first product in <a href="/admin">Admin</a> or via VEGR.AI Chat.</p></div>';
      return;
    }
    grid.innerHTML = state.products.map(function (p, idx) {
      var pr = (p.prices || [])[0];
      return '<article class="card">' +
        '<a href="/p/' + encodeURIComponent(p.sku) + '">' +
          (p.cover_image ? '<img class="card-img" src="' + esc(p.cover_image) + '" alt="' + esc(p.name) + '" loading="lazy">' : '<div class="card-img-ph">' + esc(p.name) + '</div>') +
        '</a>' +
        '<div class="card-body"><div>' +
          '<div class="card-top"><span class="type-tag">' + esc(state.typeLabels[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
          '<h2><a href="/p/' + encodeURIComponent(p.sku) + '" style="color:var(--ink)">' + esc(p.name) + '</a></h2>' +
          (p.excerpt ? '<p class="excerpt">' + esc(p.excerpt) + '</p>' : '') +
        '</div><div class="card-foot"><span class="price">' + esc(fmtPrice(pr)) + '</span>' +
          '<div style="display:flex;gap:6px">' +
            (pr && pr.amount_minor > 0 ? '<button class="btn primary sm" data-add="' + idx + '" type="button">+ Cart</button>' : '') +
            '<a class="btn sm" href="/p/' + encodeURIComponent(p.sku) + '">View</a>' +
          '</div></div></div></article>';
    }).join('');
    grid.querySelectorAll('[data-add]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = state.products[Number(b.getAttribute('data-add'))];
        var pr = (p.prices || [])[0];
        if (!pr) return;
        addToCart({ sku: p.sku, name: p.name, priceLabel: pr.label, amount_minor: pr.amount_minor, currency: pr.currency, stripe_price_id: pr.stripe_price_id });
      });
    });
  }

  async function loadDetail(sku) {
    document.getElementById('view-catalog').classList.add('hidden');
    document.getElementById('view-detail').classList.remove('hidden');
    var root = document.getElementById('detail-root');
    var res = await fetch('/public/products/' + encodeURIComponent(sku));
    var data = await res.json();
    if (!res.ok || !data.product) { root.innerHTML = '<div class="detail-card"><h1>Product not found</h1></div>'; return; }
    var p = data.product;
    var pr = (p.prices || [])[0];
    root.innerHTML = '<div class="detail-layout">' +
      '<div class="detail-card">' + (p.cover_image ? '<img class="hero-img" src="' + esc(p.cover_image) + '" alt="' + esc(p.name) + '">' : '<div class="card-img-ph">' + esc(p.name) + '</div>') + '</div>' +
      '<div class="detail-card">' +
        '<div class="card-top"><span class="type-tag">' + esc(state.typeLabels[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
        '<h1 style="margin-top:8px">' + esc(p.name) + '</h1>' +
        '<p class="price" style="font-size:20px">' + esc(fmtPrice(pr)) + '</p>' +
        '<div class="actions">' +
          (pr && pr.amount_minor > 0 ? '<button id="btn-add" class="btn primary" type="button">Add to cart</button>' : '') +
          (pr && pr.amount_minor > 0 ? '<button id="btn-vipps" class="btn vipps" type="button">Pay with Vipps</button>' : '') +
          (pr && pr.stripe_price_id ? '<button id="btn-stripe" class="btn" type="button">Pay with Card (Stripe)</button>' : '') +
        '</div>' +
        ((p.sections || []).length ? '<div class="md-content">' + p.sections.map(function (s) { return (s.label ? '<h3>' + esc(s.label) + '</h3>' : '') + renderMd(s.info); }).join('') + '</div>' : '') +
      '</div></div>';

    var btnAdd = document.getElementById('btn-add');
    if (btnAdd && pr) btnAdd.addEventListener('click', function () {
      addToCart({ sku: p.sku, name: p.name, priceLabel: pr.label, amount_minor: pr.amount_minor, currency: pr.currency, stripe_price_id: pr.stripe_price_id });
    });
    var btnVipps = document.getElementById('btn-vipps');
    if (btnVipps && pr) btnVipps.addEventListener('click', async function () {
      var r = await fetch(VIPPS_API + '/commerce-checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: WORLD, backUrl: location.href, items: [{ sku: p.sku, priceLabel: pr.label }] })
      });
      var out = await r.json().catch(function () { return {}; });
      if (out.redirectUrl) location.href = out.redirectUrl;
    });
    var btnStripe = document.getElementById('btn-stripe');
    if (btnStripe && pr && pr.stripe_price_id) btnStripe.addEventListener('click', async function () {
      var r = await fetch(VIPPS_API + '/stripe/checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: WORLD, backUrl: location.href, priceId: pr.stripe_price_id, sku: p.sku, priceLabel: pr.label })
      });
      var out = await r.json().catch(function () { return {}; });
      if (out.url) location.href = out.url;
    });
  }

  document.getElementById('open-cart-btn').addEventListener('click', function () { document.getElementById('cart-drawer').classList.remove('hidden'); });
  document.getElementById('close-cart-btn').addEventListener('click', function () { document.getElementById('cart-drawer').classList.add('hidden'); });
  document.getElementById('type-pills').addEventListener('click', function (e) {
    var b = e.target.closest('[data-type]');
    if (!b) return;
    document.querySelectorAll('.pill-btn').forEach(function (x) { x.classList.remove('active'); });
    b.classList.add('active');
    state.type = b.getAttribute('data-type') || '';
    loadCatalog();
  });
  document.getElementById('q').addEventListener('input', function (e) { state.q = e.target.value.trim(); loadCatalog(); });
  document.getElementById('cart-vipps-btn').addEventListener('click', async function () {
    var c = getCart(); if (!c.length) return;
    var r = await fetch(VIPPS_API + '/commerce-checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: WORLD, backUrl: location.origin + '/', items: c.map(function (i) { return { sku: i.sku, priceLabel: i.priceLabel }; }) })
    });
    var out = await r.json().catch(function () { return {}; });
    if (out.redirectUrl) location.href = out.redirectUrl;
  });
  document.getElementById('cart-stripe-btn').addEventListener('click', async function () {
    var c = getCart().filter(function (i) { return i.stripe_price_id; }); if (!c.length) return;
    var r = await fetch(VIPPS_API + '/stripe/checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: WORLD, backUrl: location.origin + '/', items: c.map(function (i) { return { priceId: i.stripe_price_id, sku: i.sku, priceLabel: i.priceLabel, quantity: 1 }; }) })
    });
    var out = await r.json().catch(function () { return {}; });
    if (out.url) location.href = out.url;
  });

  function showBanner(html, kind) {
    var el = document.getElementById('status-banner');
    if (!el) return;
    el.className = 'notice' + (kind ? ' ' + kind : '');
    el.innerHTML = html;
    el.classList.remove('hidden');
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
            'Payment confirmed' + (skuList ? ' for <strong>' + esc(skuList) + '</strong>' : '') +
            '. Your access is now unlocked! <a class="btn primary sm" style="margin-left:10px" href="' + esc(MINSIDE) + '/">Go to My Page →</a>',
            'ok'
          );
          try { history.replaceState(null, '', location.pathname); } catch (_) {}
        } else {
          showBanner('Could not confirm payment yet: ' + esc(d.error || 'please refresh in a moment.'), 'warn');
        }
      } catch (e) {
        showBanner('Error confirming payment: ' + esc(e.message), 'warn');
      }
    }
  }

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
