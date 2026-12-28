# Study Team

Study Team 是 DeepSeek Harness 的课程学习插件，提供课程知识库、学习记忆和助教团队。

## 功能

- 将 PDF、PPTX、DOCX、XLSX 整理为带页码或内容锚点的 Markdown 知识库。
- 按工作区维护学习偏好、掌握证据、未决问题和常见错误。
- Lead 获取相关历史、记忆和课程资料，Executor 负责学科推理。
- Executor 的最终 Markdown 原样成为 assistant 回复，不再由 lead 二次改写。
- 同一主题可以复用持久 executor 线程和 scratch 产物。

## 快速开始

1. 从 GitHub Releases 下载 `icytrain-dsh-study-team-<版本>.tgz`。在 PowerShell 中把它的绝对路径设为 `DSH_STUDY_TEAM_TGZ`，再解压并执行包内安装脚本：

   ```powershell
   $env:DSH_STUDY_TEAM_TGZ = 'D:\packages\icytrain-dsh-study-team-<版本>.tgz'
   tar -xzf $env:DSH_STUDY_TEAM_TGZ
   node package/scripts/install-profile.mjs --profile desktop --tgz $env:DSH_STUDY_TEAM_TGZ
   ```

   环境变量只对当前 PowerShell 窗口有效。脚本会同时安装插件和课程知识库 skill。
2. 在标准/编程 Session 中使用 `/course-knowledge-base` 构建或更新知识库。
3. 新建 Session 并选择 **Study Lead**，开始学习问答。

完整的安装、配置、目录和升级说明见仓库根目录的 [README.md](../README.md)。

## 五个 Preset

| Preset             | 职责                                             |
| ------------------ | ------------------------------------------------ |
| `study-lead`       | 编排、检索、线程管理和最终交付；日常使用选择此项 |
| `study-summarizer` | 筛选相关真实历史，不回答问题                     |
| `study-explorer`   | 只读检索指定目录并返回来源锚点                   |
| `study-executor`   | 学科推理、解释、批改和必要的 Python 计算         |
| `study-memory`     | 增量维护工作区共享学习状态                       |

后四个 preset 主要用于内部协作和诊断。

## 数据与兼容性

- 原始课件只读，不会自动修改、移动或删除。
- `knowledge_base/` 保存课程笔记与原文提取，`memory/` 保存学习状态。
- `.study-scratch/` 保存脚本、计算产物和 uv 缓存，`.study-team/` 保存内部注册状态。
- 不迁移旧对话、memory、scratch、知识库或插件配置；旧知识库需要备份后重建。
- 基线环境为 DSH `0.4.0-rc.1` / Windows，知识库与 Python 操作需要 `uv`。

桌面端界面行为需要人工确认，清单见 [GUI_CHECKLIST.md](GUI_CHECKLIST.md)。
