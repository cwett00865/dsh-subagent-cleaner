/**
 * dsh-subagent-cleaner — client half.
 * Hides completed (or manually chosen) Subagent items from the Session panel's
 * Subagents activity list by wrapping the `sessionPanelActivities` item hub.
 *
 * Hiding / archiving ONLY filters what the panel renders:
 *  - never deletes session logs, files, or transcript entries
 *  - never interrupts or disposes running subagent tasks
 *  - never touches archived sessions or sidebar conversations
 *
 * The explicit "永久删除（不可恢复）" entry is the single exception: after the user ticks the
 * acknowledgement in a RiskConfirmation dialog, the host deletes the on-disk session directory of
 * the confirmed, non-running subagent sessions and the ids are remembered in `purgedIds` so the
 * dangling catalog rows (and their children) stay hidden.
 */
window.__ModuleLoader__.load({
  id: 'dsh-subagent-cleaner',
  factory(require) {
    const React = require('react')
    let primitives = {}
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch (_) {
      primitives = {}
    }

    const STORAGE_KEY = 'dsh-subagent-cleaner:state:v1'
    const KIND_BATCH = 'subagentCleanerBatch'
    const KIND_ROW = 'subagentCleanerRow'
    const OPENER_BATCH = 'subagent-cleaner-batch-opener'
    const OPENER_ROW = 'subagent-cleaner-row-opener'
    const ACTIVITY_ID = 'subagents'
    const MENU_WIDTH = 276
    const STALE_3D_MS = 3 * 24 * 60 * 60 * 1000
    const STALE_PREFS_KEY = 'dsh-subagent-cleaner:stale-prefs:v1'
    // Must stay well below the host's per-request limit (MAX_PURGE_BATCH = 500).
    const PURGE_CHUNK_SIZE = 100

    function cleanStalePrefs(raw) {
      const src = raw && typeof raw === 'object' ? raw : {}
      return {
        autoStale3d: src.autoStale3d !== false,
        autoArchiveStale3d: Boolean(src.autoArchiveStale3d),
      }
    }

    function readLocalStalePrefs() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return null
        const raw = window.localStorage.getItem(STALE_PREFS_KEY)
        return raw ? cleanStalePrefs(JSON.parse(raw)) : null
      } catch (_) {
        return null
      }
    }

    function cleanPersisted(raw) {
      const src = raw && typeof raw === 'object' ? raw : {}
      const ids = Array.isArray(src.hiddenIds) ? src.hiddenIds : []
      const purged = Array.isArray(src.purgedIds) ? src.purgedIds : []
      return {
        hiddenIds: [...new Set(ids.filter(x => typeof x === 'string' && x.length > 0))],
        purgedIds: [...new Set(purged.filter(x => typeof x === 'string' && x.length > 0))],
        autoDone: Boolean(src.autoDone),
        autoEnded: Boolean(src.autoEnded),
        autoStale3d: src.autoStale3d !== false,
        autoArchiveStale3d: Boolean(src.autoArchiveStale3d),
        updatedAt: typeof src.updatedAt === 'number' ? src.updatedAt : 0,
      }
    }

    function isEndedStatus(status) {
      return status === 'failed' || status === 'canceled'
    }

    /**
     * Non-completed, non-running items whose last activity was longer than maxAgeMs ago.
     * @param {object} item - panel activity item.
     * @param {number} timeMs - last activity timestamp (epoch ms).
     * @param {number} now - current timestamp (epoch ms).
     * @param {number} [maxAgeMs] - staleness threshold in ms (default 3 days).
     */
    function isStaleUnfinished(item, timeMs, now, maxAgeMs = STALE_3D_MS) {
      if (!item || item.status === 'done' || item.status === 'running') return false
      if (typeof timeMs !== 'number' || !(timeMs > 0)) return false
      return now - timeMs > maxAgeMs
    }

    /**
     * Pure filter: given one raw item list and visibility state, return items to show.
     * `hiddenSet` and `visibleOverrides` are Sets of item ids.
     * Optional `staleFilter` = `{ enabled, now, maxAgeMs, timeOf }`.
     */
    function visibleItemsOf(list, hiddenSet, autoDone, autoEnded, visibleOverrides, staleFilter, purgedSet) {
      const out = []
      for (const item of list) {
        if (!item || typeof item.id !== 'string') continue
        if (purgedSet && purgedSet.has(item.id)) continue
        if (hiddenSet.has(item.id)) continue
        if (!visibleOverrides.has(item.id)) {
          if (autoDone && item.status === 'done') continue
          if (autoEnded && isEndedStatus(item.status)) continue
          if (staleFilter && staleFilter.enabled
            && isStaleUnfinished(item, staleFilter.timeOf(item), staleFilter.now, staleFilter.maxAgeMs)) continue
        }
        out.push(item)
      }
      return out
    }

    /**
     * Wrap an activity hub's `{ getSnapshot, subscribe }` item source in place.
     * Returns `{ restore, refresh }` so tests and plugin teardown can detach cleanly.
     */
    function wrapHubItems(itemsObj, getFilterState, addRevListener) {
      if (!itemsObj || typeof itemsObj.getSnapshot !== 'function' || typeof itemsObj.subscribe !== 'function') {
        return null
      }
      const rawGet = itemsObj.getSnapshot
      const rawSub = itemsObj.subscribe
      let cache = { src: undefined, rev: -1, result: undefined }

      const computeFiltered = () => {
        const src = rawGet.call(itemsObj)
        const state = getFilterState()
        if (!src || !(src instanceof Map)) return src
        if (cache.src === src && cache.rev === state.rev) return cache.result

        const hiddenSet = new Set(state.hiddenIds)
        const purgedSet = new Set(state.purgedIds || [])
        let changed = false
        const next = new Map()
        for (const [sessionKey, byActivity] of src.entries()) {
          if (!byActivity || !(byActivity instanceof Map) || !byActivity.has(ACTIVITY_ID)) {
            next.set(sessionKey, byActivity)
            continue
          }
          const list = byActivity.get(ACTIVITY_ID)
          const arr = Array.isArray(list) ? list : []
          const stale = state.staleFilter || undefined
          const filtered = visibleItemsOf(arr, hiddenSet, state.autoDone, state.autoEnded, state.visibleOverrides, stale, purgedSet)
          if (filtered.length === arr.length) {
            next.set(sessionKey, byActivity)
            continue
          }
          changed = true
          const nextByActivity = new Map(byActivity)
          nextByActivity.set(ACTIVITY_ID, filtered)
          next.set(sessionKey, nextByActivity)
        }
        const result = changed ? next : src
        cache = { src, rev: state.rev, result }
        return result
      }

      const wrappedGet = () => computeFiltered()
      const wrappedSub = (listener) => {
        const offRaw = rawSub.call(itemsObj, listener)
        const offRev = addRevListener(listener)
        return () => {
          try { offRaw() } catch (_) {}
          offRev()
        }
      }

      itemsObj.getSnapshot = wrappedGet
      itemsObj.subscribe = wrappedSub

      return {
        rawGet: () => rawGet.call(itemsObj),
        rawSubscribe: (listener) => rawSub.call(itemsObj, listener),
        restore: () => {
          itemsObj.getSnapshot = rawGet
          itemsObj.subscribe = rawSub
        },
        isAttached: () => itemsObj.getSnapshot === wrappedGet,
      }
    }

    function apply(ctx) {
      const ReactObj = React
      const createEl = ReactObj.createElement
      const TooltipComp = primitives.Tooltip
      const IconOff = primitives.IconEyeOffOutlineRegular || primitives.IconEyeOutlineRegular

      // ── persistent state ────────────────────────────────────────────────────
      let state = (() => {
        try {
          const raw = window.localStorage.getItem(STORAGE_KEY)
          const base = raw ? cleanPersisted(JSON.parse(raw)) : cleanPersisted(null)
          const lp = readLocalStalePrefs()
          if (lp) return { ...base, ...lp }
          return base
        } catch (_) {
          return cleanPersisted(null)
        }
      })()
      // Session-only override: items explicitly restored by the user while an auto-hide toggle stays on.
      const visibleOverrides = new Set()
      let rev = 0
      const listeners = new Set()
      const uiListeners = new Set()
      let hubBridge = null
      let contextMenusRef = null
      let saveTimer = null
      let sessionsSvc = null
      let uiWorkspaceRef = null
      let disposed = false
      const archiveInFlight = new Set()
      let pendingPurge = null
      let purgeAck = { key: null, value: false }
      let purgeBusy = false
      let purgeSeq = 0

      function persistStalePrefs() {
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            window.localStorage.setItem(STALE_PREFS_KEY, JSON.stringify({
              autoStale3d: state.autoStale3d !== false,
              autoArchiveStale3d: Boolean(state.autoArchiveStale3d),
            }))
          }
        } catch (_) {}
      }

      function writeLocal() {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
        } catch (_) {}
        persistStalePrefs()
      }

      function scheduleHostSave() {
        if (typeof fetch !== 'function') return
        if (saveTimer !== null) clearTimeout(saveTimer)
        saveTimer = setTimeout(() => {
          saveTimer = null
          try {
            fetch('/subagent-cleaner/api/state', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ state }),
            }).catch(() => {})
          } catch (_) {}
        }, 150)
      }

      function bump(persist) {
        rev += 1
        writeLocal()
        if (persist !== false) scheduleHostSave()
        for (const fn of [...listeners]) {
          try { fn() } catch (_) {}
        }
        for (const fn of [...uiListeners]) {
          try { fn() } catch (_) {}
        }
      }

      const addRevListener = (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }

      const getSnapshotRev = () => rev
      const revSource = {
        getSnapshot: getSnapshotRev,
        subscribe: addRevListener,
      }

      // Best-effort host sync; localStorage already provided synchronous state above.
      function syncFromHost() {
        if (typeof fetch !== 'function') return
        try {
          fetch('/subagent-cleaner/api/state', { cache: 'no-store' })
            .then(r => (r && r.ok ? r.json() : null))
            .then(body => {
              const remote = body && body.state
              if (remote && typeof remote === 'object') {
                const cleanRemote = cleanPersisted(remote)
                // Purged ids are monotonic: never resurrect a deleted row because a remote copy is older.
                const remotePurged = cleanRemote.purgedIds
                cleanRemote.purgedIds = [...new Set([...(state.purgedIds || []), ...cleanRemote.purgedIds])]
                // Host builds before stale-pref support strip the two stale flags; local prefs win for them.
                const lp = readLocalStalePrefs()
                if (lp) {
                  cleanRemote.autoStale3d = lp.autoStale3d
                  cleanRemote.autoArchiveStale3d = lp.autoArchiveStale3d
                }
                if (cleanRemote.updatedAt >= state.updatedAt) {
                  state = cleanRemote
                  visibleOverrides.clear()
                  bump(false)
                  // The host copy may predate purgedIds support; push the merged list back.
                  if (cleanRemote.purgedIds.length !== remotePurged.length) scheduleHostSave()
                  return
                }
              }
              scheduleHostSave()
            })
            .catch(() => {})
        } catch (_) {}
      }

      // ── helpers over raw (unfiltered) activity items ────────────────────────
      function rawSubagentsOf(sessionId) {
        if (!hubBridge || !sessionId) return []
        try {
          const src = hubBridge.rawGet()
          if (!src || !(src instanceof Map)) return []
          const byActivity = src.get(sessionId)
          if (!byActivity || !(byActivity instanceof Map)) return []
          const list = byActivity.get(ACTIVITY_ID)
          return Array.isArray(list) ? list : []
        } catch (_) {
          return []
        }
      }

      function itemLastActivityMs(item) {
        const times = []
        if (item && typeof item.time === 'number' && Number.isFinite(item.time) && item.time > 0) times.push(item.time)
        try {
          const snap = sessionsSvc?.list?.getSnapshot?.()
          const id = item?.id
          if (snap && id) {
            const summary = snap.byId?.[id]
            if (summary && typeof summary.updatedAt === 'number' && Number.isFinite(summary.updatedAt) && summary.updatedAt > 0) {
              times.push(summary.updatedAt)
            }
            const timing = snap.projectionsBySession?.[id]?.values?.subagentTiming
            if (timing && typeof timing.lastTurnEndedAt === 'number' && Number.isFinite(timing.lastTurnEndedAt) && timing.lastTurnEndedAt > 0) {
              times.push(timing.lastTurnEndedAt)
            }
          }
        } catch (_) {}
        return times.length ? Math.max(...times) : 0
      }

      function staleFilterSpec() {
        return {
          enabled: state.autoStale3d !== false,
          now: Date.now(),
          maxAgeMs: STALE_3D_MS,
          timeOf: itemLastActivityMs,
        }
      }

      function statsFor(sessionId) {
        const rawList = rawSubagentsOf(sessionId)
        const purgedSet = new Set(state.purgedIds || [])
        const list = rawList.filter(it => !(it && typeof it.id === 'string' && purgedSet.has(it.id)))
        const hiddenSet = new Set(state.hiddenIds)
        const shown = visibleItemsOf(list, hiddenSet, state.autoDone, state.autoEnded, visibleOverrides, staleFilterSpec())
        let doneShown = 0
        let endedShown = 0
        for (const item of shown) {
          if (item.status === 'done') doneShown += 1
          else if (isEndedStatus(item.status)) endedShown += 1
        }
        const now = Date.now()
        const staleList = list.filter(it => isStaleUnfinished(it, itemLastActivityMs(it), now, STALE_3D_MS))
        const staleShown = shown.filter(it => isStaleUnfinished(it, itemLastActivityMs(it), now, STALE_3D_MS))
        let sessionManualHidden = 0
        for (const item of list) {
          if (hiddenSet.has(item.id)) sessionManualHidden += 1
        }
        const staleOn = state.autoStale3d !== false
        const itemHidden = (item) => {
          if (!item) return false
          if (hiddenSet.has(item.id)) return true
          if (visibleOverrides.has(item.id)) return false
          return (state.autoDone && item.status === 'done')
            || (state.autoEnded && isEndedStatus(item.status))
            || (staleOn && isStaleUnfinished(item, itemLastActivityMs(item), now, STALE_3D_MS))
        }
        return {
          total: list.length,
          purgedCount: rawList.length - list.length,
          shownCount: shown.length,
          hiddenCount: list.length - shown.length,
          doneShown,
          endedShown,
          staleCount: staleList.length,
          staleShown: staleShown.length,
          staleList,
          sessionManualHidden,
          totalManualHidden: hiddenSet.size,
          list,
          itemHidden,
        }
      }

      function notify(text, success, action) {
        try {
          contextMenusRef?.notify?.(text, success, action)
        } catch (_) {}
      }

      function addManualHidden(ids) {
        const set = new Set(state.hiddenIds)
        let added = 0
        for (const id of ids) {
          visibleOverrides.delete(id)
          if (!set.has(id)) {
            set.add(id)
            added += 1
          }
        }
        state = { ...state, hiddenIds: [...set], updatedAt: Date.now() }
        return added
      }

      function removeManualHidden(ids) {
        const target = new Set(ids)
        const before = state.hiddenIds.length
        const next = state.hiddenIds.filter(id => !target.has(id))
        for (const id of ids) visibleOverrides.add(id)
        state = { ...state, hiddenIds: next, updatedAt: Date.now() }
        return before !== next.length
      }

      function undoAction(snapshot) {
        return {
          label: '撤销',
          failureLabel: '撤销失败',
          run: () => {
            state = {
            hiddenIds: [...snapshot.hiddenIds],
            // Purged ids are irreversible: an undo toast from before a purge must not resurrect them.
            purgedIds: [...new Set([...(snapshot.purgedIds || []), ...(state.purgedIds || [])])],
            autoDone: snapshot.autoDone,
            autoEnded: snapshot.autoEnded,
            autoStale3d: snapshot.autoStale3d !== false,
            autoArchiveStale3d: Boolean(snapshot.autoArchiveStale3d),
            updatedAt: Date.now(),
          }
            visibleOverrides.clear()
            bump(true)
          },
        }
      }

      function snapshotState() {
        return {
          hiddenIds: [...state.hiddenIds],
          purgedIds: [...(state.purgedIds || [])],
          autoDone: state.autoDone,
          autoEnded: state.autoEnded,
          autoStale3d: state.autoStale3d !== false,
          autoArchiveStale3d: Boolean(state.autoArchiveStale3d),
        }
      }

      // ── archiving stale unfinished subagents (reversible via DSH unarchive) ──
      async function archiveIds(ids) {
        const ws = uiWorkspaceRef || (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null)
        if (!ws || typeof ws.archiveSession !== 'function') {
          notify('当前环境不支持直接归档（uiWorkspace 不可用），已改为仅隐藏面板条目', false)
          if (ids.length) {
            addManualHidden(ids)
            bump(true)
          }
          return { ok: [], failed: ids.slice() }
        }
        const ok = []
        const failed = []
        for (const id of ids) {
          if (disposed) break
          archiveInFlight.add(id)
          try {
            await ws.archiveSession(id, { stopActivity: true })
            ok.push(id)
          } catch (err) {
            failed.push({ id, error: String(err?.message ?? err) })
          } finally {
            archiveInFlight.delete(id)
          }
        }
        if (ok.length) addManualHidden(ok)
        bump(true)
        return { ok, failed }
      }

      function doArchiveStale(sessionId, labelSuffix) {
        const s = statsFor(sessionId)
        const ids = s.staleList.map(it => it.id).filter(id => !archiveInFlight.has(id))
        if (!ids.length) {
          notify('当前没有超过 3 天未完成且可归档的子智能体（运行中的不会被归档）', true)
          return
        }
        notify(`正在归档 ${ids.length} 个超过 3 天未完成的子智能体…`, true)
        archiveIds(ids).then(({ ok, failed }) => {
          if (ok.length && failed.length === 0) {
            notify(`已归档并移出面板 ${ok.length} 个超 3 天未完成子智能体${labelSuffix || ''}（可在工作区归档列表恢复）`, true)
          } else if (ok.length) {
            notify(`已归档 ${ok.length} 个，另有 ${failed.length} 个归档失败（详情见日志）`, false)
          } else {
            notify(`归档失败（${failed[0]?.error || '未知原因'}）`, false)
          }
        }).catch(() => notify('归档请求异常', false))
      }

      // ── permanent deletion of completed subagents (irreversible) ─────────────
      function purgeReasonText(code) {
        const c = String(code || '')
        if (c === 'live') return '子智能体仍在运行或驻留，请稍后再试'
        if (c === 'not-subagent') return '不是子智能体会话，已拒绝'
        if (c === 'invalid-id') return '会话 ID 非法'
        if (c.startsWith('unreadable-log')) return '无法读取会话日志'
        if (c.startsWith('delete-failed')) return '删除失败（文件可能被占用）'
        if (c.startsWith('sessions-root-unreadable')) return '无法读取会话目录'
        if (c.startsWith('request-failed')) return '请求失败，未能连接清理服务'
        if (c === 'no-result') return '服务端未返回结果'
        if (c === 'too-many-ids') return '单次请求条目过多'
        return c || '未知原因'
      }

      function requestPurge(sessionId, ids) {
        const purgedSet = new Set(state.purgedIds || [])
        const all = rawAllListsFlat()
        const pick = []
        const seen = new Set()
        for (const id of ids) {
          if (typeof id !== 'string' || !id || seen.has(id) || purgedSet.has(id)) continue
          seen.add(id)
          const item = all.find(it => it && it.id === id)
          if (item && item.status === 'running') continue
          pick.push(id)
        }
        if (!pick.length) {
          notify('没有可永久删除的子智能体（运行中的不会被删除）', true)
          return
        }
        if (!primitives.RiskConfirmation) {
          const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
            && window.confirm(`确定永久删除 ${pick.length} 个子智能体的对话记录吗？此操作不可恢复。`)
          if (!ok) return
          pendingPurge = { sessionId, ids: pick, key: ++purgeSeq }
          purgeAck = { key: null, value: false }
          confirmPurge().catch(() => notify('永久删除请求异常', false))
          return
        }
        pendingPurge = { sessionId, ids: pick, key: ++purgeSeq }
        purgeAck = { key: null, value: false }
        bump(false)
      }

      function cancelPurge() {
        if (purgeBusy) return
        pendingPurge = null
        purgeAck = { key: null, value: false }
        bump(false)
      }

      async function confirmPurge() {
        const pending = pendingPurge
        if (!pending || purgeBusy) return
        if (typeof fetch !== 'function') {
          notify('当前环境不支持永久删除', false)
          pendingPurge = null
          purgeAck = { key: null, value: false }
          bump(false)
          return
        }
        purgeBusy = true
        bump(false)
        const results = []
        try {
          // Large sessions can have more completed subagents than one request accepts; send in chunks.
          for (let i = 0; i < pending.ids.length; i += PURGE_CHUNK_SIZE) {
            if (disposed) break
            const chunk = pending.ids.slice(i, i + PURGE_CHUNK_SIZE)
            try {
              const resp = await fetch('/subagent-cleaner/api/purge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ids: chunk }),
              })
              let body = null
              try { body = await resp.json() } catch (_) {}
              if (resp && resp.ok && body && body.ok && Array.isArray(body.results)) {
                for (const r of body.results) results.push(r)
              } else {
                const reason = (body && body.error) ? String(body.error) : `HTTP ${resp ? resp.status : '?'}`
                for (const id of chunk) results.push({ id, ok: false, error: `request-failed: ${reason}` })
              }
            } catch (err) {
              const reason = String(err?.message ?? err)
              for (const id of chunk) results.push({ id, ok: false, error: `request-failed: ${reason}` })
            }
          }
        } finally {
          purgeBusy = false
          pendingPurge = null
          purgeAck = { key: null, value: false }
        }
        const byId = new Map()
        for (const r of results) {
          if (r && typeof r.id === 'string' && !byId.has(r.id)) byId.set(r.id, r)
        }
        const okIds = []
        const goneIds = []
        const failed = []
        for (const id of pending.ids) {
          const r = byId.get(id)
          if (r && r.ok) {
            okIds.push(id)
            if (r.notFound) goneIds.push(id)
          } else if (r) {
            failed.push(r)
          } else {
            failed.push({ id, error: 'no-result' })
          }
        }
        if (okIds.length) {
          const okSet = new Set(okIds)
          state = {
            ...state,
            purgedIds: [...new Set([...(state.purgedIds || []), ...okIds])],
            hiddenIds: state.hiddenIds.filter(id => !okSet.has(id)),
            updatedAt: Date.now(),
          }
          for (const id of okIds) visibleOverrides.delete(id)
        }
        bump(true)
        const deletedCount = okIds.length - goneIds.length
        const goneNote = goneIds.length
          ? (deletedCount
            ? `；另有 ${goneIds.length} 个未找到本机会话文件，已从面板移除`
            : `已从面板移除 ${goneIds.length} 个条目：未找到本机会话文件（对话记录可能已不存在）`)
          : ''
        if (failed.length === 0) {
          if (deletedCount > 0) {
            notify(`已永久删除 ${deletedCount} 个子智能体的对话记录（不可恢复）${goneNote}`, true)
          } else {
            notify(goneNote || '没有需要永久删除的子智能体', true)
          }
          return
        }
        const reasons = [...new Set(failed.map(f => purgeReasonText(f.error)))].join('、')
        if (okIds.length) {
          const head = deletedCount > 0
            ? `已永久删除 ${deletedCount} 个`
            : `已从面板移除 ${goneIds.length} 个未找到本机会话文件的条目`
          notify(`${head}；${failed.length} 个未删除（${reasons}）${deletedCount > 0 ? goneNote : ''}`, false)
        } else {
          notify(`永久删除失败：${reasons || '未知原因'}`, false)
        }
      }

      // ── menu actions (all take value = target.value) ────────────────────────
      function doHideItems(ids, message) {
        if (ids.length === 0) {
          notify('当前没有需要隐藏的条目', true)
          return
        }
        const before = snapshotState()
        const added = addManualHidden(ids)
        bump(true)
        if (added === 0) {
          notify('这些条目已经是隐藏状态', true)
          return
        }
        notify(message.replace('{n}', String(added)), true, undoAction(before))
      }

      function doRestoreSingle(itemId) {
        if ((state.purgedIds || []).includes(itemId)) {
          notify('该子智能体的对话记录已被永久删除，无法恢复显示', false)
          return
        }
        removeManualHidden([itemId])
        bump(true)
        notify('已恢复显示（对话记录未受影响）', true)
      }

      function doToggleAuto(key) {
        const before = snapshotState()
        state = { ...state, [key]: !state[key], updatedAt: Date.now() }
        if (state[key]) visibleOverrides.clear()
        bump(true)
        const labels = {
          autoDone: state.autoDone ? '已开启：完成后自动隐藏（可撤销）' : '已关闭“自动隐藏已完成”',
          autoEnded: state.autoEnded ? '已开启：自动隐藏失败 / 已停止（可撤销）' : '已关闭“自动隐藏失败 / 已停止”',
          autoStale3d: state.autoStale3d
            ? '已开启：超过 3 天未完成的子智能体自动从面板隐藏（不含运行中）'
            : '已关闭“自动隐藏超过 3 天未完成”',
          autoArchiveStale3d: state.autoArchiveStale3d
            ? '已开启：自动归档超过 3 天未完成的非运行子智能体'
            : '已关闭“自动归档超过 3 天未完成”',
        }
        notify(labels[key] || (state[key] ? '已开启' : '已关闭'), true, undoAction(before))
      }

      function toggleLabel(key, label) {
        return `${state[key] ? '✓ ' : '　'}${label}`
      }

      function buildBatchMenu(value) {
        const sessionId = value?.sessionId
        const s = statsFor(sessionId)
        const items = []
        items.push({
          id: 'sc-summary',
          label: `本会话：显示 ${s.shownCount} / 共 ${s.total} 个子智能体`,
          disabled: true,
        })
        items.push({
          id: 'sc-hide-done',
          label: `隐藏已完成的子智能体（${s.doneShown}）`,
          disabled: s.doneShown === 0,
          run: () => {
            const ids = s.list.filter(it => it.status === 'done' && !s.itemHidden(it)).map(it => it.id)
            doHideItems(ids, '已隐藏 {n} 个已完成子智能体（仅移出面板，可恢复）')
          },
        })
        items.push({
          id: 'sc-hide-ended',
          label: `隐藏失败 / 已停止（${s.endedShown}）`,
          disabled: s.endedShown === 0,
          run: () => {
            const ids = s.list.filter(it => isEndedStatus(it.status) && !s.itemHidden(it)).map(it => it.id)
            doHideItems(ids, '已隐藏 {n} 个失败 / 已停止子智能体')
          },
        })
        items.push({
          id: 'sc-hide-stale3d',
          label: `隐藏超过 3 天未完成的子智能体（${s.staleShown}）`,
          disabled: s.staleShown === 0,
          run: () => {
            const ids = s.staleList.filter(it => !s.itemHidden(it)).map(it => it.id)
            doHideItems(ids, '已隐藏 {n} 个超过 3 天未完成的子智能体（仅移出面板，可恢复）')
          },
        })
        items.push({
          id: 'sc-archive-stale3d',
          label: `归档并移出面板：超过 3 天未完成（${s.staleCount}）`,
          disabled: s.staleCount === 0,
          run: () => doArchiveStale(sessionId),
        })
        const purgeable = s.list.filter(it => it.status === 'done' && typeof it.id === 'string' && !archiveInFlight.has(it.id))
        items.push({
          id: 'sc-purge-done',
          label: `永久删除已完成的子智能体（${purgeable.length}）…`,
          danger: true,
          separatorBefore: true,
          disabled: purgeable.length === 0,
          run: () => requestPurge(sessionId, purgeable.map(it => it.id)),
        })
        items.push({
          id: 'sc-restore-session',
          label: `恢复本会话手动隐藏的条目（${s.sessionManualHidden}）`,
          separatorBefore: true,
          disabled: s.sessionManualHidden === 0,
          run: () => {
            const ids = s.list.filter(it => new Set(state.hiddenIds).has(it.id)).map(it => it.id)
            removeManualHidden(ids)
            bump(true)
            notify(`已恢复 ${ids.length} 个条目`, true)
          },
        })
        items.push({
          id: 'sc-restore-all-manual',
          label: `清空全部手动隐藏名单（${s.totalManualHidden}）`,
          disabled: s.totalManualHidden === 0,
          run: () => {
            const count = state.hiddenIds.length
            state = { ...state, hiddenIds: [], updatedAt: Date.now() }
            for (const item of rawAllListsFlat()) visibleOverrides.add(item.id)
            bump(true)
            notify(`已清空全部手动隐藏（${count} 条）`, true)
          },
        })
        items.push({
          id: 'sc-auto-done',
          label: toggleLabel('autoDone', '自动隐藏新完成的子智能体'),
          separatorBefore: true,
          run: () => doToggleAuto('autoDone'),
        })
        items.push({
          id: 'sc-auto-ended',
          label: toggleLabel('autoEnded', '自动隐藏失败 / 已停止的子智能体'),
          run: () => doToggleAuto('autoEnded'),
        })
        items.push({
          id: 'sc-auto-stale3d',
          label: toggleLabel('autoStale3d', '自动隐藏超过 3 天未完成的（不含运行中）'),
          run: () => doToggleAuto('autoStale3d'),
        })
        items.push({
          id: 'sc-auto-archive-stale3d',
          label: toggleLabel('autoArchiveStale3d', '自动归档超过 3 天未完成的非运行项'),
          run: () => {
            doToggleAuto('autoArchiveStale3d')
            if (state.autoArchiveStale3d) scheduleAutoArchive()
          },
        })
        items.push({
          id: 'sc-note',
          label: '隐藏不删记录；“归档”可恢复；“永久删除”会删本机对话文件且不可恢复',
          separatorBefore: true,
          disabled: true,
        })
        return items
      }

      function rawAllListsFlat() {
        if (!hubBridge) return []
        try {
          const src = hubBridge.rawGet()
          if (!src || !(src instanceof Map)) return []
          const out = []
          for (const byAct of src.values()) {
            const list = byAct instanceof Map ? byAct.get(ACTIVITY_ID) : null
            if (Array.isArray(list)) out.push(...list)
          }
          const purgedSet = new Set(state.purgedIds || [])
          return out.filter(it => it && !(typeof it.id === 'string' && purgedSet.has(it.id)))
        } catch (_) {
          return []
        }
      }

      let autoArchiveTimer = null
      let lastAutoArchiveAt = 0

      function runAutoArchivePass() {
        if (!state.autoArchiveStale3d || disposed) return
        lastAutoArchiveAt = Date.now()
        const now = lastAutoArchiveAt
        const ids = []
        const seen = new Set()
        for (const it of rawAllListsFlat()) {
          if (!it || typeof it.id !== 'string' || seen.has(it.id)) continue
          seen.add(it.id)
          if (archiveInFlight.has(it.id)) continue
          if (isStaleUnfinished(it, itemLastActivityMs(it), now, STALE_3D_MS)) ids.push(it.id)
        }
        if (ids.length) {
          archiveIds(ids).catch(() => {})
        }
      }

      function scheduleAutoArchive() {
        if (autoArchiveTimer !== null) {
          clearInterval(autoArchiveTimer)
          autoArchiveTimer = null
        }
        if (!state.autoArchiveStale3d) return
        runAutoArchivePass()
        autoArchiveTimer = setInterval(runAutoArchivePass, 60 * 1000)
      }

      function buildRowMenu(value) {
        const { sessionId, itemId } = value || {}
        const s = statsFor(sessionId)
        const item = s.list.find(it => it.id === itemId) || rawAllListsFlat().find(it => it.id === itemId)
        const isHidden = item ? s.itemHidden(item) : false
        const items = []
        if (itemId && isHidden) {
          items.push({
            id: 'scr-show-one',
            label: '恢复显示此子智能体',
            run: () => doRestoreSingle(itemId),
          })
        } else if (itemId) {
          items.push({
            id: 'scr-hide-one',
            label: '隐藏此子智能体（仅移出面板）',
            run: () => doHideItems([itemId], '已隐藏该子智能体（对话记录保留）'),
          })
        }
        items.push({
          id: 'scr-hide-done',
          label: `隐藏本会话已完成的子智能体（${s.doneShown}）`,
          separatorBefore: Boolean(itemId),
          disabled: s.doneShown === 0,
          run: () => {
            const ids = s.list.filter(it => it.status === 'done' && !s.itemHidden(it)).map(it => it.id)
            doHideItems(ids, '已隐藏 {n} 个已完成子智能体（仅移出面板，可恢复）')
          },
        })
        items.push({
          id: 'scr-archive-stale3d',
          label: `归档并移出面板：超过 3 天未完成（${s.staleCount}）`,
          disabled: s.staleCount === 0,
          run: () => doArchiveStale(sessionId),
        })
        const itemStatus = item ? item.status : (value && typeof value.status === 'string' ? value.status : '')
        const purgedSet = new Set(state.purgedIds || [])
        if (itemId && !purgedSet.has(itemId) && itemStatus && itemStatus !== 'running') {
          items.push({
            id: 'scr-purge-one',
            label: '永久删除此子智能体的对话（不可恢复）…',
            danger: true,
            run: () => requestPurge(sessionId, [itemId]),
          })
        }
        items.push({
          id: 'scr-restore-session',
          label: `恢复本会话手动隐藏的条目（${s.sessionManualHidden}）`,
          disabled: s.sessionManualHidden === 0,
          run: () => {
            const hiddenSet = new Set(state.hiddenIds)
            const ids = s.list.filter(it => hiddenSet.has(it.id)).map(it => it.id)
            removeManualHidden(ids)
            bump(true)
            notify(`已恢复 ${ids.length} 个条目`, true)
          },
        })
        items.push({
          id: 'scr-auto-done',
          label: toggleLabel('autoDone', '自动隐藏新完成的子智能体'),
          separatorBefore: true,
          run: () => doToggleAuto('autoDone'),
        })
        items.push({
          id: 'scr-note',
          label: '右键行可单独恢复；“永久删除”会删本机对话文件且不可恢复',
          separatorBefore: true,
          disabled: true,
        })
        return items
      }

      // ── header button ───────────────────────────────────────────────────────
      let lastSessionId = null
      const subscribeUi = (cb) => {
        uiListeners.add(cb)
        const offs = []
        try { if (hubBridge) offs.push(hubBridge.rawSubscribe(() => cb())) } catch (_) {}
        try { if (contextMenusRef?.opener) offs.push(contextMenusRef.opener.subscribe(() => cb())) } catch (_) {}
        try { if (contextMenusRef?.active) offs.push(contextMenusRef.active.subscribe(() => cb())) } catch (_) {}
        return () => {
          uiListeners.delete(cb)
          for (const off of offs) {
            try { off() } catch (_) {}
          }
        }
      }

      const buttonStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '4px',
        height: '28px',
        padding: '0 7px',
        border: 'none',
        borderRadius: '6px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))',
        cursor: 'pointer',
        fontSize: '11px',
        lineHeight: '1',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      }

      function HeaderCleanerButton(props) {
        const sessionId = props && props.sessionId ? String(props.sessionId) : lastSessionId
        if (sessionId) lastSessionId = sessionId
        ReactObj.useSyncExternalStore(subscribeUi, getSnapshotRev)
        const btnRef = ReactObj.useRef(null)
        const [hover, setHover] = ReactObj.useState(false)
        const [, setAckTick] = ReactObj.useState(0)

        const s = statsFor(sessionId)
        const activeFilter = state.autoDone || state.autoEnded || state.autoArchiveStale3d || s.totalManualHidden > 0 || s.doneShown > 0 || s.staleShown > 0
        const badge = s.doneShown > 0 ? s.doneShown : (s.staleShown > 0 ? s.staleShown : 0)
        const label = badge > 0
          ? `子智能体面板清理（可一键隐藏/归档已完成或超 3 天未完成项；当前可清理 ${badge} 个）`
          : '子智能体面板清理（点击展开批量隐藏、自动清理与归档菜单）'

        const onClick = (event) => {
          try {
            event.preventDefault()
            event.stopPropagation()
          } catch (_) {}
          if (!contextMenusRef || !sessionId) return
          try {
            const openerNow = contextMenusRef.opener?.getSnapshot?.()
            if (openerNow === OPENER_BATCH) {
              contextMenusRef.close()
              return
            }
            const rect = btnRef.current?.getBoundingClientRect?.()
            const left = rect ? Math.max(8, rect.right - MENU_WIDTH) : 80
            const top = rect ? rect.bottom + 6 : 48
            contextMenusRef.open(
              { kind: KIND_BATCH, value: { sessionId } },
              { x: left, y: top },
              { opener: OPENER_BATCH },
            )
          } catch (_) {}
        }

        const btn = createEl(
          'button',
          {
            ref: btnRef,
            type: 'button',
            style: {
              ...buttonStyle,
              background: hover ? 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.14))' : 'transparent',
              color: activeFilter
                ? 'var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, #4d6bfe))'
                : buttonStyle.color,
            },
            title: label,
            'aria-label': label,
            'aria-haspopup': 'menu',
            onClick,
            onMouseEnter: () => setHover(true),
            onMouseLeave: () => setHover(false),
          },
          IconOff
            ? createEl(IconOff, { size: 16 })
            : createEl('span', { 'aria-hidden': true, style: { fontSize: '13px' } }, '🧹'),
          badge > 0
            ? createEl('span', { 'aria-hidden': true }, String(badge))
            : null,
        )
        const main = TooltipComp
          ? createEl(TooltipComp, { label, side: 'bottom', align: 'center', portal: true }, btn)
          : btn
        const RiskComp = primitives.RiskConfirmation
        if (!pendingPurge || !RiskComp) return main
        const acknowledged = purgeAck.key === pendingPurge.key && purgeAck.value === true
        const count = pendingPurge.ids.length
        const dialog = createEl(RiskComp, {
          open: true,
          title: '永久删除子智能体对话？',
          description: `将永久删除 ${count} 个子智能体的本机会话文件（含完整历史消息、工具调用与输出）并清理其投影缓存。此操作不可恢复，无法通过“撤销”或工作区归档找回；父会话里已经生成的消息不会被改写，但对应子智能体条目会从面板移除。`,
          acknowledgeLabel: '我明白：删除后无法恢复，也无法再从面板打开这些子智能体',
          cancelLabel: '取消',
          closeLabel: '关闭',
          confirmLabel: purgeBusy ? '正在删除…' : `永久删除（${count}）`,
          acknowledged,
          disabled: purgeBusy,
          onAcknowledgedChange: (value) => {
            if (!pendingPurge) return
            purgeAck = { key: pendingPurge.key, value: Boolean(value) }
            setAckTick(n => n + 1)
          },
          onCancel: () => cancelPurge(),
          onConfirm: () => {
            if (!pendingPurge) return
            if (purgeAck.key !== pendingPurge.key || purgeAck.value !== true) return
            confirmPurge().catch(() => notify('永久删除请求异常', false))
          },
        })
        return createEl(ReactObj.Fragment, null, main, dialog)
      }

      // ── plugin effects ──────────────────────────────────────────────────────
      ctx.effect(() => {
        syncFromHost()
        // Keep track of active session even when panel/header re-mounts in another tab order.
        const onContextMenu = (event) => {
          try {
            const target = event.target
            if (!target || typeof target.closest !== 'function') return
            const row = target.closest('[data-session-panel-section="subagents"] [data-activity-row]')
            if (!row) return
            const itemId = row.getAttribute('data-activity-row')
            if (!itemId) return
            const status = row.getAttribute('data-activity-status') || ''
            const section = row.closest('[data-session-panel-section="subagents"]')
            void section
            event.preventDefault()
            event.stopPropagation()
            if (!contextMenusRef) return
            // sessionId: prefer last rendered session header, fallback to active context target's value if needed
            const sessionId = lastSessionId || activeSessionFromDom() || ''
            contextMenusRef.open(
              { kind: KIND_ROW, value: { sessionId, itemId, status } },
              { x: event.clientX, y: event.clientY },
              { opener: OPENER_ROW },
            )
          } catch (_) {}
        }
        function activeSessionFromDom() {
          // Session id from header slot fallback is lastSessionId; if never rendered, infer from open panel id is unsafe.
          return null
        }
        document.addEventListener('contextmenu', onContextMenu, true)
        return () => {
          document.removeEventListener('contextmenu', onContextMenu, true)
          disposed = true
          pendingPurge = null
          purgeAck = { key: null, value: false }
          if (saveTimer !== null) clearTimeout(saveTimer)
          if (autoArchiveTimer !== null) clearInterval(autoArchiveTimer)
          autoArchiveTimer = null
          hubBridge?.restore()
          hubBridge = null
        }
      }, 'dsh-subagent-cleaner: root lifecycle')

      ctx.inject(['sessions'], (scope) => {
        scope.effect(() => {
          sessionsSvc = scope.sessions
          return () => { if (sessionsSvc === scope.sessions) sessionsSvc = null }
        }, 'dsh-subagent-cleaner: sessions service')
      })

      ctx.inject(['uiWorkspace'], (scope) => {
        scope.effect(() => {
          uiWorkspaceRef = scope.uiWorkspace
          scheduleAutoArchive()
          return () => {
            if (uiWorkspaceRef === scope.uiWorkspace) uiWorkspaceRef = null
            if (autoArchiveTimer !== null) clearInterval(autoArchiveTimer)
            autoArchiveTimer = null
          }
        }, 'dsh-subagent-cleaner: uiWorkspace archive')
      })

      ctx.inject(['sessionPanelActivities'], (scope) => {
        scope.effect(() => {
          const hub = scope.sessionPanelActivities
          const bridge = wrapHubItems(
            hub?.items,
            () => ({
              rev,
              hiddenIds: state.hiddenIds,
              purgedIds: state.purgedIds,
              autoDone: state.autoDone,
              autoEnded: state.autoEnded,
              visibleOverrides,
              staleFilter: staleFilterSpec(),
            }),
            addRevListener,
          )
          if (bridge) {
            hubBridge = bridge
            // Re-evaluate staleness once an hour per browser tab while panel lives.
            const refreshTimer = setInterval(() => { bump(false) }, 60 * 60 * 1000)
            for (const fn of [...uiListeners]) {
              try { fn() } catch (_) {}
            }
            return () => {
              clearInterval(refreshTimer)
              bridge.restore()
              if (hubBridge === bridge) hubBridge = null
            }
          }
          return () => {}
        }, 'dsh-subagent-cleaner: filter activity hub')
      })

      ctx.inject(['contextMenus'], (scope) => {
        scope.effect(() => {
          const cm = scope.contextMenus
          contextMenusRef = cm
          const d1 = cm.register({
            id: 'subagent-cleaner-batch',
            target: KIND_BATCH,
            order: 10,
            observe: () => (hubBridge ? [revSource, { getSnapshot: () => hubBridge.rawGet(), subscribe: (l) => hubBridge.rawSubscribe(l) }] : [revSource]),
            resolve: (value) => buildBatchMenu(value),
          })
          const d2 = cm.register({
            id: 'subagent-cleaner-row',
            target: KIND_ROW,
            order: 10,
            observe: () => (hubBridge ? [revSource, { getSnapshot: () => hubBridge.rawGet(), subscribe: (l) => hubBridge.rawSubscribe(l) }] : [revSource]),
            resolve: (value) => buildRowMenu(value),
          })
          return () => {
            try { d2() } catch (_) {}
            try { d1() } catch (_) {}
            if (contextMenusRef === cm) contextMenusRef = null
          }
        }, 'dsh-subagent-cleaner: context menus')
      })

      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'subagent-cleaner',
        order: 50,
      }, HeaderCleanerButton))
    }

    return {
      inject: ['slots'],
      apply,
      __core: {
        cleanPersisted,
        cleanStalePrefs,
        isStaleUnfinished,
        visibleItemsOf,
        wrapHubItems,
        STALE_3D_MS,
      },
    }
  },
})
