/**
 * Team 任务工具保留与中途开关回归校验（Issue #8）。
 *
 * 校验对象：dsh-multitask/presets/multitask/coordinator-guard.mjs
 * 运行：node docs/test/coordinator-team-tools.mjs
 *
 * 进程内、零依赖、不写临时文件。桩复刻两条宿主契约：
 *   - Team 提供方按 agent 控制四件 team_task_* 的可见性，切换时不发 tools/change；
 *   - scoped tools 的 restrict({ allow }) 持续过滤继承面，filtered native root 过滤
 *     scope-local 贡献；restrict / dispose / setRoot disposer 同步 emit tools/change。
 *
 * providerFirst 控制 Team 提供方的 session/event 监听器注册在 guard 之前还是之后，
 * 覆盖「直接同步重算」与「微任务补算」两条路径。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const GUARD = path.resolve(import.meta.dirname, '..', '..', 'presets', 'multitask', 'coordinator-guard.mjs')
const { apply } = await import(pathToFileURL(GUARD).href)

const TEAM_TASK_TOOLS = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
const NOISY_TOOLS = ['pwsh', 'write', 'edit', 'web_search', 'web_fetch']
const BASE_TOOLS = [
  'read', 'grep', 'glob', 'file_info',
  ...NOISY_TOOLS,
  'subagent', 'subagent_fork', 'subagent_preset', 'subagent_ptc', 'subagent_minimal',
  'send_message', 'interrupt_agent', 'list_agents', 'workflow',
  'job_list', 'job_output', 'job_kill',
  'timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply',
  'skill', 'ask_user_question', 'todo_write', 'create_goal', 'get_goal', 'update_goal', 'present',
]
const KEEP_PROBES = [
  'read', 'grep', 'glob', 'file_info', 'subagent', 'subagent_fork', 'subagent_preset',
  'subagent_ptc', 'subagent_minimal', 'send_message', 'list_agents', 'workflow',
  'timeline_tree', 'skill',
]
const CONFIG_KEEP = ['subagent_preset', 'subagent_ptc', 'subagent_minimal']

class Bus {
  handlers = new Map()

  on(event, fn) {
    const list = this.handlers.get(event) ?? []
    list.push(fn)
    this.handlers.set(event, list)
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((item) => item !== fn))
  }

  emit(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args)
  }

  async emitAsync(event, ...args) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) await fn(...args)
  }
}

class FakeNativeRegistry {
  constructor() {
    this.source = undefined
  }

  register() {
    return () => {}
  }

  include(source) {
    this.source = source
    return () => {
      if (this.source === source) this.source = undefined
    }
  }

  get(name, scope) {
    return this.source?.get(name, scope)
  }

  getAll(scope) {
    return this.source?.getAll(scope) ?? []
  }
}

/** DSH 0.3/0.4 根注册表模型：agent.ctx.tools.getAll(agent) + setRoot()。 */
class ModernTools {
  constructor(bus, { base = BASE_TOOLS } = {}) {
    this.bus = bus
    this.base = [...base]
    this.teamAgents = new Set()
    this.allowed = undefined
    this.root = undefined
    this.restrictCalls = []
  }

  setTeam(id, enabled) {
    if (enabled) this.teamAgents.add(id)
    else this.teamAgents.delete(id)
  }

  rawNames(agent) {
    const names = [...this.base]
    if (this.teamAgents.has(agent?.id)) names.push(...TEAM_TASK_TOOLS)
    return [...new Set(names)]
  }

  rawGetAll(agent) {
    const allowed = this.allowed
    return this.rawNames(agent)
      .filter((name) => allowed === undefined || allowed.has(name))
      .map((name) => ({ name }))
  }

  rawGet(name, agent) {
    return this.rawGetAll(agent).find((definition) => definition.name === name)
  }

  getAll(agent) {
    return this.root === undefined ? this.rawGetAll(agent) : this.root.getAll(agent)
  }

  visible(agent) {
    return this.getAll(agent).map((definition) => definition.name)
  }

  activeAllow() {
    return this.allowed === undefined ? [] : [...this.allowed]
  }

  setRoot(registry) {
    // 与 dsh-tools 的 setRoot 同形：过滤根拿到 raw 注册表的 live view。
    registry.include({
      get: (name, scope) => this.rawGet(name, scope),
      getAll: (scope) => this.rawGetAll(scope),
    })
    this.root = registry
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
    const recorded = {}
    if (filter.allow !== undefined) recorded.allow = [...filter.allow]
    if (filter.deny !== undefined) recorded.deny = [...filter.deny]
    this.restrictCalls.push(recorded)
    if (filter.allow === undefined) {
      throw new Error('modern coordinator guard must call restrict({ allow }), not restrict({ deny })')
    }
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
}

/** 旧宿主模型：schemas(agent) + restrict({ deny })，可选 view().restrictableNames。 */
class LegacyTools {
  constructor(bus, { withView = true, base = BASE_TOOLS } = {}) {
    this.bus = bus
    this.base = [...base]
    this.teamAgents = new Set()
    this.active = []
    this.restrictCalls = []
    this.view = withView
      ? () => ({ restrictableNames: new Set([...this.base, ...TEAM_TASK_TOOLS]) })
      : undefined
  }

