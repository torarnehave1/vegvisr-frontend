// Whose key pays — getUserApiKey and requiresUserKey.
//
// Since 2026-12-05 this worker never decrypts a stored key: it asks user-keys-worker over the
// USER_KEYS_WORKER service binding (GET /access/check). Before that it decrypted with its own copy
// of the master key, the copy was wrong, the error was swallowed, and the platform key paid for
// users who had a key of their own. These tests pin the two properties that failure broke:
//   - the key comes from the binding, for the userId and provider asked for;
//   - anything that goes wrong yields null (never a throw, never another key), so a caller that
//     sent X-Require-User-Key is refused instead of the platform paying.
// And one guard: no local decrypt and no env.ENCRYPTION_MASTER_KEY may come back into the source.
//
// The functions are extracted from the source by name, so this runs without a Workers runtime.
//
// Run:  node test-user-key.mjs
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
const grab = (name) => {
  const i = src.indexOf(`function ${name}(`);
  let depth = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (!depth) return src.slice(i, k + 1); }
  }
};
const mod = 'async ' + grab('getUserApiKey') + '\n' + grab('requiresUserKey') + '\nexport { getUserApiKey, requiresUserKey };';
const { getUserApiKey, requiresUserKey } = await import('data:text/javascript,' + encodeURIComponent(mod));

let fail = 0;
const ok = (name, cond, detail = '') => { if (cond) console.log('ok   ' + name); else { fail++; console.error('FAIL ' + name + '  ' + detail); } };
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const binding = (answer) => {
  const calls = [];
  return { calls, USER_KEYS_WORKER: { fetch: async (url) => { calls.push(String(url)); return answer(); } } };
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

{
  const env = binding(() => json({ granted: true, apiKey: 'test-key-from-binding', keyMissing: false }));
  const key = await getUserApiKey(env, 'user 1/ä', 'openai');
  ok('key comes from user-keys-worker', key === 'test-key-from-binding', String(key));
  const u = new URL(env.calls[0]);
  ok('asked over the binding host, /access/check', u.hostname === 'user-keys-worker' && u.pathname === '/access/check', env.calls[0]);
  ok('userId and provider are passed, encoded', u.searchParams.get('userId') === 'user 1/ä' && u.searchParams.get('provider') === 'openai', env.calls[0]);
}
{
  const env = binding(() => json({}));
  ok('no userId: null, binding not called', (await getUserApiKey(env, null, 'openai')) === null && env.calls.length === 0);
}
ok('no key stored: null', (await getUserApiKey(binding(() => json({ granted: false, apiKey: null })), 'u', 'openai')) === null);
ok('key could not be decrypted there: null', (await quiet(() => getUserApiKey(binding(() => json({ granted: true, apiKey: null, keyMissing: true })), 'u', 'openai'))) === null);
ok('binding answers 500: null', (await quiet(() => getUserApiKey(binding(() => json({ error: 'x' }, 500)), 'u', 'openai'))) === null);
ok('binding throws: null', (await quiet(() => getUserApiKey(binding(() => { throw new Error('down'); }), 'u', 'openai'))) === null);
ok('binding answers non-JSON: null', (await quiet(() => getUserApiKey(binding(() => new Response('<html>')), 'u', 'openai'))) === null);
ok('binding missing: null', (await quiet(() => getUserApiKey({}, 'u', 'openai'))) === null);
ok('a non-string apiKey is not a key', (await getUserApiKey(binding(() => json({ apiKey: { a: 1 } })), 'u', 'openai')) === null);

const req = (h) => new Request('https://openai-worker/images', { headers: h });
ok('X-Require-User-Key: 1 requires the user key', requiresUserKey(req({ 'X-Require-User-Key': '1' })) === true);
ok('no header: the platform key may pay', requiresUserKey(req({})) === false);

ok('no local decrypt in the source', !src.includes('decryptApiKey') && !src.includes('env.ENCRYPTION_MASTER_KEY') && !src.includes('PBKDF2'));
const sites = src.split('await getUserApiKey(').length - 1;
const guarded = src.split('!userKey && ').length - 1;
ok(`every key lookup (${sites}) is followed by a require-user-key check (${guarded})`, sites > 0 && guarded >= sites, `${sites} lookups, ${guarded} checks`);

if (fail) { console.error(`\n${fail} failed`); process.exit(1); }
console.log('\nall passed');
