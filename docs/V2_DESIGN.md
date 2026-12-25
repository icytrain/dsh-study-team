# dsh-study-team v2 设计与实施契约

> 状态：已与学习者逐项讨论并确认。本文是 v2 重写的行为契约，不是 v1 现状说明。
>
> 日期：2026-12-25
>
> 目标环境：DeepSeek Harness `0.3.0-rc.5`，Windows Desktop。
>
> 实施原则：保持代码简单；善意输入；能用 system prompt 清楚约束的行为，不额外开发安全隔离设施。
>
> 当前实施证据与未验收项见第 19 节。

## 1. 重写范围与基线

### 1.1 Git 与兼容策略

- v1 只作为历史基线保留，不在 v1 的 `lead.js` 上继续堆补丁。
- 原仓库的 `main`、提交 `059dfb0` 和标签 `v1` 保持不变。
- v2 使用同一个仓库中的 **orphan 分支 `v2`**，从新的根提交开始，不继承 v1 文件历史。
- v2 使用独立 worktree：`../dsh-study-team-v2/`。因此 v1 与 v2 可以同时存在、分别查看和测试。
- 不迁移或恢复 v1 executor Session，不兼容 v1 executor 标签或 pool。
- 旧 `memory/` 将由学习者删除，v2 不兼容旧 memory 文件结构。
- 旧 `knowledge_base/` 将由学习者删除并重新建立，v2 不兼容旧知识库格式。
- 包名继续使用 `@local/dsh-study-team`。
- 继续提供五个 preset id：`study-lead`、`study-summarizer`、`study-explorer`、`study-executor`、`study-memory`。

### 1.2 本次交付范围

本次重写同时包含：

1. 五个 agent preset 及其 Markdown 分节 system prompt。
2. lead 侧编排插件，包括上下文、executor、权限、取消、注册表和 memory 生命周期。
3. `course-knowledge-base` skill 的新格式、提取脚本、模板与校验。
4. 可控异步离线测试、真实文件/脚本测试和真实 DSH 集成验证。
5. README、详情文档、配置说明与验收说明。
6. 更新当前 DSH profile 中安装的 study-team bundle。
7. 将新版 skill 同步到当前实际加载的个人 skill 目录。

### 1.3 信任模型与非目标

- 假设学习者、课程资料和模型输入均为善意，不以防止提示词注入为设计目标。
- 文件目录、搜索范围和脚本用途主要通过明确的 system prompt 约束。
- Prompt 是行为约束，不宣称是安全边界；不额外开发自定义 sandbox、工具拦截器或防注入框架。
- 仍需实现正确的路径解析、错误报告、资源清理和状态隔离，这些属于正确性而非防注入。
- 首版学习链路全文本传递，不支持把图片作为 `ContentBlock[]` 在 lead/helper/executor 之间传递。
- 图片可在知识库构建阶段查看并转录为文字；无法可靠转录的内容必须记为缺口。
- 首版 summarizer 与 explorer 串行执行，不开放并行优化。
- 插件不提供物理删除 executor Session 的能力。

### 1.4 实施前技术闸门

以下机制先分别做最小只读/临时工作区 spike，通过后再写完整实现；不得以“文档已经确定”为理由跳过验证：

1. 插件能否在 lead 新 turn 首个模型请求前追加合法 surface replacement，并在 cold replay 后得到相同视图。
2. 插件能否对真实 delegated child 在线更新 sandbox，并在 cold resume 后、发送新 turn 输入前完成对账。
3. `exec.signal`、activation dispose 和 continuation abort 能否覆盖学习者停止与插件卸载。

Surface 优先使用 Session 支持的 append-only 替换能力；若公开插件路径不允许插件拥有该替换，再评估 DSH compaction 服务公开的 region 替换能力。两者都不可行时，必须报告此版本上的阻断并回到设计讨论，**不得静默改回连续历史，也不得绕过冻结请求自行调用模型**。

权限 spike 同时确认 sandbox 模式、额外可写范围与 approval 的实际接口。不能把包内存在的函数名直接当作插件可用性的证明。

## 2. 角色与总体数据流

```text
学习者
  → study-lead
      ├─ 可直接处理：线程查询/关闭、简单寒暄
      ├─ ask_summarizer → 新建一次性 summarizer → 相关真实历史
      ├─ ask_explorer   → 新建一次性 explorer   → 资料或 memory 摘录
      └─ ask_executor   → 新建或续用持久 executor
                            ├─ answer
                            └─ context_request
                                 → lead 检索
                                 → context_supplement
                                 → 续用同一个 executor
  → lead 交付学习者可见回答
  → completed turn 后新建一次性 memory agent，增量更新共享 memory
```

职责边界：

- **Lead**：调度、检索、协议转发和最终交付；不得自行推导学科答案。
- **Summarizer**：从真实历史转录中筛选相关内容，不回答问题。
- **Explorer**：只读检索指定目录，返回相关资料及来源锚点，不回答问题。
- **Executor**：唯一负责学科推理、解释、批改和脚本计算；不得自行检索课程资料或 memory。
- **Memory**：只把本轮增量所揭示的学习状态整理进共享 `memory/`，不向学习者作答。

管理与简单寒暄可由 lead 直接回应。学科问题、解释、批改和学科澄清必须由 executor 形成学习者可见内容。

## 3. Lead 的每轮上下文隔离

### 3.1 已确认的产品语义

Lead 不采用 DSH 默认的“所有旧轮次持续进入模型输入”的方式，而采用 **每轮隔离**：

