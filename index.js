/**
 * dsh-subagent-cleaner — host half.
 * 1. Persists the panel-hide preferences (hidden child-session ids, auto-hide flags, and the list of
 *    permanently purged subagent ids) in a small JSON file so they survive port changes, browser
 *    storage resets, and restarts.
 * 2. Serves `POST /subagent-cleaner/api/purge`, which PERMANENTLY deletes the on-disk session
 *    directory of each requested subagent (plus its projection-cache file). Every target is verified
 *    first: the id must be path-safe, the session must not be live, and the stored log header must
 *    identify it as a subagent session (origin/parentSession/delegationDepth). Root sessions are
 *    never touched. Hiding / archiving never calls this endpoint.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

/**
 * Resolve the DSH home the same way `@deepseek-ai/dsh-home-paths` does:
 * explicit `DSH_HOME` (with `~` expansion), else `<os homedir>/.dsh`.
 */
export function resolveDshHome(env = process.env, homedir = os.homedir()) {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  let base
  if (!raw) base = path.join(homedir, '.dsh')
  else if (raw === '~') base = homedir
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) base = path.join(homedir, raw.slice(2))
  else base = raw
  return path.resolve(base)
}

/** Default locations derived from the DSH home; never hard-code a machine-specific drive. */
export function defaultPaths(env = process.env, homedir = os.homedir()) {
  const home = resolveDshHome(env, homedir)
  const profileRaw = typeof env.DSH_PROFILE === 'string' ? env.DSH_PROFILE.trim() : ''
  const profile = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profileRaw) ? profileRaw : 'desktop'
  return {
    home,
    stateFile: path.join(home, 'profiles', profile, 'data', 'subagent-cleaner-state.json'),
    sessionsRoot: path.join(home, 'sessions'),
  }
}

const MAX_IDS = 20000
const MAX_PURGE_BATCH = 500
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function cleanIdList(list) {
  const arr = Array.isArray(list) ? list : []
  return [...new Set(arr.filter(x => typeof x === 'string' && x.length > 0 && x.length < 256))].slice(0, MAX_IDS)
}

export function sanitizeState(input) {
  const src = input && typeof input === 'object' ? input : {}
  return {
    version: 1,
    hiddenIds: cleanIdList(src.hiddenIds),
    purgedIds: cleanIdList(src.purgedIds),
    autoDone: Boolean(src.autoDone),
    autoEnded: Boolean(src.autoEnded),
    autoStale3d: src.autoStale3d !== false,
    autoArchiveStale3d: Boolean(src.autoArchiveStale3d),
    updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : Date.now(),
  }
}

