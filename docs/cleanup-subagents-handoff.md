# 残留子代理清理方案（交接文档）

> 交接对象：没有本会话上下文的执行模型  
> 目标环境：Windows + DSH Web GUI `http://127.0.0.1:3080`  
> 当前工作区：`E:\dsh-multitask`  
> 当前 DSH 实现：`D:\DSH\resources\app.asar\dsh\`  
> 候选 profile：`C:\Users\Senguk\.dsh\profiles\web` 与 `C:\Users\Senguk\.dsh\profiles\desktop`（实际尚未确认）

---

## 当前状态（2026-12-26）

- **cleanup 代码已提交并推送**：cleanup 提交 `776786cf7e2f86cfe7867dfb06f89111f202f043`（`lib/subagent-cleanup.js`、skill、测试镜像与本文档等）已在 `dsh-multitask/main`。PR #10 已由用户在 GitHub 合并（merge commit `b512e04`）；远端随后含自动发布提交 `be67a76`（1.7.5）与 `d10c746`（1.7.6，`chore(release): bump version to 1.7.6`）。本地 `main` 已用 `git merge --ff-only` 对齐 `d10c746`。此后任何 push 后 `.github/workflows/bump.yml` 仍可能自动追加 `chore(release): bump version to x.y.z` 提交，属正常现象。
- **2026-12-26 修复注册服务名 bug**：`lib/subagent-cleanup.js` 的 `registerSubagentCleanup` 原来写的是 `ctx.inject(['tools', 'subagents', 'workspaces', 'agents'], ...)` 并读取 `child.workspaces`；宿主真实 Cordis 服务名是 `workspaceRegistry`（`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:211` 为 `super(ctx, 'workspaceRegistry')`，`:360` 为 `archivedSessionIds` getter，`:381` 为 `archiveSession`），`workspaces` 只是浏览器客户端 `dsh-api-workspace-controller` 的服务名。因此宿主侧 inject 回调永不触发，`tools.register` 从未执行，工具未注册且日志无警告。现改为注入 `workspaceRegistry`，并以 `child.workspaceRegistry` 作为工具工厂的 `workspaces` 内部参数。同时新增 C9 注册路径回归测试并镜像到 `docs/test/subagent-cleanup.mjs`（两份仅 import 路径不同）。
- **测试结果（2026-12-26）**：`test/subagent-cleanup.mjs` 9/9（C1–C9，含 C9）；`docs/test/subagent-cleanup.mjs` 9/9；`test/repo-consistency.mjs` 53/53；`docs/test/repo-consistency.mjs` 53/53；`docs/test/dsh-0.3-compat.mjs` 9/9；`docs/test/worker-guard.mjs` 9/9；`node --check lib/subagent-cleanup.js` 通过。C9 判别力已验证：用修复前的 `lib/subagent-cleanup.js`（`git show HEAD` 临时副本）跑新测试为 8/9、C9 FAIL（`注入依赖必须包含 workspaceRegistry：tools,subagents,workspaces,agents`）。已知既有失败与本次无关、未修改被测代码：`docs/test/compaction-settings.mjs` 23/24（C7a golden 指纹不符）；`docs/test/task-key.mjs` 20 组 / 14 过 / 6 失败（T2、T2b、T5、T5b、A2、A3）。
- **协调者保留集（`DEFAULT_KEEP`）27 个名字** = 原 21 + `cleanup_subagents` + `timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_read` / `timeline_reply`；G3 标题与失败文案都写「期望 27 个」。
- **worker 黑名单 6 项**：`cleanup_subagents`、`subagent`、`subagent_fork`、`subagent_minimal`、`subagent_ptc`、`subagent_preset`；W1 标题已改为按 `UNUSABLE.length` 显示 6 个。PR 的 0.3 `restrict()` 分支保留，`cleanup_subagents` 在两种宿主上都进 deny。
- **合并冲突（2026-12-25 记录）**：唯一应用冲突是 `docs/test/repo-consistency.mjs` 的 G3 保留集断言；`package.json`、`presets/multitask/worker-guard.mjs` 的冲突是本地 CRLF 整文件行尾差异造成的伪冲突，已按语义解决（分别恢复 `"skills"` 与 `cleanup_subagents` 黑名单项），并统一为 LF。
- **宿主未重启，等待 desktop 重启后验收**：当前根会话工具列表仍没有 `cleanup_subagents`，尚未在真实会话/UI 验收；需用户**完全重启 desktop 应用（不是刷新页面）**后再验收。若日志出现 `SUBAGENT-CLEANUP-ENGAGED` 且工具列表出现 `cleanup_subagents`，即修复生效。宿主 DSH 版本 2026-12-25 记录为 0.2.2-rc.5。
- **实际 profile 尚未确认**：web 与 desktop 两套都在。desktop 的 `node_modules\dsh-multitask` 是指向 `E:\dsh-multitask` 的 Junction，重启即读到仓库源码。Web 的 `dsh-multitask` 安装副本 2026-12-25 已同步 26 个文件（lib 4、presets/multitask 14、根/文档 7、skills 1；SHA256 26/26 一致），旧版 1.7.4 备份在 `C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-pr10-20261225-231848`，旧备份 `.backup-cleanup-20261215-165758` 保留；2026-12-26 **只**把修复后的 `lib/subagent-cleanup.js` 复制到 Web profile 并校验 SHA256 与仓库一致（`0B9ECFAFA6ED07B3651592BA3E55DA6D73EE64DDE7F0B76DA17663F5DE8214B5`），其它文件未动。
- **Better Sidebar 补丁与备份**：Web 与 desktop 的 `dsh-better-sidebar\lib\client.js` 是同一硬链接文件（同一 File ID，1,803,508 字节，SHA256 `fccbfe1e...`），两处均有 3 处 `dsh-multitask archive filter` 且 `node --check` 通过；Web 的 `client.js.dsh-multitask.bak` 是未打补丁的原版（1,803,069 字节，SHA256 `c5f6a461...`，0 处标记），已覆盖两处，desktop 无需另建 `.bak`。2026-12-26 未修改 Better Sidebar。

---

## 1. 一句话目标

让模型在用户说「清理残留子代理」时，只清理**当前会话自己**已经结束的子代理：归档其会话、从 Better Sidebar 的任务树里隐藏对应卡片，不删除聊天记录，不影响运行中的子代理，也不碰其他会话。

---

## 2. 为什么不能只做「删除」

先给执行模型三个已经核实过的事实，避免走错方向：

1. **DSH 没有“删除一个子会话”的公开 API。**
   - 宿主提供的是 `workspaces.archiveSession(sessionId, options)`。
   - 归档只把 session id 加入 `workspaceRegistry.archivedSessionIds`，同时去掉 pin，并发出 `workspace/session-archived` 事件。
   - 它不会删除 session 日志，也不会删除子代理 catalog。
   - 源码位置：`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:381-408`（`archiveSession`），`index.ts:354-362`（`archivedSessionIds` getter）。

2. **子代理 catalog 是 append-only 的。**
   - `E:\dsh-multitask\.tmp-asar\pkgs\dsh-subagent\src\catalog.ts` 的投影只处理 `subagent/catalog` 事件，只追加，没有删除事件。
   - 因此，即使把子会话归档，catalog 里的历史条目仍然存在。

3. **Better Sidebar 的任务树直接用 catalog 构建，不读取归档集合。**
   - `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js`
   - `buildTasksModel()` 从 `catalogs[parentId].entries` 生成节点。
   - 原版 `buildChildren()` 只跳过 `seen` 和 side-thread，不跳过已归档的 session。
   - 所以：**只归档不改 UI，任务树仍然会显示残留卡片**。

结论：

> 清理 = 归档 session + 在任务树中过滤 archived id。  
> 两者缺一不可。不要尝试重写 catalog 或删除 session 文件。

---

## 3. 总体设计

```
用户说「清理子代理」
        │
        ▼
