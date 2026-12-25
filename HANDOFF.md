# dsh-study-team 重写交接文档

> 状态：当前 `v1` 是用于保留历史和重新设计的基线，不代表已经满足最新需求，也不建议直接继续堆补丁。
>
> 核对环境：DeepSeek Harness `0.3.0-rc.5`，Windows。
>
> 当前离线测试：`101/101 checks passed`。这些测试主要验证同步 fake context 中的既有行为，不能证明真实异步生命周期、权限传播和文件边界正确。

## 1. 这份文档怎么读

本文区分四类内容：

1. **当前真实行为**：代码现在实际上怎么运行。
2. **已确认的新需求**：用户在讨论中已经明确选择的方向，重写时应遵守。
3. **确定缺陷**：从代码路径可以确认的问题。
4. **设计限制或风险**：是否修改取决于目标，不应全部当作同等级 bug。

建议新对话先完整阅读本文，再阅读 `lead.js`、`cordis.patch.yml` 和 `tests/lead-harness.mjs`，不要只根据 README 理解现状；部分文档已经与代码漂移。

## 2. 当前仓库结构

| 文件 | 当前职责 |
|---|---|
| `cordis.patch.yml` | 声明 `study-lead`、`study-summarizer`、`study-explorer`、`study-executor`、`study-memory` 五个 preset，以及 persona、工具和部分 compaction 配置 |
| `lead.js` | lead 的四个自定义工具、transcript 构造、子代理启动与续用、executor 池、memory 事件监听和队列 |
| `index.js` | 无副作用的包入口 |
| `tests/lead-harness.mjs` | 基于 fake Cordis context 的离线测试 |
| `README.md`、`docs/DETAIL.md` | 设计说明和用户文档，存在若干过时内容 |

仓库没有自己实现通用 LLM loop。外层“模型请求 → 工具调用 → 工具结果 → 再请求模型”由 DSH 提供；本仓库实现的是角色组合和编排插件。

## 3. 当前角色与数据流

```text
学习者
  → study-lead
      ├─ ask_summarizer → 新建 study-summarizer → 相关历史
      ├─ ask_explorer   → 新建 study-explorer   → 资料和 memory 摘录
      ├─ list_executors → 查看 executor 线程
      └─ ask_executor   → 新建或续用 study-executor → 学科答案
  → lead 输出最终回复
  → completed turn 后后台启动 study-memory
```

关键事实：

- 新 helper 使用 `provider: 'spawn'`、`delivery: 'caller'`。
- `spawn` child 从空对话开始，不继承 lead 的对话内容；默认继承 cwd、模型和权限快照。
- `delivery: 'caller'` 不会给 lead 自动注入完成通知，插件必须等待并传递结果。
- summarizer、explorer、memory 每次都是新 child。
- executor 第一次启动后保存 `childId`；同名线程后续通过 `sendMessage` 续用持久 Session。
- executor 的在线状态不是永久的。回答后 Agent 可以卸载，下一次 `sendMessage` 再冷恢复。
- 主代理与 helper 的初始任务和 executor continuation 在当前插件中均只发送 text block，返回值也只提取 text block。

## 4. 已确认的新需求与产品选择

这些是重写目标，不是当前代码已经实现的能力。

### 4.1 Lead 独占检索职责

Executor 不应自行查看 `knowledge_base/` 或 `memory/` 来补上下文。课程资料和学习者历史由 lead 通过 summarizer、explorer 获取后交给 executor。

不建议让 executor 直接 `sendMessage(lead)` 后同步等待答案：lead 此时正阻塞在 `ask_executor` 工具中，容易形成等待死锁。应采用“executor 返回具体上下文需求 → lead 检索 → 续用原 executor”的回路。

也不建议直接把当前 `ask_summarizer` 原样挂给 executor：它通过 `exec.agent` 读取调用者 Session，挂给 executor 后读到的是 executor 自己的 brief 和回答，不是 lead 与学习者的人类对话。

