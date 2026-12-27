# 残留子代理清理方案（交接文档）

> 交接对象：没有本会话上下文的执行模型  
> 目标环境：Windows + DSH Web GUI `http://127.0.0.1:3080`  
> 当前工作区：`E:\dsh-multitask`  
> 当前 DSH 实现：`D:\DSH\resources\app.asar\dsh\`  
> 候选 profile：`C:\Users\Senguk\.dsh\profiles\web` 与 `C:\Users\Senguk\.dsh\profiles\desktop`（实际尚未确认）

---

## 当前状态（2026-12-26 / 2026-12-27）

> 历史说明：§7.5、§7.6 记录的是 2026-12-26 的旧实现（默认 25、0=关闭、steer 优先、块级 `autoCleanup` 等）；2026-12-27 起以 §7.7、`README*` 与 `docs/DESIGN*` 为准。基线提交为 `9eed8c6`（模型判定 steer 版）。

- **cleanup 代码已提交并推送**：cleanup 提交 `776786cf7e2f86cfe7867dfb06f89111f202f043`（`lib/subagent-cleanup.js`、skill、测试镜像与本文档等）已在 `dsh-multitask/main`。PR #10 已由用户在 GitHub 合并（merge commit `b512e04`）；远端随后含自动发布提交 `be67a76`（1.7.5）与 `d10c746`（1.7.6，`chore(release): bump version to 1.7.6`）。本地 `main` 已用 `git merge --ff-only` 对齐 `d10c746`。此后任何 push 后 `.github/workflows/bump.yml` 仍可能自动追加 `chore(release): bump version to x.y.z` 提交，属正常现象。
- **2026-12-26 修复注册服务名 bug**：`lib/subagent-cleanup.js` 的 `registerSubagentCleanup` 原来写的是 `ctx.inject(['tools', 'subagents', 'workspaces', 'agents'], ...)` 并读取 `child.workspaces`；宿主真实 Cordis 服务名是 `workspaceRegistry`（`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:211` 为 `super(ctx, 'workspaceRegistry')`，`:360` 为 `archivedSessionIds` getter，`:381` 为 `archiveSession`），`workspaces` 只是浏览器客户端 `dsh-api-workspace-controller` 的服务名。因此宿主侧 inject 回调永不触发，`tools.register` 从未执行，工具未注册且日志无警告。现改为注入 `workspaceRegistry`，并以 `child.workspaceRegistry` 作为工具工厂的 `workspaces` 内部参数。同时新增 C9 注册路径回归测试并镜像到 `docs/test/subagent-cleanup.mjs`（两份仅 import 路径不同）。
- **2026-12-26 新增子代理自动清理（本地已改，待协调者提交；尚未推送）**：Multitask 设置页在「子代理停滞看门狗」与「子代理上下文压缩」之间新增「子代理自动清理」卡（`multitask.autoCleanup.threshold`，默认 **25**，`0` 关闭）。宿主 `lib/index.js` 新增第 4 个 volatile 字段 `autoCleanup` 及 `normalizeAutoCleanupSettings` / `readAutoCleanup`；`lib/subagent-cleanup.js` 在手动 `cleanup_subagents` 之外新增 `createSubagentAutoCleanup` / `registerSubagentCleanup` 的 watcher 注册与事件监听。详见 §7.5。参考依据：`E:\dsh-multitask\.tmp-asar\pkgs\dsh-subagent\lib\index.js:2015`（`subagent/start`）、`:2172`（`subagent/end`，携带 `stopReason` 与 `parentSessionId`）、`subagent-watchdog.mjs:551` 的 `ctx.effect(() => () => …)` 用法、`approval-gate.mjs:2659` 的 `ctx.on(..., { global: true })` 用法。
- **测试结果（2026-12-26）**：`test/subagent-cleanup.mjs` 9/9（C1–C9，含 C9）；`docs/test/subagent-cleanup.mjs` 9/9；`test/repo-consistency.mjs` 53/53；`docs/test/repo-consistency.mjs` 53/53；`docs/test/dsh-0.3-compat.mjs` 9/9；`docs/test/worker-guard.mjs` 9/9；`node --check lib/subagent-cleanup.js` 通过。C9 判别力已验证：用修复前的 `lib/subagent-cleanup.js`（`git show HEAD` 临时副本）跑新测试为 8/9、C9 FAIL（`注入依赖必须包含 workspaceRegistry：tools,subagents,workspaces,agents`）。已知既有失败与本次无关、未修改被测代码：`docs/test/compaction-settings.mjs` 23/24（C7a golden 指纹不符）；`docs/test/task-key.mjs` 20 组 / 14 过 / 6 失败（T2、T2b、T5、T5b、A2、A3）。
- **2026-12-27 自动清理设置改造（本地工作区已改，待协调者提交）**：`autoCleanup` 现为 `{ enabled, threshold, modelDecides }`，默认 `{ enabled: true, threshold: 0, modelDecides: false }`。`enabled: false` 是唯一的关闭开关（手动 `cleanup_subagents` 保持可用）；`threshold: 0` 表示 auto = 并行上限 + 1（默认 8 → 9），有效阈值 `enabled === false ? 0 : Math.max(threshold > 0 ? threshold : maxActive + 1, maxActive + 1)`；旧保存的自定义阈值与 `modelDecides` 原样保留，缺 `enabled` 视为 true。设置面板新增总开关（关闭时折叠阈值、模型开关与详细说明）、阈值 auto 显示当前最低有效值并可清空/填 0 恢复跟随、精简卡片文案、模型开关确认弹窗说明通知卡机制与额外 token。模型判定**不再调用独立 LLM、不读取/复制对话上下文**：达到阈值时构造冻结的 `subagent-settled` / `form:'notice'` 通知消息注入主对话（`idle` → `followup`，非 idle → 优先 `steer`，无 `steer` 回退 `followup`），由主模型按复用可能性调用 `cleanup_subagents({ names })`；保留按 root 去重、新候选再提示、低于阈值重置、成功才记录、Promise 拒绝回滚与失败可重试，不设置 goal。测试 `subagent-auto-cleanup` 28/28（469 断言）、`repo-consistency` 57/57，其余相关测试全绿；详见 §7.7。
- **2026-12-27 自动清理设置面板改为右侧「是 / 否」分段控件（本地工作区已改并同步 Web，待协调者提交）**：自动清理总开关与模型判定开关不再使用原生 checkbox，改为与“所有子代理使用同一个模型”一致的 `row + segmented` 是/否分段控件；总开关默认「是」，选「否」仅折叠阈值/模型行，卡片头部说明始终固定显示同一句（不写「默认开启」），保留总开关行与简短说明，重新开启保留 `modelDecides`。两行通过 `mt-rowInline` 保持单行布局（左侧说明换行、右侧控件固定且不收缩，仅 ≤560px 窄屏断点换行），折叠态不再有蓝色 banner。模型开关选「是」仍弹出二次确认弹窗，选「否」直接提交。测试 `subagent-auto-cleanup` 29/29（482 断言）、`repo-consistency` 57/57，其余相关测试全绿；详见 §7.8。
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

- **不做按会话/按名的全局设置页**。设置只提供“自动清理阈值”一个全局旋钮；精确到「哪个会话、清哪些内容」仍由 `cleanup_subagents` 工具完成，每个根会话独立统计与清理，不影响其他会话。
- **自动清理是可选的后台兜底，不是替代工具**。阈值默认 25（填 `0` 关闭），只归档已结束且非 external、未归档的子代理，运行中跳过；手动 `cleanup_subagents` 保持原行为与输出契约。watcher 监听生命周期事件并按根会话防抖，另有 60 秒低频兜底巡检。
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

- `archivedIdsOf(workspaces)`：第 208 行（严格读取版 `readArchivedIdsStrict` 第 238 行：读不到返回 `null`，自动清理直接跳过本次并记录，不把归档集合当空集）。同时兼容：
  - 宿主服务 getter：`workspaceRegistry.archivedSessionIds`（调用时参数名仍是 `workspaces`）
  - 客户端式快照：`workspaces.list.getSnapshot().archivedSessionIds`
- `createSubagentCleanupTool(services)`：第 472 行；内部参数名保留 `workspaces` 作为兼容名。共享的筛选/归档核心：`partitionDescendants`（第 293 行）、`isDelegatedChild`（第 354 行）、`isRootAgent`（第 385 行）、`sanitizeThreshold`（第 400 行）。
- 自动清理核心 `createSubagentAutoCleanup(services = {}, options = {})`：第 566 行，导出常量 `AUTO_CLEANUP_DEFAULT_THRESHOLD = 25`（第 42 行）、防抖 250ms（第 45 行）、60 秒兜底（第 47 行）；返回 `{ notifyConfigChanged, sweepLiveRoots, scheduleRoot, runRootNow, observeStart, observeEnd, observeAgentCreated, flushPending, dispose, … }`（约第 1017 行）。事件映射与去重：`subagent/start` 建 childId→rootId；`subagent/end` 反查 root，找不到时 sweep 全部 live root；`agent/created` 仅处理 root；`loader/volatile-update` 通过 `notifyConfigChanged()` 触发；`dispose()` 取消定时器与在途检查（第 973 行）。
- `registerSubagentCleanup(ctx, warn = () => {}, options = {})`：第 1042 行；使用 `ctx.inject(['tools', 'subagents', 'workspaceRegistry', 'agents'])` 延迟注册（第 1104 行附近把 `workspaceRegistry` 传给工具工厂）。在 `child` 上用 `child.on('subagent/start' | 'subagent/end' | 'agent/created' | 'loader/volatile-update', handler, { global: true })` 监听，并用 `child.effect(() => () => watcher.dispose())` 兜底释放；`fake ctx` 缺 `.on`/`.effect` 时安静跳过 watcher（不影响手动工具与 C9）。返回 `{ notifyConfigChanged }`（降级时返回带 no-op `notifyConfigChanged` 的对象或 `undefined`，调用方安全调用）。
- 服务名依据：`E:\dsh-multitask\.tmp-asar\pkgs\dsh-workspace\src\index.ts:211`（`super(ctx, 'workspaceRegistry')`）、`:360`（`archivedSessionIds` getter）、`:381`（`archiveSession`）。`workspaces` 只是浏览器客户端 `dsh-api-workspace-controller` 的服务名，不能用于宿主 `ctx.inject`。

`E:\dsh-multitask\lib\index.js`：

- `cleanupSpecifier`：第 43 行。
- 动态 import 与失败降级：第 61–68 行。
- `AUTO_CLEANUP_FIELD_NAME`：第 202 行；`AUTO_CLEANUP_DEFAULT_THRESHOLD = 25`：第 205 行；`SCHEMA_UID.autoCleanup`：第 270 行；`autoCleanup` 与 `threshold` schema 节点：第 351 行起；`Config.normalize` 写入 volatile 引用：第 521 行；`normalizeAutoCleanupSettings`：第 682 行；`readAutoCleanup`：第 707 行。
- `registerSubagentCleanup(ctx, warn, { readThreshold })` 调用：第 1270 行（`apply()` 中捕获返回值，供热更新使用）。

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

## 7.5 2026-12-26 自动清理阈值与 watcher

**配置（`lib/index.js`）**：新增第 4 个 volatile 字段 `autoCleanup`（schema `{ threshold: number }`，默认 `{ threshold: 25 }`）；导出 `AUTO_CLEANUP_FIELD_NAME`、`AUTO_CLEANUP_DEFAULT_THRESHOLD = 25`、`normalizeAutoCleanupSettings`、`readAutoCleanup`。清洗规则：缺失 / 非数字 / `NaN` / `±Infinity` / 字符串 / `{}` → 25；`0` 或负数 → 0（关闭）；正数四舍五入并钳制到 `Number.MAX_SAFE_INTEGER`；永不抛错。`Config.dict` 根节点包含 `autoCleanup`，`Config.validate` 返回 volatile 引用；`apply()` 把 `{ readThreshold: () => readAutoCleanup(config).threshold }` 交给 `registerSubagentCleanup`，并在 `loader/volatile-update` 监听里调用其返回值的 `notifyConfigChanged()`，保证设置修改即时生效。

**流程（`lib/subagent-cleanup.js`）**：
- 自动路径按每个 root 会话独立统计 `subagents.listDescendants(rootId)`：排除 diagnostic、`mode === 'external'`、已归档（严格读取 `archivedSessionIds`，读取失败跳过本次并记录），跳过 `agents.get(id)?.status === 'running'`；数量 `>= threshold`（且 `threshold > 0`）时按深度从深到浅归档全部 eligible，`archiveSession(id, { stopActivity: false })`；单条失败继续并记录（日志去重/限频，标记 `dsh-multitask: SUBAGENT-AUTO-CLEANUP`）。
- 触发：`ctx.on(..., { global: true })` 监听 `subagent/start`（建 childId→rootId 映射）、`subagent/end`（按映射或 `agents.get(parentSessionId)` → `subagents.rootOf` 找 root；找不到则 sweep 全部 live root）、`agent/created`（仅 root，调度该 root 检查）、`loader/volatile-update` 经 `notifyConfigChanged()` 触发全量检查；初始做一次 sweep；60 秒低频兜底 `setInterval(...).unref?.()`。每 root 250ms 防抖、in-flight 去重与 queued 补跑；`dispose()` 取消定时器/监听/在途检查；所有回调同步返回并内部 catch，异常只 warn 一次。
- 兼容：`fake ctx` 缺 `.on`/`.effect` 时安静跳过 watcher（不影响手动工具与 C9）；`cleanup_subagents` 手动工具行为与输出契约不变（C1–C9 继续通过）。

**客户端（`lib/client.js`）**：en/zh 字典新增自动清理文案；`AutoCleanupController` 读写 `multitask.autoCleanup` 整块 volatile（保留未知键、冲突/失败/saving 处理与现有控制器一致）；`AutoCleanupSection` 复用 `LimitRow`（`floor: 0`，`textKey`/`failedKey`/`invalidAutoCleanup`）；`MultitaskSection` 顺序严格为看门狗 → 自动清理 → 压缩。

**测试**：新增 `test/subagent-auto-cleanup.mjs`（18 用例 A1–A18，201 断言）并镜像到 `docs/test/subagent-auto-cleanup.mjs`（两份仅 import 路径前缀差异），覆盖配置清洗/默认值/volatile 引用、阈值边界（24/25/恰好）、running 跳过、已归档与 external/diagnostic 不计、每 root 隔离与深度优先、`threshold = 0` 关闭、热更新通知、单条失败继续、`dispose` 后不响应、事件映射与 fallback、防抖/去重、`registerSubagentCleanup` 注册事件（`global: true`）与释放、回调内部吞异常。`repo-consistency` 增补 B4（四字段与 schema）、B4b（清洗规则）、B4c（客户端默认值/节顺序/接线）断言。

**2026-12-26 自动清理复测**：

| 检查 | 结果 |
|---|---|
| `node --check`（`lib/index.js`、`lib/subagent-cleanup.js`、`lib/client.js` 及测试/镜像 6 份） | 全部通过 |
| `node test/subagent-cleanup.mjs` | **9/9 passed** |
| `node docs/test/subagent-cleanup.mjs` | **9/9 passed** |
| `node test/subagent-auto-cleanup.mjs` | **18/18 passed，201 assertions** |
| `node docs/test/subagent-auto-cleanup.mjs` | **18/18 passed，201 assertions** |
| `node test/repo-consistency.mjs` | **55 通过，0 失败** |
| `node docs/test/repo-consistency.mjs` | **55 通过，0 失败** |
| `node docs/test/dsh-0.3-compat.mjs` | **9/9 passed** |
| `node docs/test/worker-guard.mjs` | **9/9 通过** |
| `node docs/test/coordinator-prompt-contract.mjs` | **17/17，全绿** |
| `node docs/test/compaction-settings.mjs`（既有） | 23/24，FAIL 1（C7a golden，既有） |
| `node docs/test/task-key.mjs`（既有） | 仍为既有失败（T2/T2b/T5/T5b/A2/A3） |

**状态**：以上改动仅在工作区，尚未提交/推送，留给协调者统一提交；未触碰 profile 安装目录、DSH 原生文件、Better Sidebar 或 stash。

---

## 7.6 2026-12-26 模型判定开关与有效阈值下限（本地工作区，待提交）

> 本节记录后续追加的两项需求；§7.5 的 18 用例/55 断言记录是历史状态，以本节为准。

**宿主配置（`lib/index.js`）**
- `MODEL_SCHEMA_REFS` 新增 `boolean: 9` 节点；`autoCleanup` schema 扩展为 `{ threshold: number, modelDecides: boolean }`，默认 `{ threshold: 25, modelDecides: false }`，根 `Config.dict` / `validate` 同步；`autoCleanup.modelDecides` 不带子级 volatile。
- `normalizeAutoCleanupSettings(raw)` 返回 `{ threshold, modelDecides }`：阈值规则不变；`modelDecides` 仅布尔 `true` 为 `true`，字符串 `'true'`、`1`、`null`、缺失等一律 `false`。`readAutoCleanup(config)` 返回两项。
- `apply()` 传入 `readSettings: () => readAutoCleanup(config)`；`registerSubagentCleanup` 同时兼容旧的 `readThreshold`（该路径 `modelDecides=false`）。`loader/volatile-update` 仍调用 `notifyConfigChanged()`，watcher 每次检查实时读取设置。

**有效阈值与模型判定（`lib/subagent-cleanup.js`）**
- 导出 `AUTO_CLEANUP_DEFAULT_MAX_ACTIVE = 8`、`maxActiveSubagentsOf(services)`（读取 `services.subagents?.config?.maxActiveSubagents?.get?.()` 的正安全整数，异常/非法/缺失回落 8）、`effectiveAutoCleanupThreshold(threshold, maxActive)`（`threshold <= 0` → 0；否则 `Math.max(threshold, maxActive + 1)`）。配置存值不改写；触发判断与日志使用有效阈值，发生抬升时记录一次限频 info `threshold-clamped configured=... effective=... maxActive=...`。
- `modelDecides === true` 且达到有效阈值时不归档，而是取 `agents.get(rootId)`：优先 `steer`（`typeof rootAgent?.steer === 'function'` 时调用 `rootAgent.steer(message)`），只有 `steer` 不是函数时才回退 `rootAgent.followup(message)`。`steer` 在根会话运行中于下一个 step 边界被消费、空闲时直接启动一轮，避免通知滞留在输入区直到本轮结束、避免模型为等待通知反复轮询 `list_agents`；`steer` 抛错或 Promise 被 reject 时**不会**静默改用 `followup`。构造冻结的 `UserMessage`（`id`、`role:'user'`、`content:[{type:'text',text}]`、`source:{kind:'user'}`），用 try/catch 调用选中的方法且不 await；返回结果新增 `delivery`（`steer`/`followup`）。无 live root agent（两者均非函数）时记录限频 `model-decision-skipped: no live root agent`；同步抛错或 Promise 拒绝时记录 `model-decision-failed ... delivery=<方式>`，不归档，且不保留已询问标记以便重试。
- prompt 为中文，含自动清理通知、有效阈值、候选总数、复用判断规则、`cleanup_subagents({ names: [...] })` 调用指引、禁止空 names 清理全部、运行中不归档、全部可能复用时允许不清理；候选列出 name/path、sessionId、mode 和摘要。`subagent/end` 的 `lastAssistantMessage` 文本经空白压缩并截断到 360 字符（`AUTO_CLEANUP_SUMMARY_MAX_CHARS`），存于最多 512 条的有界 Map，child 重新开始、归档或 `dispose` 时清理；启动前已结束的候选没有摘要。
- 防重复：按 root 保存 `promptedByRoot` 候选 id 集合；同集合不重复 `steer`/`followup`；出现新候选只列新增（同时给出总数与阈值）；eligible 低于有效阈值时清空该 root 状态；`modelDecides` 关闭时清空并恢复确定性归档；`dispose` 清空。日志含 `mode=model-decision prompt-queued=new:<n> total:<m> delivery=steer|followup`；`autoCleanupRoot` 保留旧字段并新增 `mode`、`configuredThreshold`、`maxActive`、`delivery`、`triggered`、`prompted`、`skipped`、`promptedIds`。
- 关闭时维持原确定性清理（按深度从深到浅归档全部 eligible，运行中跳过），不发 `steer` 或 `followup`、不构造 prompt。手动 `cleanup_subagents` 行为与输出契约未变。

**客户端（`lib/client.js`）**
- en/zh 新增 `autoCleanupModelLabel`、`autoCleanupModelHint`、`autoCleanupModelConfirmTitle`、`autoCleanupModelConfirmBody`、`autoCleanupModelConfirmOk`、`autoCleanupModelConfirmCancel`、`autoCleanupBelowParallel`，并更新 `autoCleanupThresholdHint` / `invalidAutoCleanup` 支持 `{maxActive}` / `{minThreshold}`。确认文案明确提示会额外唤醒模型并**消耗更多 token**；中文 hint 同时说明关闭时按阈值清理所有已结束未归档子代理。
- `AutoCleanupController` 读写整块 `multitask.autoCleanup`，保留未知键；`snapshotValue` 返回 `modelDecides === true`；`commit` 支持 `{threshold}`、`{modelDecides}` 或两者，分字段记录 `thresholdFailed` / `modelDecidesFailed`，保留 saving/conflict/failed 逻辑。
- `AutoCleanupSection` 从 `props.limitsStore` 读 `activeText` 解析 `maxActive`（回落 8），`minThreshold = maxActive + 1`；阈值行 `floor: minThreshold`、`allowZero: true`、`invalidParams: {minThreshold}`；当阈值 > 0 且 ≤ maxActive 显示 `autoCleanupBelowParallel` warn 横幅说明宿主实际按最低值执行。开关为原生 checkbox 行；未开启时点击只打开本地 `pendingConfirm` 二次确认模态框（固定遮罩、`role="dialog"`、`aria-modal="true"`，Escape/遮罩取消），只有确认才 `commitAutoCleanup({ modelDecides: true })`；已开启时取消勾选直接 `commitAutoCleanup({ modelDecides: false })`。`LimitRow` 新增可选 `allowZero` / `invalidParams`，`0` 合法且 +/- 从 0 启动/回落，其它调用行为不变。

**测试（2026-12-26 实跑，全部串行）**

| 检查 | 结果 |
|---|---|
| `node --check`（`lib/index.js`、`lib/subagent-cleanup.js`、`lib/client.js`、本地/镜像 auto 与 repo 测试） | 全部 exit 0 |
| `node test/subagent-auto-cleanup.mjs` | **28/28 passed，416 assertions** |
| `node docs/test/subagent-auto-cleanup.mjs` | **28/28 passed，416 assertions** |
| `node test/subagent-cleanup.mjs` | **9/9 passed** |
| `node docs/test/subagent-cleanup.mjs` | **9/9 passed** |
| `node test/subagent-catalog-filter.mjs` | **9/9 passed** |
| `node docs/test/subagent-catalog-filter.mjs` | **9/9 passed** |
| `node test/repo-consistency.mjs` | **57/57 通过，0 失败** |
| `node docs/test/repo-consistency.mjs` | **57/57 通过，0 失败** |
| `node docs/test/dsh-0.3-compat.mjs` | **9/9 passed** |
| `node docs/test/worker-guard.mjs` | **9/9 通过** |
| `node docs/test/coordinator-prompt-contract.mjs` | **17/17，全绿** |

覆盖要点：`normalizeAutoCleanupSettings` 的 `modelDecides` 清洗与 schema boolean/volatile；有效阈值（5+8→9、25+8→25、0→0、25+30→31、不可读 maxActive 回落 8、无抛错、限频抬升日志）；模型模式不归档而优先 `steer`（断言 `steer` 被调用、`followup` 未被调用），校验消息形状与 prompt 含阈值/候选 name/sessionId/摘要/规则；同候选不重复提示、新候选只列新增、低于阈值重置；无 root / 两者均非函数 / `steer` 同步抛错 / `steer` Promise 拒绝均不归档、限频警告且可重试；仅 `followup` 没有 `steer` 时回退 `followup`（含回退调用同步失败重试）；`modelDecides=false` 与旧 `readThreshold` 确定性回归；摘要提取/截断/归档后清理；`dispose` 幂等且不再投递；真实 `registerSubagentCleanup` 热切换。镜像 `docs/test/repo-consistency.mjs` 已同步为 `test/` 全文（仅 `ROOT` 改为 `path.join(here, '..', '..')`）。本轮未重跑 `compaction-settings` / `task-key`，既有失败记录见上方 §当前状态。

**文档**：`README.md` / `README.zh.md` 的自动清理表项与新增小节、`docs/DESIGN.md` / `docs/DESIGN_zh.md` 末尾新增「自动清理：有效阈值下限与模型判定模式」同构小节均已更新（`steer` 优先、`followup` 回退、避免通知滞留与轮询的动机，28 用例 / 416 断言）。

**Web profile 安装副本同步（2026-12-26 21:25–21:26 +08:00，steer 更新）**
- 本次同步 `lib/subagent-cleanup.js`、`README.md`、`README.zh.md`、`docs/DESIGN.md`、`docs/DESIGN_zh.md` 到 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\`；逐文件 SHA256 校验 5/5 一致，安装副本 `lib/subagent-cleanup.js` `node --check` exit 0。SHA256：`lib/subagent-cleanup.js` `8B8BB6FD7DC3F9F5242AC8F52E865861F3CF642316A5DA01260136FDF184715E`、`README.md` `72726636FFE3BF1D29666E9A8D13A324A2499A7A954388C24E5EFCE9603C81AF`、`README.zh.md` `94CC10537D8722D04E0A8046D4929EEA6C95229AF3BC1DB78349240A03D92B9B`、`docs/DESIGN.md` `5CD8758E0DF124B6D816AFAB387EDB41AF6E675AB54630784D159241ECDEC8FB`、`docs/DESIGN_zh.md` `FF5F725896F05B20C8711B5E2306C30792BBBD6C474BDC2B2650D3EEA6D8BB8B`。
- 备份目录：`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-steer-20261226-212617`（5 个 steer 前 v1 文件）；此前的 `.dsh-multitask.backup-model-decision-20261226-175509` 保持不动。
- 说明：首次备份脚本误用 `Split-Path -LiteralPath ... -Parent`，同步前的 3 个同名副本（`DESIGN.md`、`DESIGN_zh.md`、`subagent-cleanup.js`）被写到仓库根、`README.md` / `README.zh.md` 被旧 v1 副本覆盖；已用这些同步前副本重建上述备份、重做 README 的 steer 文案并删除 3 个误生成文件，最终仓库/安装副本哈希全部一致（5/5）。
- 未改 Web profile 配置、Better Sidebar 或其他文件；desktop `node_modules\dsh-multitask` 仍为指向 `E:\dsh-multitask` 的 Junction。未重启/停止进程，未做任何 git 提交/推送/拉取/合并/重置/清理操作。

**状态**：全部改动位于 `E:\dsh-multitask` 工作区与上述 Web profile 安装副本，待协调者提交。

---

## 7.7 2026-12-27 自动清理默认值、总开关与通知卡模型判定（宿主最终；设置面板控件后续见 §7.8）

**配置与宿主（`lib/index.js`、`lib/subagent-cleanup.js`）**

- `autoCleanup` schema：`{ enabled, threshold, modelDecides }`，默认 `{ enabled: true, threshold: 0, modelDecides: false }`；`enabled` 仅 `false` 关闭，缺省/非布尔一律 true；`threshold` 仅接受正数（四舍五入且 ≥1），缺省/非法/0/负数归一为 `0`（auto），不再表示关闭；`modelDecides` 仅 `true` 为真。整块仍是 uid 8 的 volatile 对象，`enabled`/`modelDecides` 使用 boolean schema 节点；旧配置中已保存的 threshold/modelDecides 原样保留。
- `effectiveAutoCleanupThreshold(threshold, maxActive, enabled)`：`enabled === false → 0`；否则 `requested = normalized > 0 ? normalized : maxActive + 1`、`minimum = maxActive + 1`，返回 `Math.max(requested, minimum)`。`threshold: 0` 自动跟随当前并行上限；自定义低值被抬升并限频记录 `threshold-clamped`。
- `createSubagentAutoCleanup` 每次检查实时读取 `readSettings()`；`enabled === false` 时 `executeRoot` 直接返回 `skipped:'disabled'`、`sweepLiveRoots` 不扫描，不归档、不投递。手动 `cleanup_subagents` 不受影响。旧 `readThreshold` 选项兼容为 `{ enabled: true, modelDecides: false }`。
- 模型模式达到有效阈值时不归档，调用 `createModelDecisionMessage` 构造深冻结 `UserMessage`：`{ id, role:'user', content:[{type:'text', text}], source:{ kind:'subagent-settled', form:'notice', summary, senderSessionId: rootId } }`（`summary` 截断到 120 字符）。prompt 列出候选 `{ name, sessionId, mode, lastAssistantMessage }`，规则为：肯定不复用才 `cleanup_subagents({ names: [...] })`，可能复用/不确定保留，运行中不归档，不用空 names 清全部，全可复用可不清理。
- 投递镜像宿主 settlement notice：`rootAgent.status === 'idle'` 用 `followup`；非 idle 优先 `steer`，无 `steer` 才回退 `followup`；无 root 或不可投递时**不归档**、限频 warn、不抛错。保留 `promptedByRoot` 去重、新候选再提示、低于阈值/关闭模型模式清空、`followup/steer` 同步抛错或 Promise 拒绝回滚且可重试；`dispose` 清空状态并中止扫描。不调用 `ctx.llm`、不读取 `deriveMessages`、不设置 goal，也不向对话写普通用户消息。
- `subagent/end` 的 `lastAssistantMessage` 提取文本摘要存入有界 Map（最多 512 条），归档或 dispose 后清理。

**设置面板（`lib/client.js`）**

- `AutoCleanupController` 投影新增 `enabled`、`thresholdAuto`、`minThreshold`（从 `LimitsController` 的 `activeText` 读取并回落 8）、`enabledFailed`、`modelDecidesFailed`；`snapshotValue` 读 `enabled !== false`、`threshold`、`modelDecides === true`。`commit` 支持 `{ enabled }`、`{ threshold }`、`{ modelDecides }` 及组合，写入整块并保留未知键，分字段记录失败；只提交 `enabled`/`modelDecides` 时保留 threshold。
- `AutoCleanupSection` 顶部总开关（`enabled` 默认开）直接提交 `{ enabled }`；`enabled === false` 只显示总开关这一行及其说明“手动 cleanup_subagents 仍可用”，隐藏阈值、模型开关和详细说明。开启后阈值行显示 `minThreshold`（配置 `threshold: 0` 时显示当前最低值并标记为跟随并行上限）；用户清空或输入 0 提交 `threshold: 0` 恢复 auto，自定义正整数必须 ≥ `minThreshold`。`LimitRow` 新增 `allowZeroAuto` / `invalidParams`，保留其它调用兼容。（2026-12-27 后续改版：总开关与模型开关均已改为右侧「是 / 否」分段控件，不再使用原生 checkbox，见 §7.8。）
- 模型开关未开启时切到「是」仅打开本地 `pendingConfirm` 模态框（fixed 遮罩、`role="dialog"`、`aria-modal="true"`，Escape/遮罩取消），正文说明注入可折叠 `subagent-settled` 通知卡、肯定不复用才归档、可能复用/不确定保留、运行中不归档、会额外消耗更多 token、不设置 goal；确认才提交 `{ modelDecides: true }`，取消保持关闭。已开启时切到「否」直接提交 `{ modelDecides: false }`。卡片内的 `autoCleanupModelHint` 已精简为一句。

**测试（2026-12-27 实跑，全部串行）**

| 检查 | 结果 |
|---|---|
| `node --check`（`lib/index.js`、`lib/subagent-cleanup.js`、`lib/client.js`、本地/镜像 auto 与 repo 测试） | 全部 exit 0 |
| `test/subagent-auto-cleanup.mjs` / `docs/test/subagent-auto-cleanup.mjs` | **28/28 passed，469 assertions**（两份一致） |
| `test/subagent-cleanup.mjs` / `docs/test/subagent-cleanup.mjs` | **9/9 passed**（两份一致） |
| `test/subagent-catalog-filter.mjs` / `docs/test/subagent-catalog-filter.mjs` | **9/9 passed**（两份一致） |
| `test/repo-consistency.mjs` / `docs/test/repo-consistency.mjs` | **57/57 通过，0 失败**（两份一致） |
| `docs/test/dsh-0.3-compat.mjs` | **9/9 passed** |
| `docs/test/worker-guard.mjs` | **9/9 通过** |
| `docs/test/coordinator-prompt-contract.mjs` | **17/17，全绿** |

覆盖要点：设置清洗默认 `enabled=true/threshold=0/modelDecides=false` 与非法值回落、旧配置兼容、`enabled=false` 热关闭不扫描且可手动清理；有效阈值公式、maxActive 回落 8、抬升日志；模型模式发 `subagent-settled`/notice 深冻结消息，断言 idle 仅 `followup`、running 仅 `steer`、无 `steer` 回退、消息 source/content/prompt（阈值、候选 name/sessionId/mode、摘要、复用规则）；同候选不重复、新候选只列新增、低于阈值重置；无 root/无方法、同步抛错、Promise 拒绝不归档且限频告警与重试；确定性模式、旧 `readThreshold`、总开关切换、`dispose`、摘要提取/截断/清理；UI 静态断言总开关、折叠、auto 显示、确认弹窗、文案关键标记与 `effectiveAutoCleanupThreshold` 导出。

**Web profile 同步（2026-12-27 12:22:32 +08:00）**

- 安装副本：`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\`（`package.json` 版本 1.7.9，原有 `dsh-multitask` 目录，非 Junction）。
- 新备份目录：`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-notice-20261227-122232`；覆盖前已把 8 个目标文件按相对路径完整备份到该目录。
- 同步文件 8/8，源文件与目标文件 SHA256 全部一致：`lib/index.js` `1C1B2FC0E6139FEA16AC663FCABDEB912B489888DFC5E68870CF36EF6EE7A590`；`lib/client.js` `D9882848599A864B0B9289D0325F88283DF124907FBDAA44FA24C80DD6DA55A8`；`lib/subagent-cleanup.js` `5E85D29F171703347181DA5D96D0916192CD8FFF706182EBF2235FCB68E03492`；`README.md` `70490C7DED325B36B2F936144744CBB5D25545EB1F348F75DE591A229AD9AC0B`；`README.zh.md` `1DD103BAC713ECE384328808845DEF37F4375C13F29497C28F4F30BA630475FC`；`docs/DESIGN.md` `1582A9A8C77728CACE253D69615BEC5044D36442A344BFA0E8B54C49846924A2`；`docs/DESIGN_zh.md` `CF957756ED0AEDA90EC9E55F15F6CA25E4292A6EB017987C8AA652DE3045F940`；`package.json` `67305239DCFC65CC4E56A00743CABB1F5B111AC1C25484B3625F0E6952C1BEF2`。
- 未改 Web profile 配置、Better Sidebar 或其他文件；desktop `node_modules\dsh-multitask` 仍为指向 `E:\dsh-multitask` 的 Junction；未重启/停止进程。

**状态**：全部改动位于 `E:\dsh-multitask` 工作区与 Web profile 安装副本，待协调者提交；未做 git commit/push/fetch/merge/reset/clean，未重启宿主。

---

## 7.8 2026-12-27 自动清理设置面板：是/否分段控件、折叠与单行布局（宿主逻辑不变）

**背景**：用户要求自动清理设置与「所有子代理使用同一个模型」一致，使用右侧「是 / 否」分段控件而不是 checkbox；随后反馈收起态变形、字体被覆盖以及分段控件在说明文字下方换行，要求改为稳定的单行布局并在 ≤560px 移动断点才允许换行。

**客户端（`lib/client.js`）**
- 字典：新增 `autoCleanupEnabledDesc`（中：「选「是」：达到阈值自动清理已结束子代理。选「否」：关闭自动清理，手动清理仍可用。」；英：`Yes: automatically clean up finished Subagents at the threshold. No: turn off automatic cleanup; manual cleanup remains available.`）；`autoCleanupNote` 固定为「达到阈值时自动归档当前会话已结束的子代理（可逆，不删除对话内容）。」及英文 `When the threshold is reached, this session's finished Subagents are archived automatically (reversible; transcripts are kept).`，去掉「默认开启 / On by default」；`autoCleanupDisabledNote` 删除（卡片内不再有蓝色横幅）；`autoCleanupModelHint` 精简为「达到阈值时由模型判断哪些已结束子代理可清理（会额外消耗更多 token）」及英文对应。
- 头部说明：`AutoCleanupSection` 的 `card({...})` 始终传 `note: t("autoCleanupNote")`，不再按 `enabled` 条件隐藏；总开关关闭时只折叠阈值行与模型行，头部说明与开启状态无关，中英文均不写「默认开启 / On by default」。
- 共享 helper：`row(label, desc, control, key, descBad, descId, className)` 新增可选 `descId` 与 `className`（默认仍为 `mt-row`，不传时其它调用完全兼容）；`segmented(value, options, onChange, key, disabled, describedBy)` 为按钮组加可选 `aria-describedby`。
- `AutoCleanupSection`：总开关始终渲染，使用 `row + segmented`，值为 `enabled ? "yes" : "no"`，选项文案取 `optSame`/`optPerType`，右侧为是/否；选「否」直接提交 `{ enabled: false }` 并关闭弹窗；选「是」提交 `{ enabled: true }`。`enabled === false` 时只折叠阈值行与模型行（含模型行说明），保留总开关行、`autoCleanupEnabledDesc` 及始终显示的卡片头部说明，重新开启保留之前的 `modelDecides` 值（不重置）。`enabled === true` 时展开阈值 `LimitRow`（`threshold: 0` 显示当前 `minThreshold` 并跟随并行上限；清空或填 0 恢复 auto；自定义值低于下限标红）与模型判定行；模型行选「是」只设置本地 `pendingConfirm` 打开现有二次确认模态框（fixed 遮罩、`role="dialog"`、`aria-modal="true"`，Escape/点击遮罩取消），确认才提交 `{ modelDecides: true }`，取消保持关闭；选「否」直接提交 `{ modelDecides: false }`。模型行通过 `descId`/`describedBy` 关联 `dsh-mt-auto-cleanup-model-hint`。原 `.mt-autoCleanupCheck` / `.mt-check` CSS 与 checkbox 行已移除。
- 单行布局：两条自动清理行都传 `className: "mt-rowInline"`。CSS：`.mt-rowInline{flex-wrap:nowrap}`、`.mt-rowInline .mt-rowText{flex:1 1 0;min-width:180px}`、`.mt-rowInline .mt-rowControl{flex:0 0 auto;margin-left:auto}`；`.mt-seg` 加 `flex:0 0 auto;white-space:nowrap`，`.mt-segBtn` 加 `white-space:nowrap;flex:0 0 auto`；既有 `@media (max-width:560px)` 中加 `.mt-rowInline{flex-wrap:wrap}`。590px/560px 的本地无头 Chrome fixture（临时文件已删除）核对：590px 窗口（内容宽 574px）两条行均为 `sameLine=true`、控件靠右且 `noOverflow=true`、segmented `nowrap`；560px 窗口（内容宽 544px）进入断点后允许换行，无溢出。
- 确认弹窗文案按当前宿主真实行为（通知卡）描述：开启后达到阈值会注入可折叠的 `subagent-settled` / `form: 'notice'` 上下文通知（不是普通用户消息），由主对话协调者模型判断复用：肯定不复用才归档、可能复用或不确定的保留、运行中不归档；不设置 goal；会消耗更多 token。未改为“后台独立 LLM 请求”描述，以免与已提交的 83060b5 宿主行为矛盾。