- 新 learner turn 的首个模型 step，只看到 system、当前轮真实输入以及本轮新产生的上下文。
- 以前轮次不自动进入当前模型输入；相关历史由 lead 按需通过 summarizer 获取。
- 当前轮内的推理、assistant step、tool call、tool result 和后续模型 step 正常保留，直到本轮结束。
- 下一轮开始时，本轮工作过程也对 lead 隐藏，但完整持久日志不删除。
- 每个 turn 的真实事件仍可用于 summarizer、memory、审计和冷恢复。

### 3.2 实现机制

DSH `0.3.0-rc.5` 没有受支持的“只读过滤完整请求历史”的钩子：

- `agent/pre-step` 的新消息参数不是完整历史。
- 已废弃的 `agent/request` 与现行 `llm/stream` 都不允许改写请求消息。

因此 v2 使用 **append-only surface replacement**：

- 在新 turn 开始时追加内部替换/隐藏事件，使以前轮次不再属于 lead 的模型可见 surface。
- 具体触发点为 `agent/pre-step` 的 `step === 1`、历史派生之前；替换范围只覆盖以前 turn，不排除本 turn 刚准入的真实用户消息。该顺序必须由技术 spike 和集成测试证实。
- 替换事件使用带固定说明的 `user/message`，来源为 `study-team-history-reset`。此时 `step/start` 尚未写入，使用 `system/message` 会在 cold open 时违反持久格式校验；固定说明会出现在模型输入中，但不属于真实学习者历史。
- 原始事件不修改、不删除；Session 日志仍是 append-only。
- 隐藏标记属于内部事件，不作为真实学习者消息或最终回复进入 summarizer/memory。
- 界面不删除原始聊天记录。
- 冷恢复通过重放日志恢复相同的模型可见 surface。
- 替换区间必须保持 tool-call/tool-result 配对完整，并保护初始 system 节点。
- 历史隐藏必须在 lead compaction 计价之前完成，避免先对即将隐藏的历史做无效压缩。

### 3.3 Lead compaction

- lead 保留自动 compaction 与必要的 tool-result pruning，作为**单个长回合**的保险。
- 它不再承担日常的跨轮历史管理；跨轮隔离由上述 surface replacement 完成。
- 当前轮过长、工具结果过大或模型确认 context overflow 时，仍按 DSH 能力处理。
- executor 也启用自动 compaction，见第 8 节。

## 4. Summarizer 的历史转录契约

### 4.1 转录内容

Summarizer 的输入由“当前检索需求 + 以前轮次的真实历史转录”组成。

每个以前轮次只包含：

- 真实学习者发送的消息；
- lead 实际交付的最终回复。

明确排除：

- lead 的思考、推理和中间 assistant step；
- tool call、tool result 和内部协议；
- skill catalog、system reminder、helper 状态等合成注入；
- surface replacement、compaction replacement 和 compaction 摘要；
- 当前正在进行的 turn，因为 lead 已经直接拥有当前输入。

### 4.2 中止与异常轮次

- 学习者中止的轮次：保留该轮真实学习者消息，不包含中止前的部分 assistant 回复。
- 不得把部分回复标为 `final reply`。
- 其他非 completed 轮次同样不能把部分输出当成实际交付的最终回复。
- 转录按真实时间和 turn 顺序组织，并可标注轮次状态，避免把未回答消息与已回答消息混淆。

### 4.3 Compaction 后的历史来源

- Summarizer 从持久日志中的原始真实事件重建历史。
- 即使 lead 当前只看到 compaction 摘要或每轮隐藏标记，summarizer 仍能读取被遮蔽的原始用户消息和实际最终回复。
- 不用 compaction 摘要冒充真实学习者消息或 lead 实际交付回复。

### 4.4 长度与超限

- 不恢复 v1 的 24,000 字符输入截断。
- 不恢复 1,800 字符输出上限。
- 不静默丢弃最早历史，不擅自增加其他字符上限。
- 首版若完整输入超过 summarizer 模型上下文，明确返回错误，不自动分段、不自动换模型、不自动降级截断。
- lead 按检索失败规则继续有限作答，并向学习者说明必要的影响，不暴露原始诊断。

## 5. Executor 上下文协议

### 5.1 承载方式

Executor 使用 **严格 JSON 文本 envelope**：

- 最终 assistant 文本必须且只能是一个 JSON 对象。
- 不允许 Markdown fence、解释性前缀或额外尾部文本。
- 插件解析并做 schema 校验。
- 不使用 DSH `outputSchema`，因为该机制捕获结构化结果后会关闭 child 后续输入，无法向同一 executor 发送 `context_supplement`。
- 所有 envelope 含 `version: 1` 与 `kind`。
- 未识别版本、未知 `kind`、缺失字段、额外字段、重复 request id 均为协议错误。

### 5.2 `answer`

```json
{
  "version": 1,
  "kind": "answer",
  "answer": "学习者可见的 Markdown 回答"
}
```

要求：

- `answer` 为非空字符串。
- 使用学习者语言。
- 不得包含内部 envelope、工具诊断或给 lead 的元信息。
- 课程内容默认用“文档名 + 页码/张号”引用，不向学习者暴露内部知识库文件路径。
- 通识补充必须明确标注，不能伪装成课程资料结论。

### 5.3 `context_request`

```json
{
  "version": 1,
  "kind": "context_request",
  "requests": [
    {
      "id": "req-1",
      "source": "course_material",
      "need": "课程中分部积分公式的定义、成立条件和相关例题",
      "reason": "当前 brief 只有最终公式，无法判断是否适用于这道题",
      "suggested_paths": ["knowledge_base/"],
      "expected": "相关原文、文档名和页码锚点"
    }
  ]
}
```