### 4.2 上下文请求必须是结构化具体需求

`CONTEXT_REQUEST` 至多是类型标记，不能是完整响应。协议至少需要区分：

- `answer`
- `context_request`
- lead 回传的 `context_supplement`

示例：

```json
{
  "kind": "context_request",
  "requests": [
    {
      "id": "req-1",
      "source": "course_material",
      "need": "课程中分部积分公式的定义、成立条件和相关例题",
      "reason": "当前 brief 只有最终公式，无法判断是否适用于这道题",
      "suggested_paths": ["knowledge_base/"],
      "expected": "相关原文、文件路径和页码锚点"
    },
    {
      "id": "req-2",
      "source": "earlier_conversation",
      "need": "学习者是否要求逐步推导，以及是否已经学过换元积分",
      "reason": "决定解释深度和可省略步骤"
    }
  ]
}
```

Lead 根据 `source` 调用 explorer 或 summarizer，再以 `request_id` 对应的形式把补充材料发回同一个 executor 线程。内部 context request 不能直接展示成学习者答案。

### 4.3 Executor 可以创建并实际运行脚本

用户已明确选择“创建并运行”，不是只读或只编辑：

- 需要 `read`、`write`、`edit`、`apply_patch` 中的必要能力；
- 需要按平台开放的 shell/脚本执行能力；
- 脚本和临时产物统一放在 `.study-scratch/`；
- 不得修改课程资料、`knowledge_base/` 或 `memory/`。

第一版可以接受用 system prompt 约束文件用途，但要明确：**prompt 是行为约束，不是安全边界**。Shell 也能读文件，不能只限制 `read` 就声称完成了隔离。

### 4.4 Executor 权限始终跟随 lead

用户已明确选择“始终跟随 Lead”，不是创建时固定权限：

- lead 升权或降权时，在线 executor 应同步；
- 离线 executor 在后续冷恢复、开始新 turn 时，应先与 lead 当前权限对账，再允许模型或工具执行；
- 新建 executor 自然继承 lead 当前权限；
- delegated child 的 approval 仍保持 `never`，不因为 lead 是 `ask` 就向用户弹审批；
- 已经开始的操作和持久进程不能被追溯提权或降权，只能保证后续受限调用使用新权限；需要立即停止的降权场景应取消旧活动。

“所有 executor 跟随 lead”不能只实现成遍历在线 Agent，否则离线 executor 日后会带旧权限复活。

### 4.5 Summarizer 不设置长度上限

用户明确要求：

- 输入 transcript 不设置 24,000 字符截断；
- 输出不设置 1,800 字符上限；
- 暂不考虑超过模型上下文上限的情况。

这部分已经落地，不要在重写时无意中恢复旧限制。

### 4.6 其他已讨论但尚未实施的方向

- Summarizer 和 explorer 任务相互独立，可以并行；当前默认仍串行。
- Explorer 的 `paths` 可以不是 `knowledge_base` 或 `memory`：当前允许工作目录内任意已存在目录，包括 `.`；默认未传时才使用上述两个目录。
- 当前 lead → executor 只传纯文字。DSH 本身支持 `ContentBlock[]`，未来如需图片应显式增加多模态传递，而不是借开放课程目录读取来解决。

## 5. 确定缺陷与高风险问题

### 5.1 Executor 的信息边界不符合最新需求

位置：`cordis.patch.yml` 的 executor persona 和工具配置。

当前 prompt 明确允许 executor 在 brief 缺信息时读取 `knowledge_base/`、`memory/`，并挂载 `read + glob + grep`。这与“lead 独占检索”冲突。

同时当前 executor：

- 没有 `write`，不能从零创建脚本；
- 没有 shell，不能运行脚本；
- 没有 answer/context_request 协议；
- 会继续自行读取课程资料。

