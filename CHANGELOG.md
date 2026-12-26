# 更新日志

本文件记录 Study Team 每个版本的变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。Release 说明直接取自这里对应版本的小节。

## [未发布]

### 修复

- 安装脚本会先清掉 `dsh plugin remove` 留下的插件条目，再执行安装，避免 `add` 卡在替换旧条目上。
