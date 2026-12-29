/**
 * Which numbers the gateway accepts, and what each country needs before ClickSend can deliver.
 * Adding a country: add a row here, then enable it in the ClickSend dashboard.
 *
 * national:          the mobile number after the country code
 * needsRegistration: ClickSend only delivers from a registered sender (US: verified toll-free or
 *                    10DLC number, Turkey: registered alpha tag). Blocked until SMS_FROM_BY_COUNTRY
 *                    has a sender for it. The others go out from ClickSend's shared numbers.
 */
const COUNTRIES = [
  // Norway keeps the old, loose rule so every stored number still resolves.
  { code: '47', national: /^\d+$/ },
  { code: '34', national: /^[67]\d{8}$/ },
  { code: '39', national: /^3\d{8,9}$/ },
  { code: '90', national: /^5\d{9}$/, trunkZero: true, needsRegistration: true },
  { code: '1', national: /^[2-9]\d{2}[2-9]\d{6}$/, needsRegistration: true },
]

/** E.164 for a supported country, otherwise null. Without a country code only Norway is assumed. */
export function normalizePhoneNumber(phone) {
  if (!phone) return null
  const cleaned = String(phone).trim().replace(/[()\s.-]/g, '')
  const digits = cleaned.replace(/\D/g, '')

  let international
  if (cleaned.startsWith('+')) international = digits
  else if (cleaned.startsWith('00')) international = digits.slice(2)
  else if (digits.length === 8) international = '47' + digits
  else if (digits.length === 10 && digits.startsWith('47')) international = digits
  else return null

  const country = COUNTRIES.find((c) => international.startsWith(c.code))
  if (!country) return null
  let national = international.slice(country.code.length)
  if (country.trunkZero) national = national.replace(/^0/, '')
  return country.national.test(national) ? `+${country.code}${national}` : null
}

/**
 * The ClickSend sender for a normalised number.
 * SMS_FROM_BY_COUNTRY is JSON, e.g. {"1":"+18335550100","90":"VEGVISR"}.
 * Returns { ready, from }; no `from` means ClickSend picks its default sender.
 */
export function senderFor(phone, env) {
  const country = COUNTRIES.find((c) => phone.startsWith('+' + c.code))
  let configured = {}
  try {
    configured = JSON.parse(env.SMS_FROM_BY_COUNTRY || '{}') || {}
  } catch {
    console.error('SMS_FROM_BY_COUNTRY is not valid JSON')
  }
  const from = country && configured[country.code]
  return { ready: Boolean(country) && (!country.needsRegistration || Boolean(from)), from: from || undefined }
}
