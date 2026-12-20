// Embeddable commerce context script served at https://commerce.<world>/embed.js
// Drop into any Vegvisr graph html-node landing page:
//   <world-buy sku="VEG-PRD-0001" show-recommended></world-buy>
//   <script src="https://commerce.vegr.ai/embed.js" defer></script>

export function renderEmbedJs(cfg) {
  const commerce = JSON.stringify(cfg.commerceOrigin || `https://commerce.${cfg.domain}`);
  const minside = JSON.stringify(cfg.minsideOrigin || `https://minside.${cfg.domain}`);
  const vippsApi = JSON.stringify(cfg.vippsApiBase || 'https://api.vegvisr.org/vipps');
  const world = JSON.stringify(cfg.domain || 'example.org');
  const accent = String(cfg.brandAccent || '#3b82f6').replace(/[^#a-zA-Z0-9(),.% -]/g, '') || '#3b82f6';

  return `(function () {
  if (window.__VEGVISR_COMMERCE_LOADED__) return;
  window.__VEGVISR_COMMERCE_LOADED__ = true;

  var COMMERCE = ${commerce};
  var MINSIDE = ${minside};
  var VIPPS_API = ${vippsApi};
  var WORLD = ${world};
  var ACCENT = ${JSON.stringify(accent)};
  var CART_KEY = 'vegvisr_cart_' + WORLD;
  var EMAIL_KEY = 'vegvisr_buyer_email_' + WORLD;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function fmtPrice(minor, currency) {
    if (minor === 0) return 'Free';
    return Math.round(Number(minor || 0) / 100) + ' ' + String(currency || 'NOK').toUpperCase();
  }
  function getSavedEmail() {
    try {
      var u = JSON.parse(localStorage.getItem('vegvisr_user') || 'null');
      if (u && u.email) return String(u.email).trim();
    } catch (_) {}
    try { return String(localStorage.getItem(EMAIL_KEY) || '').trim(); } catch (_) { return ''; }
  }
  function saveEmail(em) {
    try { if (em) localStorage.setItem(EMAIL_KEY, em); } catch (_) {}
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

  var style = document.createElement('style');
  style.textContent =
    '.wc-buy-box{font-family:Inter,system-ui,-apple-system,sans-serif;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:18px;color:#1e293b;max-width:560px}' +
    '.wc-buy-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:12px}' +
    '.wc-buy-title{font-size:20px;font-weight:700;margin:0}' +
    '.wc-buy-price{font-size:20px;font-weight:700;color:' + ACCENT + '}' +
    '.wc-buy-actions{display:flex;flex-wrap:wrap;gap:8px}' +
    '.wc-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:10px 16px;border-radius:999px;border:1px solid #e2e8f0;background:#fff;color:#1e293b;font:600 14px/1 Inter,system-ui,sans-serif;cursor:pointer;text-decoration:none}' +
    '.wc-btn.primary{background:' + ACCENT + ';border-color:' + ACCENT + ';color:#fff}' +
    '.wc-btn.vipps{background:#ff5b24;border-color:#ff5b24;color:#fff}' +
    '.wc-btn:disabled{opacity:.55;cursor:not-allowed}' +
    '.wc-email{width:100%;padding:9px 11px;border:1px solid #cbd5e1;border-radius:10px;font:inherit;font-size:14px;box-sizing:border-box;margin:6px 0 10px}' +
    '.wc-rec{margin-top:16px;padding-top:14px;border-top:1px solid #f1f5f9}' +
    '.wc-rec-h{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#64748b;margin:0 0 10px}' +
    '.wc-rec-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px}' +
    '.wc-rec-card{border:1px solid #e2e8f0;border-radius:12px;padding:10px;background:#f8fafc;display:flex;flex-direction:column;gap:6px}' +
    '.wc-rec-card img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:8px}' +
    '.wc-cart-fab{position:fixed;right:18px;bottom:18px;z-index:9990;background:' + ACCENT + ';color:#fff;border:0;border-radius:999px;padding:12px 18px;font:700 15px/1 Inter,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.22);cursor:pointer;display:flex;align-items:center;gap:8px}' +
    '.wc-cart-fab span{background:#fff;color:#1e293b;border-radius:999px;padding:2px 8px;font-size:12px}' +
    '.wc-drawer-bg{position:fixed;inset:0;background:rgba(15,23,42,.5);z-index:9995;display:flex;justify-content:flex-end}' +
    '.wc-drawer-bg.hidden,.wc-cart-fab.hidden{display:none!important}' +
    '.wc-drawer{background:#fff;width:min(400px,100vw);height:100%;display:flex;flex-direction:column;font-family:Inter,system-ui,sans-serif;color:#1e293b}' +
    '.wc-drawer-hd{padding:16px;border-bottom:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center}' +
    '.wc-drawer-bd{flex:1;overflow-y:auto;padding:14px 16px}' +
    '.wc-drawer-ft{padding:16px;border-top:1px solid #e2e8f0;background:#f8fafc}' +
    '.wc-citem{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #f1f5f9}';
  document.head.appendChild(style);

  var fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'wc-cart-fab hidden';
  fab.innerHTML = 'Cart <span id="wc-fab-cnt">0</span>';
  var drawerBg = document.createElement('div');
  drawerBg.className = 'wc-drawer-bg hidden';
  drawerBg.innerHTML =
    '<div class="wc-drawer">' +
      '<div class="wc-drawer-hd"><strong style="font-size:18px">Cart</strong><button id="wc-dr-close" class="wc-btn" style="padding:6px 12px" type="button">Close</button></div>' +
      '<div id="wc-dr-items" class="wc-drawer-bd"></div>' +
      '<div class="wc-drawer-ft">' +
        '<div style="display:flex;justify-content:space-between;font-weight:700;font-size:17px;margin-bottom:10px"><span>Total</span><span id="wc-dr-total">0 NOK</span></div>' +
        '<label for="wc-dr-email" style="display:block;font-size:12.5px;color:#64748b">Email for My Page access (required for Vipps)</label>' +
        '<input id="wc-dr-email" class="wc-email" type="email" autocomplete="email" placeholder="name@email.com">' +
        '<p id="wc-dr-err" style="color:#b91c1c;font-size:13px;margin:0 0 8px;display:none"></p>' +
        '<div style="display:flex;flex-direction:column;gap:8px">' +
          '<button id="wc-dr-vipps" class="wc-btn vipps" style="width:100%" type="button">Pay with Vipps</button>' +
          '<button id="wc-dr-stripe" class="wc-btn primary" style="width:100%" type="button">Pay with Card (Stripe)</button>' +
          '<a href="' + COMMERCE + '/" style="text-align:center;font-size:13px;color:#64748b;margin-top:4px">Visit full store →</a>' +
        '</div>' +
      '</div>' +
    '</div>';

  function ensureShell() {
    if (!fab.parentNode && document.body) {
      document.body.appendChild(fab);
      document.body.appendChild(drawerBg);
      fab.addEventListener('click', openDrawer);
      drawerBg.addEventListener('click', function (e) { if (e.target === drawerBg) closeDrawer(); });
      document.getElementById('wc-dr-close').addEventListener('click', closeDrawer);
      document.getElementById('wc-dr-vipps').addEventListener('click', function () { startCheckout('vipps'); });
      document.getElementById('wc-dr-stripe').addEventListener('click', function () { startCheckout('stripe'); });
    }
  }
  function openDrawer() {
    ensureShell();
    var em = document.getElementById('wc-dr-email');
    if (em && !em.value) em.value = getSavedEmail();
    drawerBg.classList.remove('hidden');
    renderFloatingCart();
  }
  function closeDrawer() { drawerBg.classList.add('hidden'); }

  function renderFloatingCart() {
    ensureShell();
    var items = readCart();
    fab.classList.toggle('hidden', items.length === 0);
    var cnt = document.getElementById('wc-fab-cnt');
    if (cnt) cnt.textContent = String(items.length);
    var body = document.getElementById('wc-dr-items');
    if (!body) return;
    var total = items.reduce(function (a, b) { return a + (Number(b.amount_minor) || 0); }, 0);
    document.getElementById('wc-dr-total').textContent = fmtPrice(total, (items[0] && items[0].currency) || 'NOK');
    body.innerHTML = items.length
      ? items.map(function (it, idx) {
          return '<div class="wc-citem"><div><strong>' + esc(it.name) + '</strong><div style="font-size:12px;color:#64748b">' + esc(it.sku) + ' · ' + fmtPrice(it.amount_minor, it.currency) + '</div></div><button class="wc-btn" style="padding:5px 10px;font-size:12px" data-wc-rm="' + idx + '" type="button">Remove</button></div>';
        }).join('')
      : '<p style="color:#64748b">Your cart is empty.</p>';
    body.querySelectorAll('[data-wc-rm]').forEach(function (b) {
      b.addEventListener('click', function () {
        var list = readCart();
        list.splice(Number(b.getAttribute('data-wc-rm')), 1);
        saveCart(list);
      });
    });
  }

  async function startCheckout(provider) {
    var items = readCart();
    if (!items.length) return;
    var errEl = document.getElementById('wc-dr-err');
    errEl.style.display = 'none';
    try {
      if (provider === 'vipps') {
        var emInput = document.getElementById('wc-dr-email');
        var buyerEmail = String((emInput && emInput.value) || getSavedEmail() || '').trim().toLowerCase();
        if (!buyerEmail || buyerEmail.indexOf('@') === -1) {
          throw new Error('Please enter your email address before paying with Vipps so access can be unlocked on My Page.');
        }
        saveEmail(buyerEmail);
        var vr = await fetch(VIPPS_API + '/commerce-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            worldId: WORLD,
            buyerEmail: buyerEmail,
            backUrl: location.href,
            items: items.map(function (it) { return { sku: it.sku, priceLabel: it.priceLabel }; })
          })
        });
        var vd = await vr.json().catch(function () { return {}; });
        if (!vr.ok || !vd.redirectUrl) throw new Error(vd.error || 'Vipps checkout failed');
        location.href = vd.redirectUrl;
      } else {
        var missing = items.filter(function (it) { return !it.stripe_price_id; });
        if (missing.length) throw new Error('Missing Stripe price on: ' + missing.map(function (m) { return m.sku; }).join(', '));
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
        if (!sr.ok || !sd.url) throw new Error(sd.error || 'Stripe checkout failed');
        location.href = sd.url;
      }
    } catch (e) {
      errEl.textContent = e.message;
      errEl.style.display = 'block';
    }
  }

  async function mountBox(el, sku, showRec) {
    el.innerHTML = '<div class="wc-buy-box">Loading product…</div>';
    try {
      var r = await fetch(COMMERCE + '/public/products/' + encodeURIComponent(sku));
      var d = await r.json();
      if (!r.ok || !d.product) { el.innerHTML = '<div class="wc-buy-box">Product ' + esc(sku) + ' is not active.</div>'; return; }
      var p = d.product;
      var pr = (p.prices || [])[0];
      var recs = showRec ? (p.recommended || []) : [];
      el.innerHTML =
        '<div class="wc-buy-box">' +
          '<div class="wc-buy-head"><p class="wc-buy-title">' + esc(p.name) + '</p><span class="wc-buy-price">' + (pr ? fmtPrice(pr.amount_minor, pr.currency) : '') + '</span></div>' +
          (pr && pr.amount_minor > 0
            ? '<input class="wc-email" data-act="email" type="email" autocomplete="email" value="' + esc(getSavedEmail()) + '" placeholder="Email for My Page access (required for Vipps)">'
            : '') +
          '<p data-act="err" style="color:#b91c1c;font-size:13px;margin:0 0 8px;display:none"></p>' +
          '<div class="wc-buy-actions">' +
            (pr && pr.amount_minor > 0
              ? '<button class="wc-btn primary" data-act="cart" type="button">Add to cart</button>' +
                '<button class="wc-btn vipps" data-act="vipps" type="button">Pay with Vipps</button>' +
                (pr.stripe_price_id ? '<button class="wc-btn" data-act="stripe" type="button">Pay with Card</button>' : '')
              : '<a class="wc-btn primary" href="' + MINSIDE + '/">Open on My Page</a>') +
          '</div>' +
          (recs.length
            ? '<div class="wc-rec"><p class="wc-rec-h">Recommended products</p><div class="wc-rec-grid">' +
                recs.map(function (rc, idx) {
                  var rpr = (rc.prices || [])[0];
                  return '<div class="wc-rec-card">' +
                    (rc.cover_image ? '<img src="' + esc(rc.cover_image) + '" alt="' + esc(rc.name) + '">' : '') +
                    '<a href="' + COMMERCE + '/p/' + encodeURIComponent(rc.sku) + '" style="font-weight:700;color:#1e293b;text-decoration:none">' + esc(rc.name) + '</a>' +
                    '<div style="display:flex;justify-content:space-between;align-items:center;gap:4px"><span style="font-weight:700">' + (rpr ? fmtPrice(rpr.amount_minor, rpr.currency) : '') + '</span>' +
                    (rpr && rpr.amount_minor > 0 ? '<button class="wc-btn primary" style="padding:5px 10px;font-size:12px" data-rec-idx="' + idx + '" type="button">+ Cart</button>' : '') + '</div>' +
                  '</div>';
                }).join('') +
              '</div></div>'
            : '') +
        '</div>';

      var errBox = el.querySelector('[data-act="err"]');
      var emailBox = el.querySelector('[data-act="email"]');
      var cartBtn = el.querySelector('[data-act="cart"]');
      if (cartBtn && pr) cartBtn.addEventListener('click', function () {
        addToCart({ sku: p.sku, name: p.name, priceLabel: pr.label, amount_minor: pr.amount_minor, currency: pr.currency, stripe_price_id: pr.stripe_price_id, cover_image: p.cover_image || null });
      });
      var vippsBtn = el.querySelector('[data-act="vipps"]');
      if (vippsBtn && pr) vippsBtn.addEventListener('click', async function () {
        if (errBox) errBox.style.display = 'none';
        var buyerEmail = String((emailBox && emailBox.value) || getSavedEmail() || '').trim().toLowerCase();
        if (!buyerEmail || buyerEmail.indexOf('@') === -1) {
          if (errBox) { errBox.textContent = 'Please enter your email address before paying with Vipps.'; errBox.style.display = 'block'; }
          if (emailBox) emailBox.focus();
          return;
        }
        saveEmail(buyerEmail);
        vippsBtn.disabled = true;
        var res = await fetch(VIPPS_API + '/commerce-checkout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: WORLD, buyerEmail: buyerEmail, backUrl: location.href, items: [{ sku: p.sku, priceLabel: pr.label }] })
        });
        var out = await res.json().catch(function () { return {}; });
        if (out.redirectUrl) location.href = out.redirectUrl;
        else {
          vippsBtn.disabled = false;
          if (errBox) { errBox.textContent = out.error || 'Vipps checkout failed'; errBox.style.display = 'block'; }
        }
      });
      var stripeBtn = el.querySelector('[data-act="stripe"]');
      if (stripeBtn && pr) stripeBtn.addEventListener('click', async function () {
        if (errBox) errBox.style.display = 'none';
        stripeBtn.disabled = true;
        var res = await fetch(VIPPS_API + '/stripe/checkout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: WORLD, backUrl: location.href, priceId: pr.stripe_price_id, sku: p.sku, priceLabel: pr.label })
        });
        var out = await res.json().catch(function () { return {}; });
        if (out.url) location.href = out.url;
        else {
          stripeBtn.disabled = false;
          if (errBox) { errBox.textContent = out.error || 'Stripe checkout failed'; errBox.style.display = 'block'; }
        }
      });
      el.querySelectorAll('[data-rec-idx]').forEach(function (rb) {
        rb.addEventListener('click', function () {
          var rc = recs[Number(rb.getAttribute('data-rec-idx'))];
          var rpr = (rc.prices || [])[0];
          if (rpr) addToCart({ sku: rc.sku, name: rc.name, priceLabel: rpr.label, amount_minor: rpr.amount_minor, currency: rpr.currency, stripe_price_id: rpr.stripe_price_id, cover_image: rc.cover_image || null });
        });
      });
    } catch (_) {
      el.innerHTML = '<div class="wc-buy-box">Could not load buy widget.</div>';
    }
  }

  function scan() {
    renderFloatingCart();
    document.querySelectorAll('world-buy[sku], [data-world-buy]').forEach(function (el) {
      if (el.__wcMounted) return;
      el.__wcMounted = true;
      var sku = el.getAttribute('sku') || el.getAttribute('data-world-buy');
      var showRec = el.hasAttribute('show-recommended') || el.getAttribute('data-show-recommended') === 'true';
      mountBox(el, sku, showRec);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
})();`;
}
