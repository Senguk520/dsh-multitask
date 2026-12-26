/**
 * Focused tests for the host-side archive filter on the native `subagentCatalog`
 * projection (`lib/subagent-catalog-filter.js`).
 *
 * These exercise the production install path (`installSubagentCatalogArchiveFilter`)
 * without booting Cordis: a fake `ctx.inject` hands the callback a fake child
 * context whose `sessionProjections.registrations` exposes a fake
 * `subagentCatalog` registration. They pin down:
 *   - the pure filter (archived entries removed, order kept, identity on no-op);
 *   - the wrapper's marker and single-wrap guarantee;
 *   - lifecycle restore only when `wire.view` is still our wrapper;
 *   - the bounded retry for a registration that appears late / never appears;
 *   - graceful degradation when the private seam is missing or not writable;
 *   - containment inside the wrapper (no error escapes from it).
 */

import {
  ARCHIVE_FILTER_MARKER,
  SUBAGENT_CATALOG_KEY,
  filterArchivedCatalogEntries,
  installSubagentCatalogArchiveFilter,
} from '../../lib/subagent-catalog-filter.js'

const results = []

function assert(condition, message) {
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

function entry(id, extra = {}) {
  return { id, createdAt: 0, mode: 'continuable', label: id, name: id, activity: 'idle', ...extra }
}

function fakeCtx(child) {
  const records = { deps: [], callbacks: [] }
  const ctx = {
    inject(deps, callback) {
      records.deps.push([...deps])
      records.callbacks.push(callback)
      callback(child)
    },
  }
  return { ctx, records }
}

/**
 * Build a fake injected child context plus the fake registration it exposes.
 *
 * @param {object} [options]
 * @param {Function} [options.view] The native view function.
 * @param {object} [options.wire] Use this wire object as-is (e.g. one with a non-writable `view`).
 * @param {boolean} [options.register=false] Whether `subagentCatalog` is in the map up front.
 * @param {string} [options.registrations] 'missing' | 'no-get' | 'throws' to simulate a changed private seam.
 * @param {boolean} [options.workspace=false] `false` removes workspaceRegistry entirely.
 * @param {boolean} [options.getterThrows] `archivedSessionIds` getter throws.
 * @param {boolean} [options.logger=true] Include a logger.
 * @param {boolean} [options.effect=true] Include an effect registrar.
 */
function makeChild(options = {}) {
  const warnings = []
  const infos = []
  const effectLabels = []
  const disposers = []
  const state = {
    archived: options.archived ?? ['child-b'],
    archivedGets: 0,
  }
  const wire = options.wire ?? { view: options.view, viewSchema: { parse: (value) => value } }
  const registrationsMap = new Map()
  if (options.register !== false) {
    registrationsMap.set(SUBAGENT_CATALOG_KEY, { def: { key: SUBAGENT_CATALOG_KEY, wire } })
  }

  const child = {}
  if (options.logger !== false) {
    child.logger = {
      info(message) {
        infos.push(message)
      },
      warn(message) {
        warnings.push(message)
      },
    }
  }
  if (options.effect !== false) {
    child.effect = (fn, label) => {
      effectLabels.push(label)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    }
  }
  if (options.registrations === 'missing') {
    // No sessionProjections at all.
  } else if (options.registrations === 'no-get') {
    child.sessionProjections = { registrations: {} }
  } else if (options.registrations === 'throws') {
    child.sessionProjections = {
      registrations: {
        get() {
          throw new Error('seam exploded')
        },
      },
    }
  } else {
    child.sessionProjections = { registrations: registrationsMap }
  }
  if (options.workspace !== false) {
    Object.defineProperty(child, 'workspaceRegistry', {
      configurable: true,
      get() {
        if (options.getterThrows === true) throw new Error('workspace state not ready')
        return {
          get archivedSessionIds() {
            state.archivedGets += 1
            return state.archived
          },
        }
      },
    })
  }
  return { child, state, warnings, infos, effectLabels, disposers, wire, registrationsMap }
}

function install(child, options = {}, sink = []) {
  const { ctx, records } = fakeCtx(child)
  const handle = installSubagentCatalogArchiveFilter(ctx, (message) => sink.push(message), options)
  return { handle, records, ctx, sink }
}

const noTimer = {
  setTimeout() {
    throw new Error('a timer must not be scheduled while the registration is available')
  },
  clearTimeout() {},
}

// ─────────────────────────────────────────────────────────────────────────────

await test('filter: archived ids are removed, unarchived/running entries stay, order is kept', async () => {
  const entries = [
    entry('child-a', { activity: 'running' }),
    entry('child-b'),
    entry('child-c', { mode: 'external' }),
    entry('child-d', { activity: 'idle' }),
  ]
  const out = filterArchivedCatalogEntries(entries, ['child-b', 'child-d', 'not-present'])
  assert(out !== entries, 'a filtered result must be a new array')
  assert(out.map((row) => row.id).join(',') === 'child-a,child-c', `unexpected order: ${out.map((row) => row.id).join(',')}`)
  assert(out[0] === entries[0] && out[1] === entries[2], 'kept entries should keep their identity')
  assert(entries.length === 4, 'the source array must stay untouched')

  // Entries without an id, or falsy entries, are never dropped.
  const odd = filterArchivedCatalogEntries([{ id: null }, { id: 'child-a' }, {}, null], ['child-a'])
  assert(odd.length === 3, `odd entries: ${odd.length}`)
})

await test('filter: no archive / no match keeps the same array; arrays and Sets are both accepted', async () => {
  const entries = [entry('child-a'), entry('child-b'), entry('child-c')]
  assert(filterArchivedCatalogEntries(entries, []) === entries, 'empty array must keep identity')
  assert(filterArchivedCatalogEntries(entries, new Set()) === entries, 'empty Set must keep identity')
  assert(filterArchivedCatalogEntries(entries, ['child-z']) === entries, 'no match must keep identity')
  assert(filterArchivedCatalogEntries(entries, undefined) === entries, 'undefined archive collection must keep identity')
  assert(filterArchivedCatalogEntries(null, ['child-a']) === null, 'non-array view result passes through')
  assert(filterArchivedCatalogEntries('not-an-array', ['child-a']) === 'not-an-array')

  const viaSet = filterArchivedCatalogEntries(entries, new Set(['child-a', 'child-c']))
  assert(viaSet !== entries && viaSet.map((row) => row.id).join(',') === 'child-b')

  const viaArray = filterArchivedCatalogEntries(entries, ['child-b'])
  assert(viaArray.map((row) => row.id).join(',') === 'child-a,child-c')
})

await test('wrapper: the archived getter is read live, so archive and unarchive reflect immediately', async () => {
  const entries = [entry('child-a'), entry('child-b'), entry('child-c')]
  const archived = ['child-b']
  const h = makeChild({ view: () => entries, archived })
  const { records } = install(h.child, {})
  assert(records.deps.length === 1)
  const wrapped = h.wire.view

  assert(wrapped('state') !== entries, 'archived child-b should be filtered out')
  assert(wrapped('state').map((row) => row.id).join(',') === 'child-a,child-c')

  archived.push('child-a')
  assert(wrapped('state').map((row) => row.id).join(',') === 'child-c', 'a second archived id should apply immediately')

  archived.length = 0
  assert(wrapped('state') === entries, 'clearing the archive set must restore the original array identity')
  assert(h.state.archivedGets >= 4, 'the getter should be read on every wrapped view call')
})

await test('install: deps are [sessionProjections, workspaceRegistry], wire.view carries the marker, only one wrapper', async () => {
  const entries = [entry('child-a'), entry('child-b'), entry('child-c', { activity: 'running' })]
  const calls = []
  const owner = { name: 'owner' }
  const originalView = function (state, extra) {
    calls.push({ self: this, state, extra })
    return entries
  }
  const h = makeChild({ view: originalView, archived: ['child-b'] })
  const sink = []
  const { handle, records, ctx } = install(h.child, noTimer, sink)

  assert(records.deps.length === 1, 'ctx.inject should be called once')
  assert(
    records.deps[0].length === 2 && records.deps[0][0] === 'sessionProjections' && records.deps[0][1] === 'workspaceRegistry',
    `unexpected inject deps: ${JSON.stringify(records.deps[0])}`,
  )
  assert(handle.installed === true, 'handle.installed should report the wrapper')
  assert(h.wire.view !== originalView, 'wire.view should be wrapped')
  assert(h.wire.view[ARCHIVE_FILTER_MARKER] === true, 'wrapper marker missing')
  assert(sink.length === 0, `unexpected warnings: ${sink.join(' | ')}`)
  assert(h.infos.some((message) => message.includes('SUBAGENT-CATALOG-FILTER-ENGAGED')), 'engagement log missing')
  assert(
    h.effectLabels.includes('dsh-multitask: subagentCatalog archive filter'),
    `cleanup effect not registered: ${JSON.stringify(h.effectLabels)}`,
  )

  const firstWrapped = h.wire.view
  const result = firstWrapped.call(owner, 'state-1', 42)
  assert(result !== entries, 'archived entry should produce a new array')
  assert(result.map((row) => row.id).join(',') === 'child-a,child-c', 'filtered ids wrong')
  assert(calls.length === 1, 'native view should be called once')
  assert(calls[0].self === owner && calls[0].state === 'state-1' && calls[0].extra === 42, 'this/args not preserved')
  assert(entries.length === 3, 'the native array must stay untouched')

  // A second install sees the marker and must not stack another wrapper.
  const second = install(h.child, noTimer, sink)
  assert(second.handle.installed === true, 'second install should recognise the existing wrapper')
  assert(h.wire.view === firstWrapped, 'second install must not wrap the marked view again')
  assert(second.records.deps.length === 1, 'second install should still inject once')
  assert(sink.length === 0, `second install should stay quiet: ${sink.join(' | ')}`)
  assert(firstWrapped.call(owner, 'state-2', 7).map((row) => row.id).join(',') === 'child-a,child-c')

  // And a direct re-install through the same ctx path also stays a no-op.
  const thirdCtx = fakeCtx(h.child)
  installSubagentCatalogArchiveFilter(thirdCtx.ctx, (message) => sink.push(message))
  assert(h.wire.view === firstWrapped && sink.length === 0)
})

await test('uninstall: restores the original view, reinstall wraps again, a foreign replacement is left alone', async () => {
  const entries = [entry('child-a'), entry('child-b')]
  const originalView = () => entries
  const h = makeChild({ view: originalView, archived: ['child-b'] })

  const first = install(h.child, noTimer, [])
  assert(h.wire.view !== originalView)
  assert(h.disposers.length === 1, 'one cleanup disposer expected')
  h.disposers[0]()
  assert(h.wire.view === originalView, 'dispose should restore the original view')
  assert(h.wire.view[ARCHIVE_FILTER_MARKER] !== true, 'restored view must not keep the marker')
  assert(first.handle.installed === true, 'handle records that a wrapper had been installed')

  // Reinstall after unload wraps the restored view again.
  const second = install(h.child, noTimer, [])
  assert(h.wire.view !== originalView, 'reinstall should wrap again')
  assert(h.wire.view[ARCHIVE_FILTER_MARKER] === true)
  assert(h.wire.view('state').map((row) => row.id).join(',') === 'child-a')
  assert(h.disposers.length === 2, 'second cleanup disposer expected')
  assert(second.handle.installed === true)

  // If something replaced wire.view after us, dispose must not clobber it.
  const replacement = function replacementView() {
    return entries
  }
  h.wire.view = replacement
  h.disposers[1]()
  assert(h.wire.view === replacement, 'dispose must only restore when wire.view is still our wrapper')
})

await test('retry: a registration that appears later is wrapped; unload clears the pending timer', async () => {
  const entries = [entry('child-a'), entry('child-b')]
  const originalView = () => entries
  const h = makeChild({ register: false, view: originalView, archived: ['child-b'] })
  const pending = []
  const cleared = []
  const sink = []
  const { handle, ctx } = install(h.child, {
    retryMs: 7,
    maxAttempts: 3,
    setTimeout: (fn, ms) => {
      const timer = {
        fn,
        ms,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true
        },
      }
      pending.push(timer)
      return timer
    },
    clearTimeout: (timer) => {
      cleared.push(timer)
    },
  }, sink)

  assert(pending.length === 1, `first attempt should schedule exactly one retry, got ${pending.length}`)
  assert(pending[0].ms === 7, `retryMs should be forwarded, got ${pending[0].ms}`)
  assert(pending[0].unrefCalled === true, 'the retry timer should be unref()d')
  assert(handle.installed === false, 'nothing installed yet')
  assert(h.wire.view === originalView, 'view untouched while the registration is absent')
  assert(sink.length === 0, 'no warning while retries remain')

  // The native subagentCatalog registration appears late.
  h.registrationsMap.set(SUBAGENT_CATALOG_KEY, { def: { key: SUBAGENT_CATALOG_KEY, wire: h.wire } })
  pending[0].fn()
  assert(h.wire.view !== originalView, 'late registration should be wrapped on the retry')
  assert(h.wire.view[ARCHIVE_FILTER_MARKER] === true)
  assert(h.wire.view('state').map((row) => row.id).join(',') === 'child-a')
  assert(handle.installed === true)
  assert(sink.length === 0, `unexpected warnings: ${sink.join(' | ')}`)
  assert(pending.length === 1, 'no further retry after a successful install')

  // Unloading while a retry is pending must clear the timer and ignore a late callback.
  const second = makeChild({ register: false, view: originalView })
  const pending2 = []
  const cleared2 = []
  const sink2 = []
  const secondInstall = install(second.child, {
    retryMs: 7,
    maxAttempts: 3,
    setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      pending2.push(timer)
      return timer
    },
    clearTimeout: (timer) => {
      cleared2.push(timer)
    },
  }, sink2)
  assert(pending2.length === 1)
  second.disposers[0]()
  assert(cleared2.includes(pending2[0]), 'pending timer should be cleared on unload')
  pending2[0].fn()
  assert(second.wire.view === originalView, 'a late retry after unload must not wrap anything')
  assert(secondInstall.handle.installed === false)
  assert(sink2.length === 0, `unexpected warnings after unload: ${sink2.join(' | ')}`)
})

