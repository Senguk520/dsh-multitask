/**
 * dsh-multitask — hide archived subagents from the native `subagentCatalog`
 * projection (host side).
 *
 * Why this exists:
 *   DSH's native "N subagents" header dropdown and the breadcrumb switcher
 *   read the client-visible `subagentCatalog` projection, which is built from
 *   the parent session's `subagent/catalog` events. Archiving a child
 *   (`workspaceRegistry.archiveSession`, what `cleanup_subagents` does) removes
 *   it from the session lists, but that projection keeps listing the child
 *   forever. After a cleanup the top bar therefore still showed every cleaned
 *   child.
 *
 * What it does:
 *   Once both `sessionProjections` and `workspaceRegistry` exist, wrap the
 *   registered `subagentCatalog` projection's `wire.view` so each view call
 *   removes entries whose `id` is in `workspaceRegistry.archivedSessionIds`.
 *   The wrapper:
 *     - keeps the original array identity when nothing matches (no needless
 *       projection change notifications);
 *     - returns a new array in the original order when it removed at least one
 *       entry;
 *     - never reads or rewrites the underlying catalog state, so un-archiving
 *       makes the entry visible again and no transcript data is touched;
 *     - carries the `dshMultitaskArchiveFilter: true` marker so a second
 *       install does not wrap it twice;
 *     - restores the original `wire.view` when the plugin's child context is
 *       disposed (only when `wire.view` is still our wrapper).
 *
 * This is a PRIVATE seam: `SessionProjectionRegistry.registrations` is a
 * TypeScript-private field of `@deepseek-ai/dsh-session-projection`. If a host
 * upgrade renames/removes it or changes `wire.view`, the install degrades to a
 * warning (`SUBAGENT-CATALOG-FILTER-SKIPPED`) and native behaviour (every
 * archived entry stays visible) continues. Choosing not to hide is the safe
 * failure direction: no data is lost and nothing else breaks.
 *
 * Known limits (see README / docs/DESIGN.md):
 *   - The wrapper is installed on the registration that exists at install
 *     time. If the `subagents` service restarts and re-registers the
 *     projection, reload the plugin to wrap the new registration.
 *   - Everything that reads the projection through `sessionProjections`
 *     (`snapshot`, `viewCheckpoint`, `restore`, the drive path) sees the
 *     filtered list — that includes the header dropdown/count, the breadcrumb
 *     switcher, and the model-facing `list_agents` / `listDescendants` paths.
 *     The subagent name reservation path reads the raw state directly, so
 *     names stay reserved for archived children.
 */

/** Projection key that lists a parent session's direct subagents. */
export const SUBAGENT_CATALOG_KEY = 'subagentCatalog'

/** Property stamped on the wrapper this module installs (stable test marker). */
export const ARCHIVE_FILTER_MARKER = 'dshMultitaskArchiveFilter'

/** Services the install waits for; both are host Cordis service names. */
export const ARCHIVE_FILTER_SERVICES = Object.freeze(['sessionProjections', 'workspaceRegistry'])

/** Default retry cadence while the native subagentCatalog registration is absent. */
export const DEFAULT_RETRY_MS = 500
/** Default number of retries after the initial attempt. */
export const DEFAULT_MAX_ATTEMPTS = 20

const errorText = (error) => (error instanceof Error ? error.message : String(error))
/** Shared empty set for the common "nothing archived" case; never mutated. */
const NO_ARCHIVED_IDS = new Set()

/**
 * Convert `archivedSessionIds` into a Set of ids, or `undefined` when the
 * value is not a collection this filter understands (arrays and Sets are the
 * shapes the host and the tests use).
 *
 * @param archivedIds - `unknown`; expected to be an array or a Set of ids.
 * @returns {Set<unknown> | undefined}
 */
function toArchivedIdSet(archivedIds) {
  if (archivedIds instanceof Set) return archivedIds
  if (Array.isArray(archivedIds)) return archivedIds.length === 0 ? NO_ARCHIVED_IDS : new Set(archivedIds)
  return undefined
}

/**
 * Pure filter: drop catalog entries whose `id` is archived.
 *
 * Keeps the array identity when nothing is removed (so the projection layer
 * sees `Object.is(prev, next)` and publishes no change); otherwise returns a
 * new array in the original order. Non-array input and unsupported archive
 * collections are returned unchanged.
 *
 * @param entries - The view's return value; filtered only when it is an array.
 * @param archivedIds - Array or Set of archived session ids.
 * @returns The original value or a filtered copy.
 */
