# 工程标准

本文件面向所有在此仓库工作的开发者与 agent，是这里唯一的协作规则来源。先读完再动手。`docs/` 只放设计契约（`DESIGN.md`）和人工检查清单（`GUI_CHECKLIST.md`），不放规则。

每条规则写明做什么、什么时候做、违反的后果。没写到的情况按本文件的精神判断，并在汇报里说明你的判断，不要默认自己已经获得许可。

## 1. 验证

### 1.1 `npm test` 是唯一认可的验证

- 它依次运行 Biome 检查、core 测试（`node --test tests/core/*.test.mjs`）和知识库测试（`uv run tests/knowledge-base/run_tests.py`）。
- 需要本机有 Node 26 或更高版本、`uv` 和网络（`scratch-runtime.test.mjs` 会从 PyPI 安装 `pyparsing`），大约 25 秒，不消耗模型额度。
- 自己临时写的脚本、等待后"看一下输出"、口头说"应该没问题"，都不算通过。只有 `npm test` 的退出码为 0 才算通过。
- **每次提交前都要跑 `npm test`**，包括只改文档和配置的提交。提交前没跑的提交不要留下。

### 1.2 集成测试

- 命令是 `npm run test:integration`。它用真实模型在隔离的 `DSH_HOME` 里跑首轮、追问、冷恢复三轮，消耗模型额度。
- **什么时候跑**：改动涉及 `src/` 或 `cordis.patch.yml`，且 `npm test` 已经通过。满足这两个条件时 agent 可以自行运行，不必先问用户。
- 需要仓库根目录的 `.env` 里有 `DEEPSEEK_API_KEY`（复制 `.env.example` 填写）。不要打印 `.env` 的内容或任何密钥。
- 隔离的 `DSH_HOME` 在全部通过后删除，失败时保留并在输出里给出路径，供排查。
- **没跑就要说**：汇报里写明"未跑集成"。只改测试、文档、CI 和脚本时不需要跑，也不需要写这句。

### 1.3 GUI 手测

- 只有当改动涉及**交付、会话恢复、停止生成**这三条路径时才需要，按 `docs/GUI_CHECKLIST.md` 由用户人工在 DSH Desktop 里做。
- agent 的职责只是在汇报里提醒用户"这次改动需要做 GUI 手测"，不代为执行，不修改清单里的勾选状态。

### 1.4 元契约

`tests/core/manifest.test.mjs` 检查 npm 脚本、`exports`、`.gitignore` 和集成 overlay 与包的一致性。改动其中任何一项时，在同一个提交里同步更新该测试，否则 `npm test` 失败。

### 1.5 安装

安装、升级插件或移动仓库位置后，运行 `npm run install:profile`（默认装进 desktop profile，其他 profile 用 `npm run install:profile -- --profile <name>`）。不要手改 profile 的 `package.json`：DSH 把本地插件记成绝对路径，仓库换位置后必须重跑这个命令。

### 1.6 验证记录

不新增手写的验证记录文件。测试是否通过由 `npm test` 的退出码说明。汇报里写清三件事：跑了什么、结果如何、什么没跑。

## 2. 代码风格

- 以 Biome 为准：`npm run lint` 检查，`npm run format` 修复。`npm test` 的第一步就是 Biome，所以格式或 lint 不过，`npm test` 就不过。`biome.json` 的规则不随意改动，要改就单独提交并说明原因。
- Biome 也格式化 YAML（包括 `cordis.patch.yml`），字符串一律单引号，不要手写成双引号。
- Biome 管不到的三条约定：
  - 源码注释和 JSDoc 用英文。
  - 每个导出项都有 JSDoc，说明用途。
  - 插件的展示文案（标题、描述、详情页入口）只写在 `locale/zh.json` 和 `locale/en.json`，两份同步修改。
- 测试代码：
  - 多个测试文件共用的 helper 放在 `tests/core/helpers/`，不在各文件里各写一份。
  - 测试文件名与被测源码文件对应，例如 `children.test.mjs` 对应 `src/runtime/children.js`。
  - 不写只为消耗变量而写的空断言（`assert.ok(x)`）。要么断言该变量的具体内容，要么删掉这个变量。
