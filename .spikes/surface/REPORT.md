# Spike：每轮 surface 隔离（task-1）

目标环境：已安装 DeepSeek Harness `0.3.0-rc.5` Desktop（`Runtime.getVersion` 与 `dsh/package.json` 均为 0.3.0-rc.5），Electron 44.11.5 / Node 24.22.3。
本目录之外的文件未修改；未安装插件，未改 profile。所有持久状态写在 `.spikes/surface/tmp-*/`。

## 结论

**可行，但设计文档 §3.2 设想的“内部隐藏事件”不能是 `system/message`。** 在 `agent/pre-step`（`step === 1`）追加一条 `user/message` surface replacement 是合法且可冷恢复的做法；同一位置追加 `system/message` 在内存中一切正常，却会让持久日志在下次打开时被判为损坏。

| 方案 | 追加时机 | 事件 | 本轮模型输入 | 内存内校验 | 冷恢复 |
|---|---|---|---|---|---|
| A（推荐） | `agent/pre-step`, step 1 | `user/message` replace，带一行内部说明 | system + 内部说明 + 本轮输入 | 通过 | 通过 |
| B | 已废弃的 `agent/request` | 空 `system/message` replace | system + 本轮输入 | 通过 | 通过 |
| C（设计稿原设想） | `agent/pre-step`, step 1 | 空 `system/message` replace | system + 本轮输入 | 通过 | **失败：日志损坏** |

A 与设计稿“只看到 system、当前轮真实输入”的差别是模型多看到一行固定说明（本 spike 中的文本见 `spike-loop.mjs` 的 `NOTE`）。B 没有这行说明，但依赖已废弃的 `agent/request` 钩子，不建议采用。是否接受 A 的这行说明需要 lead 决定。

## 已实际验证的事实

1. **顺序**：`turn/start` 之后、`agent/pre-step` 之前，本轮用户消息尚未写入日志，只在 inbox 中被 claim。此时 surface 上 system 头之后的节点全部属于以前的轮次，替换范围 = 头之后的全部节点。
2. **本轮内保留**：turn 1 的第 2 个 step 仍看到本 turn 的 user、tool-call、tool-result。
3. **以前轮次对模型隐藏**：turn 2、turn 3 的首个请求只含 system、内部说明、本轮问题。
4. **原始日志保留**：3 条学习者消息、4 条 assistant 消息、tool/call 与 tool/result 都仍在日志中；用 `isAppendSurfaceEvent` 构建的对话记录仍包含全部 7 条真实消息，替换事件不进入该记录。
5. **冷恢复**：新进程 `ctx.agents.resume()` 后 surface 为 system 头 + 一个标记 + 最后一轮；之后的新 turn 同样只见 system、内部说明、新问题。`foldSurface(events)` 与实时 surface 一致，JSONL 包含全部原始事件行。
6. **tool pairing**：turn 边界处所有工具调用都已结清，`toolPairingBalancedBefore/After` 在替换两端均为 true；当前 surface 上没有落单的 tool-call 或 tool/result。
7. **非法替换在追加时被拒绝且不改变日志**：覆盖 system 头的 `user/message` 替换；缺少 `sourceEventSeqs` 的替换。
8. **标记不累积**：下一次替换会把上一次的标记一并覆盖，surface 始终是 system 头 + 1 个标记 + 本轮内容。

## 限制与需要注意的行为

