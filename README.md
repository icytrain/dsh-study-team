# Study Team

Study Team 是 DeepSeek Harness（DSH）的课程学习插件，提供课程知识库、学习记忆和助教团队。它把课件整理为可检索、可按页码回查的 Markdown 知识库，并在学习问答中结合记忆与历史，由 executor 直接给出最终回答。

包名：`@icytrain/dsh-study-team`。

## 功能

- **课程知识库**：支持 PDF、PPTX、DOCX、XLSX；生成整理笔记、带锚点的原文提取和主题索引。
- **学习记忆**：按工作区保存学习偏好、掌握证据、未决问题和常见错误。
- **助教团队**：lead 负责检索与编排，executor 负责学科推理并直接输出 Markdown 答案。
- **持续学科线程**：同一主题可复用 executor 的推理历史和 scratch 产物。
- **增量更新**：来源未变化的课件自动跳过，内容变化时重新提取并更新笔记。

## 前置要求

- DeepSeek Harness `0.3.0-rc.5`（开发与验证基线）。
- Windows Desktop 是当前主要验证环境。
- 构建知识库或执行 Python 时需要 `uv`；依赖由脚本通过 `uv run` 和 PEP 723 管理，不需要手动 `pip install`。
- 一个可用的模型提供商配置。

## 安装插件

DSH 自带的命令行需要已在 PATH 中（Windows 上由 DSH 桌面端加入用户 PATH，之后重新打开终端；用 `dsh --version` 确认）。在仓库根目录执行：

```powershell
npm run install:profile -- --profile desktop
```

它调用 `dsh plugin --profile desktop add <仓库绝对路径>`，可以重复执行。然后重启 DSH，新建 Session，确认可以选择 **Study lead**。

也可以在 DSH 界面中打开 **Plugins → Add plugin**，选择仓库根目录（即包含 `package.json` 和 `cordis.patch.yml` 的目录）。

### 从 Release 安装（tgz）

如果拿到的是 GitHub Release 里的 `icytrain-dsh-study-team-<版本>.tgz`，先解压并进入 `package/` 目录（包含 `package.json`），然后二选一：

```powershell
node scripts/install-profile.mjs --profile desktop --tgz <tgz的绝对路径>
# 或直接
dsh plugin --profile desktop add <tgz的绝对路径>
```

第一种写法会先移除旧条目再安装，适合升级或换位置；第二种适合首次安装。两者都要求 `dsh` 已在 PATH 中，完成后重启 DSH。tgz 或解压目录请放在不会再移动的位置。

注意：DSH 把本地插件记录为**绝对路径链接**。仓库移动或改名后，DSH 会找不到插件，在新位置重新执行上面的安装命令并重启即可。

插件提供五个 preset：`study-lead`、`study-summarizer`、`study-explorer`、`study-executor`、`study-memory`。日常使用只需要选择 **Study lead**，其余四个用于内部协作和诊断。

## 安装课程知识库 skill

仓库内的 `skills/course-knowledge-base/` 是 skill 源码。**仅安装插件不等于已经在个人目录启用该 skill。**

1. 将 `skills/course-knowledge-base/` 复制为：
   `%USERPROFILE%\.dsh\skills\course-knowledge-base\`。
2. 如果目标目录已经存在，先备份你的旧 skill，不要直接覆盖后继续。
3. 重载 skill 或重启 DSH。
4. 在新 Session 中确认可以调用 `/course-knowledge-base`。

## 快速开始

### 1. 选择工作区

选择一个课程工作区根目录，例如 `D:\courses\calculus`。默认会在该目录下创建 `knowledge_base/`、`memory/`、`.study-scratch/` 和 `.study-team/`。

原始课件只读，不会被修改、移动或删除。

### 2. 构建课程知识库

建议在**标准/编程 Session**中运行知识库 skill，而不是让 Study lead 负责构建：

```text
/course-knowledge-base @D:\courses\calculus\materials
```

也可以一次传入多个文件：

```text
/course-knowledge-base @D:\courses\calculus\第01讲.pptx @D:\courses\calculus\第02讲.pdf
```

完成后查看：

- `knowledge_base/index.md`：文档与主题入口；
- `knowledge_base/notes/`：每份资料一篇整理笔记；
- `knowledge_base/_extract/`：带页码、张号、块号或工作表行号的原文提取。

Skill 会在完成前运行结构自检；如有无法识别的图片、页面或其他提醒，应在最终回复中明确说明。

### 3. 开始学习问答

新建 Session，选择 **Study lead**，然后直接提问，例如：

```text
请解释广义积分的比较判别法，并用第 20 讲中的一个例子说明。
```

Lead 会在第一批并行获取相关记忆与历史，课程资料按需同批检索；第一批出现新的具体缺口时，可再做一批针对性补充，最多两批。随后 Lead 把固定分节的 brief 交给一个 executor。Executor 的最终 Markdown 会原样成为 assistant 回复，不再由 lead 改写。

同一主题继续提问即可复用 executor 线程，例如：

```text
那收敛但函数本身不趋于零的例子呢？
```

### 4. 增量更新知识库

课件新增或变化后，在标准/编程 Session 中再次运行相同的 skill 命令：

- 路径和 SHA-256 未变且笔记存在：自动跳过；
- 同一来源内容变化：沿用原 slug 更新提取和笔记；
- 新增资料：加入同一个工作区知识库；
- 来源文件消失：增量模式不会自动删除既有笔记。

## 配置助教人设

人设是插件的一个配置项 `leadPersona`，不需要修改插件文件。在 DSH profile 的 `cordis.patch.yml`（桌面版默认是 `~/.dsh/profiles/desktop/cordis.patch.yml`）中，按 id 覆盖 bundle 自带的 `study-team-settings` 条目：

```yaml
- id: study-team-settings
  config:
    leadPersona: |
      你是一位耐心的助教，讲解简洁，先给直觉再给定义。
      举例优先使用课程资料中的例题。