cleanup-subagents Skill（触发说明，不后台常驻）
        │  指导模型判断范围、调用工具、汇报结果
        ▼
cleanup_subagents 工具（宿主侧，root-only）
        │  1. listDescendants(root)
        │  2. 跳过 running / already archived
        │  3. 按 depth 从深到浅 archiveSession(id, {stopActivity:false})
        ▼
workspaceRegistry.archivedSessionIds
        │
        ├─► 官方 session 列表：归档会话不再出现
        └─► Better Sidebar：过滤 archived id，任务树卡片消失
```

设计取舍：

- **不做全局设置页**。用户明确说过：设置界面没法精确到「哪个会话、清哪些内容」；让会话清理自己的树更合理。
- **不做后台自动清理守护进程**。清理是用户显式意图；skill 只在用户提到清理时加载，模型再调用工具。
- **工具全局注册、但 root-only**。这样即使某个会话没有启用 Multitask preset，也能清理自己的树；同时 worker 不能归档兄弟。
- **归档而不是删除**。可逆，保留 transcript，符合 DSH 现有生命周期。
- **UI 过滤而不是改 catalog**。catalog 是投影日志，不应为了界面效果破坏持久数据。

---

## 4. 已完成的代码与文件

### 4.1 仓库内（`E:\dsh-multitask`）

| 文件 | 状态 | 作用 |
|---|---|---|
| `lib/subagent-cleanup.js` | 已提交（776786c；2026-12-26 修复注册服务名） | `cleanup_subagents` 工具的完整实现、参数校验、归档逻辑、输出 schema |
| `lib/index.js` | 已提交（776786c） | 动态 import 清理模块；在插件 `apply()` 中调用 `registerSubagentCleanup(ctx, warn)` |
| `presets/multitask/coordinator-guard.mjs` | 已提交（776786c） | 把 `cleanup_subagents` 加入协调者 `DEFAULT_KEEP`（现约第 189 行）；PR 的 5 个 `timeline_*` 与 0.3 兼容保留 |
| `presets/multitask/worker-guard.mjs` | 已提交（776786c） | 把 `cleanup_subagents` 加入 worker 的 `UNUSABLE_IN_WORKERS`（约第 115 行）；保留 PR 的 0.3 `restrict()` 分支 |
| `skills/cleanup-subagents/SKILL.md` | 已提交（776786c） | 模型触发说明与调用规范 |
| `package.json` | 已提交（776786c；版本号由后续 release 提交更新） | `files` 加入 `"skills"`；PR 的 DSH 0.3 版本/引擎/peer 声明保留 |
| `test/subagent-cleanup.mjs` | 仅本地（ignored；2026-12-26 增 C9） | 9 个聚焦用例 C1–C9；`test/` 被 `.gitignore` 忽略，不入库 |
| `docs/test/subagent-cleanup.mjs` | 已提交（776786c；2026-12-26 同步 C9） | 上述测试的公开镜像（仅 `../lib/` → `../../lib/` 路径差异；fake services，不依赖机器） |
| `test/repo-consistency.mjs` | 仅本地 | G3 保留集 27 个名字 |
| `test/worker-guard.mjs` | 仅本地 | worker 黑名单 6 项；W1 标题按 `UNUSABLE.length` 显示 |
| `docs/test/repo-consistency.mjs` | 已提交（776786c） | 与 `test/` 同步 G3 为 27 个名字（PR 的 5 个 `timeline_*` + 本地 `cleanup_subagents`） |
| `docs/test/worker-guard.mjs` | 已提交（776786c） | 同 `test/` 版本；W1 标题、6 项黑名单 |
| `docs/test/README.md` | 已提交（776786c） | 「怎么跑」列表加入 `node docs/test/subagent-cleanup.mjs` |
| `docs/cleanup-subagents-handoff.md` | 已提交（776786c；2026-12-26 更新） | 本文档 |

**仓库卫生（2026-12-25）**：`package.json`、`presets/multitask/worker-guard.mjs`、`docs/test/worker-guard.mjs`、`test/worker-guard.mjs` 本次由 CRLF 统一为 LF；此前工作区的 CRLF 会让 `git diff` 出现整文件噪声，也是 `git stash pop` 时 `package.json`、`presets/multitask/worker-guard.mjs` 产生伪冲突的原因。

**关于 `docs/test/` 的历史漂移**：`docs/test/repo-consistency.mjs` 与 `test/repo-consistency.mjs` 除路径前缀外并非完全一致 —— 本地 `test/` 的 M15 用例已扩展（更多短语 + 分节检查），`docs/test/` 仍是旧版；README §一「差异只有相对路径前缀」的说法不完全成立。本次只同步 G3（27 个名字），未做大规模重构。

### 4.2 已安装到 Web profile

> **2026-12-15 首次安装记录 + 2026-12-25 二次同步已完成**。2026-12-25 已从仓库覆盖同步 26 个文件（lib 4、presets/multitask 14、根/文档 7、skills 1），同步后 26/26 SHA256 与仓库一致；旧安装包已有 `lib/subagent-cleanup.js`、`skills/cleanup-subagents/SKILL.md` 且与仓库一致；相对旧版备份变化的 17 个文件 = PR #10 的 13 个 + 旧安装包既有落后 4 个（`LICENSE`、`interrupt-before-send.mjs`、`preset-dispatch.mjs`、`workspace-acl.mjs`）。安装副本 `node --check` 通过（`lib/index.js`、`lib/subagent-cleanup.js`、`presets/multitask/coordinator-guard.mjs`、`presets/multitask/worker-guard.mjs`）。同步前旧版 1.7.4 已完整备份，原 2026-12-15 备份保留；以下首次安装路径与清单继续保留备查。

**2026-12-26 三次同步（仅注册服务名修复）**：只把修复后的 `lib/subagent-cleanup.js` 覆盖到 Web profile 的 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\lib\subagent-cleanup.js`，SHA256 与仓库一致（`0B9ECFAFA6ED07B3651592BA3E55DA6D73EE64DDE7F0B76DA17663F5DE8214B5`），并已 `node --check` 通过；其它文件未动。desktop 的 `dsh-multitask` 是指向 `E:\dsh-multitask` 的 Junction，自动读到仓库源码。