await test('retry: exhaustion warns exactly once and stops scheduling', async () => {
  const h = makeChild({ register: false, view: () => [] })
  const map = h.registrationsMap
  let lookups = 0
  h.child.sessionProjections = {
    registrations: {
      get(key) {
        lookups += 1
        return map.get(key)
      },
    },
  }
  const pending = []
  const sink = []
  const { handle, ctx } = install(h.child, {
    retryMs: 1,
    maxAttempts: 2,
    setTimeout: (fn) => {
      const timer = { fn }
      pending.push(timer)
      return timer
    },
    clearTimeout: () => {},
  }, sink)

  assert(lookups === 1, `initial attempt should look the registration up once, got ${lookups}`)
  assert(pending.length === 1)
  pending[0].fn()
  assert(lookups === 2)
  assert(pending.length === 2)
  pending[1].fn()
  assert(lookups === 3, 'exhaustion should happen on the last retry attempt')
  assert(pending.length === 2, 'no further retry may be scheduled after exhaustion')
  assert(handle.installed === false)
  assert(sink.length === 1, `expected exactly one warning, got ${sink.length}: ${sink.join(' | ')}`)
  assert(sink[0].includes('SUBAGENT-CATALOG-FILTER-SKIPPED'), `warning missing marker: ${sink[0]}`)
  assert(sink[0].includes('reason=registration-unavailable'), `warning missing reason: ${sink[0]}`)
  assert(sink[0].includes('after 2 retry attempt(s)'), `warning missing attempt count: ${sink[0]}`)
  assert(sink[0].includes('missing=registration'), `warning missing detail: ${sink[0]}`)
})

