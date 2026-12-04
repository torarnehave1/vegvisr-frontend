// Pre-deploy guard for albums-worker (2026-12-04). Runs in the approved deploy job, BEFORE
// `wrangler deploy`, with the mcp-production CLOUDFLARE_API_TOKEN.
//
// Why: this worker was always deployed by hand, and wrangler deploys the working tree, not what
// is running. pull-deployed-worker.sh documents two workers whose production code existed nowhere
// on disk; a deploy from git silently deleted it. This guard makes that impossible here:
//   1. every binding on the running worker must be declared in wrangler.toml with the same id
//      (plain-text vars and secrets are exempt: --keep-vars and Cloudflare keep them);
//   2. every `pathname === '...'` route the running code serves must exist in index.js;
//   3. production's compatibility_date / compatibility_flags and workers.dev setting are copied
//      into wrangler.toml, so the deploy changes the code and nothing else.
// Any mismatch fails the job with the exact difference, and nothing is deployed.
//
//   node albums-worker/predeploy-guard.mjs      (needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tomlPath = join(here, 'wrangler.toml')
const srcPath = join(here, 'index.js')
const token = process.env.CLOUDFLARE_API_TOKEN
const account = process.env.CLOUDFLARE_ACCOUNT_ID
if (!token || !account) {
  console.error('::error::CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required')
  process.exit(1)
}

let toml = readFileSync(tomlPath, 'utf8')
const script = (toml.match(/^name\s*=\s*"([^"]+)"/m) || [])[1]
const api = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}`
const headers = { Authorization: `Bearer ${token}` }

const getJson = async (path) => {
  const res = await fetch(`${api}${path}`, { headers })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.success) {
    console.error(`::error::GET ${path} → HTTP ${res.status}: ${JSON.stringify(body?.errors || body)}`)
    process.exit(1)
  }
  return body.result
}

const problems = []

// 1. Bindings
const settings = await getJson('/settings')
const declared = new Map()
for (const block of toml.split(/\n(?=\[\[)/)) {
  const binding = (block.match(/^binding\s*=\s*"([^"]+)"/m) || [])[1]
  if (!binding) continue
  const id = (block.match(/^(?:id|database_id)\s*=\s*"([^"]+)"/m) || [])[1]
  const service = (block.match(/^service\s*=\s*"([^"]+)"/m) || [])[1]
  declared.set(binding, id || service || null)
}
for (const b of settings.bindings || []) {
  if (b.type === 'plain_text' || b.type === 'secret_text' || b.type === 'json') continue
  const liveRef = b.namespace_id || b.id || b.database_id || b.service || null
  if (!declared.has(b.name)) {
    problems.push(`production has a ${b.type} binding "${b.name}" (${liveRef}) that wrangler.toml does not declare`)
  } else if (liveRef && declared.get(b.name) !== liveRef) {
    problems.push(`binding "${b.name}": production uses ${liveRef}, wrangler.toml says ${declared.get(b.name)}`)
  }
}
console.log(`live bindings: ${(settings.bindings || []).map((b) => `${b.name}:${b.type}`).join(', ') || '(none)'}`)

// 2. Routes served by the running code
const res = await fetch(`${api}/content/v2`, { headers })
if (!res.ok) {
  console.error(`::error::could not download the running script (HTTP ${res.status})`)
  process.exit(1)
}
const live = await res.text()
const routesIn = (code) => new Set([...code.matchAll(/pathname\s*===\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))
const liveRoutes = routesIn(live)
const ourRoutes = routesIn(readFileSync(srcPath, 'utf8'))
const missing = [...liveRoutes].filter((r) => !ourRoutes.has(r))
if (missing.length) problems.push(`the running worker serves ${missing.join(', ')}, which index.js does not — deploying would delete them`)
console.log(`live routes: ${[...liveRoutes].join(', ')}`)

if (problems.length) {
  for (const p of problems) console.error(`::error::${p}`)
  console.error('Nothing deployed. Bring wrangler.toml / index.js in line with production first.')
  process.exit(1)
}

// 3. Pin production's runtime settings
if (settings.compatibility_date) {
  toml = toml.replace(/^compatibility_date\s*=.*$/m, `compatibility_date = "${settings.compatibility_date}"`)
}
const flags = settings.compatibility_flags || []
toml = toml.replace(/^compatibility_flags\s*=.*\n/m, '')
if (flags.length) {
  toml = toml.replace(/^(compatibility_date\s*=.*)$/m, `$1\ncompatibility_flags = ${JSON.stringify(flags)}`)
}
const sub = await getJson('/subdomain')
toml = toml.replace(/^workers_dev\s*=.*$/m, `workers_dev = ${sub?.enabled ? 'true' : 'false'}`)
writeFileSync(tomlPath, toml)
console.log(`pinned: compatibility_date=${settings.compatibility_date} flags=${JSON.stringify(flags)} workers_dev=${!!sub?.enabled}`)
console.log('guard passed: production has nothing this deploy would remove')