目标目录：

`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask`

2026-12-15 首次已复制（这些路径均已包含在 2026-12-25 的 26 文件同步清单内）：

- `lib/index.js`
- `lib/subagent-cleanup.js`
- `presets/multitask/coordinator-guard.mjs`
- `presets/multitask/worker-guard.mjs`
- `skills/cleanup-subagents/SKILL.md`
- `package.json`

2026-12-15 首次安装前备份目录（2026-12-25 仍保留）：

`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\.backup-cleanup-20261215-165758`

2026-12-25 二次同步前完整备份（30 文件 / 10 目录 / 1,687,721 字节，逐文件大小一致）：

`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-pr10-20261225-231848`

注意：两次都是**直接覆盖已安装包**，不是 `npm install`。回滚时按目标版本从对应备份目录按相对路径复制回去即可（见 §13.1、§13.5）。

### 4.3 用户技能目录

已安装：

`C:\Users\Senguk\.dsh\skills\cleanup-subagents\SKILL.md`

当前运行中的 DSH 已经扫描到该技能；本会话的 skill catalog 里已经出现 `cleanup-subagents`。这说明技能目录和 frontmatter 是有效的。

### 4.4 Better Sidebar 补丁

文件：

`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js`

备份：

`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js.dsh-multitask.bak`

desktop profile 的同名文件与 web 是**同一硬链接文件**（同一 File ID，1,803,508 字节，SHA256 `fccbfe1e...`），两处均有 3 处 `dsh-multitask archive filter` 且 `node --check` 通过；Web 的 `client.js.dsh-multitask.bak` 是未打补丁的原版（1,803,069 字节，SHA256 `c5f6a461...`，0 处标记），已覆盖两处，desktop 无需另建 `.bak`。

已做三处修改：

1. `buildTasksModel()` 接收 `archivedIds`：
   - 约第 21397 行：
     ```js
     const archivedIds = input.archivedIds ?? /* dsh-multitask archive filter */ new Set();
     ```
2. `buildChildren()` 跳过已归档 catalog entry：
   - 约第 21457–21459 行：
     ```js
     // dsh-multitask archive filter: a cleaned subagent keeps its append-only catalog entry.
     if (archivedIds.has(entry.id)) continue;
     if (seen.has(entry.id)) continue;
     ```
3. `SubagentView` 订阅归档集并传入模型：
   - 约第 27767–27769 行：
     ```js
     const archivedList = useArchivedSessionIds(ctx);
     // dsh-multitask archive filter
     const archivedIds = (0, react.useMemo)(() => new Set(archivedList), [archivedList]);
     ```
   - 约第 27818–27838 行：`buildTasksModel({ ..., archivedIds, ... })`，并加入 `useMemo` 依赖。

补丁标记字符串：

`dsh-multitask archive filter`

检查补丁是否还在：

```powershell
Select-String -Path 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js' -Pattern 'dsh-multitask archive filter'
```

应出现 3 处左右（至少包含 `buildTasksModel`、`buildChildren`、`SubagentView` 三处）。

语法检查已通过：

```powershell
node --check 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js'
```

---

## 5. 工具契约

### 5.1 名称

`cleanup_subagents`

### 5.2 参数

```json
{
  "dry_run": false,
  "names": ["git-commits-5", "reviewer/checker"]
}
```

- `dry_run`：可选，布尔。只扫描和报价，不归档。
- `names`：可选，字符串数组。按 `list_agents` 显示的路径名或 session id 匹配。省略则清理全部已结束后代。
- 最多 512 个名字。
- 未知参数直接报错，不静默忽略。

### 5.3 返回字段

```json
{
  "root": "root-session-id",
  "dryRun": false,
  "scanned": 84,
  "eligible": 80,
  "cleaned": 80,
  "alreadyArchived": 0,
  "skippedRunning": 4,
  "remaining": 4,
  "archived": [{ "name": "reviewer/checker", "sessionId": "..." }],
  "failed": [{ "name": "...", "sessionId": "...", "reason": "..." }]
}
```

渲染文本使用下划线字段名，便于模型阅读：

```xml
<cleanup_subagents root="..." dry_run="false" scanned="84" eligible="80" cleaned="80" already_archived="0" skipped_running="4" remaining="4">
  <archived name="..." session="..."/>
  <failed name="..." session="..." reason="..."/>
</cleanup_subagents>
```

### 5.4 行为约束

