/**
 * Focused tests for subagent auto-cleanup: host config sanitizing, the
 * watcher core (threshold counting, per-root isolation, archiving), lifecycle
 * event mapping, debounce/in-flight dedupe, dispose, and plugin registration.
 *
 * Pure in-memory fakes: no DSH boot, no disk writes, no spawn.
 */
import { readFileSync } from 'node:fs'
import {
  AUTO_CLEANUP_DEFAULT_THRESHOLD,
  AUTO_CLEANUP_FIELD_NAME,
  Config,
  normalizeAutoCleanupSettings,
  readAutoCleanup,
} from '../../lib/index.js'
import {
  AUTO_CLEANUP_DEFAULT_MAX_ACTIVE,
  AUTO_CLEANUP_DEFAULT_THRESHOLD as WATCHER_DEFAULT_THRESHOLD,
  AUTO_CLEANUP_NOTICE_SUMMARY_MAX_CHARS,
  AUTO_CLEANUP_SUMMARY_MAX_CHARS,
  TOOL_NAME,
  createSubagentAutoCleanup,
  effectiveAutoCleanupThreshold,
  maxActiveSubagentsOf,
  registerSubagentCleanup,
  sanitizeThreshold,
  summarizeAssistantMessage,
} from '../../lib/subagent-cleanup.js'

const results = []
let assertionCount = 0

function assert(condition, message) {
  assertionCount += 1
  if (!condition) throw new Error(message)
}

