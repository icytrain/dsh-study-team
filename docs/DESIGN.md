# dsh-study-team 设计与行为契约

> 本文是插件的行为契约，已与学习者逐项讨论并确认。
>
> 目标环境：DeepSeek Harness `0.4.0-rc.1`，Windows Desktop。
>
> 实施原则：保持代码简单；善意输入；能用 system prompt 清楚约束的行为，不额外开发安全隔离设施。
>
> 测试是否通过以 `npm test` 的退出码为准；需要人工确认的桌面端行为见 [GUI_CHECKLIST.md](GUI_CHECKLIST.md)。

## 1. 范围与基线

### 1.1 包与兼容

- 包名是 `@icytrain/dsh-study-team`。
- 提供五个 preset id：`study-lead`、`study-summarizer`、`study-explorer`、`study-executor`、`study-memory`。
- 插件不读取、不恢复也不迁移 1.x 版本的 executor Session、标签、pool、memory、scratch 或插件配置。
- 1.x 版本的 `memory/` 目录不由插件迁移或清理。
- 1.x 版本的 `knowledge_base/` 由学习者备份后重新建立。

### 1.2 范围

插件包含：

1. 五个 agent preset 及其 Markdown 分节 system prompt。
2. lead 侧编排插件，包括上下文、executor、权限、取消、注册表和 memory 生命周期。
3. `course-knowledge-base` skill 的格式、提取脚本、模板与校验。
4. 可控异步离线测试、真实文件/脚本测试和真实 DSH 集成验证。
5. README、详情文档、配置说明与验收说明。

### 1.3 信任模型与非目标

- 假设学习者、课程资料和模型输入均为善意，不以防止提示词注入为设计目标。
- 文件目录、搜索范围和脚本用途主要通过明确的 system prompt 约束。
- Prompt 是行为约束，不宣称是安全边界；不额外开发自定义 sandbox、工具拦截器或防注入框架。
- 仍需实现正确的路径解析、错误报告、资源清理和状态隔离，这些属于正确性而非防注入。
- 学习链路全文本传递，不支持把图片作为 `ContentBlock[]` 在 lead/helper/executor 之间传递。
- 图片可在知识库构建阶段查看并转录为文字；无法可靠转录的内容必须记为缺口。
- summarizer 与 explorer 使用 DSH 原生并行批次；每回合最多两批检索，第二批只补充第一批成功结果暴露的新具体缺口。
- 学科回合的 executor 回答由插件直出为 lead 回复（第 5.4 节），lead 不做二次推理。
- 插件不提供物理删除 executor Session 的能力。

### 1.4 对 DSH 内部行为的依赖

第 3.2、9、10 节的实现依赖 DSH `0.4.0-rc.1` 的内部行为（事件时序、持久日志校验、subagent 与权限服务的接口），对应的约束写入上述各节。

修改这些部分或升级 DSH 版本时：

1. 不得以“文档已经确定”或“包内存在同名函数”为由认为行为不变，先在临时工作区用最小 spike 或 `npm run test:integration` 重新确认。
2. Surface 替换若在目标版本不可用，必须报告阻断并回到设计讨论，**不得静默改回连续历史，也不得绕过冻结请求自行调用模型**。
3. 升级 DSH 时核对五个 preset 的 native root `allow` 列表（第 9.5 节）和各 preset 自己挂载的工具行：Desktop 禁用宿主全局的 agent 工具行，由 preset 自己挂载，因此任何一行被移除、改名或禁用都会让对应工具对模型消失。宿主新增的全局工具默认不在 `allow` 中，仍对 study-team agent 不可见。

## 2. 角色与总体数据流

```text
学习者
  → study-lead
      ├─ 寒暄、线程管理 → lead 直接回答，不调用 executor
      └─ 学科回合（每回合恰好一个 executor）
          1. lead 先用工具获取相关记忆与相关历史（必须）
             课程资料按需获取；任一检索失败不重试，带缺口继续
          2. lead 组装固定分节的 Markdown brief
          3. ask_executor → 新建或续用持久 executor（每回合仅此一个）
          4. executor 输出 Markdown 回答
          5. completed 且非空 → 插件把该回答逐字作为 lead 的正式回复交付
  → completed 且有实际最终回复的 turn 后，新建一次性 memory agent，增量更新共享 memory
```

职责边界：

- **Lead**：调度、检索、组装 brief 和交付；不得自行推导学科答案，也不改写 executor 的回答。
- **Summarizer**：把真实历史转录中的相关内容总结成摘要，不回答问题。
- **Explorer**：只读检索 `knowledge_base/notes/` 和相关记忆，提取所需信息，不回答问题。
- **Executor**：唯一负责学科推理、解释、批改和脚本计算；不得自行检索课程资料或 memory，也不向 lead 请求补充上下文。
- **Memory**：只把本轮增量所揭示的学习状态整理进共享 `memory/`，不向学习者作答。

管理与简单寒暄由 lead 直接回应，不使用 executor。学科问题、解释、批改和学科澄清都属于学科回合：lead 不写任何过场话，直接开始检索；每回合只调用一个 executor 一次，回答由 executor 产出。

## 3. Lead 的每轮上下文隔离

### 3.1 产品语义

Lead 不采用 DSH 默认的“所有旧轮次持续进入模型输入”的方式，而采用 **每轮隔离**：