- 换行符统一为 LF，由 `.gitattributes` 保证，不需要额外配置。

## 3. 提交

- 直接在 `main` 上提交，不建功能分支。`npm test` 通过后 agent 可以自行 commit，不必先问用户。
- 提交信息全英文，格式是 `type: subject`：`type` 后跟冒号和一个空格，`subject` 小写开头，不加 scope。`type` 只能是 `feat`、`fix`、`docs`、`test`、`ci`、`chore`、`refactor`、`perf`。
- 一个提交只做一件事。版本号变更不混进功能提交；与本次改动无关的格式化不混进功能提交，需要时单独提交。
- 提交前运行 `node scripts/check-commits.mjs HEAD` 校验刚写的提交信息；一次校验多个提交用 `node scripts/check-commits.mjs --range <起点>..HEAD`。
- **不设本地 git hook**，格式靠上面的脚本和 CI 把关。已推送的不合规提交不改写历史，在汇报里说明。

## 4. 推送、tag 与历史

- **push 前必须向用户确认**，每一次推送都是。`npm run release` 会推送 `main` 和 tag，所以运行它之前同样要先得到用户确认。
- 不 force push，不改写已推送的历史（不 amend、不 rebase 已推送的提交）。
- 未被用户要求时不打 tag、不创建 GitHub Release。发布只通过 `npm run release`。
- 旧 tag（含轻量 tag）和 `v1`、`v2` 分支原样保留，不迁移、不删除。

## 5. CI

- 日常 CI（`.github/workflows/ci.yml`）在 push 到 `main` 和开 PR 时运行：`npm test`（含 Biome 检查）、本次 push 每个提交的格式校验。PR 额外校验标题是否符合 `type: subject`。环境是 `windows-latest` 加 Node 26。
- 发布 CI（`.github/workflows/release.yml`）只在推送 `v*` tag 时运行，检查以下四项后打包并创建 Release：
  - tag 名等于 `package.json` 的版本号；
  - `CHANGELOG.md` 里有该版本的非空小节；
  - tag 是附注 tag；
  - tag 指向 `chore: release vX.Y.Z` 提交。
- Release 说明取自 `CHANGELOG.md` 对应小节，不自动生成。
- 日常 CI 失败的提交要尽快修正。工作流文件无法在本地验证，改动后在 push 之后到 GitHub Actions 里确认结果。

## 6. 发布

- 命令是 `npm run release -- patch`、`minor` 或 `major`，可加 `--dry-run` 只打印将要做什么而不改动任何东西。
- 以下条件任一不满足就中止，且不做任何改动：工作区干净；在 `main` 上；`git fetch` 后与 `origin/main` 一致；`CHANGELOG.md` 的"未发布"小节非空。
- 它做的事：把"未发布"小节转为版本号加日期，并新建空的"未发布"小节；升 `package.json` 的版本号；生成 `chore: release vX.Y.Z` 提交和附注 tag；先推 `main`，再推 tag。
- 它**不在本地**重跑 `npm test` 和提交格式校验：`HEAD` 与 `origin/main` 一致意味着 push 时的 CI 已经跑过，发布 CI 还会再跑一次。
- 每个改变行为或用户可见内容的提交（通常是 `feat`、`fix`、`perf`），在同一个提交里更新 `CHANGELOG.md` 的"未发布"小节。"未发布"为空时发布中止。
- `CHANGELOG.md` 用中文，遵循 Keep a Changelog 格式，从 2.2.6 之后的版本开始，不回填已发布版本的历史。

## 7. 临时文件

- 临时脚本和中间产物一律放 `.tmp/`（已被 git 忽略），不放仓库其他位置。
- 任务结束前删除自己创建的临时文件，永不提交。
- 删除文件（包括清理 `.tmp/`）时不直接执行删除命令：写成带 `--dry-run` 的脚本放在 `.tmp/`，先核对脚本内容和 dry-run 输出，再真正执行。
