# 更新日志

本文件记录 Study Team 每个版本的变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。Release 说明直接取自这里对应版本的小节。

## [未发布]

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