- 新 learner turn 的首个模型 step，只看到 system、当前轮真实输入以及本轮新产生的上下文。
- 以前轮次不自动进入当前模型输入；每个学科回合由 lead 通过 summarizer 获取相关历史。
- 当前轮内的推理、assistant step、tool call、tool result 和后续模型 step 正常保留，直到本轮结束。
- 下一轮开始时，本轮工作过程也对 lead 隐藏，但完整持久日志不删除。
- 每个 turn 的真实事件仍可用于 summarizer、memory、审计和冷恢复。

**例外：未被回答的轮次并入下一轮。** 从最近一个**已回答轮次**之后到当前轮为止，所有轮次视为一个大轮，工作过程对 lead 保持可见；一旦交付了完整的最终回复，上下文才清空。术语：

- **已回答轮次**：`turn/end` 的 `reason.kind === 'completed'`，且该轮有实际交付的最终回复（与转录中 `finalReply` 非空同一判定）。lead 就 error 轮次交付了错误说明的，宿主记为 `completed`，同样算已回答（第 10.1 节）。
- **未回答轮次**：其余所有轮次，包括 `aborted`、`error`、`blocked`、`max-tokens`，以及没有最终回复的 `completed`。
- **透明轮次**：内部通知（如 `subagent-settled`）唤醒 lead 后不经模型调用直接关闭的轮次，`completed` 且没有真实学习者消息和最终回复。它既不打断上面的合并，也没有需要保留的内容。

被并入的轮次对 lead **整体**可见：学习者消息、assistant 消息、tool call 和 tool result 都在当前轮的模型输入里，作为一个连续区间。合并的只包括紧挨当前轮之前的连续未回答轮次（中间的透明轮次跳过）；一旦之后有轮次被回答，更早的未回答轮次就回到“只进 summarizer”的常规状态。

### 3.2 实现机制

DSH `0.4.0-rc.1` 没有受支持的“只读过滤完整请求历史”的钩子：

- `agent/pre-step` 的新消息参数不是完整历史。
- 已废弃的 `agent/request` 与现行 `llm/stream` 都不允许改写请求消息。

因此插件使用 **append-only surface replacement**：

- 在新 turn 开始时追加内部替换/隐藏事件，使以前轮次不再属于 lead 的模型可见 surface。
- 具体触发点为 `agent/pre-step` 的 `step === 1`、历史派生之前；替换范围只覆盖以前 turn，不排除本 turn 刚准入的真实用户消息。
- 存在第 3.1 节的合并轮次时，替换范围只覆盖合并轮次**之前**的 surface 节点：`endSeq` 是最早一个被合并轮次的首个 surface 节点的前一个节点，`startSeq` 仍是系统节点之后的第一个节点（没有系统节点时为首个节点）；被合并轮次的学习者消息、assistant 消息、tool call 和 tool result 原样留在 surface 上。系统节点之前没有可隐藏的内容时不追加标记。没有合并轮次时，替换范围覆盖当前轮之前的全部非系统节点。每个 turn 最多追加一个 `replace`，冷恢复重放结果相同。
- 合并轮次由 `session.readEvents()` 从后往前按 `turn/start`、`turn/end` 判定，与 summarizer 转录共用同一个纯函数（`findCarriedTurns`）。读不到历史时退回“隐藏当前轮之前的全部节点”。
- 只含内部通知的轮次走静默关闭路径，不追加隐藏标记（见 `history-reset.js` 的 `remaining.length === 0` 分支），因此透明轮次不会把待合并轮次的工作从 surface 上换掉。
- 替换事件使用带固定说明的 `user/message`，来源为 `study-team-history-reset`。此时 `step/start` 尚未写入，使用 `system/message` 会在 cold open 时违反持久格式校验；固定说明会出现在模型输入中，但不属于真实学习者历史。
- 原始事件不修改、不删除；Session 日志仍是 append-only。
- 隐藏标记属于内部事件，不作为真实学习者消息或最终回复进入 summarizer/memory。
- 界面不删除原始聊天记录。
- 冷恢复通过重放日志恢复相同的模型可见 surface。
- 替换区间必须保持 tool-call/tool-result 配对完整，并保护初始 system 节点。
- 历史隐藏必须在 compaction 计价之前完成，避免先对即将隐藏的历史做无效压缩。宿主的 compaction 插件在加载时就注册了 `agent/pre-step` 监听，因此本插件的监听必须以 `prepend` 注册。
- 替换事件的 `source.kind` 不得为 `plugin` 或 `compact-checkpoint`：这两种来源在追加时被接受，却会在冷打开日志时校验失败。
- 隐藏标记以 `user/message` 落盘，属于内部事件。summarizer 与 memory 取学习者消息时，必须同时要求该事件是 surface 追加（非替换）且 `source.kind === 'user'`。

### 3.3 Lead compaction

- 插件不在任何 preset 里单独挂 compaction。五个 preset 都继承 DSH 基础 bundle 全局挂载的自动 compaction 与 tool-result pruning，配置和压缩形态随 DSH 版本，插件不覆盖。
- 对 lead 而言，这份 compaction 只是**单个长回合**的保险：跨轮历史由上述 surface replacement 隔离，compaction 只负责单个长回合内部。
- 当前轮过长、工具结果过大或模型确认 context overflow 时，仍按 DSH 能力处理。
- executor 见第 8 节；summarizer 见第 4.4 节。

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
- 当前正在进行的 turn，因为 lead 已经直接拥有当前输入；
- 第 3.1 节并入当前轮的未回答轮次（紧挨当前轮之前的连续未回答轮次），因为它们已在 lead 的上下文里；透明轮次没有内容，同样不进转录。

