# 权限传播 spike（task-2）— DSH 0.3.0-rc.5

范围：只读源码 + 只读真实 session 日志 + 在进程外加载**真实已安装模块**运行最小 spike。未修改 profile、未安装插件、未启动任何模型 turn。

## 1. 结论

| 维度 | lead 上的事实来源 | 写给 delegated child 的合法 API | 证据 |
|---|---|---|---|
| sandbox 模式 | `ctx.sandboxPolicy.resolve({ session: leadSession }).mode`（显式事件，否则部署默认） | `setSandboxMode(childSession, mode)`（`@deepseek-ai/dsh-sandbox-policy`，追加一条 `sandbox/mode`，下一次受限调用生效） | 源码 + spike S2/S5 |
| approval | lead 自己的 `ask`/`never` | **不映射**。child 永远 `never`：仅当 `ctx.approval.overrideOf(childSession) !== 'never'` 时调用 `setApprovalPolicy(childSession, 'never')` | 源码 + 真实日志 + spike S1/S4/S5 |
| 额外可写范围 | `resolve({ session: leadSession }).additionalWritableRoots`（配置与 lead 运行时注册的并集） | 对每个目录调用 `ctx.sandboxPolicy.registerWritableRoot(childSession, dir)`，插件自己保存 disposer | 源码 + spike S6 |

三个不能用于 child 的接口，前两个会把 approval 改回 `ask`：

- `ctx.permissionPresets.set(childSession, name)`、`setPreset`、`apply`：按 preset 包同时写 `sandbox/mode` 和 `approval/policy`（`dsh-permission-presets/src/index.ts:496-511`）。spike S3.1 实测 child 变为 `workspace-write + ask`。
- `ctx.approval.setPolicy(childAgent, 'ask')`：直接写 `approval/policy`。
- `ctx.approval.setPolicy(childAgent, 'never')` 结果正确，但会向 child 注入一条模型可见通知 "The user changed the approval policy…"（`dsh-user-approval/src/index.ts:212-223`，spike S3.2）。对账用 `setApprovalPolicy`，它只写事件。

`ctx.permissionPresets.current(childSession)` 对 child 仍返回 `'workspace-write'`，这只是按 knob 匹配出的 preset 名，不代表 child 的 approval 是 `ask`。判断 child 权限要读 `overrideOf` 和 `resolve`。

## 2. lead `ask` 到 child `never` 的映射

映射由 DSH 在委派时完成（`dsh-subagent/src/child-agent.ts:244-275`）：只捕获 lead 的显式 sandbox 覆盖，approval 一律写为 `never`，两条事件带 `source: 'delegation'`，位于 Agent 注册和首个 turn 之前。

真实日志（`C:\Users\icytr\.dsh\sessions\…\session.v4.jsonl.zstd`，只读解压）：

```
lead  session-d6d68a32…  #1 permission/preset=workspace-write  #2 sandbox/mode=workspace-write  #3 approval/policy=ask
child 146896db…          #2 sandbox/mode=workspace-write(source:delegation)  #3 approval/policy=never(source:delegation)

lead  session-b205b554…  初始 workspace-write+ask；学习者切换后 #30-32 preset/mode=danger-full-access, approval=never
child afb0743f…(本 agent) #3 sandbox/mode=danger-full-access(delegation)  #4 approval/policy=never(delegation)  #5 permission/preset=danger-full-access  #7 turn/start
```

同一工作区的 61 个 child 日志全部如此（首个 `approval/policy` 均为 `never`；委派模式 48 个 `danger-full-access`、13 个 `workspace-write`）。lead 为 `workspace-write + ask` 时 child 不写 `permission/preset`；lead 为 `danger-full-access` 时 child 额外继承 preset 身份。两种情况下 child 的 approval 都是 `never`。

`never` 的强制点在 `ApprovalService.decide()` 开头、任何 answerer 之前（`dsh-user-approval/src/index.ts:302`）。spike S4：open turn 内 `approval.request()` 在 `never` 下返回 `rejected`；同一请求改为 `ask` 且无 answerer 时返回 `unavailable`。

## 3. 在线热更新顺序

1. 监听 lead 自己的 session 事件：`ctx.on('session/event', (session, event) => …)`，由 `sandbox/mode`、`approval/policy`、`permission/preset` 触发。每次都重新 `resolve({ session: leadSession })`，不缓存旧值。
2. 对注册表中每个在线 helper（`ctx.agents.get(childId)` 有值）执行 `reconcile(child.agent.session)`：
   - 模式与 lead 不同，则 `setSandboxMode(child, mode)`；
   - `approval.overrideOf(child) !== 'never'`，则 `setApprovalPolicy(child, 'never')`；
   - 先释放旧 disposer，再为 lead 的每个额外可写根调用 `registerWritableRoot(child, dir)`。
3. 不取消 turn。`sandbox/mode` 是日志事件，下一次 `resolve()` 就读到新值，尚未开始的工具调用按新权限检查；已启动的进程和已解析的操作保持旧权限。child 的模型在下一次请求的 runtime-context 快照里看到新策略，不需要注入消息。

spike S2：lead 降到 `read-only` 后同步，child 只追加 1 条 `sandbox/mode`，没有 approval 事件，approval 仍为 `never`。

`reconcile` 幂等（S5.3），相同值不追加事件，所以 fresh 创建和 cold resume 可以共用同一个函数。