这是重写的第一优先级，而不是靠追加一句“尽量不要读”就能完整解决。

### 5.2 跨目录 executor 恢复会串用旧目录线程

位置：`lead.js` 的 `ensurePool`（当前约 422 行）和 `ask_executor` 的 pool key。

Pool key 虽然包含 `agent.id + cwd`，但每个新 pool 都会通过 `listDescendants()` 导入该 Session 下所有 `study answer:` 标签，完全不校验 child 的 cwd，标签中也没有目录信息。

结果：

```text
目录 A 创建 improper-integrals
→ lead 切到目录 B
→ B 创建新 pool
→ recovery 又导入 A 的 executor
→ 同名问题继续旧目录 child
```

影响是旧课程 cwd、文件环境和推理历史串入新课程。

现有“切目录会新建”的测试通过，是因为主 fake 的 `listDescendants()` 永远返回 `[]`，绕开了真实恢复路径。

### 5.3 权限传播没有实现

当前 child 只继承创建时的权限快照，已有 executor 不随 lead 后续变化。离线 executor 冷恢复时读取的是自己 Session 中的旧权限。

这与已选择的“始终跟随 lead”不符。重写必须同时覆盖：

- 在线 running executor；
- 在线 idle executor；
- 离线但可 continuable 的 executor；
- lead 降权；
- 权限切换与正在执行的 turn/tool 的竞态。

只监听 `ctx.agents.get()` 能取到的 executor 不足以满足需求。

### 5.4 已启动 helper 的取消和清理不完整

位置：`lead.js` 的 `runChild`（当前约 315 行）、`continueExecutor`（约 398 行）和插件 effect 清理。

问题：

- `runChild` 等待 `activation.result`，但没有在 abort 时主动 `activation.dispose()`；
- continuation 的 answer Promise 没有 abort/timeout；
- `replyWaiters` 没有统一卸载清理；
- 插件 effect 只清 timers；
- continuation 失败时会把包括取消在内的错误都当成 executor 失效，删除映射并尝试新建，可能不必要地丢失连续线程。

因此点击 lead 的“停止生成”时，如果 child 已启动或消息已接受，停止流程可能仍等待 child 收尾；child 不一定随用户点击立即停止。

### 5.5 Memory 排队任务没有捕获该轮 cwd

位置：`lead.js` 的 `runMemory`（当前约 725 行）和 `runChild`。

`runMemory` 只捕获 agent、prompts、reply，启动 child 时没有传 cwd。若 A 目录的任务排队，等待期间 lead 切到 B，任务实际启动时可能继承 B，从而把 A 的学习记录写入 `B/memory/`。

应在事件发生时捕获目录，并把目录作为任务不可变属性传递到实际启动。

### 5.6 Memory 与下一轮读取没有顺序保证

Memory 是 fire-and-forget。下一轮 explorer 和 executor 不等待上一轮 `memoryQueue`，可能读到：

- 旧记忆；
- 多文件更新到一半的中间状态。

同时 memory 使用独立、无 timeout 的 AbortSignal。如果一个 child 永不 settle，后续同 Session 的 memory 更新会全部堵在队列中。

需要明确选择一致性策略，而不是只依赖“后台任务通常很快”。

### 5.7 长期 executor 没有 compaction

只有 lead 配置了 compaction；executor 没有。

长期复用线程会不断积累 brief、回答、工具调用和文件读取结果，最终可能达到上下文上限。虽然用户暂时不考虑 summarizer 无上限导致的模型超限，但这不等于 executor 长线程可以无限积累。重写应明确采用 compaction、线程归档或受控重建中的哪一种。

### 5.8 初次 child 调用忽略非成功 stopReason

位置：`runChild` 的结果处理。

当前只有文本为空时才检查 `diagnostic/stopReason`。只要 output 中有非空文本，即使 child 是 aborted、error、max-tokens 等异常结束，也会把部分文本当完整结果返回。