### 4.2 中止与异常轮次

- 学习者中止的轮次：保留该轮真实学习者消息，不包含中止前的部分 assistant 回复。
- 不得把部分回复标为 `final reply`。
- 其他非 completed 轮次同样不能把部分输出当成实际交付的最终回复。
- 第 4.1 节的例外：紧挨当前轮之前的未回答轮次不进转录。它们位于某个已回答轮次之后时，才按上述规则保留学习者消息。
- 转录按真实时间和 turn 顺序组织，并可标注轮次状态，避免把未回答消息与已回答消息混淆。

### 4.3 Compaction 后的历史来源

- Summarizer 从持久日志中的原始真实事件重建历史。
- 即使 lead 当前只看到 compaction 摘要或每轮隐藏标记，summarizer 仍能读取被遮蔽的原始用户消息和实际最终回复。
- 不用 compaction 摘要冒充真实学习者消息或 lead 实际交付回复。

### 4.4 长度与超限

- 转录输入不设字符截断；输出是按检索需求压缩的摘要，不要求保留完整 turn。
- 不静默丢弃最早历史，不擅自增加其他字符上限。
- 若完整输入超过 summarizer 模型上下文，明确返回错误，不自动分段、不自动换模型、不自动降级截断。
- 宿主的 compaction 不会缩短这份转录：它是 summarizer Session 里唯一一条尚未被回答的输入，没有可压缩的已回答历史。超限只能按上一条处理。
- lead 把它记入 brief 的“检索缺口”，executor 据此说明假设和限制并尽力回答；不暴露原始诊断。

## 5. Executor brief 与回复交付

Lead 与 executor 之间只通过 brief 和最终回答交流：没有 JSON envelope，没有上下文请求或补充，也没有协议纠错。

### 5.1 Lead 的前置检索

学科回合中，lead 在调用 executor 之前必须先用工具获取：

1. **相关记忆**：当前工作区共享 `memory/` 中与本轮相关的学习状态。
2. **相关历史**：以前轮次中与本轮相关的真实学习者消息和实际最终回复。
3. **课程资料**：按需检索 `knowledge_base/`，不是每个回合都必须。

检索规则：

- 任一检索出错或超时都不自动重试。lead 在 brief 的“检索缺口”一节如实记录不可用的部分，然后继续。
- 最新可靠的上下文优先：同一事项有多处来源时，以时间上最新且成功获取的内容为准。
- lead 不因检索缺口改由自己作答。

### 5.2 Brief 格式

Brief 是固定分节的 Markdown，分节如下，顺序固定：

```markdown
## 准确请求

## 相关历史

## 相关记忆

## 课程资料

## 人设/风格要点

## 检索缺口

## 范围约束
```

- **准确请求**：学习者本轮的实际请求，lead 忠实转述，不扩大也不缩小范围与深度。
- **相关历史**、**相关记忆**：本轮检索到的内容。
- **课程资料**：本轮从相关 notes 或记忆中提取的课程内容。未检索或无相关内容时写明。
- **人设/风格要点**：executor 回答所用的性格与口吻。这部分文案由学习者自己撰写并维护，插件和 lead 不代为生成。
- **检索缺口**：本轮未能获取的记忆、历史或课程资料，没有则写明“无”。
- **范围约束**：本轮不得越出的范围，例如不扩大到学习者未问及的内容。

已有 executor 续用长线程时，每个回合仍发送完整的新 brief；executor 不需要从自己的旧线程历史中猜测本轮请求。

### 5.3 Executor 回答

- Executor 的最终 assistant 文本就是学习者可见的回答：学习者的语言、Markdown、正常数学格式。
- 不使用 JSON envelope，不把整个回答包在代码围栏中，也不附加给 lead 的元信息；自然需要的 JSON 示例和代码块可以保留。
- 通识补充必须明确标注，不能伪装成课程资料结论。
- 信息不足时 executor 不请求上下文，而是说明所依据的假设和限制，并尽力回答。brief 中有检索缺口时同样如此。

### 5.4 回复直出

Executor 本轮以 `completed` 结束且最终文本非空时：

- 插件把成功的 `ask_executor` 工具结果标记为 `concludeTurn`。工具结果落盘后，通过 `agent/turn-stopping` 追加一个不调用模型的 closing step：`step/start → lead 正式 assistant/message → step/end`，然后关闭 turn。executor 的 Markdown **逐字**成为该消息内容，且消息位于合法的开放 step 内，可 cold replay。
- 若 continuation 通知或学习者 steer 先触发额外的 `agent/pre-step`，插件在模型调用前写入同样的 closing step，并以空消息结束当前 turn；真实学习者输入移到下一 turn，内部通知按既有规则过滤，不丢弃学习者输入，也不让 lead 在 executor 答案后继续推理。
- 该消息的 `source` 使用 executor 实际使用的 provider 与模型，`stream` 为空数组。
- lead 不做第二次推理：不流式转发 executor 文本，不在回答前加路由头或来源说明，不改写、不总结、不补充。
- 一次 `ask_executor` 的成功结果恰好追加一次正式回复。重复或迟到的事件不得产生第二条回复，也不得触发额外的 lead turn。
- GUI、summarizer 看到的历史和 memory 的输入共用这一条回复。
- closing pre-step 在 loader 完成后注册，确保它位于 time-context 等其他 prepend listener 外层；否则外层 listener 可能在空交付决策后重新追加消息，使 lead 再次调用模型。