export function filterArchivedCatalogEntries(entries, archivedIds) {
  if (!Array.isArray(entries)) return entries
  const archived = toArchivedIdSet(archivedIds)
  if (archived === undefined || archived.size === 0) return entries
  let removed = false
  const kept = []
  for (const entry of entries) {
    if (entry !== null && typeof entry === 'object' && archived.has(entry.id)) {
      removed = true
      continue
    }
    kept.push(entry)
  }
  return removed ? kept : entries
}

/**
 * Wrap the registered `subagentCatalog` projection's `wire.view` for one
 * injected child context. All failures are contained and reported through
 * `report`; this function never throws to the host.
 *
 * @param child - The injected child context (`sessionProjections` + `workspaceRegistry`).
 * @param env - Internal install environment.
 */
function attachCatalogFilter(child, env) {
  const { report, status, retryMs, maxAttempts, schedule, cancel } = env

  /** @type {unknown} */
  let timer
  let disposed = false
  let attempts = 0
  let stopped = false
  /** @type {{ wire: { view: unknown }, originalView: Function, wrapped: Function } | undefined} */
  let installed

  const stopTimer = () => {
    if (timer === undefined) return
    const pending = timer
    timer = undefined
    try {
      cancel(pending)
    } catch {
      // The timer may already have fired; nothing to cancel.
    }
  }

  const restore = () => {
    disposed = true
    stopTimer()
    if (installed === undefined) return
    const { wire, originalView, wrapped } = installed
    installed = undefined
    try {
      // Only undo our own wrapper. If a host upgrade or another plugin replaced
      // wire.view after us, leave the newer view untouched.
      if (wire.view === wrapped) wire.view = originalView
    } catch {
      // The registration changed shape under us; leave it as it is.
    }
  }

  // Register the lifecycle cleanup first so an unload during the retry loop
  // stops the timer and restores a wrapper installed later by the timer.
  if (typeof child?.effect === 'function') {
    try {
      child.effect(() => restore, 'dsh-multitask: subagentCatalog archive filter')
    } catch (error) {
      // A fake/minimal context in tests may not wire effect(); the real host
      // does. Continue without a disposer rather than skipping the feature.
      report(`SUBAGENT-CATALOG-FILTER-NO-EFFECT reason=effect-failed — ${errorText(error)}`)
    }
  }

  const scheduleRetry = (detail) => {
    if (disposed || stopped) return
    if (attempts >= maxAttempts) {
      stopped = true
      report(
        `SUBAGENT-CATALOG-FILTER-SKIPPED reason=registration-unavailable — ${SUBAGENT_CATALOG_KEY} wire.view did not appear after ${attempts} retry attempt(s) (${detail}); archived subagents stay visible`,
      )
      return
    }
    attempts += 1
    let handle
    try {
      handle = schedule(attempt, retryMs)
    } catch (error) {
      stopped = true
      report(`SUBAGENT-CATALOG-FILTER-SKIPPED reason=timer-failed — ${errorText(error)}`)
      return
    }
    timer = handle
    try {
      if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref()
    } catch {
      // unref is best-effort; a real Node timer tolerates it.
    }
  }

  const attempt = () => {
    timer = undefined
    if (disposed) return

    let wire
    let missing = 'registration'
    try {
      // DSH 0.2.x / 0.3.x: `sessionProjections.registrations` (a Map).
      // DSH 0.4: `sessionProjections.viewCells` (a Map with the same `def.wire` shape).
      const childProjections = child?.sessionProjections
      const registrations = childProjections?.registrations ?? childProjections?.viewCells
      if (registrations === null || registrations === undefined || typeof registrations.get !== 'function') {
        missing = 'registrations'
      } else {
        const registration = registrations.get(SUBAGENT_CATALOG_KEY)
        wire = registration?.def?.wire
        if (wire !== null && wire !== undefined) missing = 'view'
      }
    } catch (error) {
      missing = `read-failed:${errorText(error)}`
    }

    const originalView = wire?.view
    if (typeof originalView !== 'function') {
      scheduleRetry(`missing=${missing}`)
      return
    }
    if (originalView[ARCHIVE_FILTER_MARKER] === true) {
      // Already wrapped by this plugin (another instance of the install). Never
      // stack wrappers; the owner of that wrapper restores it on unload.
      status.installed = true
      return
    }

    const wrapped = function dshMultitaskSubagentCatalogArchiveView(...args) {
      let entries
      try {
        // Preserve the native `this` and arguments. A throwing native view is
        // contained: the wrapper adds no failure of its own.
        entries = originalView.apply(this, args)
      } catch {
        return undefined
      }
      if (!Array.isArray(entries)) return entries
      let archivedIds
      try {
        archivedIds = child?.workspaceRegistry?.archivedSessionIds
      } catch {
        // The registry may not have loaded its state yet; show the native list.
        return entries
      }
      try {
        return filterArchivedCatalogEntries(entries, archivedIds)
      } catch {
        return entries
      }
    }
    try {
      Object.defineProperty(wrapped, ARCHIVE_FILTER_MARKER, { value: true })
    } catch {
      // A fresh function accepts the definition; keep going regardless.
    }
    try {
      wire.view = wrapped
    } catch (error) {
      stopped = true
      report(`SUBAGENT-CATALOG-FILTER-SKIPPED reason=wrap-failed — ${errorText(error)}`)
      return
    }
    if (wire.view !== wrapped) {
      // Non-writable property: the assignment was silently ignored.
      stopped = true
      report('SUBAGENT-CATALOG-FILTER-SKIPPED reason=wrap-failed — wire.view is not writable')
      return
    }
    installed = { wire, originalView, wrapped }
    status.installed = true
    try {
      child?.logger?.info?.(
        'dsh-multitask: SUBAGENT-CATALOG-FILTER-ENGAGED — archived subagents hidden from subagentCatalog',
      )
    } catch {
      // Logging must never break the filter.
    }
  }

  attempt()
}

