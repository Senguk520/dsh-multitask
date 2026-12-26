/**
 * dsh-multitask — subagent cleanup tool (host side).
 *
 * The model-facing problem this solves:
 *   A long-lived coordinator session can accumulate dozens or hundreds of
 *   finished child sessions. `list_agents` can observe them, but there is no
 *   supported "delete a session" API. The host's supported lifecycle operation
 *   is `workspaceRegistry.archiveSession(id)`: the session stops appearing in the
 *   normal session/task lists, while its transcript remains recoverable.
 *
 * This module exposes that operation as `cleanup_subagents`, scoped to the
 * caller's OWN subagent tree. It deliberately:
 *   - refuses to run from a delegated child (only the main/root session owns
 *     the tree; a worker must never archive its siblings);
 *   - skips agents whose turn is currently running;
 *   - archives rather than deletes, so the action is reversible;
 *   - returns a structured before/after report so the model can verify that
 *     the residual count really went down.
 *
 * Registration is global (the host plugin is mounted once), so the tool is
 * available in every session of the profile, including sessions that are not
 * using the Multitask preset. The Multitask coordinator allowlist in
 * `presets/multitask/coordinator-guard.mjs` keeps it visible there.
 *
 * Auto-cleanup (the same registration also installs a watcher):
 *   Each root session's subtree is counted independently. When the number of
 *   finished, unarchived, non-external descendants reaches the configured
 *   threshold (`autoCleanup.threshold`, default 25; 0 disables), those rows
 *   are archived deepest-first with `archiveSession(id, { stopActivity: false })`.
 *   Running rows are skipped, each archive failure is logged and the sweep
 *   continues, and archived sessions remain recoverable from the archive list.
 *   Triggers: `subagent/start` (child → root mapping), `subagent/end` (the
 *   finished activation — the only reliable terminal edge), `agent/created`
 *   for root creation/resume, `loader/volatile-update` via
 *   `notifyConfigChanged()`, an initial sweep, and a low-frequency fallback
 *   interval. All watcher callbacks are synchronous and contain their errors.
 */

export const TOOL_NAME = 'cleanup_subagents'

/** Default auto-cleanup threshold, mirrored by the host config and the client panel. */
export const AUTO_CLEANUP_DEFAULT_THRESHOLD = 25

/** Per-root debounce before an auto-cleanup check runs. */
const AUTO_CLEANUP_DEBOUNCE_MS = 250
/** Low-frequency fallback sweep covering missed events / late plugin load. */
const AUTO_CLEANUP_FALLBACK_INTERVAL_MS = 60_000
/** Bounds for the in-memory child → root mapping and the known-root set. */
const CHILD_ROOT_MAP_LIMIT = 4096
const KNOWN_ROOTS_LIMIT = 256
/** Per-key minimum interval for repeated diagnostic logs. */
const LOG_REPEAT_INTERVAL_MS = 30_000
const LOG_KEYS_LIMIT = 256

const MAX_NAMES = 512
const DEFAULT_TIMEOUT_MS = 120_000

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    dry_run: {
      type: 'boolean',
      description:
        'Preview only: scan and report what would be archived without changing anything. Default false.',
    },
    names: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional subset to clean, matched against the names/paths shown by list_agents (or session ids). '
        + 'Omit to clean every finished descendant of this session.',
    },
  },
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', description: 'Session id of the calling (root) session.' },
    dryRun: { type: 'boolean' },
    scanned: { type: 'integer', description: 'Distinct non-diagnostic descendants found.' },
    eligible: {
      type: 'integer',
      description: 'Selected, not already archived, and not currently running.',
    },
    cleaned: {
      type: 'integer',
      description: 'Sessions archived by this call (0 when dry_run is true).',
    },
    alreadyArchived: { type: 'integer', description: 'Selected descendants that were already archived.' },
    skippedRunning: { type: 'integer', description: 'Selected descendants skipped because a turn is running.' },
    remaining: {
      type: 'integer',
      description: 'Non-diagnostic descendants still unarchived after the call (or as observed for a preview).',
    },
    archived: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['name', 'sessionId'],
      },
    },
    failed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          sessionId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['name', 'reason'],
      },
    },
  },
  required: [
    'root',
    'dryRun',
    'scanned',
    'eligible',
    'cleaned',
    'alreadyArchived',
    'skippedRunning',
    'remaining',
    'archived',
    'failed',
  ],
}

function warnOnceFactory(ctx, prefix) {
  const seen = new Set()
  return (message) => {
    if (seen.has(message)) return
    seen.add(message)
    try {
      ctx.logger?.warn?.(`${prefix}: ${message}`)
    } catch {
      // A logging failure must never take the session down.
    }
  }
}