### 5.5 失败、取消与空输出

- 以下情况都不直出：executor 被取消、最终文本为空、stopReason 不是 `completed`。
- 这些情况下插件向 lead 返回失败说明，lead 可以向学习者说明本轮未能得到回答。
- 插件不自动重试，也不自动更换 executor 线程；学习者决定是否重新提问。
- Executor 的部分输出永不进入 memory。未直出且 lead 本轮也没有完成实际最终回复时，不触发该轮 memory 增量；若 lead 对技术失败给出了完整的错误说明，则按普通 completed 管理回合遵守第 11.3 节。
- executor 线程保留，之后可以继续使用。

## 6. 检索、超时与降级

### 6.1 Summarizer

- 每次调用创建新 child，无持久线程。
- 无文件工具，只处理 lead 提供的转录与检索需求。
- 把相关历史总结成紧凑摘要，保留关键结论、成立条件、推导的大致思路和未解决问题，不展开逐步细节，也不创造新结论。
- 执行超时默认 **5 分钟**。

### 6.2 Explorer

- 每次调用创建新 child，只读。
- 搜索范围限定为工作区下的 `knowledge_base/` 与 `memory/`。
- lead 的 `ask_explorer` 工具只接收检索需求，不接受目录参数。
- 不默认搜索整个工作区。
- 目录不存在、无法读取、在工作区外必须分别如实报告，不能全部误报为“不存在”。
- 缺少目录时不得擅自扩大到父目录、其他驱动器或用户目录。
- realpath 后的路径也用于正确的工作区归属判断，避免 symlink/junction 造成意外串目录；这不是防注入宣传。
- 知识库 `knowledge_base/` 只读取 `notes/`，禁止对 `knowledge_base/_extract/` 做 `glob`、`grep` 或 `read`。
- Explorer 先读 `knowledge_base/index.md`，根据索引选择相关的 notes，直接整篇读取后提取所需信息；不要求用 `grep` 缩小 notes 的读取范围，也不要求另行改写或总结。
- notes 已经是整理后的材料，可直接整篇阅读；不需要为了缩小上下文再切片筛选，也不需要把 notes 再处理成摘要。
- 检索阶段最多使用 6 个回合（不是 6 次工具调用）：每个回合可并行发起多个相互独立的 `glob`、`grep` 或 `read` 调用，并等这一回合的结果返回后再进入下一回合；证据足够即停止，不足时报告已搜索范围和缺口。
- 返回检索到的相关资料，不回答学科问题。
- 执行超时默认 **5 分钟**。

### 6.3 检索失败策略

- Summarizer/explorer 出错或超时后，不自动重试。
- 这里的“不重试”指不再次调用 helper 或 executor；DSH 仍可按 provider 的 `retryPolicy` 在同一个模型 step 内重试底层模型请求，图片 offload 恢复与注册表原子文件替换重试也不属于学科任务重跑。
- Lead 记录哪部分上下文不可用，使用其余材料组装 brief 并继续调用 executor；缺口写入 brief 的“检索缺口”。
- 不让一个检索 helper 的故障自动阻塞整个学习回合。
- 不向学习者暴露原始堆栈、凭据、环境细节或冗长诊断。
- 当前 lead turn 被取消时，上述等待必须可被中止。

### 6.4 检索顺序与上下文优先级

- 学科回合第一批并行获取相关记忆与相关历史，课程资料按需同批获取；需要时再以增加的具体缺口为依据做第二批补充。
- 第二批不得重复或扩大检索，不得用于重试失败调用；两批后即使仍有缺口也必须调用 executor。`list_executors` 不计入检索批次。
- 多个来源内容冲突时，最新且成功获取的上下文优先。
- 检索完成后 lead 才调用 executor。

### 6.5 Executor 等待

- Executor 不设置固定的自动执行超时，因为长推理和脚本计算可能合理存在。
- 学习者停止、插件卸载、权限系统或底层模型/工具错误仍可结束等待。
- 所有 continuation 都有 abort 与资源清理，不允许只注册 waiter 后无限悬挂。

## 7. Executor 注册表、线程与关闭

### 7.1 注册表

线程身份以工作区内插件自有的注册表为准，显示 label 不是持久事实来源：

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
- 只有注册表登记的 generation 参与自动恢复。
- 注册表更新按工作区串行，并采用临时文件 + 原子替换，避免两个 lead 对话互相覆盖。
- 注册表损坏时不盲目扫描并接管所有后代；明确报错，避免串用旧目录线程。
- 插件内存只是缓存，持久 Session 与注册表才是恢复依据。

### 7.2 每线程串行

