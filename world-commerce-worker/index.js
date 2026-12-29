// world-commerce-worker — Universal, domain-neutral D1 commerce Worker for any Vegvisr World
// Deployed per-World with env.DB (world-commerce-<slug>) and env.GRAPHS_DB (world-graphs-<slug>).
//
// Routes:
//   GET  /health
//   GET  /public/catalog?type=&family=&q=
//   GET  /public/products/:sku
//   GET  /admin/products?type=&status=&family=&q=
//   GET  /admin/products/:sku
//   POST /admin/products
//   PATCH /admin/products/:sku
//   POST /admin/products/:sku/archive
//   PUT  /admin/products/:sku/prices/:label
//   DELETE /admin/products/:sku/prices/:label
//   GET  /admin/orders?email=&sku=&status=&limit=
//   GET  /admin/purchases?email=&sku=&source=&limit=
//   GET  /admin/grants?email=&product_ref=&active_only=
//   POST /admin/grants
//   POST /admin/grants/:id/revoke
//   GET  /admin/memberships?email=&status=&limit=
//   POST /internal/fulfill

import { renderAdminHtml } from './admin-ui.js';
import { renderStorefrontHtml } from './storefront-ui.js';
import { renderEmbedJs } from './embed-js.js';
import { getWorldConfig } from './world-config.js';
import {
  ensureBookletTable,
  calculateBookletPrice,
  extractPatternFromGraph,
  extractPdfUrlsFromText,
  stripPdfLinksFromMarkdown,
  buildBookletPdf,
  createBookletDownloadToken,
  verifyBookletDownloadToken,
  normalizeBookletAddons,
  BOOKLET_ADDONS,
  MAX_BOOKLET_PATTERNS,
} from './booklet.js';

export const STATUSES = ['draft', 'active', 'buyers_only', 'ended'];
export const BILLINGS = ['once', 'monthly', 'halfyear', 'yearly'];
const SKU_RE = /^([A-Z]{2,6})-([A-Z]{2,5})-(\d{4})$/;
const SKU_TYPE_CODE_RE = /^[A-Z]{2,5}$/;