- 仅根会话/主会话可调用；`exec.agent.id !== root` 时直接报错。
- 运行中的子代理跳过，不调用 `archiveSession`。
- 归档顺序按 `path` 深度从深到浅，避免父节点先归档后子树不可达。
- 每次归档使用 `{ stopActivity: false }`，不强行停止任务。
- 已归档项计入 `alreadyArchived`，不重复调用。
- 失败项写入 `failed`，继续处理其他项。
- 清理后用新的 `listDescendants` + `archivedSessionIds` 计算 `remaining`。

### 5.5 关键实现位置

`E:\dsh-multitask\lib\subagent-cleanup.js`：

- `archivedIdsOf(workspaces)`：第 181 行。同时兼容：
  - 宿主服务 getter：`workspaceRegistry.archivedSessionIds`（调用时参数名仍是 `workspaces`）
  - 客户端式快照：`workspaces.list.getSnapshot().archivedSessionIds`
- `createSubagentCleanupTool(services)`：第 296 行；内部参数名保留 `workspaces` 作为兼容名。
- `registerSubagentCleanup(ctx, warn)`：第 412 行；使用 `ctx.inject(['tools', 'subagents', 'workspaceRegistry', 'agents'])` 延迟注册（第 418 行），回调里把 `child.workspaceRegistry` 作为 `workspaces` 传给工具工厂（第 429 行）。
- 服务名依据：`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:211`（`super(ctx, 'workspaceRegistry')`）、`:360`（`archivedSessionIds` getter）、`:381`（`archiveSession`）。`workspaces` 只是浏览器客户端 `dsh-api-workspace-controller` 的服务名，不能用于宿主 `ctx.inject`。

`E:\dsh-multitask\lib\index.js`：

- `cleanupSpecifier`：第 43 行。
- 动态 import 与失败降级：第 61–68 行。
- `registerSubagentCleanup(ctx, warn)` 调用：第 1183 行。

---

## 6. Skill 契约

文件：

`E:\dsh-multitask\skills\cleanup-subagents\SKILL.md`

已安装到：

`C:\Users\Senguk\.dsh\skills\cleanup-subagents\SKILL.md`

frontmatter：

```yaml
---
name: cleanup-subagents
description: Use when the user wants to clean up, clear, hide or remove residual/finished subagents or their task cards from the current session ...
---
```

触发语义：

- 「清理子代理」
- 「清掉这些残留子代理」
- 「清空子代理任务树」
- 「remove finished subagents」
- 用户贴图并指出右侧任务树一堆旧卡片

Skill 的执行规则：

1. 不先反问许可，直接清理。
2. 用户没点名：`cleanup_subagents({})`。
3. 用户点名：先用 `list_agents` 取准确 name，再传 `names`。
4. 用户只想预览：`dry_run: true`。
5. 汇报 `scanned / cleaned / skipped_running / remaining`，并说明这是归档而非删除。
6. 不直接调用 `archiveSession` 清理任意会话。

---

## 7. 验证结果（截至 2026-12-15 16:58 +08:00）

### 7.1 已通过

| 检查 | 命令 | 结果 |
|---|---|---|
| 清理工具单元测试 | `node test/subagent-cleanup.mjs` | **8/8 passed** |
| 仓库一致性 | `node test/repo-consistency.mjs` | **53/53 通过** |
| worker 工具面 | `node test/worker-guard.mjs` | **9/9 通过** |
| 清理模块语法 | `node --check lib/subagent-cleanup.js` | 通过 |
| Better Sidebar 语法 | `node --check ...\dsh-better-sidebar\lib\client.js` | 通过 |
| 技能扫描 | 当前会话 catalog | 已出现 `cleanup-subagents` |

测试覆盖：

- C1 全部清理，跳过 running，`remaining` 收敛。
- C2 深层优先归档。
- C3 `names` 过滤，未知名字进入 `failed`。
- C4 `dry_run` 不产生归档。
- C5 非根会话拒绝。
- C6 已归档不重复、失败如实上报。
- C7 读取宿主 `workspaceRegistry.archivedSessionIds` getter。
- C8 非法参数拒绝。

### 7.2 安装同步状态与剩余未完成项

- **注册服务名 bug 已修复，等待 desktop 重启后验收**：`registerSubagentCleanup` 已改为注入宿主服务 `workspaceRegistry`（原 `workspaces` 是客户端服务名，导致 inject 回调不触发、工具未注册且无警告）；C9 覆盖注册路径，详见 §7.4。
- **Web 与 desktop 两处安装副本均已与仓库一致**：Web 已于 2026-12-25 同步 26 个文件，26/26 SHA256 一致；2026-12-26 仅同步修复后的 `lib/subagent-cleanup.js`（SHA256 一致）；desktop 的 `dsh-multitask` 通过 Junction 指向 `E:\dsh-multitask`，自动读到仓库源码。
- **宿主进程尚未重启**。`cleanup_subagents` 是宿主插件注册的工具，浏览器刷新不会重新加载 `lib/index.js`；需要完全重启 DSH desktop 应用（或对应宿主进程）。
- **实际提供 GUI 的 profile（web / desktop）尚未确认**。
- **尚未在真实 84 个子代理的会话里跑过 `dry_run`**。
- **尚未在真实 UI 里确认卡片消失**。
- **skill 触发尚未在真实新会话中验收**。
- Better Sidebar 是直接改 `node_modules`，升级 `dsh-better-sidebar` 会覆盖补丁。

以上是执行模型接下来要完成的验收，不是设计缺口。

---

## 7.3 合并 PR #10 后的复测（2026-12-25）

| 检查 | 结果 |
|---|---|
| `node --check lib/index.js`、`lib/subagent-cleanup.js`、`docs/test/repo-consistency.mjs`、`docs/test/subagent-cleanup.mjs` | 全部通过 |
| `node test/subagent-cleanup.mjs` | 8/8 passed |
| `node test/repo-consistency.mjs` | 53 条断言组，53 通过，0 失败（G3 期望 27 个名字） |
| `node test/worker-guard.mjs` | 9/9 通过（W1 6 个委派工具） |
| `node docs/test/subagent-cleanup.mjs` | 8/8 passed |
| `node docs/test/repo-consistency.mjs` | 53 通过，0 失败 |
| `node docs/test/worker-guard.mjs` | 9/9 通过 |
| `node docs/test/dsh-0.3-compat.mjs` | 9/9 passed |
| `node docs/test/timeline-worker-reporting.mjs` | 2/2 passed |
| `node docs/test/coordinator-prompt-contract.mjs` | 17/17 passed |
| `node docs/test/compaction-settings.mjs` | **23/24，C7a FAIL（已知既有失败，未修）** |
| `node docs/test/task-key.mjs` | **20 组 / 14 通过 / 6 失败（T2、T2b、T5、T5b、A2、A3；已知既有失败，未修）** |

