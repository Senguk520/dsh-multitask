/**
 * Timeline worker-reporting contract for Multitask worker personas.
 * Run: node docs/test/timeline-worker-reporting.mjs
 *
 * This is a pure in-process contract test: it does not load DSH, spawn processes,
 * or write files. It verifies that known Multitask workers receive the conditional
 * Timeline reporting note, while coordinators and unknown providers do not.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..', '..')
const { apply } = await import(pathToFileURL(path.join(root, 'presets', 'multitask', 'worker-persona.mjs')).href)

const results = []
function test(label, fn) {
  try {
    fn()
    results.push({ label, ok: true })
    console.log(`PASS ${label}`)
  } catch (error) {
    results.push({ label, ok: false, error })
    console.log(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function makeHarness() {
  const handlers = new Map()
  const logs = []
  const ctx = {
    logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => handlers.set(event, (handlers.get(event) ?? []).filter((item) => item !== handler))
    },
  }
  return {
    ctx,
    logs,
    emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
  }
}

function makeAgent({ provider, child = true, withPrompt = true } = {}) {
  const sections = []
  const agent = {
    session: {
      header: child
        ? { agentPreset: 'multitask', origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }
        : { agentPreset: 'multitask', origin: 'root', delegationDepth: 0 },
      ownEvents: () => (provider === undefined
        ? []
        : [{ type: 'subagent/descriptor', data: { provider } }]),
      snapshotEvents: () => [],
    },
    ctx: {},
  }
  if (withPrompt) {
    agent.ctx.systemPrompt = {
      getSectionOrder: () => 0,
      section(options) {
        sections.push(options)
        return () => {}
      },
    }
  }
  return { agent, sections }
}

const PERSONAS = {
  spawn: 'BASE WORKER PERSONA',
  fork: 'BASE FORK PERSONA',
  multitask_ptc: 'BASE PTC PERSONA',
  multitask_minimal: 'BASE MINIMAL PERSONA',
}

test('W1 已知 worker 都拿到条件化的 Timeline 汇报规则，且保留原人格', () => {
  for (const provider of Object.keys(PERSONAS)) {
    const harness = makeHarness()
    apply(harness.ctx, { enabled: true, personas: PERSONAS })
    const { agent, sections } = makeAgent({ provider })
    harness.emit('agent/created', { agent })
    assert.equal(sections.length, 1, `${provider} 应当只注册一段人格`)
    const text = sections[0].text
    assert.equal(typeof text, 'string')
    assert.ok(text.startsWith(PERSONAS[provider]), `${provider} 的原人格不应被替换`)
    assert.ok(text.includes('## Reporting progress on a shared Timeline'), `${provider} 缺少 Timeline 汇报段`)
    assert.ok(text.includes('Timeline tree/task references'), `${provider} 缺少条件化引用说明`)
    assert.ok(text.includes('Never call timeline_* tools yourself'), `${provider} 缺少“worker 不写共享树”的禁令`)
    assert.ok(text.includes('milestones, blockers, and completion'), `${provider} 缺少里程碑/阻塞/完成汇报要求`)
  }
})

test('W2 协调者与未知 provider 不会收到 worker 的 Timeline 汇报规则', () => {
  const harness = makeHarness()
  apply(harness.ctx, { enabled: true, personas: PERSONAS })

  const coordinator = makeAgent({ child: false })
  harness.emit('agent/created', { agent: coordinator.agent })
  assert.equal(coordinator.sections.length, 0, '协调者不应被覆盖成 worker 人格')

  const unknown = makeAgent({ provider: 'external-provider' })
  harness.emit('agent/created', { agent: unknown.agent })
  assert.equal(unknown.sections.length, 0, '未知 provider 不应收到本包的 worker 人格')
})

const passed = results.filter((entry) => entry.ok).length
const failed = results.length - passed
console.log(`Timeline worker-reporting: ${passed}/${results.length} passed`)
process.exitCode = failed === 0 ? 0 : 1