let skuTypesTableEnsured = false;
async function ensureSkuTypesTable(db) {
  if (skuTypesTableEnsured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sku_types (
        code TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    )
    .run();
  skuTypesTableEnsured = true;
}

let programCoursesTableEnsured = false;
async function ensureProgramCoursesTable(db) {
  if (programCoursesTableEnsured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS program_courses (
        program_sku TEXT NOT NULL,
        course_sku TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        section TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (program_sku, course_sku)
      )`
    )
    .run();
  programCoursesTableEnsured = true;
}

let progressTableEnsured = false;
async function ensureProgressTable(db) {
  if (progressTableEnsured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS progress (
        email TEXT NOT NULL,
        course_ref TEXT NOT NULL,
        lesson_ref TEXT NOT NULL,
        done_at TEXT NOT NULL,
        PRIMARY KEY (email, course_ref, lesson_ref)
      )`
    )
    .run();
  progressTableEnsured = true;
}

export function resetSkuTypesTableCacheForTest() {
  skuTypesTableEnsured = false;
  programCoursesTableEnsured = false;
  progressTableEnsured = false;
}

async function listSkuTypes(db, activeOnly = false) {
  await ensureSkuTypesTable(db);
  const where = activeOnly ? 'WHERE active = 1' : '';
  const res = await db
    .prepare(`SELECT code, label, description, sort_order, active, created_at, updated_at FROM sku_types ${where} ORDER BY sort_order ASC, code ASC`)
    .all();
  return (res.results || []).map((r) => ({ ...r, active: Boolean(r.active) }));
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Actor-Email, X-Commerce-Service-Key',
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function parseSku(sku, expectedPrefix = null) {
  const m = SKU_RE.exec(String(sku || '').trim());
  if (!m) return null;
  if (expectedPrefix && m[1] !== expectedPrefix) return null;
  return { sku: m[0], prefix: m[1], type: m[2], number: m[3] };
}

function timingSafeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function getAllowedAdmins(env) {
  return String(env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function ensureWorldAdminsTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS world_admins (
      email TEXT PRIMARY KEY,
      name TEXT,
      role TEXT NOT NULL DEFAULT 'admin',
      added_by TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`
  ).run();
}

async function isDelegatedAdmin(env, email) {
  try {
    const row = await env.DB.prepare(
      'SELECT email, role, name FROM world_admins WHERE LOWER(email) = ? AND active = 1 LIMIT 1'
    ).bind(email).first();
    return row ? { ok: true, role: row.role || 'admin', name: row.name || null } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasValidServiceKey(request, env) {
  const expected = String(env.COMMERCE_SERVICE_KEY || '').trim();
  if (!expected) return false;
  const provided = request.headers.get('X-Commerce-Service-Key') || '';
  return timingSafeEqual(provided, expected);
}

async function requireAdmin(request, env) {
  // Path 1: Service-to-service (MCP dev-worker, vipps-worker)
  if (hasValidServiceKey(request, env)) {
    const actor = String(request.headers.get('X-Actor-Email') || 'service').trim().toLowerCase();
    return { ok: true, actor, mode: 'service', isPrimary: true };
  }

  // Path 2: Browser session via vegvisr-auth (Authorization: Bearer <emailVerificationToken> + X-Actor-Email)
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const email = String(request.headers.get('X-Actor-Email') || '').trim().toLowerCase();

  if (!token || !email) {
    return { ok: false, status: 401, error: 'Authentication required (Bearer token + X-Actor-Email, or service key)' };
  }

  const allowed = getAllowedAdmins(env);
  const isPrimary = allowed.includes(email);
  let delegated = { ok: false };
  if (!isPrimary) {
    delegated = await isDelegatedAdmin(env, email);
    if (!delegated.ok) {
      return { ok: false, status: 403, error: 'Forbidden: caller is not an admin for this World' };
    }
  }

  const dashboardBase = String(env.DASHBOARD_BASE || 'https://dashboard.vegvisr.org').replace(/\/+$/, '');
  const fetcher = env._verifyFetch || fetch;
  try {
    const res = await fetcher(`${dashboardBase}/userdata?email=${encodeURIComponent(email)}`, {
      // /userdata only returns the login token to its owner.
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      return { ok: false, status: 401, error: 'Unable to verify session token' };
    }
    const userData = await res.json();
    if (!userData?.emailVerificationToken || !timingSafeEqual(token, userData.emailVerificationToken)) {
      return { ok: false, status: 401, error: 'Invalid session token' };
    }
    return { ok: true, actor: email, mode: 'session', isPrimary, role: isPrimary ? 'owner' : (delegated.role || 'admin') };
  } catch (err) {
    return { ok: false, status: 502, error: `Auth verification failed: ${err.message}` };
  }
}

async function handleAdminListAdmins(env, auth) {
  await ensureWorldAdminsTable(env);
  const { results } = await env.DB.prepare(
    'SELECT email, name, role, added_by, created_at, updated_at FROM world_admins WHERE active = 1 ORDER BY created_at ASC, email ASC'
  ).all();
  return jsonResponse({
    primaryAdmins: getAllowedAdmins(env),
    canManage: Boolean(auth.isPrimary || auth.mode === 'service'),
    admins: (results || []).map((r) => ({
      email: String(r.email || '').toLowerCase(),
      name: r.name || null,
      role: r.role || 'admin',
      addedBy: r.added_by || null,
      createdAt: r.created_at || null,
      updatedAt: r.updated_at || null,
    })),
  });
}

async function handleAdminSaveAdmin(request, env, auth) {
  if (!auth.isPrimary && auth.mode !== 'service') {
    return jsonResponse({ error: 'Kun hovedeier kan legge til eller endre adminer.' }, 403);
  }
  const parsed = await readJson(request);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
  const email = String(parsed.data?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return jsonResponse({ error: 'Ugyldig e-postadresse.' }, 400);
  }
  const name = parsed.data?.name != null && String(parsed.data.name).trim() ? String(parsed.data.name).trim() : null;
  const rawRole = String(parsed.data?.role || 'admin').toLowerCase();
  const role = ['admin', 'editor', 'viewer'].includes(rawRole) ? rawRole : 'admin';

  await ensureWorldAdminsTable(env);
  await env.DB.prepare(
    `INSERT INTO world_admins (email, name, role, added_by, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))
     ON CONFLICT(email) DO UPDATE SET
       name = COALESCE(excluded.name, world_admins.name),
       role = excluded.role,
       added_by = excluded.added_by,
       active = 1,
       updated_at = datetime('now')`
  ).bind(email, name, role, auth.actor || null).run();

  return handleAdminListAdmins(env, auth);
}

async function handleAdminRemoveAdmin(emailParam, env, auth) {
  if (!auth.isPrimary && auth.mode !== 'service') {
    return jsonResponse({ error: 'Kun hovedeier kan fjerne adminer.' }, 403);
  }
  const email = String(emailParam || '').trim().toLowerCase();
  if (!email) return jsonResponse({ error: 'email er påkrevd.' }, 400);
  await ensureWorldAdminsTable(env);
  await env.DB.prepare(
    "UPDATE world_admins SET active = 0, updated_at = datetime('now') WHERE LOWER(email) = ?"
  ).bind(email).run();
  return handleAdminListAdmins(env, auth);
}

async function readJson(request) {
  try {
    return { ok: true, data: await request.json() };
  } catch {
    return { ok: false, error: 'Invalid JSON body' };
  }
}

function clampLimit(val, fallback = 50, max = 200) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function attachPrices(products, prices) {
  const bySku = new Map();
  for (const p of prices) {
    if (!bySku.has(p.sku)) bySku.set(p.sku, []);
    bySku.get(p.sku).push({
      label: p.label,
      amount_minor: p.amount_minor,
      currency: p.currency,
      billing: p.billing,
      stripe_price_id: p.stripe_price_id ?? null,
      legacy_kajabi_offer: p.legacy_kajabi_offer ?? null,
      active: Boolean(p.active),
    });
  }
  return products.map((prod) => ({
    ...prod,
    legacy_ids: parseJsonSafe(prod.legacy_ids),
    recommended_skus: parseSkuArray(prod.recommended_skus),
    prices: bySku.get(prod.sku) || [],
  }));
}

function parseSkuArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim().toUpperCase()).filter((s) => SKU_RE.test(s));
  const parsed = parseJsonSafe(raw);
  if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim().toUpperCase()).filter((s) => SKU_RE.test(s));
  return String(raw)
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => SKU_RE.test(s));
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function loadPricesForSkus(db, skus, activeOnly = false) {
  const unique = [...new Set((skus || []).filter(Boolean))];
  if (!unique.length) return [];
  const activeClause = activeOnly ? ' AND active = 1' : '';
  const all = [];
  // Cloudflare D1 caps bound parameters at 100 per query; chunk at 80.
  for (let i = 0; i < unique.length; i += 80) {
    const chunk = unique.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await db
      .prepare(`SELECT sku, label, amount_minor, currency, billing, stripe_price_id, legacy_kajabi_offer, active FROM product_prices WHERE sku IN (${placeholders})${activeClause} ORDER BY amount_minor ASC, label ASC`)
      .bind(...chunk)
      .all();
    if (res.results?.length) all.push(...res.results);
  }
  return all;
}

function extractImageUrlsFromText(text) {
  const urls = [];
  const mdRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = mdRe.exec(String(text || ''))) !== null) urls.push(m[1]);
  return urls;
}

function stripMarkdownToExcerpt(text, maxLen = 170) {
  const plain = String(text || '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`~|-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return null;
  return plain.length > maxLen ? plain.slice(0, maxLen - 1).trimEnd() + '…' : plain;
}

export function extractSalesContent(graphRow, opts = {}) {
  if (!graphRow) return null;
  const allowPdfLinks = Boolean(opts.allowPdfLinks);
  const parsed = parseJsonSafe(graphRow.data) || {};
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const images = [];
  const pdfUrls = [];
  const seenImg = new Set();
  const seenPdf = new Set();
  const addImg = (u) => {
    const clean = String(u || '').trim();
    if (/^https?:\/\//i.test(clean) && !/\.pdf(?:\?.*)?$/i.test(clean) && !seenImg.has(clean)) {
      seenImg.add(clean);
      images.push(clean);
    }
  };
  const addPdf = (u) => {
    const clean = String(u || '').trim();
    if (/^https?:\/\/\S+\.pdf(?:\?\S*)?$/i.test(clean) && !seenPdf.has(clean)) {
      seenPdf.add(clean);
      pdfUrls.push(clean);
    }
  };
  const sections = [];
  for (const n of nodes) {
    if (!n || n.visible === false) continue;
    const t = String(n.type || 'fulltext').toLowerCase();
    if (typeof n.path === 'string' && /\.pdf(?:\?.*)?$/i.test(n.path.trim())) {
      addPdf(n.path);
      continue;
    }
    if (['image', 'markdown-image', 'portfolio-image'].includes(t)) {
      if (n.path) addImg(n.path);
      for (const u of extractImageUrlsFromText(n.info)) addImg(u);
      continue;
    }
    if (['fulltext', 'info'].includes(t) && n.info) {
      for (const u of extractImageUrlsFromText(n.info)) addImg(u);
      for (const p of extractPdfUrlsFromText(n.info)) addPdf(p);
      const cleanedInfo = allowPdfLinks ? String(n.info) : stripPdfLinksFromMarkdown(n.info);
      if (cleanedInfo) {
        sections.push({
          id: n.id || null,
          label: n.label || '',
          info: cleanedInfo,
        });
      }
    }
  }
  const excerpt = sections.length
    ? stripMarkdownToExcerpt(sections[0].info)
    : stripMarkdownToExcerpt(graphRow.description);
  return {
    sales_graph_title: graphRow.title || null,
    cover_image: images[0] || null,
    images,
    excerpt,
    sections,
    has_pdf: pdfUrls.length > 0,
    ...(allowPdfLinks ? { pdf_urls: pdfUrls } : {}),
  };
}

async function loadSalesGraphsMap(graphsDb, graphIds, opts = {}) {
  const map = new Map();
  if (!graphsDb) return map;
  const ids = [...new Set(graphIds.filter(Boolean))];
  if (!ids.length) return map;
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    try {
      const res = await graphsDb
        .prepare(`SELECT id, title, description, data FROM knowledge_graphs WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of res.results || []) {
        map.set(row.id, extractSalesContent(row, opts));
      }
    } catch (_) {}
  }
  return map;
}

// ---- Public handlers -----------------------------------------------------------------------------

async function handlePublicCatalog(url, env) {
  const type = (url.searchParams.get('type') || '').trim().toUpperCase();
  const family = (url.searchParams.get('family') || '').trim();
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();

  const where = ["status = 'active'"];
  const params = [];
  if (type) {
    if (!SKU_TYPE_CODE_RE.test(type)) return jsonResponse({ success: false, error: `Invalid type: ${type}` }, 400);
    where.push('type = ?');
    params.push(type);
  }
  if (family) {
    where.push('LOWER(family) = LOWER(?)');
    params.push(family);
  }
  if (q) {
    where.push('(LOWER(name) LIKE ? OR LOWER(sku) LIKE ? OR LOWER(COALESCE(family, \'\')) LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like);
  }

  const rows = (
    await env.DB.prepare(
      `SELECT sku, type, name, family, graph_id, sales_graph_id, status, isbn, stripe_product_id, updated_at
       FROM products WHERE ${where.join(' AND ')} ORDER BY sku ASC`
    )
      .bind(...params)
      .all()
  ).results || [];

  const [prices, salesMap, progCoursesMap] = await Promise.all([
    loadPricesForSkus(env.DB, rows.map((r) => r.sku), true),
    loadSalesGraphsMap(env.GRAPHS_DB, rows.map((r) => r.sales_graph_id || r.graph_id)),
    loadProgramCoursesMap(env, rows.filter((r) => r.type === 'PRO').map((r) => r.sku)),
  ]);
  const items = attachPrices(rows, prices).map(({ legacy_ids, ...pub }) => {
    const sc = (pub.sales_graph_id || pub.graph_id) ? salesMap.get(pub.sales_graph_id || pub.graph_id) : null;
    const progCourses = progCoursesMap.get(pub.sku) || [];
    return {
      ...pub,
      cover_image: sc?.cover_image || null,
      excerpt: sc?.excerpt || null,
      ...(pub.type === 'PRO' || progCourses.length
        ? {
            course_count: progCourses.length,
            total_lessons: progCourses.reduce((sum, c) => sum + (Number(c.lessons) || 0), 0),
          }
        : {}),
    };
  });

  return jsonResponse(
    { success: true, world: getWorldConfig(env).domain, count: items.length, products: items },
    200,
    { 'Cache-Control': 'public, max-age=60' }
  );
}

async function loadRecommendedProducts(env, product, limit = 4) {
  const explicit = parseSkuArray(product.recommended_skus).filter((s) => s !== product.sku);
  const picked = [];
  const seen = new Set([product.sku]);

  if (explicit.length) {
    const placeholders = explicit.map(() => '?').join(', ');
    const res = await env.DB.prepare(
      `SELECT sku, type, name, family, sales_graph_id, status FROM products WHERE status = 'active' AND sku IN (${placeholders})`
    )
      .bind(...explicit)
      .all();
    const bySku = new Map((res.results || []).map((r) => [r.sku, r]));
    for (const s of explicit) {
      if (bySku.has(s) && !seen.has(s) && picked.length < limit) {
        seen.add(s);
        picked.push(bySku.get(s));
      }
    }
  }

  if (picked.length < limit) {
    const fallback = (
      await env.DB.prepare(
        `SELECT sku, type, name, family, sales_graph_id, status FROM products
         WHERE status = 'active' AND sku != ?
         ORDER BY
           CASE WHEN family IS NOT NULL AND family = ? THEN 0 ELSE 1 END,
           CASE WHEN type = ? THEN 0 ELSE 1 END,
           sku ASC
         LIMIT ?`
      )
        .bind(product.sku, product.family || '', product.type, limit + 4)
        .all()
    ).results || [];
    for (const r of fallback) {
      if (!seen.has(r.sku) && picked.length < limit) {
        seen.add(r.sku);
        picked.push(r);
      }
    }
  }

  if (!picked.length) return [];
  const [prices, salesMap] = await Promise.all([
    loadPricesForSkus(env.DB, picked.map((r) => r.sku), true),
    loadSalesGraphsMap(env.GRAPHS_DB, picked.map((r) => r.sales_graph_id)),
  ]);
  return attachPrices(picked, prices).map(({ legacy_ids, recommended_skus, ...rec }) => {
    const sc = rec.sales_graph_id ? salesMap.get(rec.sales_graph_id) : null;
    return { ...rec, cover_image: sc?.cover_image || null, excerpt: sc?.excerpt || null };
  });
}

async function handlePublicProduct(sku, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const row = await env.DB.prepare(
    `SELECT sku, type, name, family, graph_id, sales_graph_id, recommended_skus, status, isbn, stripe_product_id, updated_at
     FROM products WHERE sku = ? AND status = 'active' LIMIT 1`
  )
    .bind(parsed.sku)
    .first();

  if (!row) return jsonResponse({ success: false, error: 'Product not found' }, 404);
  const [prices, salesMap, recommended] = await Promise.all([
    loadPricesForSkus(env.DB, [row.sku], true),
    loadSalesGraphsMap(env.GRAPHS_DB, [row.sales_graph_id || row.graph_id], { allowPdfLinks: row.type === 'GRA' }),
    loadRecommendedProducts(env, row, 4),
  ]);
  const [item] = attachPrices([row], prices);
  delete item.legacy_ids;
  const sc = (item.sales_graph_id || item.graph_id) ? salesMap.get(item.sales_graph_id || item.graph_id) : null;
  item.cover_image = sc?.cover_image || null;
  item.images = sc?.images || [];
  item.excerpt = sc?.excerpt || null;
  item.sections = sc?.sections || [];
  item.has_pdf = Boolean(sc?.has_pdf);
  item.recommended = recommended;
  const progMap = await loadProgramCoursesMap(env, [row.sku]);
  const includedCourses = progMap.get(row.sku) || [];
  if (row.type === 'PRO' || includedCourses.length) {
    item.courses = includedCourses;
  }

  return jsonResponse({ success: true, product: item }, 200, { 'Cache-Control': 'public, max-age=60' });
}

// ---- Programs -> Courses mapping & public/customer/admin handlers --------------------------------

async function loadCourseLessonCounts(graphsDb, graphIds) {
  const map = new Map();
  if (!graphsDb) return map;
  const ids = [...new Set((graphIds || []).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    try {
      const res = await graphsDb
        .prepare(`SELECT id, data FROM knowledge_graphs WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of res.results || []) {
        const parsed = parseJsonSafe(row.data) || {};
        const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
        const prodNode = nodes.find((n) => n && n.id === 'produkt');
        const aboutNode = nodes.find((n) => n && n.id === 'om-kurset');
        const lessonNodes = nodes.filter((n) => n && n.metadata && n.metadata.lesson && n.visible !== false);
        const lessonCount = Number(prodNode?.metadata?.product?.lessons) || lessonNodes.length;
        map.set(row.id, {
          lessons: lessonCount,
          level: prodNode?.metadata?.product?.level || aboutNode?.metadata?.about?.level || null,
          tagline: aboutNode?.metadata?.about?.tagline || null,
        });
      }
    } catch (_) {}
  }
  return map;
}

async function loadProgramCoursesMap(env, programSkus, opts = {}) {
  await ensureProgramCoursesTable(env.DB);
  const byProg = new Map();
  const skus = [...new Set((programSkus || []).map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))];
  if (!skus.length) return byProg;

  const links = [];
  for (let i = 0; i < skus.length; i += 80) {
    const chunk = skus.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await env.DB.prepare(
      `SELECT pc.program_sku, pc.course_sku, pc.sort_order, pc.section,
              p.type, p.name, p.family, p.graph_id, p.sales_graph_id, p.status
       FROM program_courses pc
       JOIN products p ON p.sku = pc.course_sku
       WHERE pc.program_sku IN (${placeholders})
       ORDER BY pc.program_sku ASC, pc.sort_order ASC, pc.course_sku ASC`
    )
      .bind(...chunk)
      .all();
    for (const r of res.results || []) links.push(r);
  }
  if (!links.length) return byProg;

  const courseSkus = [...new Set(links.map((l) => l.course_sku))];
  const [prices, salesMap, lessonMeta] = await Promise.all([
    loadPricesForSkus(env.DB, courseSkus, true),
    loadSalesGraphsMap(env.GRAPHS_DB, links.map((l) => l.sales_graph_id || l.graph_id)),
    loadCourseLessonCounts(env.GRAPHS_DB, links.map((l) => l.graph_id)),
  ]);
  const pricesBySku = new Map();
  for (const pr of prices) {
    if (!pricesBySku.has(pr.sku)) pricesBySku.set(pr.sku, []);
    pricesBySku.get(pr.sku).push({
      label: pr.label,
      amount_minor: pr.amount_minor,
      currency: pr.currency,
      billing: pr.billing,
      active: Boolean(pr.active),
    });
  }

  const doneByGraph = opts.doneByGraph instanceof Map ? opts.doneByGraph : null;
  for (const l of links) {
    const sc = (l.sales_graph_id || l.graph_id) ? salesMap.get(l.sales_graph_id || l.graph_id) : null;
    const lm = l.graph_id ? lessonMeta.get(l.graph_id) : null;
    const entry = {
      sku: l.course_sku,
      type: l.type,
      name: l.name,
      family: l.family || null,
      status: l.status,
      graph_id: l.graph_id || null,
      sales_graph_id: l.sales_graph_id || null,
      sort_order: Number(l.sort_order) || 0,
      section: l.section || null,
      cover_image: sc?.cover_image || null,
      excerpt: lm?.tagline || sc?.excerpt || null,
      level: lm?.level || null,
      lessons: lm?.lessons || 0,
      prices: pricesBySku.get(l.course_sku) || [],
    };
    if (doneByGraph) {
      entry.done = l.graph_id ? (doneByGraph.get(l.graph_id) || 0) : 0;
    }
    if (!byProg.has(l.program_sku)) byProg.set(l.program_sku, []);
    byProg.get(l.program_sku).push(entry);
  }
  return byProg;
}

async function handlePublicListPrograms(env) {
  await ensureProgramCoursesTable(env.DB);
  const rows = (
    await env.DB.prepare(
      `SELECT DISTINCT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id, p.status, p.stripe_product_id, p.updated_at
       FROM products p
       LEFT JOIN program_courses pc ON pc.program_sku = p.sku
       WHERE p.status = 'active' AND (p.type = 'PRO' OR pc.program_sku IS NOT NULL)
       ORDER BY p.sku ASC`
    ).all()
  ).results || [];

  const [prices, salesMap, progCoursesMap] = await Promise.all([
    loadPricesForSkus(env.DB, rows.map((r) => r.sku), true),
    loadSalesGraphsMap(env.GRAPHS_DB, rows.map((r) => r.sales_graph_id || r.graph_id)),
    loadProgramCoursesMap(env, rows.map((r) => r.sku)),
  ]);

  const programs = attachPrices(rows, prices).map(({ legacy_ids, recommended_skus, ...pub }) => {
    const sc = (pub.sales_graph_id || pub.graph_id) ? salesMap.get(pub.sales_graph_id || pub.graph_id) : null;
    const courses = progCoursesMap.get(pub.sku) || [];
    return {
      ...pub,
      cover_image: sc?.cover_image || null,
      excerpt: sc?.excerpt || null,
      course_count: courses.length,
      total_lessons: courses.reduce((sum, c) => sum + (Number(c.lessons) || 0), 0),
      courses,
    };
  });

  return jsonResponse(
    { success: true, world: getWorldConfig(env).domain, count: programs.length, programs },
    200,
    { 'Cache-Control': 'public, max-age=60' }
  );
}

async function handlePublicGetProgram(skuRaw, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);
  await ensureProgramCoursesTable(env.DB);

  const row = await env.DB.prepare(
    `SELECT sku, type, name, family, graph_id, sales_graph_id, status, stripe_product_id, updated_at
     FROM products WHERE sku = ? AND status = 'active' LIMIT 1`
  )
    .bind(parsed.sku)
    .first();
  if (!row) return jsonResponse({ success: false, error: 'Program not found' }, 404);

  const [prices, salesMap, progCoursesMap] = await Promise.all([
    loadPricesForSkus(env.DB, [row.sku], true),
    loadSalesGraphsMap(env.GRAPHS_DB, [row.sales_graph_id || row.graph_id]),
    loadProgramCoursesMap(env, [row.sku]),
  ]);
  const [item] = attachPrices([row], prices);
  delete item.legacy_ids;
  delete item.recommended_skus;
  const sc = (item.sales_graph_id || item.graph_id) ? salesMap.get(item.sales_graph_id || item.graph_id) : null;
  const courses = progCoursesMap.get(row.sku) || [];
  item.cover_image = sc?.cover_image || null;
  item.excerpt = sc?.excerpt || null;
  item.course_count = courses.length;
  item.total_lessons = courses.reduce((sum, c) => sum + (Number(c.lessons) || 0), 0);
  item.courses = courses;

  return jsonResponse({ success: true, program: item }, 200, { 'Cache-Control': 'public, max-age=60' });
}