---

## 7.4 2026-12-26 注册服务名修复与复测

**根因诊断**

- `lib/subagent-cleanup.js` 的 `registerSubagentCleanup` 原来写的是 `ctx.inject(['tools', 'subagents', 'workspaces', 'agents'], ...)`，回调内读取 `child.workspaces`。
- 宿主真实 Cordis 服务名是 `workspaceRegistry`：`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:211` 为 `super(ctx, 'workspaceRegistry')`，`archivedSessionIds` getter 在第 360 行，`archiveSession(sessionId, options)` 在第 381 行。
- `workspaces` 只是浏览器客户端 `dsh-api-workspace-controller` 的服务名。宿主侧没有 `workspaces` 服务，inject 的依赖集合永远不满足，回调不触发，`tools.register` 从未执行；因为不抛错，日志中也没有警告。旧测试只覆盖 `createSubagentCleanupTool` 的执行路径，未覆盖 `registerSubagentCleanup` 的注册路径，因此漏网。

**修复**

- `lib/subagent-cleanup.js`：`ctx.inject(['tools', 'subagents', 'workspaceRegistry', 'agents'], ...)`（第 418 行）；`workspaces: child.workspaceRegistry`（第 429 行）。
- 保留 `createSubagentCleanupTool({ workspaces })` 的内部参数名，`archivedIdsOf` 继续同时兼容宿主 getter 与客户端快照；相关注释已更新为说明宿主服务是 `workspaceRegistry`、`workspaces` 仅为客户端服务名/内部兼容名。

**C9 回归测试（注册路径）**

- `test/subagent-cleanup.mjs` 新增 C9「注册路径：按宿主服务名 workspaceRegistry 注入并注册工具」，并镜像到 `docs/test/subagent-cleanup.mjs`（两份仅 import 路径 `../lib/subagent-cleanup.js` → `../../lib/subagent-cleanup.js` 不同）。
- 伪 `ctx.inject` 模拟 Cordis 语义：只提供真实宿主服务集合 `{ tools, subagents, workspaceRegistry, agents }`（不提供 `workspaces`），仅当请求的每个依赖都存在时才调用回调。
- 断言：注入依赖含 `workspaceRegistry`、不含 `workspaces`；无 warn；`tools.register` 调用 1 次且工具名为 `cleanup_subagents`；`logger.info` 记录 `SUBAGENT-CLEANUP-ENGAGED`；执行已注册工具确认 `workspaceRegistry.archiveSession` 归档已结束的 `done-a`、跳过 running 的 `running-b`，并正常读取 `workspaceRegistry.archivedSessionIds` getter。
- 判别力验证：把新测试放到临时目录、配合 `git show HEAD:lib/subagent-cleanup.js` 的修复前版本运行，结果 `subagent-cleanup: 8/9 passed`、C9 FAIL：`注入依赖必须包含 workspaceRegistry：tools,subagents,workspaces,agents`；修复后 9/9。临时目录已删除，未污染仓库。

**2026-12-26 复测结果**

| 检查 | 结果 |
|---|---|
| `node --check lib/subagent-cleanup.js` | 通过 |
| `node test/subagent-cleanup.mjs` | **9/9 passed**（C1–C9） |
| `node docs/test/subagent-cleanup.mjs` | **9/9 passed** |
| `node test/repo-consistency.mjs` | **53 通过，0 失败** |
| `node docs/test/repo-consistency.mjs` | **53 通过，0 失败** |
| `node docs/test/dsh-0.3-compat.mjs` | **9/9 passed** |
| `node docs/test/worker-guard.mjs` | **9/9 通过** |

**同步与推送**

