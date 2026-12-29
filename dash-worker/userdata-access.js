/**
 * Who may read what from /userdata. Shared by dash-worker and main-worker.
 *
 * emailVerificationToken is the login token of an account, so it must never go to someone who only
 * knows the e-mail address.
 *
 *   owner   sends the account's own token: everything
 *   fresh   a sign-in link or SMS code for the account was accepted within the last minute: the
 *           token and what an app needs to start a session. The apps verify the link and then call
 *           /userdata without a token. Once they all use `apiToken` from /login/magic/verify,
 *           this level can be removed.
 *   public  everyone else: role, bio and picture only
 */
const FRESH_SECONDS = 60

export function tokenFrom(request) {
  const auth = request.headers.get('Authorization') || ''
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim() || null
  const header = (request.headers.get('X-API-Token') || '').trim()
  if (header) return header
  const cookie = (request.headers.get('Cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('vegvisr_token='))
  if (!cookie) return null
  try {
    return decodeURIComponent(cookie.slice('vegvisr_token='.length)) || null
  } catch {
    return null
  }
}

export async function callerFrom(db, request) {
  const token = tokenFrom(request)
  if (!token) return null
  return db
    .prepare('SELECT email, Role AS role FROM config WHERE emailVerificationToken = ? LIMIT 1')
    .bind(token)
    .first()
}

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()

export async function isOwner(db, request, email) {
  const caller = await callerFrom(db, request)
  return Boolean(caller && email && same(caller.email, email))
}

async function signedInJustNow(db, email) {
  const now = Date.now()
  const phone = await db
    .prepare('SELECT 1 AS ok FROM config WHERE email = ? AND phone_verified_at BETWEEN ? AND ?')
    .bind(email, Math.floor(now / 1000) - FRESH_SECONDS, Math.floor(now / 1000) + 5)
    .first()
  if (phone) return true
  try {
    const link = await db
      .prepare(
        'SELECT 1 AS ok FROM login_magic_links WHERE lower(email) = lower(?) AND used = 1 AND used_at BETWEEN ? AND ? LIMIT 1',
      )
      .bind(email, new Date(now - FRESH_SECONDS * 1000).toISOString(), new Date(now + 5000).toISOString())
      .first()
    return Boolean(link)
  } catch (error) {
    console.error('login_magic_links lookup failed:', error.message)
    return false
  }
}

export async function accessLevel(db, request, email) {
  if (await isOwner(db, request, email)) return 'owner'
  return (await signedInJustNow(db, email)) ? 'fresh' : 'public'
}

/** Cuts a full /userdata response down to what the level allows. The shape stays the same. */
export function limitUserdata(full, level) {
  if (level === 'owner') return full
  const profile = full.data?.profile || {}
  if (level === 'fresh') {
    return { ...full, data: { profile, settings: {}, branding: full.data?.branding || {} } }
  }
  return {
    ...full,
    user_id: null,
    emailVerificationToken: null,
    phone: null,
    phoneVerifiedAt: null,
    data: { profile: {}, settings: {} },
  }
}