字段契约：

- `requests` 为非空数组，每项是一个具体、可检索的缺口。
- `source` 为 `course_material`、`study_memory` 或 `earlier_conversation`。
- `id`、`source`、`need`、`reason` 必填。
- `suggested_paths`、`expected` 可选；路径只是建议，lead 仍按 explorer 范围规则处理。
- `context_request` 不得同时夹带学习者答案。
- Executor 不得只输出孤零零的 `CONTEXT_REQUEST` 标记。

### 5.4 `context_supplement`

Lead 完成检索后，向**同一个 executor 线程**发送：

```json
{
  "version": 1,
  "kind": "context_supplement",
  "round": 1,
  "final": false,
  "supplements": [
    {
      "request_id": "req-1",
      "status": "ok",
      "content": "相关原文、完整内部路径和页码锚点"
    }
  ]
}
```

规则：

- 每个 request id 必须恰好有一个对应 supplement。
- `status` 为 `ok`、`not_found`、`error` 或 `timeout`。
- 失败或超时也返回对应项，使 executor 能判断哪些上下文不可用。
- 内部 `content` 可包含完整路径和锚点；最终学习者答案不暴露内部路径。
- `round` 从 1 开始。
- 第二轮补充时 `final: true`，表示之后必须输出 `answer`。

### 5.5 上下文不足与轮数

- 若缺失的课程资料或历史会影响正确性，executor 先发出具体 `context_request`，而不是直接猜测。
- 一次 `ask_executor` 最多允许 **两轮 context supplement**。
- 两轮后仍不足，executor 必须有限作答：说明资料限制，可使用通识但必须标注，不得无限检索。
- 第二轮后仍返回 `context_request` 属于协议错误。
- 多个检索需求可放在同一个 request envelope 中；lead 首版串行处理。
- Executor 不得直接向 lead `sendMessage` 后同步等待，避免 lead 正阻塞在工具调用时形成死锁。

### 5.6 协议纠错与结束状态

- 对 `completed` 但 JSON/schema/协议规则不合法的结果，允许在同一个 executor 线程中纠正 **一次**。
- 纠正消息只说明协议错误和应返回的格式，不启动新线程，不计入两轮上下文补充。
- 第二次仍不合法，本次 `ask_executor` 报错；不得把无效文本交给学习者。
- `aborted`、`error`、`max-tokens`、`refusal` 等非 completed 状态不进入协议纠错。
- 非 completed 即使带有非空文本，也不能被当成完整成功结果。
- 初次 activation 与 continuation 使用一致的成功语义。

## 6. 检索、超时与降级

### 6.1 Summarizer

- 每次调用创建新 child，无持久线程。
- 无文件工具，只处理 lead 提供的转录与检索需求。
- 尽量忠实保留相关原措辞和最终结论，不创造新结论。
- 执行超时默认 **5 分钟**。

### 6.2 Explorer

- 每次调用创建新 child，只读。
- 默认搜索根为工作区下的 `knowledge_base/` 与 `memory/`。
- Lead 可显式指定工作区内任意已有目录，包括 `.`。
- 不默认搜索整个工作区。
- 目录不存在、无法读取、在工作区外必须分别如实报告，不能全部误报为“不存在”。
- 缺少目录时不得擅自扩大到父目录、其他驱动器或用户目录。
- realpath 后的路径也用于正确的工作区归属判断，避免 symlink/junction 造成意外串目录；这不是防注入宣传。
- 返回相关原文、完整内部路径和页码/张号锚点，不回答学科问题。
- 执行超时默认 **5 分钟**。

### 6.3 检索失败策略

- Summarizer/explorer 出错或超时后，不自动重试。
- Lead 记录哪部分上下文不可用，使用其余材料让 executor 按有限作答规则继续。
- 不让一个检索 helper 的故障自动阻塞整个学习回合。
- 不向学习者暴露原始堆栈、凭据、环境细节或冗长诊断。
- 当前 lead turn 被取消时，上述等待必须可被中止。

### 6.4 Executor 等待

- Executor 不设置固定的自动执行超时，因为长推理和脚本计算可能合理存在。
- 学习者停止、插件卸载、权限系统或底层模型/工具错误仍可结束等待。
- 所有 continuation 都有 abort 与资源清理，不允许只注册 waiter 后无限悬挂。

## 7. Executor 注册表、线程与关闭

### 7.1 注册表

不再把显示 label 当作唯一持久事实来源。v2 使用工作区内插件自有注册表：

```text
.study-team/executors.json
```

注册表至少记录：

- registry version；
- lead Session id；
- 规范化工作区路径；
- 逻辑线程名；
- executor child Session id；
- generation；
- active/retired/unavailable 状态；
- created/last-used 时间；
- 对应 scratch 目录。

规则：

- 活跃线程 key 为 `lead Session + canonical workspace + thread name`。
- 恢复时同时验证注册表、后代目录关系、child preset 和工作区，不得导入其他 cwd 的同名 child。
- v1 标签不参与 v2 自动恢复。
- 注册表更新按工作区串行，并采用临时文件 + 原子替换，避免两个 lead 对话互相覆盖。
- 注册表损坏时不盲目扫描并接管所有后代；明确报错，避免串用旧目录线程。
- 插件内存只是缓存，持久 Session 与注册表才是恢复依据。

### 7.2 每线程串行