async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  PASS  ${name}`)
  } catch (error) {
    results.push({ name, ok: false, message: error.message })
    console.log(`  FAIL  ${name}\n        ${error.message}`)
  }
}

function row(id, path = id, extra = {}) {
  return { id, path, kind: 'continuable', mode: 'continuable', label: path.toUpperCase(), ...extra }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function finishedRows(prefix, count, depth = 1) {
  const rows = []
  for (let i = 0; i < count; i += 1) {
    const segments = [prefix]
    for (let d = 1; d < depth; d += 1) segments.push(`l${d}`)
    rows.push(row(`${prefix}-${i}`, `${segments.join('/')}/${prefix}-${i}`))
  }
  return rows
}

function makeFixture(options = {}) {
  const archived = new Set(options.archived ?? [])
  const running = new Set(options.running ?? [])
  const failIds = new Set(options.failIds ?? [])
  const archiveLog = []
  const listCalls = []
  const logs = []
  const logger = {
    info: (message) => logs.push({ level: 'info', message: String(message) }),
    warn: (message) => logs.push({ level: 'warn', message: String(message) }),
    error: (message) => logs.push({ level: 'error', message: String(message) }),
  }
  const rowsByRoot = new Map()
  const agentMap = new Map()
  const steers = []
  const followups = []
  let steerHandler = options.steer
  let followupHandler = options.followup
  const makeRootEntry = (rootId) => ({
    id: rootId,
    live: true,
    status: options.rootStatus ?? options.rootStatuses?.[rootId] ?? 'idle',
    steer(message) {
      steers.push({ rootId, message })
      return typeof steerHandler === 'function' ? steerHandler(rootId, message, fixture) : undefined
    },
    followup(message) {
      followups.push({ rootId, message })
      return typeof followupHandler === 'function' ? followupHandler(rootId, message, fixture) : undefined
    },
  })
  const rootIds = [...(options.roots ?? ['root'])]
  for (const rootId of rootIds) {
    agentMap.set(rootId, makeRootEntry(rootId))
    rowsByRoot.set(rootId, [])
  }
  for (const [rootId, rows] of Object.entries(options.rowsByRoot ?? {})) {
    if (!rowsByRoot.has(rootId)) {
      rootIds.push(rootId)
      agentMap.set(rootId, makeRootEntry(rootId))
      rowsByRoot.set(rootId, [])
    }
    rowsByRoot.set(rootId, [...rows])
  }
  if (options.rows && !options.rowsByRoot) rowsByRoot.set(rootIds[0], [...options.rows])

  let gate = null
  let archiveReadThrows = options.archiveReadThrows === true
  const waiters = []

  function notifyWaiters() {
    for (const entry of [...waiters]) {
      if (listCalls.length >= entry.count) {
        const index = waiters.indexOf(entry)
        if (index >= 0) waiters.splice(index, 1)
        entry.resolve()
      }
    }
  }

  function waitForList(count = 1) {
    return new Promise((resolve) => {
      const entry = { count, resolve }
      waiters.push(entry)
      notifyWaiters()
    })
  }

  const agents = {
    list: () => [...agentMap.values()].filter((agent) => agent.live !== false),
    get: (id) => {
      const entry = agentMap.get(id)
      if (entry !== undefined && entry.live === false) return undefined
      if (running.has(id)) return { ...(entry ?? { id }), status: 'running' }
      if (entry !== undefined) return { ...entry, status: entry.status ?? 'idle' }
      // Rows that were never registered as live agents are ordinary finished
      // descendants (the old fixture did the same), not "no live root" cases.
      return { id, status: 'idle' }
    },
  }

  const workspaces = {
    get archivedSessionIds() {
      if (archiveReadThrows) throw new Error('archive set unavailable')
      return [...archived]
    },
    async archiveSession(id, request) {
      archiveLog.push({ id, request })
      options.onArchive?.(id, request, fixture)
      if (failIds.has(id)) throw new Error(`archive refused for ${id}`)
      archived.add(id)
    },
  }

  let maxActive = options.maxActive === undefined ? 8 : options.maxActive
  let maxActiveThrows = options.maxActiveThrows === true
  const subagents = {
    rootOf: (agent) => agent?.root ?? agent,
    config: {
      maxActiveSubagents: {
        get() {
          if (maxActiveThrows) throw new Error('maxActiveSubagents unavailable')
          return maxActive
        },
      },
    },
    async listDescendants(rootId, signal) {
      const snapshot = (rowsByRoot.get(rootId) ?? []).map((item) => ({ ...item }))
      listCalls.push(rootId)
      notifyWaiters()
      const localGate = gate
      if (localGate !== null) await localGate.promise
      if (signal?.aborted === true) throw new Error(`listDescendants aborted for ${rootId}`)
      if (options.listFails?.has?.(rootId)) throw new Error(`list failed for ${rootId}`)
      return snapshot
    },
  }

  function registerChild(childId, parentId) {
    const parent = agentMap.get(parentId)
    const root = parent?.root ?? parent ?? { id: parentId }
    agentMap.set(childId, {
      id: childId,
      root,
      live: true,
      session: { header: { origin: 'subagent', parentSession: parentId } },
    })
  }

  function addRoot(rootId, rows = []) {
    if (!agentMap.has(rootId)) agentMap.set(rootId, makeRootEntry(rootId))
    else agentMap.get(rootId).live = true
    if (!rowsByRoot.has(rootId)) rowsByRoot.set(rootId, [])
    if (rows.length > 0) rowsByRoot.get(rootId).push(...rows)
  }

  function addRows(rootId, rows) {
    if (!rowsByRoot.has(rootId)) rowsByRoot.set(rootId, [])
    rowsByRoot.get(rootId).push(...rows)
  }

  function removeAgent(id) {
    const entry = agentMap.get(id)
    if (entry !== undefined) entry.live = false
  }

  async function waitUntil(predicate, timeoutMs = 1500) {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  const fixture = {
    agents,
    subagents,
    workspaces,
    logger,
    logs,
    archived,
    running,
    failIds,
    archiveLog,
    listCalls,
    rowsByRoot,
    agentMap,
    steers,
    followups,
    registerChild,
    addRoot,
    addRows,
    removeAgent,
    waitForList,
    waitUntil,
    setGate(next) {
      gate = next
    },
    setArchiveReadThrows(next) {
      archiveReadThrows = next
    },
    setMaxActive(next) {
      maxActive = next
    },
    setMaxActiveThrows(next) {
      maxActiveThrows = next
    },
    setSteerHandler(next) {
      steerHandler = next
    },
    setFollowupHandler(next) {
      followupHandler = next
    },
    setRootStatus(rootId, status) {
      const entry = agentMap.get(rootId)
      if (entry !== undefined) entry.status = status
    },
  }
  return fixture
}

function serviceCalls(fixture, extra = {}) {
  return {
    subagents: fixture.subagents,
    workspaces: fixture.workspaces,
    agents: fixture.agents,
    logger: fixture.logger,
    ...extra,
  }
}

function makeWatcher(fixture, options = {}) {
  return createSubagentAutoCleanup(serviceCalls(fixture), {
    readThreshold: () => 25,
    debounceMs: 0,
    intervalMs: 0,
    initialSweep: false,
    ...options,
  })
}

async function run() {
  console.log('\n--- 1. 宿主配置清洗与 volatile schema ---')

  await test('A1 normalizeAutoCleanupSettings 默认 enabled=true/threshold=0(auto)/modelDecides=false、非法回落、永不抛错', () => {
    assert(AUTO_CLEANUP_DEFAULT_THRESHOLD === 0, '默认阈值应为 0（auto = 并行上限 + 1）')
    assert(AUTO_CLEANUP_DEFAULT_THRESHOLD === WATCHER_DEFAULT_THRESHOLD, '宿主与 watcher 默认阈值应一致')
    assert(AUTO_CLEANUP_FIELD_NAME === 'autoCleanup', '字段名应为 autoCleanup')
    const invalid = [undefined, null, '25', true, {}, { threshold: '5' }, { threshold: null }, { threshold: NaN }, { threshold: Infinity }, { threshold: -Infinity }, [], { threshold: {} }]
    for (const raw of invalid) {
      const result = normalizeAutoCleanupSettings(raw)
      assert(result.enabled === true, `非法输入 ${String(raw)} 的 enabled 应回落 true`)
      assert(result.threshold === 0, `非法输入 ${String(raw)} 的 threshold 应回落 0(auto)，实际 ${result.threshold}`)
      assert(result.modelDecides === false, `非法输入 ${String(raw)} 的 modelDecides 应为 false`)
    }
    for (const raw of [{ threshold: 25 }, { threshold: 7 }, { threshold: 24.6 }]) {
      const expected = Math.round(raw.threshold)
      const result = normalizeAutoCleanupSettings(raw)
      assert(result.threshold === expected, `${JSON.stringify(raw)} 应清洗为 ${expected}`)
      assert(result.enabled === true, `${JSON.stringify(raw)} 未声明 enabled 时应为 true`)
      assert(result.modelDecides === false, `${JSON.stringify(raw)} 未声明 modelDecides 时应为 false`)
    }
    assert(normalizeAutoCleanupSettings({ threshold: 0 }).threshold === 0, '0 表示 auto（跟随并行上限+1）')
    assert(normalizeAutoCleanupSettings({ threshold: -3 }).threshold === 0, '负数应收敛为 0(auto)')
    assert(normalizeAutoCleanupSettings({ threshold: 1e30 }).threshold === Number.MAX_SAFE_INTEGER, '超大值应钳制到安全整数上限')
    for (const value of [undefined, null, 0, 'false', 'true', 1, {}, []]) {
      assert(normalizeAutoCleanupSettings({ enabled: value }).enabled === true, `enabled=${JSON.stringify(value)} 应视为 true（仅显式 false 关闭）`)
    }
    assert(normalizeAutoCleanupSettings({ enabled: false, threshold: 25, modelDecides: true }).enabled === false, 'enabled=false 应保留')
    assert(normalizeAutoCleanupSettings({ enabled: false }).enabled === false, '仅 enabled=false 缺省阈值也应保留 false')
    assert(normalizeAutoCleanupSettings({ modelDecides: true }).modelDecides === true, '仅显式布尔 true 保留 modelDecides=true')
    for (const value of [1, 0, 'true', 'false', 'yes', null, undefined, {}, [], '1']) {
      assert(normalizeAutoCleanupSettings({ modelDecides: value }).modelDecides === false, `modelDecides=${JSON.stringify(value)} 应清洗为 false`)
    }
    assert(sanitizeThreshold(0) === 0 && sanitizeThreshold(-1) === 0, 'watcher 清洗：<=0 → 0(auto)')
    assert(sanitizeThreshold('x') === 0 && sanitizeThreshold(NaN) === 0 && sanitizeThreshold(Infinity) === 0, 'watcher 清洗：非数字 → 0(auto)')
    assert(sanitizeThreshold(24.6) === 25, 'watcher 正数四舍五入')
  })

  await test('A2 Config.validate 产出 volatile 引用，schema 上 autoCleanup 为整块 volatile 对象', () => {
    const validated = Config['~standard'].validate({
      subagentModels: [],
      watchdog: {},
      compaction: {},
      autoCleanup: { enabled: false, threshold: 9, modelDecides: true },
    })
    const keys = Object.keys(validated.value)
    for (const key of ['subagentModels', 'watchdog', 'compaction', 'autoCleanup']) {
      assert(keys.includes(key), `Config.validate 应产出 ${key}，实际键：${keys.join(', ')}`)
      const reference = validated.value[key]
      assert(typeof reference?.get === 'function' && Symbol.for('cosmokit.volatile.write') in reference, `${key} 必须是 volatile 引用`)
    }
    const read = readAutoCleanup(validated.value)
    assert(read.enabled === false, 'readAutoCleanup 应从 volatile 引用读出 enabled=false')
    assert(read.threshold === 9, 'readAutoCleanup 应从 volatile 引用读出 9')
    assert(read.modelDecides === true, 'readAutoCleanup 应从 volatile 引用读出 modelDecides=true')
    assert(readAutoCleanup(undefined).enabled === true, '缺少配置时 readAutoCleanup 的 enabled 应默认 true')
    assert(readAutoCleanup(undefined).threshold === 0, '缺少配置时 readAutoCleanup 的 threshold 应默认 0(auto)')
    assert(readAutoCleanup(undefined).modelDecides === false, '缺少配置时 readAutoCleanup 的 modelDecides 应为 false')
    const node = Config.dict?.[AUTO_CLEANUP_FIELD_NAME]
    assert(node !== undefined, 'Config.dict 应声明 autoCleanup 节点')
    assert(node.type === 'object' && node.meta?.volatile === true, 'autoCleanup 必须是整块 volatile 对象节点')
    assert(node.meta?.default?.enabled === true, 'autoCleanup 节点默认 enabled 应为 true')
    assert(node.meta?.default?.threshold === 0, 'autoCleanup 节点默认 threshold 应为 0(auto)')
    assert(node.meta?.default?.modelDecides === false, 'autoCleanup 节点默认 modelDecides 应为 false')
    for (const field of ['enabled', 'threshold', 'modelDecides']) {
      assert(node.dict?.[field] !== undefined, `autoCleanup 应声明 ${field} 子节点`)
      assert(node.dict[field].meta?.volatile !== true, `${field} 子字段不得再带 volatile`)
    }
    assert(node.dict.enabled.type === 'boolean', 'enabled schema 应为 boolean')
    assert(node.dict.modelDecides.type === 'boolean', 'modelDecides schema 应为 boolean')
    const fallback = Config['~standard'].validate({ autoCleanup: { threshold: 'bad' } })
    const fallbackRead = readAutoCleanup(fallback.value)
    assert(fallbackRead.enabled === true, '缺省 enabled 应清洗为 true')
    assert(fallbackRead.threshold === 0, '非法 threshold 应清洗为 0(auto)')
    assert(fallbackRead.modelDecides === false, '缺省 modelDecides 应为 false')
    const saved = Config['~standard'].validate({ autoCleanup: { threshold: 9, modelDecides: true } })
    assert(readAutoCleanup(saved.value).threshold === 9, '旧配置 threshold=9 应原样保留')
    assert(readAutoCleanup(saved.value).modelDecides === true, '旧配置 modelDecides=true 应原样保留')
    assert(readAutoCleanup(saved.value).enabled === true, '旧配置缺少 enabled 时应默认 true')
  })

  console.log('\n--- 2. 阈值边界与过滤 ---')

  await test('A3 阈值边界：24 个不触发，恰好 25 个触发并归档全部 eligible', async () => {
    const fixture = makeFixture({ rows: finishedRows('a', 24) })
    const watcher = makeWatcher(fixture)
    try {
      const below = await watcher.runRootNow('root')
      assert(below.skipped === 'below-threshold' && below.eligible === 24, `24 个应跳过，实际 ${JSON.stringify(below)}`)
      assert(fixture.archiveLog.length === 0, '24 个不应触发归档')

      fixture.addRows('root', [row('a-24', 'a-24')])
      const at = await watcher.runRootNow('root')
      assert(at.archived === 25 && at.eligible === 25, `恰好 25 个应归档，实际 ${JSON.stringify(at)}`)
      assert(fixture.archiveLog.length === 25, 'archiveLog 应有 25 条')
    } finally {
      watcher.dispose()
    }
  })

  await test('A4 运行中的子代理不计数也不归档', async () => {
    const fixture = makeFixture({
      rows: [...finishedRows('a', 24), row('run-1', 'run-1')],
      running: ['run-1'],
    })
    const watcher = makeWatcher(fixture)
    try {
      const first = await watcher.runRootNow('root')
      assert(first.skipped === 'below-threshold' && first.eligible === 24 && first.skippedRunning === 1, `24 个已结束 + 1 个运行中不应触发：${JSON.stringify(first)}`)
      assert(fixture.archiveLog.length === 0, '不足阈值不应归档')

      fixture.addRows('root', [row('a-24', 'a-24'), row('run-2', 'run-2')])
      fixture.running.add('run-2')
      const second = await watcher.runRootNow('root')
      assert(second.archived === 25 && second.skippedRunning === 2, `25 个已结束 + 2 个运行中应归档 25：${JSON.stringify(second)}`)
      assert(!fixture.archived.has('run-1') && !fixture.archived.has('run-2'), '运行中的子代理绝不能归档')
      assert(fixture.archiveLog.every((entry) => entry.request?.stopActivity === false), '自动归档也必须 stopActivity:false')
      assert(fixture.archiveLog.length === 25, '只应为 25 个已结束子代理调用 archiveSession')
    } finally {
      watcher.dispose()
    }
  })

  await test('A5 已归档的子代理不计数、不重复归档', async () => {
    const archivedIds = Array.from({ length: 5 }, (_, i) => `old-${i}`)
    const fixture = makeFixture({
      rows: [...archivedIds.map((id) => row(id, id)), ...finishedRows('a', 24)],
      archived: archivedIds,
    })
    const watcher = makeWatcher(fixture)
    try {
      const first = await watcher.runRootNow('root')
      assert(first.skipped === 'below-threshold' && first.eligible === 24, `已归档的 5 个不应计数：${JSON.stringify(first)}`)
      assert(fixture.archiveLog.length === 0, '已归档 + 24 不应触发')

      fixture.addRows('root', [row('a-24', 'a-24')])
      const second = await watcher.runRootNow('root')
      assert(second.archived === 25, `应归档 25 个：${JSON.stringify(second)}`)
      for (const id of archivedIds) {
        assert(!fixture.archiveLog.some((entry) => entry.id === id), `已归档的 ${id} 不应再次归档`)
      }
    } finally {
      watcher.dispose()
    }
  })

  await test('A6 external 与 diagnostic 行不计数、不归档', async () => {
    const excluded = [
      ...Array.from({ length: 5 }, (_, i) => row(`ext-${i}`, `ext-${i}`, { mode: 'external' })),
      ...Array.from({ length: 3 }, (_, i) => row(`extk-${i}`, `extk-${i}`, { kind: 'external', mode: 'continuable' })),
      ...Array.from({ length: 4 }, (_, i) => row(`diag-${i}`, `diag-${i}`, { kind: 'diagnostic' })),
    ]
    const fixture = makeFixture({ rows: [...excluded, ...finishedRows('a', 24)] })
    const watcher = makeWatcher(fixture)
    try {
      const first = await watcher.runRootNow('root')
      assert(first.skipped === 'below-threshold' && first.eligible === 24, `external/diagnostic 不应计数：${JSON.stringify(first)}`)
      assert(fixture.archiveLog.length === 0, '只有 24 个有效项不应触发')

      fixture.addRows('root', [row('a-24', 'a-24')])
      const second = await watcher.runRootNow('root')
      assert(second.archived === 25, `应归档 25 个有效项：${JSON.stringify(second)}`)
      const archivedIds = new Set(fixture.archiveLog.map((entry) => entry.id))
      for (const item of excluded) {
        assert(!archivedIds.has(item.id), `${item.id}（${item.mode}/${item.kind}）不应被自动归档`)
      }
    } finally {
      watcher.dispose()
    }
  })

  await test('A7 每个 root 会话独立计数，且按深度从深到浅归档', async () => {
    const rowsA = [
      row('a-root-1', 'a-root-1'),
      row('a-root-2', 'a-root-2'),
      row('a-child-1', 'a-root-1/c1'),
      row('a-child-2', 'a-root-2/c1'),
      row('a-grand-1', 'a-root-1/c1/g1'),
      row('a-grand-2', 'a-root-2/c1/g1'),
      ...finishedRows('a-shallow', 19),
    ]
    assert(rowsA.length === 25, '构造的 rootA 应有 25 行')
    const fixture = makeFixture({
      roots: ['rootA', 'rootB'],
      rowsByRoot: {
        rootA: rowsA,
        rootB: finishedRows('b', 10),
      },
    })
    const watcher = makeWatcher(fixture)
    try {
      const sweep = watcher.notifyConfigChanged()
      await watcher.flush()
      assert(fixture.archived.size === 25, `应只归档 rootA 的 25 个子代理，实际归档 ${fixture.archived.size}`)
      for (const item of fixture.rowsByRoot.get('rootB')) {
        assert(!fixture.archived.has(item.id), `rootB 的 ${item.id} 不应受影响`)
      }
      assert(fixture.listCalls.includes('rootA') && fixture.listCalls.includes('rootB'), '两个 root 都应被扫描')
      const rootALog = fixture.archiveLog.map((entry) => entry.id)
      assert(rootALog.length === 25, 'rootA 应归档 25 条')
      const depth = (id) => {
        const item = rowsA.find((r) => r.id === id)
        return item.path.split('/').length
      }
      for (let i = 1; i < rootALog.length; i += 1) {
        assert(depth(rootALog[i - 1]) >= depth(rootALog[i]), `归档顺序应从深到浅：${rootALog.join(',')}`)
      }
      assert(depth(rootALog[0]) === 3, `最深的应最先归档，实际首个 ${rootALog[0]}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A8 enabled=false 关闭；热更新 enabled=true 后即时扫描归档', async () => {
    let enabled = false
    const fixture = makeFixture({ rows: finishedRows('a', 30) })
    const watcher = makeWatcher(fixture, {
      // threshold=0 现在是 auto（并行上限+1），关闭必须由 enabled=false 表达。
      readSettings: () => ({ enabled, threshold: 0, modelDecides: false }),
    })
    try {
      const off = await watcher.runRootNow('root')
      assert(off.skipped === 'disabled' && off.threshold === 0, `enabled=false 应直接关闭：${JSON.stringify(off)}`)
      assert(fixture.listCalls.length === 0, '关闭时不应扫描 listDescendants')

      watcher.notifyConfigChanged()
      await watcher.flush()
      assert(fixture.listCalls.length === 0, '热更新前不应扫描')

      enabled = true
      watcher.notifyConfigChanged()
      await watcher.flush()
      assert(fixture.archived.size === 30, `热更新后应立刻归档全部 30 个，实际 ${fixture.archived.size}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A9 单条归档失败后继续处理其余项，并记录失败', async () => {
    const rows = [
      row('deep', 'a/deep'),
      ...finishedRows('a', 25),
    ]
    const fixture = makeFixture({ rows, failIds: new Set(['deep']) })
    const watcher = makeWatcher(fixture)
    try {
      const result = await watcher.runRootNow('root')
      assert(result.failed === 1 && result.failedIds.length === 1 && result.failedIds[0].id === 'deep', `应记录 1 条失败：${JSON.stringify(result)}`)
      assert(result.archived === 25, `其余 25 个应继续归档，实际 ${result.archived}`)
      assert(fixture.archived.size === 25 && !fixture.archived.has('deep'), '失败的 deep 不应标记为已归档')
      assert(fixture.archiveLog.length === 26, '失败项也应尝试过一次')
      const warnLogs = fixture.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('SUBAGENT-AUTO-CLEANUP'))
      assert(warnLogs.length === 1 && warnLogs[0].message.includes('archive-failed'), `应有 1 条 archive-failed 告警：${JSON.stringify(warnLogs)}`)
      const infoLogs = fixture.logs.filter((entry) => entry.level === 'info' && entry.message.includes('SUBAGENT-AUTO-CLEANUP'))
      assert(infoLogs.length === 1 && infoLogs[0].message.includes('archived=25') && infoLogs[0].message.includes('failed=1'), `应有汇总日志：${JSON.stringify(infoLogs)}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A10 归档前再次检查 running 与已归档状态', async () => {
    const rows = [
      row('first', 'p/first'),
      ...Array.from({ length: 23 }, (_, i) => row(`mid-${i}`, `mid-${i}`)),
      row('became-running', 'became-running'),
      row('became-archived', 'became-archived'),
    ]
    assert(rows.length === 26, '应构造 26 行')
    const fixture = makeFixture({
      rows,
      onArchive: (id, _request, owner) => {
        // Only the first archive call flips the two later rows.
        if (id === 'first') {
          owner.running.add('became-running')
          owner.archived.add('became-archived')
        }
      },
    })
    const watcher = makeWatcher(fixture)
    try {
      const result = await watcher.runRootNow('root')
      assert(result.archived === 24, `生效归档应为 24，实际 ${JSON.stringify(result)}`)
      assert(result.skippedRunning === 1, `became-running 应因二次检查被跳过：${JSON.stringify(result)}`)
      assert(result.skippedArchived === 1, `became-archived 应因二次检查被跳过：${JSON.stringify(result)}`)
      assert(!fixture.archiveLog.some((entry) => entry.id === 'became-running'), '运行中的不应调用 archiveSession')
      assert(!fixture.archiveLog.some((entry) => entry.id === 'became-archived'), '已归档的不应调用 archiveSession')
      assert(fixture.archived.has('became-archived'), '原先已归档的 id 应仍在归档集合')
      assert(!fixture.archived.has('became-running'), '运行中的不应进入归档集合')
    } finally {
      watcher.dispose()
    }
  })

  console.log('\n--- 3. 归档集合读取失败、dispose、防抖与去重 ---')

  await test('A11 归档集合不可读时严格跳过并告警，恢复后正常归档', async () => {
    const fixture = makeFixture({ rows: finishedRows('a', 25), archiveReadThrows: true })
    const watcher = makeWatcher(fixture)
    try {
      const skipped = await watcher.runRootNow('root')
      assert(skipped.skipped === 'archive-unreadable', `归档集合不可读应跳过：${JSON.stringify(skipped)}`)
      assert(fixture.listCalls.length === 0, '读取归档集合失败时不应扫描')
      assert(fixture.archiveLog.length === 0, '读取归档集合失败时不应归档')
      const warns = fixture.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('archive-set-unreadable'))
      assert(warns.length === 1 && warns[0].message.includes('root=root'), `应告警 archive-set-unreadable：${JSON.stringify(fixture.logs)}`)

      fixture.setArchiveReadThrows(false)
      const recovered = await watcher.runRootNow('root')
      assert(recovered.archived === 25, `告警后下一次检查应正常归档 25 个：${JSON.stringify(recovered)}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A12 dispose 中止在途检查，之后的触发与事件全部忽略', async () => {
    const fixture = makeFixture({ rows: finishedRows('a', 25) })
    const gate = deferred()
    fixture.setGate(gate)
    const watcher = makeWatcher(fixture)
    const inFlight = watcher.runRootNow('root')
    await fixture.waitForList(1)
    watcher.dispose()
    assert(watcher.disposed === true, 'disposed 应为 true')
    gate.resolve()
    const result = await inFlight
    assert(result.skipped === 'disposed', `在途检查被 dispose 应返回 disposed：${JSON.stringify(result)}`)
    assert(fixture.archiveLog.length === 0, 'dispose 后不得继续归档')

    const callsBefore = fixture.listCalls.length
    watcher.notifyConfigChanged()
    watcher.observeStart({ id: 'late', parentSessionId: 'root' })
    watcher.observeEnd({ id: 'late', parentSessionId: 'root' })
    watcher.observeAgentCreated({ id: 'root' })
    watcher.sweepLiveRoots(0)
    await delay(20)
    await watcher.flush()
    assert(fixture.listCalls.length === callsBefore, `dispose 后不应再扫描：${fixture.listCalls.length}`)
    assert(watcher.disposed === true, 'dispose 幂等')
    watcher.dispose()
  })

  await test('A13 防抖合并多次事件，不同 root 独立；在途期间到达的检查合并为一次补跑', async () => {
    const fixture = makeFixture({ roots: ['rootA', 'rootB'], rowsByRoot: { rootA: finishedRows('a', 24), rootB: finishedRows('b', 24) } })
    const watcher = makeWatcher(fixture, { debounceMs: 25 })
    try {
      watcher.observeEnd({ id: 'e1', parentSessionId: 'rootA' })
      watcher.observeEnd({ id: 'e2', parentSessionId: 'rootA' })
      watcher.observeEnd({ id: 'e3', parentSessionId: 'rootA' })
      assert(fixture.listCalls.length === 0, '防抖窗口内不应立即扫描')
      await delay(10)
      assert(fixture.listCalls.length === 0, '防抖窗口内仍不应扫描')
      await fixture.waitUntil(() => fixture.listCalls.includes('rootA'), 1000)
      assert(fixture.listCalls.filter((id) => id === 'rootA').length === 1, `同 root 短时间事件应合并为一次扫描：${fixture.listCalls.join(',')}`)
      assert(!fixture.listCalls.includes('rootB'), '未触发的 root 不应被扫描')
      await delay(40)
      assert(fixture.listCalls.filter((id) => id === 'rootA').length === 1, `防抖合并后不应重复扫描：${fixture.listCalls.join(',')}`)

      // In-flight dedupe: hold rootA's scan, ask for another run, then release.
      const gate = deferred()
      fixture.setGate(gate)
      const first = watcher.runRootNow('rootA')
      const same = watcher.runRootNow('rootA')
      assert(same === first, '同一 root 在途检查应复用同一个 Promise')
      watcher.scheduleRoot('rootA', 0)
      await delay(5)
      assert(fixture.listCalls.filter((id) => id === 'rootA').length === 2, `在途检查期间不应并发扫描：${fixture.listCalls.join(',')}`)
      // The row arrives while the first scan is in flight; the queued rerun
      // must pick it up (the first scan's snapshot stays at 24).
      fixture.addRows('rootA', [row('a-24', 'a-24')])
      gate.resolve()
      fixture.setGate(null)
      const firstResult = await first
      await watcher.flush()
      assert(firstResult.skipped === 'below-threshold', `首轮仍按 24 判定：${JSON.stringify(firstResult)}`)
      assert(fixture.listCalls.filter((id) => id === 'rootA').length === 3, `在途期间的多次请求应合并为一次补跑：${fixture.listCalls.join(',')}`)
      assert(fixture.archived.size === 25, `补跑后应归档 25 个，实际 ${fixture.archived.size}`)
    } finally {
      watcher.dispose()
    }
  })

  console.log('\n--- 4. 生命周期事件映射、初始 sweep 与注册 ---')

  await test('A14 observeStart/observeEnd：start 映射、parentSessionId 回退、未知事件 sweep live roots', async () => {
    // Mapping learned at subagent/start survives after the child agent is gone.
    const fixture = makeFixture({ roots: ['rootA', 'rootB'], rowsByRoot: { rootA: finishedRows('a', 25), rootB: finishedRows('b', 25) } })
    const watcher = makeWatcher(fixture)
    try {
      fixture.registerChild('child-a', 'rootA')
      watcher.observeStart({ id: 'child-a', parentSessionId: 'rootA' })
      fixture.removeAgent('child-a')
      watcher.observeEnd({ id: 'child-a' })
      await watcher.flush()
      assert(fixture.listCalls.length === 1 && fixture.listCalls[0] === 'rootA', `映射应只扫描 rootA：${fixture.listCalls.join(',')}`)
      assert(fixture.archived.size === 25 && fixture.rowsByRoot.get('rootB').every((item) => !fixture.archived.has(item.id)), '只应归档 rootA 的 25 个')

      // No mapping: fall back to the payload's parentSessionId (direct creator).
      fixture.registerChild('child-b', 'rootB')
      fixture.removeAgent('child-b')
      watcher.observeEnd({ id: 'child-b', parentSessionId: 'rootB' })
      await watcher.flush()
      assert(fixture.listCalls.length === 2 && fixture.listCalls[1] === 'rootB', `parentSessionId 回退应扫描 rootB：${fixture.listCalls.join(',')}`)
      assert(fixture.archived.size === 50, `rootB 应归档 25 个，总共 50，实际 ${fixture.archived.size}`)
    } finally {
      watcher.dispose()
    }

    // Grandchild end resolves to the root through the mapped parent.
    const grandFixture = makeFixture({ roots: ['rootG', 'rootOther'], rowsByRoot: { rootG: finishedRows('g', 25), rootOther: finishedRows('o', 24) } })
    const grandWatcher = makeWatcher(grandFixture)
    try {
      grandFixture.registerChild('child-g', 'rootG')
      grandFixture.registerChild('grand-g', 'child-g')
      grandWatcher.observeStart({ id: 'grand-g' })
      grandFixture.removeAgent('grand-g')
      grandWatcher.observeEnd({ id: 'grand-g' })
      await grandWatcher.flush()
      assert(grandFixture.listCalls.length === 1 && grandFixture.listCalls[0] === 'rootG', `孙代理结束事件应定位 rootG：${grandFixture.listCalls.join(',')}`)
      assert(grandFixture.archived.size === 25, '应只归档 rootG 的 25 个')
      assert(grandFixture.rowsByRoot.get('rootOther').every((item) => !grandFixture.archived.has(item.id)), 'rootOther 不应受影响')
    } finally {
      grandWatcher.dispose()
    }

    // Unknown tree: sweep every live root independently.
    const sweepFixture = makeFixture({ roots: ['rootA', 'rootB'], rowsByRoot: { rootA: finishedRows('a', 25), rootB: finishedRows('b', 25) } })
    const sweepWatcher = makeWatcher(sweepFixture)
    try {
      sweepWatcher.observeEnd({ id: 'never-seen' })
      await sweepWatcher.flush()
      assert(sweepFixture.listCalls.includes('rootA') && sweepFixture.listCalls.includes('rootB'), `未知结束事件应扫描所有 live root：${sweepFixture.listCalls.join(',')}`)
      assert(sweepFixture.archived.size === 50, `两个 root 各归档 25 个，实际 ${sweepFixture.archived.size}`)
    } finally {
      sweepWatcher.dispose()
    }
  })

  await test('A15 agent/created：root 调度检查，委派子代理只记映射，异常 payload 不抛错', async () => {
    const fixture = makeFixture({ roots: ['rootA', 'rootB'], rowsByRoot: { rootA: finishedRows('a', 25), rootB: finishedRows('b', 25) } })
    const watcher = makeWatcher(fixture)
    try {
      assert(typeof watcher.observeAgentCreated === 'function', 'watcher 应暴露 observeAgentCreated')
      watcher.observeAgentCreated(null)
      watcher.observeAgentCreated({})
      watcher.observeAgentCreated('garbage')

      watcher.observeAgentCreated({ agent: { id: 'rootA' } })
      await watcher.flush()
      assert(fixture.listCalls.length === 1 && fixture.listCalls[0] === 'rootA', `rootA 创建应只扫描 rootA：${fixture.listCalls.join(',')}`)
      assert(fixture.archived.size === 25, 'rootA 应归档 25 个')

      const delegated = { id: 'delegated-a', session: { header: { origin: 'subagent', parentSession: 'rootB' } } }
      fixture.agentMap.set('delegated-a', { ...delegated, live: true, root: fixture.agentMap.get('rootB') })
      watcher.observeAgentCreated(delegated)
      watcher.observeAgentCreated({ agent: delegated })
      await watcher.flush()
      assert(fixture.listCalls.length === 1, `委派子代理创建不应调度扫描：${fixture.listCalls.join(',')}`)

      watcher.observeAgentCreated({ id: 'rootB' })
      await watcher.flush()
      assert(fixture.listCalls.length === 2 && fixture.listCalls[1] === 'rootB', `rootB 创建应扫描 rootB：${fixture.listCalls.join(',')}`)
      assert(fixture.archived.size === 50, `两个 root 都归档，实际 ${fixture.archived.size}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A16 默认 enabled=true、threshold=0(auto=maxActive+1=9) 初始 sweep；initialSweep=false 不扫描', async () => {
    const belowFixture = makeFixture({ rows: finishedRows('a', 8) })
    const belowWatcher = createSubagentAutoCleanup(serviceCalls(belowFixture), { debounceMs: 0, intervalMs: 0 })
    try {
      await belowWatcher.flush()
      assert(belowFixture.archived.size === 0, '8 个低于默认 auto 阈值 9，不应归档')
    } finally {
      belowWatcher.dispose()
    }

    const fixture = makeFixture({ rows: finishedRows('a', 9) })
    const watcher = createSubagentAutoCleanup(serviceCalls(fixture), { debounceMs: 0, intervalMs: 0 })
    try {
      await watcher.flush()
      assert(fixture.archived.size === 9, `初始 sweep 应按 auto 阈值 9 归档 9 个，实际 ${fixture.archived.size}`)
    } finally {
      watcher.dispose()
    }

    const offFixture = makeFixture({ rows: finishedRows('a', 25) })
    const offWatcher = createSubagentAutoCleanup(serviceCalls(offFixture), { debounceMs: 0, intervalMs: 0, initialSweep: false })
    try {
      await offWatcher.flush()
      await delay(10)
      assert(offFixture.listCalls.length === 0 && offFixture.archiveLog.length === 0, 'initialSweep=false 时启动不应扫描')
    } finally {
      offWatcher.dispose()
    }
  })

  await test('A17 registerSubagentCleanup 注册工具与全局事件，转发热更新，effect 清理监听与 watcher', async () => {
    const fixture = makeFixture({ rows: finishedRows('a', 25) })
    const listeners = []
    const effects = []
    const offCalls = []
    const registered = []
    const infos = []
    const warns = []
    let enabled = false
    const threshold = 25
    const childLogger = {
      info: (message) => infos.push(String(message)),
      warn: (message) => warns.push(String(message)),
    }
    const child = {
      tools: {
        register(tool) {
          registered.push(tool)
          return () => offCalls.push('tool-disposed')
        },
      },
      subagents: fixture.subagents,
      workspaceRegistry: fixture.workspaces,
      agents: fixture.agents,
      logger: childLogger,
      on(event, handler, options) {
        listeners.push({ event, handler, options })
        return () => offCalls.push(`off:${event}`)
      },
      effect(fn, label) {
        effects.push({ fn, label })
        return () => {}
      },
    }
    const requests = []
    const ctx = {
      logger: childLogger,
      inject(deps, callback) {
        requests.push(deps)
        callback(child)
      },
    }

    const handle = registerSubagentCleanup(ctx, (message) => warns.push(String(message)), {
      readSettings: () => ({ enabled, threshold, modelDecides: false }),
      debounceMs: 0,
      intervalMs: 0,
      initialSweep: false,
    })

    assert(requests.length === 1 && Array.isArray(requests[0]), 'ctx.inject 应被调用一次并传入依赖列表')
    for (const dep of ['tools', 'subagents', 'workspaceRegistry', 'agents']) {
      assert(requests[0].includes(dep), `注入依赖应包含 ${dep}：${requests[0].join(',')}`)
    }
    assert(!requests[0].includes('workspaces'), '注入依赖不能包含客户端服务名 workspaces')
    assert(registered.length === 1 && registered[0].name === TOOL_NAME, '应注册 cleanup_subagents 工具')
    const events = listeners.map((entry) => entry.event).sort()
    assert(events.join(',') === 'agent/created,subagent/end,subagent/start', `应监听三个生命周期事件：${events.join(',')}`)
    for (const entry of listeners) {
      assert(entry.options?.global === true, `${entry.event} 监听必须带 { global: true }`)
      assert(typeof entry.handler === 'function', `${entry.event} 应有 handler`)
    }
    assert(handle !== undefined && typeof handle.notifyConfigChanged === 'function', 'register 应返回带 notifyConfigChanged 的句柄')
    assert(infos.some((line) => line.includes('SUBAGENT-CLEANUP-ENGAGED')), `应记录 SUBAGENT-CLEANUP-ENGAGED：${infos.join('; ')}`)
    assert(infos.some((line) => line.includes('SUBAGENT-AUTO-CLEANUP-ENGAGED')), `应记录 SUBAGENT-AUTO-CLEANUP-ENGAGED：${infos.join('; ')}`)
    assert(warns.length === 0, `注册不应告警：${warns.join('; ')}`)

    await delay(10)
    assert(fixture.listCalls.length === 0, 'initialSweep=false 时注册后不应立即扫描')

    handle.notifyConfigChanged()
    await delay(30)
    assert(fixture.listCalls.length === 0, 'enabled=false 时热更新也不应扫描')

    const byEvent = (event) => listeners.filter((entry) => entry.event === event)
    fixture.registerChild('c1', 'root')
    byEvent('subagent/start')[0].handler({ id: 'c1', parentSessionId: 'root' })
    fixture.removeAgent('c1')

    enabled = true
    handle.notifyConfigChanged()
    await fixture.waitUntil(() => fixture.archived.size === 25, 1000)
    assert(fixture.listCalls.length === 1 && fixture.listCalls[0] === 'root', `热更新后应扫描 root 并归档：${fixture.listCalls.join(',')}`)

    fixture.addRows('root', finishedRows('b', 25))
    byEvent('subagent/end')[0].handler({ id: 'c1' })
    await fixture.waitUntil(() => fixture.archived.size === 50, 1000)
    assert(fixture.listCalls.length === 2, `start 映射应让 end 只补扫一次 root：${fixture.listCalls.join(',')}`)

    fixture.addRows('root', finishedRows('c', 25))
    handle.notifyConfigChanged()
    await fixture.waitUntil(() => fixture.archived.size === 75, 1000)

    const autoEffect = effects.find((entry) => String(entry.label).includes('subagent auto cleanup'))
    assert(autoEffect !== undefined && typeof autoEffect.fn === 'function', '应通过 child.effect 注册自动清理清理器')
    assert(effects.some((entry) => String(entry.label).includes('cleanup_subagents')), '应通过 child.effect 注册工具清理器')
    autoEffect.fn()()
    for (const event of ['subagent/start', 'subagent/end', 'agent/created']) {
      assert(offCalls.includes(`off:${event}`), `清理器应调用 ${event} 的 off：${offCalls.join(',')}`)
    }

    fixture.addRows('root', finishedRows('d', 25))
    handle.notifyConfigChanged()
    byEvent('subagent/end')[0].handler({ id: 'c1' })
    await delay(30)
    assert(fixture.archived.size === 75 && fixture.listCalls.length === 3, 'effect 清理后 watcher 应已 dispose，不再响应事件与热更新')
  })

  await test('A18 回调内部吞掉异常：阈值读取、agents.list、listDescendants 异常只告警且可恢复', async () => {
    const throwingReader = makeFixture({ rows: finishedRows('a', 25) })
    const disabledWatcher = makeWatcher(throwingReader, {
      readThreshold: () => {
        throw new Error('config boom')
      },
    })
    try {
      const result = await disabledWatcher.runRootNow('root')
      assert(result.skipped === 'disabled', `阈值读取异常应按关闭处理：${JSON.stringify(result)}`)
      assert(throwingReader.logs.some((entry) => entry.level === 'warn' && entry.message.includes('threshold-unreadable')), '应告警 threshold-unreadable')
      disabledWatcher.observeEnd(null)
      disabledWatcher.observeStart(null)
      disabledWatcher.observeAgentCreated(null)
      disabledWatcher.notifyConfigChanged()
    } finally {
      disabledWatcher.dispose()
    }

    const fixture = makeFixture({ rows: finishedRows('a', 25) })
    let failScan = true
    const flakySubagents = {
      rootOf: (agent) => fixture.subagents.rootOf(agent),
      async listDescendants(rootId, signal) {
        if (failScan) throw new Error('scan boom')
        return fixture.subagents.listDescendants(rootId, signal)
      },
    }
    const flakyWatcher = createSubagentAutoCleanup(
      { ...serviceCalls(fixture), subagents: flakySubagents },
      { readThreshold: () => 25, debounceMs: 0, intervalMs: 0, initialSweep: false },
    )
    try {
      const failed = await flakyWatcher.runRootNow('root')
      assert(failed.skipped === 'scan-failed' && fixture.archiveLog.length === 0, `扫描失败应跳过：${JSON.stringify(failed)}`)
      const scanWarns = fixture.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('scan-failed'))
      assert(scanWarns.length === 1 && scanWarns[0].message.includes('root=root'), `应告警 scan-failed 一次：${JSON.stringify(fixture.logs)}`)
      failScan = false
      const recovered = await flakyWatcher.runRootNow('root')
      assert(recovered.archived === 25, `扫描恢复后应继续归档：${JSON.stringify(recovered)}`)
    } finally {
      flakyWatcher.dispose()
    }

    const listFixture = makeFixture({ roots: ['rootA', 'rootB'], rowsByRoot: { rootA: finishedRows('a', 25) } })
    const throwingAgents = {
      list: () => {
        throw new Error('agents boom')
      },
      get: (id) => listFixture.agents.get(id),
    }
    const listWatcher = createSubagentAutoCleanup(
      { ...serviceCalls(listFixture), agents: throwingAgents },
      { readThreshold: () => 25, debounceMs: 0, intervalMs: 0, initialSweep: false },
    )
    try {
      listWatcher.observeEnd({ id: 'mystery' })
      listWatcher.notifyConfigChanged()
      await listWatcher.flush()
      assert(listFixture.listCalls.length === 0, 'agents.list 抛错时 sweep 不应崩溃或扫描')
      assert(listFixture.logs.some((entry) => entry.level === 'warn' && entry.message.includes('agents.list')), `应记录 agents.list 内部错误：${JSON.stringify(listFixture.logs)}`)
      assert(listWatcher.disposed === false, '异常不应使 watcher 进入 disposed')
    } finally {
      listWatcher.dispose()
    }
  })

  console.log('\n--- 5. 模型判定模式与阈值下限 ---')

  await test('A19 设置清洗：enabled 默认 true/仅 false 关闭，threshold 默认 0(auto)，modelDecides 仅 true 为 true', () => {
    assert(JSON.stringify(normalizeAutoCleanupSettings(undefined)) === JSON.stringify({ enabled: true, threshold: 0, modelDecides: false }), '缺省设置应为 enabled=true, threshold=0(auto), modelDecides=false')
    assert(JSON.stringify(normalizeAutoCleanupSettings({ enabled: false, threshold: 9, modelDecides: true })) === JSON.stringify({ enabled: false, threshold: 9, modelDecides: true }), '显式设置应原样保留')
    assert(JSON.stringify(normalizeAutoCleanupSettings({ threshold: 9, modelDecides: true })) === JSON.stringify({ enabled: true, threshold: 9, modelDecides: true }), '旧配置缺 enabled 应默认 true 并保留旧阈值/模型开关')

    for (const value of [undefined, null, 'false', 0, 1, 'true', {}, []]) {
      assert(normalizeAutoCleanupSettings({ enabled: value }).enabled === true, `enabled=${JSON.stringify(value)} 应视为 true`)
    }
    assert(normalizeAutoCleanupSettings({ enabled: false }).enabled === false, '只有 enabled=false 才关闭')
    for (const value of [undefined, null, 'true', 1, 'yes', {}, []]) {
      assert(normalizeAutoCleanupSettings({ modelDecides: value }).modelDecides === false, `modelDecides=${JSON.stringify(value)} 应视为 false`)
    }
    assert(normalizeAutoCleanupSettings({ modelDecides: true }).modelDecides === true, 'modelDecides=true 应保留')

    assert(normalizeAutoCleanupSettings({ threshold: 0 }).threshold === 0, 'threshold=0 表示 auto')
    assert(normalizeAutoCleanupSettings({ threshold: -5 }).threshold === 0, '负 threshold 应规范化为 0(auto)')
    for (const value of [undefined, null, '5', 'abc', true, NaN, Infinity, -Infinity, {}, []]) {
      assert(normalizeAutoCleanupSettings({ threshold: value }).threshold === 0, `非法 threshold=${String(value)} 应规范化为 0(auto)`)
    }
    assert(normalizeAutoCleanupSettings({ threshold: 0.4 }).threshold === 1, '正数四舍五入后至少为 1')
    assert(normalizeAutoCleanupSettings({ threshold: 24.6 }).threshold === 25, '正数应四舍五入')
    assert(normalizeAutoCleanupSettings({ threshold: 9 }).threshold === 9, '旧阈值 9 应保留')
    assert(normalizeAutoCleanupSettings({ threshold: 25 }).threshold === 25, '旧阈值 25 应保留')
    assert(normalizeAutoCleanupSettings(null).threshold === 0, '非对象输入不得抛错')
    assert(AUTO_CLEANUP_DEFAULT_THRESHOLD === 0 && WATCHER_DEFAULT_THRESHOLD === 0, '宿主与 watcher 默认 threshold 都应为 0(auto)')
  })

  await test('A20 有效阈值：enabled=false→0；threshold=0/非法→maxActive+1；自定义值≥maxActive+1；maxActive 读取兜底 8', async () => {
    assert(effectiveAutoCleanupThreshold(0, 8, false) === 0, 'enabled=false 时有效阈值应为 0')
    assert(effectiveAutoCleanupThreshold(25, 8, false) === 0, 'enabled=false 时即使有自定义阈值也不生效')
    assert(effectiveAutoCleanupThreshold(0, 8) === 9, 'threshold=0(auto) 时有效阈值为 maxActive+1=9')
    assert(effectiveAutoCleanupThreshold(-3, 8) === 9, '负 threshold 应按 auto 处理')
    assert(effectiveAutoCleanupThreshold('bad', 8) === 9, '非数字 threshold 应按 auto 处理')
    assert(effectiveAutoCleanupThreshold(5, 8) === 9, '低于并行上限+1 的阈值应被抬升到 9')
    assert(effectiveAutoCleanupThreshold(9, 8) === 9, 'threshold=9 与 minThreshold 相同应保持 9')
    assert(effectiveAutoCleanupThreshold(25, 8) === 25, '大于下限的自定义阈值应保持 25')
    assert(effectiveAutoCleanupThreshold(25, 30) === 31, 'maxActive=30 时自定义 25 应被抬升到 31')
    assert(effectiveAutoCleanupThreshold(0, 30) === 31, 'maxActive=30 的 auto 阈值应为 31')
    assert(effectiveAutoCleanupThreshold(0, 8.5) === 9, '非法 maxActive 应回落默认 8')

    assert(maxActiveSubagentsOf({ subagents: { config: { maxActiveSubagents: { get: () => 12 } } } }) === 12, 'maxActiveSubagentsOf 应读取配置值')
    assert(maxActiveSubagentsOf({ subagents: { config: { maxActiveSubagents: { get: () => { throw new Error('config down') } } } } }) === 8, 'get 抛错应回落 8')
    for (const invalid of [0, -1, 1.5, NaN, Infinity, '8', null, undefined]) {
      const services = { subagents: { config: { maxActiveSubagents: { get: () => invalid } } } }
      assert(maxActiveSubagentsOf(services) === 8, `非法 maxActive=${String(invalid)} 应回落 8`)
    }
    assert(maxActiveSubagentsOf(undefined) === 8 && maxActiveSubagentsOf({}) === 8, '缺少 subagents.config 应回落 8')
    assert(AUTO_CLEANUP_DEFAULT_MAX_ACTIVE === 8, '默认并行上限常量为 8')

    const clampFixture = makeFixture({ maxActive: 30, rows: finishedRows('clamp', 30) })
    const clampWatcher = makeWatcher(clampFixture, { readSettings: () => ({ threshold: 25, modelDecides: false }) })
    try {
      const below = await clampWatcher.runRootNow('root')
      assert(below.skipped === 'below-threshold' && below.threshold === 31, `30 个低于被抬升后的 31：${JSON.stringify(below)}`)
      assert(clampFixture.archiveLog.length === 0, '低于抬升阈值不应归档')
      const clampLogs = clampFixture.logs.filter((entry) => entry.message.includes('threshold-clamped'))
      assert(clampLogs.length === 1 && clampLogs[0].message.includes('configured=25') && clampLogs[0].message.includes('effective=31') && clampLogs[0].message.includes('maxActive=30'), `应记录 configured/effective/maxActive：${JSON.stringify(clampFixture.logs)}`)
      await clampWatcher.runRootNow('root')
      assert(clampFixture.logs.filter((entry) => entry.message.includes('threshold-clamped')).length === 1, 'clamp 日志应限频，不重复刷屏')
      clampFixture.addRows('root', [row('clamp-30', 'clamp-30')])
      const at = await clampWatcher.runRootNow('root')
      assert(at.archived === 31, `达到 31 个应归档全部：${JSON.stringify(at)}`)
    } finally {
      clampWatcher.dispose()
    }

    const autoFixture = makeFixture({ maxActive: 8, rows: finishedRows('auto', 9) })
    const autoWatcher = makeWatcher(autoFixture, { readSettings: () => ({ threshold: 0, modelDecides: false }) })
    try {
      const result = await autoWatcher.runRootNow('root')
      assert(result.threshold === 9 && result.archived === 9, `auto 阈值应跟随并行上限+1=9：${JSON.stringify(result)}`)
    } finally {
      autoWatcher.dispose()
    }
  })

  await test('A21 modelDecides=true：达阈值不归档，向 idle root 发 subagent-settled notice（followup）', async () => {
    const fixture = makeFixture({
      maxActive: 2,
      rows: [row('a1', 'alpha-one'), row('a2', 'alpha-two'), row('a3', 'alpha-three')],
    })
    let deriveCalls = 0
    fixture.agentMap.get('root').session = {
      deriveMessages() {
        deriveCalls += 1
        return []
      },
    }
    const watcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const result = await watcher.runRootNow('root')
      assert(result.triggered === true && result.prompted === 3 && result.totalCandidates === 3, `应提示 3 个候选：${JSON.stringify(result)}`)
      assert(result.mode === 'model-decision' && result.delivery === 'followup' && result.skipped === 'model-decision', `应走模型通知模式：${JSON.stringify(result)}`)
      assert(fixture.followups.length === 1 && fixture.steers.length === 0, 'idle root 应调用 followup，不调用 steer')
      assert(fixture.followups[0].rootId === 'root' && fixture.archiveLog.length === 0, '不得归档，followup 应发给 root')
      const message = fixture.followups[0].message
      assert(typeof message.id === 'string' && message.id !== '', 'message.id 应为非空字符串')
      assert(message.role === 'user' && Array.isArray(message.content) && message.content.length > 0, 'message 应为 user 且带 content')
      assert(message.content[0].type === 'text' && typeof message.content[0].text === 'string' && message.content[0].text.includes('cleanup_subagents'), 'content 应包含文本 prompt 与 cleanup_subagents 指引')
      assert(message.source?.kind === 'subagent-settled' && message.source?.form === 'notice', `source 应为 subagent-settled/notice：${JSON.stringify(message.source)}`)
      assert(typeof message.source.summary === 'string' && message.source.summary !== '' && message.source.summary.includes('子代理自动清理'), 'summary 应为非空中文短摘要')
      assert(message.source.summary.length <= AUTO_CLEANUP_NOTICE_SUMMARY_MAX_CHARS, 'summary 长度应受 120 字符上限约束')
      assert(message.source.senderSessionId === 'root', 'senderSessionId 应为非空合法 root id')

      assert(Object.isFrozen(message) && Object.isFrozen(message.content) && Object.isFrozen(message.content[0]) && Object.isFrozen(message.source), 'message 及嵌套对象应冻结')
      const prompt = message.content[0].text
      for (const expected of ['有效阈值 3', '共 3 个', 'alpha-one', 'alpha-two', 'alpha-three', '"sessionId":"a1"', '"sessionId":"a3"', '"mode":"continuable"', '肯定不会被复用', '可能会被复用', '不要用空 names', '运行中的子代理']) {
        assert(prompt.includes(expected), `prompt 应包含 ${expected}：${prompt}`)
      }
      assert(deriveCalls === 0, '模型判定不得读取/复制主对话历史（deriveMessages）')
      assert(fixture.logs.some((entry) => entry.level === 'info' && entry.message.includes('mode=model-decision') && entry.message.includes('prompt-queued=new:3 total:3 delivery=followup')), '应记录入选日志、delivery 与排队数量')
    } finally {
      watcher.dispose()
    }
  })

  await test('A22 模型模式去重：同一候选不重复 steer，新候选只列新增，低于阈值后重置', async () => {
    const fixture = makeFixture({
      maxActive: 2,
      rows: [row('a1', 'alpha-one'), row('a2', 'alpha-two'), row('a3', 'alpha-three')],
    })
    fixture.setRootStatus('root', 'running')
    const watcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const first = await watcher.runRootNow('root')
      assert(first.triggered === true && first.prompted === 3 && first.delivery === 'steer' && fixture.steers.length === 1 && fixture.followups.length === 0, `running root 应 steer 且不调用 followup：${JSON.stringify(first)}`)
      const prompt1 = fixture.steers[0].message.content[0].text
      assert(prompt1.includes('本次列出全部 3 个候选'), '首次 prompt 应说明列出全部候选')

      const second = await watcher.runRootNow('root')
      assert(second.triggered === false && second.skipped === 'already-prompted' && second.prompted === 0 && fixture.steers.length === 1, '同一候选集合不得重复 steer')
      assert(second.eligible === 3 && fixture.archiveLog.length === 0, '不应归档')

      fixture.addRows('root', [row('a4', 'beta-new')])
      const third = await watcher.runRootNow('root')
      assert(third.triggered === true && third.prompted === 1 && third.promptedIds.length === 1 && third.promptedIds[0] === 'a4' && fixture.steers.length === 2, `新候选出现应再次 steer：${JSON.stringify(third)}`)
      const prompt2 = fixture.steers[1].message.content[0].text
      for (const oldName of ['alpha-one', 'alpha-two', 'alpha-three', '"sessionId":"a1"', '"sessionId":"a2"', '"sessionId":"a3"']) {
        assert(!prompt2.includes(oldName), `第二次 prompt 不应重复列出旧候选 ${oldName}：${prompt2}`)
      }
      assert(prompt2.includes('共 4 个（有效阈值 3）') && prompt2.includes('新增的 1 个候选'), '第二次 prompt 应包含新的总数与阈值，并说明只列新增候选')
      assert(prompt2.includes('beta-new') && prompt2.includes('"sessionId":"a4"'), '第二次 prompt 应包含新候选')

      const fourth = await watcher.runRootNow('root')
      assert(fourth.skipped === 'already-prompted' && fixture.steers.length === 2, '再次检查不应重复提示新候选')

      fixture.archived.add('a1')
      fixture.archived.add('a2')
      const below = await watcher.runRootNow('root')
      assert(below.skipped === 'below-threshold' && below.eligible === 2, `归档两个后应低于阈值：${JSON.stringify(below)}`)
      fixture.archived.delete('a1')
      fixture.archived.delete('a2')
      const afterReset = await watcher.runRootNow('root')
      assert(afterReset.triggered === true && afterReset.prompted === 4 && fixture.steers.length === 3, `低于阈值后再次达阈值应重新提示全部 4 个：${JSON.stringify(afterReset)}`)
      const prompt3 = fixture.steers[2].message.content[0].text
      for (const expected of ['alpha-one', 'alpha-two', 'alpha-three', 'beta-new']) {
        assert(prompt3.includes(expected), `重置后的 prompt 应包含 ${expected}`)
      }
      assert(prompt3.includes('本次列出全部 4 个候选'), '重置后应重新视为首次提示')
      assert(new Set(fixture.steers.map((entry) => entry.message.id)).size === 3, '每次 steer 应生成不同的 message.id')
      assert(fixture.followups.length === 0 && fixture.archiveLog.length === 0, 'running root 全程不调用 followup，模型判定不自动归档')
    } finally {
      watcher.dispose()
    }
  })

  await test('A23 无 root/无可投递方法、steer 同步抛错或 Promise 拒绝：不归档、不抛错、限频告警且可重试', async () => {
    const fixture = makeFixture({ maxActive: 2, rows: finishedRows('f', 3) })
    const watcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      fixture.removeAgent('root')
      const missing1 = await watcher.runRootNow('root')
      const missing2 = await watcher.runRootNow('root')
      for (const result of [missing1, missing2]) {
        assert(result.triggered === false && result.prompted === 0 && result.skipped === 'model-decision-skipped', `无 root agent 时应跳过：${JSON.stringify(result)}`)
      }
      assert(fixture.archiveLog.length === 0 && fixture.steers.length === 0 && fixture.followups.length === 0, '无 root agent 时不得归档或投递')
      assert(fixture.logs.filter((entry) => entry.level === 'warn' && entry.message.includes('model-decision-skipped')).length === 1, `无 root 告警应限频为一次：${JSON.stringify(fixture.logs)}`)

      fixture.addRoot('root')
      const rootEntry = fixture.agentMap.get('root')
      const originalSteer = rootEntry.steer
      const originalFollowup = rootEntry.followup
      delete rootEntry.steer
      delete rootEntry.followup
      const notFunction = await watcher.runRootNow('root')
      assert(notFunction.skipped === 'model-decision-skipped' && fixture.archiveLog.length === 0, `无 followup/steer 时应跳过：${JSON.stringify(notFunction)}`)
      assert(fixture.steers.length === 0 && fixture.followups.length === 0, '无可投递方法时不应调用任何 spy')
      rootEntry.steer = originalSteer
      rootEntry.followup = originalFollowup
      fixture.setRootStatus('root', 'running')

      fixture.setSteerHandler(() => {
        throw new Error('steer sync boom')
      })
      const syncFailed = await watcher.runRootNow('root')
      assert(syncFailed.triggered === false && syncFailed.skipped === 'model-decision-failed' && syncFailed.delivery === 'steer' && fixture.archiveLog.length === 0, `steer 同步抛错应不归档：${JSON.stringify(syncFailed)}`)
      assert(fixture.steers.length === 1 && fixture.followups.length === 0, 'steer 同步抛错不得回退 followup')
      assert(fixture.logs.some((entry) => entry.level === 'warn' && entry.message.includes('model-decision-failed: steer sync boom') && entry.message.includes('delivery=steer')), '应记录 steer 同步失败告警与 delivery')
      fixture.setSteerHandler(undefined)
      const recovered = await watcher.runRootNow('root')
      assert(recovered.triggered === true && recovered.prompted === 3 && recovered.delivery === 'steer' && fixture.steers.length === 2 && fixture.followups.length === 0, `同步失败后应允许重试：${JSON.stringify(recovered)}`)
      assert(fixture.archiveLog.length === 0, '恢复提示后仍不应归档')
    } finally {
      watcher.dispose()
    }

    const rejectFixture = makeFixture({ maxActive: 2, rows: finishedRows('r', 3) })
    rejectFixture.setRootStatus('root', 'running')
    rejectFixture.setSteerHandler(() => Promise.reject(new Error('steer async boom')))
    const rejectWatcher = makeWatcher(rejectFixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const queued = await rejectWatcher.runRootNow('root')
      assert(queued.triggered === true && queued.prompted === 3 && queued.delivery === 'steer' && rejectFixture.steers.length === 1 && rejectFixture.followups.length === 0, `Promise 拒绝前应已排队：${JSON.stringify(queued)}`)
      await delay(0)
      assert(rejectFixture.logs.some((entry) => entry.level === 'warn' && entry.message.includes('model-decision-failed: steer async boom') && entry.message.includes('delivery=steer')), '应记录 Promise 拒绝告警')
      rejectFixture.setSteerHandler(undefined)
      const retried = await rejectWatcher.runRootNow('root')
      assert(retried.triggered === true && retried.prompted === 3 && retried.delivery === 'steer' && rejectFixture.steers.length === 2 && rejectFixture.followups.length === 0, `Promise 拒绝后应清除已询问标记并允许重试：${JSON.stringify(retried)}`)
      assert(rejectFixture.archiveLog.length === 0, 'Promise 拒绝路径不得归档')
    } finally {
      rejectWatcher.dispose()
    }
  })

  await test('A24 modelDecides=false 保持确定性归档；旧 readThreshold 兼容；enabled=false 关闭；开关切换清空状态', async () => {
    const legacyFixture = makeFixture({ maxActive: 2, rows: finishedRows('l', 3) })
    const legacyWatcher = makeWatcher(legacyFixture, { readThreshold: () => 3 })
    try {
      const legacy = await legacyWatcher.runRootNow('root')
      assert(legacy.mode === 'deterministic' && legacy.archived === 3 && legacy.threshold === 3, `旧 readThreshold 接口应走确定性归档：${JSON.stringify(legacy)}`)
      assert(legacyFixture.steers.length === 0 && legacyFixture.followups.length === 0, '旧 readThreshold 接口不得投递通知')
    } finally {
      legacyWatcher.dispose()
    }

    const fixture = makeFixture({
      maxActive: 2,
      rows: [row('d1', 'det/one'), row('d2', 'det/two'), row('d3', 'det/three')],
    })
    let settings = { enabled: true, threshold: 3, modelDecides: false }
    const watcher = makeWatcher(fixture, { readSettings: () => settings })
    try {
      const deterministic = await watcher.runRootNow('root')
      assert(deterministic.mode === 'deterministic' && deterministic.archived === 3, `关闭模型判定时应直接归档全部 eligible：${JSON.stringify(deterministic)}`)
      assert(fixture.steers.length === 0 && fixture.followups.length === 0 && fixture.archiveLog.length === 3, '关闭时不得投递通知')
      assert(fixture.archiveLog.every((entry) => entry.request?.stopActivity === false), '确定性归档仍应使用 stopActivity:false')
    } finally {
      watcher.dispose()
    }

    const disabledFixture = makeFixture({ maxActive: 2, rows: finishedRows('off', 3) })
    let disabledSettings = { enabled: false, threshold: 3, modelDecides: false }
    const disabledWatcher = makeWatcher(disabledFixture, { readSettings: () => disabledSettings })
    try {
      const off = await disabledWatcher.runRootNow('root')
      assert(off.skipped === 'disabled' && off.threshold === 0 && disabledFixture.listCalls.length === 0 && disabledFixture.archiveLog.length === 0, `enabled=false 不扫描不归档：${JSON.stringify(off)}`)
      disabledSettings = { enabled: true, threshold: 3, modelDecides: false }
      const on = await disabledWatcher.runRootNow('root')
      assert(on.mode === 'deterministic' && on.archived === 3, `重新开启后恢复清理：${JSON.stringify(on)}`)
    } finally {
      disabledWatcher.dispose()
    }

    const toggleFixture = makeFixture({
      maxActive: 2,
      rows: [row('t1', 'toggle/one'), row('t2', 'toggle/two'), row('t3', 'toggle/three')],
    })
    settings = { enabled: true, threshold: 3, modelDecides: true }
    const toggleWatcher = makeWatcher(toggleFixture, { readSettings: () => settings })
    try {
      const prompted = await toggleWatcher.runRootNow('root')
      assert(prompted.triggered === true && prompted.delivery === 'followup' && toggleFixture.followups.length === 1 && toggleFixture.steers.length === 0 && toggleFixture.archiveLog.length === 0, '开启模型模式后应发送通知且不归档')
      settings = { enabled: true, threshold: 3, modelDecides: false }
      const archived = await toggleWatcher.runRootNow('root')
      assert(archived.mode === 'deterministic' && archived.archived === 3, `热切换关闭模型判定后应恢复确定性归档：${JSON.stringify(archived)}`)
      assert(toggleFixture.followups.length === 1 && toggleFixture.steers.length === 0 && toggleFixture.archiveLog.length === 3, '关闭后不应追加通知，且应归档 3 个')

      toggleFixture.addRows('root', [row('n1', 'toggle/new-one'), row('n2', 'toggle/new-two'), row('n3', 'toggle/new-three')])
      settings = { enabled: true, threshold: 3, modelDecides: true }
      const reopened = await toggleWatcher.runRootNow('root')
      assert(reopened.triggered === true && reopened.prompted === 3 && reopened.delivery === 'followup' && toggleFixture.followups.length === 2 && toggleFixture.archiveLog.length === 3, `重新开启后应提示新候选：${JSON.stringify(reopened)}`)
      const prompt = toggleFixture.followups[1].message.content[0].text
      for (const expected of ['new-one', 'new-two', 'new-three']) assert(prompt.includes(expected), `重新开启后的 prompt 应包含 ${expected}`)
      for (const old of ['toggle/one', 'toggle/two', 'toggle/three']) assert(!prompt.includes(old), `已归档旧候选不应出现在新 prompt：${old}`)
    } finally {
      toggleWatcher.dispose()
    }
  })

  await test('A25 lastAssistantMessage 摘要提取、截断、prompt 展示，归档后清理摘要', async () => {
    assert(AUTO_CLEANUP_SUMMARY_MAX_CHARS === 360, '摘要截断长度应为 360')
    assert(summarizeAssistantMessage(undefined) === '' && summarizeAssistantMessage(null) === '', '缺失摘要应为空串')
    assert(summarizeAssistantMessage([{ type: 'tool_use', name: 'x' }]) === '', '非 text block 应被忽略')
    assert(
      summarizeAssistantMessage([
        { type: 'text', text: '  first\n line  ' },
        { type: 'image', data: 'ignored' },
        'string part',
        { type: 'text', text: 'last\tpart' },
      ]) === 'first line string part last part',
      '多段 text 应拼接并压缩空白',
    )
    assert(summarizeAssistantMessage(' plain   text\n') === 'plain text', '字符串摘要应同样归一化')
    const longText = `${'A'.repeat(300)} ${'B'.repeat(400)} TAIL-MARKER`
    const shortened = summarizeAssistantMessage([{ type: 'text', text: longText }])
    assert(shortened.length <= AUTO_CLEANUP_SUMMARY_MAX_CHARS, `摘要长度应不超过 360：${shortened.length}`)
    assert(shortened.endsWith('…') && !shortened.includes('TAIL-MARKER'), '超长摘要应截断并以省略号结尾')
    assert(summarizeAssistantMessage([{ type: 'text', text: 'x' }], 10).length <= 10, '自定义 maxChars 应生效')

    const fixture = makeFixture({
      maxActive: 2,
      rows: [row('s0', 'sum/alpha'), row('s1', 'sum/beta'), row('s2', 'sum/gamma')],
    })
    const settings = { enabled: false, threshold: 0, modelDecides: true }
    const watcher = makeWatcher(fixture, { readSettings: () => settings })
    try {
      for (const id of ['s0', 's1', 's2']) {
        fixture.registerChild(id, 'root')
        watcher.observeStart({ id, parentSessionId: 'root' })
        fixture.removeAgent(id)
        watcher.observeEnd({
          id,
          parentSessionId: 'root',
          lastAssistantMessage: [{ type: 'text', text: `summary for ${id}` }],
        })
      }
      await watcher.flush()
      assert(fixture.followups.length === 0 && fixture.steers.length === 0 && fixture.archiveLog.length === 0, 'enabled=false 时不应提示或归档')

      settings.enabled = true
      const prompted = await watcher.runRootNow('root')
      assert(prompted.triggered === true && prompted.prompted === 3 && prompted.threshold === 3, `启用后应按 auto 阈值 3 提示：${JSON.stringify(prompted)}`)
      const prompt1 = fixture.followups[0].message.content[0].text
      for (const id of ['s0', 's1', 's2']) {
        assert(prompt1.includes(`summary for ${id}`), `首次 prompt 应包含 ${id} 的摘要`)
        assert(prompt1.includes(`"sessionId":"${id}"`), `首次 prompt 应包含 ${id} 的 sessionId`)
      }
      assert(!prompt1.includes('"lastAssistantMessage":null'), '有摘要的候选不应显示 null')

      settings.modelDecides = false
      const archived = await watcher.runRootNow('root')
      assert(archived.archived === 3 && fixture.archiveLog.length === 3, `确定性归档 3 个：${JSON.stringify(archived)}`)
      assert(fixture.followups.length === 1 && fixture.steers.length === 0, '确定性归档不得追加通知')

      for (const id of [...fixture.archived]) fixture.archived.delete(id)
      settings.modelDecides = true
      const again = await watcher.runRootNow('root')
      assert(again.triggered === true && again.prompted === 3 && again.delivery === 'followup' && fixture.followups.length === 2, `归档后恢复候选应再次提示：${JSON.stringify(again)}`)
      const prompt2 = fixture.followups[1].message.content[0].text
      assert(!prompt2.includes('summary for s'), '归档后应清理该批候选的摘要，不应再展示旧摘要')
      assert((prompt2.match(/"lastAssistantMessage":null/gu) ?? []).length === 3, `恢复后三个候选都应显示 null 摘要：${prompt2}`)
    } finally {
      watcher.dispose()
    }
  })

  await test('A26 dispose 清空状态与定时器，之后不再 followup/steer 或归档', async () => {
    const fixture = makeFixture({ maxActive: 2, rows: finishedRows('x', 3) })
    const watcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    const first = await watcher.runRootNow('root')
    assert(first.triggered === true && first.delivery === 'followup' && fixture.followups.length === 1 && fixture.steers.length === 0, 'dispose 前应正常 followup 且不调用 steer')
    watcher.dispose()
    watcher.dispose()
    assert(watcher.disposed === true, 'dispose 应幂等并置 disposed')
    fixture.addRows('root', [row('y0', 'y0'), row('y1', 'y1'), row('y2', 'y2')])
    watcher.observeEnd({ id: 'y0', parentSessionId: 'root', lastAssistantMessage: [{ type: 'text', text: 'late summary' }] })
    watcher.observeStart({ id: 'y1', parentSessionId: 'root' })
    watcher.observeAgentCreated({ agent: { id: 'root' } })
    watcher.notifyConfigChanged()
    watcher.scheduleRoot('root', 0)
    const after = await watcher.runRootNow('root')
    await watcher.flush()
    assert(after.skipped === 'disposed', `dispose 后 runRootNow 应跳过：${JSON.stringify(after)}`)
    assert(fixture.followups.length === 1 && fixture.steers.length === 0, 'dispose 后不得再 followup/steer')
    assert(fixture.archiveLog.length === 0 && fixture.archived.size === 0, 'dispose 后不得归档')
  })

  await test('A27 registerSubagentCleanup readSettings：热切换模型开关、enabled 关闭后不扫描、重新开启再提示', async () => {
    const fixture = makeFixture({ maxActive: 2, rows: finishedRows('f', 3) })
    const listeners = []
    const effects = []
    const infos = []
    const warns = []
    const childLogger = {
      info: (message) => infos.push(String(message)),
      warn: (message) => warns.push(String(message)),
    }
    const child = {
      tools: { register: () => () => {} },
      subagents: fixture.subagents,
      workspaceRegistry: fixture.workspaces,
      agents: fixture.agents,
      logger: childLogger,
      on(event, handler, options) {
        listeners.push({ event, handler, options })
        return () => {}
      },
      effect(fn, label) {
        effects.push({ fn, label })
        return () => {}
      },
    }
    const ctx = {
      logger: childLogger,
      inject(deps, callback) {
        callback(child)
      },
    }
    let settings = { enabled: true, threshold: 3, modelDecides: true }
    const handle = registerSubagentCleanup(ctx, (message) => warns.push(String(message)), {
      readSettings: () => settings,
      debounceMs: 0,
      intervalMs: 0,
      initialSweep: false,
    })
    assert(handle !== undefined && typeof handle.notifyConfigChanged === 'function', '应返回带 notifyConfigChanged 的句柄')
    assert(warns.length === 0, `注册不应告警：${warns.join('; ')}`)
    try {
      handle.notifyConfigChanged()
      await fixture.waitUntil(() => fixture.followups.length === 1, 1000)
      await delay(10)
      assert(fixture.archiveLog.length === 0 && fixture.steers.length === 0, '模型模式热更新后应只 followup 不归档、不调用 steer')
      assert(fixture.followups[0].message.content[0].text.includes('"sessionId":"f-0"'), '首次提示应列出全部候选')

      fixture.addRows('root', finishedRows('n', 3))
      handle.notifyConfigChanged()
      await fixture.waitUntil(() => fixture.followups.length === 2, 1000)
      await delay(10)
      const prompt2 = fixture.followups[1].message.content[0].text
      assert(prompt2.includes('"sessionId":"n-0"') && !prompt2.includes('"sessionId":"f-0"'), '新增候选热更新后应只列新候选')

      settings = { enabled: true, threshold: 3, modelDecides: false }
      handle.notifyConfigChanged()
      await fixture.waitUntil(() => fixture.archiveLog.length === 6, 1000)
      await delay(10)
      assert(fixture.followups.length === 2 && fixture.steers.length === 0, '关闭模型判定后热更新应恢复确定性归档且不再通知')

      settings = { enabled: false, threshold: 3, modelDecides: true }
      fixture.addRows('root', finishedRows('p', 3))
      handle.notifyConfigChanged()
      await delay(30)
      assert(fixture.followups.length === 2 && fixture.archiveLog.length === 6, 'enabled=false 时模型开关也不得提示或归档')

      settings = { enabled: true, threshold: 3, modelDecides: true }
      fixture.addRows('root', finishedRows('m', 3))
      handle.notifyConfigChanged()
      await fixture.waitUntil(() => fixture.followups.length === 3, 1000)
      await delay(10)
      const prompt3 = fixture.followups[2].message.content[0].text
      assert(prompt3.includes('"sessionId":"p-0"') && prompt3.includes('"sessionId":"m-0"') && !prompt3.includes('"sessionId":"n-0"'), '重新开启后应提示未询问过的新候选')
      assert(fixture.archiveLog.length === 6, '重新开启后不得再归档')
      assert(fixture.steers.length === 0, 'idle root 热更新全程不得调用 steer')
      assert(infos.some((line) => line.includes('SUBAGENT-AUTO-CLEANUP-ENGAGED')), '应记录 auto cleanup engaged')
    } finally {
      const autoEffect = effects.find((entry) => String(entry.label).includes('subagent auto cleanup'))
      if (autoEffect !== undefined) autoEffect.fn()()
      else handle?.notifyConfigChanged?.()
    }
  })

  await test('A28 idle 缺 followup 不投递；running 无 steer 回退 followup；followup 失败可重试', async () => {
    const fixture = makeFixture({ maxActive: 2, rows: finishedRows('b', 3) })
    const rootEntry = fixture.agentMap.get('root')
    const originalFollowup = rootEntry.followup
    delete rootEntry.followup
    const idleWatcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const idleNoFollowup = await idleWatcher.runRootNow('root')
      assert(idleNoFollowup.skipped === 'model-decision-skipped' && fixture.steers.length === 0 && fixture.followups.length === 0 && fixture.archiveLog.length === 0, `idle root 缺 followup 时应跳过，不得调用 steer：${JSON.stringify(idleNoFollowup)}`)
    } finally {
      idleWatcher.dispose()
    }

    rootEntry.followup = originalFollowup
    fixture.setRootStatus('root', 'running')
    delete rootEntry.steer
    const watcher = makeWatcher(fixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const result = await watcher.runRootNow('root')
      assert(result.triggered === true && result.prompted === 3 && result.delivery === 'followup', `running root 无 steer 时应回退 followup：${JSON.stringify(result)}`)
      assert(fixture.steers.length === 0 && fixture.followups.length === 1 && fixture.followups[0].rootId === 'root', '回退路径应调用一次 followup 而非 steer')
      const prompt = fixture.followups[0].message.content[0].text
      assert(prompt.includes('"sessionId":"b-0"') && prompt.includes('"sessionId":"b-2"'), '回退 prompt 应列出全部候选')
      assert(fixture.logs.some((entry) => entry.level === 'info' && entry.message.includes('prompt-queued=new:3 total:3 delivery=followup')), '回退日志应标明 delivery=followup')
      assert(fixture.archiveLog.length === 0, '回退 followup 也不得自动归档')
    } finally {
      watcher.dispose()
    }

    const syncFixture = makeFixture({ maxActive: 2, rows: finishedRows('c', 3) })
    syncFixture.setRootStatus('root', 'running')
    delete syncFixture.agentMap.get('root').steer
    syncFixture.setFollowupHandler(() => {
      throw new Error('followup sync boom')
    })
    const syncWatcher = makeWatcher(syncFixture, { readSettings: () => ({ enabled: true, threshold: 3, modelDecides: true }) })
    try {
      const failed = await syncWatcher.runRootNow('root')
      assert(failed.triggered === false && failed.skipped === 'model-decision-failed' && failed.delivery === 'followup' && syncFixture.archiveLog.length === 0, `回退 followup 同步抛错应不归档：${JSON.stringify(failed)}`)
      assert(syncFixture.followups.length === 1 && syncFixture.steers.length === 0, '回退 followup 抛错的那次调用应被记录')
      assert(syncFixture.logs.some((entry) => entry.level === 'warn' && entry.message.includes('model-decision-failed: followup sync boom') && entry.message.includes('delivery=followup')), '应记录 followup 同步失败告警与 delivery')
      syncFixture.setFollowupHandler(undefined)
      const retried = await syncWatcher.runRootNow('root')
      assert(retried.triggered === true && retried.prompted === 3 && retried.delivery === 'followup' && syncFixture.followups.length === 2, `回退 followup 失败后应允许重试：${JSON.stringify(retried)}`)
      assert(syncFixture.archiveLog.length === 0, '回退失败重试后仍不得归档')
    } finally {
      syncWatcher.dispose()
    }
  })