- **持久化读取比追加校验严格。** 存储格式 v4 的关系检查要求 `system/message`、`developer/message` 必须处于打开的 turn 和 step 内；`pre-step` 时 step 尚未打开。同样，`compact-checkpoint` 来源的替换必须有对应的 `compaction/start`。两者 `session.append()` 都会接受，`validateSessionLog()` 也不报错，只有冷打开时才抛 `SessionPersistenceCorruptionError`。实现时只能使用 `user/message`，且来源 `kind` 不能是 `compact-checkpoint`。
- **必须在 compaction 之前隐藏，且需要 `prepend`。** compaction-basic 在加载时就注册了 `agent/pre-step` 监听器，按注册顺序先于插件运行。对照实验中，未使用 prepend 时 compaction 在每个新 turn 先对即将隐藏的历史发出摘要请求；使用 `ctx.on('agent/pre-step', listener, { prepend: true })` 后，先注册的监听器看到的是隐藏后的 surface，compaction 没有运行。
- **每个新 turn 多写一条 `request/header`（reason `series`）。** 循环在 surface 替换后会记录新的请求头快照，这是 DSH 的既有行为。方案 A 不触发 system 头重建；方案 B、C 每次还会多写一条 `system/message` 替换。
- **对话记录要按来源过滤。** `user/message` 事件现在也包括内部说明，summarizer/transcript 取学习者消息时应同时要求 `surfaceOp === 'append'` 且 `source.kind === 'user'`。
- **每个新 turn 都会隐藏**，包括 goal 自动续轮产生的 turn。是否符合“每个 learner turn”的语义需要在实现时确认。
- **未验证**：真实模型提供商对请求中 user 消息顺序的处理；子 agent fork 继承的原始日志；Desktop 实际 preset 组合下的加载顺序（本 spike 按固定顺序手动挂载插件）。

## API

- `ctx.on('agent/pre-step', async ({ agent, step, turn, messages }, next) => { ...; return next() }, { prepend: true })`
- `agent.session.surface.nodes`、`agent.session.eventAt(seq)`
- `agent.session.append('user/message', createUserMessage({ content, source: { kind } }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [...] })`
  - `startSeq`/`endSeq` 为当前 surface 上含端点的序号，`sourceEventSeqs` 必须包含全部被覆盖的节点。
  - `source.kind` 须为非空且不是 `plugin`、`compact-checkpoint` 的字符串。
- `@deepseek-ai/dsh-session`：`isAppendSurfaceEvent`、`isReplacementSurfaceEvent`
- `@deepseek-ai/dsh-session-store`：`foldSurface`、`validateSessionLog`
- `@deepseek-ai/dsh-compaction`：`toolPairingBalancedBefore`、`toolPairingBalancedAfter`
- `ctx.agents.create({ sessionId, agentOptions })`、`ctx.agents.resume({ resumeSessionId })`、`agent.followup()`、`agent.whenIdle()`

## 运行方式

```powershell
# 在 dsh-study-team-v2 目录下
pwsh -NoProfile -File .spikes\surface\run-all.ps1
```

`run-all.ps1` 用已安装 DSH 的 Electron（`ELECTRON_RUN_AS_NODE=1`）运行 `spike-loop.mjs`，在进程内挂载真实的 session-store、JSONL 持久化、LLM 服务（脚本化的假适配器，不调用外部模型）、system-prompt、tools、agent、agent-loop，以及可选的 token-meter 和 compaction-basic。每个变体的完整输出保存在 `.spikes\surface\out\`。

最近一次结果：

| 变体 | run | replay |
|---|---|---|
| 1 `system/message` 标记，pre-step | 23/23 | 0/1，冷打开失败（预期，即上述结论） |
| 2 `user/message` 标记，pre-step | 24/24 | 7/7 |
| 3 `system/message` 标记，`agent/request` | 23/23 | 7/7 |
| 4 变体 2 + compaction，prepend | 26/26 | 7/7 |
| 5 变体 2 + compaction，不用 prepend（对照） | 26/26 | 7/7 |
| 6 变体 2 + 追加无事务的 `compact-checkpoint` 替换 | 25/25 | 0/1，冷打开失败（预期） |

相关源码位置（均在 `app.asar\dsh\node_modules\@deepseek-ai\` 下）：
- `dsh-agent-loop\src\agent.ts`：`turn()`、`preStep()`、`step()` 的写入顺序。
- `dsh-session-store\src\surface.ts`：替换范围、system 头保护、`sourceEventSeqs` 覆盖检查。
- `dsh-session-format-v3-to-v4\lib\index.js`：`STEP_EVENT_TYPES` 与 `Relationships.accept`，即冷打开时的关系检查。
- `dsh-compaction-basic\lib\index.js`：`_registerAutomaticCompaction` 注册的 pre-step 监听器。