- 同一 executor 线程的 initial call、continuation、context supplement、纠错和 close 严格串行。
- 不再使用会被并发覆盖的 `childId → 单值 waiter`。
- waiter 至少关联 child、请求和预期 turn，并有统一 abort/timeout/unload 清理。
- 同名线程并发创建必须共用同一个创建过程或排队，不能重复创建。
- 首版 lead 工具调用保持串行；内部设计不得依赖 DSH 默认 exclusive 来代替正确性。

### 7.3 LRU 与逻辑关闭

- 每个 `lead Session + 工作区` 最多 **8 个活跃 executor 线程**，可配置。
- 超过上限时，对最久未使用线程执行逻辑关闭：从活动路由移除并 dispose 在线实例。
- 被 LRU 关闭的持久 Session 仍保留在磁盘。
- 同名线程以后再次显式调用时，创建新 generation 和新 executor Session，不复活已关闭 generation。
- `list_executors` 只列出当前活跃线程，不混入 retired/unavailable。
- `close_executor` 是逻辑关闭；若正在运行，先取消并清理，再标记 retired。
- Lead 只能在学习者明确要求或定义的恢复流程中显式关闭，不得随意删除学习线程。
- Retired 后的下一次同名 `ask_executor` 会直接创建新 generation。工具结果必须向 lead 标明 `new-generation` 及原因 `retired`，避免 lead 把新线程描述成延续旧推理。
- 插件不提供 `delete_executor`，也不物理删除持久 Session。

### 7.4 冷恢复失败

“已登记但无法 cold resume/续用”属于正常路径不应发生的异常：

- 本次调用直接报错，不在同一次调用中自动新建。
- 将该 generation 标为 unavailable，并从 `list_executors` 活动列表移除。
- 持久 Session 保留在磁盘。
- 返回给 lead 的错误说明发生了什么、线程历史未自动迁移，以及可显式重建同名线程或换名新建。
- Lead 下一次再次调用同名 `ask_executor`，就是对同名重建的明确选择；此时创建新 generation，工具结果标明 `new-generation` 及原因 `unavailable`。不增加另一套重建命令，也不得假装旧推理历史仍存在。
- Retired 与 unavailable 因而具有相同的“下一次显式同名调用创建新 generation”语义；区别只在 unavailable 的本次恢复调用先报错，retired 通常在下一次调用才发现不活跃。
- 用户主动取消、暂态模型错误和协议错误不得被误判为“Session 不存在”并触发上述移除。

## 8. Executor 长线程与模型路由

- Executor 启用自动 compaction，以支持长期复用。
- 新 helper（summarizer、explorer、memory、executor）创建时继承 lead 当前模型路由。
- 已存在 executor 后续保持其自身 Session 的模型路由；lead 后来切换模型时，不强制切换旧 executor。
- 权限跟随 lead 与模型路由是两个独立规则。
- Executor 的 brief、协议、工具结果和脚本历史可参与其自身 compaction。
- Summarizer 的完整转录不因其无长度上限而引入截断补丁。

## 9. 权限传播

### 9.1 范围

**所有 helper 都跟随 lead 权限**，不仅是 executor：

- study-summarizer；
- study-explorer；
- study-executor；
- study-memory。

新 helper 创建时继承 lead 当前有效权限；delegated child 的 approval 始终为 `never`。

### 9.2 在线热跟随

- Lead 升权或降权时，所有在线 helper 的有效 sandbox 权限尽快同步。
- 同步覆盖 lead 当前有效 sandbox 模式及运行时可写范围等受支持权限维度。
- 不使用会把 child approval 改回 `ask` 的 preset 设置接口。
- Sandbox 与 approval 是两个维度：lead 的 `ask` 不转换成 child 的 `ask`；child 使用对应 sandbox 范围，但 approval 永远 `never`，需要审批的调用因此会失败而不是向学习者弹审批。
- 若 lead 当前权限为只读，memory 写入和 executor 脚本/文件写入可能被拒绝。不得为完成学习任务偷偷提权；memory 按失败规则保留当前磁盘状态，executor 收到工具错误后有限作答或说明无法执行。
- 权限变化不等于按“停止生成”。

### 9.3 正在运行的 turn

已确认的降权语义：

- 不自动取消当前 executor/helper turn。
- 新权限立即写入并可被后续受限调用读取。
- 尚未开始或即将执行的工具调用按新权限检查；若被拒绝，工具错误反馈给 agent，agent 在当前 turn 内继续。
- 已经开始的操作和持久进程不追溯提权或降权。
- 普通权限模式切换按上述规则不自动取消。若学习者明确要求立即撤销活动，或运行环境把某次降权定义为紧急撤销，则取消旧活动；学习者点击停止始终按第 10 节处理。

### 9.4 离线 executor 对账

- 离线 executor cold resume 后、发送新 brief 或 supplement 前，先与 lead 当前权限对账。
- 对账必须发生在该次新 turn 的模型或工具执行之前。
- 实现顺序为“恢复 child agent → 写入/核对 sandbox 与 approval → sendMessage 启动新 turn”；不得先 sendMessage 再补权限。
- 不得只遍历在线 agent，否则离线 executor 会带旧权限复活。
- 所有 delegated child 始终核对 approval 为 `never`。

## 10. 停止、取消与卸载

### 10.1 学习者停止生成

点击“停止生成”时：

- 取消 lead 当前等待的 summarizer/explorer/executor 调用链。
- 对已启动 activation 主动 dispose/abort；continuation waiter 以 abort 结束。
- 不自动重试，不自动换成新 executor，不因取消删除持久线程。
- Executor 线程保留，之后可显式继续。
- 部分 executor 文本不作为最终 answer 交付，也不触发该轮 memory 更新。
- 原始中止事件仍留在各自 Session 日志中。