async function handleMyPrograms(request, url, env) {
  const auth = await requireAuthenticatedUser(request, env, url);
  if (!auth.ok) return jsonResponse({ success: false, error: auth.error }, auth.status);
  await ensureProgramCoursesTable(env.DB);
  await ensureProgressTable(env.DB);

  const now = new Date().toISOString();
  const rows = (
    await env.DB.prepare(
      `SELECT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id,
              MAX(g.starts_at) AS granted_at
       FROM grants g
       JOIN products p ON p.sku = g.product_ref
       LEFT JOIN program_courses pc ON pc.program_sku = p.sku
       WHERE LOWER(g.email) = ?
         AND g.revoked_at IS NULL
         AND g.starts_at <= ?
         AND (g.ends_at IS NULL OR g.ends_at > ?)
         AND (p.type = 'PRO' OR pc.program_sku IS NOT NULL)
       GROUP BY p.sku
       ORDER BY granted_at DESC, p.sku ASC`
    )
      .bind(auth.email, now, now)
      .all()
  ).results || [];

  const progRows = (
    await env.DB.prepare('SELECT course_ref, COUNT(*) AS n FROM progress WHERE LOWER(email) = ? GROUP BY course_ref')
      .bind(auth.email)
      .all()
  ).results || [];
  const doneByGraph = new Map(progRows.map((r) => [r.course_ref, Number(r.n) || 0]));

  const [salesMap, progCoursesMap] = await Promise.all([
    loadSalesGraphsMap(env.GRAPHS_DB, rows.map((r) => r.sales_graph_id || r.graph_id)),
    loadProgramCoursesMap(env, rows.map((r) => r.sku), { doneByGraph }),
  ]);

  const programs = rows.map((r) => {
    const sc = (r.sales_graph_id || r.graph_id) ? salesMap.get(r.sales_graph_id || r.graph_id) : null;
    const courses = progCoursesMap.get(r.sku) || [];
    const totalLessons = courses.reduce((sum, c) => sum + (Number(c.lessons) || 0), 0);
    const doneLessons = courses.reduce((sum, c) => sum + Math.min(Number(c.lessons) || 0, Number(c.done) || 0), 0);
    return {
      sku: r.sku,
      type: r.type,
      name: r.name,
      family: r.family || null,
      graph_id: r.graph_id || null,
      sales_graph_id: r.sales_graph_id || null,
      granted_at: r.granted_at,
      cover_image: sc?.cover_image || null,
      excerpt: sc?.excerpt || null,
      course_count: courses.length,
      total_lessons: totalLessons,
      done_lessons: doneLessons,
      courses,
    };
  });

  return jsonResponse({ success: true, email: auth.email, count: programs.length, programs });
}

async function handleAdminGetProgramCourses(skuRaw, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid Program SKU format' }, 400);
  await ensureProgramCoursesTable(env.DB);
  const prog = await env.DB.prepare('SELECT sku, type, name, status FROM products WHERE sku = ? LIMIT 1')
    .bind(parsed.sku)
    .first();
  if (!prog) return jsonResponse({ success: false, error: `Program not found: ${parsed.sku}` }, 404);
  const map = await loadProgramCoursesMap(env, [parsed.sku]);
  const courses = map.get(parsed.sku) || [];
  return jsonResponse({ success: true, program: prog, count: courses.length, courses });
}

async function handleAdminReplaceProgramCourses(skuRaw, request, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid Program SKU format' }, 400);
  await ensureProgramCoursesTable(env.DB);
  const prog = await env.DB.prepare('SELECT sku, type, name FROM products WHERE sku = ? LIMIT 1')
    .bind(parsed.sku)
    .first();
  if (!prog) return jsonResponse({ success: false, error: `Program not found: ${parsed.sku}` }, 404);

  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};
  const rawList = Array.isArray(d.courses) ? d.courses : Array.isArray(d.course_skus) ? d.course_skus : null;
  if (!rawList) {
    return jsonResponse({ success: false, error: 'Provide courses (array of {sku, sort_order?, section?}) or course_skus (array of SKU strings)' }, 400);
  }

  const prefix = getWorldConfig(env).skuPrefix;
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    const rawSku = typeof entry === 'string' ? entry : (entry?.sku || entry?.course_sku);
    const p = parseSku(rawSku, prefix);
    if (!p) return jsonResponse({ success: false, error: `Invalid course SKU at index ${i}: ${rawSku}` }, 400);
    if (p.sku === parsed.sku) return jsonResponse({ success: false, error: 'A program cannot contain itself' }, 400);
    if (seen.has(p.sku)) continue;
    seen.add(p.sku);
    normalized.push({
      course_sku: p.sku,
      sort_order: typeof entry === 'object' && entry !== null && Number.isInteger(Number(entry.sort_order))
        ? Number(entry.sort_order)
        : (i + 1) * 10,
      section: typeof entry === 'object' && entry !== null && entry.section ? String(entry.section).trim().slice(0, 120) : null,
    });
  }

  if (normalized.length) {
    const placeholders = normalized.map(() => '?').join(', ');
    const foundRows = (
      await env.DB.prepare(`SELECT sku FROM products WHERE sku IN (${placeholders})`)
        .bind(...normalized.map((n) => n.course_sku))
        .all()
    ).results || [];
    const foundSet = new Set(foundRows.map((r) => r.sku));
    const missing = normalized.map((n) => n.course_sku).filter((s) => !foundSet.has(s));
    if (missing.length) {
      return jsonResponse({ success: false, error: `Unknown course SKU(s): ${missing.join(', ')}` }, 404);
    }
  }

  const now = new Date().toISOString();
  await env.DB.prepare('DELETE FROM program_courses WHERE program_sku = ?').bind(parsed.sku).run();
  for (const item of normalized) {
    await env.DB.prepare(
      `INSERT INTO program_courses (program_sku, course_sku, sort_order, section, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(parsed.sku, item.course_sku, item.sort_order, item.section, now, now)
      .run();
  }

  return handleAdminGetProgramCourses(parsed.sku, env);
}

async function handleAdminAddProgramCourse(skuRaw, request, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid Program SKU format' }, 400);
  await ensureProgramCoursesTable(env.DB);
  const prog = await env.DB.prepare('SELECT sku FROM products WHERE sku = ? LIMIT 1').bind(parsed.sku).first();
  if (!prog) return jsonResponse({ success: false, error: `Program not found: ${parsed.sku}` }, 404);

  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};
  const courseParsed = parseSku(d.course_sku || d.sku, getWorldConfig(env).skuPrefix);
  if (!courseParsed) return jsonResponse({ success: false, error: 'Valid course_sku is required' }, 400);
  if (courseParsed.sku === parsed.sku) return jsonResponse({ success: false, error: 'A program cannot contain itself' }, 400);

  const courseRow = await env.DB.prepare('SELECT sku FROM products WHERE sku = ? LIMIT 1').bind(courseParsed.sku).first();
  if (!courseRow) return jsonResponse({ success: false, error: `Unknown course SKU: ${courseParsed.sku}` }, 404);

  let sortOrder = Number.isInteger(Number(d.sort_order)) ? Number(d.sort_order) : null;
  if (sortOrder === null) {
    const maxRow = await env.DB.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM program_courses WHERE program_sku = ?')
      .bind(parsed.sku)
      .first();
    sortOrder = (Number(maxRow?.m) || 0) + 10;
  }
  const section = d.section ? String(d.section).trim().slice(0, 120) : null;
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO program_courses (program_sku, course_sku, sort_order, section, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(program_sku, course_sku) DO UPDATE SET
       sort_order = excluded.sort_order,
       section = COALESCE(excluded.section, program_courses.section),
       updated_at = excluded.updated_at`
  )
    .bind(parsed.sku, courseParsed.sku, sortOrder, section, now, now)
    .run();

  return handleAdminGetProgramCourses(parsed.sku, env);
}

async function handleAdminRemoveProgramCourse(skuRaw, courseSkuRaw, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  const courseParsed = parseSku(courseSkuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed || !courseParsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);
  await ensureProgramCoursesTable(env.DB);
  await env.DB.prepare('DELETE FROM program_courses WHERE program_sku = ? AND course_sku = ?')
    .bind(parsed.sku, courseParsed.sku)
    .run();
  return handleAdminGetProgramCourses(parsed.sku, env);
}

// ---- Admin product & price CRUD ------------------------------------------------------------------