**测试**
- `test/subagent-auto-cleanup.mjs`（镜像 `docs/test/subagent-auto-cleanup.mjs`）在 A29 增加静态断言：分段控件、`row`/`segmented` 新参数、`yes`/`no` + `optSame`/`optPerType`、`AutoCleanupSection` 内无 `mt-check`/checkbox、`mt-rowInline` 两条行、单行/不收缩/nowrap/560px 断点 CSS、确认弹窗与 ARIA 仍在。
- `test/repo-consistency.mjs`（镜像 `docs/test/repo-consistency.mjs`）B4e 同步更新上述静态守卫与精简文案。
- 2026-12-27 实跑（串行）：`node --check lib/client.js` 通过；`test/subagent-auto-cleanup.mjs` 与 `docs/test/subagent-auto-cleanup.mjs` 均 **29/29 passed，482 assertions**；`test/repo-consistency.mjs` 与镜像均 **57/57 通过，0 失败**；`test/subagent-cleanup.mjs` 与镜像均 9/9；`test/subagent-catalog-filter.mjs` 与镜像均 9/9；`docs/test/dsh-0.3-compat.mjs` 9/9；`docs/test/worker-guard.mjs` 9/9；`docs/test/coordinator-prompt-contract.mjs` 17/17。未运行已知旧失败的 `compaction-settings` / `task-key`。
- 文档同步：`README.md` / `README.zh.md` 自动清理小节、`docs/DESIGN.md` / `docs/DESIGN_zh.md` 末节（含单行布局与测试说明）已更新；行号以当前文件为准。