  setTeam(id, enabled) {
    if (enabled) this.teamAgents.add(id)
    else this.teamAgents.delete(id)
  }

  rawNames(agent) {
    const names = [...this.base]
    if (this.teamAgents.has(agent?.id)) names.push(...TEAM_TASK_TOOLS)
    return [...new Set(names)]
  }

  schemas(agent) {
    const denied = new Set()
    for (const record of this.active) {
      if (!record.disposed) for (const name of record.deny) denied.add(name)
    }
    return this.rawNames(agent)
      .filter((name) => !denied.has(name))
      .map((name) => ({ name }))
  }

  visible(agent) {
    return this.schemas(agent).map((definition) => definition.name)
  }

  restrict(filter) {
    assert.ok(Array.isArray(filter.deny), 'legacy coordinator guard must call restrict({ deny })')
    assert.ok(filter.deny.length > 0, 'legacy restrict() deny must be non-empty')
    const known = new Set([...this.base, ...TEAM_TASK_TOOLS])
    for (const name of filter.deny) {
      if (!known.has(name)) throw new Error(`tools.restrict() names unknown global tool "${name}"`)
    }
    const record = { deny: new Set(filter.deny), disposed: false }
    this.active.push(record)
    this.restrictCalls.push([...filter.deny])
    this.bus.emit('tools/change')
    return () => {
      if (record.disposed) return
      record.disposed = true
      this.bus.emit('tools/change')
    }
  }
}

function registerTeamProvider(bus, tools) {
  // 模拟 dsh-tool-agent-team：session/event(team/mode) 只更新 AgentToolRegistry，
  // 不 emit tools/change。
  return bus.on('session/event', (session, event) => {
    if (event?.type !== 'team/mode') return
    const id = typeof session === 'string' ? session : session?.id
    if (typeof id !== 'string' || id === '') return
    tools.setTeam(id, event.data?.enabled === true)
  })
}

function makeAgent(tools, registry, id = 's1') {
  return {
    id,
    session: {
      id,
      header: { id, agentPreset: 'multitask', origin: 'root', delegationDepth: 0 },
    },
    ctx: {
      tools,
      get(name) {
        if (name === 'agentPresets') return registry
        if (name === 'tools') return tools
        return undefined
      },
    },
  }
}

function wireHarness({ bus, tools, team = false, providerFirst = true, extraDeny } = {}) {
  const logs = { info: [], warn: [] }
  const agents = new Map()
  const registry = {
    composedPreset(agentCtx) {
      for (const candidate of agents.values()) {
        if (candidate.ctx === agentCtx) return 'multitask'
      }
      return undefined
    },
  }
  const agent = makeAgent(tools, registry)
  agents.set('s1', agent)
  if (team) tools.setTeam('s1', true)

  const ctx = {
    logger: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
    },
    on: (event, fn) => bus.on(event, fn),
    get(name) {
      if (name === 'tools') return tools
      if (name === 'agentPresets') return registry
      if (name === 'agents') return { get: (id) => agents.get(id) }
      return undefined
    },
  }

  let offProvider
  if (providerFirst) offProvider = registerTeamProvider(bus, tools)
  const config = {
    presetId: 'multitask',
    keep: [...CONFIG_KEEP],
    nativeRegistryLoader: async () => ({ NativeToolRegistry: FakeNativeRegistry }),
  }
  if (extraDeny !== undefined) config.extraDeny = [...extraDeny]
  apply(ctx, config)
  if (!providerFirst) offProvider = registerTeamProvider(bus, tools)

  return {
    bus,
    tools,
    agent,
    ctx,
    logs,
    offProvider,
    boot: () => bus.emitAsync('agent/created', { agent }),
    teamMode: (enabled) => bus.emit('session/event', 's1', { type: 'team/mode', data: { enabled } }),
  }
}

function makeModernHarness(options = {}) {
  const bus = new Bus()
  return wireHarness({ bus, tools: new ModernTools(bus), ...options })
}

function makeLegacyHarness({ withView = true, ...options } = {}) {
  const bus = new Bus()
  return wireHarness({ bus, tools: new LegacyTools(bus, { withView }), ...options })
}

async function settleMicrotasks() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

function assertTeam(h, expected, message) {
  const visible = new Set(h.tools.visible(h.agent))
  for (const name of TEAM_TASK_TOOLS) {
    assert.equal(
      visible.has(name),
      expected.includes(name),
      `${message}: ${name} ${expected.includes(name) ? '应可见' : '应不可见'}，实际可见集=${[...visible].sort().join(', ')}`,
    )
  }
}