async function handleAdminListProducts(url, env) {
  const type = (url.searchParams.get('type') || '').trim().toUpperCase();
  const status = (url.searchParams.get('status') || '').trim().toLowerCase();
  const family = (url.searchParams.get('family') || '').trim();
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();

  const where = ['1 = 1'];
  const params = [];
  if (type) {
    if (!SKU_TYPE_CODE_RE.test(type)) return jsonResponse({ success: false, error: `Invalid type: ${type}` }, 400);
    where.push('p.type = ?');
    params.push(type);
  }
  if (status) {
    if (!STATUSES.includes(status)) return jsonResponse({ success: false, error: `Invalid status: ${status}` }, 400);
    where.push('p.status = ?');
    params.push(status);
  }
  if (family) {
    where.push('LOWER(p.family) = LOWER(?)');
    params.push(family);
  }
  if (q) {
    where.push("(LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? OR LOWER(COALESCE(p.family, '')) LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like);
  }

  const rows = (
    await env.DB.prepare(
      `SELECT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id, p.recommended_skus, p.status, p.isbn,
              p.stripe_product_id, p.legacy_ids, p.created_at, p.updated_at,
              (SELECT COUNT(*) FROM purchases pu WHERE pu.sku = p.sku) AS purchase_count
       FROM products p
       WHERE ${where.join(' AND ')}
       ORDER BY p.sku ASC`
    )
      .bind(...params)
      .all()
  ).results || [];

  const prices = await loadPricesForSkus(env.DB, rows.map((r) => r.sku), false);
  const items = attachPrices(rows, prices);

  return jsonResponse({ success: true, count: items.length, products: items });
}

async function handleAdminGetProduct(sku, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const row = await env.DB.prepare(
    `SELECT p.*,
            (SELECT COUNT(*) FROM purchases pu WHERE pu.sku = p.sku) AS purchase_count,
            (SELECT COUNT(*) FROM grants g WHERE g.product_ref = p.sku AND g.revoked_at IS NULL) AS active_grants
     FROM products p WHERE p.sku = ? LIMIT 1`
  )
    .bind(parsed.sku)
    .first();

  if (!row) return jsonResponse({ success: false, error: 'Product not found' }, 404);
  const prices = await loadPricesForSkus(env.DB, [row.sku], false);
  const [item] = attachPrices([row], prices);
  return jsonResponse({ success: true, product: item });
}

async function handleAdminCreateProduct(request, env) {
  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};

  const prefix = getWorldConfig(env).skuPrefix;
  const parsed = parseSku(d.sku, prefix);
  if (!parsed) {
    return jsonResponse({ success: false, error: `Invalid SKU: must match ${prefix}-<TYPE>-NNNN (e.g. ${prefix}-PRD-0001)` }, 400);
  }

  const name = String(d.name || '').trim();
  if (!name) return jsonResponse({ success: false, error: 'name is required' }, 400);

  const status = d.status ? String(d.status).trim().toLowerCase() : 'draft';
  if (!STATUSES.includes(status)) {
    return jsonResponse({ success: false, error: `Invalid status: must be one of ${STATUSES.join(', ')}` }, 400);
  }

  const existing = await env.DB.prepare('SELECT sku FROM products WHERE sku = ?').bind(parsed.sku).first();
  if (existing) {
    return jsonResponse({ success: false, error: `SKU ${parsed.sku} already exists` }, 409);
  }

  const now = new Date().toISOString();
  const legacyIds = d.legacy_ids !== undefined && d.legacy_ids !== null
    ? (typeof d.legacy_ids === 'string' ? d.legacy_ids : JSON.stringify(d.legacy_ids))
    : null;

  const recSkus = d.recommended_skus !== undefined && d.recommended_skus !== null
    ? JSON.stringify(parseSkuArray(d.recommended_skus))
    : null;

  await env.DB.prepare(
    `INSERT INTO products (sku, type, name, family, graph_id, sales_graph_id, recommended_skus, status, isbn, stripe_product_id, legacy_ids, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      parsed.sku,
      parsed.type,
      name,
      d.family ? String(d.family).trim() : null,
      d.graph_id ? String(d.graph_id).trim() : null,
      d.sales_graph_id ? String(d.sales_graph_id).trim() : null,
      recSkus,
      status,
      d.isbn ? String(d.isbn).trim() : null,
      d.stripe_product_id ? String(d.stripe_product_id).trim() : null,
      legacyIds,
      now,
      now
    )
    .run();

  // Auto-register the product's SKU type if not yet defined so Admin SKU Types & storefront pills stay in sync
  await ensureSkuTypesTable(env.DB);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO sku_types (code, label, description, sort_order, active, created_at, updated_at)
     VALUES (?, ?, NULL, 100, 1, ?, ?)`
  )
    .bind(parsed.type, parsed.type, now, now)
    .run()
    .catch(() => {});

  if (Array.isArray(d.prices)) {
    for (const pr of d.prices) {
      const label = String(pr.label || 'Standard').trim();
      const amount = Number(pr.amount_minor);
      const billing = String(pr.billing || 'once').trim().toLowerCase();
      if (!label || !Number.isInteger(amount) || amount < 0 || !BILLINGS.includes(billing)) {
        return jsonResponse({ success: false, error: `Invalid price entry for label "${label}"` }, 400);
      }
      await env.DB.prepare(
        `INSERT INTO product_prices (sku, label, amount_minor, currency, billing, stripe_price_id, legacy_kajabi_offer, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sku, label) DO UPDATE SET
           amount_minor = excluded.amount_minor,
           currency = excluded.currency,
           billing = excluded.billing,
           stripe_price_id = excluded.stripe_price_id,
           legacy_kajabi_offer = excluded.legacy_kajabi_offer,
           active = excluded.active,
           updated_at = excluded.updated_at`
      )
        .bind(
          parsed.sku,
          label,
          amount,
          String(pr.currency || 'nok').trim().toLowerCase(),
          billing,
          pr.stripe_price_id ? String(pr.stripe_price_id).trim() : null,
          pr.legacy_kajabi_offer ? String(pr.legacy_kajabi_offer).trim() : null,
          pr.active === false ? 0 : 1,
          now,
          now
        )
        .run();
    }
  }

  return handleAdminGetProduct(parsed.sku, env);
}

async function handleAdminUpdateProduct(sku, request, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const existing = await env.DB.prepare('SELECT * FROM products WHERE sku = ?').bind(parsed.sku).first();
  if (!existing) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};

  const sets = [];
  const params = [];

  if ('name' in d) {
    const name = String(d.name || '').trim();
    if (!name) return jsonResponse({ success: false, error: 'name cannot be empty' }, 400);
    sets.push('name = ?');
    params.push(name);
  }
  if ('status' in d) {
    const status = String(d.status || '').trim().toLowerCase();
    if (!STATUSES.includes(status)) {
      return jsonResponse({ success: false, error: `Invalid status: must be one of ${STATUSES.join(', ')}` }, 400);
    }
    sets.push('status = ?');
    params.push(status);
  }
  for (const field of ['family', 'graph_id', 'sales_graph_id', 'isbn', 'stripe_product_id']) {
    if (field in d) {
      sets.push(`${field} = ?`);
      params.push(d[field] === null || d[field] === '' ? null : String(d[field]).trim());
    }
  }
  if ('recommended_skus' in d) {
    const arr = parseSkuArray(d.recommended_skus);
    sets.push('recommended_skus = ?');
    params.push(arr.length ? JSON.stringify(arr) : null);
  }
  if ('legacy_ids' in d) {
    sets.push('legacy_ids = ?');
    params.push(
      d.legacy_ids === null || d.legacy_ids === ''
        ? null
        : typeof d.legacy_ids === 'string'
        ? d.legacy_ids
        : JSON.stringify(d.legacy_ids)
    );
  }

  if (!sets.length) {
    return jsonResponse({ success: false, error: 'No updatable fields provided' }, 400);
  }

  sets.push('updated_at = ?');
  params.push(new Date().toISOString(), parsed.sku);

  await env.DB.prepare(`UPDATE products SET ${sets.join(', ')} WHERE sku = ?`).bind(...params).run();
  return handleAdminGetProduct(parsed.sku, env);
}

async function handleAdminArchiveProduct(sku, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const existing = await env.DB.prepare('SELECT sku FROM products WHERE sku = ?').bind(parsed.sku).first();
  if (!existing) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE products SET status = 'ended', updated_at = ? WHERE sku = ?").bind(now, parsed.sku).run();
  return handleAdminGetProduct(parsed.sku, env);
}

async function handleAdminUpsertPrice(sku, labelRaw, request, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);
  const label = decodeURIComponent(labelRaw || '').trim();
  if (!label) return jsonResponse({ success: false, error: 'price label is required' }, 400);

  const existing = await env.DB.prepare('SELECT sku FROM products WHERE sku = ?').bind(parsed.sku).first();
  if (!existing) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};

  const amount = Number(d.amount_minor);
  if (!Number.isInteger(amount) || amount < 0) {
    return jsonResponse({ success: false, error: 'amount_minor must be a non-negative integer (øre)' }, 400);
  }
  const billing = String(d.billing || 'once').trim().toLowerCase();
  if (!BILLINGS.includes(billing)) {
    return jsonResponse({ success: false, error: `Invalid billing: must be one of ${BILLINGS.join(', ')}` }, 400);
  }
  const currency = String(d.currency || 'nok').trim().toLowerCase();
  const active = d.active === false || d.active === 0 ? 0 : 1;
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO product_prices (sku, label, amount_minor, currency, billing, stripe_price_id, legacy_kajabi_offer, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sku, label) DO UPDATE SET
       amount_minor = excluded.amount_minor,
       currency = excluded.currency,
       billing = excluded.billing,
       stripe_price_id = COALESCE(excluded.stripe_price_id, product_prices.stripe_price_id),
       legacy_kajabi_offer = COALESCE(excluded.legacy_kajabi_offer, product_prices.legacy_kajabi_offer),
       active = excluded.active,
       updated_at = excluded.updated_at`
  )
    .bind(
      parsed.sku,
      label,
      amount,
      currency,
      billing,
      d.stripe_price_id ? String(d.stripe_price_id).trim() : null,
      d.legacy_kajabi_offer ? String(d.legacy_kajabi_offer).trim() : null,
      active,
      now,
      now
    )
    .run();

  return handleAdminGetProduct(parsed.sku, env);
}

async function handleAdminDeactivatePrice(sku, labelRaw, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);
  const label = decodeURIComponent(labelRaw || '').trim();
  if (!label) return jsonResponse({ success: false, error: 'price label is required' }, 400);

  const now = new Date().toISOString();
  const res = await env.DB.prepare(
    'UPDATE product_prices SET active = 0, updated_at = ? WHERE sku = ? AND label = ?'
  )
    .bind(now, parsed.sku, label)
    .run();

  if (!res.meta?.changes) {
    return jsonResponse({ success: false, error: 'Price label not found for SKU' }, 404);
  }
  return handleAdminGetProduct(parsed.sku, env);
}

async function handleAdminSyncStripe(sku, request, env) {
  const parsed = parseSku(sku, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const authHeader = request.headers.get('Authorization') || '';
  const callerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!callerToken) {
    return jsonResponse({ success: false, error: 'Browser session Bearer token required to call Stripe connection' }, 401);
  }

  const body = await readJson(request);
  const d = body.ok && body.data ? body.data : {};

  const row = await env.DB.prepare('SELECT * FROM products WHERE sku = ? LIMIT 1').bind(parsed.sku).first();
  if (!row) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const prices = await loadPricesForSkus(env.DB, [row.sku], true);
  const targetPrice = d.priceLabel
    ? prices.find((p) => p.label.toLowerCase() === String(d.priceLabel).trim().toLowerCase())
    : prices[0];
  if (!targetPrice || !Number.isInteger(targetPrice.amount_minor) || targetPrice.amount_minor <= 0) {
    return jsonResponse({ success: false, error: `No positive active price found for ${parsed.sku}` }, 400);
  }

  const vippsApi = String(env.VIPPS_API_BASE || 'https://api.vegvisr.org/vipps').replace(/\/+$/, '');
  const fetcher = env._stripeFetch || fetch;
  const stripeRes = await fetcher(`${vippsApi}/stripe/products`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Token': callerToken,
    },
    body: JSON.stringify({
      name: row.name,
      sku: row.sku,
      description: d.description || `${row.name} (${row.sku})`,
      amountMinor: targetPrice.amount_minor,
      currency: String(targetPrice.currency || 'nok').toUpperCase(),
      worldId: getWorldConfig(env).domain,
      ...(d.mode ? { mode: d.mode } : {}),
    }),
  });
  const stripeData = await stripeRes.json().catch(() => ({}));
  if (!stripeRes.ok || !stripeData?.product?.id || !stripeData?.product?.priceId) {
    return jsonResponse({ success: false, error: stripeData?.error || `Stripe sync failed (HTTP ${stripeRes.status})` }, stripeRes.status || 502);
  }

  const sp = stripeData.product;
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE products SET stripe_product_id = ?, updated_at = ? WHERE sku = ?')
    .bind(sp.id, now, row.sku)
    .run();
  await env.DB.prepare('UPDATE product_prices SET stripe_price_id = ?, updated_at = ? WHERE sku = ? AND label = ?')
    .bind(sp.priceId, now, row.sku, targetPrice.label)
    .run();

  const updatedRes = await handleAdminGetProduct(row.sku, env);
  const updatedJson = await updatedRes.json();
  return jsonResponse({
    success: true,
    mode: sp.mode || d.mode || 'test',
    stripe_product_id: sp.id,
    stripe_price_id: sp.priceId,
    price_label: targetPrice.label,
    product: updatedJson.product,
  });
}

// ---- Admin orders, purchases, grants, memberships ------------------------------------------------

async function handleAdminListOrders(url, env) {
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();
  const sku = (url.searchParams.get('sku') || '').trim();
  const status = (url.searchParams.get('status') || '').trim().toLowerCase();
  const limit = clampLimit(url.searchParams.get('limit'), 50, 200);

  const where = ['1 = 1'];
  const params = [];
  if (email) { where.push('LOWER(email) = ?'); params.push(email); }
  if (sku) { where.push('product_ref = ?'); params.push(sku); }
  if (status) { where.push('LOWER(status) = ?'); params.push(status); }
  params.push(limit);

  const rows = (
    await env.DB.prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .bind(...params)
      .all()
  ).results || [];

  return jsonResponse({ success: true, count: rows.length, orders: rows });
}

async function handleAdminListPurchases(url, env) {
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();
  const sku = (url.searchParams.get('sku') || '').trim();
  const source = (url.searchParams.get('source') || '').trim().toLowerCase();
  const limit = clampLimit(url.searchParams.get('limit'), 50, 200);

  const where = ['1 = 1'];
  const params = [];
  if (email) { where.push('LOWER(email) = ?'); params.push(email); }
  if (sku) { where.push('sku = ?'); params.push(sku); }
  if (source) { where.push('LOWER(source) = ?'); params.push(source); }
  params.push(limit);

  const rows = (
    await env.DB.prepare(`SELECT * FROM purchases WHERE ${where.join(' AND ')} ORDER BY COALESCE(purchased_at, imported_at) DESC LIMIT ?`)
      .bind(...params)
      .all()
  ).results || [];

  return jsonResponse({ success: true, count: rows.length, purchases: rows });
}

async function handleAdminListGrants(url, env) {
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();
  const ref = (url.searchParams.get('product_ref') || url.searchParams.get('sku') || '').trim();
  const activeOnly = url.searchParams.get('active_only') === '1' || url.searchParams.get('active_only') === 'true';
  const limit = clampLimit(url.searchParams.get('limit'), 100, 500);

  const where = ['1 = 1'];
  const params = [];
  if (email) { where.push('LOWER(email) = ?'); params.push(email); }
  if (ref) { where.push('product_ref = ?'); params.push(ref); }
  if (activeOnly) { where.push('revoked_at IS NULL'); }
  params.push(limit);

  const rows = (
    await env.DB.prepare(`SELECT * FROM grants WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .bind(...params)
      .all()
  ).results || [];

  return jsonResponse({ success: true, count: rows.length, grants: rows });
}