- Web profile：只把修复后的 `lib/subagent-cleanup.js` 复制到 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\lib\subagent-cleanup.js`，SHA256 与仓库一致；其它文件未动。desktop Junction 自动读到仓库源码。
- 本地 main 先 FF 到远端 `d10c746`，再提交 2026-12-26 修复并普通 push 到 `dsh-multitask/main`（未 force）。推送后 `bump.yml` 可能再追加 release 提交，属正常现象。
- 仍需用户完全重启 desktop 应用（不是刷新页面）后验收；若日志出现 `SUBAGENT-CLEANUP-ENGAGED`、工具列表出现 `cleanup_subagents` 即修复生效。

---

## 8. 执行步骤（从当前状态继续）

> **截至 2026-12-26**：PR #10 已由用户在 GitHub 合并（merge commit `b512e04`）；cleanup 提交 `776786c` 已提交并 push；远端随后有自动发布提交 `be67a76`（1.7.5）与 `d10c746`（1.7.6），并已 FF 同步到本地 `main`。2026-12-26 的注册服务名修复（`workspaces` → `workspaceRegistry`）与 C9 回归测试已进入本地 `main` 并普通 push 到 `dsh-multitask/main`（未 force）。期望计数：协调者保留集 **27** 个、`repo-consistency` 的 G3 期望 **27** 个名字、worker 黑名单 **6** 项。
> 2026-12-26：Web 只同步了修复后的 `lib/subagent-cleanup.js`（SHA256 与仓库一致）；desktop 的 `dsh-multitask` 为指向 `E:\dsh-multitask` 的 Junction。**重启宿主属于用户操作**，执行模型只做重启前后的核对与验收；仍需用户完全重启 desktop 应用并确认实际提供 GUI 的是哪个 profile。

### Step 0：确认工作区与安装副本

```powershell
cd E:\dsh-multitask
Get-Item lib\subagent-cleanup.js, skills\cleanup-subagents\SKILL.md
Get-Item 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\lib\subagent-cleanup.js'
Get-Item 'C:\Users\Senguk\.dsh\profiles\desktop\node_modules\dsh-multitask'
Get-Item 'C:\Users\Senguk\.dsh\skills\cleanup-subagents\SKILL.md'
```

确认安装副本与工作区文件内容一致：

```powershell
$a = Get-FileHash 'E:\dsh-multitask\lib\subagent-cleanup.js' -Algorithm SHA256
$b = Get-FileHash 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\lib\subagent-cleanup.js' -Algorithm SHA256
$a.Hash -eq $b.Hash
```

> 注意（2026-12-25）：Web 与 desktop 两处安装副本均已与仓库一致。Web 已同步 26 个文件并完成 26/26 SHA256 校验；desktop 的 `dsh-multitask` 是指向 `E:\dsh-multitask` 的 Junction，关键文件哈希一致。上面这条 hash 比较应显示 `True`；仍需用户重启宿主并确认实际提供 GUI 的是哪个 profile。

### Step 1：重跑测试

```powershell
cd E:\dsh-multitask
node --check lib\index.js
node --check lib\subagent-cleanup.js
node test\subagent-cleanup.mjs
node test\repo-consistency.mjs
node test\worker-guard.mjs
node docs\test\subagent-cleanup.mjs
node docs\test\repo-consistency.mjs
node docs\test\worker-guard.mjs
node docs\test\dsh-0.3-compat.mjs
node docs\test\timeline-worker-reporting.mjs
node docs\test\coordinator-prompt-contract.mjs
```

期望（2026-12-26 实测）：

- `test/`：cleanup 9/9（含 C9）；repo-consistency 53/53（G3 期望 27 个名字）；worker-guard 9/9（W1 6 个委派工具）
- `docs/test/` 镜像：9/9（含 C9）、53/53、9/9
- `dsh-0.3-compat` 9/9；`timeline-worker-reporting` 2/2；`coordinator-prompt-contract` 17/17
- 已知既有失败、不属于本次验收：`docs/test/compaction-settings.mjs`（23/24，C7a）与 `docs/test/task-key.mjs`（20 组 / 14 过 / 6 失败）

如果 `repo-consistency` 报保留集数量不对，先检查 `coordinator-guard.mjs` 的 `DEFAULT_KEEP` 是否恰好 27 个名字（原 21 + `cleanup_subagents` + 5 个 `timeline_*`）；不要为了让测试变绿而改测试期望。

### Step 2：确认 Better Sidebar 补丁

按实际 profile（web 或 desktop）选 `$p`。Web 与 desktop 的 `client.js` 是同一硬链接文件；Web 的 `client.js.dsh-multitask.bak` 是未打补丁的原版，已覆盖两处，无需另建 `.bak`（本次未改任何 profile 文件）：

```powershell
$p = 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js'   # desktop 换成 profiles\desktop\...
(Select-String -Path $p -Pattern 'dsh-multitask archive filter').Count
node --check $p
```

期望：至少 3 处标记，语法通过。

如果补丁不存在（例如刚升级过 Better Sidebar），按第 9 节重新打补丁。

### Step 3：重启宿主（用户操作）

**重启宿主属于用户操作**，执行模型不自行启动/停止/重启进程。本轮用户使用 desktop，需完全退出并重新打开 DSH desktop 应用（不是刷新页面）：

- 关闭并重新打开 DSH desktop 应用；
- 或若实际运行的是 `dsh web`，停止当前 `dsh web` 进程后重新执行启动命令。

不要只刷新浏览器页面。重启后需要确认：

- 当前会话工具列表中出现 `cleanup_subagents`；
- 已确认实际提供 GUI 的 profile；该 profile 的安装副本与仓库一致（web 为已同步副本，desktop 为指向仓库的 Junction）；
- 该 profile 的 Better Sidebar 补丁仍在（3 处标记，`node --check` 通过）；Web 的 `client.js.dsh-multitask.bak` 是两处共享的硬链接回滚点，无需另建备份；
- 或宿主日志出现：
  `dsh-multitask: SUBAGENT-CLEANUP-ENGAGED — registered cleanup_subagents`

如果重启后仍没有工具：

1. 检查 profile 的 `package.json` 是否仍把 `dsh-multitask` 放在 `dsh.profile.bundles`。
2. 检查安装副本的 `lib/index.js` 是否包含 `registerSubagentCleanup`。
3. 检查 DSH 日志里是否有 `subagent cleanup module failed to load`。
4. 确认实际提供当前 GUI 的是哪个 profile（`web` 还是 `desktop`），以及它的安装副本是否与仓库一致。
5. 确认安装副本的 `lib/subagent-cleanup.js` 中注入的是 `workspaceRegistry` 而不是 `workspaces`（2026-12-26 修复）。

### Step 4：在目标会话里 dry run

打开那个有 84 个子代理的会话，对模型说：

> 先 dry run 看看会清掉哪些子代理

模型应调用：

```json
cleanup_subagents({ "dry_run": true })
```

检查返回：

- `scanned` 接近截图里的 84；
- `eligible + alreadyArchived + skippedRunning` 与 `scanned` 大致对上；
- `archived` 列表里是已完成子代理，不包含当前正在跑的任务；
- `remaining` 在 dry run 下等于未归档数量。

如果 `scanned` 是 0：

- 确认当前会话是根会话，不是子代理；
- 确认 `list_agents` 能看到子代理；
- 检查 `subagents.listDescendants(root)` 是否返回行。

### Step 5：执行清理

```json
cleanup_subagents({})
```

或者用户点名：

```json
cleanup_subagents({ "names": ["git-commits-5", "reviewer/checker"] })
```

期望：

- `cleaned` 等于可清理数量；
- `skippedRunning` 只包含真正还在跑的子代理；
- `failed` 为空；若有失败，逐条读 `reason`。

### Step 6：验证 UI

刷新页面，打开同一会话的 Better Sidebar 任务树。

验收：

- 已清理的子代理卡片消失；
- 当前运行的子代理仍在；
- 主会话节点仍在；
- 没有出现重复节点或空分组；
- 切换树/列表模式后仍然不出现。

如果卡片还在：

1. 确认 `archivedIds` 里确实有这些 session id：
   ```powershell
   # 可用工具/服务侧检查，或看 cleanup 返回的 archived[].sessionId
   ```
2. 确认 Better Sidebar 补丁三处都在。
3. 强制刷新浏览器缓存（Ctrl+F5）。
4. 检查浏览器控制台是否有 `useArchivedSessionIds is not defined` 或 React hooks 顺序错误。
5. 检查是否加载了另一个 Better Sidebar 副本（profile 路径、桌面内置路径）。

### Step 7：验证 skill 触发

新开一轮对话，直接说：

> 把这些残留子代理清掉

期望模型：

1. 自动加载/遵循 `cleanup-subagents`；
2. 先判断是否要点名；
3. 调用 `cleanup_subagents`；
4. 汇报 `scanned / cleaned / skipped_running / remaining`；
5. 明确说明是归档，不是删除。

不要要求用户手动输入工具名；skill 的价值就是让模型自己选对工具。

---

## 9. Better Sidebar 补丁的重打方法

如果 `dsh-better-sidebar` 升级后补丁丢失，按下面步骤重打。先备份：

```powershell
$p = 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js'
Copy-Item $p "$p.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
```

然后确认三个锚点仍存在：

```powershell
Select-String -Path $p -Pattern 'function buildTasksModel\(input\)'
Select-String -Path $p -Pattern 'for \(const entry of entries\) \{'
Select-String -Path $p -Pattern 'function SubagentView\(props\)'
```

用 Node 脚本做精确替换（不要用会误伤全局的正则）：

```js
import fs from 'node:fs'

