# Spike：helper 取消生命周期（task-3）

> 环境实测：DSH `0.3.0-rc.5`（`cordis_inspect` Runtime.getVersion），Desktop `resources\app.asar`，Node `v26.13.0`（跑测试）/ Electron 内置 Node `v24.22.3`（读 ASAR）。
>
> 结论先行：**闸门 3 通过，但有一条必须回到设计的发现（见 §4 第 1 条）。**

## 1. 怎么运行

```powershell
cd C:\Users\icytr\Documents\deepseek-harness\default-workspace\dsh-study-team-v2\.spikes\cancellation
node --test --test-reporter=spec test/
```

本次结果：`tests 19 / pass 19 / fail 0`。测试不使用任何固定 sleep；pending、事件顺序、resume、dispose、超时与 unload 都由测试手动推进（`drain()` 只排空已排队的微任务，不等待时钟）。

| 文件 | 作用 |
|---|---|
| `test/lifecycle.test.mjs` | 19 个可控异步测试 |
| `runtime/helper-calls.mjs` | 被测的最小运行时：统一拥有每个 pending 调用 |
| `fake/dsh-fake.mjs` | DSH 相关行为的可控 fake，每条规则标注对应 DSH 源码行 |
| `vendor/dsh/*.ts` | 从 app.asar 逐字节复制的两份真实 DSH 源码（`*.provenance.txt` 记录来源、大小、sha256），测试直接执行 |
| `tools/asar-*.{mjs,ps1}` | 只读 ASAR 查看工具 |

## 2. 验证了什么

| # | 场景 | 结果 |
|---|---|---|
| 1 | 初次 activation pending 时学习者停止 | 等待以 `cancelled` 结束，`activation.dispose()` 恰好调用 1 次，child 的 `turn/end` 记为 `aborted/parent`，工具结果为 `ABORTED`，无残留 listener / timer / waiter |
| 2 | `startActivation` 仍 pending 时停止 | 不创建 child，无需 dispose |
| 3 | 启动后才 abort `spec.signal`（原始 API 反例） | **child 不会停**，朴素等待会一直挂到 child 自己结束 |
| 4 | 超时 | dispose child，分类为 `timeout`（不是用户取消），lead 的 turn 未被取消 |
| 5 | 非 completed 带文本（`max-tokens` / `error` / `aborted` / `blocked`） | 一律不算成功；文本只作为 `partialText` 保留供诊断 |
| 6 | continuation 接受前 / 接受后停止 | 接受前不发出任何消息；接受后 waiter 中止并 `interrupt` child |
| 7 | continuation 结果来源 | 通过 `subagent/end` 取得，并按 child id 关联；别的 child 结束不会误结算 |
| 8 | 同线程串行 | 第二条消息在第一条结算前不发送 |
| 9 | 插件 unload | pending 的初次、continuation、排队调用全部结束；之后迟到的事件不启动任何新 child，新调用被直接拒绝 |
| 10 | 真实 DSH `epochStopReason` + `foldConsumedWork` | `turn/end` 各取值到 `stopReason` 的映射已用真实代码执行验证 |

## 3. 依据（DSH 0.3.0-rc.5 源码，路径相对 `@deepseek-ai/dsh-*/src/`）

- `exec.signal` 就是 lead 当前 turn 的取消信号：`dsh-agent-loop/agent.ts:426,573`。学习者点击停止时执行 `agent.cancel({ kind: 'user' }, { keepInbox: true })`：`dsh-api-session-controller/commands.ts:566`。
- `startActivation(spec.signal)` 的 signal **只管启动阶段**。创建成功后 caller signal 被移除：`dsh-agent-loop/index.ts:413`；subagent manager 把 `spec.signal` 传给 `agents.create`：`dsh-subagent/manager.ts:1047`。类型文档也写明 “callers own later cancellation through dispose”：`dsh-subagent/types.ts:50`。
  - 注意 `types.ts:170-177` 对 `SubagentStartRequest.signal` 的描述（“canonical cancellation channel … after startup”）对本地 continuable child **不成立**，以上述代码行为为准。
