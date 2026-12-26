# 更新日志

本文件记录 Study Team 每个版本的变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。Release 说明直接取自这里对应版本的小节。

## [未发布]

### 变更

- 每次推送到 `main` 和每个 PR 都会运行 CI（Biome 检查和 `npm test`），并校验提交信息符合 `type: subject`。
- 发布改用 `npm run release`；GitHub Release 的说明取自本文件对应版本的小节，不再自动生成。
- `package.json` 声明需要 Node 26 或更高版本（`engines.node`）。安装脚本和开发验证都以此为准。

### 修复

- 安装脚本会先清掉 `dsh plugin remove` 留下的插件条目，再执行安装，避免 `add` 卡在替换旧条目上。
