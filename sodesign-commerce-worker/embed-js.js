// Embeddable commerce context script served at https://commerce.sodesign.no/embed.js
// Drop into any Vegvisr graph html-node landing page:
//   <sodesign-buy sku="SOD-OPP-0001" show-recommended></sodesign-buy>
//   <script src="https://commerce.sodesign.no/embed.js" defer></script>

export const EMBED_JS = `(function () {
  if (window.__SODESIGN_COMMERCE_LOADED__) return;
  window.__SODESIGN_COMMERCE_LOADED__ = true;

  var COMMERCE = 'https://commerce.sodesign.no';
  var VIPPS_API = 'https://api.vegvisr.org/vipps';
  var WORLD = 'sodesign.no';
  var CART_KEY = 'sodesign_cart_v1';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function fmtKr(minor) {
    if (minor === 0) return 'Gratis';
    return (Number(minor || 0) / 100).toFixed(0) + ' kr';
  }
  function readCart() {
    try { return JSON.parse(localStorage.getItem(CART_KEY) || '[]'); } catch (_) { return []; }
  }
  function saveCart(items) {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
    renderFloatingCart();
  }
  function addToCart(item) {
    var items = readCart();
    if (!items.some(function (x) { return x.sku === item.sku && x.priceLabel === item.priceLabel; })) {
      items.push(item);
    }
    saveCart(items);
    openDrawer();
  }

  // Inject scoped styles once
  var style = document.createElement('style');
  style.textContent =
    '.sod-buy-box{font-family:"Alegreya Sans",system-ui,-apple-system,sans-serif;background:#fff;border:1px solid #e7ddd8;border-radius:16px;padding:18px;color:#2b3445;max-width:560px}' +
    '.sod-buy-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:12px}' +
    '.sod-buy-title{font-family:"Alegreya",Georgia,serif;font-size:22px;font-weight:700;margin:0}' +
    '.sod-buy-price{font-family:"Alegreya",Georgia,serif;font-size:22px;font-weight:700;color:#a3386b}' +
    '.sod-buy-actions{display:flex;flex-wrap:wrap;gap:8px}' +
    '.sod-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:10px 16px;border-radius:999px;border:1px solid #e7ddd8;background:#fff;color:#2b3445;font:700 14px/1 "Alegreya Sans",system-ui,sans-serif;cursor:pointer;text-decoration:none}' +
    '.sod-btn.primary{background:#a3386b;border-color:#a3386b;color:#fff}' +
    '.sod-btn.vipps{background:#ff5b24;border-color:#ff5b24;color:#fff}' +
    '.sod-btn:disabled{opacity:.55;cursor:not-allowed}' +
    '.sod-rec{margin-top:16px;padding-top:14px;border-top:1px solid #f1ece9}' +
    '.sod-rec-h{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#64748b;margin:0 0 10px}' +
    '.sod-rec-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px}' +
    '.sod-rec-card{border:1px solid #e7ddd8;border-radius:12px;padding:10px;background:#fdfbfa;display:flex;flex-direction:column;gap:6px}' +
    '.sod-rec-card img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:8px}' +
    '.sod-cart-fab{position:fixed;right:18px;bottom:18px;z-index:9990;background:#a3386b;color:#fff;border:0;border-radius:999px;padding:12px 18px;font:700 15px/1 "Alegreya Sans",system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.22);cursor:pointer;display:flex;align-items:center;gap:8px}' +
    '.sod-cart-fab span{background:#fff;color:#852b56;border-radius:999px;padding:2px 8px;font-size:12px}' +
    '.sod-drawer-bg{position:fixed;inset:0;background:rgba(15,23,42,.5);z-index:9995;display:flex;justify-content:flex-end}' +
    '.sod-drawer-bg.hidden,.sod-cart-fab.hidden{display:none!important}' +
    '.sod-drawer{background:#fff;width:min(400px,100vw);height:100%;display:flex;flex-direction:column;font-family:"Alegreya Sans",system-ui,sans-serif;color:#2b3445}' +
    '.sod-drawer-hd{padding:16px;border-bottom:1px solid #e7ddd8;display:flex;justify-content:space-between;align-items:center}' +
    '.sod-drawer-bd{flex:1;overflow-y:auto;padding:14px 16px}' +
    '.sod-drawer-ft{padding:16px;border-top:1px solid #e7ddd8;background:#fdfbfa}' +
    '.sod-citem{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #f1ece9}';
  document.head.appendChild(style);

  // Floating cart pill + drawer
  var fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'sod-cart-fab hidden';
  fab.innerHTML = 'Handlekurv <span id="sod-fab-cnt">0</span>';
  var drawerBg = document.createElement('div');
  drawerBg.className = 'sod-drawer-bg hidden';
  drawerBg.innerHTML =
    '<div class="sod-drawer">' +
      '<div class="sod-drawer-hd"><strong style="font-size:20px">Handlekurv</strong><button id="sod-dr-close" class="sod-btn" style="padding:6px 12px" type="button">Lukk</button></div>' +
      '<div id="sod-dr-items" class="sod-drawer-bd"></div>' +
      '<div class="sod-drawer-ft">' +
        '<div style="display:flex;justify-content:space-between;font-weight:700;font-size:18px;margin-bottom:10px"><span>Totalt</span><span id="sod-dr-total">0 kr</span></div>' +
        '<p id="sod-dr-err" style="color:#b91c1c;font-size:13px;margin:0 0 8px;display:none"></p>' +
        '<div style="display:flex;flex-direction:column;gap:8px">' +
          '<button id="sod-dr-vipps" class="sod-btn vipps" style="width:100%" type="button">Betal med Vipps</button>' +
          '<button id="sod-dr-stripe" class="sod-btn primary" style="width:100%" type="button">Betal med kort (Stripe)</button>' +
          '<a href="' + COMMERCE + '/" style="text-align:center;font-size:13px;color:#64748b;margin-top:4px">Se hele nettbutikken →</a>' +
        '</div>' +
      '</div>' +
    '</div>';

  function ensureShell() {
    if (!fab.parentNode && document.body) {
      document.body.appendChild(fab);
      document.body.appendChild(drawerBg);
      fab.addEventListener('click', openDrawer);
      drawerBg.addEventListener('click', function (e) { if (e.target === drawerBg) closeDrawer(); });
      document.getElementById('sod-dr-close').addEventListener('click', closeDrawer);
      document.getElementById('sod-dr-vipps').addEventListener('click', function () { startCheckout('vipps'); });
      document.getElementById('sod-dr-stripe').addEventListener('click', function () { startCheckout('stripe'); });
    }
  }
  function openDrawer() { ensureShell(); drawerBg.classList.remove('hidden'); renderFloatingCart(); }
  function closeDrawer() { drawerBg.classList.add('hidden'); }

  function renderFloatingCart() {
    ensureShell();
    var items = readCart();
    fab.classList.toggle('hidden', items.length === 0);
    var cnt = document.getElementById('sod-fab-cnt');
    if (cnt) cnt.textContent = String(items.length);
    var body = document.getElementById('sod-dr-items');
    if (!body) return;
    var total = items.reduce(function (a, b) { return a + (Number(b.amount_minor) || 0); }, 0);
    document.getElementById('sod-dr-total').textContent = fmtKr(total);
    body.innerHTML = items.length
      ? items.map(function (it, idx) {
          return '<div class="sod-citem"><div><strong>' + esc(it.name) + '</strong><div style="font-size:12px;color:#64748b">' + esc(it.sku) + ' · ' + fmtKr(it.amount_minor) + '</div></div><button class="sod-btn" style="padding:5px 10px;font-size:12px" data-sod-rm="' + idx + '" type="button">Fjern</button></div>';
        }).join('')
      : '<p style="color:#64748b">Handlekurven er tom.</p>';
    body.querySelectorAll('[data-sod-rm]').forEach(function (b) {
      b.addEventListener('click', function () {
        var list = readCart();
        list.splice(Number(b.getAttribute('data-sod-rm')), 1);
        saveCart(list);
      });
    });
  }

  async function startCheckout(provider) {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('sod-dr-err');
    errEl.style.display = 'none';
    try {
      if (provider === 'vipps') {
        var vr = await fetch(VIPPS_API + '/commerce-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worldId: WORLD,
            backUrl: location.href,
            items: items.map(function (it) { return { sku: it.sku, priceLabel: it.priceLabel }; })
          })
        });
        var vd = await vr.json().catch(function () { return {}; });
        if (!vr.ok || !vd.redirectUrl) throw new Error(vd.error || 'Vipps-betaling feilet');
        location.href = vd.redirectUrl;
      } else {
        var missing = items.filter(function (it) { return !it.stripe_price_id; });
        if (missing.length) throw new Error('Mangler Stripe-pris på: ' + missing.map(function (m) { return m.sku; }).join(', '));
        var sr = await fetch(VIPPS_API + '/stripe/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worldId: WORLD,
            backUrl: location.href,
            items: items.map(function (it) { return { priceId: it.stripe_price_id, sku: it.sku, priceLabel: it.priceLabel, quantity: 1 }; })
          })
        });
        var sd = await sr.json().catch(function () { return {}; });
        if (!sr.ok || !sd.url) throw new Error(sd.error || 'Stripe-betaling feilet');
        location.href = sd.url;
      }
    } catch (e) {
      errEl.textContent = e.message;
      errEl.style.display = 'block';
    }
  }

  async function mountBox(el, sku, showRec) {
    el.innerHTML = '<div class="sod-buy-box">Laster produkt…</div>';
    try {
      var r = await fetch(COMMERCE + '/public/products/' + encodeURIComponent(sku));
      var d = await r.json();
      if (!r.ok || !d.product) { el.innerHTML = '<div class="sod-buy-box">Produktet ' + esc(sku) + ' er ikke aktivt.</div>'; return; }
      var p = d.product;
      var pr = (p.prices || [])[0];
      var recs = showRec ? (p.recommended || []) : [];
      el.innerHTML =
        '<div class="sod-buy-box">' +
          '<div class="sod-buy-head"><p class="sod-buy-title">' + esc(p.name) + '</p><span class="sod-buy-price">' + (pr ? fmtKr(pr.amount_minor) : '') + '</span></div>' +
          '<div class="sod-buy-actions">' +
            (pr && pr.amount_minor > 0
              ? '<button class="sod-btn primary" data-act="cart" type="button">Legg i handlekurv</button>' +
                '<button class="sod-btn vipps" data-act="vipps" type="button">Betal med Vipps</button>' +
                (pr.stripe_price_id ? '<button class="sod-btn" data-act="stripe" type="button">Betal med kort</button>' : '')
              : '<a class="sod-btn primary" href="https://minside.sodesign.no/">Åpne på Min side</a>') +
          '</div>' +
          (recs.length
            ? '<div class="sod-rec"><p class="sod-rec-h">Andre anbefalte produkter</p><div class="sod-rec-grid">' +
                recs.map(function (rc, idx) {
                  var rpr = (rc.prices || [])[0];
                  return '<div class="sod-rec-card">' +
                    (rc.cover_image ? '<img src="' + esc(rc.cover_image) + '" alt="' + esc(rc.name) + '">' : '') +
                    '<a href="' + COMMERCE + '/p/' + encodeURIComponent(rc.sku) + '" style="font-weight:700;color:#2b3445;text-decoration:none">' + esc(rc.name) + '</a>' +
                    '<div style="display:flex;justify-content:space-between;align-items:center;gap:4px"><span style="font-weight:700">' + (rpr ? fmtKr(rpr.amount_minor) : '') + '</span>' +
                    (rpr && rpr.amount_minor > 0 ? '<button class="sod-btn primary" style="padding:5px 10px;font-size:12px" data-rec-idx="' + idx + '" type="button">+ Kurv</button>' : '') + '</div>' +
                  '</div>';
                }).join('') +
              '</div></div>'
            : '') +
        '</div>';

      var cartBtn = el.querySelector('[data-act="cart"]');
      if (cartBtn && pr) cartBtn.addEventListener('click', function () {
        addToCart({ sku: p.sku, name: p.name, priceLabel: pr.label, amount_minor: pr.amount_minor, currency: pr.currency, stripe_price_id: pr.stripe_price_id, cover_image: p.cover_image || null });
      });
      var vippsBtn = el.querySelector('[data-act="vipps"]');
      if (vippsBtn && pr) vippsBtn.addEventListener('click', async function () {
        vippsBtn.disabled = true;
        var res = await fetch(VIPPS_API + '/commerce-checkout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: WORLD, backUrl: location.href, items: [{ sku: p.sku, priceLabel: pr.label }] })
        });
        var out = await res.json().catch(function () { return {}; });
        if (out.redirectUrl) location.href = out.redirectUrl; else vippsBtn.disabled = false;
      });
      var stripeBtn = el.querySelector('[data-act="stripe"]');
      if (stripeBtn && pr) stripeBtn.addEventListener('click', async function () {
        stripeBtn.disabled = true;
        var res = await fetch(VIPPS_API + '/stripe/checkout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: WORLD, backUrl: location.href, priceId: pr.stripe_price_id, sku: p.sku, priceLabel: pr.label })
        });
        var out = await res.json().catch(function () { return {}; });
        if (out.url) location.href = out.url; else stripeBtn.disabled = false;
      });
      el.querySelectorAll('[data-rec-idx]').forEach(function (rb) {
        rb.addEventListener('click', function () {
          var rc = recs[Number(rb.getAttribute('data-rec-idx'))];
          var rpr = (rc.prices || [])[0];
          if (rpr) addToCart({ sku: rc.sku, name: rc.name, priceLabel: rpr.label, amount_minor: rpr.amount_minor, currency: rpr.currency, stripe_price_id: rpr.stripe_price_id, cover_image: rc.cover_image || null });
        });
      });
    } catch (_) {
      el.innerHTML = '<div class="sod-buy-box">Kunne ikke laste kjøpsmodul.</div>';
    }
  }

  function scan() {
    renderFloatingCart();
    document.querySelectorAll('sodesign-buy[sku], [data-sodesign-buy]').forEach(function (el) {
      if (el.__sodMounted) return;
      el.__sodMounted = true;
      var sku = el.getAttribute('sku') || el.getAttribute('data-sodesign-buy');
      var showRec = el.hasAttribute('show-recommended') || el.getAttribute('data-show-recommended') === 'true';
      mountBox(el, sku, showRec);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
})();`;