/**
 * Install the archive filter on the native `subagentCatalog` projection.
 *
 * Everything is best-effort: a missing `ctx.inject`, a missing private
 * `registrations` field, a missing `wire.view`, or a view that cannot be
 * replaced all degrade to a single warning and native behaviour. `warn` is the
 * host's already-prefixed reporter (see lib/index.js), so messages here carry
 * no `dsh-multitask: ` prefix themselves.
 *
 * @param ctx - The host plugin context.
 * @param warn - Reporter for skip/retry diagnostics.
 * @param options - Test injection seam: `retryMs`, `maxAttempts`, `setTimeout`, `clearTimeout`.
 * @returns A handle whose `installed` getter reports whether a wrapper is (or already was) in place.
 */
export function installSubagentCatalogArchiveFilter(ctx, warn = () => {}, options = {}) {
  const report = (message) => {
    try {
      warn(message)
    } catch {
      // A broken reporter must not break the install.
    }
  }

  if (typeof ctx?.inject !== 'function') {
    report('SUBAGENT-CATALOG-FILTER-SKIPPED reason=no-inject — ctx.inject() is unavailable; archived subagents stay visible')
    return undefined
  }

  const retryMs = Number.isFinite(options?.retryMs) && options.retryMs >= 0 ? options.retryMs : DEFAULT_RETRY_MS
  const maxAttempts = Number.isFinite(options?.maxAttempts) && options.maxAttempts >= 0
    ? Math.floor(options.maxAttempts)
    : DEFAULT_MAX_ATTEMPTS
  const schedule = typeof options?.setTimeout === 'function' ? options.setTimeout : setTimeout
  const cancel = typeof options?.clearTimeout === 'function' ? options.clearTimeout : clearTimeout

  const status = { installed: false }
  try {
    ctx.inject([...ARCHIVE_FILTER_SERVICES], (child) => {
      try {
        attachCatalogFilter(child, { report, status, retryMs, maxAttempts, schedule, cancel })
      } catch (error) {
        report(`SUBAGENT-CATALOG-FILTER-SKIPPED reason=attach-failed — ${errorText(error)}`)
      }
    })
  } catch (error) {
    report(`SUBAGENT-CATALOG-FILTER-SKIPPED reason=inject-failed — ${errorText(error)}`)
  }
  return {
    get installed() {
      return status.installed
    },
  }
}
