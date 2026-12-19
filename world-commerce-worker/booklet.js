import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

// Tiered booklet discounts aligned with sodesign.no HEF pricing (150–350 kr vs OPP 60–75 kr)
export const BOOKLET_TIERS = [
  { minCount: 8, discountPercent: 35 },
  { minCount: 5, discountPercent: 25 },
  { minCount: 3, discountPercent: 15 },
  { minCount: 1, discountPercent: 0 },
];

export const MAX_BOOKLET_PATTERNS = 25;

// Complete-offer add-ons aligned with AlivenessLAB × sodesign.no strategy
export const BOOKLET_ADDONS = [
  {
    id: '1on1-quick',
    label: '1-1 strikkehjelp med Stine (25 min)',
    description: 'Personlig videoøkt om garnvalg, passform eller teknikk til heftet ditt.',
    amount_minor: 49000,
    currency: 'nok',
    category: '1on1',
  },
  {
    id: 'sam-cohort',
    label: 'Samstrikk (SAM) – strikk sammen i gruppe',
    description: 'Bli med i neste felles strikkegruppe med live økter og chat på Min side.',
    amount_minor: 59000,
    currency: 'nok',
    category: 'sam',
  },
];

const ADDONS_BY_ID = new Map(BOOKLET_ADDONS.map((a) => [a.id, a]));

export function normalizeBookletAddons(rawAddons) {
  if (!Array.isArray(rawAddons)) return [];
  const seen = new Set();
  const out = [];
  for (const id of rawAddons) {
    const key = String(id || '').trim();
    if (ADDONS_BY_ID.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(ADDONS_BY_ID.get(key));
    }
  }
  return out;
}

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeStrEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function signBookletPayload(payload, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

export async function createBookletDownloadToken(bookletId, secret, ttlSec = 86400) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret || !bookletId) return null;
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSec) || 86400);
  const sig = await signBookletPayload(`${bookletId}:${exp}`, cleanSecret);
  return `${exp}.${sig}`;
}

export async function verifyBookletDownloadToken(bookletId, token, secret) {
  const cleanSecret = String(secret || '').trim();
  if (!cleanSecret || !bookletId || !token) return false;
  const parts = String(token).trim().split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await signBookletPayload(`${bookletId}:${exp}`, cleanSecret);
  return timingSafeStrEqual(parts[1], expected);
}

let bookletTableEnsured = false;