await test('missing private seam degrades with one warning and never throws', async () => {
  // No ctx.inject at all.
  {
    const sink = []
    const returned = installSubagentCatalogArchiveFilter({ logger: { warn() {} } }, (message) => sink.push(message))
    assert(returned === undefined, 'no-inject install returns undefined')
    assert(sink.length === 1, `expected one warning, got ${sink.length}`)
    assert(sink[0].includes('SUBAGENT-CATALOG-FILTER-SKIPPED') && sink[0].includes('reason=no-inject'))
  }

  // No sessionProjections (or registrations object without get).
  for (const variant of ['missing', 'no-get']) {
    const h = makeChild({ registrations: variant, register: false })
    const sink = []
    const { handle } = install(h.child, { maxAttempts: 0, ...noTimer }, sink)
    assert(handle.installed === false)
    assert(sink.length === 1, `${variant}: expected one warning, got ${sink.length}`)
    assert(sink[0].includes('reason=registration-unavailable'), `${variant}: ${sink[0]}`)
    assert(sink[0].includes('missing=registrations'), `${variant}: ${sink[0]}`)
  }

  // A registrations.get that throws is reported, not propagated.
  {
    const h = makeChild({ registrations: 'throws', register: false })
    const sink = []
    const { handle } = install(h.child, { maxAttempts: 0, ...noTimer }, sink)
    assert(handle.installed === false)
    assert(sink.length === 1, `get-throws: expected one warning, got ${sink.length}`)
    assert(sink[0].includes('reason=registration-unavailable') && sink[0].includes('missing=read-failed:seam exploded'))
  }

  // wire.view is not a function: reported, value left untouched.
  {
    const h = makeChild({ view: 42 })
    const sink = []
    const { handle } = install(h.child, { maxAttempts: 0, ...noTimer }, sink)
    assert(handle.installed === false)
    assert(h.wire.view === 42, 'non-function wire.view must be left as-is')
    assert(sink.length === 1 && sink[0].includes('missing=view'), `non-function view: ${sink.join(' | ')}`)
  }

  // wire.view is not writable: wrap-failed warning, original retained.
  {
    const originalView = () => []
    const wire = {}
    Object.defineProperty(wire, 'view', { value: originalView, writable: false, configurable: true })
    const h = makeChild({ wire })
    const sink = []
    const { handle } = install(h.child, { maxAttempts: 0, ...noTimer }, sink)
    assert(handle.installed === false)
    assert(wire.view === originalView, 'read-only view must keep the original')
    assert(sink.length === 1, `read-only: expected one warning, got ${sink.length}: ${sink.join(' | ')}`)
    assert(sink[0].includes('SUBAGENT-CATALOG-FILTER-SKIPPED') && sink[0].includes('reason=wrap-failed'))
  }

  // ctx.inject itself throws: reported, no exception escapes.
  {
    const sink = []
    const ctx = {
      inject() {
        throw new Error('inject exploded')
      },
    }
    installSubagentCatalogArchiveFilter(ctx, (message) => sink.push(message))
    assert(sink.length === 1, `inject-throws: expected one warning, got ${sink.length}`)
    assert(sink[0].includes('SUBAGENT-CATALOG-FILTER-SKIPPED') && sink[0].includes('reason=inject-failed'))
  }
})