- 同一 executor 线程的 initial call、continuation 和 close 严格串行。
- 同一 child 上的 waiter 按 child、请求和预期 turn 分别记录，并有统一 abort/timeout/unload 清理。
- 同名线程并发创建必须共用同一个创建过程或排队，不能重复创建。
- Executor 调用保持串行；只读检索工具显式声明 DSH 并发安全，`ask_executor` 与 `close_executor` 保持 exclusive barrier，不依赖 DSH 默认 exclusive 来代替正确性。

### 7.3 LRU 与逻辑关闭

- 每个 `lead Session + 工作区` 最多 **8 个活跃 executor 线程**，可配置。
- 超过上限时，对最久未使用线程执行逻辑关闭：从活动路由移除并 dispose 在线实例。
- 被 LRU 关闭的持久 Session 仍保留在磁盘。
- 同名线程以后再次显式调用时，创建新 generation 和新 executor Session，不复活已关闭 generation。
- `list_executors` 只列出当前活跃线程，不混入 retired/unavailable。
- `close_executor` 是逻辑关闭；若正在运行，先取消并清理，再标记 retired。
- Lead 只能在学习者明确要求或定义的恢复流程中显式关闭，不得随意删除学习线程。
- Retired 后的下一次同名 `ask_executor` 会直接创建新 generation。代数与原因只保留在注册表和内部结果中，不向 lead 或学习者展示；新 executor 不得假装延续旧推理历史。
- 插件不提供 `delete_executor`，也不物理删除持久 Session。

### 7.4 冷恢复失败

“已登记但无法 cold resume/续用”属于正常路径不应发生的异常：

- 本次调用直接报错，不在同一次调用中自动新建。
- 将该 generation 标为 unavailable，并从 `list_executors` 活动列表移除。
- 持久 Session 保留在磁盘。
- 返回给 lead 的错误说明发生了什么、线程历史未自动迁移，以及可显式重建同名线程或换名新建。
- 学习者在后续新请求中再次选择同名主题时，lead 下一次调用同名 `ask_executor` 就是对同名重建的明确选择；此时创建新 generation，原因 `unavailable` 只保留在注册表和内部结果中。不增加另一套重建命令，也不得假装旧推理历史仍存在。
- Retired 与 unavailable 因而具有相同的“下一次显式同名调用创建新 generation”语义；区别只在 unavailable 的本次恢复调用先报错，retired 通常在下一次调用才发现不活跃。
- 用户主动取消、空输出、暂态模型错误和非 completed 状态不得被误判为“Session 不存在”并触发上述移除。

## 8. Executor 长线程与模型路由

- Executor 继承宿主默认的自动 compaction，以支持长期复用；插件不单独配置，压缩后的线程形态随 DSH 版本。
- 新 helper（summarizer、explorer、memory、executor）创建时继承 lead 当前模型路由。
- 已存在 executor 后续保持其自身 Session 的模型路由；lead 后来切换模型时，不强制切换旧 executor。
- 权限跟随 lead 与模型路由是两个独立规则。
- Executor 的 brief、工具结果和脚本历史可参与其自身 compaction。
- Summarizer 的完整转录不引入截断补丁。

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
- 不使用会把 child approval 改回 `ask` 的 preset 设置接口（`permissionPresets.set`/`setPreset`/`apply`）。
- 写入 child 权限只使用只追加日志事件的接口：`sandboxPolicy.setSandboxMode`、`approval.setApprovalPolicy`、`sandboxPolicy.registerWritableRoot`。不使用 `approval.setPolicy`，它会向 child 注入一条模型可见的通知。
- 判断 child 的有效权限读 `resolve` 与 `overrideOf`，不读 preset 名；preset 名只是按 knob 匹配出的标签。
- 运行时注册的可写根不持久化，也不随 resume 或 fork 继承；每次对账都重新注册，并释放上一次的 disposer。
- Sandbox 与 approval 是两个维度：lead 的 `ask` 不转换成 child 的 `ask`；child 使用对应 sandbox 范围，但 approval 永远 `never`，需要审批的调用因此会失败而不是向学习者弹审批。
- 若 lead 当前权限为只读，memory 写入和 executor 脚本/文件写入可能被拒绝。不得为完成学习任务偷偷提权；memory 按失败规则保留当前磁盘状态，executor 收到工具错误后有限作答或说明无法执行。
- 权限变化不等于按“停止生成”。

### 9.3 正在运行的 turn

降权语义：

- 不自动取消当前 executor/helper turn。
- 新权限立即写入并可被后续受限调用读取。
- 尚未开始或即将执行的工具调用按新权限检查；若被拒绝，工具错误反馈给 agent，agent 在当前 turn 内继续。
- 已经开始的操作和持久进程不追溯提权或降权。
- 普通权限模式切换按上述规则不自动取消。若学习者明确要求立即撤销活动，或运行环境把某次降权定义为紧急撤销，则取消旧活动；学习者点击停止始终按第 10 节处理。

### 9.4 离线 executor 对账

- 离线 executor cold resume 后、发送新 brief 前，先与 lead 当前权限对账。
- 对账必须发生在该次新 turn 的模型或工具执行之前。
- 实现顺序为“恢复 child agent → 写入/核对 sandbox 与 approval → sendMessage 启动新 turn”；不得先 sendMessage 再补权限。
- 不得只遍历在线 agent，否则离线 executor 会带旧权限复活。对账挂在 `agent/created`（以 `prepend` 注册）上：`agents.create()` 会等待该事件结束，早于 inbox 提交和 turn 开始，因此在线创建与冷恢复共用同一条路径。
- 对账幂等，值未变化时不追加事件。
- 所有 delegated child 始终核对 approval 为 `never`。
- child 的 workspace root 是它自己的 session cwd，lead 之后切换目录不会带动已存在的 child。
- Windows 上额外可写根只对文件工具生效，沙箱化的 `pwsh` 进程不继承。