### 10.2 失败与取消分类

必须区分：

- 用户取消；
- helper timeout；
- 模型/网络错误；
- 非 completed stopReason；
- 协议错误；
- Session 不可恢复；
- 插件卸载。

只有明确的 Session 不可恢复才进入第 7.4 节流程。其他错误不得一律删除映射并新建。

### 10.3 插件卸载

插件 effect 清理必须覆盖：

- timers；
- reply waiters；
- pending activation；
- continuation；
- memory 任务与队列等待；
- per-thread 串行队列；
- session/event 与权限监听；
- 在线 activation 的 dispose。

不得只清 timers。卸载后的 late event 不得再解析新请求或启动新 child。

### 10.4 Helper 状态注入

- 移除 v1 中“结果会自行到达”的状态注入语义。
- v2 的 helper 结果由插件等待并传递，正常取消后不应遗留需要 lead 自行等待的后台答案。
- `sendMessage` continuation 会产生 `subagent-settled` 通知。对仅含本插件 executor 通知的 proposed step，`agent/pre-step` 返回 `reject`，避免唤醒无意义的新模型 turn；若同批有真实学习者消息，则只过滤这些通知并保留真实消息。
- Memory 是独立后台维护，不向 lead 注入虚假的 helper 完成通知。

## 11. Memory 一致性、队列与内容

### 11.1 共享范围

- 同一工作区的不同 lead 主对话共享同一个 `memory/`。
- 写入队列按**工作区**串行，而不是只按 lead Session 串行。
- 不同 lead 对话可同时存在，但 memory writer 不能并发修改同一工作区文件。
- 各 lead 自己暂存的中止消息不会由另一个 lead 对话结算。

### 11.2 读写顺序

- 下一轮需要读取 memory 前，先等待该工作区中先于此读取的 memory 更新队列 settle。
- 不为后续新入队任务无限扩大本次读取的等待范围。
- 前序更新成功，读取新状态。
- 前序更新失败或超时，读取当前磁盘上的最后落盘状态并继续学习回答。
- 不保证事务快照，也不回滚部分编辑，见第 11.5 节。

### 11.3 正常完成轮次的增量

只有包含真实学习者消息和实际最终回复的 completed lead turn 才触发 memory：

- 捕获该 turn 发生时的工作区，不能等任务启动时再读取可能变化的 cwd。
- 捕获真实用户消息、最终回复和待结算的中止消息。
- 每次更新新建一个短生命周期 memory agent。
- Memory agent 读取当时最新 memory 文件，只处理本次增量。
- 没有值得记录的信息时不创建或修改文件。

### 11.4 中止消息的延后结算

- 用户中止时不立即启动 memory。
- 将该轮真实学习者消息暂存于原 `lead Session + 工作区`。
- 连续中止多次时，累积所有尚未结算的学习者消息。
- 暂存状态持久化到 `.study-team/memory-state.json`，至少包含 lead Session、工作区、turn/message id、真实文本和状态；重启后可以恢复，不能只放插件内存。
- 只有包含这些消息的 memory 更新成功后，才把它们标记为已结算并清除暂存。入队、开始执行、超时或失败都不等于结算成功。
- 下一次同一 lead 正常完成时，memory 输入包含：
  1. 此前所有未回答的中止消息，并明确标注其状态；
  2. 本轮真实学习者消息；
  3. 本轮实际最终回复。
- 不包含中止轮的部分 assistant 文本。
- 不同 lead Session 不互相带入中止消息；不同工作区不交叉写入。
- 若之后没有正常完成回合，这些暂存消息不自动写入 memory，但原始 Session 日志仍保留。

### 11.5 120 秒超时与部分编辑

- 每次 memory 更新从实际开始执行计时，默认 **120 秒**。
- 超时后取消并放弃这一次更新，不自动重试，也不单独补写该 completed turn 自己的“用户消息 + 最终回复”增量。
- 其中包含的历史中止消息若未成功结算，仍按第 11.4 节保留为 pending，并可由下一次正常完成回合再次携带。这不是自动重试超时任务，而是尚未结算消息的持续状态；本次 completed turn 自身的增量不自动保留重试。
- 未来正常完成的回合仍按新增量创建新的 memory agent；不是永久停用 memory。
- 启动下一 writer 前，必须等超时任务取消收尾，避免并发写入。
- 超时前已经落盘的修改保留，不回滚。
- 后续 memory agent 读取实际磁盘状态继续整理，因此“旧记忆”可能包含超时任务已完成的部分编辑。
- 不为首版增加多文件快照、事务回滚或 journal 重放。

### 11.6 Memory 内容模型

只保存提炼后的学习状态，不保存逐轮 chronological journal。建议结构：

```text
memory/
├── MEMORY.md
├── learning-profile.md
├── topics/*.md
└── questions/*.md
```

内容原则：

- `MEMORY.md` 是索引，不是无限增长的流水账。
- 记录学习偏好、主题掌握证据、未决/已放弃问题、常见错误和有效解释方式。
- 区分证据与推断；“讲过”不等于“掌握”。
- 优先更新已有条目，避免近重复。
- 文件保持短、事实化、可检索。
- Memory 只写 `memory/`；课程资料和知识库只读。该边界由 prompt 约束，不宣称硬隔离。

## 12. Executor 脚本与 `.study-scratch/`

### 12.1 文件范围

- Executor 不读取 `knowledge_base/`、`memory/`、原始课程资料或其他项目文件。
- 所需课程与学习者上下文只能由 lead 提供。
- Executor 只在自己的 scratch generation 目录中创建、读取、编辑脚本与产物。
- 上述行为用明确 prompt 约束；shell 能力不被宣称为安全沙箱。

