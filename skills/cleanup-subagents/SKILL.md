---
name: cleanup-subagents
description: Use when the user wants to clean up, clear, hide or remove residual/finished subagents or their task cards from the current session (for example “清理子代理”, “清掉这些残留子代理”, “清空子代理任务树”, “remove finished subagents”). The cleanup_subagents tool archives only this session's own finished subagents, never deletes transcripts.
---

# 清理当前会话的残留子代理

当用户表达「清理 / 清掉 / 清空 / 隐藏这些残留子代理或任务卡」的意图时，直接执行清理，不要先反问许可。可清理的对象是**当前会话自己**的子代理，不碰其他会话、也不碰主会话记录。

## 做法

1. **判断范围**
   - 用户没有点名：清理所有已经结束的子代理，运行中的会被自动跳过。
   - 用户点名了某些子代理（例如 `git-commits-5`、`reviewer/checker`）：把名字传给 `cleanup_subagents` 的 `names` 参数；前提是先用 `list_agents` 取到当前树里的准确名字。
   - 用户只是想先看看会清掉什么：传 `dry_run: true`。

2. **调用工具**
   - 全部清理：`cleanup_subagents({})`。
   - 指定清理：`cleanup_subagents({ names: ["<name-1>", "<name-2>"] })`。
   - 只预览：`cleanup_subagents({ dry_run: true })`。

3. **汇报结果**
   - 报出 `scanned`、`cleaned`、`skipped_running`、`remaining`；有失败项时按工具返回的 `failed[].reason` 说明原因。
   - 说明这是**归档**而不是删除：任务树里不再显示，会话记录仍可从归档列表恢复。
   - 如果有运行中的子代理被跳过，告诉用户等它们结束后再清理一次即可。

## 约束

- `cleanup_subagents` 只允许主会话/根会话调用；如果当前是子代理，工具会拒绝调用，应改为把清理需求交给父会话处理。
- 不直接调用工作区的 `archiveSession` 去清理任意会话；只通过 `cleanup_subagents` 处理当前树。
- 不要为了清理而删除任何文件、数据库记录或工作区内容。