await test('wrapper containment: throwing view, throwing getter, non-array view and minimal child', async () => {
  // A throwing native view is contained: the wrapper adds no failure of its own.
  {
    const originalView = () => {
      throw new Error('native view exploded')
    }
    const h = makeChild({ view: originalView, archived: ['child-b'] })
    const { handle } = install(h.child, noTimer, [])
    assert(handle.installed === true)
    assert(h.wire.view !== originalView, 'throwing view should still be wrapped')
    let threw = false
    let result
    try {
      result = h.wire.view('state')
    } catch {
      threw = true
    }
    assert(!threw, 'the wrapped view must not throw')
    assert(result === undefined, 'a throwing native view yields undefined')
  }

  // A non-array native result passes through unchanged.
  {
    const value = { kind: 'not-an-array' }
    const h = makeChild({ view: () => value, archived: ['child-b'] })
    const { handle } = install(h.child, noTimer, [])
    assert(handle.installed === true)
    assert(h.wire.view('state') === value, 'non-array value must pass through')
  }

  // The archived getter throws (workspace state not loaded yet): native list shown.
  {
    const entries = [entry('child-a'), entry('child-b')]
    const h = makeChild({ view: () => entries, getterThrows: true })
    const { handle } = install(h.child, noTimer, [])
    assert(handle.installed === true)
    assert(h.wire.view('state') === entries, 'getter failure must return the native array unchanged')
  }

  // No workspaceRegistry at all: native list shown.
  {
    const entries = [entry('child-a'), entry('child-b')]
    const h = makeChild({ view: () => entries, workspace: false })
    const { handle } = install(h.child, noTimer, [])
    assert(handle.installed === true)
    assert(h.wire.view('state') === entries, 'missing registry must return the native array unchanged')
  }

  // Minimal fake child without logger or effect: still wraps, stays quiet.
  {
    const entries = [entry('child-a'), entry('child-b')]
    const h = makeChild({ view: () => entries, archived: ['child-b'], logger: false, effect: false })
    const sink = []
    const { handle } = install(h.child, noTimer, sink)
    assert(handle.installed === true, 'install should still succeed without logger/effect')
    assert(h.wire.view('state').map((row) => row.id).join(',') === 'child-a', 'filtered result wrong')
    assert(sink.length === 0, `minimal child should stay quiet: ${sink.join(' | ')}`)
    assert(h.effectLabels.length === 0, 'no effect labels without child.effect')
  }
})

// ─────────────────────────────────────────────────────────────────────────────

const passed = results.filter((row) => row.ok).length
const failed = results.length - passed
console.log(`\nsubagent-catalog-filter: ${passed}/${results.length} passed`)
if (failed > 0) process.exitCode = 1