目录设计：

```text
.study-scratch/
├── uv-cache/
└── <thread>-<generation>/
    ├── ...脚本
    └── ...产物
```

- 同一线程 generation 内可复用自己的脚本。
- 逻辑关闭、LRU 或同名重建均不自动删除 scratch。
- 同名新 generation 使用新目录，避免无意复用旧推理线程的产物。
- 学习者以后可手动清理，插件不自动清理。

### 12.2 Python 与依赖

- 只允许 Python 脚本，执行只能通过 `uv run`。
- 不调用裸 `python`，不使用 `pip`，不允许 Node 或其他运行时。
- 不显式创建虚拟环境，不修改项目依赖或全局环境。
- 可通过 PEP 723 在脚本中声明第三方依赖，由 `uv run` 解析。
- `UV_CACHE_DIR` 指向工作区 `.study-scratch/uv-cache/`。
- 使用 `--no-project` 等适当方式避免把 scratch 脚本绑定到外层项目环境。
- 文件创建与编辑优先使用文件工具；shell 用于 `uv run` 执行，不把 shell 当作绕过目录约定的手段。
- 脚本测试验证正常指令遵循与真实执行，不开展恶意提示词注入测试。

## 13. 课程知识库 v2

### 13.1 Skill 源码与安装

- 新 skill 源码纳入本仓库，建议位置：`skills/course-knowledge-base/`。
- 同步更新当前实际加载目录：`~/.dsh/skills/course-knowledge-base/`。
- 仓库是版本化来源，个人目录是当前安装副本，避免只改个人目录而无法追踪。
- 不兼容旧知识库；首次由学习者删除旧库并重新建立。

### 13.2 默认位置与来源

- 默认在当前工作区根目录建立统一的 `knowledge_base/`。
- 同一工作区中来自不同目录的课程资料默认进入同一个知识库。
- 学习者明确指定输出位置时可覆盖默认位置。
- 原始文件只读，不修改、不移动、不删除。
- 支持 PDF、PPTX、DOCX、XLSX；旧 Office 格式先按 office skill 转换。
- 处理 PDF/Office 前加载 `office` skill。
- Python 提取使用 `uv run` 与 PEP 723 依赖；PDF 使用 PyMuPDF。
- 跳过已有 `knowledge_base/`、临时文件和提取产物，不递归把自己的输出当输入。

### 13.3 内容组织

采用“**文档笔记 + 原文提取 + 主题索引**”，不生成跨文档综合主题笔记。

建议结构：

```text
knowledge_base/
├── README.md
├── index.md
├── notes/
│   └── <slug>.md
└── _extract/
    ├── <slug>.md
    ├── <slug>.json
    └── images/<slug>/...
```

- `notes/<slug>.md`：每份来源资料一篇完整整理笔记。
- `_extract/<slug>.md`：带原始页码/张号锚点的全文提取，供回查。
- `_extract/<slug>.json`：来源路径、类型、slug、sha256、页/张数、警告、视觉检查等元数据。
- `index.md`：文档索引和主题速查，只负责导航，不混合不同来源结论。
- `README.md`：知识库结构、检索方式、引用规则与更新方式。
- 图片只为构建时识别与核对保留；学习链路首版不把图片传给 executor。

### 13.4 笔记质量与锚点

- 默认中文整理，保留原文术语、符号和 LaTeX 公式。
- 按原资料章节组织，保留定义、结论、成立条件、步骤、公式、例题、关键数据、限制与易错点。
- 整理笔记不是逐字复制 `_extract`，也不是空泛摘要。
- 每个可回溯要点保留原文页码/张号，不自行重编号。
- 整理者补充必须显式标注，不得伪装成原文。
- 看不清或无法确认的内容记为缺口，不猜测。
- 必须完整读取提取稿并覆盖到最后一页/张；长资料可分块处理，但不能只整理开头。
- 对需要看图的内容在构建阶段转录；不能可靠转录的明确记录。

### 13.5 增量更新

- 以来源路径与 sha256 判断变化。
- 来源与哈希均未变且笔记存在：跳过，不重复生成。
- 同一来源内容变化：沿用对应 slug，重新提取并更新该文档笔记和索引，不新增重复条目。
- 不同来源发生 slug 冲突：使用稳定后缀区分。
- 其他文档的笔记和索引条目保留。
- 来源文件以后消失时，增量模式不自动删除既有笔记；只有学习者明确要求全量重建时才清空重做。
- 全量重建前必须确认目标确实是知识库输出目录，不触碰来源文件。

### 13.6 自检

每次构建或更新至少验证：

- 输出位置正确，来源未修改；
- 提取稿、元数据和笔记存在且非空；
- 页码/张号锚点与提取稿一致；
- 覆盖完整页/张范围；
- index 链接正确且主题入口有效；
- visual review 已完成或明确记录缺口；
- 未把 `_extract` 直接冒充整理笔记；
- 增量更新没有重复或误删其他来源条目。

## 14. System prompt 规范

所有 agent 的 system prompt 使用 Markdown 分节，不再堆叠无层次长段。按角色选用以下结构：

```markdown
## 人设与职责
## 输入与上下文
## 工作流程
## Filesystem & Data
## 工具与脚本
## 上下文请求协议
## 输出与引用
## 取消、错误与降级
## 禁止事项
```

要求：