async function handleAdminCreateGrant(request, env, actor) {
  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};

  const email = String(d.email || '').trim().toLowerCase();
  const productRef = String(d.product_ref || '').trim();
  const kind = String(d.kind || 'product').trim().toLowerCase();
  if (!email || !productRef) {
    return jsonResponse({ success: false, error: 'email and product_ref are required' }, 400);
  }

  // If product_ref looks like a SKU, verify it exists in products.
  if (SKU_RE.test(productRef)) {
    const prod = await env.DB.prepare('SELECT sku FROM products WHERE sku = ?').bind(productRef).first();
    if (!prod) return jsonResponse({ success: false, error: `Unknown SKU: ${productRef}` }, 404);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const source = String(d.source || 'manual').trim().toLowerCase();
  const sourceRef = d.source_ref ? String(d.source_ref).trim() : id;
  const startsAt = d.starts_at ? String(d.starts_at).trim() : now;
  const endsAt = d.ends_at ? String(d.ends_at).trim() : null;

  await env.DB.prepare(
    `INSERT INTO grants (id, email, product_ref, kind, source, source_ref, starts_at, ends_at, revoked_at, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
  )
    .bind(id, email, productRef, kind, source, sourceRef, startsAt, endsAt, now, actor)
    .run();

  const created = await env.DB.prepare('SELECT * FROM grants WHERE id = ?').bind(id).first();
  return jsonResponse({ success: true, grant: created }, 201);
}

async function handleAdminRevokeGrant(id, env) {
  const now = new Date().toISOString();
  const res = await env.DB.prepare('UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(now, id)
    .run();
  if (!res.meta?.changes) {
    return jsonResponse({ success: false, error: 'Active grant not found' }, 404);
  }
  const grant = await env.DB.prepare('SELECT * FROM grants WHERE id = ?').bind(id).first();
  return jsonResponse({ success: true, grant });
}

async function handleAdminListMemberships(url, env) {
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();
  const status = (url.searchParams.get('status') || '').trim().toLowerCase();
  const limit = clampLimit(url.searchParams.get('limit'), 50, 200);

  const where = ['1 = 1'];
  const params = [];
  if (email) { where.push('LOWER(email) = ?'); params.push(email); }
  if (status) { where.push('LOWER(status) = ?'); params.push(status); }
  params.push(limit);

  const rows = (
    await env.DB.prepare(`SELECT * FROM memberships WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .bind(...params)
      .all()
  ).results || [];

  return jsonResponse({ success: true, count: rows.length, memberships: rows });
}

