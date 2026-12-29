# 更新日志

本文件记录 Study Team 每个版本的变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。Release 说明直接取自这里对应版本的小节。

## [未发布]

## [2.7.0] - 2026-12-29

### 变更

- `course-knowledge-base` skill 明确要求整理笔记时改写、合并和省略，而不是逐字复制提取稿或写空泛摘要；数学推导只记目标、关键假设、方法和核心步骤的思路，不逐行照搬，结论、条件、符号和公式保持准确。同步更新笔记模板与设计说明，并删除只检查技能文案关键词的测试。
- 细化 Study Memory 的提示词：按职责、输入、文件格式、整理流程、写作限制和输出分节，要求只维护最新有效的学习状态，合并近重复内容，不写日期时间线或逐轮流水账；`MEMORY.md` 只做一行一句的索引，主题当前状态有上限，并明确哪些结论、推导思路和关键错误值得保存、哪些内容不保存。设计说明同步更新。

## [2.6.0] - 2026-12-29

### 变更

- Summarizer 的提示词改成对相关历史做紧凑总结：不再要求尽量保留原措辞，也不再声明输出不设长度上限；保留关键结论、成立条件、推导的大致思路、学习者当前的理解或误解及待澄清问题，推导只保留关键步骤概述、不展开逐步细节，并以检索需求够用为篇幅目标。同步更新 `ask_summarizer` 的工具描述、设计说明和测试。
- Explorer 改为先用 `index.md` 找到相关的 `knowledge_base/notes/`，直接整篇读取并提取所需信息；不再要求用 `grep` 缩小 notes 读取范围或另行改写。禁止对 `knowledge_base/_extract/` 做 `glob`、`grep` 或 `read`；各 preset 提示词不再要求内部路径。检索阶段仍最多 6 个回合。设计说明同步更新。

### 修复

- 停止生成或插件卸载恰好发生在 steer 或激活请求尚未落地时，等待交付的 promise 会在没有处理者的窗口里被拒绝，可能触发 unhandled rejection 并影响宿主进程；现在在这些 promise 创建时先挂一个空处理，拒绝仍照常传给调用方。
- lead 的当前轮 id 与会话日志的拼写不一致（数字与字符串），或日志尚未记录当前轮时，summarizer 会把这一轮正在进行的提问当成「更早的对话」。现在按字符串比较 id，并在找不到当前轮时退回「结尾未结束的轮次」判定，未结束的轮次不再进入转录。

## [2.5.0] - 2026-12-28

### 变更

- 调整 lead 与 explorer 的提示词：lead 首批检索中的 `ask_explorer` 不再限定只查 `memory/`，改为在课程资料和记忆中查找相关信息；explorer 不再被提示可以接收其他工作目录，只按 lead 要求或默认的 `knowledge_base/` 与 `memory/` 检索。`ask_explorer` 工具只保留 `request` 参数，描述也只说明在 `knowledge_base/` 和 `memory/` 中检索。
- lead 与 executor 的提示词、工具描述及工具输出不再提及 executor generation；lead 只被告知关闭一个 executor 后同名调用会启动一个新的 executor。executor 的 scratch 路径改为由运行时消息提供，提示词不再写目录命名格式。
- 统一用户可见的 preset 名称和子代理标签：五个 preset 显示名改为 Study Lead、Study Summarizer、Study Explorer、Study Executor 和 Study Memory，说明改为中文；子代理标签使用对应的角色名，executor 保留「: <线程名>」后缀。内部 preset id 和工具名不变；旧 executor 标签不再兼容，旧子代理记录不迁移。

## [2.4.0] - 2026-12-27

### 变更

- 未被回答的轮次（中止、出错、被阻塞、超出 token 上限，或没有最终回复）并入下一轮：从最近一个交付了最终回复的轮次之后到当前轮为止，所有轮次的工作过程对 lead 保持可见，lead 不再丢失被中止那一轮的提问和工作。交付最终回复后上下文照旧清空。这些轮次不再进入 summarizer 的转录；内部通知引起的空轮次既不打断合并，也不再出现在转录里。
- 角色工具可见性改由 native root allow 控制：五个 study-team preset 各自挂载 `@deepseek-ai/dsh-tool-registry-native` 并声明各自允许的工具；`cua_run_code` 等角色外工具对模型不可见，直接调用也会被拒绝。

### 修复

- 被中止（或其他未回答）的轮次并入下一轮时，隐藏标记此前会把这一轮本身替换掉：lead 看不到它的提问和工作，summarizer 又被告知不需要查它。现在标记只隐藏这一轮之前的内容，这一轮的消息和工具结果保留在 lead 的上下文里。
- 被中止的恰好是会话第一轮时，下一轮开始会报 "surface replace: node 0 holds the system prompt" 并直接失败。宿主在第一轮内部才追加系统提示词，替换区间误把它当成了起点；现在替换区间永远不会包含开头的系统节点。

## [2.3.4] - 2026-12-27

### 变更

- 适配 DSH `0.4.0-rc.1`：`engines.dsh` 从 `^0.3.0-rc.5` 升为 `^0.4.0-rc.1`。旧声明不满足新宿主，DSH 启动时会直接跳过本插件，表现为 preset 消失。
- lead 和 executor 不再各自挂一份隔离的 compaction。五个 preset 都直接继承 DSH 默认的自动 compaction 和 tool-result pruning；此前 lead 和 executor 上同时存在宿主的全局实例和插件自己的实例，两份配置相同，属于重复挂载。

## [2.3.3] - 2026-12-26

### 变更

- 设计文档从 `docs/V2_DESIGN.md` 改名为 `docs/DESIGN.md`，只描述当前的行为契约，不再记录重写过程、版本节点和历次变更。
- 日常 CI 不再单独运行 Biome 检查，`npm test` 的第一步已经包含它。
- `npm run install:profile` 不再自带 `--profile desktop`，改由安装脚本自己默认为 desktop；用法不变，装进其他 profile 时用 `-- --profile <name>`。

## [2.3.2] - 2026-12-26

### 修复

- Release 工作流判断 tag 是否为附注 tag 时改为查询远端。此前 `actions/checkout` 会把提交直接抓进本地的 tag 引用，任何 tag 在工作流里都被判成轻量 tag 而中止，2.3.0 和 2.3.1 因此没有产出 Release。

## [2.3.1] - 2026-12-26

### 修复

- 发版脚本的测试改用自带的 `CHANGELOG.md`，不再复制仓库里的真实文件。此前每次发版之后"未发布"小节为空，这组测试必然失败，导致 2.3.0 的 Release 没能产出安装包。

## [2.3.0] - 2026-12-26

### 变更

- 每次推送到 `main` 和每个 PR 都会运行 CI（Biome 检查和 `npm test`），并校验提交信息符合 `type: subject`。
- 发布改用 `npm run release`；GitHub Release 的说明取自本文件对应版本的小节，不再自动生成。
- `package.json` 声明需要 Node 26 或更高版本（`engines.node`）。安装脚本和开发验证都以此为准。

### 修复

- 安装脚本在设置了 `DSH_HOME` 时把它作为 DSH 目录：插件、skill 和备份都落在同一个目录下。此前 skill 固定写到 `~/.dsh/skills`，设了 `DSH_HOME` 的人装完后 `/course-knowledge-base` 用不了。未设置时行为不变。
- 安装脚本会先清掉 `dsh plugin remove` 留下的插件条目，再执行安装，避免 `add` 卡在替换旧条目上。