/** Mirror of DSH's session directory encoding (dsh-session-persistence-jsonl format.ts `encodeSegment`). */
export function encodeSegment(raw) {
  if (raw === '') throw new Error('empty segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function firstLineOf(text) {
  const nl = text.indexOf('\n')
  return nl >= 0 ? text.slice(0, nl) : text
}

/** Read only the header line of a stored session log (plain jsonl or zstd-compressed). */
export async function readLogHeader(logFile) {
  // Read at most 1 MiB of the (possibly compressed) log into memory and close the file handle
  // immediately, so no OS lock is held on the log while a purge later removes its directory.
  const fd = fs.openSync(logFile, 'r')
  let chunk
  try {
    const buf = Buffer.alloc(1024 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    chunk = buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
  if (logFile.endsWith('.zstd')) {
    if (typeof zlib.createZstdDecompress !== 'function') throw new Error('zstd-unavailable')
    if (chunk.length === 0) throw new Error('empty-log')
    return await new Promise((resolve, reject) => {
      const gunzip = zlib.createZstdDecompress()
      let text = ''
      let done = false
      const finish = (fn, value) => {
        if (done) return
        done = true
        try { gunzip.destroy() } catch (_) {}
        fn(value)
      }
      const tryFirstLine = () => {
        const nl = text.indexOf('\n')
        if (nl < 0) return false
        try { finish(resolve, JSON.parse(text.slice(0, nl))) } catch (err) { finish(reject, err) }
        return true
      }
      gunzip.on('error', (err) => {
        // A truncated compressed chunk may still have yielded the complete header line.
        if (!tryFirstLine()) finish(reject, err)
      })
      gunzip.setEncoding('utf8')
      gunzip.on('data', (part) => {
        if (done) return
        text += part
        if (text.length > 1024 * 1024) return finish(reject, new Error('header-too-large'))
        tryFirstLine()
      })
      gunzip.on('end', () => {
        if (done) return
        if (tryFirstLine()) return
        try { finish(resolve, JSON.parse(firstLineOf(text))) } catch (err) { finish(reject, err) }
      })
      gunzip.end(chunk)
    })
  }
  return JSON.parse(firstLineOf(chunk.toString('utf8')))
}


function findLogFile(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (_) { return null }
  const logs = entries
    .filter(e => e.isFile() && /^session.*\.jsonl(\.zstd)?$/.test(e.name))
    .map(e => e.name)
    .sort((a, b) => (b.endsWith('.zstd') ? 1 : 0) - (a.endsWith('.zstd') ? 1 : 0))
  return logs.length ? path.join(dir, logs[0]) : null
}

function isSubagentHeader(header, id) {
  if (!header || typeof header !== 'object') return false
  if (header.id !== id) return false
  if (header.origin === 'subagent') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth >= 1) return true
  return typeof header.parentSession === 'string' && header.parentSession.length > 0
}

async function purgeOne(id, opts) {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id) || id === '.' || id === '..') {
    return { id: typeof id === 'string' ? id : String(id), ok: false, error: 'invalid-id' }
  }
  const isLive = (serviceName) => {
    try {
      const svc = typeof opts.getService === 'function' ? opts.getService(serviceName) : undefined
      if (!svc || typeof svc.get !== 'function') return false
      const hit = svc.get(id)
      return hit !== undefined && hit !== null
    } catch (_) {
      return false
    }
  }
  if (isLive('agents') || isLive('sessions')) return { id, ok: false, error: 'live' }

  let seg
  try { seg = encodeSegment(id) } catch (_) { return { id, ok: false, error: 'invalid-id' } }
  let projects = []
  try {
    projects = fs.readdirSync(opts.sessionsRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
  } catch (err) {
    return { id, ok: false, error: `sessions-root-unreadable: ${err?.message ?? err}` }
  }
  const dirs = []
  for (const proj of projects) {
    const candidate = path.join(opts.sessionsRoot, proj, seg)
    try { if (fs.statSync(candidate).isDirectory()) dirs.push(candidate) } catch (_) {}
  }
  const cacheFile = path.join(opts.projCacheRoot, seg + '.json')
  if (dirs.length === 0) {
    // Already gone: drop any stray cache artifact and let the client hide the dangling catalog row.
    try { if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true }) } catch (_) {}
    return { id, ok: true, notFound: true, removed: [] }
  }

  // Verify every candidate before deleting anything.
  for (const dir of dirs) {
    const logFile = findLogFile(dir)
    if (!logFile) return { id, ok: false, error: 'not-subagent' }
    let header
    try { header = await readLogHeader(logFile) } catch (err) { return { id, ok: false, error: `unreadable-log: ${err?.message ?? err}` } }
    if (!isSubagentHeader(header, id)) return { id, ok: false, error: 'not-subagent' }
  }

  const removed = []
  for (const dir of dirs) {
    // Narrow the race: the agent/session may have been resumed between the first check and now.
    if (isLive('agents') || isLive('sessions')) return { id, ok: false, error: 'live', removed }
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      removed.push(dir)
    } catch (err) {
      return { id, ok: false, error: `delete-failed: ${err?.message ?? err}`, removed }
    }
  }
  for (const f of [cacheFile, cacheFile + '.tmp']) {
    try {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true })
        removed.push(f)
      }
    } catch (_) {}
  }
  return { id, ok: true, removed }
}

export async function purgeMany(ids, opts) {
  const results = []
  const seen = new Set()
  const list = (Array.isArray(ids) ? ids : []).slice(0, MAX_PURGE_BATCH)
  for (const rawId of list) {
    if (typeof rawId !== 'string') {
      results.push({ id: String(rawId), ok: false, error: 'invalid-id' })
      continue
    }
    if (seen.has(rawId)) continue
    seen.add(rawId)
    let r
    try { r = await purgeOne(rawId, opts) } catch (err) { r = { id: rawId, ok: false, error: String(err?.message ?? err) } }
    results.push(r)
  }
  return results
}