### 9.5 工具白名单

各 study-team 角色的工具由 preset 的 native root 白名单约束，不依赖 `tools.restrict()`。它把角色职责落实到工具声明与调用，不是沙箱或权限边界（第 1.3 节）。

- 每个 study-team preset 在 `cordis.patch.yml` 中各自挂载一条 `@deepseek-ai/dsh-tool-registry-native`，通过 `config.allow` 声明该角色允许的全部工具。白名单的唯一事实来源就是这五条 `allow`；不另设运行时常量。
- native root 在 preset 作用域内同时过滤工具声明与调用，连直接注册在该 Agent 上的工具也算在内。`allow` 为空表示不提供任何工具；未列出的工具对模型不可见，直接调用返回 `UNKNOWN_TOOL`。列出的工具只有在同一作用域内确有提供者时才可用。
- `tools.restrict({ allow })` 只遮蔽继承工具；Agent 当前作用域自己注册或 include 的工具仍然可见。`dsh-cua` 在 `agent/created` 把 `cua_run_code` 注册到 Agent 自己的作用域，所以 `restrict` 无法隐藏或拒绝它；本插件不使用这条路。
- Desktop 禁用宿主全局的 agent 工具行，因此每个 preset 还必须自己挂载提供白名单工具的行。provider 行缺失、被禁用，或宿主升级改名之后，对应工具会静默缺失；插件不在启动时做运行存在性校验，仓库内配置漂移由 `tests/core/manifest.test.mjs` 检查。
- 宿主若新增全局工具，它不在任何 study-team 的 `allow` 中，因此不会进入模型工具列表，也不能被调用。

各角色白名单及同 preset 内必需的 provider 行：

| 角色             | `allow` 工具                                                                         | preset 自己挂载的 provider               |
| ---------------- | ------------------------------------------------------------------------------------ | ---------------------------------------- |
| study-lead       | `ask_summarizer`、`ask_explorer`、`ask_executor`、`list_executors`、`close_executor` | 无宿主工具行；五个工具由插件 lead 注册   |
| study-summarizer | 无                                                                                   | 无                                       |
| study-explorer   | `read`、`glob`、`grep`                                                               | `tool-fs`、`tool-fs-search`              |
| study-memory     | `read`、`glob`、`grep`、`edit`、`apply_patch`                                        | `tool-fs`、`tool-fs-search`              |
| study-executor   | `read`、`glob`、`grep`、`write`、`edit`、`apply_patch`、`pwsh`                       | `tool-fs`、`tool-fs-search`、`tool-pwsh` |

- 宿主工具行是否暴露某个工具完全由 `allow` 决定；行内 `config` 只保留行为设置（如 `tool-fs-search` 的采样上限、`tool-pwsh` 的后台任务与超时提升）。`tool-fs` 的 `read`/`readImage`/`write`/`edit`/`applyPatch` 暴露开关不再重复配置。
- 所有 preset 的 `cua_run_code` 都不在 `allow` 里，因此对 study-team 模型不可见也不可调用。native root allow 只过滤工具，不移除 `dsh-cua` 注入系统提示的 Computer Use 说明段；本插件不清理该文字。
- Lead 不保留任何宿主工具，包括寒暄场景；它只做检索、委托和线程管理。
- Explorer 不读图片（`read_image`），图片内容只来自知识库构建阶段的文字转录。Executor 是唯一可以使用 shell 的角色。

## 10. 停止、取消与卸载

### 10.1 学习者停止生成

点击“停止生成”时：

- 取消 lead 当前等待的 summarizer/explorer/executor 调用链。
- 对已启动 activation 主动 dispose/abort；continuation waiter 以 abort 结束。取消必须由插件主动执行：`exec.signal` 与 `startActivation` 的 signal 只覆盖启动阶段，child 创建后不再随之取消。初次调用 dispose activation，continuation 调用 `subagents.interrupt`；只中止 waiter 会让 lead 的工具调用一直挂起。
- 初次调用使用 `delivery: 'caller'`，结果只经 activation 返回，不向 lead 注入通知。
- 不自动重试，不自动换成新 executor，不因取消删除持久线程。
- Executor 线程保留，之后可显式继续。
- 取消、空输出或非 completed 时不直出 executor 文本，部分输出也不进入 memory；若 lead 随后形成完整的错误说明，则该管理回复仍按普通 completed turn 处理。
- 原始中止事件仍留在各自 Session 日志中。

### 10.2 失败与取消分类

必须区分：

- 用户取消；
- helper timeout；
- 模型/网络错误；
- 非 completed stopReason；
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

- Helper 结果由插件等待并传递给发起调用的 lead；正常取消后没有需要 lead 自行等待的后台答案。
- `sendMessage` continuation 会产生 `subagent-settled` 通知。对仅含本插件 helper 通知的 proposed step，`agent/pre-step` 返回空 `enter` 消息：不调用模型，并让该空 turn 以 `completed` 安静结束，而不是误报为 `blocked`；若同批有真实学习者消息，则只过滤这些通知并保留真实消息。
- Memory 是独立后台维护，不向 lead 注入虚假的 helper 完成通知。
- 如果 continuation 通知在本轮结束前触发了额外的 `agent/pre-step`，回复直出在该路径上完成（第 5.4 节），仍恰好一次。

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

