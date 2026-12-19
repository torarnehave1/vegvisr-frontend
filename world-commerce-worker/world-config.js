// Centralized brand & domain configuration for any World Commerce Worker instance.
export function getWorldConfig(env = {}) {
  const domain = String(env.WORLD_DOMAIN || 'example.org').trim().toLowerCase();
  const skuPrefix = String(env.SKU_PREFIX || domain.replace(/[^a-z]/gi, '').slice(0, 3) || 'PRD').trim().toUpperCase();
  const brandName = String(env.BRAND_NAME || domain).trim();
  const brandSlogan = String(env.BRAND_SLOGAN || 'Digital Store').trim();
  const brandLogoUrl = String(env.BRAND_LOGO_URL || '').trim();
  const brandAccent = String(env.BRAND_ACCENT || '#3b82f6').trim();
  const brandInk = String(env.BRAND_INK || '#1e293b').trim();
  const brandBg = String(env.BRAND_BG || '#f8fafc').trim();
  const contactEmail = String(env.CONTACT_EMAIL || `post@${domain}`).trim();
  const commerceOrigin = String(env.COMMERCE_ORIGIN || `https://commerce.${domain}`).trim().replace(/\/+$/, '');
  const minsideOrigin = String(env.MINSIDE_ORIGIN || `https://minside.${domain}`).trim().replace(/\/+$/, '');
  const editorOrigin = String(env.EDITOR_ORIGIN || `https://editor.${domain}`).trim().replace(/\/+$/, '');
  const workerName = String(env.WORKER_NAME || `${domain.split('.')[0]}-commerce-worker`).trim();
  const vippsApiBase = String(env.VIPPS_API_BASE || 'https://api.vegvisr.org/vipps').trim().replace(/\/+$/, '');

  return {
    domain,
    skuPrefix,
    brandName,
    brandSlogan,
    brandLogoUrl,
    brandAccent,
    brandInk,
    brandBg,
    contactEmail,
    commerceOrigin,
    minsideOrigin,
    editorOrigin,
    workerName,
    vippsApiBase,
  };
}

/**
 * Applies World branding substitutions cleanly to the base UI HTML/JS templates.
 * Keeps templates 100% reusable across any World without duplicating 2,500+ lines of UI.
 */
export function applyWorldTemplate(htmlOrJs, cfg) {
  let out = String(htmlOrJs || '');
  out = out
    .replaceAll('https://commerce.sodesign.no', cfg.commerceOrigin)
    .replaceAll('https://minside.sodesign.no', cfg.minsideOrigin)
    .replaceAll('https://editor.sodesign.no', cfg.editorOrigin)
    .replaceAll("WORLD = 'sodesign.no'", `WORLD = '${cfg.domain}'`)
    .replaceAll('WORLD = "sodesign.no"', `WORLD = "${cfg.domain}"`)
    .replaceAll('post@sodesign.no', cfg.contactEmail)
    .replaceAll('Stine Oksvold Design', cfg.brandName)
    .replaceAll('sodesign.no', cfg.domain)
    .replaceAll('#a3386b', cfg.brandAccent);

  if (cfg.brandLogoUrl) {
    out = out.replaceAll(
      'https://vegvisr.imgix.net/1790371018515-1.png?w=180&h=180&fit=fill&fill=solid&fill-color=ffffff',
      cfg.brandLogoUrl
    );
  }
  return out;
}