- 明确职责边界和主动行为，适应主动性较强的 agent。
- Lead 不得解题；executor 不得自行检索；memory 不得编造掌握程度。
- 用可检查的规则描述何时请求上下文、何时必须回答、何时允许直接管理回复。
- JSON envelope 字段、两轮上限、一次纠错和 `final` 规则必须在 executor prompt 与插件校验中一致。
- Prompt 中的目录约束是行为规范，不在文档中宣称技术安全边界。
- 学习者可见回答使用其语言、Markdown 和正常数学格式；内部路径不默认展示。

## 15. 建议实现结构

保持原生 ESM JavaScript + YAML，不引入不必要的前端、构建系统或通用 LLM loop。建议按职责拆分：

```text
cordis.patch.yml
index.js
src/
├── lead.js
├── config.js
├── context/
│   ├── history-reset.js
│   ├── transcript.js
│   └── broker.js
├── runtime/
│   ├── children.js
│   ├── permissions.js
│   └── cancellation.js
├── executors/
│   ├── protocol.js
│   ├── registry.js
│   └── runtime.js
└── memory/
    └── runtime.js
skills/
└── course-knowledge-base/
    ├── SKILL.md
    ├── assets/
    └── scripts/
tests/
docs/
```

职责说明：

- `history-reset`：每轮 surface 隔离与 tool pairing。
- `transcript`：真实历史、final/aborted 状态与 compaction 原事件重建。
- `broker`：summarizer/explorer、context request/supplement 和降级。
- `children`：初次 activation、continuation、stopReason、waiter 和统一清理。
- `permissions`：在线热跟随、离线对账、approval never。
- `protocol`：严格 JSON/schema、两轮限制和一次纠错。
- `registry`：工作区/lead/线程/generation、LRU 和恢复验证。
- `memory runtime`：工作区队列、读屏障、中止消息暂存和 120 秒生命周期。
- `cordis.patch.yml`：五个 preset、Markdown prompt、工具组合和 compaction。

建议可配置默认值：

| 配置 | 默认值 |
|---|---:|
| executor 活跃线程上限 | 8 / lead Session + 工作区 |
| context supplement 轮数 | 2 |
| 协议纠错次数 | 1 |
| summarizer/explorer 超时 | 300,000 ms |
| memory 更新超时 | 120,000 ms |
| executor 自动超时 | 无 |

## 16. 测试与验收契约

不能再用“立即 resolve 的同步 fake”证明异步生命周期正确。测试至少分三层。

### 16.1 离线单元与可控异步测试

必须覆盖：

1. answer/context_request/context_supplement schema、额外字段、重复 id 和严格 JSON。
2. 两轮补充、第三轮请求拒绝、一次协议纠错、非 completed 有文本不算成功。
3. 当前 turn 排除、真实 final 筛选、aborted 只留用户消息、compaction 后仍读原始事件。
4. 每轮 surface reset、system 保护、tool pairing、cold replay。
5. 初次 activation pending、continuation pending、事件延迟、取消、dispose、timeout、unload。
6. waiter 请求/turn 关联、同名创建去重、每线程串行。
7. 跨 cwd 恢复隔离、注册表损坏、retired/unavailable、LRU 8。
8. 在线 running/idle 与离线 continuable 权限对账、升权、降权、approval never、当前 turn 不自动取消。
9. Memory 工作区级串行、跨 lead 共享写锁、读屏障、cwd 捕获、连续中止累积、超时后未来更新照常。
10. Memory 超时保留部分落盘修改、不回滚、不自动补写 completed turn 的失败增量；未成功结算的中止消息在重启后仍 pending。
11. 插件卸载后无 late event 启动新任务。
12. Retired/unavailable 后同名新 generation 的 lead 可见状态与历史不继承提示。

异步 fake 必须能手动控制 promise、事件顺序、resume、dispose 和错误，不使用固定 sleep 作为主要同步手段。

### 16.2 真实文件、脚本与知识库测试

- 在临时工作区验证真实 realpath、目录错误和 junction 路径归属。
- 验证 `.study-scratch/` 下创建并通过 `uv run` 执行 Python 脚本。
- 验证 PEP 723 内联依赖与 `UV_CACHE_DIR` 指向 scratch。
- 验证课程资料、KB 和 memory 的正常 prompt 约束流程。
- 用代表性 PDF/PPTX/DOCX/XLSX fixture 验证提取、页码、完整覆盖、索引、hash 增量与更新。
- 不兼容旧 KB/memory，不编写迁移测试。

### 16.3 真实 DSH 集成验收

更新当前安装后，在新 Session 中验证：

1. 五个 preset 可加载，插件无启动诊断。
2. Lead 新一轮看不到旧工作过程，但 summarizer 能取回真实历史。
3. Lead 独占检索，executor 不读取 KB/memory。
4. Executor 能发起具体 context request，lead 补充后原线程回答。
5. 两轮限制、一次纠错、内部 JSON 不直接展示给学习者。
6. Executor 能在 scratch 创建并运行 Python/uv 脚本。
7. 权限在线传播与离线 cold resume 对账，approval 始终 never。
8. 停止生成会取消调用链且线程可继续。
9. Memory 的正常增量、中止累积、共享队列和超时行为。
10. DSH 重启后的注册表、executor cold resume 和每轮隔离重放。

## 17. 安装、重启与发布顺序

DSH 可能需要在安装或更新后重启才能干净加载某些 Host/preset/skill 内容，因此验收不能依赖 HMR 猜测：