Continuation 路径要求 `turn/end completed`，两条路径语义不一致。

### 5.9 没有 executor 删除、关闭或数量控制机制

当前没有：

- `delete_executor` / `close_executor`；
- TTL、LRU 或线程数量上限；
- 回答后自动删除；
- pool 整体清理。

Continuation 失败时的 `pool.threads.delete(thread)` 只删除内存映射，不删除持久 Session 或 catalog。

应区分：

- **逻辑关闭**：不再允许 pool 继续路由，必要时 dispose 在线 activation；
- **物理删除**：删除持久 Session 和 catalog 记录。

两者不能混称“删除”。

### 5.10 Reply waiter 对直接并发调用不安全

`replyWaiters` 是 `childId → 单值 waiter`。两个直接并发 continuation 命中同一 child 时会互相覆盖；同名新线程并发也可能重复创建。

当前模型工具批次中，这些自定义工具未声明 `isConcurrencySafe`，DSH 默认按 exclusive 执行，因此这不是当前普通模型主路径的已触发 bug。但如果以后开放并行、直接程序化调用或重入，就必须增加每线程串行化或请求/turn 关联，不能继续依赖单值 Map。

## 6. 文件与搜索边界风险

### 6.1 Explorer 的搜索根不是工具级权限边界

`ask_explorer` 在启动前过滤并检查目录，但 child 的 `read/glob/grep` 没有对应的根目录 guard。模型或资料中的提示注入仍可能让 explorer 访问未列出路径。

如果目标只是减少正常行为中的乱跑，prompt 可能足够；如果目标是“技术上绝不能访问”，必须增加工具策略或受控文件接口。

### 6.2 Memory 的 `memory/` 限制不是工具级权限边界

Memory 当前默认挂载完整 `tool-fs` 和搜索工具，包括：

- `read`
- `read_image`（运行条件满足时）
- `write`
- `edit`
- `apply_patch`
- `glob`
- `grep`

“只能写 `memory/`”只存在于 prompt。只要 Session sandbox 允许，memory 也可以修改 `knowledge_base/` 或其他文件。

### 6.3 搜索根的 symlink/junction 可逃逸工作目录

`resolveSearchRoots` 只在 realpath 前做词法 `isInside`。`fs.resolve` 后只 stat target，却把原始 absolute 路径加入 existing，没有对规范化后的 base/target 再做包含检查。

工作区内的 symlink/junction 指向外部目录时，该根可能被接受。Fake fs 的 resolve 是恒等映射，因此测试覆盖不到。

### 6.4 文件系统错误被误报成目录不存在

`resolve/stat` 的所有异常都进入 `missing`，权限拒绝、I/O 错误和后端故障最终都会被报告为“目录不存在”。

只有 outside 根时，当前文案也可能未经 stat 就说 “None ... exist”，原因不准确。

## 7. 停止生成与 transcript 的边界行为

### 7.1 停止普通文本生成

当前 DSH 会保留停止前已落盘的部分 assistant 文本，turn 以 aborted 结束；停止后的新 prompt 在旧 turn 收尾后进入下一 turn。Aborted lead turn 不触发 memory。

### 7.2 停止时正在等待 helper

已启动 child 不一定立即取消。工具执行器会等待已启动工具体 settle，而当前插件没有完整 dispose/abort 逻辑，因此用户可能感到停止被延迟。新 prompt 会等旧 turn 清理后再处理，不会自动重试旧 prompt。

### 7.3 Aborted turn 会进入后续 summarizer transcript

`buildTranscript` 排除未闭合 turn，但不排除 aborted turn。它会保留该轮真实用户消息和停止前的非空 assistant 文本，并标为：

```text
Assistant (final reply): <可能并不完整的部分回复>
```

这可能误导后续回答。重写时应决定：排除 aborted、标记 partial，还是保留并明确其状态。

