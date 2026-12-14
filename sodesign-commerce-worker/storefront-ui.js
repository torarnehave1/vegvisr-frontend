// Responsive live storefront for sodesign-commerce-worker
// Served at GET / (catalog) and GET /p/:sku (product detail).
// Reads GET /public/catalog and GET /public/products/:sku, starts Stripe Checkout via
// POST https://api.vegvisr.org/vipps/stripe/checkout, and verifies/fulfills returns via
// POST https://api.vegvisr.org/vipps/stripe/verify.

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
  .nav-links { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; font-size: 15px; font-weight: 500; }
  .nav-links a { color: var(--ink); }
  .nav-links a.cta {
    background: var(--accent-soft);
    color: var(--accent-dark);
    padding: 6px 14px;
    border-radius: 999px;
    font-weight: 700;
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
    grid-template-columns: repeat(auto-fill, minmax(255px, 1fr));
    gap: 16px;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 18px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 12px;
    transition: transform .12s ease, box-shadow .12s ease;
  }
  .card:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(43,52,69,.07); }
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
  .family { font-size: 13.5px; color: var(--muted); margin: 0; }
  .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 10px; border-top: 1px solid #f3ece8; }
  .price { font-family: 'Alegreya', Georgia, serif; font-size: 20px; font-weight: 700; }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    border: 1px solid var(--line);
    background: #fff;
    color: var(--ink);
    padding: 10px 18px;
    border-radius: 999px;
    font: 700 15px/1 'Alegreya Sans', sans-serif;
    cursor: pointer;
    text-decoration: none;
  }
  .btn:hover { background: #f8fafc; text-decoration: none; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { background: var(--accent-dark); }
  .btn:disabled { opacity: .55; cursor: not-allowed; }

  /* Product detail */
  .detail-card {
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 24px;
    max-width: 720px;
  }
  .price-options { display: flex; flex-direction: column; gap: 8px; margin: 18px 0; }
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
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }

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
      <a class="cta" href="https://minside.sodesign.no/">Min side</a>
      <a href="/admin" style="color:var(--muted);font-size:13.5px">Admin</a>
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
    <div id="detail-root" class="detail-card">Laster produkt…</div>
  </section>
</main>

<footer>
  Stine Oksvold Design · Spørsmål? <a href="mailto:post@sodesign.no">post@sodesign.no</a>
</footer>

<script>
(function () {
  var INITIAL_SKU = ${safeInitialSku};
  var VIPPS_API = 'https://api.vegvisr.org/vipps';
  var WORLD = 'sodesign.no';
  var TYPE_LABELS = { OPP: 'Oppskrift', HEF: 'Hefte', KUR: 'Kurs', SAM: 'Samstrikk', MED: 'Medlemskap', GRA: 'Gratis' };
  var BILLING_LABELS = { once: 'engangskjøp', monthly: 'per mnd', halfyear: 'per halvår', yearly: 'per år' };

  var state = { type: '', q: '', products: [] };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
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

  async function checkStripeReturn() {
    var sp = new URLSearchParams(location.search);
    var st = sp.get('stripe');
    var sessionId = sp.get('session_id');
    if (st === 'cancelled') {
      showBanner('Betalingen ble avbrutt. Du kan prøve igjen når du vil.', 'warn');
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
          showBanner(
            '<strong>Takk for kjøpet!</strong> Betaling bekreftet' +
            (d.sku ? ' for <span class="sku">' + esc(d.sku) + '</span>' : '') +
            (d.email ? ' (' + esc(d.email) + ')' : '') +
            '. <a href="https://minside.sodesign.no/" style="font-weight:700;margin-left:6px">Gå til Min side →</a>',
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
      grid.innerHTML = state.products.map(function (p) {
        var firstPrice = (p.prices || [])[0];
        return '<article class="card">' +
          '<div>' +
            '<div class="card-top"><span class="type-tag">' + esc(TYPE_LABELS[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
            '<h2><a href="/p/' + encodeURIComponent(p.sku) + '" style="color:var(--ink)">' + esc(p.name) + '</a></h2>' +
            (p.family ? '<p class="family">' + esc(p.family) + '</p>' : '') +
          '</div>' +
          '<div class="card-foot">' +
            '<span class="price">' + esc(fmtPrice(firstPrice)) + '</span>' +
            '<a class="btn primary" href="/p/' + encodeURIComponent(p.sku) + '">Se produkt</a>' +
          '</div>' +
        '</article>';
      }).join('');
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
        root.innerHTML = '<h1>Produktet ble ikke funnet</h1><p class="lead">Varen <code>' + esc(sku) + '</code> er enten ikke aktivert for salg ennå eller finnes ikke.</p>';
        return;
      }
      var p = d.product;
      var prices = p.prices || [];
      var selectedIdx = 0;

      function render() {
        var sel = prices[selectedIdx] || null;
        var isFree = sel && sel.amount_minor === 0;
        var canStripe = sel && sel.stripe_price_id && !isFree;
        root.innerHTML =
          '<div class="card-top"><span class="type-tag">' + esc(TYPE_LABELS[p.type] || p.type) + '</span><span class="sku">' + esc(p.sku) + '</span></div>' +
          '<h1 style="margin-top:8px">' + esc(p.name) + '</h1>' +
          (p.family ? '<p class="lead">Serie: ' + esc(p.family) + '</p>' : '') +
          (prices.length
            ? '<div class="price-options">' + prices.map(function (pr, idx) {
                return '<label class="price-opt' + (idx === selectedIdx ? ' selected' : '') + '">' +
                  '<span><input type="radio" name="price" value="' + idx + '"' + (idx === selectedIdx ? ' checked' : '') + ' style="margin-right:8px"><strong>' + esc(pr.label) + '</strong></span>' +
                  '<span class="price">' + esc(fmtPrice(pr)) + '</span>' +
                '</label>';
              }).join('') + '</div>'
            : '<p class="lead" style="margin-top:14px">Ingen aktiv pris er satt for denne varen ennå.</p>') +
          '<div class="actions">' +
            (isFree
              ? '<a class="btn primary" href="https://minside.sodesign.no/">Gratis – åpne på Min side</a>'
              : canStripe
                ? '<button id="btn-stripe" class="btn primary" type="button">Betal ' + esc(fmtPrice(sel)) + ' med kort (Stripe)</button>'
                : '<button class="btn" type="button" disabled>Kortbetaling ikke koblet (mangler stripe_price_id)</button>') +
          '</div>' +
          '<p id="checkout-err" style="color:#b91c1c;margin-top:10px" class="hidden"></p>';

        root.querySelectorAll('input[name="price"]').forEach(function (inp) {
          inp.addEventListener('change', function () {
            selectedIdx = Number(inp.value);
            render();
          });
        });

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
              btnStripe.textContent = 'Betal ' + fmtPrice(sel) + ' med kort (Stripe)';
            }
          });
        }
      }
      render();
    } catch (e) {
      root.innerHTML = '<h1>Feil</h1><p>' + esc(e.message) + '</p>';
    }
  }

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

  checkStripeReturn();
  if (INITIAL_SKU) loadDetail(INITIAL_SKU);
  else loadCatalog();
})();
</script>
</body>
</html>`;
}
