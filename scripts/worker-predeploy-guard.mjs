// Pre-deploy guard for workers that were only ever deployed by hand (2026-12-04: albums-worker,
// photos-worker). Runs in the approved deploy job, BEFORE `wrangler deploy`, with the
// mcp-production CLOUDFLARE_API_TOKEN.
//
// Why: wrangler deploys the working tree, not what is running. pull-deployed-worker.sh documents
// two workers whose production code existed nowhere on disk; a deploy from git silently deleted
// it. This guard makes a deploy change the CODE and nothing else:
//   1. Bindings: every KV / D1 / R2 / service binding on the running worker is written into the
//      worker's wrangler.toml for this deploy (a declared one must have the same id, or the guard
//      fails). Plain-text vars and secrets are left alone: --keep-vars and Cloudflare keep them.
//      Workers AI is copied too. Any other type (Durable Object, queue, …) fails the guard — add
//      it by hand.
//   2. Routes: every `pathname === '...'` route the running code serves must exist in the worker's
//      own .js files.
//   3. Runtime: production's compatibility_date / compatibility_flags and workers.dev setting are
//      copied into wrangler.toml.
// Any mismatch fails the job with the exact difference, and nothing is deployed. The toml edits
// are made in the CI checkout only; git is never changed.
//
//   node scripts/worker-predeploy-guard.mjs <worker-dir>   (needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID)
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dir = resolve(process.argv[2] || '.')
const tomlPath = join(dir, 'wrangler.toml')
const srcPath = join(dir, 'index.js')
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
    console.error(`::error::GET ${script}${path} → HTTP ${res.status}: ${JSON.stringify(body?.errors || body)}`)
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
  const ref = (block.match(/^(?:id|database_id|bucket_name|service)\s*=\s*"([^"]+)"/m) || [])[1]
  declared.set(binding, ref || null)
}
const added = []
for (const b of settings.bindings || []) {
  if (b.type === 'plain_text' || b.type === 'secret_text' || b.type === 'json') continue
  const liveRef = b.namespace_id || b.bucket_name || b.service || b.id || b.database_id || null
  if (declared.has(b.name)) {
    if (liveRef && declared.get(b.name) !== liveRef) {
      problems.push(`binding "${b.name}": production uses ${liveRef}, wrangler.toml says ${declared.get(b.name)}`)
    }
    continue
  }
  if (b.type === 'kv_namespace') {
    toml += `\n[[kv_namespaces]]\nbinding = "${b.name}"\nid = "${b.namespace_id}"\n`
  } else if (b.type === 'd1') {
    toml += `\n[[d1_databases]]\nbinding = "${b.name}"\ndatabase_id = "${b.id || b.database_id}"\n`
  } else if (b.type === 'r2_bucket') {
    toml += `\n[[r2_buckets]]\nbinding = "${b.name}"\nbucket_name = "${b.bucket_name}"\n` +
      (b.jurisdiction ? `jurisdiction = "${b.jurisdiction}"\n` : '')
  } else if (b.type === 'service') {
    toml += `\n[[services]]\nbinding = "${b.name}"\nservice = "${b.service}"\n` +
      (b.environment && b.environment !== 'production' ? `environment = "${b.environment}"\n` : '')
  } else if (b.type === 'ai') {
    if (/^\[ai\]/m.test(toml)) continue
    toml += `\n[ai]\nbinding = "${b.name}"\n`
  } else {
    problems.push(`production has a ${b.type} binding "${b.name}" that this guard cannot copy — declare it in wrangler.toml`)
    continue
  }
  added.push(`${b.name} (${b.type})`)
}
console.log(`live bindings: ${(settings.bindings || []).map((b) => `${b.name}:${b.type}`).join(', ') || '(none)'}`)
if (added.length) console.log(`copied from production for this deploy: ${added.join(', ')}`)

// 2. Routes served by the running code
const res = await fetch(`${api}/content/v2`, { headers })
if (!res.ok) {
  console.error(`::error::could not download the running script (HTTP ${res.status})`)
  process.exit(1)
}
const live = await res.text()
const routesIn = (code) => new Set([...code.matchAll(/pathname\s*===\s*['"]([^'"]+)['"]/g)].map((m) => m[1]))
const liveRoutes = routesIn(live)
// Every .js file of the worker, not just index.js: a multi-file worker's routes can live in modules.
const sourceFiles = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
  e.name === 'node_modules' || e.name.startsWith('.') ? []
    : e.isDirectory() ? sourceFiles(join(d, e.name))
      : /\.(m?js)$/.test(e.name) ? [join(d, e.name)] : [])
const ourRoutes = routesIn(sourceFiles(dir).map((f) => readFileSync(f, 'utf8')).join('\n'))
const missing = [...liveRoutes].filter((r) => !ourRoutes.has(r))
if (missing.length) problems.push(`the running worker serves ${missing.join(', ')}, which this source does not — deploying would delete them`)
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
console.log(`guard passed for ${script}: production has nothing this deploy would remove`)
