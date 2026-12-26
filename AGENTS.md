# 验证规则

本文件面向所有在此仓库工作的开发者与 agent。

1. **验证只认 `npm test`。** 它运行离线的 core 测试与知识库测试，秒级完成且不消耗模型额度。自己临时写的脚本、`sleep` 后"看一下输出"、口头声称"应该没问题"都不算通过。
2. **改了 `src/` 或 `cordis.patch.yml`，再跑 `npm run test:integration`。** 它用真实模型在隔离的 DSH_HOME 里跑首轮、追问和冷恢复三轮，模型路由从 `.env` 读取、回落到环境变量，key 为 `DEEPSEEK_API_KEY`（见 `.env.example`），会消耗额度，所以不放进默认测试。没有跑就在汇报里明说"未跑集成"。
3. **安装、升级或移动仓库后，用 `npm run install:profile -- --profile <name>`。** 不要手改 profile 的 `package.json`。DSH 把本地插件记成绝对路径链接，仓库换位置后必须重跑这个命令。
4. **不要新增手写的验证记录文件。** 测试通过与否由 `npm test` 的退出码说明；文档只写行为契约（`docs/V2_DESIGN.md`）和需要人工确认的事项（`docs/GUI_CHECKLIST.md`）。
5. **发布用 `npm run pack:release`。** 它通过 `prepack` 自动先跑 `npm test`，再在 `dist/` 产出 tgz。打 tag 和创建 GitHub Release 是手动步骤。