function assertNoisyHidden(h, message) {
  const visible = new Set(h.tools.visible(h.agent))
  for (const name of NOISY_TOOLS) {
    assert.ok(!visible.has(name), `${message}: 噪声工具 ${name} 仍应隐藏`)
  }
}

function assertKeepVisible(h, message) {
  const visible = new Set(h.tools.visible(h.agent))
  for (const name of KEEP_PROBES) {
    assert.ok(visible.has(name), `${message}: 常规保留工具 ${name} 应仍可见`)
  }
}

function assertModernAllow(h, expected, message) {
  const allow = new Set(h.tools.activeAllow())
  for (const name of TEAM_TASK_TOOLS) {
    assert.equal(allow.has(name), expected.includes(name), `${message}: allow 中的 ${name} 与预期不符`)
  }
  assert.ok(
    h.tools.restrictCalls.length > 0 && h.tools.restrictCalls.every((call) => Array.isArray(call.allow) && call.deny === undefined),
    `${message}: 现代路径的所有 restrict 调用都必须是 { allow }`,
  )
}

const results = []
async function test(name, run) {
  try {
    await run()
    results.push({ name, ok: true })
    console.log(`PASS  ${name}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    results.push({ name, ok: false, message })
    console.log(`FAIL  ${name}  — ${message}`)
  }
}

await test('T1 Team 未启用：四工具不可见，allow 不预置 phantom 名称，噪声工具仍隐藏', async () => {
  const h = makeModernHarness({ team: false })
  await h.boot()
  assertTeam(h, [], '初始')
  assertKeepVisible(h, '初始')
  assertNoisyHidden(h, '初始')
  assertModernAllow(h, [], '初始')

  // 无关的兜底重算不得把未启用的 Team 工具伪装成已暴露。
  h.bus.emit('tools/change')
  await settleMicrotasks()
  h.bus.emit('tools/post-execute', { agent: h.agent }, undefined, () => ({ kind: 'accept' }))
  await settleMicrotasks()
  assertTeam(h, [], '无关重算后')
  assertNoisyHidden(h, '无关重算后')
  assertModernAllow(h, [], '无关重算后')
})

await test('T2 Team 预启用：四工具全部保留，pwsh/write/edit 等噪声工具仍隐藏', async () => {
  const h = makeModernHarness({ team: true })
  await h.boot()
  assertTeam(h, TEAM_TASK_TOOLS, '预启用初始')
  assertKeepVisible(h, '预启用初始')
  assertNoisyHidden(h, '预启用初始')
  assertModernAllow(h, TEAM_TASK_TOOLS, '预启用初始')

  h.bus.emit('tools/change')
  await settleMicrotasks()
  assertTeam(h, TEAM_TASK_TOOLS, '预启用稳定后')
  assertNoisyHidden(h, '预启用稳定后')
  assertModernAllow(h, TEAM_TASK_TOOLS, '预启用稳定后')
})

await test('T3 Team 中途开启（提供方先注册）：同步事件处理后立即可见，关闭后重新隐藏', async () => {
  const h = makeModernHarness({ team: false, providerFirst: true })
  await h.boot()
  assertTeam(h, [], '初始')
  assertModernAllow(h, [], '初始')

  h.teamMode(true)
  // 关键：不发 tools/change、不触发 tools/post-execute，事件同步返回时就必须可见。
  assertTeam(h, TEAM_TASK_TOOLS, 'team/mode 同步处理后')
  assertNoisyHidden(h, 'team/mode 同步处理后')
  assertKeepVisible(h, 'team/mode 同步处理后')
  assertModernAllow(h, TEAM_TASK_TOOLS, 'team/mode 同步处理后')
  await settleMicrotasks()
  assertTeam(h, TEAM_TASK_TOOLS, '微任务稳定后')
  assertNoisyHidden(h, '微任务稳定后')
  assertModernAllow(h, TEAM_TASK_TOOLS, '微任务稳定后')

  h.teamMode(false)
  assertTeam(h, [], '关闭事件同步处理后')
  assertNoisyHidden(h, '关闭事件同步处理后')
  assertModernAllow(h, [], '关闭事件同步处理后')
  await settleMicrotasks()
  assertTeam(h, [], '关闭后微任务稳定')
  assertNoisyHidden(h, '关闭后微任务稳定')
  assertModernAllow(h, [], '关闭后微任务稳定')

  // 再次开启验证释放/重装后仍可重新保留四工具。
  h.teamMode(true)
  assertTeam(h, TEAM_TASK_TOOLS, '再次开启同步处理后')
  await settleMicrotasks()
  assertTeam(h, TEAM_TASK_TOOLS, '再次开启微任务稳定后')
  assertNoisyHidden(h, '再次开启微任务稳定后')
})

await test('T4 提供方晚于 guard 注册：同步阶段可见集未变，微任务重算后四工具可见', async () => {
  const h = makeModernHarness({ team: false, providerFirst: false })
  await h.boot()
  assertTeam(h, [], '初始')
  assertModernAllow(h, [], '初始')

  h.teamMode(true)
  // guard 先于提供方处理：此时仍读到旧 allow，四工具必须尚未暴露。
  assertTeam(h, [], '微任务前的同步阶段')
  assertNoisyHidden(h, '微任务前的同步阶段')
  assertModernAllow(h, [], '微任务前的同步阶段')
  await settleMicrotasks()
  // 提供方同步更新后，guard 通过 queueMicrotask 释放旧 allow 并补算。
  assertTeam(h, TEAM_TASK_TOOLS, '微任务补算后')
  assertKeepVisible(h, '微任务补算后')
  assertNoisyHidden(h, '微任务补算后')
  assertModernAllow(h, TEAM_TASK_TOOLS, '微任务补算后')

  h.teamMode(false)
  assertTeam(h, [], '关闭事件同步处理后')
  await settleMicrotasks()
  assertTeam(h, [], '关闭后微任务稳定')
  assertNoisyHidden(h, '关闭后微任务稳定')
})

await test('T5 extraDeny 命中单个 Team 工具：其余三个保留，被 deny 的始终不可见', async () => {
  const denied = 'team_task_update'
  const retained = TEAM_TASK_TOOLS.filter((name) => name !== denied)
  const h = makeModernHarness({ team: true, extraDeny: [denied] })
  await h.boot()
  assertTeam(h, retained, 'extraDeny 初始')
  assertKeepVisible(h, 'extraDeny 初始')
  assertNoisyHidden(h, 'extraDeny 初始')
  assertModernAllow(h, retained, 'extraDeny 初始')
  assert.ok(!h.tools.activeAllow().includes(denied), `active allow 不应包含 extraDeny 的 ${denied}`)

  h.bus.emit('tools/change')
  await settleMicrotasks()
  assertTeam(h, retained, 'extraDeny 稳定后')
  assertNoisyHidden(h, 'extraDeny 稳定后')

  h.teamMode(false)
  assertTeam(h, [], '关闭后')
  await settleMicrotasks()
  assertTeam(h, [], '关闭稳定后')

  h.teamMode(true)
  assertTeam(h, retained, '重新开启同步处理后')
  assertNoisyHidden(h, '重新开启同步处理后')
  await settleMicrotasks()
  assertTeam(h, retained, '重新开启稳定后')
  assertNoisyHidden(h, '重新开启稳定后')
  assertModernAllow(h, retained, '重新开启稳定后')
})

for (const withView of [true, false]) {
  const label = withView ? 'legacy 快路（view + restrict deny）' : 'legacy 慢路（无 view）'
  await test(`T6 ${label}：Team 中途开关保留三个任务工具并遵守 extraDeny`, async () => {
    const denied = 'team_task_update'
    const retained = TEAM_TASK_TOOLS.filter((name) => name !== denied)
    const h = makeLegacyHarness({
      withView,
      team: false,
      providerFirst: true,
      extraDeny: [denied],
    })
    await h.boot()
    assertTeam(h, [], 'legacy 初始关闭')
    assertKeepVisible(h, 'legacy 初始关闭')
    assertNoisyHidden(h, 'legacy 初始关闭')

    h.teamMode(true)
    assertTeam(h, retained, 'legacy 开启同步处理后')
    assertKeepVisible(h, 'legacy 开启同步处理后')
    assertNoisyHidden(h, 'legacy 开启同步处理后')
    await settleMicrotasks()
    assertTeam(h, retained, 'legacy 开启稳定后')
    assertKeepVisible(h, 'legacy 开启稳定后')
    assertNoisyHidden(h, 'legacy 开启稳定后')

    h.teamMode(false)
    assertTeam(h, [], 'legacy 关闭同步处理后')
    assertNoisyHidden(h, 'legacy 关闭同步处理后')
    await settleMicrotasks()
    assertTeam(h, [], 'legacy 关闭稳定后')
    assertNoisyHidden(h, 'legacy 关闭稳定后')

    h.teamMode(true)
    assertTeam(h, retained, 'legacy 再次开启同步处理后')
    await settleMicrotasks()
    assertTeam(h, retained, 'legacy 再次开启稳定后')
    assertKeepVisible(h, 'legacy 再次开启稳定后')
    assertNoisyHidden(h, 'legacy 再次开启稳定后')
  })
}

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  console.log('失败明细：')
  for (const item of failed) console.log(`  - ${item.name}: ${item.message}`)
  process.exitCode = 1
}