async function handleAdminListBooklets(url, env) {
  await ensureBookletTable(env.DB);
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();
  const status = (url.searchParams.get('status') || '').trim().toLowerCase();
  const limit = clampLimit(url.searchParams.get('limit'), 50, 200);

  const where = ['1 = 1'];
  const params = [];
  if (email) { where.push('LOWER(COALESCE(buyer_email, \'\')) LIKE ?'); params.push(`%${email}%`); }
  if (status) { where.push('LOWER(status) = ?'); params.push(status); }
  params.push(limit);

  const rows = (
    await env.DB.prepare(
      `SELECT id, order_id, buyer_email, title, skus_json, addons_json, amount_minor, subtotal_minor, discount_percent, currency, status, provider, provider_ref, created_at, updated_at
       FROM custom_booklets WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
    )
      .bind(...params)
      .all()
  ).results || [];

  const booklets = await Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      order_id: r.order_id,
      buyer_email: r.buyer_email,
      title: r.title,
      skus: parseJsonSafe(r.skus_json) || [],
      addons: parseJsonSafe(r.addons_json) || [],
      amount_minor: r.amount_minor,
      subtotal_minor: r.subtotal_minor,
      discount_percent: r.discount_percent,
      currency: r.currency,
      status: r.status,
      provider: r.provider,
      provider_ref: r.provider_ref,
      download_url: r.status === 'ready' ? await buildSignedDownloadPath(r.id, env, false) : null,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }))
  );

  return jsonResponse({ success: true, count: booklets.length, booklets });
}

// ---- Custom booklet builder handlers -------------------------------------------------------------

async function loadOppGraphsBySku(graphsDb, rows, skuPrefix = 'PRD') {
  const byGraphId = new Map();
  const bySku = new Map();
  if (!graphsDb) return { byGraphId, bySku };
  const safePrefix = String(skuPrefix || 'PRD').replace(/[^A-Z0-9]/gi, '').toUpperCase() || 'PRD';

  const explicitIds = [
    ...new Set(
      rows.flatMap((r) => [r.graph_id, r.sales_graph_id]).filter(Boolean)
    ),
  ];

  try {
    if (explicitIds.length) {
      const ph = explicitIds.map(() => '?').join(', ');
      const res = await graphsDb
        .prepare(`SELECT id, title, description, data FROM knowledge_graphs WHERE id IN (${ph})`)
        .bind(...explicitIds)
        .all();
      for (const row of res.results || []) {
        const extracted = extractPatternFromGraph(row);
        if (extracted) {
          byGraphId.set(row.id, extracted);
          if (extracted.sku) bySku.set(extracted.sku, extracted);
        }
      }
    }

    // Also discover <PREFIX>-OPP-* graphs in the world by title
    const likePattern = `%${safePrefix}-OPP-%`;
    const pilotRes = await graphsDb
      .prepare(`SELECT id, title, description, data FROM knowledge_graphs WHERE title LIKE ? LIMIT 100`)
      .bind(likePattern)
      .all();
    const skuRe = new RegExp(`\\b(${safePrefix}-OPP-\\d{4})\\b`, 'i');
    for (const row of pilotRes.results || []) {
      const extracted = extractPatternFromGraph(row);
      if (!extracted) continue;
      byGraphId.set(row.id, extracted);
      const skuMatch = skuRe.exec(String(row.title || ''));
      const skuKey = extracted.sku || (skuMatch ? skuMatch[1].toUpperCase() : null);
      if (skuKey && !bySku.has(skuKey)) {
        bySku.set(skuKey, extracted);
      }
    }
  } catch {
    // Non-fatal: fall back to product metadata without graph enrichment
  }

  return { byGraphId, bySku };
}

async function resolveBookletPatterns(env, requestedSkus = null) {
  let rows = [];
  if (Array.isArray(requestedSkus) && requestedSkus.length) {
    const placeholders = requestedSkus.map(() => '?').join(', ');
    rows =
      (
        await env.DB.prepare(
          `SELECT sku, type, name, family, graph_id, sales_graph_id, status
           FROM products WHERE type = 'OPP' AND sku IN (${placeholders})`
        )
          .bind(...requestedSkus)
          .all()
      ).results || [];
  } else {
    rows =
      (
        await env.DB.prepare(
          `SELECT sku, type, name, family, graph_id, sales_graph_id, status
           FROM products WHERE type = 'OPP' AND status IN ('active', 'draft') ORDER BY sku ASC`
        ).all()
      ).results || [];
  }

  const [prices, { byGraphId, bySku }] = await Promise.all([
    loadPricesForSkus(env.DB, rows.map((r) => r.sku), true),
    loadOppGraphsBySku(env.GRAPHS_DB, rows, getWorldConfig(env).skuPrefix),
  ]);

  const enrichedAll = attachPrices(rows, prices).map((prod) => {
    const oppGraph =
      (prod.graph_id && byGraphId.get(prod.graph_id)) || bySku.get(prod.sku) || null;
    const salesGraph = prod.sales_graph_id ? byGraphId.get(prod.sales_graph_id) : null;
    const primaryPrice =
      prod.prices.find((p) => p.amount_minor > 0) || prod.prices[0] || null;

    return {
      sku: prod.sku,
      name: prod.name,
      family: prod.family || null,
      status: prod.status,
      is_pilot: prod.status !== 'active',
      graph_id: prod.graph_id || oppGraph?.graph_id || null,
      cover_image: oppGraph?.cover_image || salesGraph?.cover_image || null,
      excerpt: oppGraph?.excerpt || salesGraph?.excerpt || null,
      pdf_url: oppGraph?.pdf_url || null,
      pdf_r2_key: oppGraph?.pdf_r2_key || null,
      has_pdf: Boolean(oppGraph?.has_pdf),
      pdf_pages: oppGraph?.pages || null,
      yarn: oppGraph?.yarn || null,
      needles: oppGraph?.needles || null,
      gauge: oppGraph?.gauge || null,
      amount_minor: primaryPrice ? primaryPrice.amount_minor : 0,
      currency: primaryPrice ? primaryPrice.currency : 'nok',
      price_label: primaryPrice ? primaryPrice.label : null,
    };
  });

  if (Array.isArray(requestedSkus) && requestedSkus.length) {
    const map = new Map(enrichedAll.map((p) => [p.sku, p]));
    return requestedSkus.map((s) => map.get(s)).filter(Boolean);
  }

  // In catalog listing: show active OPP products OR pilot draft products that have a linked OPP graph + price
  return enrichedAll.filter(
    (p) => p.amount_minor > 0 && (!p.is_pilot || Boolean(p.graph_id))
  );
}

function normalizeBookletSkus(rawSkus, prefix) {
  if (!Array.isArray(rawSkus)) return [];
  const seen = new Set();
  const out = [];
  for (const s of rawSkus) {
    const parsed = parseSku(s, prefix);
    if (!parsed || parsed.type !== 'OPP') continue;
    if (seen.has(parsed.sku)) continue;
    seen.add(parsed.sku);
    out.push(parsed.sku);
    if (out.length >= MAX_BOOKLET_PATTERNS) break;
  }
  return out;
}

async function handlePublicBookletPatterns(env) {
  const patterns = await resolveBookletPatterns(env);
  const publicPatterns = patterns.map(({ pdf_url, pdf_r2_key, ...pub }) => pub);
  const samplePricing = calculateBookletPrice([]);
  return jsonResponse(
    {
      success: true,
      world: getWorldConfig(env).domain,
      count: publicPatterns.length,
      tiers: samplePricing.tiers,
      addons: BOOKLET_ADDONS,
      patterns: publicPatterns,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' }
  );
}

async function handlePublicBookletPrice(request, env) {
  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const skus = normalizeBookletSkus(body.data?.skus, getWorldConfig(env).skuPrefix);
  const addons = Array.isArray(body.data?.addons) ? body.data.addons : [];
  if (!skus.length) {
    return jsonResponse({ success: true, pricing: calculateBookletPrice([], addons) });
  }
  const patterns = await resolveBookletPatterns(env, skus);
  if (!patterns.length) {
    return jsonResponse({ success: false, error: 'Ingen gyldige oppskrifter funnet' }, 404);
  }
  const pricing = calculateBookletPrice(patterns, addons);
  return jsonResponse({ success: true, pricing });
}

async function handlePublicBookletPreviewPdf(request, env) {
  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const skus = normalizeBookletSkus(body.data?.skus, getWorldConfig(env).skuPrefix);
  if (!skus.length) {
    return jsonResponse({ success: false, error: 'Velg minst én oppskrift for forhåndsvisning' }, 400);
  }
  const title = String(body.data?.title || 'Mitt strikkehefte').trim().slice(0, 90) || 'Mitt strikkehefte';
  const patterns = await resolveBookletPatterns(env, skus);
  if (!patterns.length) {
    return jsonResponse({ success: false, error: 'Ingen gyldige oppskrifter funnet' }, 404);
  }

  // Public preview never embeds paid full pattern PDFs; it renders cover + TOC + overview pages
  const previewPatterns = patterns.map((p) => ({ ...p, pdf_url: null, pdf_r2_key: null }));
  const { pdfBytes, pageCount } = await buildBookletPdf({
    title,
    patterns: previewPatterns,
    isPreview: true,
  });

  return new Response(pdfBytes, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="forhandsvisning-strikkehefte.pdf"',
      'X-Booklet-Pages': String(pageCount),
      'Cache-Control': 'no-store',
    },
  });
}

async function handlePublicBookletCheckout(request, env) {
  await ensureBookletTable(env.DB);
  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);

  const skus = normalizeBookletSkus(body.data?.skus, getWorldConfig(env).skuPrefix);
  if (!skus.length) {
    return jsonResponse({ success: false, error: 'Velg minst én oppskrift' }, 400);
  }

  const patterns = await resolveBookletPatterns(env, skus);
  if (patterns.length !== skus.length) {
    const found = new Set(patterns.map((p) => p.sku));
    const missing = skus.filter((s) => !found.has(s));
    return jsonResponse({ success: false, error: `Ukjente oppskrifter: ${missing.join(', ')}` }, 404);
  }

  const rawAddons = Array.isArray(body.data?.addons) ? body.data.addons : [];
  const validAddons = normalizeBookletAddons(rawAddons);
  const addonIds = validAddons.map((a) => a.id);
  const pricing = calculateBookletPrice(patterns, addonIds);
  if (pricing.total_minor <= 0) {
    return jsonResponse({ success: false, error: 'Valgte oppskrifter mangler pris' }, 400);
  }

  const id = `bk_${crypto.randomUUID().slice(0, 12)}`;
  const title = String(body.data?.title || 'Mitt strikkehefte').trim().slice(0, 90) || 'Mitt strikkehefte';
  const buyerEmail = body.data?.email ? String(body.data.email).trim().toLowerCase() : null;
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO custom_booklets
      (id, order_id, buyer_email, title, skus_json, addons_json, amount_minor, subtotal_minor, discount_percent, currency, status, provider, provider_ref, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', NULL, NULL, ?, ?)`
  )
    .bind(
      id,
      buyerEmail,
      title,
      JSON.stringify(skus),
      JSON.stringify(addonIds),
      pricing.total_minor,
      pricing.subtotal_minor,
      pricing.discount_percent,
      pricing.currency,
      now,
      now
    )
    .run();

  return jsonResponse(
    {
      success: true,
      booklet: {
        id,
        title,
        skus,
        addons: addonIds,
        amount_minor: pricing.total_minor,
        subtotal_minor: pricing.subtotal_minor,
        discount_percent: pricing.discount_percent,
        currency: pricing.currency,
        status: 'pending_payment',
      },
      pricing,
    },
    201
  );
}

async function requireAuthenticatedUser(request, env, url) {
  if (hasValidServiceKey(request, env)) {
    const email = String(url?.searchParams?.get('email') || request.headers.get('X-Actor-Email') || '').trim().toLowerCase();
    if (!email) return { ok: false, status: 400, error: 'email is required' };
    return { ok: true, email, mode: 'service' };
  }

  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const email = String(request.headers.get('X-Actor-Email') || '').trim().toLowerCase();
  if (!token || !email) {
    return { ok: false, status: 401, error: 'Authentication required (Bearer token + X-Actor-Email)' };
  }

  const dashboardBase = String(env.DASHBOARD_BASE || 'https://dashboard.vegvisr.org').replace(/\/+$/, '');
  const fetcher = env._verifyFetch || fetch;
  try {
    const res = await fetcher(`${dashboardBase}/userdata?email=${encodeURIComponent(email)}`, {
      // /userdata only returns the login token to its owner.
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return { ok: false, status: 401, error: 'Unable to verify session token' };
    const userData = await res.json();
    if (!userData?.emailVerificationToken || !timingSafeEqual(token, userData.emailVerificationToken)) {
      return { ok: false, status: 401, error: 'Invalid session token' };
    }
    return { ok: true, email, mode: 'session' };
  } catch (err) {
    return { ok: false, status: 502, error: `Auth verification failed: ${err.message}` };
  }
}

async function buildSignedDownloadPath(bookletId, env, absolute = false) {
  const cfg = getWorldConfig(env);
  const secret = String(env.COMMERCE_SERVICE_KEY || '').trim();
  const tok = secret ? await createBookletDownloadToken(bookletId, secret, 86400) : null;
  const base = absolute ? cfg.commerceOrigin : '';
  return tok
    ? `${base}/booklets/${encodeURIComponent(bookletId)}/download?token=${encodeURIComponent(tok)}`
    : `${base}/booklets/${encodeURIComponent(bookletId)}/download`;
}

async function handlePublicGetBooklet(bookletId, env) {
  await ensureBookletTable(env.DB);
  const row = await env.DB.prepare('SELECT * FROM custom_booklets WHERE id = ? LIMIT 1')
    .bind(bookletId)
    .first();
  if (!row) return jsonResponse({ success: false, error: 'Booklet not found' }, 404);
  const skus = parseJsonSafe(row.skus_json) || [];
  const addons = parseJsonSafe(row.addons_json) || [];
  return jsonResponse(
    {
      success: true,
      booklet: {
        id: row.id,
        title: row.title,
        skus,
        addons,
        amount_minor: row.amount_minor,
        subtotal_minor: row.subtotal_minor,
        discount_percent: row.discount_percent,
        currency: row.currency,
        status: row.status,
        created_at: row.created_at,
      },
    },
    200,
    { 'Cache-Control': 'no-store' }
  );
}

async function buildSignedProductDownloadPath(sku, env, absolute = false) {
  const cfg = getWorldConfig(env);
  const secret = String(env.COMMERCE_SERVICE_KEY || '').trim();
  const tok = secret ? await createBookletDownloadToken(`product:${sku}`, secret, 86400) : null;
  const base = absolute ? cfg.commerceOrigin : '';
  return tok
    ? `${base}/products/${encodeURIComponent(sku)}/download?token=${encodeURIComponent(tok)}`
    : `${base}/products/${encodeURIComponent(sku)}/download`;
}

async function resolveSingleProductGraph(env, product) {
  if (!env.GRAPHS_DB || !product) return null;
  const ids = [...new Set([product.sales_graph_id, product.graph_id].filter(Boolean))];
  try {
    if (ids.length) {
      const ph = ids.map(() => '?').join(', ');
      const res = await env.GRAPHS_DB
        .prepare(`SELECT id, title, description, data FROM knowledge_graphs WHERE id IN (${ph})`)
        .bind(...ids)
        .all();
      const byId = new Map((res.results || []).map((r) => [r.id, extractPatternFromGraph(r)]));
      const delivery = product.graph_id ? byId.get(product.graph_id) : null;
      const sales = product.sales_graph_id ? byId.get(product.sales_graph_id) : null;
      if (delivery || sales) {
        const primary = delivery?.has_pdf ? delivery : (sales?.has_pdf ? sales : (delivery || sales));
        const secondary = primary === delivery ? sales : delivery;
        return {
          ...primary,
          cover_image: primary.cover_image || secondary?.cover_image || null,
          images: primary.images?.length ? primary.images : (secondary?.images || []),
          excerpt: primary.excerpt || secondary?.excerpt || null,
        };
      }
    }
    const byTitle = await env.GRAPHS_DB
      .prepare(`SELECT id, title, description, data FROM knowledge_graphs WHERE title LIKE ? LIMIT 1`)
      .bind(`%${product.sku}%`)
      .first();
    return byTitle ? extractPatternFromGraph(byTitle) : null;
  } catch {
    return null;
  }
}

async function handleMyProducts(request, url, env) {
  const auth = await requireAuthenticatedUser(request, env, url);
  if (!auth.ok) return jsonResponse({ success: false, error: auth.error }, auth.status);

  const rows =
    (
      await env.DB.prepare(
        `SELECT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id,
                MAX(g.starts_at) AS granted_at
         FROM grants g
         JOIN products p ON p.sku = g.product_ref
         WHERE LOWER(g.email) = ? AND g.revoked_at IS NULL
         GROUP BY p.sku
         ORDER BY granted_at DESC
         LIMIT 100`
      )
        .bind(auth.email)
        .all()
    ).results || [];

  const products = await Promise.all(
    rows.map(async (r) => {
      const g = await resolveSingleProductGraph(env, r);
      const hasPdf = Boolean(g?.has_pdf);
      return {
        sku: r.sku,
        type: r.type,
        name: r.name,
        family: r.family || null,
        graph_id: r.graph_id || null,
        granted_at: r.granted_at,
        cover_image: g?.cover_image || null,
        excerpt: g?.excerpt || null,
        has_pdf: hasPdf,
        download_url: hasPdf ? await buildSignedProductDownloadPath(r.sku, env, true) : null,
      };
    })
  );

  return jsonResponse({ success: true, email: auth.email, count: products.length, products });
}

async function handleMyProductDetail(skuRaw, request, url, env) {
  const auth = await requireAuthenticatedUser(request, env, url);
  if (!auth.ok) return jsonResponse({ success: false, error: auth.error }, auth.status);

  const sku = String(skuRaw || '').trim().toUpperCase();
  if (!sku) return jsonResponse({ success: false, error: 'SKU required' }, 400);

  await ensureProgramCoursesTable(env.DB);
  const now = new Date().toISOString();
  let row = await env.DB.prepare(
    `SELECT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id,
            MAX(g.starts_at) AS granted_at
     FROM grants g
     JOIN products p ON p.sku = g.product_ref
     WHERE LOWER(g.email) = ? AND g.revoked_at IS NULL AND g.starts_at <= ? AND (g.ends_at IS NULL OR g.ends_at > ?) AND UPPER(p.sku) = ?
     GROUP BY p.sku
     LIMIT 1`
  )
    .bind(auth.email, now, now, sku)
    .first();

  if (!row) {
    // Also allow access if customer holds an active grant on a Program that includes this course SKU
    row = await env.DB.prepare(
      `SELECT p.sku, p.type, p.name, p.family, p.graph_id, p.sales_graph_id,
              MAX(g.starts_at) AS granted_at
       FROM grants g
       JOIN program_courses pc ON pc.program_sku = g.product_ref
       JOIN products p ON p.sku = pc.course_sku
       WHERE LOWER(g.email) = ? AND g.revoked_at IS NULL AND g.starts_at <= ? AND (g.ends_at IS NULL OR g.ends_at > ?) AND UPPER(p.sku) = ?
       GROUP BY p.sku
       LIMIT 1`
    )
      .bind(auth.email, now, now, sku)
      .first();
  }

  if (!row) {
    return jsonResponse({ success: false, error: 'You do not have active access to this product.' }, 403);
  }

  let graph = null;
  if (row.graph_id && env.GRAPHS_DB) {
    try {
      const gRow = await env.GRAPHS_DB.prepare('SELECT id, data FROM knowledge_graphs WHERE id = ? LIMIT 1')
        .bind(row.graph_id)
        .first();
      if (gRow?.data) {
        const parsed = typeof gRow.data === 'string' ? JSON.parse(gRow.data) : gRow.data;
        const rawNodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
        const nodes = rawNodes
          .filter((n) => n && n.visible !== false)
          .map((n) => ({
            id: n.id,
            label: n.label || '',
            type: n.type || 'fulltext',
            info: typeof n.info === 'string' ? n.info : '',
            path: n.path || null,
          }));
        graph = {
          id: gRow.id,
          title: parsed?.metadata?.title || row.name,
          description: parsed?.metadata?.description || null,
          nodes,
        };
      }
    } catch {}
  }

  const gMeta = await resolveSingleProductGraph(env, row);
  const hasPdf = Boolean(gMeta?.has_pdf);
  return jsonResponse({
    success: true,
    email: auth.email,
    product: {
      sku: row.sku,
      type: row.type,
      name: row.name,
      family: row.family || null,
      graph_id: row.graph_id || null,
      granted_at: row.granted_at,
      cover_image: gMeta?.cover_image || null,
      has_pdf: hasPdf,
      download_url: hasPdf ? await buildSignedProductDownloadPath(row.sku, env, true) : null,
    },
    graph,
  });
}

async function handleDownloadProductPdf(skuRaw, request, url, env) {
  const parsed = parseSku(skuRaw, getWorldConfig(env).skuPrefix);
  if (!parsed) return jsonResponse({ success: false, error: 'Invalid SKU format' }, 400);

  const product = await env.DB.prepare(
    'SELECT sku, type, name, graph_id, sales_graph_id FROM products WHERE sku = ? LIMIT 1'
  )
    .bind(parsed.sku)
    .first();
  if (!product) return jsonResponse({ success: false, error: 'Product not found' }, 404);

  const isServiceOrAdmin = hasValidServiceKey(request, env);
  if (!isServiceOrAdmin && product.type !== 'GRA') {
    const tokenParam = (url?.searchParams?.get('token') || '').trim();
    const secret = String(env.COMMERCE_SERVICE_KEY || '').trim();
    const hasValidToken =
      tokenParam && secret
        ? await verifyBookletDownloadToken(`product:${parsed.sku}`, tokenParam, secret)
        : false;
    if (!hasValidToken) {
      const auth = await requireAuthenticatedUser(request, env, url);
      if (!auth.ok) {
        return jsonResponse(
          { success: false, error: 'Valid download token or sign-in required to download this file' },
          401
        );
      }
      const grant = await env.DB.prepare(
        'SELECT id FROM grants WHERE LOWER(email) = ? AND product_ref = ? AND revoked_at IS NULL LIMIT 1'
      )
        .bind(auth.email, parsed.sku)
        .first();
      if (!grant) {
        return jsonResponse({ success: false, error: 'No active access to this product' }, 403);
      }
    }
  }

  const g = await resolveSingleProductGraph(env, product);
  if (!g?.has_pdf) {
    return jsonResponse({ success: false, error: 'Ingen PDF funnet for dette produktet' }, 404);
  }

  let pdfBytes = null;
  if (g.pdf_url) {
    const fetcher = env._pdfFetch || fetch;
    const res = await fetcher(g.pdf_url);
    if (res instanceof Uint8Array) {
      pdfBytes = res;
    } else if (res && res.ok) {
      pdfBytes = new Uint8Array(await res.arrayBuffer());
    }
  }
  if (!pdfBytes && g.pdf_r2_key && env.PATTERN_PDFS) {
    const obj = await env.PATTERN_PDFS.get(g.pdf_r2_key);
    if (obj) pdfBytes = new Uint8Array(await obj.arrayBuffer());
  }
  if (!pdfBytes) {
    return jsonResponse({ success: false, error: 'Kunne ikke hente PDF-filen' }, 502);
  }

  const slug =
    String(product.name || parsed.sku)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || parsed.sku.toLowerCase();

  return new Response(pdfBytes, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${slug}.pdf"`,
      'Cache-Control': 'private, no-store',
    },
  });
}

async function handleMyBooklets(request, url, env) {
  const auth = await requireAuthenticatedUser(request, env, url);
  if (!auth.ok) return jsonResponse({ success: false, error: auth.error }, auth.status);
  await ensureBookletTable(env.DB);
  const rows =
    (
      await env.DB.prepare(
        `SELECT id, title, skus_json, addons_json, amount_minor, subtotal_minor, discount_percent, currency, status, provider, created_at, updated_at
         FROM custom_booklets
         WHERE LOWER(buyer_email) = ? AND status = 'ready'
         ORDER BY created_at DESC LIMIT 50`
      )
        .bind(auth.email)
        .all()
    ).results || [];

  const booklets = await Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      title: r.title,
      skus: parseJsonSafe(r.skus_json) || [],
      addons: parseJsonSafe(r.addons_json) || [],
      amount_minor: r.amount_minor,
      subtotal_minor: r.subtotal_minor,
      discount_percent: r.discount_percent,
      currency: r.currency,
      status: r.status,
      provider: r.provider,
      download_url: await buildSignedDownloadPath(r.id, env, true),
      created_at: r.created_at,
    }))
  );

  return jsonResponse({ success: true, email: auth.email, count: booklets.length, booklets });
}