**Web profile 同步（2026-12-27 15:22:23 +08:00）**
- 安装副本：`C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\`（`package.json` 版本 1.7.11）。
- 新备份目录：`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-segmented-20261227-152223`；覆盖前已把 8 个目标文件按相对路径备份并逐个校验备份 SHA256 与覆盖前一致。
- 同步文件 8/8，SHA256 源与目标全部一致：`lib/index.js` `1C1B2FC0E6139FEA16AC663FCABDEB912B489888DFC5E68870CF36EF6EE7A590`；`lib/client.js` `081D7A90031751407876B28CDF42A41398A70B81EB285C6825902011E69ED532`；`lib/subagent-cleanup.js` `5E85D29F171703347181DA5D96D0916192CD8FFF706182EBF2235FCB68E03492`；`README.md` `B9702501FB06CF5E32FB9D6DC875D0488879B2C63D8F107341EBD4D70F866D1C`；`README.zh.md` `54DA2928BB8BEC59EFE7320811CE352A8A1728831722D6C5645DE794D5896B16`；`docs/DESIGN.md` `7100C633DC0AFC168CE8268BEB9079D59C75CD600F0C3287EBBC5868A0B3B46E`；`docs/DESIGN_zh.md` `CAFB970497CB0FE9EC5BED0916E3AE3AE1C36460A16B5985BCCB7BD6B18F050F`；`package.json` `7E1C8459BCCD725CC44C6BED3CF0345533EF0F8BCEFCD1CAD43EFFB7D5A74E5F`。目标 `lib/client.js` `node --check` exit 0。
- 未改 Web profile 配置、Better Sidebar 或其他文件；desktop `node_modules\dsh-multitask` 仍为指向 `E:\dsh-multitask` 的 Junction；未重启/停止进程。

**状态**：改动位于 `E:\dsh-multitask` 工作区（`lib/client.js`、`README.md`、`README.zh.md`、`docs/DESIGN.md`、`docs/DESIGN_zh.md`、`docs/cleanup-subagents-handoff.md`、`docs/test/repo-consistency.mjs`、`docs/test/subagent-auto-cleanup.mjs` 及本地 ignored 测试）和上述 Web profile 安装副本，待协调者提交；未做 git commit/push/fetch/merge/reset/clean。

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

---

## 16. 顶部原生子代理下拉的归档过滤（2026-12-26，`lib/subagent-catalog-filter.js`）

### 16.1 目标与实现位置

- 目标：清理/归档子代理后，DSH 顶部原生「N 个子代理」下拉（`@deepseek-ai/dsh-client-ui-subagent` 的 `CatalogDropdown`，读 `projectionsBySession[root].values.subagentCatalog`）不再显示已归档子代理；由本插件实现，**不改 DSH 原生 UI 文件**。安装插件即生效，卸载插件恢复原生行为。
- 方案：宿主侧包装 `subagentCatalog` 投影的 `wire.view`；客户端在归档集合变化后刷新投影缓存。
- **`lib/subagent-catalog-filter.js`**（新增，约 360 行）：
  - 导出 `SUBAGENT_CATALOG_KEY = 'subagentCatalog'`（L50）、`ARCHIVE_FILTER_MARKER = 'dshMultitaskArchiveFilter'`（L53）、`ARCHIVE_FILTER_SERVICES = ['sessionProjections','workspaceRegistry']`（L56）、`DEFAULT_RETRY_MS = 500`（L59）、`DEFAULT_MAX_ATTEMPTS = 20`（L61）、纯函数 `filterArchivedCatalogEntries(entries, archivedIds)`（L93）、`installSubagentCatalogArchiveFilter(ctx, warn = () => {}, options = {})`（L292）。
  - `filterArchivedCatalogEntries`：非数组原样返回；归档集合为空/无命中时返回**原数组**（保持 identity）；数组与 `Set` 都接受；命中时返回保持原顺序的新数组；无 `id` 的条目、`null` 条目保留。
  - 安装：`ctx.inject(['sessionProjections','workspaceRegistry'], child => …)`，读 `child.sessionProjections.registrations.get('subagentCatalog').def.wire`；`wire.view` 非函数则有限重试（`attempt` L192、`scheduleRetry` L166；`timer.unref?.()`）；重试用尽 warn 一次 `dsh-multitask: SUBAGENT-CATALOG-FILTER-SKIPPED reason=registration-unavailable … (missing=…)`。
  - 包装（L223）：保留 `this` 与参数；原生 view 抛错则返回 `undefined`（不向宿主抛）；非数组原样返回；每次调用实时读 `child.workspaceRegistry.archivedSessionIds`，getter 抛错则返回原数组；过滤结果无变化返回原数组。包装带 `Object.defineProperty(wrapped, 'dshMultitaskArchiveFilter', { value: true })`；已带标记的 `wire.view` 视为已安装，不二次包装、不接管还原。
  - 清理（`restore` L139，`child.effect` L158，标签 `dsh-multitask: subagentCatalog archive filter`）：停 timer；仅当 `wire.view === wrapped` 时还原为 `originalView`。`ctx.inject` 不可用/抛错、`effect` 抛错、`wire.view` 只读等路径全部 warn 并降级，不抛错到宿主。
- **`lib/index.js`**：L44 新增 `catalogFilterSpecifier = new URL('./subagent-catalog-filter.js', import.meta.url)`（L53 带 `entryQuery`）；L78-86 沿用 cleanup 模块同款动态 import + 失败降级（只 warn）；L1295 在 `apply()` 里 `registerSubagentCleanup(...)` 之后调用 `installSubagentCatalogArchiveFilter(ctx, warn)` —— `enabled: false` 提前 return 时不安装。
- **`lib/client.js`**：L2449 `bindArchiveProjectionRefresh(ctx)`，L2660 在 `apply()` 末尾（`multitask-running` 槽注册 L2655 之后）调用；主 `inject` 数组未改。
- 测试：`test/subagent-catalog-filter.mjs`（镜像 `docs/test/subagent-catalog-filter.mjs`，仅 import 路径不同），9 个用例；`test/repo-consistency.mjs` 与镜像新增 B4d 静态断言组（现 56 组）；`docs/test/README.md` 运行清单加入 `node docs/test/subagent-catalog-filter.mjs`。
- 文档：`README.md` / `README.zh.md` 新增「Archived Subagents in the top dropdown」/「顶部下拉里的已归档子代理」小节（L277 起）；`docs/DESIGN.md`（L1489）/`docs/DESIGN_zh.md`（L2238）追加同名设计章节。

### 16.2 客户端刷新逻辑

- 订阅 `workspaces.list`（`getSnapshot()` 取 `archivedSessionIds`，合并数组/`Set` 为签名，`subscribe(onChange)`）。
- 签名不变不触发；变化后防抖 50 ms 调 `sessions.handleConnected?.()`，否则 `sessions.manager?.handleConnected?.()`，否则 `void sessions?.refresh?.()`。之所以优先 `handleConnected()`：`manager.handleConnected()` 会清空全部 projectionStores、刷新列表并重载已加载父会话的投影；`projectionStore.apply` 对 `seq <= row.seq` 丢弃同 seq 更新，只调 `refresh()` 可能拿不到新 view 结果。
- 服务通过可选 `ctx.inject(['workspaces','sessions'], …)` 获取，缺失或订阅失败安静跳过；订阅与 timer 由 `child.effect(() => dispose, 'dsh-multitask: archive projection refresh')` 释放。

### 16.3 副作用（有意保留）

- 过滤作用在 `subagentCatalog` 投影本身：已归档子代理会同时从顶部下拉与计数、面包屑切换器、以及模型侧 `list_agents` / `listDescendants` 中消失（`dsh-subagent/src/list-children.ts` 经 `sessionQuery.observeSession(...).projections.values.subagentCatalog` 读取；`dsh-session-query/src/observation.ts` 走 `sessionProjections.snapshot()`）。
- 不删除 catalog 记录/transcript；`catalogOf` 直接调用定义原始 `wire.view`，运行期名字预留（`@` 引用等）不受名字过滤影响。取消归档后下一次刷新恢复可见。
- 卸载插件会还原 `wire.view`，但已打开的浏览器可能需要刷新页面或重连后才重载投影；客户端订阅随插件卸载解除。

### 16.4 私有缝风险与 DSH 升级降级

- 依赖两个私有结构：`SessionProjectionRegistry.registrations`（`dsh-session-projection/src/index.ts` L283 的私有 Map）与 `ErasedDefinition.wire.view` 可写（L214-226）。当前宿主里 registry 的 erased wire（L399 附近 `state => wire.view(state as S)`）与 `snapshot()`、drive 等路径都经 `def.wire.view` 求值，所以替换有效。
- 若 DSH 升级改了注册名、`registrations` 不可达、`wire.view` 不可写/非函数：安装器 20×500 ms 重试后 warn 一次 `SUBAGENT-CATALOG-FILTER-SKIPPED`（或 `reason=wrap-failed` 等），顶部恢复显示全部子代理；自动清理/归档与插件其余功能不受影响。客户端刷新订阅在服务形态变化时同样安静跳过。

### 16.5 测试结果（2026-12-26）

- `node --check lib/subagent-catalog-filter.js` / `lib/index.js` / `lib/client.js`：均 exit 0。
- `node test/subagent-catalog-filter.mjs`：9/9 passed；`node docs/test/subagent-catalog-filter.mjs`：9/9 passed。
- `node test/repo-consistency.mjs`：56/56（新增 B4d）；`node docs/test/repo-consistency.mjs`：56/56。
- 自动清理回归：`node test/subagent-auto-cleanup.mjs`、`node docs/test/subagent-auto-cleanup.mjs`：18/18 passed（201 assertions）；`node test/subagent-cleanup.mjs`、`node docs/test/subagent-cleanup.mjs`：9/9 passed。
- 其它契约：`docs/test/dsh-0.3-compat.mjs` 9/9 passed；`docs/test/worker-guard.mjs` 9/9 通过；`docs/test/coordinator-prompt-contract.mjs` 全绿（0 FAIL）。

### 16.6 Web profile 安装副本同步（2026-12-26）

- 同步文件：`lib/index.js`、`lib/client.js`、`lib/subagent-cleanup.js`、`lib/subagent-catalog-filter.js`（新建）、`README.md`、`README.zh.md`、`package.json`、`docs/DESIGN.md`、`docs/DESIGN_zh.md` 到 `C:\Users\Senguk\.dsh\profiles\web\node_modules\dsh-multitask\`；9 个文件逐文件 SHA256 与仓库一致（同步后实测 all_same=True）。
- 同步前备份：`C:\Users\Senguk\.dsh\profiles\web\node_modules\.dsh-multitask.backup-ui-filter-20261226-165317`（8 个既有文件；新增的 `subagent-catalog-filter.js` 原本不存在）。回滚时把备份目录文件按相对路径复制回即可。
- 本次未改 Web profile 配置、Better Sidebar 或 desktop；desktop 经 junction 自动读仓库。未 restart/stop 任何进程。