- `dispose()` 用 `{ kind: 'parent' }` 取消 child、等待空闲、结算 `result`，并且是记忆化的：`dsh-subagent/manager.ts:923-934, 1241-1320`。
- 工具 body 一旦开始就不会被框架放弃，必须等它自己结算后才变成 `ABORTED`：`dsh-tools/pipeline.ts:368-407`。所以插件必须自己让等待结束。
- `result.output` 与 `stopReason` 相互独立，取最后一条非空 assistant 消息；文档明确 “a non-completed reason means output may be partial”：`dsh-subagent/assistant-output.ts:1-9`、`types.ts:257`。取消时已流出的文本会以 `interrupted: true` 的 assistant 消息落盘：`dsh-agent-loop/agent.ts:485-498`。
- `turn/end` → `stopReason`：`dsh-subagent/lifecycle.ts:80-106`（本 spike 直接执行该文件）。`aborted`/`interrupted` → `aborted`，`error` → `error`，`max-tokens` → `max-tokens`，`blocked` → `refusal`，`completed` 且无被丢弃输入 → `completed`，其余未知取值 → `error`。
- `sendMessage(..., { signal })` 的 signal 只管到 inbox 接受为止，返回值只有 `messageId`：`dsh-subagent/manager.ts:582-598`。
- 未打 scope 标签的插件根 context 上的 listener 能收到全部 `subagent/end` / `session/event`：`dsh-scope/index.ts:158-185`。
- 插件 unload 不会自动清理注册在 `agent.ctx` 上的东西，需要插件自己保存 disposer：`dsh-doc/references/practices.md:8,19`。

## 4. 发现与处理依据

1. **需要 lead 决策：continuation 无法做到 “结果只由插件传递”。** 通过 `sendMessage` 续用的 child，其结果句柄不会交给调用方；该 epoch 固定为 `delivery: 'parent'`（`manager.ts:1088`），结束时一定会向 lead 发送一条 `subagent-settled` 通知（`manager.ts:1323-1345`）。被取消的 continuation 也会发，内容是 “Background subagent … was stopped before it finished.”，而且 `dispose()` 不能阻止它。lead 空闲时这条通知会 `followup` 唤醒一个新 lead turn；lead 的 turn 正在被取消时，它会改为排到下一 turn（`dsh-agent-loop/agent.ts:171-174, 279-281`）。这与 V2_DESIGN §10.4 “正常取消后不应遗留需要 lead 自行等待的后台答案” 冲突。可选方向（**均未验证**）：
   - lead 的 system prompt 明确忽略 `source.kind === 'subagent-settled'` 的通知；或
   - 在 `agent/pre-step` 中把这类通知从进入 lead 的消息里剔除（该事件允许替换消息，见 `cordis_inspect` Event 目录）；或
   - 绕过 subagent manager，直接用 `ctx.agents.resume` 取得 `AgentHandle` 后 `followup`，自己监听 `turn/end`。这会改变注册表与权限对账的实现方式，需要另做 spike。
2. **初次调用应使用 `delivery: 'caller'`**：这样不会向 lead 注入任何通知（`manager.ts:1324`），结果只经 `activation.result` 返回。测试已覆盖。
3. **取消必须由插件主动执行**：`exec.signal` 中止后要调用 `activation.dispose()`（初次）或 `subagents.interrupt(childId, { kind: 'ancestor', agent: lead })`（continuation，没有可 dispose 的句柄）。只注册 waiter 不够，会让 lead 的工具调用一直挂起。
4. **非 completed 带文本的处理依据**：成功条件只有 `stopReason === 'completed'`。其余情况下的文本可能是被截断的 JSON，不得解析、不得当作 answer、不得触发 memory 更新；可以保留为诊断信息。`stopReason === 'error'` 归为模型/网络错误，其他非 completed 归为 “非 completed stopReason”，两者都与用户取消、超时、unload 区分开（§10.2）。
5. **continuation 的 waiter 关联方式**：先注册 `subagent/end` 监听再调用 `sendMessage`，并按 `info.id === childId` 过滤；配合每线程串行队列，同一个 child 同时只有一个在途请求。若以后放开并行，需要再加 turn 号关联。

## 5. 限制

- **没有安装插件，也没有在真实 DSH 中跑过取消流程。** 上面所有 DSH 行为都来自阅读已安装版本的源码和 `cordis_inspect` 的实时契约；fake 是对这些源码行的复现，不是运行时证据。§16.3 的第 8 项（“停止生成会取消调用链且线程可继续”）仍需在真实环境验收。
- 真实执行过的 DSH 代码只有两份纯函数文件（`lifecycle.ts`、`consumed-work.ts`）。`captureLocalResult` 依赖的模块链太深，没有复制，fake 里是对 `activation.ts:209-223` 的手工转写。
- fake 的 child turn 模型只覆盖 “单步 + 可取消” 这一种形态，没有模拟多 step、工具调用中途取消、重试。
- 没有验证 lead 被取消后，其 inbox 中保留的输入（`keepInbox: true`）会如何影响下一个 lead turn。
- `tools/asar.ps1` 运行时会在本目录生成 `out/` 临时文件，可以随时删除。