async function handleDownloadBookletPdf(bookletId, request, url, env) {
  await ensureBookletTable(env.DB);
  const row = await env.DB.prepare('SELECT * FROM custom_booklets WHERE id = ? LIMIT 1')
    .bind(bookletId)
    .first();
  if (!row) return jsonResponse({ success: false, error: 'Booklet not found' }, 404);

  const isServiceOrAdmin = hasValidServiceKey(request, env);
  if (row.status !== 'ready' && !isServiceOrAdmin) {
    return jsonResponse({ success: false, error: 'Booklet is not paid/ready for download yet' }, 403);
  }

  // Require signed download token, authenticated buyer session, or service key
  if (!isServiceOrAdmin) {
    const tokenParam = (url?.searchParams?.get('token') || '').trim();
    const secret = String(env.COMMERCE_SERVICE_KEY || '').trim();
    const hasValidToken = tokenParam && secret
      ? await verifyBookletDownloadToken(bookletId, tokenParam, secret)
      : false;
    if (!hasValidToken) {
      const auth = await requireAuthenticatedUser(request, env, url);
      const isBuyer = auth.ok && row.buyer_email && auth.email === String(row.buyer_email).toLowerCase();
      if (!isBuyer) {
        return jsonResponse(
          { success: false, error: 'Gyldig nedlastingstoken eller innlogging kreves for å laste ned heftet' },
          401
        );
      }
    }
  }

  const skus = parseJsonSafe(row.skus_json);
  if (!Array.isArray(skus) || !skus.length) {
    return jsonResponse({ success: false, error: 'Booklet has no patterns' }, 400);
  }

  const patterns = await resolveBookletPatterns(env, skus);
  const fetchR2Pdf = env.PATTERN_PDFS
    ? async (key) => {
        const obj = await env.PATTERN_PDFS.get(key);
        if (!obj) throw new Error(`Pattern PDF not found in R2: ${key}`);
        return new Uint8Array(await obj.arrayBuffer());
      }
    : null;
  const { pdfBytes, pageCount } = await buildBookletPdf({
    title: row.title,
    buyerEmail: row.buyer_email,
    patterns,
    isPreview: false,
    fetchPdf: env._pdfFetch,
    fetchR2Pdf,
  });

  const slug = String(row.title || 'strikkehefte')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'strikkehefte';

  return new Response(pdfBytes, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${slug}.pdf"`,
      'X-Booklet-Pages': String(pageCount),
      'Cache-Control': 'private, no-store',
    },
  });
}

// ---- Internal webhook fulfillment (vipps-worker -> commerce-worker) ------------------------------

async function handleInternalFulfill(request, env) {
  if (!hasValidServiceKey(request, env)) {
    return jsonResponse({ success: false, error: 'Service key required' }, 401);
  }

  const body = await readJson(request);
  if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
  const d = body.data || {};

  // Custom booklet fulfillment branch
  if (d.booklet_id) {
    await ensureBookletTable(env.DB);
    const email = String(d.email || '').trim().toLowerCase();
    const provider = String(d.provider || '').trim().toLowerCase();
    const providerRef = String(d.provider_ref || '').trim();
    const bookletId = String(d.booklet_id).trim();

    if (!email || !provider || !providerRef) {
      return jsonResponse({ success: false, error: 'email, provider, and provider_ref are required' }, 400);
    }

    const booklet = await env.DB.prepare('SELECT * FROM custom_booklets WHERE id = ? LIMIT 1')
      .bind(bookletId)
      .first();
    if (!booklet) return jsonResponse({ success: false, error: `Unknown booklet_id: ${bookletId}` }, 404);

    const skus = parseJsonSafe(booklet.skus_json);
    if (!Array.isArray(skus) || !skus.length) {
      return jsonResponse({ success: false, error: 'Booklet has no SKUs' }, 400);
    }

    const now = new Date().toISOString();
    const orderId = crypto.randomUUID();
    const amountMinor = Number.isInteger(Number(d.amount_minor)) ? Number(d.amount_minor) : booklet.amount_minor;
    const currency = String(d.currency || booklet.currency || 'nok').trim().toLowerCase();

    await env.DB.prepare(
      `INSERT INTO orders (id, email, product_ref, amount, currency, provider, provider_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)
       ON CONFLICT(provider, provider_ref) DO NOTHING`
    )
      .bind(orderId, email, bookletId, amountMinor, currency, provider, providerRef, now, now)
      .run();

    await env.DB.prepare(
      `UPDATE custom_booklets
       SET status = 'ready', buyer_email = ?, order_id = COALESCE(order_id, ?), provider = ?, provider_ref = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(email, orderId, provider, providerRef, now, bookletId)
      .run();

    for (const sku of skus) {
      const purchaseId = `${provider}:${providerRef}:${sku}`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO purchases (id, sku, email, source, ref, purchased_at, amount_minor, currency, status, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?)`
      )
        .bind(purchaseId, sku, email, provider, providerRef, now, amountMinor, currency, now)
        .run();

      await env.DB.prepare(
        `INSERT INTO grants (id, email, product_ref, kind, source, source_ref, starts_at, ends_at, revoked_at, created_at, created_by)
         VALUES (?, ?, ?, 'product', ?, ?, ?, NULL, NULL, ?, 'fulfill-booklet')
         ON CONFLICT(email, product_ref, source, source_ref) DO NOTHING`
      )
        .bind(crypto.randomUUID(), email, sku, provider, providerRef, now, now)
        .run();
    }

    const addons = parseJsonSafe(booklet.addons_json) || [];
    for (const addonId of addons) {
      await env.DB.prepare(
        `INSERT INTO grants (id, email, product_ref, kind, source, source_ref, starts_at, ends_at, revoked_at, created_at, created_by)
         VALUES (?, ?, ?, 'addon', ?, ?, ?, NULL, NULL, ?, 'fulfill-booklet')
         ON CONFLICT(email, product_ref, source, source_ref) DO NOTHING`
      )
        .bind(crypto.randomUUID(), email, `ADDON:${addonId}`, provider, providerRef, now, now)
        .run();
    }

    const signedDownloadUrl = await buildSignedDownloadPath(bookletId, env, true);

    return jsonResponse({
      success: true,
      fulfilled: {
        booklet_id: bookletId,
        email,
        skus,
        addons,
        provider,
        provider_ref: providerRef,
        download_url: signedDownloadUrl,
      },
    });
  }

  const email = String(d.email || '').trim().toLowerCase();
  const parsed = parseSku(d.sku, getWorldConfig(env).skuPrefix);
  const provider = String(d.provider || '').trim().toLowerCase();
  const providerRef = String(d.provider_ref || '').trim();

  if (!email || !parsed || !provider || !providerRef) {
    return jsonResponse({ success: false, error: 'email, valid sku, provider, and provider_ref are required' }, 400);
  }

  const product = await env.DB.prepare('SELECT sku, type, name, graph_id, sales_graph_id FROM products WHERE sku = ?').bind(parsed.sku).first();
  if (!product) return jsonResponse({ success: false, error: `Unknown SKU: ${parsed.sku}` }, 404);

  const now = new Date().toISOString();
  const amountMinor = Number.isInteger(Number(d.amount_minor)) ? Number(d.amount_minor) : null;
  const currency = String(d.currency || 'nok').trim().toLowerCase();
  const orderId = crypto.randomUUID();
  const purchaseId = `${provider}:${providerRef}:${parsed.sku}`;
  const grantId = crypto.randomUUID();

  // Idempotent order insert
  await env.DB.prepare(
    `INSERT INTO orders (id, email, product_ref, amount, currency, provider, provider_ref, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)
     ON CONFLICT(provider, provider_ref) DO NOTHING`
  )
    .bind(orderId, email, parsed.sku, amountMinor, currency, provider, providerRef, now, now)
    .run();

  // Idempotent purchase insert
  await env.DB.prepare(
    `INSERT OR IGNORE INTO purchases (id, sku, email, source, ref, purchased_at, amount_minor, currency, status, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?)`
  )
    .bind(purchaseId, parsed.sku, email, provider, providerRef, now, amountMinor, currency, now)
    .run();

  // Idempotent grant insert
  const kind = product.type === 'KUR' ? 'course' : product.type === 'PRO' ? 'program' : product.type === 'MED' ? 'membership' : 'product';
  await env.DB.prepare(
    `INSERT INTO grants (id, email, product_ref, kind, source, source_ref, starts_at, ends_at, revoked_at, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'fulfill')
     ON CONFLICT(email, product_ref, source, source_ref) DO NOTHING`
  )
    .bind(grantId, email, parsed.sku, kind, provider, providerRef, now, d.ends_at || null, now)
    .run();

  if (product.type === 'MED') {
    await env.DB.prepare(
      `INSERT INTO memberships (id, email, plan, status, provider, provider_ref, current_period_end, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)
       ON CONFLICT(provider, provider_ref) DO UPDATE SET
         status = 'active',
         current_period_end = COALESCE(excluded.current_period_end, memberships.current_period_end),
         updated_at = excluded.updated_at`
    )
      .bind(crypto.randomUUID(), email, parsed.sku, provider, providerRef, d.ends_at || null, now, now)
      .run();
  }

  const resolved = await resolveSingleProductGraph(env, product);
  const hasPdf = Boolean(resolved?.has_pdf);
  const downloadUrl = hasPdf ? await buildSignedProductDownloadPath(parsed.sku, env, true) : null;

  return jsonResponse({
    success: true,
    fulfilled: {
      email,
      sku: parsed.sku,
      provider,
      provider_ref: providerRef,
      has_pdf: hasPdf,
      pdf_url: resolved?.pdf_url || null,
      download_url: downloadUrl,
      product_page_url: `${getWorldConfig(env).commerceOrigin}/p/${encodeURIComponent(parsed.sku)}`,
      min_side_url: `${getWorldConfig(env).minsideOrigin}/`,
    },
  });
}

