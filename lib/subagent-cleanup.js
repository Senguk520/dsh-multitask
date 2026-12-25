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
 */

export const TOOL_NAME = 'cleanup_subagents'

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

      const eligible = []
      const already = []
      const running = []
      for (const row of selected) {
        const id = rowSessionId(row)
        if (id === undefined) continue
        if (archivedBefore.has(id)) {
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

      const cleaned = []
      if (!dryRun) {
        for (const row of eligible) {
          if (exec?.signal?.aborted === true) {
            failed.push({
              name: rowName(row),
              sessionId: row.id,
              reason: 'not archived: the cleanup call was aborted',
            })
            continue
          }
          try {
            await workspaces.archiveSession(row.id, { stopActivity: false })
            cleaned.push(row)
          } catch (error) {
            failed.push({ name: rowName(row), sessionId: row.id, reason: errorText(error) })
          }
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
export function registerSubagentCleanup(ctx, warn = () => {}) {
  if (typeof ctx?.inject !== 'function') {
    warn('SUBAGENT-CLEANUP-SKIPPED reason=no-inject — ctx.inject() is unavailable; cleanup_subagents was not registered')
    return
  }
  try {
    ctx.inject(['tools', 'subagents', 'workspaceRegistry', 'agents'], (child) => {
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
      } catch (error) {
        warn(`SUBAGENT-CLEANUP-SKIPPED reason=register-failed — ${errorText(error)}`)
      }
    })
  } catch (error) {
    warn(`SUBAGENT-CLEANUP-SKIPPED reason=inject-failed — ${errorText(error)}`)
  }
}