const p = 'C:/Users/Senguk/.dsh/profiles/web/node_modules/dsh-better-sidebar/lib/client.js'
let s = fs.readFileSync(p, 'utf8')

const rep = (from, to) => {
  const count = s.split(from).length - 1
  if (count !== 1) throw new Error(`expected 1 match, got ${count}: ${from.slice(0, 80)}`)
  s = s.replace(from, to)
}

rep(
  'const { byId, catalogs, rootId, currentSessionId, live, runs, teamMembers, folded, foldedIds } = input;',
  'const { byId, catalogs, rootId, currentSessionId, live, runs, teamMembers, folded, foldedIds } = input;\n\t\t\tconst archivedIds = input.archivedIds ?? /* dsh-multitask archive filter */ new Set();',
)

rep(
  '\t\t\t\tfor (const entry of entries) {\n\t\t\t\t\tif (seen.has(entry.id)) continue;',
  '\t\t\t\tfor (const entry of entries) {\n\t\t\t\t\t// dsh-multitask archive filter: a cleaned subagent keeps its append-only catalog entry.\n\t\t\t\t\tif (archivedIds.has(entry.id)) continue;\n\t\t\t\t\tif (seen.has(entry.id)) continue;',
)

rep(
  '\t\t\tconst sessions = ctx.sessions;\n\t\t\tconst list = (0, react.useSyncExternalStore)',
  '\t\t\tconst sessions = ctx.sessions;\n\t\t\tconst archivedList = useArchivedSessionIds(ctx);\n\t\t\t// dsh-multitask archive filter\n\t\t\tconst archivedIds = (0, react.useMemo)(() => new Set(archivedList), [archivedList]);\n\t\t\tconst list = (0, react.useSyncExternalStore)',
)

rep(
  '\t\t\t\tbyId,\n\t\t\t\tcatalogs,\n\t\t\t\trootId,\n\t\t\t\tcurrentSessionId: sessionId,',
  '\t\t\t\tbyId,\n\t\t\t\tcatalogs,\n\t\t\t\tarchivedIds,\n\t\t\t\trootId,\n\t\t\t\tcurrentSessionId: sessionId,',
)

rep(
  '\t\t\t\tbyId,\n\t\t\t\tcatalogs,\n\t\t\t\trootId,\n\t\t\t\tsessionId,',
  '\t\t\t\tbyId,\n\t\t\t\tcatalogs,\n\t\t\t\tarchivedIds,\n\t\t\t\trootId,\n\t\t\t\tsessionId,',
)