export function apply(ctx, config = {}) {
  const defaults = defaultPaths()
  const stateFile = config.stateFile || process.env.DSH_SUBAGENT_CLEANER_STATE_FILE || defaults.stateFile
  const logger = ctx.logger
  const getService = (name) => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) : undefined } catch (_) { return undefined }
  }
  const configuredSessionsRoot = config.sessionsRoot || process.env.DSH_SUBAGENT_CLEANER_SESSIONS_ROOT || ''
  const configuredProjCacheRoot = config.projCacheRoot || process.env.DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT || ''
  // Resolved lazily: sessionPersistence may register after this plugin, and its root is the
  // authoritative location for the running installation (DSH_HOME, portable home, profile).
  const resolveSessionsRoot = () => {
    if (configuredSessionsRoot) return configuredSessionsRoot
    const liveRoot = getService('sessionPersistence')?.root
    if (typeof liveRoot === 'string' && liveRoot) return liveRoot
    return defaults.sessionsRoot
  }
  const resolveProjCacheRoot = (sessionsRoot) => {
    if (configuredProjCacheRoot) return configuredProjCacheRoot
    return path.join(path.dirname(sessionsRoot), 'storages', 'session_projcache', 'sessions')
  }

  function readState() {
    try {
      if (!fs.existsSync(stateFile)) return null
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      return sanitizeState(parsed)
    } catch (err) {
      logger?.warn?.(`dsh-subagent-cleaner: read state failed: ${err?.message ?? err}`)
      return null
    }
  }

  function writeState(state) {
    const clean = sanitizeState(state)
    // purgedIds are monotonic facts: a stale tab or a late save must never resurrect a deleted id.
    const prev = readState()
    if (prev && prev.purgedIds.length) {
      clean.purgedIds = cleanIdList([...prev.purgedIds, ...clean.purgedIds])
    }
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    const tmp = `${stateFile}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8')
    fs.renameSync(tmp, stateFile)
    return clean
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) {
          reject(new Error('body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  const route = {
    kind: 'prefix',
    path: '/subagent-cleaner/api',
    async handler(req, res) {
      const send = (code, body) => {
        res.statusCode = code
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(body))
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        if (url.pathname === '/subagent-cleaner/api/health') {
          const currentSessionsRoot = resolveSessionsRoot()
          send(200, {
            ok: true,
            name: 'dsh-subagent-cleaner',
            version: '1.2.2',
            paths: { sessionsRoot: currentSessionsRoot, projCacheRoot: resolveProjCacheRoot(currentSessionsRoot) },
          })
          return
        }
        if (url.pathname === '/subagent-cleaner/api/state') {
          if (req.method === 'GET') {
            send(200, { ok: true, state: readState() })
            return
          }
          if (req.method === 'POST' || req.method === 'PUT') {
            const raw = await readBody(req)
            const body = raw ? JSON.parse(raw) : {}
            const saved = writeState(body.state ?? body)
            send(200, { ok: true, state: saved })
            return
          }
        }
        if (url.pathname === '/subagent-cleaner/api/purge') {
          if (req.method !== 'POST') {
            send(405, { ok: false, error: 'method-not-allowed' })
            return
          }
          const raw = await readBody(req)
          const body = raw ? JSON.parse(raw) : {}
          if (!Array.isArray(body.ids)) {
            send(400, { ok: false, error: 'ids-required' })
            return
          }
          if (body.ids.length > MAX_PURGE_BATCH) {
            // Never silently truncate: the client chunks large batches and must know this one was refused.
            send(400, { ok: false, error: 'too-many-ids' })
            return
          }
          const sessionsRoot = resolveSessionsRoot()
          const projCacheRoot = resolveProjCacheRoot(sessionsRoot)
          const results = await purgeMany(body.ids, { sessionsRoot, projCacheRoot, getService })
          const okCount = results.filter(r => r.ok).length
          logger?.info?.(`dsh-subagent-cleaner: purge ${okCount}/${results.length} ok`)
          send(200, { ok: true, results })
          return
        }
        send(404, { ok: false, error: 'not-found' })
      } catch (err) {
        logger?.warn?.(`dsh-subagent-cleaner: api failed: ${err?.message ?? err}`)
        send(500, { ok: false, error: 'internal' })
      }
    },
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register(route), 'dsh-subagent-cleaner: http api')
    })
  }
  ctx.logger?.info?.(`dsh-subagent-cleaner: loaded (state: ${stateFile}; sessions: ${resolveSessionsRoot()})`)
}