function typeName(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function parseArgs(args) {
  if (args === undefined || args === null) return { dryRun: false, names: undefined }
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${TOOL_NAME}: arguments must be an object, received ${typeName(args)}`)
  }
  for (const key of Object.keys(args)) {
    if (key !== 'dry_run' && key !== 'names') {
      throw new Error(`${TOOL_NAME}: unknown argument "${key}"; this tool accepts only "dry_run" and "names"`)
    }
  }
  const dryRun = args.dry_run
  if (dryRun !== undefined && typeof dryRun !== 'boolean') {
    throw new Error(`${TOOL_NAME}: "dry_run" must be a boolean, received ${typeName(dryRun)}`)
  }
  const names = args.names
  if (names === undefined) return { dryRun: dryRun === true, names: undefined }
  if (!Array.isArray(names)) {
    throw new Error(`${TOOL_NAME}: "names" must be an array of strings, received ${typeName(names)}`)
  }
  if (names.length > MAX_NAMES) {
    throw new Error(`${TOOL_NAME}: too many names (${names.length}); at most ${MAX_NAMES} per call`)
  }
  const normalized = []
  const seen = new Set()
  for (const [index, value] of names.entries()) {
    if (typeof value !== 'string') {
      throw new Error(`${TOOL_NAME}: names[${index}] must be a string, received ${typeName(value)}`)
    }
    const name = value.trim()
    if (name === '') throw new Error(`${TOOL_NAME}: names[${index}] must be non-empty`)
    if (seen.has(name)) continue
    seen.add(name)
    normalized.push(name)
  }
  return { dryRun: dryRun === true, names: normalized.length > 0 ? normalized : undefined }
}

function rootIdOf(subagents, agent) {
  if (!agent) throw new Error(`${TOOL_NAME}: this tool must be called by an agent`)
  if (typeof subagents.rootOf !== 'function') return agent.id
  const root = subagents.rootOf(agent)
  if (!root || typeof root.id !== 'string') {
    throw new Error(`${TOOL_NAME}: could not resolve the root of this session tree`)
  }
  return root.id
}

function archivedIdsOf(workspaces) {
  let ids
  try {
    // Host service: `workspaceRegistry.archivedSessionIds` is a getter that
    // returns a readonly array. `workspaces` is only the browser-side client
    // service name and is kept solely as this tool's internal parameter name;
    // a client-style snapshot through `list` is accepted too, so the tool and
    // the UI read the same archive set.
    const hostIds = workspaces?.archivedSessionIds
    if (hostIds !== undefined) {
      ids = hostIds
    } else {
      const list = workspaces?.list
      const snapshot = typeof list?.getSnapshot === 'function' ? list.getSnapshot() : list?.snapshot
      ids = snapshot?.archivedSessionIds
    }
  } catch {
    return new Set()
  }
  if (ids instanceof Set) return new Set([...ids].map(String))
  if (Array.isArray(ids)) return new Set(ids.map(String))
  return new Set()
}

/**
 * Strict archive-set read used by auto-cleanup: unlike `archivedIdsOf()`, a
 * failed/unreadable archive set is reported instead of treated as empty. An
 * empty fallback would make already-archived rows look unarchived and cause
 * repeated archive attempts on every sweep.
 */
function readArchivedIdsStrict(workspaces) {
  try {
    let ids
    const hostIds = workspaces?.archivedSessionIds
    if (hostIds !== undefined) {
      ids = hostIds
    } else {
      const list = workspaces?.list
      const snapshot = typeof list?.getSnapshot === 'function' ? list.getSnapshot() : list?.snapshot
      ids = snapshot?.archivedSessionIds
    }
    if (ids instanceof Set) return { ok: true, ids: new Set([...ids].map(String)) }
    if (Array.isArray(ids)) return { ok: true, ids: new Set(ids.map(String)) }
    return { ok: false, reason: 'archivedSessionIds is neither a Set nor an Array' }
  } catch (error) {
    return { ok: false, reason: errorText(error) }
  }
}

function depthOf(row) {
  const path = typeof row.path === 'string' && row.path !== '' ? row.path : ''
  return path === '' ? 0 : path.split('/').length
}

function rowName(row) {
  return typeof row.path === 'string' && row.path !== '' ? row.path : row.id
}

function rowSessionId(row) {
  return typeof row.id === 'string' ? row.id : undefined
}

function runningOf(agents, id) {
  try {
    return agents?.get?.(id)?.status === 'running'
  } catch {
    return false
  }
}

function isDiagnostic(row) {
  return row?.kind === 'diagnostic' || typeof row?.id !== 'string' || row.id === ''
}

/** External activations have no local Session and must never be auto-archived. */
function isExternalRow(row) {
  return row?.mode === 'external' || row?.kind === 'external'
}

/**
 * Partition scanned rows into finished/eligible, already-archived, and
 * running — shared by the manual tool and the auto-cleanup watcher.
 * `eligible` is ordered deepest-first so descendants are archived before
 * their ancestors.
 */
export function partitionDescendants(rows, archivedIds, agents) {
  const eligible = []
  const already = []
  const running = []
  for (const row of rows) {
    const id = rowSessionId(row)
    if (id === undefined) continue
    if (archivedIds.has(id)) {
      already.push(row)
      continue
    }
    if (runningOf(agents, id)) {
      running.push(row)
      continue
    }
    eligible.push(row)
  }
  eligible.sort((a, b) => depthOf(b) - depthOf(a))
  return { eligible, already, running }
}

/**
 * Archive rows one by one via `archiveSession(id, { stopActivity: false })`.
 * `shouldSkip(row)` may return a short reason string to skip a row (counted in
 * `skipped`, not `failed`); throwing from it is recorded as a failure and the
 * loop continues. The cleanup call's abort signal marks remaining rows failed.
 */
async function archiveRows(workspaces, rows, options = {}) {
  const { signal, shouldSkip } = options
  const cleaned = []
  const failed = []
  const skipped = []
  for (const row of rows) {
    if (signal?.aborted === true) {
      failed.push({ row, reason: 'not archived: the cleanup call was aborted' })
      continue
    }
    if (typeof shouldSkip === 'function') {
      let reason
      try {
        reason = shouldSkip(row)
      } catch (error) {
        failed.push({ row, reason: errorText(error) })
        continue
      }
      if (typeof reason === 'string' && reason !== '') {
        skipped.push({ row, reason })
        continue
      }
    }
    try {
      await workspaces.archiveSession(row.id, { stopActivity: false })
      cleaned.push(row)
    } catch (error) {
      failed.push({ row, reason: errorText(error) })
    }
  }
  return { cleaned, failed, skipped }
}

/** Delegate detection: same three signals as the watchdog / coordinator guard. */
export function isDelegatedChild(agent) {
  const header = agent?.session?.header
  if (header === undefined || header === null || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.parentSession === 'string' && header.parentSession !== '') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return false
}

/** Resolve an agent's root id without ever throwing. */
function safeRootId(subagents, agent) {
  if (!agent || typeof agent.id !== 'string' || agent.id === '') return undefined
  try {
    if (typeof subagents?.rootOf !== 'function') return agent.id
    const root = subagents.rootOf(agent)
    return root && typeof root.id === 'string' && root.id !== '' ? root.id : undefined
  } catch {
    return undefined
  }
}

function safeGetAgent(agents, id) {
  if (typeof id !== 'string' || id === '') return undefined
  try {
    return agents?.get?.(id)
  } catch {
    return undefined
  }
}

/** A root agent is not delegated and resolves to itself via `subagents.rootOf`. */
export function isRootAgent(subagents, agent) {
  if (!agent || typeof agent.id !== 'string' || agent.id === '') return false
  if (isDelegatedChild(agent)) return false
  if (typeof subagents?.rootOf === 'function') {
    try {
      const root = subagents.rootOf(agent)
      if (root && typeof root.id === 'string' && root.id !== '' && root.id !== agent.id) return false
    } catch {
      // A throwing rootOf falls back to the header-based check above.
    }
  }
  return true
}

/** Defensive threshold normalization mirroring the host config sanitizer. */
export function sanitizeThreshold(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return AUTO_CLEANUP_DEFAULT_THRESHOLD
  if (value <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.round(value)))
}

async function scanDescendants(subagents, rootId, signal) {
  const entries = await subagents.listDescendants(rootId, signal)
  if (!Array.isArray(entries)) return []
  const byId = new Map()
  for (const row of entries) {
    if (isDiagnostic(row)) continue
    if (!byId.has(row.id)) byId.set(row.id, row)
  }
  return [...byId.values()]
}

function selectRows(rows, names, failed) {
  if (names === undefined) return rows
  const byName = new Map()
  for (const row of rows) {
    if (typeof row.path === 'string' && row.path !== '') byName.set(row.path, row)
    byName.set(row.id, row)
  }
  const selected = new Map()
  for (const name of names) {
    const row = byName.get(name)
    if (row === undefined) {
      failed.push({ name, reason: 'not found among this session\'s descendants' })
      continue
    }
    selected.set(row.id, row)
  }
  return [...selected.values()]
}

function render(_args, value) {
  const archived = Array.isArray(value?.archived) ? value.archived : []
  const failed = Array.isArray(value?.failed) ? value.failed : []
  const lines = [
    `<cleanup_subagents root="${value?.root ?? ''}" dry_run="${value?.dryRun === true}" scanned="${value?.scanned ?? 0}" eligible="${value?.eligible ?? 0}" cleaned="${value?.cleaned ?? 0}" already_archived="${value?.alreadyArchived ?? 0}" skipped_running="${value?.skippedRunning ?? 0}" remaining="${value?.remaining ?? 0}">`,
  ]
  for (const entry of archived) {
    lines.push(`<archived name="${escapeAttribute(entry?.name ?? '')}" session="${escapeAttribute(entry?.sessionId ?? '')}"/>`)
  }
  for (const entry of failed) {
    lines.push(
      `<failed name="${escapeAttribute(entry?.name ?? '')}"${typeof entry?.sessionId === 'string' ? ` session="${escapeAttribute(entry.sessionId)}"` : ''} reason="${escapeAttribute(entry?.reason ?? '')}"/>`,
    )
  }
  if (value?.dryRun === true && value?.eligible > 0) {
    lines.push('<note>dry run only — nothing was archived; call again with dry_run=false to clean</note>')
  } else if ((value?.skippedRunning ?? 0) > 0) {
    lines.push('<note>running subagents were left untouched; wait for them to finish, then call again</note>')
  }
  if ((value?.remaining ?? 0) === 0 && (value?.failed?.length ?? 0) === 0) {
    lines.push('<note>no unarchived subagents remain in this session</note>')
  }
  lines.push('</cleanup_subagents>')
  return [{ type: 'text', text: lines.join('\n') }]
}

function escapeAttribute(text) {
  return String(text).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;')
}

/**
 * Build the tool definition from already-resolved services.
 *
 * Kept separate from registration so tests can drive the exact execution path
 * with fake services and no Cordis runtime.
 */
export function createSubagentCleanupTool(services) {
  const { subagents, workspaces, agents } = services

  return {
    name: TOOL_NAME,
    description:
      'Clean up finished subagents that belong to THIS session by archiving their sessions, so they stop '
      + 'appearing as residual task cards. This is a reversible archive, not a delete: transcripts remain '
      + 'recoverable from the archived-session list. Only the root/main session can call it; delegated '
      + 'subagents are refused so a worker can never archive its siblings. Currently running subagents are '
      + 'skipped. With no arguments it cleans every finished descendant; pass names (as shown by list_agents) '
      + 'or session ids to target a subset, and dry_run=true to preview. Use this when the user asks to '
      + '"clean up / remove / hide residual or finished subagents".',
    parameters: PARAMETERS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    output: {
      schema: OUTPUT_SCHEMA,
      render,
    },
    async execute(args, exec) {
      const { dryRun, names } = parseArgs(args)
      if (typeof workspaces?.archiveSession !== 'function') {
        throw new Error(`${TOOL_NAME}: the workspace service does not expose archiveSession()`)
      }
      if (typeof subagents?.listDescendants !== 'function') {
        throw new Error(`${TOOL_NAME}: the subagent service does not expose listDescendants()`)
      }
      const parent = exec?.agent
      const root = rootIdOf(subagents, parent)
      if (parent.id !== root) {
        throw new Error(
          `${TOOL_NAME}: only the root/main session may clean its subagent tree; `
          + `this caller is a delegated subagent (${parent.id})`,
        )
      }

      const before = await scanDescendants(subagents, root, exec?.signal)
      const archivedBefore = archivedIdsOf(workspaces)
      const failed = []
      const selected = selectRows(before, names, failed)

      const { eligible, already, running } = partitionDescendants(selected, archivedBefore, agents)

      let cleaned = []
      if (!dryRun) {
        const result = await archiveRows(workspaces, eligible, { signal: exec?.signal })
        cleaned = result.cleaned
        for (const entry of result.failed) {
          failed.push({ name: rowName(entry.row), sessionId: entry.row.id, reason: entry.reason })
        }
      }

      const archivedNow = new Set(cleaned.map(row => row.id))
      const after = await scanDescendants(subagents, root, exec?.signal)
      const remaining = after.filter(row => {
        if (archivedBefore.has(row.id) || archivedNow.has(row.id)) return false
        return !archivedIdsOf(workspaces).has(row.id)
      }).length

      return {
        root,
        dryRun,
        scanned: before.length,
        eligible: eligible.length,
        cleaned: cleaned.length,
        alreadyArchived: already.length,
        skippedRunning: running.length,
        remaining,
        archived: cleaned.map(row => ({ name: rowName(row), sessionId: row.id })),
        failed,
      }
    },
  }
}

function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Create the auto-cleanup watcher from already-resolved services.
 *
 * The watcher owns only the scheduling + archive logic; event subscription is
 * done by `registerSubagentCleanup()` (or by a test calling the `observe*`
 * methods directly). All public callbacks are synchronous and swallow their
 * own errors, so a watcher failure can never take a host session down.
 *
 * @param services - `{ subagents, workspaces, agents, logger? }`.
 * @param options - `{ readThreshold?, logger?, debounceMs?, intervalMs?, initialSweep? }`.
 * @returns watcher with `observeStart`, `observeEnd`, `observeAgentCreated`,
 *   `notifyConfigChanged`, `sweepLiveRoots`, `scheduleRoot`, `runRootNow`,
 *   `flush`, `dispose`.
 */
export function createSubagentAutoCleanup(services = {}, options = {}) {
  const { subagents, workspaces, agents } = services
  const logger = options.logger ?? services.logger
  const readThreshold = typeof options.readThreshold === 'function'
    ? options.readThreshold
    : () => AUTO_CLEANUP_DEFAULT_THRESHOLD
  const debounceMs = positiveOr(options.debounceMs, AUTO_CLEANUP_DEBOUNCE_MS)
  const intervalMs = options.intervalMs === 0 || options.intervalMs === false
    ? 0
    : positiveOr(options.intervalMs, AUTO_CLEANUP_FALLBACK_INTERVAL_MS)

  let disposed = false
  let intervalTimer
  /** rootId → pending timeout handle. */
  const pending = new Map()
  /** roots whose events arrived while a check was already in flight. */
  const queued = new Set()
  /** rootId → in-flight check promise. */
  const inFlight = new Map()
  /** child session id → root session id, learned at `subagent/start`. */
  const childToRoot = new Map()
  /** roots seen through lifecycle events (bounded fallback for `agents.list`). */
  const knownRoots = new Set()
  /** AbortControllers of in-flight scans, aborted on dispose. */
  const controllers = new Set()
  /** rate-limit keys → last log timestamp. */
  const logTimes = new Map()

  function log(level, message) {
    try {
      const fn = logger?.[level]
      if (typeof fn === 'function') fn.call(logger, `dsh-multitask: ${message}`)
    } catch {
      // Logging must never break the session or the sweep.
    }
  }

  function logRateLimited(key, level, message) {
    try {
      const now = Date.now()
      const last = logTimes.get(key)
      if (last !== undefined && now - last < LOG_REPEAT_INTERVAL_MS) return
      logTimes.set(key, now)
      if (logTimes.size > LOG_KEYS_LIMIT) {
        const oldest = logTimes.keys().next().value
        if (oldest !== undefined) logTimes.delete(oldest)
      }
    } catch {
      // fall through to log once
    }
    log(level, message)
  }

  function reportInternal(where, error) {
    logRateLimited(
      `internal:${where}:${errorText(error)}`,
      'warn',
      `SUBAGENT-AUTO-CLEANUP — internal error at ${where}: ${errorText(error)}`,
    )
  }

  function currentThreshold() {
    try {
      return sanitizeThreshold(readThreshold())
    } catch (error) {
      logRateLimited(
        `threshold:${errorText(error)}`,
        'warn',
        `SUBAGENT-AUTO-CLEANUP — threshold-unreadable: ${errorText(error)}`,
      )
      return 0
    }
  }

  function rememberChildRoot(childId, rootId) {
    if (typeof childId !== 'string' || childId === '' || childId === rootId) return
    childToRoot.set(childId, rootId)
    while (childToRoot.size > CHILD_ROOT_MAP_LIMIT) {
      const oldest = childToRoot.keys().next().value
      if (oldest === undefined) break
      childToRoot.delete(oldest)
    }
  }

  function rememberRoot(rootId) {
    if (typeof rootId !== 'string' || rootId === '') return
    if (knownRoots.has(rootId)) return
    knownRoots.add(rootId)
    while (knownRoots.size > KNOWN_ROOTS_LIMIT) {
      const oldest = knownRoots.values().next().value
      if (oldest === undefined) break
      knownRoots.delete(oldest)
    }
  }

  function liveRootIds() {
    const ids = new Set()
    try {
      const list = typeof agents?.list === 'function' ? agents.list() : undefined
      if (Array.isArray(list)) {
        for (const agent of list) {
          if (isRootAgent(subagents, agent)) ids.add(agent.id)
        }
      }
    } catch (error) {
      reportInternal('agents.list', error)
    }
    for (const rootId of knownRoots) {
      if (ids.has(rootId)) continue
      const agent = safeGetAgent(agents, rootId)
      if (agent !== undefined && isRootAgent(subagents, agent)) ids.add(rootId)
    }
    return [...ids]
  }

  function clearPending(rootId) {
    if (!pending.has(rootId)) return
    const timer = pending.get(rootId)
    pending.delete(rootId)
    try {
      clearTimeout(timer)
    } catch {
      // ignore
    }
  }

  function scheduleRoot(rootId, delay = debounceMs) {
    if (disposed || typeof rootId !== 'string' || rootId === '') return
    if (pending.has(rootId)) return
    const wait = typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? delay : 0
    let timer
    try {
      timer = setTimeout(() => {
        pending.delete(rootId)
        void runRoot(rootId)
      }, wait)
      if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
    } catch (error) {
      reportInternal('setTimeout', error)
      return
    }
    pending.set(rootId, timer)
  }

  function sweepLiveRoots(delay = 0) {
    if (disposed) return
    let roots
    try {
      roots = liveRootIds()
    } catch (error) {
      reportInternal('liveRootIds', error)
      return
    }
    for (const rootId of roots) scheduleRoot(rootId, delay)
  }

  async function executeRoot(rootId) {
    if (disposed) return { rootId, skipped: 'disposed' }
    const threshold = currentThreshold()
    if (threshold <= 0) return { rootId, threshold, skipped: 'disabled' }
    if (typeof subagents?.listDescendants !== 'function') {
      logRateLimited('no-listDescendants', 'warn', 'SUBAGENT-AUTO-CLEANUP — subagents.listDescendants() is unavailable')
      return { rootId, threshold, skipped: 'no-listDescendants' }
    }
    if (typeof workspaces?.archiveSession !== 'function') {
      logRateLimited('no-archiveSession', 'warn', 'SUBAGENT-AUTO-CLEANUP — workspaceRegistry.archiveSession() is unavailable')
      return { rootId, threshold, skipped: 'no-archiveSession' }
    }

    const initial = readArchivedIdsStrict(workspaces)
    if (!initial.ok) {
      logRateLimited(
        `archive-set:${initial.reason}`,
        'warn',
        `SUBAGENT-AUTO-CLEANUP — root=${rootId} archive-set-unreadable: ${initial.reason}`,
      )
      return { rootId, threshold, skipped: 'archive-unreadable' }
    }

    let controller
    try {
      controller = typeof AbortController === 'function' ? new AbortController() : undefined
    } catch {
      controller = undefined
    }
    if (controller !== undefined) controllers.add(controller)

    let rows
    try {
      rows = await scanDescendants(subagents, rootId, controller?.signal)
    } catch (error) {
      if (disposed || controller?.signal?.aborted === true) {
        return { rootId, threshold, skipped: 'disposed' }
      }
      logRateLimited(
        `scan:${rootId}:${errorText(error)}`,
        'warn',
        `SUBAGENT-AUTO-CLEANUP — root=${rootId} scan-failed: ${errorText(error)}`,
      )
      return { rootId, threshold, skipped: 'scan-failed' }
    } finally {
      if (controller !== undefined) controllers.delete(controller)
    }
    if (disposed || controller?.signal?.aborted === true) return { rootId, threshold, skipped: 'disposed' }

    // External activations have no local Session and are never auto-archived.
    // `partitionDescendants()` drops archived rows and running agents and sorts
    // the rest deepest-first; only when that count reaches the threshold does
    // anything get touched.
    const candidates = rows.filter(row => !isExternalRow(row))
    const { eligible: finished, running } = partitionDescendants(candidates, initial.ids, agents)
    const counted = finished.length
    if (counted < threshold) {
      return { rootId, threshold, eligible: counted, skipped: 'below-threshold', skippedRunning: running.length }
    }

    let skippedRunning = running.length
    let skippedArchived = 0
    const result = await archiveRows(workspaces, finished, {
      signal: controller?.signal,
      shouldSkip: (row) => {
        if (disposed) return 'disposed'
        if (runningOf(agents, row.id)) return 'running'
        const fresh = readArchivedIdsStrict(workspaces)
        if (!fresh.ok) {
          logRateLimited(
            `archive-set:${fresh.reason}`,
            'warn',
            `SUBAGENT-AUTO-CLEANUP — root=${rootId} archive-set-unreadable: ${fresh.reason}`,
          )
          return 'archive-unreadable'
        }
        if (fresh.ids.has(row.id)) return 'archived'
        return undefined
      },
    })

    for (const entry of result.skipped) {
      if (entry.reason === 'running') skippedRunning += 1
      else if (entry.reason === 'archived') skippedArchived += 1
    }
    for (const entry of result.failed) {
      logRateLimited(
        `archive-fail:${rootId}:${entry.row.id}:${entry.reason}`,
        'warn',
        `SUBAGENT-AUTO-CLEANUP — root=${rootId} id=${entry.row.id} archive-failed: ${entry.reason}`,
      )
    }
    const archivedCount = result.cleaned.length
    const failedCount = result.failed.length
    if (archivedCount > 0 || failedCount > 0) {
      log(
        'info',
        `SUBAGENT-AUTO-CLEANUP — root=${rootId} threshold=${threshold} eligible=${counted} archived=${archivedCount} failed=${failedCount} skippedRunning=${skippedRunning}`,
      )
    }
    return {
      rootId,
      threshold,
      eligible: counted,
      archived: archivedCount,
      failed: failedCount,
      skippedRunning,
      skippedArchived,
      archivedIds: result.cleaned.map(row => row.id),
      failedIds: result.failed.map(entry => ({ id: entry.row.id, reason: entry.reason })),
    }
  }

  function runRoot(rootId) {
    if (disposed) return Promise.resolve({ rootId, skipped: 'disposed' })
    if (typeof rootId !== 'string' || rootId === '') return Promise.resolve({ rootId, skipped: 'invalid' })
    const active = inFlight.get(rootId)
    if (active !== undefined) {
      queued.add(rootId)
      return active
    }
    const promise = executeRoot(rootId)
      .catch((error) => {
        reportInternal('runRoot', error)
        return { rootId, skipped: 'error' }
      })
      .finally(() => {
        if (inFlight.get(rootId) === promise) inFlight.delete(rootId)
        if (queued.delete(rootId) && !disposed) scheduleRoot(rootId, 0)
      })
    inFlight.set(rootId, promise)
    return promise
  }

  function runRootNow(rootId) {
    clearPending(rootId)
    return runRoot(rootId)
  }

  function observeStart(info) {
    if (disposed) return
    try {
      const childId = typeof info?.id === 'string' && info.id !== '' ? info.id : undefined
      if (childId === undefined) return
      let rootId
      const child = safeGetAgent(agents, childId)
      if (child !== undefined) rootId = safeRootId(subagents, child)
      if (rootId === undefined || rootId === childId) {
        const parentId = typeof info?.parentSessionId === 'string' && info.parentSessionId !== ''
          ? info.parentSessionId
          : undefined
        if (parentId !== undefined) {
          rootId = childToRoot.get(parentId)
          if (rootId === undefined) {
            const parent = safeGetAgent(agents, parentId)
            if (parent !== undefined) rootId = safeRootId(subagents, parent)
          }
        }
      }
      if (rootId !== undefined && rootId !== childId) {
        rememberChildRoot(childId, rootId)
        rememberRoot(rootId)
      }
    } catch (error) {
      reportInternal('subagent/start', error)
    }
  }

  function observeEnd(info) {
    if (disposed) return
    try {
      const childId = typeof info?.id === 'string' && info.id !== '' ? info.id : undefined
      let rootId = childId !== undefined ? childToRoot.get(childId) : undefined
      if (childId !== undefined) childToRoot.delete(childId)
      if (rootId === undefined) {
        // Fallbacks: a mapped parent (grandchild lifecycle), or the payload's
        // `parentSessionId` (the direct creator, which may be a child itself).
        const parentId = typeof info?.parentSessionId === 'string' && info.parentSessionId !== ''
          ? info.parentSessionId
          : undefined
        if (parentId !== undefined) {
          rootId = childToRoot.get(parentId)
          if (rootId === undefined) {
            const parent = safeGetAgent(agents, parentId)
            if (parent !== undefined) rootId = safeRootId(subagents, parent)
          }
        }
      }
      if (rootId !== undefined) {
        rememberRoot(rootId)
        scheduleRoot(rootId, debounceMs)
      } else {
        // Unknown tree (e.g. plugin loaded after the start event): sweep every
        // live root. Each root still has its own threshold count.
        sweepLiveRoots(debounceMs)
      }
    } catch (error) {
      reportInternal('subagent/end', error)
    }
  }

  function observeAgentCreated(payload) {
    if (disposed) return
    try {
      const agent = payload?.agent ?? payload
      if (agent === null || typeof agent !== 'object' || typeof agent.id !== 'string' || agent.id === '') return
      if (isDelegatedChild(agent)) {
        const rootId = safeRootId(subagents, agent)
        if (rootId !== undefined && rootId !== agent.id) {
          rememberChildRoot(agent.id, rootId)
          rememberRoot(rootId)
        }
        return
      }
      if (!isRootAgent(subagents, agent)) return
      rememberRoot(agent.id)
      scheduleRoot(agent.id, 0)
    } catch (error) {
      reportInternal('agent/created', error)
    }
  }

  function notifyConfigChanged() {
    if (disposed) return
    try {
      for (const rootId of [...pending.keys()]) clearPending(rootId)
      sweepLiveRoots(0)
    } catch (error) {
      reportInternal('notifyConfigChanged', error)
    }
  }

  /**
   * Test / diagnostics helper: fire pending debounced checks immediately and
   * wait until no in-flight check (or queued rerun) remains.
   */
  async function flush() {
    for (let round = 0; round < 100; round += 1) {
      for (const rootId of [...pending.keys()]) {
        clearPending(rootId)
        void runRoot(rootId)
      }
      const active = [...inFlight.values()]
      if (active.length === 0) {
        if (pending.size === 0) return
        continue
      }
      await Promise.allSettled(active)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const rootId of [...pending.keys()]) clearPending(rootId)
    queued.clear()
    if (intervalTimer !== undefined) {
      try {
        clearInterval(intervalTimer)
      } catch {
        // ignore
      }
      intervalTimer = undefined
    }
    for (const controller of [...controllers]) {
      try {
        controller.abort()
      } catch {
        // ignore
      }
      controllers.delete(controller)
    }
    childToRoot.clear()
    knownRoots.clear()
  }

  if (intervalMs > 0) {
    try {
      intervalTimer = setInterval(() => {
        sweepLiveRoots(debounceMs)
      }, intervalMs)
      if (intervalTimer !== null && typeof intervalTimer === 'object' && typeof intervalTimer.unref === 'function') {
        intervalTimer.unref()
      }
    } catch (error) {
      intervalTimer = undefined
      reportInternal('setInterval', error)
    }
  }
  if (options.initialSweep !== false) sweepLiveRoots(0)

  return {
    observeStart,
    observeEnd,
    observeAgentCreated,
    notifyConfigChanged,
    sweepLiveRoots,
    scheduleRoot,
    runRootNow,
    flush,
    dispose,
    get disposed() {
      return disposed
    },
  }
}

/**
 * Register the cleanup tool once the services it needs are available.
 *
 * The host plugin deliberately has no hard service dependencies: it must load
 * even when a profile mounts it before the tool/subagent services. `ctx.inject`
 * gives us a child context that exists only while all four host services —
 * `tools`, `subagents`, `workspaceRegistry`, `agents` — do, so the registration
 * is torn down and rebuilt with the services instead of pinning a dead
 * reference. `workspaceRegistry` is the host Cordis service name; `workspaces`
 * is only the browser-side client controller name and must not be injected
 * here (requesting it keeps the callback from ever firing, so the tool is
 * silently never registered).
 */
export function registerSubagentCleanup(ctx, warn = () => {}, options = {}) {
  if (typeof ctx?.inject !== 'function') {
    warn('SUBAGENT-CLEANUP-SKIPPED reason=no-inject — ctx.inject() is unavailable; cleanup_subagents was not registered')
    return undefined
  }
  const readThreshold = typeof options?.readThreshold === 'function'
    ? options.readThreshold
    : () => AUTO_CLEANUP_DEFAULT_THRESHOLD
  // The tool registration and the auto-cleanup watcher are rebuilt together
  // whenever the injected services come and go. The handle stays valid for the
  // plugin lifetime and forwards config changes to the current watcher (a
  // missing watcher simply makes the notification a no-op).
  const runtime = { watcher: undefined }
  const handle = {
    notifyConfigChanged() {
      try {
        runtime.watcher?.notifyConfigChanged?.()
      } catch {
        // Best-effort notification: never surface an error to the loader.
      }
    },
  }
  try {
    ctx.inject(['tools', 'subagents', 'workspaceRegistry', 'agents'], (child) => {
      try {
        runtime.watcher?.dispose?.()
      } catch {
        // ignore
      }
      runtime.watcher = undefined
      const tools = child?.tools
      if (typeof tools?.register !== 'function') {
        warn('SUBAGENT-CLEANUP-SKIPPED reason=no-tools — tools.register() is unavailable')
        return
      }
      try {
        const tool = createSubagentCleanupTool({
          subagents: child.subagents,
          // `workspaces` is the tool factory's internal compatibility name;
          // the value comes from the host's `workspaceRegistry` service.
          workspaces: child.workspaceRegistry,
          agents: child.agents,
        })
        const dispose = tools.register(tool)
        if (typeof child.effect === 'function' && typeof dispose === 'function') {
          child.effect(() => dispose, 'dsh-multitask: cleanup_subagents')
        }
        child.logger?.info?.('dsh-multitask: SUBAGENT-CLEANUP-ENGAGED — registered cleanup_subagents')
        // Auto-cleanup watcher: needs event subscription (`child.on`) and scope
        // lifecycle cleanup (`child.effect`). Minimal fake contexts without
        // both keep the manual tool working and skip the watcher quietly.
        if (typeof child.on === 'function' && typeof child.effect === 'function') {
          try {
            const logger = child.logger ?? ctx.logger
            const watcher = createSubagentAutoCleanup({
              subagents: child.subagents,
              workspaces: child.workspaceRegistry,
              agents: child.agents,
              logger,
            }, {
              readThreshold,
              logger,
              debounceMs: options?.debounceMs,
              intervalMs: options?.intervalMs,
              initialSweep: options?.initialSweep,
            })
            const offs = []
            const subscribe = (event, handler) => {
              const off = child.on(event, handler, { global: true })
              if (typeof off === 'function') offs.push(off)
            }
            subscribe('subagent/start', (info) => watcher.observeStart(info))
            subscribe('subagent/end', (info) => watcher.observeEnd(info))
            subscribe('agent/created', (payload) => watcher.observeAgentCreated(payload))
            child.effect(() => () => {
              for (const off of offs) {
                try {
                  off()
                } catch {
                  // ignore
                }
              }
              try {
                watcher.dispose()
              } catch {
                // ignore
              }
              if (runtime.watcher === watcher) runtime.watcher = undefined
            }, 'dsh-multitask: subagent auto cleanup')
            runtime.watcher = watcher
            child.logger?.info?.(
              'dsh-multitask: SUBAGENT-AUTO-CLEANUP-ENGAGED — global listeners on subagent/start, subagent/end, agent/created',
            )
          } catch (error) {
            warn(`SUBAGENT-AUTO-CLEANUP-SKIPPED reason=watcher-failed — ${errorText(error)}`)
          }
        }
      } catch (error) {
        warn(`SUBAGENT-CLEANUP-SKIPPED reason=register-failed — ${errorText(error)}`)
      }
    })
  } catch (error) {
    warn(`SUBAGENT-CLEANUP-SKIPPED reason=inject-failed — ${errorText(error)}`)
  }
  return handle
}