fs.writeFileSync(p, s)
console.log('patched')
```

然后：

```powershell
node --check $p
```

如果 `buildTasksModel` 的调用参数顺序变了，不要机械套上面的字符串，按语义找：

- `const model = ... buildTasksModel({`
- 传入 `archivedIds`
- 在 `useMemo` 依赖数组里加 `archivedIds`

如果 Better Sidebar 未来自己支持 archived 过滤，优先删掉本地补丁，改用上游能力。

---

## 10. 验收清单

执行模型完成时，逐项打勾：

- [ ] `cleanup_subagents` 在当前会话可用。
- [ ] `dry_run` 能扫描到目标会话的子代理。
- [ ] 运行中的子代理没有被归档。
- [ ] 已结束的子代理被归档，`remaining` 下降。
- [ ] Better Sidebar 任务树不再显示已清理卡片。
- [ ] 官方 session 列表不再显示已归档会话。
- [ ] 其他会话的子代理没有被碰。
- [ ] skill 能被「清理子代理」触发。
- [ ] 没有删除任何 transcript / session 文件。
- [ ] 回滚路径明确：备份目录 + Better Sidebar `.bak`。

---

## 11. 边界与红线

这些是执行时最容易犯的错：

1. **不要把“清理”实现成删除会话文件。**
   DSH 的 session/catalog 是持久记录；删除会破坏归档、恢复、审计和 UI。只允许 `archiveSession`。

2. **不要直接调用 `archiveSession` 清理任意 id。**
   必须走 `cleanup_subagents`，由工具做 root-only、running 检查、深度排序。

3. **不要对运行中的子代理调用归档。**
   工具已经跳过；不要为了“清干净”改成 `stopActivity: true`，除非用户明确要求停止任务。

4. **不要归档根会话。**
   root 是当前会话本身，清理只处理 descendants。

5. **不要跨会话清理。**
   工具只接受 `listDescendants(root)` 的结果；不要根据截图里的名字去全局搜 session。

6. **不要重写 catalog。**
   append-only 是宿主契约；UI 过滤已经能解决显示问题。

7. **不要改 DSH 核心源码。**
   本方案只改插件、profile 安装副本和 Better Sidebar 的客户端 bundle。

8. **不要全局隐藏所有子代理。**
   只过滤 `archivedSessionIds`，运行中和未归档的必须保持可见。

9. **不要跳过备份。**
   Better Sidebar 是第三方包；升级/回滚都需要 `.bak`。

10. **不要把 skill 做成后台定时器。**
    用户要的是“提到时加载”，不是每轮自动扫描。自动清理会误伤正在运行的任务。

---

## 12. 已知失败模式与排查

| 现象 | 最可能原因 | 处理 |
|---|---|---|
| 重启后没有 `cleanup_subagents` | 宿主没真正重启 / 安装副本与仓库不一致 / 模块 import 失败 / 曾因注入 `workspaces` 导致回调不触发（2026-12-26 已修复为 `workspaceRegistry`） | 看宿主日志是否有 `SUBAGENT-CLEANUP-ENGAGED`；核对 `lib/index.js`、`lib/subagent-cleanup.js` 和安装副本 hash；确认 inject 的是 `workspaceRegistry` |
| `scanned=0` | 当前是子代理 / `listDescendants` 没返回 / root 解析错 | 用 `list_agents` 确认根；检查 `rootOf` |
| `archiveSession` 报 active | `agents.get(id).status` 不是 running，但宿主活动 waterfall 仍认为活跃 | 等任务结束再跑；不要强停 |
| `remaining` 不降 | 归档失败 / 读到旧 archived 集合 | 看 `failed[].reason`；确认 `archivedIdsOf` 读的是宿主 getter |
| UI 卡片还在 | Better Sidebar 补丁丢失 / 缓存 / 另一个副本 | 查 3 处标记；Ctrl+F5；查加载路径 |
| 技能不触发 | 用户技能目录没装 / frontmatter 错 / 模型没加载 | 检查 `~/.dsh/skills/cleanup-subagents/SKILL.md`；重启；看 skill catalog |
| 清理后树出现孤儿节点 | 只清了父节点，没清子节点 / UI 过滤只跳过单节点 | 工具深度优先；确认 `archivedIds` 包含子节点 |
| 误清其他会话 | 用了全局 session 搜索 / 直接 archive | 回滚：官方归档列表取消归档；严格走工具 |

---

## 13. 回滚

### 13.1 回滚插件安装副本

```powershell
$backup = 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\.backup-cleanup-20261215-165758'
$dst = 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask'
Copy-Item -Recurse -Force "$backup\*" $dst
```

新增的 `lib/subagent-cleanup.js` 和 `skills/` 如果也要移除，手动删除。

### 13.2 回滚 Better Sidebar

```powershell
$p = 'C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js'
Copy-Item "$p.dsh-multitask.bak" $p -Force
node --check $p
```

### 13.3 回滚技能

删除：

`C:\Users\Senguk\.dsh\skills\cleanup-subagents\SKILL.md`

（可选）删除空目录 `cleanup-subagents`。

### 13.4 取消归档

在 DSH 的归档会话列表里恢复对应 session。注意：恢复只影响归档集合，不会重建已删除的 catalog；本方案没有删除 catalog，所以恢复后卡片应重新出现。

### 13.5 回滚 2026-12-25 的 PR #10 本地合并与工作区改动

- **合并前 HEAD（历史）**：`70d677d33b279352c0707f85e7b3038a27818c69`。当时 main 只做了 FF；该 reset 未执行，当前远端已含后续提交，回滚已推送内容请用 `git revert`（不要 force push）。
- **WIP 备份目录**：`E:\dsh-multitask\.tmp-pr10-wip\`（被 `.gitignore` 的 `.tmp-*` 忽略）——含合并前 `git diff --binary` 的 `wip.patch`、`status.txt`、`diffstat.txt`、`subagent-cleanup.js`、`cleanup-subagents-handoff.md`、`skills/`。
- **Web 安装副本同步前备份（2026-12-25）**：`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-pr10-20261225-231848`（30 文件 / 10 目录 / 1,687,721 字节，逐文件大小一致；内容为同步前的 1.7.4 安装副本）。回滚安装副本时从该目录按相对路径复制回 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask`；2026-12-15 旧备份 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\.backup-cleanup-20261215-165758` 仍保留，可按需回滚到更早状态。
- **Better Sidebar 回滚点**：`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-better-sidebar\lib\client.js.dsh-multitask.bak` 是未打补丁的原版（1,803,069 字节，SHA256 `c5f6a461...`，0 处标记）。Web 与 desktop 的 `client.js` 是同一硬链接文件，因此这一个 `.bak` 同时覆盖两处，desktop 无需另建。
- **stash**：`stash@{0}`（`On main: pre-pr10-cleanup-wip`）仍保留。`git stash pop` 因冲突未删除它，内含合并前完整 WIP（CRLF 原样）；确认不再需要时由用户自行处理。
- **远端（2026-12-26 更新）**：上述本地改动后来均已提交并 push。远端 `dsh-multitask/main` 现包含 PR #10 合并（`b512e04`）、cleanup 提交（`776786c`）、自动发布提交 `be67a76`（1.7.5）/ `d10c746`（1.7.6）以及 2026-12-26 的注册修复提交。已推送内容不要用 reset 改写；如需回滚请 `git revert` 对应提交。

---

## 14. 后续可做（不在本次范围）

- 把 Better Sidebar 的 archived 过滤提交上游，避免本地补丁。
- 给 `cleanup_subagents` 增加 `older_than` / `status` 过滤，支持只清“完成超过 N 天”的。
- 在工具输出里增加 `archived` 的路径名，便于模型向用户逐条解释。
- 给 skill 增加“清理前先 dry run”的默认策略（当前是用户可选）。
- 把安装步骤做成 profile 级脚本，避免手工复制。

---

## 15. 给执行模型的最后一段话

这不是“把卡片从 DOM 里删掉”的纯前端问题。真正的链路是：

**root-only 工具归档 session → workspaceRegistry 记录 archived id → Better Sidebar 用同一个 archived id 过滤 catalog 节点。**

如果你只做其中一层，用户会看到“工具说清理成功，但树里还在”或“树里没了，官方列表还在”。两层都验证，再交付。