1. 完成代码与离线测试。
2. 更新当前 study-team bundle 和个人 course-knowledge-base skill。
3. 读取安装结果；若返回需要重启或重新加载，严格照做。
4. 为排除旧 revision 与缓存影响，正式集成验收前主动重启一次 DSH。
5. 重启后新建 Session，不使用旧 Session 证明新版行为。
6. 再执行一次重启后的 cold resume 验收。
7. 若当前 GUI 仍展示旧 preset revision，不启动替代服务器，不宣称热更新；先核实安装状态和实际加载版本。

推荐提交顺序：

1. orphan 分支根提交：本设计文档与仓库说明。
2. 核心协议、上下文隔离与 executor runtime。
3. 权限、取消、注册表与 memory。
4. 知识库 skill。
5. 测试、文档和真实安装验证。

每一步保持可审查，不向 v1 回填补丁。

## 18. 完成定义

只有同时满足以下条件，v2 才算完成：

- 本文中的行为均有对应实现或明确的测试证据。
- 离线可控异步测试通过，不再以 v1 的 `101/101` 作为正确性的主要证据。
- 真实 uv/Python 脚本测试通过。
- 知识库新格式与增量更新测试通过。
- 当前安装已更新，DSH 已按要求重启，新 Session 的真实核心链路通过。
- README、DETAIL、prompt、实际工具表和配置一致。
- v1 的 `main`/标签与原目录保持不变，v2 的全部工作位于 orphan `v2` worktree。
- 不宣称 prompt 目录约束是安全边界，不宣称旧 executor/memory/KB 得到兼容。

## 19. 当前实施状态（2026-12-25）

### 19.1 已落地的生产修复

- Lead 已声明 `sessionQuery` 注入。Executor continuation 由 `subagents.sendMessage` 完成 cold resume，不再用通用 `agents.resume` 代替 subagent 恢复。
- Lead 的历史隔离过滤器只在空闲 turn 的 step 1 拒绝“仅含 owned helper 通知”的输入；活动 turn 的后续 step 过滤通知并继续生成，避免 executor 完成后 lead 以 `blocked` 结束。
- 过滤器同时覆盖 continuation 的 `subagent-settled` 与一次性 helper 的 `agent-message`，memory 后台结果不会唤醒额外的 lead turn。
- 权限 reconciler 的 `agent/created` 与 `agent/disposed` 监听均为全局监听，使 lead scope 能接收独立 child scope 的生命周期事件。离线 child 在新输入前完成 sandbox 与 approval 对账。
- `SESSION_QUERY_SESSION_NOT_FOUND` 和 `SESSION_QUERY_CORRUPT_SESSION` 进入 unavailable 路径；持久化临时故障不自动切换 generation。
- 已存在 executor 的新 brief 会重述注册表中的 scratchDir 和 `UV_CACHE_DIR`，避免长线程 compaction 后丢失目录约束。
- Memory 兼容同 ID Session 投影、缺失事件时间戳及 `interrupted` 中止；lead prompt 禁止直接修改 `memory/`。
- Lead brief 不得自行扩大学习者要求的范围与深度。Executor 默认直接推理，只对确有必要的数值/符号计算做针对性 Python 验证，不得用工具组织答案或生成、转义、校验最终 JSON envelope。该 prompt 约束不改变第 5 节的现有协议。

### 19.2 测试入口与验证证据

- 隔离 profile `study-v2-test` 已将 `@local/dsh-study-team` 加入 `dsh.profile.bundles`；只有 pnpm link 不会挂载五个 preset。
- 测试专用 resume runner 校验 cwd，支持 `--permission-mode`，并在 lead 首次 idle 后等待 memory 子任务登记，避免测试进程提前退出。
- 离线回归为 **102/102 core tests**、**24/24 knowledge-base tests**。五个 preset 的 YAML 组合、测试 overlay 和修改过的 JavaScript 入口通过语法检查。
- Lead `session-86f3363a-7d2b-48f5-85e8-6e57661ff013` 跨多个新进程续用 generation 1、child `9b7e566d-fada-46c3-9d33-c9b1d0b78ade`，`lastUsedAt` 更新，未出现 `EXECUTOR_UNAVAILABLE` 或缺少 `sessionQuery`。
- 同一 child 在注册表 scratchDir 中通过 `uv run --no-project` 执行 `int_x2_0_3.py`，解析与数值结果均为 9；后续 lead turn 以 `completed` 交付。
- Lead `session-c7698391-5e77-4e55-b928-d3474df59abf` 中验证了同一 executor 的 `context_request → context_supplement → answer`，严格协议纠错拒绝了 JSON 前缀和字符串版本号。
- Lead 切换到 `read-only` 后，离线 child 在新 `turn/start` 前追加对应 sandbox 事件，approval 保持 `never`；测试后恢复 `workspace-write`。
- 正常 completed 偏好回合启动真实 memory child 并更新偏好文件；内部 `agent-message` 未再唤醒 lead 或引发撤回。
- 学习者在 Desktop 课程工作区完成了基本链路试用，并发现 executor 过度重复验证、用 Python 生成最终 JSON 的行为。第 19.1 节末尾的 prompt 约束即针对该现象；按学习者要求，尚未进行模型复测。

### 19.3 尚未完成的验收

1. Desktop 的完整验收，包括学习者点击“停止生成”的真实取消链路。
2. 运行中 child 的在线权限热传播真实验证；当前证据为 spike、单元测试和 cold 对账。
3. Memory 的 120 秒超时与跨 lead 共享队列真实验证；当前证据为可控异步与文件测试。
4. 最新 prompt 行为约束的学习者审阅与后续真实模型验证。

详细验证记录见 `docs/VERIFICATION.md`。`.tmp/`、Session、uv cache、scratch 和其他运行时产物不属于提交内容。