### 7.4 Compaction 摘要被 transcript 完全跳过

Transcript 会排除 compaction replacement 和摘要。长会话中，summarizer 因此既看不到被压缩的原文，也看不到替代它们的摘要，只能读取仍保留的 append-origin 事件。

在取消 transcript 长度上限后，这属于用户暂时接受的模型上下文风险之外的另一个信息完整性问题，需要重新设计而不是继续打截断补丁。

## 8. 其他语义与文档问题

### 8.1 Helper 状态注入与 caller delivery 矛盾

`injectHelperStatus` 写着：

```text
Their results arrive on their own
```

但所有初次 helper 都是 `delivery: 'caller'`，不会自动向 lead 注入完成通知。若旧 helper 因取消等原因仍运行，这句话会误导 lead。现有测试只覆盖 running 为空。

### 8.2 Summarizer 和 explorer 当前不能在同批工具调用中并行

它们没有声明 `isConcurrencySafe`，所以当前默认 exclusive。两者实际可以并行，但除了声明并发安全，还需要 lead 在同一模型 step 同时发起调用；分属不同 step 时仍串行。

### 8.3 当前输入输出被封装成纯文字

- `ask_executor.brief` schema 是 string；
- `runChild` 固定构造 `[{ type: 'text', text: spec.prompt }]`；
- continuation 同样只发送 text block；
- `textOf` 只提取 text block；
- summarizer transcript 忽略图片等非文本内容。

这是当前封装限制，不是 DSH 框架只能传文本。重写若有图片需求，应显式设计，不要无意中丢内容。

### 8.4 文档漂移

- Explorer persona 提到 `list`，实际没有该工具。
- `docs/DETAIL.md` 工具表重复表头。
- 工具表漏列 explorer/executor 的 `glob`、`grep`，以及 memory 的 `apply_patch`、条件可用的 `read_image`。
- 文档说 lead “exactly the three helper calls”，实际还有 `list_executors`，总计四个自定义工具。
- `lead.js` 顶部仍写“three synchronous helper tools”，与四个工具不一致。
- `tests/lead-harness.mjs` 顶部运行命令仍写 `node .tmp/study-team-harness.mjs`，正确命令是 `node tests/lead-harness.mjs`。
- README 说只有 `node:path` 和 `node:fs` 被导入，当前实际只导入 `node:path`。
- “next session picks up yesterday's threads”等表述容易误解；实际恢复依赖同一个 lead Session 的持久后代树，不是任意新 Session 都能发现旧 executor。

## 9. 测试现状与盲点

当前测试为 `101/101` 通过，包含新增长 transcript 不截断、最早历史仍保留的检查。

主要盲点：

1. `startActivation` 基本立即 `Promise.resolve`，没有可控 pending 生命周期。
2. `sendMessage` 固定通过 `setTimeout` 回放完整 turn，没有真实 cold resume、运行中 steer 或事件缺失。
3. 主 fake 的 `listDescendants()` 永远为空，跨目录恢复路径未测。
4. 未测 abort、dispose、timeout、插件卸载清理和异常 stopReason。
5. Fake effect 丢弃清理函数，无法验证资源释放。
6. Memory 测试依赖立即完成和固定 sleep，没有下一轮读取、排队切 cwd、卡死队列测试。
7. 状态注入只测没有 running helper 的情况。
8. 没有真实文件系统 symlink/junction、权限错误或工具目录边界测试。
9. Fallback 的“确实新建”断言与早前的 `reuseActivationsBefore` 比较，而不是 fallback 前计数，断言偏弱。
10. “first thread untouched”只重复检查激活总数，没有检查旧线程是否收到 send。
11. 没有 answer/context_request 协议、上下文补充回路、重复请求限流测试。
12. 没有权限在线传播、离线恢复对账、升权与降权测试。
13. 没有真实 shell 创建和运行 `.study-scratch/` 脚本的测试。

