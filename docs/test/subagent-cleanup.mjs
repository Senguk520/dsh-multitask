/**
 * Focused tests for the host-side `cleanup_subagents` tool.
 *
 * These tests use fake services and exercise the exact production execution
 * path (`createSubagentCleanupTool`) without booting Cordis. They pin down the
 * two behaviours that are easiest to get wrong:
 *   - running agents are skipped, never archived;
 *   - a delegated child is refused, so it cannot archive its siblings.
 */

import {
  TOOL_NAME,
  createSubagentCleanupTool,
} from '../../lib/subagent-cleanup.js'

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

function row(id, path = id, extra = {}) {
  return { id, path, kind: 'continuable', mode: 'continuable', label: path.toUpperCase(), ...extra }
}

function boot(options = {}) {
  const rows = options.rows ?? []
  const archived = new Set(options.archived ?? [])
  const running = new Set(options.running ?? [])
  const archiveLog = []
  const workspaces = options.hostGetter
    ? {
        get archivedSessionIds() {
          return [...archived]
        },
        async archiveSession(id, request) {
          archiveLog.push({ id, request })
          if (options.failIds?.has(id)) throw new Error(`archive refused for ${id}`)
          archived.add(id)
        },
      }
    : {
        list: {
          getSnapshot: () => ({ archivedSessionIds: new Set(archived) }),
        },
        async archiveSession(id, request) {
          archiveLog.push({ id, request })
          if (options.failIds?.has(id)) throw new Error(`archive refused for ${id}`)
          archived.add(id)
        },
      }
  const subagents = {
    rootOf: (agent) => agent.root ?? agent,
    async listDescendants(rootId) {
      assert(rootId === 'root', `unexpected root id: ${rootId}`)
      return rows
    },
  }
  const agents = {
    get: (id) => (running.has(id) ? { status: 'running' } : { status: 'inactive' }),
  }
  const tool = createSubagentCleanupTool({ subagents, workspaces, agents })
  return { tool, archived, running, archiveLog }
}

async function run() {
  await test('C1 全部清理：只归档已结束的子代理，并返回收敛后的 remaining', async () => {
    const { tool, archived, archiveLog } = boot({
      rows: [row('done-a'), row('done-b'), row('running-c')],
      running: ['running-c'],
    })
    const value = await tool.execute({}, { agent: { id: 'root' } })
    assert(value.cleaned === 2, `cleaned 应为 2，实际 ${value.cleaned}`)
    assert(value.skippedRunning === 1, `skippedRunning 应为 1，实际 ${value.skippedRunning}`)
    assert(value.remaining === 1, `remaining 应为 1，实际 ${value.remaining}`)
    assert(archived.has('done-a') && archived.has('done-b'), '两个已结束的子代理都应被归档')
    assert(!archived.has('running-c'), '运行中的子代理绝不能归档')
    assert(archiveLog.every(entry => entry.request.stopActivity === false), '清理不应强停活动中的任务')
  })

  await test('C2 先清深层节点，避免父节点先归档把整棵子树一起带走', async () => {
    const { tool, archiveLog } = boot({
      rows: [row('parent', 'parent'), row('child', 'parent/child'), row('grand', 'parent/child/grand')],
    })
    await tool.execute({}, { agent: { id: 'root' } })
    assert(
      archiveLog.map(entry => entry.id).join(',') === 'grand,child,parent',
      `归档顺序错误：${archiveLog.map(entry => entry.id).join(',')}`,
    )
  })

  await test('C3 names 过滤：只清点名项，未知名字进入 failed 而不是被忽略', async () => {
    const { tool, archived } = boot({ rows: [row('a'), row('b')] })
    const value = await tool.execute(
      { names: ['a', 'missing'] },
      { agent: { id: 'root' } },
    )
    assert(value.cleaned === 1 && archived.has('a') && !archived.has('b'), '只应归档 a')
    assert(value.failed.length === 1 && value.failed[0].name === 'missing', '未知名字必须出现在 failed')
  })

  await test('C4 dry_run 不产生任何归档，但报价准确', async () => {
    const { tool, archived } = boot({ rows: [row('a'), row('b')] })
    const value = await tool.execute({ dry_run: true }, { agent: { id: 'root' } })
    assert(value.dryRun === true && value.cleaned === 0, 'dryRun 必须不归档')
    assert(value.eligible === 2, `eligible 应为 2，实际 ${value.eligible}`)
    assert(archived.size === 0, 'dryRun 不能改变 archived 集合')
  })

  await test('C5 非根会话拒绝执行，避免 worker 归档兄弟', async () => {
    const { tool, archived } = boot({ rows: [row('sibling')] })
    let error
    try {
      await tool.execute({}, { agent: { id: 'child', root: { id: 'root' } } })
    } catch (caught) {
      error = caught
    }
    assert(error instanceof Error && /root\/main session/.test(error.message), '非根会话必须被拒绝')
    assert(archived.size === 0, '拒绝时不能归档任何东西')
  })

  await test('C6 已归档项不重复清理，失败项如实上报', async () => {
    const { tool, archived } = boot({
      rows: [row('already'), row('bad'), row('good')],
      archived: ['already'],
      failIds: new Set(['bad']),
    })
    const value = await tool.execute({}, { agent: { id: 'root' } })
    assert(value.alreadyArchived === 1, `alreadyArchived 应为 1，实际 ${value.alreadyArchived}`)
    assert(value.cleaned === 1 && archived.has('good'), '只有 good 应被归档')
    assert(value.failed.length === 1 && value.failed[0].sessionId === 'bad', '失败项必须如实上报')
    assert(value.remaining === 1, `remaining 应为 1（只有 bad 仍未归档），实际 ${value.remaining}`)
  })

  await test('C7 读取宿主 workspaceRegistry.archivedSessionIds getter', async () => {
    const { tool, archived, archiveLog } = boot({
      hostGetter: true,
      rows: [row('already'), row('fresh')],
      archived: ['already'],
    })
    const value = await tool.execute({}, { agent: { id: 'root' } })
    assert(value.alreadyArchived === 1, `alreadyArchived 应为 1，实际 ${value.alreadyArchived}`)
    assert(value.cleaned === 1 && archiveLog[0].id === 'fresh', '只应归档 fresh')
    assert(archived.has('fresh'), 'fresh 必须进入归档集合')
  })

  await test('C8 非法参数被拒绝，不会静默当成空调用', async () => {
    const { tool } = boot({ rows: [row('a')] })
    for (const args of [{ dry_run: 'yes' }, { names: 'a' }, { unexpected: true }]) {
      let rejected = false
      try {
        await tool.execute(args, { agent: { id: 'root' } })
      } catch {
        rejected = true
      }
      assert(rejected, `参数 ${JSON.stringify(args)} 应被拒绝`)
    }
    assert(tool.name === TOOL_NAME, '工具名必须与常量一致')
  })

  const failed = results.filter(result => !result.ok)
  console.log(`\nsubagent-cleanup: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) {
    for (const result of failed) console.log(`  - ${result.name}: ${result.message}`)
    process.exitCode = 1
  }
}

await run()