```

保存后 DSH 在下一次模型调用时读取新值；没有生效时重启 DSH。留空或不写该条目则不添加任何内容。

插件把你写的内容原样插在 Study lead 系统提示词中人设的最前面，位于插件自身的职责、检索和交付规则之前。只写风格和教学偏好即可；lead 会把其中与当前任务相关的要点写入 executor brief，由 executor 按此口吻回答。

这个条目属于你的 profile，升级插件不会覆盖它。

## 数据目录

| 目录 | 用途 | 使用注意 |
|---|---|---|
| `knowledge_base/` | 课程笔记、原文提取、元数据和索引 | 用于检索与回查；不要手工当作新的课程输入重复导入 |
| `memory/` | 工作区共享的学习状态 | 由 memory agent 增量维护，不同 lead Session 可共享 |
| `.study-scratch/` | Executor 脚本、计算产物和 uv 缓存 | 不会自动清理；确认不再需要后可自行整理 |
| `.study-team/` | Executor 注册表和 memory 待结算状态 | 内部状态，不建议手工编辑 |

Executor 默认每个 lead Session 和工作区最多保留 8 个活跃线程。关闭或 LRU 淘汰是逻辑操作，不会物理删除 Session 或 scratch 文件。

可以用自然语言管理线程，例如：

```text
现在有哪些学习线程？
关闭“微分中值定理”这个学习线程。
```

## 升级与卸载

升级时分别更新插件 bundle 和个人 skill 目录，并按需要重启 DSH。先备份知识库。

禁用或移除插件不会自动删除已经生成的知识库、memory、scratch、executor Session 或其他学习数据；需要删除时请自行确认目录后再操作。

## 兼容性

- 不迁移旧对话、executor Session、memory、scratch、知识库或插件配置。
- 旧格式知识库需要备份后重新建立，不会原地迁移。
- 文件目录和用途主要通过 prompt 约束，不是抵御恶意提示词注入的安全边界。
- 学习链路主要传递文字；图片在知识库构建阶段查看并转录，无法可靠转录的内容应记为缺口。

## 开发与验证

```powershell
npm test                    # 离线：core 测试 + 知识库测试，不消耗模型额度
npm run test:integration    # 真实模型：首轮、追问、冷恢复三轮，需要 DEEPSEEK_API_KEY
npm run pack:release        # 发布打包：先自动跑 npm test，再在 dist/ 生成 tgz
```

改动了 `src/` 或 `cordis.patch.yml` 时才需要跑集成测试。首次运行前把 `.env.example` 复制为 `.env` 并填入模型 key（`.env` 已被 git 忽略）。模型路由不在仓库里写死：每一项先读 `.env`，再读同名环境变量，最后用 DeepSeek 官方 API 的默认值；换别的提供商时在 `.env` 里设置 `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`、`DEEPSEEK_API`。发布前另按 [GUI 手测清单](docs/GUI_CHECKLIST.md) 人工确认桌面端行为。协作规则见 [AGENTS.md](AGENTS.md)。

- [设计与行为契约](docs/V2_DESIGN.md)
- [插件展示简介](docs/DETAIL.md)
- [GUI 手测清单](docs/GUI_CHECKLIST.md)

## 许可证

本项目采用 **MIT + NO CLAUDE License（MITNC-1.0）**，属于 source-available 许可证，不是 OSI 定义的开源许可证。完整条款见 [LICENSE](LICENSE)。
