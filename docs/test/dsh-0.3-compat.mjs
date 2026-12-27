/**
 * DSH 0.3.x compatibility regressions for the multitask guards and provider adapter.
 * Run: node docs/test/dsh-0.3-compat.mjs
 *
 * The harness models the public 0.3 ToolsService surface: getAll(agent) and
 * restrict({ deny }) with names accepted before they are inherited. Original
 * 1.7.4 should fail these tests; the patched tree should pass all of them.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', '..'))
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href)
const results = []

class Bus {
  handlers = new Map()
  on(event, fn) {
    const list = this.handlers.get(event) ?? []
    list.push(fn)
    this.handlers.set(event, list)
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((x) => x !== fn))
  }
  emit(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args)
  }
  async emitAsync(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) await fn(...args)
  }
  waterfall(event, ...args) {
    const list = [...(this.handlers.get(event) ?? [])]
    const dispatch = (index, ...current) => index >= list.length
      ? current.at(-1)()
      : list[index](...current.slice(0, -1), () => dispatch(index + 1, ...current))
    return dispatch(0, ...args)
  }
}

class NewTools {
  constructor(bus, names, { ptc = false, own = {} } = {}) {
    this.bus = bus
    this.names = new Set(names)
    this.ptc = ptc
    this.own = own
    this.denied = new Set()
    this.allowed = undefined
    this.root = undefined
    this.allowRoots = []
    this.restrictCalls = []
    // These are intentionally absent: the old plugin must not succeed by using them.
    this.view = undefined
    this.schemas = undefined
    this.sdkSchemas = undefined
  }
  rawGetAll(agent) {
    if (this.ptc) return [{ name: 'run_code' }]
    const inherited = [...this.names].filter((name) =>
      !this.denied.has(name) && (this.allowed === undefined || this.allowed.has(name)))
    return [...new Set([...inherited, ...(this.own[agent.id] ?? [])])].map((name) => ({ name }))
  }
  rawGet(name, agent) {
    return this.rawGetAll(agent).find((tool) => tool.name === name)
  }
  getAll(agent) {
    return this.root === undefined ? this.rawGetAll(agent) : this.root.getAll(agent)
  }
  setRoot(registry) {
    // Like ToolsService.setRoot: hand the filtered root a live view of raw registrations.
    registry.include({
      get: (name, scope) => this.rawGet(name, scope),
      getAll: (scope) => this.rawGetAll(scope),
    })
    this.root = registry
    this.allowRoots.push(registry)
    this.bus.emit('tools/change')
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.root === registry) this.root = undefined
      this.bus.emit('tools/change')
    }
  }
  restrict(filter) {
    assert.ok(filter.allow !== undefined || filter.deny !== undefined, 'restrict filter must not be empty')
    if (filter.deny !== undefined) assert.ok(filter.deny.length > 0, 'deny must be non-empty')
    this.restrictCalls.push({
      ...(filter.allow === undefined ? {} : { allow: [...filter.allow] }),
      ...(filter.deny === undefined ? {} : { deny: [...filter.deny] }),
    })
    if (filter.allow !== undefined) {
      const previousAllowed = this.allowed
      this.allowed = new Set(filter.allow)
      this.bus.emit('tools/change')
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        this.allowed = previousAllowed
        this.bus.emit('tools/change')
      }
    }
    const newlyDenied = filter.deny.filter((name) => !this.denied.has(name))
    for (const name of newlyDenied) this.denied.add(name)
    this.bus.emit('tools/change')
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      for (const name of newlyDenied) this.denied.delete(name)
      this.bus.emit('tools/change')
    }
  }
}

function makeContext({ tools = null, agents = null, logger = null } = {}) {
  const bus = new Bus()
  const services = new Map([
    ['tools', tools],
    ['agents', agents],
  ])
  const ctx = {
    logger: logger ?? { info() {}, warn() {} },
    on: (event, fn, options) => bus.on(event, fn, options),
    get: (name) => services.get(name),
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    emit: (event, ...args) => bus.emit(event, ...args),
  }
  return { ctx, bus, services }
}

function makeAgent({ id = 's1', tools, prompt, registry, standard = false } = {}) {
  const agent = {
    id,
    session: {
      id,
      header: { id, agentPreset: standard ? 'standard' : 'multitask', origin: 'root', delegationDepth: 0 },
      ownEvents: () => [],
      snapshotEvents: () => [],
    },
    ctx: {
      tools,
      systemPrompt: prompt,
      get(name) {
        if (name === 'agentPresets') return registry
        if (name === 'tools') return tools
        return undefined
      },
    },
  }
  return agent
}

function rootRegistry(idByAgent, modeByAgent) {
  return {
    composedPreset(ctx) {
      const id = [...idByAgent.values()].find((agent) => agent.ctx === ctx)
      return id === undefined ? undefined : modeByAgent.get(id)
    },
  }
}

class FakeNativeToolRegistry {
  constructor(label) {
    this.label = label
    this.source = undefined
  }
  register(tool) {
    return () => {}
  }
  include(source) {
    this.source = source
    return () => { if (this.source === source) this.source = undefined }
  }
  get(name, scope) {
    return this.source?.get(name, scope)
  }
  getAll(scope) {
    return this.source?.getAll(scope) ?? []
  }
}

const loadNativeRegistry = async () => ({ NativeToolRegistry: FakeNativeToolRegistry })

async function test(name, run) {
  try {
    await run()
    results.push({ name, ok: true })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const modernNames = [
  'read', 'grep', 'glob', 'file_info', 'pwsh', 'write', 'edit', 'web_search', 'web_fetch',
  'wait_agent', 'subagent', 'subagent_fork', 'subagent_ptc', 'subagent_minimal', 'subagent_preset',
  'send_message', 'interrupt_agent', 'list_agents', 'workflow', 'ask_user_question', 'todo_write',
  'create_goal', 'get_goal', 'update_goal', 'present', 'skill', 'job_list', 'job_output', 'job_kill',
  'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply', 'team_task_create',
]

await test('manifest declares the DSH range in top-level engines.dsh', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(typeof manifest.engines?.dsh, 'string')
  assert.match(manifest.engines.dsh, />=0\.2\.2-rc\.5/)
  // 0.4.x is supported too (the range widens to <0.5.0-0; DSH 0.4's
  // compatibility preflight rejects bundles whose engines.dsh excludes 0.4).
  assert.match(manifest.engines.dsh, /<0\.5\.0-0/)
  assert.equal(manifest.dsh?.engines?.dsh, manifest.engines.dsh)
  assert.equal(manifest.peerDependencies['@deepseek-ai/dsh'], manifest.engines.dsh)
  assert.match(manifest.peerDependencies.react, /\^19\.0\.0/)
  assert.match(manifest.peerDependencies['@deepseek-ai/dsh-tool-registry-ptc'], />=0\.3\.0-rc\.1/)
  assert.equal(manifest.peerDependenciesMeta['@deepseek-ai/dsh-tool-registry-ptc'].optional, true)
  assert.match(manifest.peerDependencies['@deepseek-ai/dsh-tool-registry-native'], />=0\.3\.0-rc\.1/)
  assert.equal(manifest.peerDependenciesMeta['@deepseek-ai/dsh-tool-registry-native'].optional, true)
})

await test('provider declares continuable and registers both minimal and PTC workers', async () => {
  const { registerWorkerProviders } = await load('lib/worker-providers.js')
  for (const legacyPresentation of [false, true]) {
    const registered = new Map()
    const subagents = {
      getProvider: (name) => registered.get(name),
      registerProvider(provider) {
        if (provider.start === undefined && provider.continuable !== true) {
          throw Object.assign(new Error(`subagent provider "${provider.name}" must declare continuable or implement start`), { code: 'UNSUPPORTED_CAPABILITY' })
        }
        registered.set(provider.name, provider)
        return () => registered.delete(provider.name)
      },
    }
    const tools = legacyPresentation
      ? { presentAs() { return () => {} } }
      : { getAll() { return [] }, restrict() { return () => {} }, setRoot() { return () => {} } }
    const warnings = []
    const { ctx } = makeContext()
    ctx.get = (name) => name === 'subagents' ? subagents : name === 'tools' ? tools : undefined
    registerWorkerProviders(ctx, (message) => warnings.push(message))
    assert.deepEqual([...registered.keys()].sort(), ['multitask_minimal', 'multitask_ptc'])
    for (const provider of registered.values()) {
      assert.equal(provider.continuable, true)
      assert.equal(provider.inheritsParentContext, false)
    }
    assert.deepEqual(warnings, [])
  }
})

function makePtcChild({ id = 'ptc-child', includePresentAs = false } = {}) {
  const events = [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'multitask_ptc', label: 'ptc' } }]
  const tools = includePresentAs
    ? { presentAs(mode) { calls.legacyMode = mode; return () => {} } }
    : { getAll: () => [{ name: 'run_code' }], restrict: () => () => {}, setRoot: () => () => {} }
  const calls = {}
  const agent = {
    id,
    ctx: { tools },
    session: {
      id,
      header: { id, agentPreset: 'multitask', origin: 'subagent', parentSession: 's1', delegationDepth: 1 },
      ownEvents: () => events,
      snapshotEvents: () => events,
    },
  }
  return { agent, tools, calls }
}

await test('PTC worker on 0.3 mounts the official root registry and creation awaits it', async () => {
  const { apply } = await load('presets/multitask/subagent-mode.mjs')
  const bus = new Bus()
  const records = { loader: 0, construct: 0, mount: 0, disposed: 0, registryCtx: null, options: null }
  let releaseImport
  const importGate = new Promise((resolve) => { releaseImport = resolve })
  class PtcToolRegistry {
    constructor(ctx, options) {
      records.construct += 1
      records.registryCtx = ctx
      records.options = options
    }
    mountRoot() {
      records.mount += 1
      return () => { records.disposed += 1 }
    }
  }
  const logs = []
  const ctx = {
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    on: (event, fn) => bus.on(event, fn),
    get: (name) => name === 'ptcRuntime' ? { language: 'typescript' } : undefined,
  }
  apply(ctx, {
    enabled: true,
    ptcRegistryLoader: async () => {
      records.loader += 1
      await importGate
      return { PtcToolRegistry }
    },
  })
  const { agent, calls } = makePtcChild()
  const creating = bus.emitAsync('agent/created', { agent })
  await Promise.resolve()
  assert.equal(records.mount, 0, 'creation must wait for the root registry import/mount before continuing')
  releaseImport()
  await creating
  assert.equal(records.loader, 1)
  assert.equal(records.construct, 1)
  assert.equal(records.registryCtx, agent.ctx, 'the root must be owned by the worker scope, never a parent/preset scope')
  assert.deepEqual(records.options, { name: 'run_code', host: 'bound' })
  assert.equal(records.mount, 1)
  assert.equal(calls.legacyMode, undefined, '0.3 must not call removed tools.presentAs')
  assert.ok(logs.some((message) => message.includes('PTC-COLLAPSE-ENGAGED') && message.includes('PTC root registry')))
  // A repeated created notification for the same live agent must not mount a second root.
  await bus.emitAsync('agent/created', { agent })
  assert.equal(records.mount, 1)
})

await test('legacy host still uses presentAs and never imports the new registry package', async () => {
  const { apply } = await load('presets/multitask/subagent-mode.mjs')
  const bus = new Bus()
  let loads = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (event, fn) => bus.on(event, fn),
    get: (name) => name === 'ptcRuntime' ? { language: 'typescript' } : undefined,
  }
  apply(ctx, { enabled: true, ptcRegistryLoader: async () => { loads += 1; throw new Error('must not load on legacy host') } })
  const { agent, calls } = makePtcChild({ includePresentAs: true })
  await bus.emitAsync('agent/created', { agent })
  assert.equal(calls.legacyMode, 'ptc')
  assert.equal(loads, 0)
})

await test('PTC root failure is contained: worker stays alive on native tools and failure is observable', async () => {
  const { apply } = await load('presets/multitask/subagent-mode.mjs')
  const bus = new Bus()
  const logs = []
  const ctx = {
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    on: (event, fn) => bus.on(event, fn),
    get: (name) => name === 'ptcRuntime' ? { language: 'typescript' } : undefined,
  }
  apply(ctx, { enabled: true, ptcRegistryLoader: async () => { throw new Error('registry missing') } })
  const { agent, calls } = makePtcChild()
  await bus.emitAsync('agent/created', { agent })
  assert.equal(calls.legacyMode, undefined)
  assert.ok(logs.some((message) => message.includes('PTC-COLLAPSE-SKIPPED reason=ptc-registry-threw') && message.includes('registry missing')))
})

await test('coordinator guard hides wait_agent and noisy tools but keeps Team task tools under 0.3 getAll/restrict', async () => {
  const { apply } = await load('presets/multitask/coordinator-guard.mjs')
  const bus = new Bus()
  const tools = new NewTools(bus, modernNames)
  const mode = new Map([['s1', 'multitask']])
  const agents = new Map()
  const registry = rootRegistry(agents, mode)
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (event, fn, options) => bus.on(event, fn, options),
    get: (name) => name === 'tools' ? tools : name === 'agentPresets' ? registry : name === 'agents' ? { get: (id) => agents.get(id) } : undefined,
  }
  const agent = makeAgent({ tools, registry })
  agents.set('s1', agent)
  apply(ctx, { presetId: 'multitask', keep: ['subagent_preset', 'subagent_ptc', 'subagent_minimal'], nativeRegistryLoader: loadNativeRegistry })
  await bus.emitAsync('agent/created', { agent })
  assert.ok(tools.root, 'coordinator must install a filtered native root for own-scope tools')
  const visible = tools.getAll(agent).map((d) => d.name)
  for (const hidden of ['pwsh', 'write', 'edit', 'web_search', 'web_fetch', 'wait_agent']) {
    assert.ok(!visible.includes(hidden), `${hidden} should be hidden`)
  }
  for (const kept of [
    'read', 'grep', 'glob', 'subagent', 'subagent_minimal', 'subagent_ptc', 'send_message', 'skill',
    'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
    'team_task_create',
  ]) {
    assert.ok(visible.includes(kept), `${kept} should stay visible`)
  }
  // A per-agent tool registered after agent/created (e.g. CUA) must be hidden by
  // the persistent allowlist even when no tools/change notification is emitted.
  tools.own.s1 = ['cua_run_code']
  assert.ok(!tools.getAll(agent).some((d) => d.name === 'cua_run_code'))
  tools.names.add('late_noisy_tool')
  bus.emit('tools/change')
  assert.ok(!tools.getAll(agent).some((d) => d.name === 'late_noisy_tool'))
  assert.ok(tools.getAll(agent).some((d) => d.name === 'read'))
  const filter = tools.restrictCalls.at(-1)
  assert.ok(Array.isArray(filter.allow) && filter.allow.includes('read'), 'coordinator must use a positive allowlist on 0.3')
  assert.ok(!filter.allow.includes('cua_run_code'))
})

await test('worker guard removes delegation tools on 0.3 API, including PTC binding view', async () => {
  const { apply } = await load('presets/multitask/worker-guard.mjs')
  for (const ptc of [false, true]) {
    const bus = new Bus()
    const tools = new NewTools(bus, modernNames, { ptc })
    const child = makeAgent({ id: 'w1', tools })
    child.session.header = { ...child.session.header, agentPreset: 'multitask', origin: 'subagent', parentSession: 's1', delegationDepth: 1 }
    child.session.ownEvents = () => [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'w1' } }]
    // child.ctx is the scoped event carrier used by the catalog filter.
    const childBus = new Bus()
    child.ctx.on = (event, fn) => childBus.on(event, fn)
    const ctx = { logger: { info() {}, warn() {} }, on: (e, f) => bus.on(e, f), get: (n) => n === 'tools' ? tools : undefined }
    apply(ctx, { enabled: true })
    bus.emit('agent/created', { agent: child })
    for (const hidden of ['subagent', 'subagent_fork', 'subagent_ptc', 'subagent_minimal', 'subagent_preset']) {
      assert.ok(tools.denied.has(hidden), `${hidden} should be denied on the root registry (ptc=${ptc})`)
    }
    assert.ok(!tools.denied.has('read'))
    assert.ok(!tools.denied.has('pwsh'))
    const filter = childBus.handlers.get('system-prompt/assemble')?.[0]
    assert.equal(typeof filter, 'function', 'catalog filter should be installed')
    if (!ptc) {
      const assembled = await filter({ tools: tools.getAll(child) }, {}, () => Promise.resolve({ tools: tools.getAll(child) }))
      assert.ok(!assembled.tools.some((d) => d.name === 'subagent'))
    }
  }
})

await test('minimal guard really narrows a multitask_minimal child on 0.3 API', async () => {
  const { apply } = await load('presets/multitask/minimal-guard.mjs')
  const bus = new Bus()
  const tools = new NewTools(bus, [...modernNames, 'rogue_local_tool'], { own: { w1: ['rogue_local_tool', 'structured_output'] } })
  const child = makeAgent({ id: 'w1', tools })
  child.session.header = { ...child.session.header, agentPreset: 'multitask', origin: 'subagent', parentSession: 's1', delegationDepth: 1 }
  child.session.ownEvents = () => [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'multitask_minimal', label: 'w1' } }]
  const childBus = new Bus()
  child.ctx.on = (event, fn) => childBus.on(event, fn)
  const ctx = { logger: { info() {}, warn() {} }, on: (e, f) => bus.on(e, f), get: (n) => n === 'tools' ? tools : undefined }
  apply(ctx, { enabled: true, nativeRegistryLoader: loadNativeRegistry })
  await bus.emitAsync('agent/created', { agent: child })
  assert.ok(tools.root, 'minimal worker must mount a filtered native root')
  assert.equal(tools.allowRoots.length, 1)
  const visible = tools.getAll(child).map((d) => d.name)
  for (const hidden of [
    'pwsh', 'write', 'edit', 'subagent', 'wait_agent',
    'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
  ]) {
    assert.ok(!visible.includes(hidden), `${hidden} should be hidden from the minimal worker`)
  }
  for (const kept of ['read', 'grep', 'glob', 'file_info', 'web_search', 'web_fetch']) {
    assert.ok(visible.includes(kept), `${kept} should stay allowed`)
  }
  // CUA registers on the worker's own scope after creation. restrict() cannot
  // touch own contributions, so only the filtered native root can hide it.
  tools.own.w1.push('cua_run_code')
  assert.ok(!tools.getAll(child).some((d) => d.name === 'cua_run_code'))
  // A late inherited registration without tools/change is also outside the allowlist.
  tools.names.add('cua_run_code')
  assert.ok(!tools.getAll(child).some((d) => d.name === 'cua_run_code'))
  assert.ok(!tools.restrictCalls.at(-1).deny, 'minimal guard must use allow on 0.3, not a stale deny complement')
  assert.ok(tools.restrictCalls.at(-1).allow.includes('read'))
  // The filtered root covers own tools too: neither rogue own tools nor structured
  // transport leaks, while the exempt transport remains declared/callable.
  assert.ok(!tools.getAll(child).some((d) => d.name === 'rogue_local_tool'))
  assert.ok(tools.getAll(child).some((d) => d.name === 'structured_output'))
  // The legacy prompt-assembly filter is still installed for older hosts.
  const filter = childBus.handlers.get('system-prompt/assemble')?.[0]
  assert.equal(typeof filter, 'function')
  const assembled = await filter({ tools: [...tools.getAll(child), { name: 'rogue_local_tool' }] }, {}, () => Promise.resolve({ tools: [...tools.getAll(child), { name: 'rogue_local_tool' }] }))
  assert.ok(!assembled.tools.some((d) => d.name === 'rogue_local_tool'))
  assert.ok(assembled.tools.some((d) => d.name === 'structured_output'))
})

await test('coordinator prompt resyncs after a pre-turn preset switch and releases on switch away', async () => {
  const { apply, SHADOW_TEXT } = await load('presets/multitask/coordinator-prompt.mjs')
  const bus = new Bus()
  const mode = new Map([['s1', 'standard']])
  const agents = new Map()
  const sections = new Map()
  const prompt = {
    getSectionOrder: () => 2800,
    section(options) {
      assert.ok(!sections.has(options.name), 'duplicate section should not be registered')
      sections.set(options.name, options)
      return () => sections.delete(options.name)
    },
  }
  const registry = { composedPreset(ctx) {
    const found = [...agents.values()].find((agent) => agent.ctx === ctx)
    return found === undefined ? undefined : mode.get(found.id)
  } }
  const agent = makeAgent({ tools: new NewTools(bus, modernNames), prompt, registry, standard: true })
  agents.set('s1', agent)
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (event, fn) => bus.on(event, fn),
    get: (name) => name === 'agents' ? { get: (id) => agents.get(id) } : undefined,
  }
  apply(ctx, { enabled: true, presetId: 'multitask' })
  bus.emit('agent/created', { agent })
  assert.ok(!sections.has('tool:subagent'))
  mode.set('s1', 'multitask')
  bus.emit('agent-preset/selected', 's1', 'multitask')
  const installed = sections.get('tool:subagent')
  assert.ok(installed, 'shadow section should be installed after switching into multitask')
  assert.equal(installed.text(), SHADOW_TEXT)
  mode.set('s1', 'standard')
  bus.emit('agent-preset/selected', 's1', 'standard')
  assert.ok(!sections.has('tool:subagent'), 'shadow section should be released after switching away')
})

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exitCode = 1