只有包含真实学习者消息和实际最终回复（即成功直出的 executor 回答）的 completed lead turn 才触发 memory：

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
- 后续正常完成的回合仍按新增量创建新的 memory agent；不是永久停用 memory。
- 启动下一 writer 前，必须等超时任务取消收尾，避免并发写入。
- 超时前已经落盘的修改保留，不回滚。
- 后续 memory agent 读取实际磁盘状态继续整理，因此“旧记忆”可能包含超时任务已完成的部分编辑。
- 不提供多文件快照、事务回滚或 journal 重放。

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

- `MEMORY.md` 只做索引，每个文件一行、一句话概括当前状态；不是无限增长的流水账。
- `learning-profile.md` 只记仍然成立的学习偏好、互动习惯和有效或无效的解释方式；`topics/` 记主题当前状态、掌握证据、常见错误、重要结论与简要推导思路、有效解释方式和待观察问题；`questions/` 记未决或已放弃问题、卡点及下次判断所需证据。
- 只维护最新有效状态：被取代的结论直接删除或改写，不追加“最新／此前／本轮”的时间线，不保存过时证据和过程记录。
- 可保存学习者消息和助手回复中的重要结论与简要推导思路，以及学习者自己的问题、推导思路或关键出错点；不保存完整证明、逐步推导细节、完整回复或聊天副本。
- 区分证据与推断；“讲过”不等于“掌握”。
- 优先更新已有条目，避免近重复。
- 文件保持短、事实化、可检索：`MEMORY.md` 每条索引一行一句话，主题文件当前状态不超过 10 条，单条记录不超过两句。
- Memory 只写 `memory/`；课程资料和知识库只读。该边界由 prompt 约束，不宣称硬隔离。

## 12. Executor 脚本与 `.study-scratch/`

### 12.1 文件范围

- Executor 不读取 `knowledge_base/`、`memory/`、原始课程资料或其他项目文件。
- 所需课程与学习者上下文只能由 lead 提供。
- Executor 只在自己的 scratch 目录（路径由运行时消息给出）中创建、读取、编辑脚本与产物。
- 上述行为用明确 prompt 约束；shell 能力不被宣称为安全沙箱。

目录设计：

```text
.study-scratch/
├── uv-cache/
└── <thread>-<随机标识>/
    ├── ...脚本
    └── ...产物
```

- 同一线程 generation 内可复用自己的脚本。
- 逻辑关闭、LRU 或同名重建均不自动删除 scratch。
- 同名新 generation 使用新目录，避免无意复用旧推理线程的产物。
- 目录名是线程名加一个随机标识，而不是 generation：注册表以 lead Session、工作区、线程名三者作为键，同一工作区里两个 lead 的同名线程可以有相同的 generation，随机标识保证它们各有目录。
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

## 13. 课程知识库

### 13.1 Skill 源码与安装

- Skill 源码在仓库的 `skills/course-knowledge-base/`。
- 安装脚本把它同步到个人 skill 目录 `<DSH home>/skills/course-knowledge-base/`。
- 仓库是版本化来源，个人目录是当前安装副本，避免只改个人目录而无法追踪。
- 旧格式的知识库不被读取；已有的旧库由学习者备份后删除并重新建立。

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
- 图片只为构建时识别与核对保留；学习链路不把图片传给 executor。

### 13.4 笔记质量与锚点

- 默认中文整理，保留原文术语、符号和 LaTeX 公式。
- 按原资料章节组织，保留定义、结论、成立条件、步骤、公式、例题、关键数据、限制与易错点。
- 整理笔记不是逐字复制 `_extract`，也不是空泛摘要：可改写、合并和省略，保留关键结论、成立条件、方法步骤、公式和典型例题。
- 数学推导只记推导目标、关键假设、所用方法和核心步骤的思路，不逐行照搬推导过程；必要时注明完整推导的原文位置。结论、条件、符号和公式保持准确。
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

所有 agent 的 system prompt 使用 Markdown 分节。按角色选用以下结构：

```markdown
## 人设与职责

## 输入与上下文

## 工作流程

## Filesystem & Data

## 工具与脚本

## 输出与引用

## 取消、错误与降级

## 禁止事项
```

要求：

- 明确职责边界和主动行为，适应主动性较强的 agent。
- Lead 不得解题；executor 不得自行检索，也不得请求补充上下文；memory 不得编造掌握程度。
- Lead prompt 写明：寒暄和线程管理直接回答；学科回合先取相关记忆与相关历史，课程资料按需，检索失败不重试并带缺口继续；brief 使用第 5.2 节的固定分节；学科回合没有过场话，每回合只调用一个 executor。
- Executor prompt 写明：收到的是分节 brief，最终文本就是学习者可见的 Markdown 回答；信息不足时说明假设和限制并尽力回答。
- 人设与口吻文案由学习者自己撰写，放在 brief 的“人设/风格要点”中；prompt 不另设一套性格描述。
- Prompt 中的目录约束是行为规范，不在文档中宣称技术安全边界。
- 学习者可见回答使用其语言、Markdown 和正常数学格式；内部路径不默认展示。

