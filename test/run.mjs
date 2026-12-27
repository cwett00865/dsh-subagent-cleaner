/**
 * Unit tests for dsh-subagent-cleaner (runs in plain Node / Electron-as-node, zero deps).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgDir = path.resolve(here, '..')

// ── Host half test ────────────────────────────────────────────────────────────
const stateFile = path.join(here, '.tmp-state.json')
try { fs.unlinkSync(stateFile) } catch {}
process.env.DSH_SUBAGENT_CLEANER_STATE_FILE = stateFile
// Never let the default host context point at the real DSH home during tests.
process.env.DSH_SUBAGENT_CLEANER_SESSIONS_ROOT = path.join(here, '.tmp-empty-sessions')
process.env.DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT = path.join(here, '.tmp-empty-projcache')
const hostMod = await import(pathToFileURL(path.join(pkgDir, 'index.js')).href)

let route = null
let effectDisposed = null
const hostCtx = {
  logger: { info() {}, warn(m) { throw new Error('unexpected host warn: ' + m) } },
  effect(fn) { effectDisposed = fn() },
  inject(names, cb) {
    assert.deepEqual(names, ['webServer'])
    cb({
      effect(fn) { effectDisposed = fn() },
      webServer: { register(r) { route = r; return () => { route = null } } },
    })
  },
}
hostMod.apply(hostCtx, { stateFile })

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k] = v },
    end(b) { this.body = b },
  }
}

assert(route && route.path === '/subagent-cleaner/api', 'host route registered')
{
  const res = mockRes()
  await route.handler({ method: 'GET', url: '/subagent-cleaner/api/state' }, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, state: null })

  const postRes = mockRes()
  const payload = JSON.stringify({ state: { hiddenIds: ['s1', 's1', 's2', 123], autoDone: true, autoEnded: false } })
  await route.handler({
    method: 'POST',
    url: '/subagent-cleaner/api/state',
    on(ev, cb) { if (ev === 'data') cb(Buffer.from(payload)); if (ev === 'end') cb() },
  }, postRes)
  assert.equal(postRes.statusCode, 200)
  const saved = JSON.parse(postRes.body).state
  assert.deepEqual(saved.hiddenIds, ['s1', 's2'], 'dedup + type filter')
  assert.equal(saved.autoDone, true)

  const res2 = mockRes()
  await route.handler({ method: 'GET', url: '/subagent-cleaner/api/health' }, res2)
  assert.equal(JSON.parse(res2.body).ok, true)

  const res3 = mockRes()
  await route.handler({ method: 'GET', url: '/subagent-cleaner/api/nope' }, res3)
  assert.equal(res3.statusCode, 404)

  effectDisposed()
  assert.equal(route, null, 'route disposer works')
  try { fs.unlinkSync(stateFile) } catch {}
}
console.log('✓ host API tests passed')

// ── Host purge endpoint tests ────────────────────────────────────────────────
const tmpHome = path.join(here, '.tmp-home')
fs.rmSync(tmpHome, { recursive: true, force: true })
const sessionsRoot = path.join(tmpHome, 'sessions')
const projCacheRoot = path.join(tmpHome, 'storages', 'session_projcache', 'sessions')
const projDir = path.join(sessionsRoot, 'projA')
fs.mkdirSync(projDir, { recursive: true })
fs.mkdirSync(projCacheRoot, { recursive: true })

function writeSession(id, header, extraLine, baseDir) {
  const dir = path.join(baseDir || projDir, hostMod.encodeSegment(id))
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl.zstd')
  const text = JSON.stringify(header) + '\n' + (extraLine || JSON.stringify({ type: 'message', seq: 1, text: 'hello' })) + '\n'
  fs.writeFileSync(log, zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
  fs.writeFileSync(path.join(projCacheRoot, hostMod.encodeSegment(id) + '.json'), '{}')
  return dir
}
const ID_DONE = '11111111-1111-4111-8111-111111111111'
const ID_LEGACY = 'session-22222222-2222-4222-8222-222222222222'
const ID_LIVE = '33333333-3333-4333-8333-333333333333'
const ID_ROOT = 'session-44444444-4444-4444-8444-444444444444'
const ID_PLAIN_ROOT = '55555555-5555-4555-8555-555555555555'
const ID_BAD_HEADER = '66666666-6666-4666-8666-666666666666'
const subDone1 = writeSession(ID_DONE, { type: 'session', version: 4, id: ID_DONE, cwd: 'D:\\x', parentSession: 'session-root', origin: 'subagent', delegationDepth: 1 })
const subLegacy = writeSession(ID_LEGACY, { type: 'session', version: 4, id: ID_LEGACY, cwd: 'D:\\x', parentSession: 'session-root', origin: 'subagent', delegationDepth: 1 })
const subLive = writeSession(ID_LIVE, { type: 'session', version: 4, id: ID_LIVE, cwd: 'D:\\x', parentSession: 'session-root', origin: 'subagent', delegationDepth: 1 })
const rootSess = writeSession(ID_ROOT, { type: 'session', version: 4, id: ID_ROOT, cwd: 'D:\\x' })
const plainRoot = writeSession(ID_PLAIN_ROOT, { type: 'session', version: 4, id: ID_PLAIN_ROOT, cwd: 'D:\\x' })
const badHeader = writeSession(ID_BAD_HEADER, { type: 'session', version: 4, id: 'someone-else', parentSession: 'session-root', origin: 'subagent' })
const projDirB = path.join(sessionsRoot, 'projB')
fs.mkdirSync(projDirB, { recursive: true })
const ID_RACE = '77777777-7777-4777-8777-777777777777'
const raceHeader = { type: 'session', version: 4, id: ID_RACE, cwd: 'D:\\x', parentSession: 'session-root', origin: 'subagent', delegationDepth: 1 }
const subRaceA = writeSession(ID_RACE, raceHeader, undefined, projDir)
const subRaceB = writeSession(ID_RACE, raceHeader, undefined, projDirB)

let purgeRoute = null
let purgeDisposed = null
const liveAgents = new Set([ID_LIVE])
let liveAfterCalls = null
const agentGetCounts = new Map()
const hostCtx2 = {
  logger: { info() {}, warn(m) { throw new Error('unexpected host warn: ' + m) } },
  effect(fn) { purgeDisposed = fn() },
  get(name) {
    if (name === 'agents') return {
      get: (id) => {
        const n = (agentGetCounts.get(id) || 0) + 1
        agentGetCounts.set(id, n)
        if (liveAgents.has(id)) return {}
        if (liveAfterCalls && liveAfterCalls.id === id && n > liveAfterCalls.after) return {}
        return undefined
      },
    }
    if (name === 'sessions') return { get: () => undefined }
    return undefined
  },
  inject(names, cb) {
    assert.deepEqual(names, ['webServer'])
    cb({
      effect(fn) { purgeDisposed = fn() },
      webServer: { register(r) { purgeRoute = r; return () => { purgeRoute = null } } },
    })
  },
}
hostMod.apply(hostCtx2, { stateFile, sessionsRoot, projCacheRoot })

async function postJson(r, url, obj) {
  const payload = JSON.stringify(obj)
  const res = mockRes()
  await r.handler({
    method: 'POST',
    url,
    on(ev, cb) { if (ev === 'data') cb(Buffer.from(payload)); if (ev === 'end') cb() },
  }, res)
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null }
}

assert(purgeRoute && purgeRoute.path === '/subagent-cleaner/api', 'second host route registered')
{
  // 1. valid completed subagent (plain uuid) is deleted together with its projection cache
  const r1 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_DONE] })
  assert.equal(r1.status, 200)
  assert.deepEqual(r1.body.results.map(x => [x.id, x.ok]), [[ID_DONE, true]])
  assert.equal(fs.existsSync(subDone1), false, 'session dir removed')
  assert.equal(fs.existsSync(path.join(projCacheRoot, ID_DONE + '.json')), false, 'projection cache removed')

  // 1b. second call: already gone -> ok + notFound (client hides the dangling catalog row)
  const r1b = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_DONE] })
  assert.equal(r1b.body.results[0].ok, true)
  assert.equal(r1b.body.results[0].notFound, true)

  // 2. legacy `session-` prefixed subagent is still a subagent (verified by header, not by name)
  const r2 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_LEGACY] })
  assert.equal(r2.body.results[0].ok, true)
  assert.equal(fs.existsSync(subLegacy), false)
  assert.equal(fs.existsSync(path.join(projCacheRoot, ID_LEGACY + '.json')), false)

  // 3. root sessions and logs whose header does not identify the id as a subagent are refused
  const r3 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_ROOT, ID_PLAIN_ROOT, ID_BAD_HEADER] })
  assert.deepEqual(r3.body.results.map(x => [x.ok, x.error]), [[false, 'not-subagent'], [false, 'not-subagent'], [false, 'not-subagent']])
  assert.equal(fs.existsSync(rootSess), true, 'root session dir untouched')
  assert.equal(fs.existsSync(plainRoot), true)
  assert.equal(fs.existsSync(badHeader), true)
  assert.equal(fs.existsSync(path.join(projCacheRoot, ID_ROOT + '.json')), true, 'refused ids keep their cache')

  // 4. live subagent is refused
  const r4 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_LIVE] })
  assert.deepEqual(r4.body.results.map(x => [x.ok, x.error]), [[false, 'live']])
  assert.equal(fs.existsSync(subLive), true)

  // 5. path traversal / malformed ids are refused
  const r5 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: ['../projA', 'a/b', '', 'x'.repeat(200), 42, '..'] })
  assert.equal(r5.body.results.length, 6)
  assert(r5.body.results.every(x => x.ok === false && x.error === 'invalid-id'), JSON.stringify(r5.body.results))
  assert.equal(fs.existsSync(projDir), true)

  // 6. missing ids array -> 400
  const r6 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { nope: true })
  assert.equal(r6.status, 400)

  // 7. state keeps purgedIds (dedup + type filter)
  const r7 = await postJson(purgeRoute, '/subagent-cleaner/api/state', { state: { purgedIds: ['p1', 'p1', 'p2', 7], hiddenIds: ['h1'] } })
  assert.deepEqual(r7.body.state.purgedIds, ['p1', 'p2'])
  assert.deepEqual(r7.body.state.hiddenIds, ['h1'])

  // 7b. purgedIds are monotonic on the host too: a stale tab saving an older copy cannot resurrect them
  const r7b = await postJson(purgeRoute, '/subagent-cleaner/api/state', { state: { purgedIds: ['p3', 'p1'], hiddenIds: [] } })
  assert.deepEqual(r7b.body.state.purgedIds, ['p1', 'p2', 'p3'], 'host unions purgedIds with the previous state')
  assert.deepEqual(r7b.body.state.hiddenIds, [], 'other fields still follow the incoming state')

  // 8. oversized batches are rejected outright (never silently truncated)
  const r8 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: Array.from({ length: 501 }, (_, i) => 'bulk-' + i) })
  assert.equal(r8.status, 400)
  assert.equal(r8.body.error, 'too-many-ids')

  // 9. liveness is re-checked before each directory removal, narrowing the resume race
  liveAfterCalls = { id: ID_RACE, after: 2 }
  const r9 = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_RACE] })
  assert.equal(r9.body.results[0].ok, false)
  assert.equal(r9.body.results[0].error, 'live')
  assert.equal(r9.body.results[0].removed.length, 1, 'exactly the first directory was removed before the session went live again')
  assert.equal(fs.existsSync(r9.body.results[0].removed[0]), false)
  assert.equal([subRaceA, subRaceB].filter(d => fs.existsSync(d)).length, 1, 'the remaining directory is kept once liveness is detected')
  liveAfterCalls = null
  const r9b = await postJson(purgeRoute, '/subagent-cleaner/api/purge', { ids: [ID_RACE] })
  assert.equal(r9b.body.results[0].ok, true)
  assert.equal([subRaceA, subRaceB].filter(d => fs.existsSync(d)).length, 0)
  assert.equal(fs.existsSync(path.join(projCacheRoot, ID_RACE + '.json')), false)

  purgeDisposed()
  assert.equal(purgeRoute, null, 'purge route disposer works')
  fs.rmSync(tmpHome, { recursive: true, force: true })
}
console.log('✓ host purge tests passed')

// ── Generic path resolution tests ────────────────────────────────────────────
{
  const fakeHome = path.join(tmpHome, 'fake-user')
  const pDefault = hostMod.defaultPaths({}, fakeHome)
  assert.equal(pDefault.home, path.resolve(fakeHome, '.dsh'))
  assert.equal(pDefault.sessionsRoot, path.join(pDefault.home, 'sessions'))
  assert.equal(pDefault.stateFile, path.join(pDefault.home, 'profiles', 'desktop', 'data', 'subagent-cleaner-state.json'))

  const pTilde = hostMod.defaultPaths({ DSH_HOME: '~/portable', DSH_PROFILE: 'web' }, fakeHome)
  assert.equal(pTilde.home, path.resolve(fakeHome, 'portable'))
  assert.equal(pTilde.sessionsRoot, path.join(pTilde.home, 'sessions'))
  assert.equal(pTilde.stateFile, path.join(pTilde.home, 'profiles', 'web', 'data', 'subagent-cleaner-state.json'))

  const customHome = path.join(tmpHome, 'custom-home')
  const pCustom = hostMod.defaultPaths({ DSH_HOME: customHome, DSH_PROFILE: '../evil' }, fakeHome)
  assert.equal(pCustom.home, customHome)
  assert.equal(pCustom.stateFile, path.join(customHome, 'profiles', 'desktop', 'data', 'subagent-cleaner-state.json'), 'unsafe profile name falls back to desktop')

  // The persistence service may register after this plugin: health and purge must resolve its root lazily.
  const svcHome = path.join(tmpHome, 'svc-home')
  const svcSessions = path.join(svcHome, 'sessions')
  const svcProjCache = path.join(svcHome, 'storages', 'session_projcache', 'sessions')
  const svcProjDir = path.join(svcSessions, 'projSvc')
  fs.mkdirSync(svcProjDir, { recursive: true })
  fs.mkdirSync(svcProjCache, { recursive: true })
  const ID_SVC = '88888888-8888-4888-8888-888888888888'
  const svcDir = path.join(svcProjDir, hostMod.encodeSegment(ID_SVC))
  fs.mkdirSync(svcDir, { recursive: true })
  fs.writeFileSync(path.join(svcDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, id: ID_SVC, cwd: 'C:\\\\x', parentSession: 'session-root', origin: 'subagent', delegationDepth: 1 }) + '\n')))
  fs.writeFileSync(path.join(svcProjCache, hostMod.encodeSegment(ID_SVC) + '.json'), '{}')

  const savedEnv = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_PROFILE: process.env.DSH_PROFILE,
    DSH_SUBAGENT_CLEANER_SESSIONS_ROOT: process.env.DSH_SUBAGENT_CLEANER_SESSIONS_ROOT,
    DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT: process.env.DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT,
  }
  delete process.env.DSH_HOME
  delete process.env.DSH_PROFILE
  delete process.env.DSH_SUBAGENT_CLEANER_SESSIONS_ROOT
  delete process.env.DSH_SUBAGENT_CLEANER_PROJCACHE_ROOT
  try {
    let serviceAvailable = false
    let svcRoute = null
    const svcStateFile = path.join(tmpHome, 'svc-state.json')
    hostMod.apply({
      logger: { info() {}, warn(m) { throw new Error('unexpected host warn: ' + m) } },
      get(name) {
        if (name === 'sessionPersistence' && serviceAvailable) return { root: svcSessions }
        return undefined
      },
      inject(names, cb) {
        assert.deepEqual(names, ['webServer'])
        cb({
          effect(fn) { fn() },
          webServer: { register(r) { svcRoute = r; return () => {} } },
        })
      },
    }, { stateFile: svcStateFile })
    assert(svcRoute, 'lazy host route registered')

    const resA = mockRes()
    await svcRoute.handler({ method: 'GET', url: '/subagent-cleaner/api/health' }, resA)
    const healthA = JSON.parse(resA.body)
    assert.equal(healthA.version, '1.2.2')
    assert.equal(healthA.paths.sessionsRoot, path.join(os.homedir(), '.dsh', 'sessions'), 'before the service exists, falls back to the OS home .dsh')
    assert.equal(healthA.paths.projCacheRoot, path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions'))

    serviceAvailable = true
    const resB = mockRes()
    await svcRoute.handler({ method: 'GET', url: '/subagent-cleaner/api/health' }, resB)
    const healthB = JSON.parse(resB.body)
    assert.equal(healthB.paths.sessionsRoot, svcSessions, 'uses the live sessionPersistence root once available')
    assert.equal(healthB.paths.projCacheRoot, svcProjCache)

    const pr = await postJson(svcRoute, '/subagent-cleaner/api/purge', { ids: [ID_SVC] })
    assert.equal(pr.status, 200)
    assert.equal(pr.body.results[0].ok, true, JSON.stringify(pr.body.results[0]))
    assert.equal(fs.existsSync(svcDir), false, 'purge used the lazily resolved service root')
    assert.equal(fs.existsSync(path.join(svcProjCache, hostMod.encodeSegment(ID_SVC) + '.json')), false)
  } finally {
    for (const k of Object.keys(savedEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  }
}
console.log('✓ generic path resolution tests passed')

// ── Pure client helpers test ─────────────────────────────────────────────────
function loadClientModule() {
  let loaded = null
  const fakeWindow = {
    __ModuleLoader__: { load(mod) { loaded = mod } },
    localStorage: { getItem() { return null }, setItem() {} },
  }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', fs.readFileSync(path.join(pkgDir, 'client.js'), 'utf8'))(fakeWindow, {}, undefined, setTimeout, clearTimeout)
  assert(loaded && loaded.id === 'dsh-subagent-cleaner')
  const fakeReact = {
    createElement: () => ({}),
    useSyncExternalStore: () => {},
    useRef: () => ({ current: null }),
    useState: () => [false, () => {}],
  }
  return loaded.factory((name) => (name === 'react' ? fakeReact : {}))
}

const clientMod = loadClientModule()
const { cleanPersisted, isStaleUnfinished, visibleItemsOf, wrapHubItems, STALE_3D_MS } = clientMod.__core
assert.equal(clientMod.inject[0], 'slots')

{
  const def = cleanPersisted({ hiddenIds: ['a', 'a', 1, ''], autoDone: 1, extra: 'x' })
  assert.equal(def.hiddenIds.length, 1)
  assert.equal(def.autoDone, true)
  assert.equal(def.autoStale3d, true, 'autoStale3d defaults ON')
  assert.equal(def.autoArchiveStale3d, false, 'autoArchiveStale3d defaults OFF')
  assert.equal(cleanPersisted({ autoStale3d: false }).autoStale3d, false)
  assert.deepEqual(def.purgedIds, [], 'purgedIds defaults to []')
  assert.deepEqual(cleanPersisted({ purgedIds: ['p1', 'p1', '', 3, null], hiddenIds: [] }).purgedIds, ['p1'], 'purgedIds dedup + type filter')
  assert.deepEqual(cleanPersisted(null).purgedIds, [])

  const now = Date.now()
  const fourDaysAgo = now - 4 * 24 * 3600 * 1000
  const twoDaysAgo = now - 2 * 24 * 3600 * 1000
  assert.equal(isStaleUnfinished({ id: 'x', status: 'inactive' }, fourDaysAgo, now), true)
  assert.equal(isStaleUnfinished({ id: 'x', status: 'inactive' }, twoDaysAgo, now), false)
  assert.equal(isStaleUnfinished({ id: 'x', status: 'done' }, fourDaysAgo, now), false, 'done is never stale-unfinished')
  assert.equal(isStaleUnfinished({ id: 'x', status: 'running' }, fourDaysAgo, now), false, 'running is never auto-archived')

  assert.equal(STALE_3D_MS, 3 * 24 * 3600 * 1000)
  const list = [
    { id: 'a', status: 'done', time: fourDaysAgo },
    { id: 'b', status: 'running' },
    { id: 'c', status: 'failed' },
    { id: 'd', status: 'canceled', time: fourDaysAgo },
    { id: 'e', status: 'inactive', time: fourDaysAgo },
    { id: 'f', status: 'inactive', time: twoDaysAgo },
  ]
  assert.deepEqual(visibleItemsOf(list, new Set(), false, false, new Set()).map(x => x.id), ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.deepEqual(visibleItemsOf(list, new Set(['b']), true, true, new Set()).map(x => x.id), ['e', 'f'])
  const staleF = { enabled: true, now, maxAgeMs: STALE_3D_MS, timeOf: (it) => it.time }
  assert.deepEqual(visibleItemsOf(list, new Set(), false, false, new Set(), staleF).map(x => x.id), ['a', 'b', 'c', 'f'], 'only >3d unfinished non-running filtered')
  const staleOverride = new Set(['e'])
  assert(visibleItemsOf(list, new Set(), false, false, staleOverride, staleF).some(x => x.id === 'e'), 'visibleOverride keeps stale item visible')
  assert.deepEqual(visibleItemsOf(list, new Set(), false, false, new Set(), undefined, new Set(['a', 'c'])).map(x => x.id), ['b', 'd', 'e', 'f'], 'purged items are always hidden')
  assert.deepEqual(visibleItemsOf(list, new Set(['b']), false, false, new Set(['b']), undefined, new Set(['b', 'e'])).map(x => x.id), ['a', 'c', 'd', 'f'], 'purge beats override')

  // hub wrapping: memoization + unsubscribe + restore
  const m1 = new Map([['sess-1', new Map([['subagents', list], ['jobs', [{ id: 'j1' }]]])]])
  const rawSubs = new Set()
  let emitCount = 0
  const hubItems = {
    getSnapshot() { return m1 },
    subscribe(fn) { rawSubs.add(fn); return () => rawSubs.delete(fn) },
  }
  const revListeners = new Set()
  let st = { rev: 0, hiddenIds: [], autoDone: true, autoEnded: false, visibleOverrides: new Set() }
  const bridge = wrapHubItems(hubItems, () => st, (fn) => { revListeners.add(fn); return () => revListeners.delete(fn) })
  assert(bridge && bridge.isAttached())
  const snap1 = hubItems.getSnapshot()
  const snap2 = hubItems.getSnapshot()
  assert.equal(snap1, snap2, 'memoized reference stable across repeated getSnapshot')
  assert.deepEqual(snap1.get('sess-1').get('subagents').map(x => x.id), ['b', 'c', 'd', 'e', 'f'])
  assert.deepEqual(snap1.get('sess-1').get('jobs').map(x => x.id), ['j1'], 'other activity untouched')

  let notified = 0
  const off = hubItems.subscribe(() => { notified += 1 })
  assert.equal(rawSubs.size, 1, 'subscribed to raw source once per subscriber')
  rawSubs.forEach(fn => fn())
  st = { ...st, rev: st.rev + 1, hiddenIds: ['b'] }
  revListeners.forEach(fn => fn())
  assert.equal(notified, 2)
  off()
  assert.equal(rawSubs.size, 0)
  assert.equal(revListeners.size, 0)

  const rawGetFn = bridge.rawGet
  void rawGetFn
  bridge.restore()
  assert.equal(hubItems.getSnapshot().get('sess-1').get('subagents').length, 6, 'restored unfiltered reference')
  assert.equal(hubItems.getSnapshot().get('sess-1').get('subagents').length, 6, 'unfiltered after restore')
}
console.log('✓ pure client filter tests passed')

// ── Full client apply() integration with stubbed ctx ─────────────────────────
{
  const now = Date.now()
  const fourDaysAgo = now - 4 * 24 * 3600 * 1000
  let loadedMod = null
  const storageMap = new Map()
  const docListeners = new Map()
  const fakeTimers = []
  const purgeCalls = []
  let purgeResponder = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(mod) { loadedMod = mod } },
      localStorage: {
        getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null },
        setItem(k, v) { storageMap.set(k, String(v)) },
      },
    },
    document: {
      addEventListener(type, fn) { docListeners.set(type, fn) },
      removeEventListener(type) { docListeners.delete(type) },
    },
    fetch: (url, opts) => {
      if (String(url).includes('/api/purge')) {
        const body = JSON.parse(opts.body)
        purgeCalls.push({ url, opts, body })
        const results = purgeResponder ? purgeResponder(body.ids) : body.ids.map(id => ({ id, ok: true }))
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, results }) })
      }
      fakeTimers.push({ url, opts })
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, state: null }) })
    },
    setTimeout: (fn) => { fn(); return 1 },
    clearTimeout: () => {},
  }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', fs.readFileSync(path.join(pkgDir, 'client.js'), 'utf8'))(sandbox.window, sandbox.document, sandbox.fetch, sandbox.setTimeout, sandbox.clearTimeout)
  loadedMod = loadedMod

  const makeItemsHub = () => {
    const subs = new Set()
    const stateMap = new Map([
      ['sess-A', new Map([
        ['subagents', [
          { id: 'c1', status: 'done', text: 'done 1' },
          { id: 'c2', status: 'done', text: 'done 2' },
          { id: 'c3', status: 'running', text: 'run 1' },
          { id: 'c4', status: 'failed', text: 'fail 1' },
          { id: 'c5', status: 'inactive', time: fourDaysAgo, text: 'stale 4d' },
          { id: 'c6', status: 'inactive', time: now - 3600_000, text: 'recent inactive 1h' },
        ]],
        ['jobs', [{ id: 'j1', status: 'done' }]],
      ])],
    ])
    return {
      map: stateMap,
      getSnapshot() { return stateMap },
      subscribe(fn) { subs.add(fn); return () => subs.delete(fn) },
      emit() { subs.forEach(fn => fn()) },
      subs,
    }
  }
  const hub = makeItemsHub()
  const origGet = hub.getSnapshot
  const menus = new Map()
  const notices = []
  let opened = null
  const slotRegs = []
  const effects = []
  const archivedCalls = []
  const mockUiWorkspace = {
    archiveSession: async (id, opts) => { archivedCalls.push({ id, opts }) },
  }

  function makeCtxFor(name) {
    return {
      slots: {
        inject(slotName, cb) { cb() },
        register(opts, comp) { slotRegs.push({ opts, comp }); return () => {} },
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d) },
      inject(names, cb) {
        if (Array.isArray(names) && names[0] === 'sessionPanelActivities') {
          cb({ sessionPanelActivities: { items: hub, register() {} }, effect(fn) { effects.push(fn()) } })
        } else if (Array.isArray(names) && names[0] === 'contextMenus') {
          cb({ contextMenus: mockCm, effect(fn) { effects.push(fn()) } })
        } else if (Array.isArray(names) && names[0] === 'uiWorkspace') {
          cb({ uiWorkspace: mockUiWorkspace, effect(fn) { effects.push(fn()) } })
        }
      },
    }
  }
  const mockCm = {
    register(def) { menus.set(def.target + ':' + def.id, def); return () => menus.delete(def.target + ':' + def.id) },
    open(target, point, opts) { opened = { target, point, opts } },
    close() { opened = 'closed' },
    notify(text, success, action) { notices.push({ text, success, action }) },
    opener: { getSnapshot: () => null, subscribe: () => () => {} },
    active: { getSnapshot: () => null, subscribe: () => () => {} },
  }

  function RiskStub() { return null }
  const mod = loadedMod.factory((name) => name === 'react'
    ? { createElement: (...args) => ({ args }), Fragment: Symbol('Fragment'), useSyncExternalStore: () => {}, useRef: () => ({ current: null }), useState: (init) => [init, () => {}] }
    : { IconEyeOffOutlineRegular: () => null, RiskConfirmation: RiskStub })
  mod.apply(makeCtxFor('root'))

  assert(menus.size === 2, 'registered batch + row menu contributions')
  assert.equal(slotRegs.length, 1)
  assert.equal(slotRegs[0].opts.name, 'conversation.session.header.actions')
  assert.notEqual(hub.getSnapshot, origGet, 'hub.items.getSnapshot wrapped')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['c1', 'c2', 'c3', 'c4', 'c6'], 'autoStale3d defaults ON: 4d-old inactive c5 hidden initially')
  // Restore classic 4-item baseline for legacy assertions below; re-test stale + archive separately afterwards.
  hub.map.get('sess-A').set('subagents', [
    { id: 'c1', status: 'done', text: 'done 1' },
    { id: 'c2', status: 'done', text: 'done 2' },
    { id: 'c3', status: 'running', text: 'run 1' },
    { id: 'c4', status: 'failed', text: 'fail 1' },
  ])
  hub.emit()

  const batchDef = [...menus.values()].find(d => d.target === 'subagentCleanerBatch')
  const rowDef = [...menus.values()].find(d => d.target === 'subagentCleanerRow')

  // 1. hide done batch via action run
  const batchActions = batchDef.resolve({ sessionId: 'sess-A' })
  const hideDoneAct = batchActions.find(a => a.id === 'sc-hide-done')
  assert.equal(hideDoneAct.label.includes('2'), true)
  hideDoneAct.run()
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['c3', 'c4'])
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('jobs').map(x => x.id), ['j1'])
  const undoCall = notices[notices.length - 1]
  assert(undoCall.action && undoCall.action.label === '撤销', 'toast offers Undo')

  // 2. undo restores
  undoCall.action.run()
  assert.equal(hub.getSnapshot().get('sess-A').get('subagents').length, 4, 'undo restores hidden items')

  // 3. hide again + restore via row action
  hideDoneAct.run()
  assert.equal(hub.getSnapshot().get('sess-A').get('subagents').length, 2)
  const rowHiddenActions = rowDef.resolve({ sessionId: 'sess-A', itemId: 'c1', status: 'done' })
  const showOne = rowHiddenActions.find(a => a.id === 'scr-show-one')
  assert(showOne, 'hidden item shows restore action')
  showOne.run()
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['c1', 'c3', 'c4'])

  // 4. autoDone toggle hides remaining done c2, and restoring single works via override
  batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-auto-done').run()
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['c3', 'c4'], 'autoDone hides both done items')
  const rowC2 = rowDef.resolve({ sessionId: 'sess-A', itemId: 'c2', status: 'done' })
  rowC2.find(a => a.id === 'scr-show-one').run()
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['c2', 'c3', 'c4'], 'override keeps restored item visible while autoDone on')

  // 5. raw DOM right-click opens KIND_ROW and suppresses native default
  const cmListener = docListeners.get('contextmenu')
  let prevented = false
  cmListener({
    target: { closest: (sel) => sel.includes('data-activity-row') ? { getAttribute: (k) => (k === 'data-activity-row' ? 'c3' : 'running'), closest: () => null } : null },
    clientX: 100, clientY: 200,
    preventDefault() { prevented = true },
    stopPropagation() {},
  })
  assert(prevented, 'preventDefault on subagent row right-click')
  assert(opened && opened.target.kind === 'subagentCleanerRow' && opened.target.value.itemId === 'c3')

  // 5b. stale (>3d non-done, non-running) filter, manual hide, and reversible archive via uiWorkspace
  hub.map.get('sess-A').set('subagents', [
    { id: 's-done', status: 'done', time: fourDaysAgo },
    { id: 's-run', status: 'running', time: fourDaysAgo },
    { id: 's-stale', status: 'inactive', time: fourDaysAgo },
    { id: 's-recent', status: 'inactive', time: now - 3600_000 },
  ])
  // clear autoDone left over from step 4 so done item visibility is independent
  batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-auto-done').run()
  hub.emit()
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['s-done', 's-run', 's-recent'], 'autoStale3d auto-hides only s-stale')

  batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-auto-stale3d').run() // toggle OFF
  assert.equal(hub.getSnapshot().get('sess-A').get('subagents').some(x => x.id === 's-stale'), true, 'toggling autoStale3d off shows s-stale again')
  batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-archive-stale3d').run()
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(archivedCalls.map(c => [c.id, c.opts.stopActivity]), [['s-stale', true]], 'archive only stale non-running item with stopActivity:true')
  assert(!hub.getSnapshot().get('sess-A').get('subagents').some(x => x.id === 's-stale'), 'archived item removed from panel via hiddenIds')
  // restore archive-side hiddenIds so teardown assertion below sees clean manual state is irrelevant, just leave it

  // 5c. permanent deletion: menu entries, RiskConfirmation acknowledgement, purge API, purgedIds persistence
  hub.map.get('sess-A').set('subagents', [
    { id: 'p-done-1', status: 'done', text: 'x' },
    { id: 'p-done-2', status: 'done', text: 'y' },
    { id: 'p-run', status: 'running', text: 'z' },
    { id: 'p-fail', status: 'failed', text: 'w' },
  ])
  hub.emit()
  const headerComp = slotRegs[0].comp
  assert.equal(typeof headerComp, 'function')

  // batch entry only counts completed (done) items; running/failed are not offered
  let batchPurge = batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-purge-done')
  assert(batchPurge, 'batch menu offers permanent delete')
  assert.equal(batchPurge.danger, true)
  assert.equal(batchPurge.label.includes('2'), true)
  // row entry: offered for failed, not for running, not for a root/unknown row
  let rowPurge = rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-fail', status: 'failed' }).find(a => a.id === 'scr-purge-one')
  assert(rowPurge && rowPurge.danger === true, 'row menu offers permanent delete for failed subagent')
  assert.equal(rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-run', status: 'running' }).some(a => a.id === 'scr-purge-one'), false, 'running subagent cannot be permanently deleted')
  assert.equal(rowDef.resolve({ sessionId: 'sess-A', itemId: 'j1', status: '' }).some(a => a.id === 'scr-purge-one'), false, 'unknown status not offered')
  // raw item status wins over the DOM status: a running subagent is never offered even if the DOM says done
  assert.equal(rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-run', status: 'done' }).some(a => a.id === 'scr-purge-one'), false, 'raw running status is authoritative')

  // clicking batch purge opens RiskConfirmation, does not call the host yet
  batchPurge.run()
  assert.equal(purgeCalls.length, 0, 'no request before confirmation')
  let rendered = headerComp({ sessionId: 'sess-A' })
  let dialog = rendered.args[3]
  assert(dialog && dialog.args[0] === RiskStub, 'RiskConfirmation rendered when pending')
  let props = dialog.args[1]
  assert.equal(props.open, true)
  assert(props.description.includes('2'))
  assert.equal(props.acknowledged, false)
  assert.equal(props.disabled, false)
  // confirm without ticking the acknowledgement does nothing
  props.onConfirm()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(purgeCalls.length, 0, 'confirm without acknowledgement does nothing')
  // tick the box -> re-render shows acknowledged, confirm sends purge for the 2 done ids
  props.onAcknowledgedChange(true)
  rendered = headerComp({ sessionId: 'sess-A' })
  props = rendered.args[3].args[1]
  assert.equal(props.acknowledged, true)
  props.onConfirm()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(purgeCalls.length, 1)
  assert.equal(purgeCalls[0].url, '/subagent-cleaner/api/purge')
  assert.equal(purgeCalls[0].opts.method, 'POST')
  assert.deepEqual(purgeCalls[0].body, { ids: ['p-done-1', 'p-done-2'] })
  assert.equal(notices[notices.length - 1].success, true)
  assert(notices[notices.length - 1].text.includes('已永久删除 2 个'))
  // rows hidden by purgedIds even though the raw catalog still lists them (parent log untouched)
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['p-run', 'p-fail'])
  assert(hub.map.get('sess-A').get('subagents').some(x => x.id === 'p-done-1'), 'raw catalog rows stay in memory; only filtering hides them')
  assert.equal(headerComp({ sessionId: 'sess-A' }).args[3] == null, true, 'dialog closed after success')
  // persisted to host state (debounced save) and localStorage
  assert(fakeTimers.some(c => c.url === '/subagent-cleaner/api/state' && c.opts && String(c.opts.body).includes('p-done-1')), 'purgedIds saved to host state')
  const stored = JSON.parse(storageMap.get('dsh-subagent-cleaner:state:v1'))
  assert.deepEqual(stored.purgedIds, ['p-done-1', 'p-done-2'])
  // purged rows: no restore, no second purge
  const purgedRow = rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-done-1', status: 'done' })
  assert.equal(purgedRow.some(a => a.id === 'scr-show-one'), false, 'purged row cannot be restored')
  assert.equal(purgedRow.some(a => a.id === 'scr-purge-one'), false, 'purged row cannot be purged again')
  // batch purge now only offers the failed item (done ones are gone)
  batchPurge = batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-purge-done')
  assert(batchPurge.disabled === true, 'no done items left to purge')

  // row purge of a failed subagent + partial failure response handling
  purgeResponder = (ids) => ids.map(id => (id === 'p-fail' ? { id, ok: false, error: 'live' } : { id, ok: true }))
  rowPurge = rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-fail', status: 'failed' }).find(a => a.id === 'scr-purge-one')
  rowPurge.run()
  rendered = headerComp({ sessionId: 'sess-A' })
  props = rendered.args[3].args[1]
  assert(props.description.includes('1'))
  props.onAcknowledgedChange(true)
  props = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
  props.onConfirm()
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(purgeCalls[1].body, { ids: ['p-fail'] })
  assert.equal(notices[notices.length - 1].success, false, 'failure reported')
  assert(notices[notices.length - 1].text.includes('永久删除失败') && notices[notices.length - 1].text.includes('仍在运行'), 'failure reason is humanized')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['p-run', 'p-fail'], 'failed item stays visible and retryable')
  assert.equal(headerComp({ sessionId: 'sess-A' }).args[3] == null, true, 'dialog closed after failure')
  assert.equal(stored.purgedIds.includes('p-fail'), false)

  // cancel: ticking then cancelling closes without calling the host and keeps state untouched
  purgeResponder = null
  batchPurge = batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-purge-done')
  assert.equal(batchPurge.disabled, true)
  rowPurge = rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-fail', status: 'failed' }).find(a => a.id === 'scr-purge-one')
  rowPurge.run()
  props = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
  props.onAcknowledgedChange(true)
  props = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
  assert.equal(props.acknowledged, true)
  props.onCancel()
  assert.equal(purgeCalls.length, 2, 'cancel sends no request')
  assert.equal(headerComp({ sessionId: 'sess-A' }).args[3] == null, true, 'dialog closed after cancel')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['p-run', 'p-fail'])

  // a second batch purge after acknowledging only once requires a fresh acknowledgement
  rowPurge = rowDef.resolve({ sessionId: 'sess-A', itemId: 'p-fail', status: 'failed' }).find(a => a.id === 'scr-purge-one')
  rowPurge.run()
  props = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
  assert.equal(props.acknowledged, false, 'fresh dialog requires fresh acknowledgement')
  props.onConfirm()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(purgeCalls.length, 2)
  props.onAcknowledgedChange(true)
  props = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
  props.onConfirm()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(purgeCalls.length, 3)
  assert.equal(notices[notices.length - 1].success, true)
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['p-run'])

  async function confirmPurgeViaBatch() {
    batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-purge-done').run()
    let p = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
    p.onAcknowledgedChange(true)
    p = headerComp({ sessionId: 'sess-A' }).args[3].args[1]
    p.onConfirm()
    await new Promise(r => setTimeout(r, 40))
  }

  // 5d. rows the host reports as notFound were never on disk: hide them, but do not claim they were deleted
  hub.map.get('sess-A').set('subagents', [
    { id: 'g-1', status: 'done' },
    { id: 'g-2', status: 'done' },
    { id: 'g-run', status: 'running' },
  ])
  hub.emit()
  purgeResponder = (ids) => ids.map(id => ({ id, ok: true, notFound: true, removed: [] }))
  let mark = purgeCalls.length
  await confirmPurgeViaBatch()
  assert.equal(purgeCalls.length, mark + 1)
  assert.deepEqual(purgeCalls[mark].body, { ids: ['g-1', 'g-2'] })
  let lastNotice = notices[notices.length - 1]
  assert.equal(lastNotice.success, true)
  assert(lastNotice.text.includes('未找到本机会话文件') && lastNotice.text.includes('已从面板移除 2 个条目'), lastNotice.text)
  assert.equal(lastNotice.text.includes('已永久删除'), false, 'nothing was deleted, so no deletion claim')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['g-run'], 'dangling rows are hidden')

  // 5e. mixed response: real deletions and dangling rows are reported separately
  hub.map.get('sess-A').set('subagents', [
    { id: 'm-gone', status: 'done' },
    { id: 'm-real', status: 'done' },
  ])
  hub.emit()
  purgeResponder = (ids) => ids.map(id => (id === 'm-gone' ? { id, ok: true, notFound: true, removed: [] } : { id, ok: true, removed: ['x'] }))
  await confirmPurgeViaBatch()
  lastNotice = notices[notices.length - 1]
  assert.equal(lastNotice.success, true)
  assert(lastNotice.text.includes('已永久删除 1 个') && lastNotice.text.includes('另有 1 个未找到本机会话文件'), lastNotice.text)
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents'), [])

  // 5f. large batches are split into chunks below the host limit; every id is sent exactly once
  const bulkItems = Array.from({ length: 230 }, (_, i) => ({ id: 'bulk-' + i, status: 'done' }))
  hub.map.get('sess-A').set('subagents', bulkItems)
  hub.emit()
  purgeResponder = null
  mark = purgeCalls.length
  await confirmPurgeViaBatch()
  const bulkCalls = purgeCalls.slice(mark)
  assert.equal(bulkCalls.length, 3, '230 ids are sent in 3 chunks')
  assert.deepEqual(bulkCalls.map(c => c.body.ids.length), [100, 100, 30])
  assert.deepEqual(bulkCalls.flatMap(c => c.body.ids), bulkItems.map(it => it.id), 'all ids sent once, in order')
  lastNotice = notices[notices.length - 1]
  assert.equal(lastNotice.success, true)
  assert(lastNotice.text.includes('已永久删除 230 个'), lastNotice.text)
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents'), [], 'all 230 rows hidden')

  // 5g. one failed chunk does not discard the other chunks: failures stay visible and retryable
  const failItems = Array.from({ length: 150 }, (_, i) => ({ id: 'f-' + i, status: 'done' }))
  hub.map.get('sess-A').set('subagents', failItems)
  hub.emit()
  purgeResponder = (ids) => {
    if (ids.includes('f-0')) throw new Error('network down')
    return ids.map(id => ({ id, ok: true }))
  }
  mark = purgeCalls.length
  await confirmPurgeViaBatch()
  assert.equal(purgeCalls.length, mark + 2, 'both chunks were attempted')
  lastNotice = notices[notices.length - 1]
  assert.equal(lastNotice.success, false)
  assert(lastNotice.text.includes('已永久删除 50 个') && lastNotice.text.includes('100 个未删除') && lastNotice.text.includes('请求失败'), lastNotice.text)
  const stillVisible = hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id)
  assert.equal(stillVisible.length, 100, 'failed chunk stays visible')
  assert.equal(stillVisible.includes('f-0'), true)
  assert.equal(stillVisible.includes('f-149'), false, 'successful chunk is hidden')
  const storedAfterPartial = JSON.parse(storageMap.get('dsh-subagent-cleaner:state:v1'))
  assert.equal(storedAfterPartial.purgedIds.includes('f-0'), false)
  assert.equal(storedAfterPartial.purgedIds.includes('f-149'), true)

  // 5h. an undo toast from before a purge must not resurrect purged ids
  hub.map.get('sess-A').set('subagents', [
    { id: 'u-1', status: 'done' },
    { id: 'u-2', status: 'done' },
    { id: 'u-run', status: 'running' },
  ])
  hub.emit()
  purgeResponder = null
  batchDef.resolve({ sessionId: 'sess-A' }).find(a => a.id === 'sc-hide-done').run()
  const hideNotice = notices[notices.length - 1]
  assert(hideNotice.action && hideNotice.action.label === '撤销')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['u-run'])
  await confirmPurgeViaBatch()
  assert.equal(JSON.parse(storageMap.get('dsh-subagent-cleaner:state:v1')).purgedIds.includes('u-1'), true)
  hideNotice.action.run()
  const storedAfterUndo = JSON.parse(storageMap.get('dsh-subagent-cleaner:state:v1'))
  assert.equal(storedAfterUndo.purgedIds.includes('u-1') && storedAfterUndo.purgedIds.includes('u-2'), true, 'undo keeps purged ids')
  assert.deepEqual(hub.getSnapshot().get('sess-A').get('subagents').map(x => x.id), ['u-run'], 'purged rows stay hidden after undo')

  // 6. teardown restores hub methods and listeners
  for (const d of effects.reverse()) {
    try { d() } catch {}
  }
  assert.equal(hub.getSnapshot, origGet, 'teardown restores original getSnapshot')
  assert.equal(menus.size, 0, 'teardown unregisters menus')
  assert.equal(docListeners.size, 0, 'teardown removes contextmenu listener')
}
console.log('✓ full client apply() integration test passed')

// leave no test artifacts behind
try { fs.unlinkSync(stateFile) } catch {}
try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}