重写时应优先建立可控异步 fake 或真实 DSH 集成测试，不要继续只用立即完成的 Promise 证明生命周期正确。

## 10. 推荐的重写结构

不必沿用当前单个超长 `lead.js`。可以按职责拆分：

```text
prompts / preset declarations
  → 只负责各角色 system prompt 和工具组合

context broker
  → lead 独占 summarizer / explorer
  → 解析 context_request
  → 回传 context_supplement

executor runtime
  → answer / context_request 协议
  → 线程路由、每线程串行化
  → cwd、权限、取消、超时和恢复

permission reconciler
  → 在线 executor 即时同步
  → 离线 executor 冷恢复时对账
  → approval 永远 never

memory runtime
  → 捕获该轮 cwd
  → 明确读写顺序
  → 超时、失败和卸载处理

filesystem / script policy
  → .study-scratch/
  → 明确 prompt-only 与硬隔离的边界
```

建议优先考虑 DSH 的结构化输出能力，或至少使用严格的结构化 envelope，不要只依赖孤零零的魔法字符串区分内部协议。

## 11. 推荐实施顺序

### 阶段 A：先固定行为契约

- 确认 answer/context_request/context_supplement schema。
- 明确 executor 不得读取课程目录和 memory。
- 明确 `.study-scratch/` 脚本权限和 shell 行为。
- 明确权限跟随 lead 的语义，包括降权和离线恢复。
- 明确 executor 逻辑关闭与物理删除的区别。

### 阶段 B：重写核心上下文回路

- Lead 检索 → executor 请求具体上下文 → lead 补充 → 原线程回答。
- 支持脚本创建与运行。
- 加协议、路由和基本集成测试。
- 保留 summarizer 无长度上限的既定要求。

### 阶段 C：重写生命周期和状态一致性

- 权限在线传播与离线对账。
- Abort、dispose、timeout、unload 清理。
- cwd 隔离恢复。
- Memory cwd、顺序和队列退出机制。
- 长线程 compaction 或重建策略。
- 显式关闭线程和保留策略。

### 阶段 D：文档与验收

- 同步 persona、真实工具表和 README。
- 加入真实异步、权限、cwd、取消和文件边界测试。
- 最后才考虑 summarizer/explorer 并行等性能优化，避免在核心协议未稳定时增加并发复杂度。

## 12. 重写时最容易踩回去的坑

- 不要把 `CONTEXT_REQUEST` 当成完整请求；必须有具体需求 payload。
- 不要让 executor 直接给 lead 发消息后同步等待，当前 lead 正阻塞在工具调用中。
- 不要把当前 `ask_summarizer` 原样挂给 executor，它会读错 Session。
- 不要认为所有 executor 都在线；pool 和 `listDescendants()` 包含离线可恢复 Session。
- 不要认为 `turn/end` 等于离线，或离线等于删除。
- 不要只同步在线 executor 权限，否则旧权限会随冷恢复回来。
- 不要把 `pool.threads.delete()` 当成 Session 删除。
- 不要认为 prompt 中的“只能访问某目录”是技术权限边界。
- 不要只用 `read/edit` 实现“创建并运行脚本”；创建需要 write/apply_patch，运行需要执行能力。
- 不要把 aborted turn 的部分 assistant 文本无标记地当作 final reply。
- 不要把非 completed 但有文本的 child 结果当完整成功结果。
- 不要恢复 summarizer 的 1,800 或 24,000 字符限制，用户已明确要求取消。
- 不要在核心协议未稳定前引入更多并行，先解决每线程请求关联和生命周期。

## 13. v1 基线的意义

`v1` 保存的是：

- 原始五角色编排实现；
- 当前 executor 池、memory 和离线 harness；
- 已完成的 summarizer 无长度上限修改；
- 本文记录的完整问题清单和重写决策。

它是重写前的回退点和行为参照，不是推荐继续直接部署的稳定版本。