## 15. 实现结构

原生 ESM JavaScript + YAML，不引入前端、构建系统或通用 LLM loop。按职责拆分：

```text
cordis.patch.yml
index.js
src/
├── lead.js
├── config.js
├── settings.js
├── context/
│   ├── history-reset.js
│   ├── session-events.js
│   ├── transcript.js
│   └── broker.js
├── runtime/
│   ├── children.js
│   ├── errors.js
│   ├── fs.js
│   ├── permissions.js
│   ├── queue.js
│   └── utils.js
├── executors/
│   ├── delivery.js
│   ├── registry.js
│   └── runtime.js
└── memory/
    ├── runtime.js
    └── state.js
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
- `session-events`：把真实 DSH SessionEvent 适配为转录模块的输入。
- `transcript`：真实历史、final/aborted 状态与 compaction 原事件重建。
- `broker`：summarizer/explorer 检索、失败不重试并记录缺口。
- `children`：初次 activation、continuation、stopReason、waiter 和统一清理。
- `queue`：按 key 串行的异步任务队列，供 executor 注册表、executor 调用与 memory 使用。
- `errors`：带错误码和失败类别的插件错误。
- `fs`：持久存储、注册表和 memory 状态共用的文件系统工具。
- `permissions`：在线热跟随、离线对账、approval never。
- `executor runtime`：brief 组装、`completed` 且非空时恰好一次的回复直出，以及失败和重复/迟到事件的处理。
- `delivery`：回复直出的 closing step 与 pre-step 监听。
- `registry`：工作区/lead/线程/generation、LRU 和恢复验证。
- `memory runtime`：工作区队列、读屏障、中止消息暂存和 120 秒生命周期。
- `memory state`：等待结算的中止消息的持久存储（第 11.4 节）。
- `settings`：学习者撰写的助教人设。
- `cordis.patch.yml`：五个 preset、Markdown prompt 和工具组合。

可配置默认值：

| 配置                                                                                                        |                    默认值 |
| ----------------------------------------------------------------------------------------------------------- | ------------------------: |
| `study-team-settings.leadPersona`（学习者撰写的助教人设，原样插在 lead 人设最前面，按字面处理不做变量替换） |                        空 |
| executor 活跃线程上限                                                                                       | 8 / lead Session + 工作区 |
| summarizer/explorer 超时                                                                                    |                300,000 ms |
| memory 更新超时                                                                                             |                120,000 ms |
| executor 自动超时                                                                                           |                        无 |

## 16. 测试与验收契约

不能用“立即 resolve 的同步 fake”证明异步生命周期正确。验证范围是学习链路及与之直接相关的回归。

仓库不保存手写的验证记录：离线测试和真实模型测试是否通过，以各自命令的退出码为准。

### 16.1 离线可控异步测试

覆盖：

1. Brief 组装：七个固定分节及顺序；某项检索失败时写入“检索缺口”并继续，不重试。
2. `completed` 且非空：工具结果落盘后，在一个不调用模型的 closing step 中恰好追加一条 lead 正式 `assistant/message`，文本逐字一致，`source` 为 executor 的 provider/model，`stream: []`；closing step 的 start/end 完整，cold replay 合法，随后结束 turn。
3. 重复事件、迟到事件、continuation 通知引起的额外 pre-step：仍只追加一条，不启动新的 lead turn。
4. 取消、空输出、非 completed：不追加正式回复，不重试，不新建线程，executor 部分输出不进入 memory；lead 后续完整错误说明按普通 completed turn 处理。
5. 相关回归：每轮 surface reset 与 cold replay、注册表与 LRU、cold resume、scratch、权限对账、取消与卸载、memory 队列。

异步 fake 必须能手动控制 promise、事件顺序、resume、dispose 和错误，不使用固定 sleep 作为主要同步手段。

### 16.2 真实模型验证

使用真实模型验证（路由由 `scripts/integration.mjs` 从 `.env` 读取，默认 DeepSeek 官方 API）：

1. 学科回合中 lead 先调用记忆与历史检索工具，再调用一次 executor，没有过场话。
2. Executor 直接输出 Markdown 回答，不使用 JSON envelope，也不请求上下文；自然 JSON 示例和代码块可以保留，brief 带检索缺口时说明假设和限制并作答。
3. lead 没有第二次模型推理，GUI 中的回复与 executor 文本逐字一致。

### 16.3 新 GUI Session 验收

在新 DSH Session 中验证：

1. 回复气泡正常显示，且没有 lead 二次推理产生的额外内容或路由头。
2. 学习者点击“停止生成”能取消链路，被取消的回合不出现 executor 回复。
3. Cold replay：重新打开 Session 后，追加的正式回复与每轮隔离视图保持一致。

### 16.4 验证范围之外

以下行为只有离线测试覆盖，没有真实模型或 GUI 验收：运行中 child 的在线权限热传播、memory 120 秒超时与跨 lead 共享队列、DSH 重启后的完整验收。

16.1 由 `npm test` 覆盖，16.2 由 `npm run test:integration` 覆盖，通过与否以退出码为准；16.3 的逐项清单见 [GUI_CHECKLIST.md](GUI_CHECKLIST.md)，清单中未勾选的项目视为未确认。