// ---- Main fetch router ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    try {
      // Branding JSON for <vegvisr-auth brand="auto">
      if (path === '/branding.json' && method === 'GET') {
        const cfg = getWorldConfig(env);
        return jsonResponse(
          {
            brand: {
              name: cfg.brandName,
              logoUrl: cfg.brandLogoUrl || undefined,
              slogan: cfg.brandSlogan,
            },
            theme: {
              editor: {
                fontsCssUrl: 'https://fonts.googleapis.com/css2?family=Alegreya:ital,wght@0,500;0,700;1,400&family=Alegreya+Sans:wght@400;500;700&display=swap',
                fontSans: "'Alegreya Sans', sans-serif",
                fontDisplay: 'Alegreya, serif',
                accent: cfg.brandAccent,
                ink: cfg.brandInk,
                surface: cfg.brandBg,
                scheme: 'light',
                lang: 'no',
              },
            },
          },
          200,
          { 'Cache-Control': 'public, max-age=300' }
        );
      }

      // Health
      if (path === '/health' && method === 'GET') {
        const cfg = getWorldConfig(env);
        const countRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM products').first();
        return jsonResponse({
          success: true,
          worker: cfg.workerName,
          world: cfg.domain,
          sku_prefix: cfg.skuPrefix,
          products: countRow?.n ?? 0,
        });
      }

      // Public catalog
      if (path === '/public/sku-types' && method === 'GET') {
        const sku_types = await listSkuTypes(env.DB, true);
        return jsonResponse({ success: true, world: getWorldConfig(env).domain, count: sku_types.length, sku_types });
      }
      if (path === '/public/catalog' && method === 'GET') {
        return handlePublicCatalog(url, env);
      }
      const pubProdMatch = /^\/public\/products\/([^/]+)$/.exec(path);
      if (pubProdMatch && method === 'GET') {
        return handlePublicProduct(decodeURIComponent(pubProdMatch[1]), env);
      }
      if (path === '/public/programs' && method === 'GET') {
        return handlePublicListPrograms(env);
      }
      const pubProgMatch = /^\/public\/programs\/([^/]+)$/.exec(path);
      if (pubProgMatch && method === 'GET') {
        return handlePublicGetProgram(decodeURIComponent(pubProgMatch[1]), env);
      }

      // Custom booklet builder API & PDF download
      if (path === '/public/booklet/patterns' && method === 'GET') {
        return handlePublicBookletPatterns(env);
      }
      if (path === '/public/booklet/price' && method === 'POST') {
        return handlePublicBookletPrice(request, env);
      }
      if (path === '/public/booklet/preview-pdf' && method === 'POST') {
        return handlePublicBookletPreviewPdf(request, env);
      }
      if (path === '/public/booklet/checkout' && method === 'POST') {
        return handlePublicBookletCheckout(request, env);
      }
      const pubBookletMatch = /^\/public\/booklet\/([^/]+)$/.exec(path);
      if (pubBookletMatch && method === 'GET') {
        return handlePublicGetBooklet(decodeURIComponent(pubBookletMatch[1]), env);
      }
      if (path === '/my/booklets' && method === 'GET') {
        return handleMyBooklets(request, url, env);
      }
      if (path === '/my/programs' && method === 'GET') {
        return handleMyPrograms(request, url, env);
      }
      if (path === '/my/products' && method === 'GET') {
        return handleMyProducts(request, url, env);
      }
      const myProductMatch = /^\/my\/products\/([^/]+)$/.exec(path);
      if (myProductMatch && method === 'GET') {
        return handleMyProductDetail(decodeURIComponent(myProductMatch[1]), request, url, env);
      }
      const productDownloadMatch = /^\/products\/([^/]+)\/download$/.exec(path);
      if (productDownloadMatch && method === 'GET') {
        return handleDownloadProductPdf(decodeURIComponent(productDownloadMatch[1]), request, url, env);
      }
      const bookletDownloadMatch = /^\/booklets\/([^/]+)\/download$/.exec(path);
      if (bookletDownloadMatch && method === 'GET') {
        return handleDownloadBookletPdf(decodeURIComponent(bookletDownloadMatch[1]), request, url, env);
      }

      // Internal fulfillment
      if (path === '/internal/fulfill' && method === 'POST') {
        return handleInternalFulfill(request, env);
      }

      // Embeddable commerce context script for Vegvisr graph landing pages
      if (path === '/embed.js' && method === 'GET') {
        const cfg = getWorldConfig(env);
        return new Response(renderEmbedJs(cfg), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=120',
          },
        });
      }

      // Public Storefront UI (served at / and /p/:sku)
      if (path === '/' && method === 'GET') {
        const cfg = getWorldConfig(env);
        return new Response(renderStorefrontHtml(null, cfg), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=60',
          },
        });
      }
      const storefrontProdMatch = /^\/p\/([^/]+)$/.exec(path);
      if (storefrontProdMatch && method === 'GET') {
        const cfg = getWorldConfig(env);
        return new Response(renderStorefrontHtml(decodeURIComponent(storefrontProdMatch[1]), cfg), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=60',
          },
        });
      }

      // Owner Admin UI (served at /admin)
      if (path === '/admin' && method === 'GET') {
        const cfg = getWorldConfig(env);
        return new Response(renderAdminHtml(cfg), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }

      // Admin routes (World owner + System owner only)
      if (path.startsWith('/admin/')) {
        const auth = await requireAdmin(request, env);
        if (!auth.ok) return jsonResponse({ success: false, error: auth.error }, auth.status);

        if (path === '/admin/sku-types' && method === 'GET') {
          const sku_types = await listSkuTypes(env.DB, false);
          return jsonResponse({ success: true, count: sku_types.length, sku_types });
        }
        const skuTypeMatch = /^\/admin\/sku-types\/([^/]+)$/.exec(path);
        if (skuTypeMatch && method === 'PUT') {
          const code = decodeURIComponent(skuTypeMatch[1]).trim().toUpperCase();
          if (!SKU_TYPE_CODE_RE.test(code)) {
            return jsonResponse({ success: false, error: 'SKU type code must be 2-5 uppercase letters (e.g. PRD, KUR, PROG)' }, 400);
          }
          const body = await readJson(request);
          if (!body.ok) return jsonResponse({ success: false, error: body.error }, 400);
          const d = body.data || {};
          const label = String(d.label || '').trim();
          if (!label) return jsonResponse({ success: false, error: 'label is required' }, 400);
          const description = d.description ? String(d.description).trim() : null;
          const sortOrder = Number.isInteger(Number(d.sort_order)) ? Number(d.sort_order) : 0;
          const active = d.active === false || d.active === 0 ? 0 : 1;
          const now = new Date().toISOString();
          await ensureSkuTypesTable(env.DB);
          await env.DB.prepare(
            `INSERT INTO sku_types (code, label, description, sort_order, active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(code) DO UPDATE SET
               label = excluded.label,
               description = excluded.description,
               sort_order = excluded.sort_order,
               active = excluded.active,
               updated_at = excluded.updated_at`
          )
            .bind(code, label, description, sortOrder, active, now, now)
            .run();
          const sku_types = await listSkuTypes(env.DB, false);
          return jsonResponse({ success: true, code, sku_types });
        }
        if (skuTypeMatch && method === 'DELETE') {
          const code = decodeURIComponent(skuTypeMatch[1]).trim().toUpperCase();
          await ensureSkuTypesTable(env.DB);
          await env.DB.prepare('UPDATE sku_types SET active = 0, updated_at = ? WHERE code = ?')
            .bind(new Date().toISOString(), code)
            .run();
          const sku_types = await listSkuTypes(env.DB, false);
          return jsonResponse({ success: true, code, sku_types });
        }

        if (path === '/admin/products' && method === 'GET') {
          return handleAdminListProducts(url, env);
        }
        if (path === '/admin/products' && method === 'POST') {
          return handleAdminCreateProduct(request, env);
        }
        const archiveMatch = /^\/admin\/products\/([^/]+)\/archive$/.exec(path);
        if (archiveMatch && method === 'POST') {
          return handleAdminArchiveProduct(decodeURIComponent(archiveMatch[1]), env);
        }
        const syncStripeMatch = /^\/admin\/products\/([^/]+)\/sync-stripe$/.exec(path);
        if (syncStripeMatch && method === 'POST') {
          return handleAdminSyncStripe(decodeURIComponent(syncStripeMatch[1]), request, env);
        }
        const priceMatch = /^\/admin\/products\/([^/]+)\/prices\/([^/]+)$/.exec(path);
        if (priceMatch && method === 'PUT') {
          return handleAdminUpsertPrice(decodeURIComponent(priceMatch[1]), priceMatch[2], request, env);
        }
        if (priceMatch && method === 'DELETE') {
          return handleAdminDeactivatePrice(decodeURIComponent(priceMatch[1]), priceMatch[2], env);
        }
        const adminProdMatch = /^\/admin\/products\/([^/]+)$/.exec(path);
        if (adminProdMatch && method === 'GET') {
          return handleAdminGetProduct(decodeURIComponent(adminProdMatch[1]), env);
        }
        if (adminProdMatch && method === 'PATCH') {
          return handleAdminUpdateProduct(decodeURIComponent(adminProdMatch[1]), request, env);
        }

        const adminProgCoursesMatch = /^\/admin\/programs\/([^/]+)\/courses$/.exec(path);
        if (adminProgCoursesMatch && method === 'GET') {
          return handleAdminGetProgramCourses(decodeURIComponent(adminProgCoursesMatch[1]), env);
        }
        if (adminProgCoursesMatch && method === 'PUT') {
          return handleAdminReplaceProgramCourses(decodeURIComponent(adminProgCoursesMatch[1]), request, env);
        }
        if (adminProgCoursesMatch && method === 'POST') {
          return handleAdminAddProgramCourse(decodeURIComponent(adminProgCoursesMatch[1]), request, env);
        }
        const adminProgCourseDelMatch = /^\/admin\/programs\/([^/]+)\/courses\/([^/]+)$/.exec(path);
        if (adminProgCourseDelMatch && method === 'DELETE') {
          return handleAdminRemoveProgramCourse(
            decodeURIComponent(adminProgCourseDelMatch[1]),
            decodeURIComponent(adminProgCourseDelMatch[2]),
            env
          );
        }

        if (path === '/admin/orders' && method === 'GET') {
          return handleAdminListOrders(url, env);
        }
        if (path === '/admin/purchases' && method === 'GET') {
          return handleAdminListPurchases(url, env);
        }
        if (path === '/admin/grants' && method === 'GET') {
          return handleAdminListGrants(url, env);
        }
        if (path === '/admin/grants' && method === 'POST') {
          return handleAdminCreateGrant(request, env, auth.actor);
        }
        const revokeMatch = /^\/admin\/grants\/([^/]+)\/revoke$/.exec(path);
        if (revokeMatch && method === 'POST') {
          return handleAdminRevokeGrant(decodeURIComponent(revokeMatch[1]), env);
        }
        if (path === '/admin/memberships' && method === 'GET') {
          return handleAdminListMemberships(url, env);
        }
        if (path === '/admin/admins' && method === 'GET') {
          return handleAdminListAdmins(env, auth);
        }
        if (path === '/admin/admins' && method === 'POST') {
          return handleAdminSaveAdmin(request, env, auth);
        }
        const delAdminMatch = /^\/admin\/admins\/([^/]+)$/.exec(path);
        if (delAdminMatch && method === 'DELETE') {
          return handleAdminRemoveAdmin(decodeURIComponent(delAdminMatch[1]), env, auth);
        }
        if (path === '/admin/booklets' && method === 'GET') {
          return handleAdminListBooklets(url, env);
        }
        if (path === '/admin/graphs' && method === 'GET') {
          if (!env.GRAPHS_DB) return jsonResponse({ success: true, count: 0, graphs: [] });
          const q = (url.searchParams.get('q') || '').trim().toLowerCase();
          const res = q
            ? await env.GRAPHS_DB.prepare('SELECT id, title, updated_at FROM knowledge_graphs WHERE LOWER(title) LIKE ? OR LOWER(id) LIKE ? ORDER BY updated_at DESC LIMIT 100').bind(`%${q}%`, `%${q}%`).all()
            : await env.GRAPHS_DB.prepare('SELECT id, title, updated_at FROM knowledge_graphs ORDER BY updated_at DESC LIMIT 200').all();
          const graphs = res.results || [];
          return jsonResponse({ success: true, count: graphs.length, graphs });
        }
      }

      return jsonResponse({ success: false, error: 'Not found' }, 404);
    } catch (err) {
      return jsonResponse({ success: false, error: err?.message || 'Internal error' }, 500);
    }
  },
};