## 4. cold resume 后、sendMessage 前的对账顺序

cold resume 不会重新捕获 lead 的权限。`manager.ts:1426-1492` 的 `restoreTarget` 不传 `create` 输入，child 的策略完全从自己的日志回放（`dsh-subagent/README.md:154`；`manager.ts:93-95`："a resume never re-captures the parent's policy"）。spike S5.1：child 以旧的 `read-only` 复活，而 lead 已是 `danger-full-access`。

`send_message` 发给离线 child 时，restore 和 inbox 提交都在 manager 内部完成，插件无法在两者之间插入代码。离线 session 也没有活动日志，不能提前写入。可用的挂钩点是 `agent/created`：

```ts
ctx.on('agent/created', ({ agent }) => {
  if (!isOwnHelper(agent.session)) return   // 插件注册表中的 helper id，或 header.parentSession 链
  reconcile(agent.session)                  // 写 sandbox/mode、核对并写 approval never、注册可写根
}, { prepend: true })
```

顺序是：**恢复 child agent → 在 `agent/created` 中对账 → sendMessage 启动新 turn**。

依据：`agents.create()` 返回前会 `await` 串行的 `agent/created`（`dsh-agent/src/index.ts:619-641`），早于 inbox 提交和 turn 开始；`manager.ts:766` 的注释也说明 `agent/created` 期间发生的唤醒在恢复结束后才启动 turn。`dsh-permission-presets` 用同样的 `agent/created` + `prepend` 给每个 agent 做初始钉定（`index.ts:257-259`），说明根 ctx 上的监听能收到所有 agent 的创建事件。

对账必须挂在这个事件上，只遍历在线 agent 会漏掉离线 helper。

## 5. 复现

```
cd C:\Users\icytr\Documents\deepseek-harness\default-workspace\dsh-study-team-v2\.spikes\permissions
.\run.ps1 .\spike.cjs                              # 23/23 checks passed，输出见 spike-output.txt
.\asar.ps1 log "<session 目录>\session.v4.jsonl.zstd"   # 只读查看某个 session 的权限事件
.\asar.ps1 grep <regex> <maxLines> <包目录>...          # 在 app.asar 内做有界搜索
```

`spike.cjs` 用运行中的 Electron（`ELECTRON_RUN_AS_NODE=1`）从 `app.asar` 加载真实模块。四个包（sandbox-policy、user-approval、permission-presets、subagent）的版本都是 0.3.0-rc.5，`cordis_inspect Runtime.getVersion` 也返回 `0.3.0-rc.5`。脚本在真实 `cordis.Context` 里挂载真实的 `SandboxPolicyService`、`ApprovalService`、`PermissionPresetService`，并调用真实的 `captureDelegatedPolicyOverrides`、`appendDelegatedPolicyOverrides`、`setSandboxMode`、`setApprovalPolicy`。

替身只有两处：内存 `Session.append`，以及 projection 注册表的外壳（fold 用的是各包真实的 `definition.apply`）。

当前 profile 已挂载 `sandbox`、`sandbox-policy`、`pwsh-sandbox`、`approval`、`permission`（`cordis_inspect Config.listConfigs`）。

## 6. 未验证项与限制

- **没有在真实 delegated child 上执行热更新或 cold resume 对账。** 本 agent 处于 depth 1，不能再派生子 agent，也不允许安装插件。S2/S5 证明的是 API 和 fold 语义，`agent/created` 的时序只有源码依据。
- **替身与真实运行时有差异。** 真实注册表由 `sessionData` 的 `session/event` 监听折叠到 session cursor，替身直接折叠全部事件。提交时机上的差别未测。
- **Windows 上额外可写根只对文件工具生效**（`write`、`edit`），沙箱化的 `pwsh` 进程会忽略（`dsh-sandbox/README.md:108`，`dsh-sandbox-policy/README.md:59`）。executor 通过 pwsh 写额外目录，在 `workspace-write` 下仍会被拒。
- **child 的 workspaceRoot 是它自己的 session cwd。** 委派时继承 lead 的 cwd（`child-agent.ts:135`），lead 之后切换目录不会带动已存在的 child。没有找到同步 cwd 的 API，未验证。
- **`registerWritableRoot` 的 effect 归 `sandboxPolicy` 服务所有**（`this.ctx.effect`，`dsh-sandbox-policy/src/index.ts:264-281`），不在调用方的 ctx 上。插件必须自己持有 disposer，在 child `agent/disposed` 和插件卸载时释放，否则授权会留到服务卸载。
- **运行时注册不持久化。** resume 或 fork 后必须重新注册（S6.1 显示新 child 不继承）。
- **`cordis_inspect` 不暴露这些服务。** `SandboxPolicy`、`Approval`、`PermissionPresets` 都报 "not registered"，无法通过 Inspect 读取运行时的模式和策略值，只能靠源码和日志。
- **正在运行的 turn 不会自动取消，这一点只有源码依据。** `setSandboxMode` 只追加事件，不触碰取消路径；未做运行验证。
- **本 team 的 lead 是 root（depth 0）。** 历史日志里出现过 depth 1 的 `study-lead`。如果 lead 本身是 delegated child，它的 approval 已经是 `never`，对账目标仍是 `resolve({ session: leadSession }).mode`，其余规则不变。