export async function ensureBookletTable(db) {
  if (bookletTableEnsured) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS custom_booklets (
        id TEXT PRIMARY KEY,
        order_id TEXT,
        buyer_email TEXT,
        title TEXT NOT NULL,
        skus_json TEXT NOT NULL,
        addons_json TEXT,
        amount_minor INTEGER NOT NULL,
        subtotal_minor INTEGER NOT NULL,
        discount_percent INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'nok',
        status TEXT NOT NULL DEFAULT 'pending_payment',
        provider TEXT,
        provider_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE custom_booklets ADD COLUMN addons_json TEXT`).run();
  } catch {
    // Column already exists
  }
  bookletTableEnsured = true;
}

export function resetBookletTableCacheForTest() {
  bookletTableEnsured = false;
}

/**
 * Pure server-side pricing for a custom booklet (patterns + optional complete-offer add-ons).
 * @param {Array<{ sku: string, name: string, amount_minor: number, currency?: string }>} items
 * @param {string[]} [addonIds]
 */
export function calculateBookletPrice(items, addonIds = []) {
  const list = Array.isArray(items) ? items : [];
  const count = list.length;
  const currency = (list[0]?.currency || 'nok').toLowerCase();

  let subtotalMinor = 0;
  const lineItems = list.map((it) => {
    const amt = Math.max(0, Math.round(Number(it.amount_minor) || 0));
    subtotalMinor += amt;
    return {
      sku: it.sku,
      name: it.name,
      amount_minor: amt,
      currency: (it.currency || currency).toLowerCase(),
    };
  });

  const tier = BOOKLET_TIERS.find((t) => count >= t.minCount) || { minCount: 1, discountPercent: 0 };
  const discountPercent = count > 0 ? tier.discountPercent : 0;

  // Round pattern payable amount to whole NOK (100 øre) so prices look clean (e.g. 166 kr)
  const rawPatternsTotal = (subtotalMinor * (100 - discountPercent)) / 100;
  const patternsTotalMinor = discountPercent > 0 ? Math.round(rawPatternsTotal / 100) * 100 : subtotalMinor;
  const discountMinor = Math.max(0, subtotalMinor - patternsTotalMinor);

  const selectedAddons = normalizeBookletAddons(addonIds);
  const addonsTotalMinor = selectedAddons.reduce((sum, a) => sum + a.amount_minor, 0);
  const totalMinor = patternsTotalMinor + addonsTotalMinor;

  // Next discount tier hint for UI
  const ascendingTiers = [...BOOKLET_TIERS].sort((a, b) => a.minCount - b.minCount);
  const next = ascendingTiers.find((t) => t.minCount > count && t.discountPercent > discountPercent) || null;
  const nextTier = next
    ? { needed: next.minCount - count, min_count: next.minCount, discount_percent: next.discountPercent }
    : null;

  return {
    count,
    currency,
    subtotal_minor: subtotalMinor,
    discount_percent: discountPercent,
    discount_minor: discountMinor,
    patterns_total_minor: patternsTotalMinor,
    addons_total_minor: addonsTotalMinor,
    addons: selectedAddons,
    total_minor: totalMinor,
    next_tier: nextTier,
    tiers: ascendingTiers.filter((t) => t.discountPercent > 0).map((t) => ({
      min_count: t.minCount,
      discount_percent: t.discountPercent,
    })),
    items: lineItems,
  };
}

function parseJsonSafe(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractImageUrlsFromText(text) {
  const urls = [];
  const mdRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = mdRe.exec(String(text || ''))) !== null) urls.push(m[1]);
  return urls;
}

export function extractPdfUrlsFromText(text) {
  const urls = [];
  const seen = new Set();
  const add = (u) => {
    const clean = String(u || '').trim().replace(/[),.;]+$/, '');
    if (/^https?:\/\/\S+\.pdf(?:\?\S*)?$/i.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      urls.push(clean);
    }
  };
  const s = String(text || '');
  const mdLinkRe = /\[[^\]]*\]\((https?:\/\/[^)\s]+\.pdf(?:\?[^)\s]*)?)\)/gi;
  let m;
  while ((m = mdLinkRe.exec(s)) !== null) add(m[1]);
  const bareRe = /\b(https?:\/\/[^\s<>"')`]+\.pdf(?:\?[^\s<>"')`]*)?)/gi;
  while ((m = bareRe.exec(s)) !== null) add(m[1]);
  return urls;
}

export function stripPdfLinksFromMarkdown(text) {
  let out = String(text || '');
  // Remove markdown links whose target is a .pdf URL
  out = out.replace(/\[[^\]]*\]\(https?:\/\/[^)\s]+\.pdf(?:\?[^)\s]*)?\)/gi, '');
  // Remove bare .pdf URLs
  out = out.replace(/https?:\/\/[^\s<>"')`]+\.pdf(?:\?[^\s<>"')`]*)?/gi, '');
  // Clean up any empty bullet/label lines left behind
  out = out.replace(/^\s*[-*]\s*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return out;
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

/**
 * Extracts pattern metadata, cover image, excerpt, and PDF link from a Vegvisr OPP graph row.
 */
export function extractPatternFromGraph(graphRow) {
  if (!graphRow) return null;
  const parsed = parseJsonSafe(graphRow.data) || {};
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];

  let pdfUrl = null;
  let pdfR2Key = null;
  let pages = null;
  let canvaDesignId = null;
  let skuFromMeta = null;
  let yarn = null;
  let needles = null;
  let gauge = null;
  let excerpt = null;
  const images = [];
  const seenImg = new Set();

  const addImg = (u) => {
    const clean = String(u || '').trim();
    if (/^https?:\/\//i.test(clean) && !seenImg.has(clean)) {
      seenImg.add(clean);
      images.push(clean);
    }
  };

  for (const n of nodes) {
    if (!n || n.visible === false) continue;
    const t = String(n.type || 'fulltext').toLowerCase();
    const id = String(n.id || '').toLowerCase();
    const meta = n.metadata && typeof n.metadata === 'object' ? n.metadata : {};

    if (!skuFromMeta && typeof meta.sku === 'string' && meta.sku.trim()) {
      skuFromMeta = meta.sku.trim().toUpperCase();
    }
    if (!yarn && typeof meta.yarn === 'string' && meta.yarn.trim()) yarn = meta.yarn.trim();
    if (!needles && typeof meta.needles === 'string' && meta.needles.trim()) needles = meta.needles.trim();
    if (!gauge && typeof meta.gauge === 'string' && meta.gauge.trim()) gauge = meta.gauge.trim();

    // Direct .pdf URL in any node's path (e.g. link / file / document / portfolio node)
    if (!pdfUrl && typeof n.path === 'string' && /^https?:\/\/\S+\.pdf(?:\?\S*)?$/i.test(n.path.trim())) {
      pdfUrl = n.path.trim();
    }

    if (id === 'opp-pdf' || t === 'data-node') {
      const infoJson = parseJsonSafe(n.info);
      const src = { ...(infoJson && typeof infoJson === 'object' ? infoJson : {}), ...meta };
      if (!pdfUrl && typeof src.pdfUrl === 'string' && /^https?:\/\//i.test(src.pdfUrl.trim())) {
        pdfUrl = src.pdfUrl.trim();
      }
      if (!pdfUrl && typeof n.info === 'string') {
        const found = extractPdfUrlsFromText(n.info);
        if (found.length) pdfUrl = found[0];
      }
      if (!pdfR2Key && typeof src.pdfR2Key === 'string' && src.pdfR2Key.trim()) {
        pdfR2Key = src.pdfR2Key.trim();
      }
      if (pages === null && Number.isFinite(Number(src.pages)) && Number(src.pages) > 0) {
        pages = Math.round(Number(src.pages));
      }
      if (!canvaDesignId && typeof src.canvaDesignId === 'string' && src.canvaDesignId.trim()) {
        canvaDesignId = src.canvaDesignId.trim();
      }
      continue;
    }

    if (['image', 'markdown-image', 'portfolio-image'].includes(t)) {
      if (n.path) addImg(n.path);
      for (const u of extractImageUrlsFromText(n.info)) addImg(u);
      continue;
    }

    // Plain Markdown / text / link nodes: extract images, plain .pdf links, and excerpt
    if (n.info) {
      for (const u of extractImageUrlsFromText(n.info)) addImg(u);
      if (!pdfUrl) {
        const foundPdfs = extractPdfUrlsFromText(n.info);
        if (foundPdfs.length) pdfUrl = foundPdfs[0];
      }
      if (['fulltext', 'info'].includes(t) && !excerpt) {
        excerpt = stripMarkdownToExcerpt(stripPdfLinksFromMarkdown(n.info));
      }
    }
  }

  if (!excerpt && graphRow.description) {
    excerpt = stripMarkdownToExcerpt(graphRow.description);
  }

  return {
    graph_id: graphRow.id || null,
    title: graphRow.title || null,
    sku: skuFromMeta,
    cover_image: images[0] || null,
    images,
    excerpt,
    pdf_url: pdfUrl,
    pdf_r2_key: pdfR2Key,
    pages,
    canva_design_id: canvaDesignId,
    yarn,
    needles,
    gauge,
    has_pdf: Boolean(pdfUrl || pdfR2Key),
  };
}

/**
 * Sanitizes text to WinAnsi-safe characters (preserving Norwegian æøåÆØÅ and common punctuation)
 * so pdf-lib StandardFonts never throws on unexpected Unicode characters.
 */
function toWinAnsi(input) {
  return String(input || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF\u2013]/g, '');
}

function wrapText(text, font, size, maxWidth) {
  const words = toWinAnsi(text).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let line = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${line} ${words[i]}`;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
    } else {
      lines.push(line);
      line = words[i];
    }
  }
  lines.push(line);
  return lines;
}

/**
 * Generates a clean 1-page fallback/overview PDF for a pattern when its PDF file
 * has not yet been uploaded to R2/URL (enables immediate end-to-end testing).
 */
async function createPatternPlaceholderDoc(pattern) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const fontSerif = await doc.embedFont(StandardFonts.TimesRomanBold);
  const fontSans = await doc.embedFont(StandardFonts.Helvetica);
  const fontSansBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const accent = rgb(0.639, 0.22, 0.42); // #a3386b
  const ink = rgb(0.169, 0.204, 0.271); // #2b3445
  const muted = rgb(0.39, 0.44, 0.51);
  const cream = rgb(0.984, 0.969, 0.961); // #fbf7f5

  page.drawRectangle({ x: 0, y: 785, width: 595.28, height: 56.89, color: cream });
  page.drawRectangle({ x: 0, y: 783, width: 595.28, height: 2, color: accent });

  page.drawText(toWinAnsi('STINE OKSVOLD DESIGN  ·  OPPSKRIFT'), {
    x: 54,
    y: 808,
    size: 10,
    font: fontSansBold,
    color: accent,
  });

  page.drawText(toWinAnsi(pattern.sku || ''), {
    x: 455,
    y: 808,
    size: 10,
    font: fontSans,
    color: muted,
  });

  let y = 720;
  const titleLines = wrapText(pattern.name || pattern.sku || 'Oppskrift', fontSerif, 28, 485);
  for (const line of titleLines) {
    page.drawText(line, { x: 54, y, size: 28, font: fontSerif, color: ink });
    y -= 36;
  }

  y -= 10;
  if (pattern.excerpt) {
    const descLines = wrapText(pattern.excerpt, fontSans, 12, 485);
    for (const line of descLines.slice(0, 10)) {
      page.drawText(line, { x: 54, y, size: 12, font: fontSans, color: ink });
      y -= 18;
    }
  }

  y -= 24;
  page.drawRectangle({ x: 54, y: y - 76, width: 487, height: 84, color: cream, borderColor: accent, borderWidth: 1 });
  page.drawText(toWinAnsi('PDF-oppskrift kobles til fra oppskriftsgrafen'), {
    x: 70,
    y: y - 16,
    size: 12,
    font: fontSansBold,
    color: accent,
  });
  page.drawText(
    toWinAnsi('Når PDF-filen er lastet opp i opp-pdf-noden for denne oppskriften, flettes'),
    { x: 70, y: y - 36, size: 10.5, font: fontSans, color: ink }
  );
  page.drawText(
    toWinAnsi('hele oppskriften automatisk inn på denne plassen i heftet.'),
    { x: 70, y: y - 52, size: 10.5, font: fontSans, color: ink }
  );

  if (pattern.graph_id) {
    page.drawText(toWinAnsi(`Vegvisr-graf: ${pattern.graph_id}`), {
      x: 54,
      y: 72,
      size: 9,
      font: fontSans,
      color: muted,
    });
  }

  page.drawText(toWinAnsi('sodesign.no · Stine Oksvold Design'), {
    x: 54,
    y: 44,
    size: 9,
    font: fontSans,
    color: muted,
  });

  return doc;
}

/**
 * Merges cover page + table of contents + each pattern's PDF into a single downloadable PDF.
 * @param {{
 *   title?: string,
 *   buyerEmail?: string | null,
 *   patterns: Array<{ sku: string, name: string, excerpt?: string | null, pdf_url?: string | null, graph_id?: string | null }>,
 *   fetchPdf?: (url: string) => Promise<ArrayBuffer | Uint8Array>,
 *   isPreview?: boolean
 * }} opts
 */
export async function buildBookletPdf(opts) {
  const title = (opts.title || 'Mitt strikkehefte').trim().slice(0, 90) || 'Mitt strikkehefte';
  const patterns = Array.isArray(opts.patterns) ? opts.patterns : [];
  if (!patterns.length) {
    throw new Error('At least one pattern is required to build a booklet PDF');
  }

  const defaultFetchPdf = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch pattern PDF (${res.status}): ${url}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const fetchPdf = opts.fetchPdf || defaultFetchPdf;

  // 1. Load each pattern PDF (prefer pdf_url from Photos album first, fallback to private R2 key, else placeholder)
  const fetchR2Pdf = typeof opts.fetchR2Pdf === 'function' ? opts.fetchR2Pdf : null;
  const loadedPatterns = [];
  for (const pat of patterns) {
    let srcDoc = null;
    let usedPlaceholder = false;
    if (pat.pdf_url) {
      try {
        const bytes = await fetchPdf(pat.pdf_url);
        srcDoc = await PDFDocument.load(bytes);
      } catch (err) {
        if (!opts.isPreview && !pat.pdf_r2_key) throw err;
      }
    }
    if (!srcDoc && pat.pdf_r2_key && fetchR2Pdf) {
      try {
        const bytes = await fetchR2Pdf(pat.pdf_r2_key);
        srcDoc = await PDFDocument.load(bytes);
      } catch (err) {
        if (!opts.isPreview) throw err;
      }
    }
    if (!srcDoc) {
      usedPlaceholder = true;
      srcDoc = await createPatternPlaceholderDoc(pat);
    }
    loadedPatterns.push({
      pattern: pat,
      doc: srcDoc,
      pageCount: srcDoc.getPageCount(),
      usedPlaceholder,
    });
  }

  // 2. Create final merged document
  const outDoc = await PDFDocument.create();
  outDoc.setTitle(toWinAnsi(title));
  outDoc.setAuthor('Stine Oksvold Design');
  outDoc.setSubject('Personlig strikkehefte fra sodesign.no');

  const fontSerifBold = await outDoc.embedFont(StandardFonts.TimesRomanBold);
  const fontSerif = await outDoc.embedFont(StandardFonts.TimesRoman);
  const fontSans = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontSansBold = await outDoc.embedFont(StandardFonts.HelveticaBold);

  const accent = rgb(0.639, 0.22, 0.42); // #a3386b
  const ink = rgb(0.169, 0.204, 0.271); // #2b3445
  const muted = rgb(0.42, 0.46, 0.53);
  const cream = rgb(0.984, 0.969, 0.961); // #fbf7f5
  const lineCol = rgb(0.89, 0.84, 0.82);

  // Page 1: Cover page
  const cover = outDoc.addPage([595.28, 841.89]);
  cover.drawRectangle({ x: 0, y: 0, width: 595.28, height: 841.89, color: cream });
  cover.drawRectangle({ x: 0, y: 822, width: 595.28, height: 19.89, color: accent });
  cover.drawRectangle({ x: 0, y: 0, width: 595.28, height: 12, color: accent });

  cover.drawText(toWinAnsi('STINE OKSVOLD DESIGN'), {
    x: 64,
    y: 748,
    size: 12,
    font: fontSansBold,
    color: accent,
  });
  cover.drawText(toWinAnsi(opts.isPreview ? 'FORHÅNDSVISNING · PERSONLIG STRIKKEHEFTE' : 'PERSONLIG STRIKKEHEFTE'), {
    x: 64,
    y: 728,
    size: 10,
    font: fontSans,
    color: muted,
  });

  // Title block
  let ty = 630;
  const coverTitleLines = wrapText(title, fontSerifBold, 38, 468);
  for (const line of coverTitleLines.slice(0, 4)) {
    cover.drawText(line, { x: 64, y: ty, size: 38, font: fontSerifBold, color: ink });
    ty -= 46;
  }

  cover.drawRectangle({ x: 64, y: ty - 8, width: 72, height: 3, color: accent });

  const countLabel = `${loadedPatterns.length} ${loadedPatterns.length === 1 ? 'oppskrift' : 'oppskrifter'}`;
  const dateStr = new Date().toISOString().slice(0, 10);
  cover.drawText(toWinAnsi(`${countLabel}  ·  Laget ${dateStr}`), {
    x: 64,
    y: ty - 38,
    size: 12,
    font: fontSans,
    color: muted,
  });

  // Mini list of included patterns on cover
  let ly = ty - 86;
  cover.drawText(toWinAnsi('OPPSKRIFTER I DETTE HEFTET'), {
    x: 64,
    y: ly,
    size: 9.5,
    font: fontSansBold,
    color: accent,
  });
  ly -= 22;
  for (const item of loadedPatterns.slice(0, 12)) {
    if (ly < 110) break;
    cover.drawText(toWinAnsi(`•  ${item.pattern.name}`), {
      x: 64,
      y: ly,
      size: 12.5,
      font: fontSerif,
      color: ink,
    });
    ly -= 22;
  }
  if (loadedPatterns.length > 12) {
    cover.drawText(toWinAnsi(`+ ${loadedPatterns.length - 12} flere oppskrifter`), {
      x: 64,
      y: ly,
      size: 11,
      font: fontSans,
      color: muted,
    });
  }

  if (opts.buyerEmail) {
    cover.drawText(toWinAnsi(`Laget for: ${opts.buyerEmail}`), {
      x: 64,
      y: 74,
      size: 9.5,
      font: fontSans,
      color: muted,
    });
  }
  cover.drawText(toWinAnsi('sodesign.no  ·  Alle rettigheter forbeholdt Stine Oksvold Design'), {
    x: 64,
    y: 48,
    size: 9.5,
    font: fontSans,
    color: muted,
  });

  // Page 2: Table of Contents
  const tocPage = outDoc.addPage([595.28, 841.89]);
  tocPage.drawRectangle({ x: 0, y: 822, width: 595.28, height: 19.89, color: accent });

  tocPage.drawText(toWinAnsi('INNHOLDSFORTEGNELSE'), {
    x: 64,
    y: 754,
    size: 10.5,
    font: fontSansBold,
    color: accent,
  });
  tocPage.drawText(toWinAnsi(title), {
    x: 64,
    y: 724,
    size: 22,
    font: fontSerifBold,
    color: ink,
  });
  tocPage.drawLine({ start: { x: 64, y: 706 }, end: { x: 531, y: 706 }, thickness: 1, color: lineCol });

  const tocEntries = [];
  let currentPageNumber = 3; // Page 1 = cover, Page 2 = TOC
  let tocY = 672;

  for (let idx = 0; idx < loadedPatterns.length; idx++) {
    const item = loadedPatterns[idx];
    const startPage = currentPageNumber;
    const endPage = startPage + item.pageCount - 1;
    tocEntries.push({
      index: idx + 1,
      sku: item.pattern.sku,
      name: item.pattern.name,
      start_page: startPage,
      end_page: endPage,
      pages: item.pageCount,
      placeholder: item.usedPlaceholder,
    });

    if (tocY >= 90) {
      const label = toWinAnsi(`${idx + 1}.  ${item.pattern.name}`);
      const pageStr = toWinAnsi(String(startPage));
      tocPage.drawText(label, { x: 64, y: tocY, size: 13, font: fontSerif, color: ink });
      const pageW = fontSansBold.widthOfTextAtSize(pageStr, 12);
      tocPage.drawText(pageStr, { x: 531 - pageW, y: tocY, size: 12, font: fontSansBold, color: accent });
      tocPage.drawLine({
        start: { x: 64, y: tocY - 8 },
        end: { x: 531, y: tocY - 8 },
        thickness: 0.5,
        color: lineCol,
      });
      tocY -= 30;
    }

    currentPageNumber += item.pageCount;
  }

  tocPage.drawText(toWinAnsi('Side 2'), { x: 500, y: 44, size: 9, font: fontSans, color: muted });

  // 3. Copy pattern pages in customer's chosen order
  for (const item of loadedPatterns) {
    const indices = item.doc.getPageIndices();
    const copied = await outDoc.copyPages(item.doc, indices);
    for (const p of copied) {
      outDoc.addPage(p);
    }
  }

  const pdfBytes = await outDoc.save();
  return {
    pdfBytes,
    pageCount: outDoc.getPageCount(),
    toc: tocEntries,
  };
}