await test('A29 设置面板自动清理行使用是/否分段控件，移除 checkbox 并保留折叠与确认弹窗', () => {
  const client = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  const start = client.indexOf('function AutoCleanupSection(props)')
  const end = client.indexOf('function CompactionSection', start)
  assert(start >= 0 && end > start, '应能定位 AutoCleanupSection 源码块')
  const section = client.slice(start, end)
  assert(section.includes('row(') && section.includes('segmented('), '两行开关应使用 row + segmented 渲染')
  assert(
    (section.match(/"mt-rowInline"/g) || []).length >= 2 &&
      client.includes('".mt-rowInline{flex-wrap:nowrap}"') &&
      client.includes('".mt-rowInline .mt-rowText{flex:1 1 0;min-width:180px}"') &&
      client.includes('".mt-rowInline .mt-rowControl{flex:0 0 auto;margin-left:auto}"') &&
      client.includes('.mt-rowInline{flex-wrap:wrap}') &&
      client.includes('flex:0 0 auto;white-space:nowrap}') &&
      client.includes('white-space:nowrap;flex:0 0 auto'),
    '两行应使用 mt-rowInline 保持右侧同一行，seg/按钮与控件不收缩并禁止换行，仅移动断点换行',
  )
  assert(
    section.includes('enabled ? "yes" : "no"') && section.includes('state.modelDecides === true ? "yes" : "no"'),
    '启用与模型判定分段控件的值应为 yes/no',
  )
  assert(
    section.includes('{ value: "yes", label: t("optSame") }') &&
      section.includes('{ value: "no", label: t("optPerType") }'),
    '分段选项必须复用 optSame / optPerType（是 / 否）文案',
  )
  assert(
    !section.includes('type: "checkbox"') &&
      !section.includes('mt-check') &&
      !section.includes('mt-autoCleanupCheck') &&
      !section.includes('<input'),
    'AutoCleanupSection 不应再渲染 checkbox 或引用 mt-check 样式',
  )
  assert(
    section.includes('const nextEnabled = value === "yes"') &&
      section.includes('props.commitAutoCleanup({ enabled: nextEnabled })') &&
      section.includes('setPendingConfirm(false)') &&
      section.includes('if (enabled) {'),
    '启用分段直接提交 enabled；关闭时折叠阈值/模型行并清除待确认状态',
  )
  assert(
    section.includes('setPendingConfirm(true)') &&
      section.includes('commitAutoCleanup({ modelDecides: true })') &&
      section.includes('commitAutoCleanup({ modelDecides: false })') &&
      section.includes('role: "dialog"') &&
      section.includes('"aria-modal": "true"') &&
      section.includes('"aria-describedby": "dsh-mt-auto-cleanup-confirm-body"') &&
      section.includes('"dsh-mt-auto-cleanup-model-hint"'),
    '模型分段选是必须先打开确认弹窗，选否直接提交；保留弹窗与描述关联 aria',
  )
  assert(
    client.includes('autoCleanupEnabledDesc: "选「是」：达到阈值自动清理已结束子代理。选「否」：关闭自动清理，手动清理仍可用。"') &&
      client.includes('autoCleanupEnabledDesc: "Yes: automatically clean up finished Subagents at the threshold. No: turn off automatic cleanup; manual cleanup remains available."') &&
      !client.includes('autoCleanupDisabledNote'),
    '启用行中英 desc 应简洁说明是/否含义，旧关闭横幅文案应移除',
  )
  assert(
    client.includes('autoCleanupNote: "达到阈值时自动归档当前会话已结束的子代理（可逆，不删除对话内容）。"') &&
      client.includes(`autoCleanupNote: "When the threshold is reached, this session's finished Subagents are archived automatically (reversible; transcripts are kept)."`) &&
      !/autoCleanupNote:\s*"[^"]*默认开启/.test(client) &&
      !/autoCleanupNote:\s*"[^"]*On by default/.test(client),
    '卡片说明应固定为达阈值自动归档（可逆），不写“默认开启/On by default”',
  )
  assert(
    section.includes('note: t("autoCleanupNote"),') &&
      !section.includes('note: enabled ?') &&
      section.includes('if (enabled) {'),
    '卡片头部 note 无论 enabled 状态都应固定显示，关闭时只折叠阈值/模型行',
  )
  assert(
    /autoCleanupModelHint:\s*"[^"]*模型判断[^"]*token[^"]*"/.test(client) &&
      /autoCleanupModelHint:\s*"[^"]*model decides[^"]*tokens[^"]*"/.test(client),
    '模型判定行内提示应精简为一句并说明消耗更多 token',
  )
  assert(
    client.includes('function row(label, desc, control, key, descBad, descId, className)') &&
      client.includes('id: descId') &&
      client.includes('className === undefined ? "mt-row" : "mt-row " + className') &&
      client.includes('function segmented(value, options, onChange, key, disabled, describedBy)') &&
      client.includes('"aria-describedby": describedBy'),
    'row 与 segmented 应提供可选 descId / className / describedBy 支持，保持既有调用兼容',
  )
})

// __END_TESTS__

}

run().then(() => {
  const failed = results.filter((item) => !item.ok)
  console.log(`\nsubagent-auto-cleanup: ${results.length - failed.length}/${results.length} passed, ${assertionCount} assertions`)
  if (failed.length > 0) process.exitCode = 1
})
