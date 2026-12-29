/**
 * Counters for login codes, kept in the gateway's own D1 database (env.DB).
 * Keys are hashed by the caller, so no phone number or e-mail is stored here.
 */
export const MAX_SENDS_PER_HOUR = 5
export const MAX_VERIFY_ATTEMPTS = 5
export const HOUR = 3600

/** Adds one to the counter and returns the new value. The window restarts once it has passed. */
export async function hit(env, key, windowSeconds) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS sms_otp_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)'
  ).run()
  const now = Math.floor(Date.now() / 1000)
  const row = await env.DB.prepare(
    `INSERT INTO sms_otp_limits (key, count, expires_at) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN expires_at <= ?3 THEN 1 ELSE count + 1 END,
       expires_at = CASE WHEN expires_at <= ?3 THEN ?2 ELSE expires_at END
     RETURNING count`
  ).bind(key, now + windowSeconds, now).first()
  return row.count
}

export async function reset(env, key) {
  await env.DB.prepare('DELETE FROM sms_otp_limits WHERE key = ?').bind(key).run()
}
