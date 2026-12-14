# 变更日志

## [Unreleased]

## [0.5.1] - 2026-12-15

- `swarm` 工具仅在 `action:"models"` 且 `all` 未提供或严格为 `false` 的普通模型目录查询时按调用参数放开并行；`all:true` 探测、`status`、频道、写操作及未知/畸形参数默认独占。`read_board` 与其他工具的并发语义不变；老宿主静态 `executionMode` 回退保持独占，provider 内部循环不并行化。
- 适配 DSH 0.3.0-rc.1 按 Agent 查询工具的新接口，保留 0.2.2-rc.5 的条件注册；无法确认宿主支持分权时拒绝挂载。已有会话、角色变化和冷恢复均根据实时成员身份确定可见工具，执行前再检查一次。
- 支持新版模型目录服务和两版的分组结果。新建与分叉子会话显式记录派发模型，避免旧请求中的模型覆盖新选择；恢复时不重复写入。

## [0.5.0] - 2026-12-12

- 同名成员替补建议对超长数字后缀采用有界编号；复用已终止成员的名字不会继承其子成员与频道的管理权。
- 长帖附件在用户主目录内时，面板、看板和工具回执统一以 `~` 代替主目录，磁盘读写和失败回滚仍使用实际路径。

### 修复与协议护栏 · 自动归档零泄漏、Worker `[done]` 改写、墓碑名替换、配额降级与测试分流

- **彻底堵住 `0.4.0` 自动归档门铃泄漏**：`src/board-store.js` 新增 `stripDoorbellsToBareNames` 与 `postMessage(..., { suppressDoorbells: true })`，`index.js` 重构 `_autoArchiveAgyOutput`：
  - `suppressWake: true` 分支将正文内全部 `@` 门铃剥为裸名（保留代码围栏与行内代码），并强制以 `suppressDoorbells: true` 写盘（保证 `board.jsonl` 持久化 `mentions: []`、`broadcast: false`、`channelMentions: []`），杜绝活跃同伴在 `handleMemberIdle` / `prepareWait` 时被残留持久化门铃误唤醒；
  - 首次自动归档分支不再自动补 `@${triggerAuthor}` 唤醒同伴 Worker，正文内 `@peer` / `@all` / `@#channel` 均剥为裸名；过渡/待命短语静默留档，仅实质性正文至多提及 `@coordinator`。
- **服务端 Worker `[done]` 改写与长帖告警**：非 `coordinator` 成员调用 `post_message`（原生工具与 MCP 桥统一）以 `[done]` 开头（含前置 `@recipient` 与换行）时，落盘前自动改写为 `[READY]` 并在工具回执附加提示；正文超过 `4500` 字符时在回执附加单行告警，建议将长契约/报告外置至 `.tmp/<task>/CONTRACT.md`。
- **已 `kill` 墓碑成员名 UX 与 `replaceKilled: true`**：`swarm{action:"add"}` 碰撞已 `kill` 成员名时，报错给出具体建议替补名（如 `<name>-2`）与 `replaceKilled: true` 提示；显式传入 `replaceKilled: true` 时自动将旧墓碑记录安全归档为 `<name>@killed-<ts>` 并允许新成员复用 `<name>`（活跃成员仍严格禁止覆盖）。
- **可选 `quotaFallbackModels` 配额耗尽/429 自动降级**：`Config` 新增可选 `quotaFallbackModels`（开源默认 `{}`，零私人模型硬编码，支持 volatile 热更新）；当外部 ACP 成员单轮命中配额耗尽/429 错误且配置了合法（未触及黑白名单）的降级目标时，自动原地切换该成员模型、重试本轮一次，并在留言板落盘 1 行静默 `[配额自动降级]` 记录。
- **拆分 `test:sandbox` 与 `test:spawn`**：`package.json` 新增 `npm run test:sandbox`（零 `child_process.spawn` 纯内存套件）与 `npm run test:spawn`（新增 `test/swarm-spawn.test.mjs` 真实 Stdio MCP 子进程联调），`npm test` 与 `npm run test:ci` 保持运行全量测试。
- **超长帖自动落盘防 Context DoS（`attachments/seq-<n>.md`）**：保留 `4500` 字符软告警并在 `BoardStore` 新增可配置硬落盘阈值 `DEFAULT_AUTO_OFFLOAD_THRESHOLD = 12000` 与预览上限 `DEFAULT_OFFLOAD_PREVIEW_CHARS = 1500`；超限时先基于全文执行 `[done]` 改写与门铃解析（不丢尾部 `@` 且 `suppressDoorbells: true` 不二次引入门铃），再在写锁下原子写入 `attachments/seq-<n>.md` 并于 `_appendMessageRecord` 失败时回滚删附件；板面存 UTF-16 代理对安全且自动闭合未闭合代码围栏的摘要 + `[AUTO-OFFLOADED: original=<len> chars -> <path>]` 指针，附 JSON-safe 可选元数据 `offloaded` / `attachmentPath` / `originalLength`（同步更新 `src/protocol.js`、`client.js` 与 `post_message` 工具/桥回执及提示词）。
- **`read_board{status:true}` 活锁/连续报错观测与 `monitor` 主动告警升级**：新增零写盘成本的尾部交替互 `@` 统计（`ping_pong_streak` / `ping_pong_pair`，遇 `coordinator` 终止、跳过 `monitor` 与非协调员零门铃心跳帖），以及复用持久化点的全局/成员级 `error_streak`（修复相同 `lastError` 文案提前返回漏累加、原生单轮 `agent/request-error` + `turn/end(error)` 去重只计 `+1`、区分唤醒期与执行期错误避免开跑前过早清零、成员 `kill`/恢复时按活跃成员收敛全局 `error_streak`、`monitor` 告警帖不误清全局计数）；升级 `MONITOR_SKILL_CONTENT`，即使仍有 `working` 成员，命中 `ping_pong_streak >= 6` 或 `error_streak >= 3` 时也会向 `@coordinator` 发出带防刷屏比对的极简告警。
- **修复外部 ACP 成员动态收紧轮次时提示词读取持久化 `agyMode` 的漂移**：`index.js` 派发前解析当轮实际权限（成员保存权限与在线协调员当前策略取更严格者，只收紧不提权、**不改写成员持久化上限**；协调员未加载时沿用已保存权限，查协调员对象抛错时 fail-closed 降为 `plan`，在线协调员沙盒策略解析失败则拒绝派发），并以 `effectiveMode` 把该结果透传给 `buildAgyWorkerPromptEnvelope`，提示词准确区分 `plan` / `default` / 可写三分支、与当轮审批策略对齐（模式收紧时明确标注「保存上限」）。同步更新协调员技能段、ACP 主会话协调员前言、外部成员首轮与续接提示词：清理过时的「其它外部 MCP 工具一律被拒」与「`@` 回触发者」表述，明确本成员专属桥在提供单次批准项时自动放行、其他成员桥硬拒、其余外部 MCP 按宿主开放范围与当前模式裁决，以及漏发帖兜底归档至多提醒 `@coordinator`、绝不代敲同伴门铃；`README.md` 与 `docs/reference.md` 同步补齐 `add`（`agy_mode`、`replaceKilled`、`wait_for`）/ `model`（`agy_mode`）参数表、`status` 的 `members[]` 观测字段与外部 ACP 成员恢复顺序。

## [0.4.0] - 2026-12-06

### 新增 · ACP 主会话协调员支持（免 `/swarm` 随时拉起集群）

- **角色化协调员 MCP 桥**：扩展 `src/mcp-bridge-server.js` 与 `src/mcp-stdio-entry.js` 支持 `role: 'coordinator' | 'worker'`（`--role coordinator` 暴露 `swarm` / `read_board` / `post_message` / `swarm_wait` 四工具 Schema 及说明，Worker 仍仅限 `read_board` / `post_message` 且调用管理接口返回 `403`）；协调员调 `swarm` 支持未建板时惰性拉起集群。
- **常驻免 `/swarm` 挂载与零噪音体验**：通过 `ctx.agyAcp.registerChatTurnProvider` 为 ACP 主会话按会话派生稳定唯一的 `dsh_swarm_coord_<8hex>` 服务名与固定 `authFilePath`（每轮刷新一次性 Bearer Token，轮次结束立即吊销删文件），在普通对话里直接说话即可拉起集群且零多余前缀噪音、不触发多余 `resumeSession`；同时放开 `/swarm <任务>` 命令对 `agy-acp/*` 主会话的限制，支持混合派发原生 DSH Worker 与 `agy-acp/*` 队友。
- **异步休眠防丢门铃与安全单调收紧**：
  - ACP 协调员调用 `swarm_wait` / `swarm{action:"add", wait:true}` 登记等待屏障并返回 `parked_for_acp`，在本轮流式收尾期间维持 `working` 状态；忙碌窗口收到的门铃跳过无效 `live.inject` 落入 `pendingWakeup`，待本轮变 `idle` 后自动投递受控 `[swarm]` relay 唤醒；
  - 每轮同步捕获主会话 `planMode` / `sandboxMode` 安全快照并与实时状态单调取严（`/plan` 或 `read-only` 下派出的原生 Worker 锁死 `read-only`、ACP Worker 锁死 `plan`，杜绝借刀越权），禁止 ACP 协调员传 `fork: true`；
  - 支持主会话在原生模型与 `agy-acp/*` 间热切换并续接同一留言板（自动注入单次态势同步前言），协调员发 `[done]` 触发完整结项清理。
- **补齐回归测试**：`test/swarm-agy-acp.test.mjs` 新增测试 17～19，完整覆盖免 `/swarm` 混派、异步休眠防丢门铃、Worker 403 隔离、Plan/只读防提权、`fork` 拒绝、`[done]` 结项与跨引擎热切。

## [0.3.1] - 2026-12-04

### 修复 · 桌面端 Plan 模式隔离读取、多 ACP 成员 MCP 桥冲突与自动归档乒乓

- **修复 DSH 桌面端父会话 Plan 模式永久误判**：DSH 桌面端（`@deepseek-ai/dsh-web-app`）将 `@deepseek-ai/dsh-plan-mode` 移入各 Agent Preset 的 `isolate: { planMode: true }` 子组，导致宿主 `ctx.get('planMode')` 恒为 `undefined`，原 `readCallerPlanMode` 因而把所有普通会话误判为 Plan 模式并拒绝拉起 `agy_mode: "accept-edits"` 成员。现改为在 `planMode` 服务缺失时回退读取宿主平面 `ctx.sessionProjections.snapshot(session, ['plan']).values.plan`（同步、无弃用警告），同时保持 `planMode` 抛错与 `sessionProjections` 缺失/异常形态的严格 fail-closed；`interpretPlanModeState` 同步加固布尔字段脏值校验。
- **修复共享 `agy acp` 进程下多成员 `dsh_swarm_bridge` 同名碰撞被拒**：实证确认多 ACP 成员在共享 `agy acp` 进程内同传固定名 `dsh_swarm_bridge`（不同 `--auth-file`）会触发 `agy acp` 改名追加 `_<8hex>` 后缀（如 `mcp_dsh_swarm_bridge_18461a6e_post_message`），从而被精确白名单拒放并报 `Denied by read-only sandbox (other)`。现改为通过 `makeSwarmBridgeServerName` 按成员强随机 UUID 派生稳定的成员专属服务名 `dsh_swarm_bridge_<8hex>`（跨成员/跨集群/kill 重建绝不碰撞，同成员续聊保持 `mcpSignature` 稳定不泄漏子进程），并由 `createSwarmBridgeToolMatcher(serverName)` 闭包严格只放行本成员专属桥的 `read_board` / `post_message`（直连名与 `call_mcp_tool` 包装名，原 `isSwarmBridgeToolName` 导出保持向后兼容）；`buildAgyWorkerPromptEnvelope` 同步透传本成员专属服务名。
- **修复双 ACP 成员 `[自动归档]` 乒乓死循环与支持显式静默休眠**：
  - 新增 `isAgySilentNoopOutput`：当 ACP 成员被误唤醒且经核对无需回复时，仅输出 `[noop]` 或 `[休眠]` 即可直接静默回 `waiting`，不发帖、不报错、不触发自动归档；同步在 `buildAgyWorkerPromptEnvelope` 首轮与续聊提示词补充说明。
  - 新增 `isAutoArchivedMessage` 与 `_isTriggeredOnlyByAutoArchive` 断环守卫：若本轮唤醒成员的触发消息全部本身就是 `[自动归档]` 帖，且本轮亦未调用 `post_message`，则静默留档（不自动补 `@收件人`、不触发 `_dispatchPostWakes`），从协议层阻断双 ACP 成员互相反复唤醒。

## [0.3.0] - 2026-12-01

### 新增 · 轻量、零耦合的可选 `agy-acp` 队友后端

- **软探测与零破坏**：通过 `ctx.get('agyAcp')` 软探测可选扩展 `dsh-agy-acp`（零 `dependencies` / `peerDependencies` 硬耦合）。未安装该扩展时，纯原生 Swarm 行为、`swarm{action:"models"}`、设置页与提示词保持 100% 干净零泄漏。
- **路由识别与死锁防呆**：`swarm{action:"add"}` 与 `swarm{action:"model"}` 统一识别 `agy-acp/<model>` 与 `agy/<model>` 简写（归一化为 `agy-acp/<modelId>`），并覆盖「省略 `model` 继承协调员当前 `agy-acp/*` 默认路由」场景；若未挂载 `ctx.agyAcp` 则当场明确报错提示安装扩展，绝不允许落入原生 DSH Worker 导致缺少留言板工具死锁。所有 `strictAllowlist` / `allowedModels` / `blockedModels` 规则对 `agy-acp/*`（含简写）同等生效。
- **模型目录与 `agy_mode` 权限夹逼**：挂载 `ctx.agyAcp` 后，`swarm{action:"models"}` 默认通过 `peekModels()` 零子进程并入 `agy-acp/<id>` 条目，`all: true` 调用 `listModels({ probe: true })` 并在失败时降级回 `peekModels()`；`getSwarmModels` 同步返回 `backend: 'agy-acp'` 供设置页勾选。`swarm{action:"add"}` 支持可选 `agy_mode?: "plan" | "accept-edits" | "auto" | "default"`（传给原生 DSH 成员报错），严格遵循父会话 Plan / 只读沙盒权限夹逼（只收紧不提权）。
- **合规留言板 MCP 桥**：恢复 `src/mcp-bridge-server.js` 与 `src/mcp-stdio-entry.js`（仅暴露 `read_board` 与 `post_message`）：一次性 32B 随机 Bearer Token（SHA-256 + `timingSafeEqual`、原子写 0600 文件、轮次结束 / 取消 / `kill` / `[done]` / `dispose` 立即吊销删文件）、五重校验、服务端绑定成员名、单轮发帖上限保护；`mcp-stdio-entry.js` 对 `server/discover` 返回 JSON-RPC `-32601` 优雅降级、自适应 NDJSON 与 `Content-Length`；向 `ctx.agyAcp.runDirectTurn` 严格传入 `[{ name: 'dsh_swarm_bridge', command, args, env: [{ name, value }] }]` 与 `autoApproveToolNames` 白名单函数，确保 `plan` 模式审查员也能无阻碍读板发帖。
- **调度、四种结局与实时面板**：门铃唤醒非阻塞触发 `runDirectTurn`，实时同步 `agyLive` 与累计 `agyUsage`（兼容 `{ inputTokens, cacheReadTokens, outputTokens, reasoningTokens, totalTokens }`）到快照与 `client.js` 成员卡片；完整支持四种结局处理（主动发帖休眠 / 漏发帖纯文本自动补 `@` 归档 / 空输出附脱敏 `deniedActions` / 失败取消绝不代发半截文本）；`kill` / `[done]` / `dispose` 完整吊销 Token、调 `stopWorker` 并关闭桥。
- **测试套件**：新增 `test/swarm-agy-acp.test.mjs` 契约级回归套件并更新 `test/swarm-open-source.test.mjs`（保持开源中立性与未安装零泄漏校验）。

## [0.2.1] - 2026-11-20

- 为六个 Swarm 工具声明 `deferLoading` 元数据（顶层 `swarm` 入口 `true`，活跃态看板与监控工具 `false`）。

## [0.2.0] - 2026-11-15

### 重构 · 收敛为纯原生 DSH 多智能体集群

- **彻底移除外部 Antigravity ACP 队友后端**：删除 `src/mcp-bridge-server.js`（Loopback HTTP 桥）、`src/mcp-stdio-entry.js`（Stdio MCP 子进程入口），以及该后端对应的两份集成测试与内置替身；`dsh-agy-acp` 的 peer 依赖、相关 `exports`、`keywords` 与 npm 脚本一并移除。`swarm` 工具不再有 `agy_mode` 参数。
- **成员生命周期全面原生化**：创建 / 冷态唤醒 / 热切模型 / 隔离工作树 / 销毁全部只走宿主原生契约（`ctx.agents.create`、`ctx.agents.resume`、`agent.model.select`、`ctx.worktrees.create`、`agent.cancel`）。成员快照与共享协议不再包含外部队友专属字段（后端标记、外部会话 ID 与 worker 名、运行模式、访问模式、实时阶段、用量账单、激活代次与熔断计数）。
- **配置与设置页收敛**：Config 只保留模型派发权限三项（`strictAllowlist`、`allowedModels`、`blockedModels`）；设置页删除外部桥运行时、同伴唤醒 / 成员轮次 / 单轮发帖上限与 Node 可执行文件配置，只留「集群说明 + 模型派发权限控制 + 恢复默认」。`getSwarmModels` 请求收敛为严格空对象（原探测开关随该后端能力一并移除），依旧零子进程。
- **提示词去分支**：删除外部队友技能段落与逐轮提示词信封；协调员规范与 Worker 简报不再提任何外部后端，自治内循环直接说明「在留言板闭环返工直到 100% 实测全绿再唤醒 `@coordinator`」。
- **向后兼容**：`board-store` 反序列化 0.1.x 落盘数据时按前缀丢弃已移除的后端字段，旧会话历史照常读取，不抛错、也不会把脏字段写回磁盘；被归一化的旧成员按普通原生成员继续可用。
- **未配置 provider 一律拒绝**：宿主模型目录非空时，`model: "some-provider/x"` 中目录里不存在的 provider 会按「宿主未配置 provider」当场报错，而不是把一个宿主不认识的 provider 静默塞给子代理；显式禁用优先，先命中黑名单文案。

### 兼容性

- 包名与插件身份完全不变：`dsh-agy-swarm`、设置页 `dsh-agy-swarm`、locale 命名空间 `settings.dshAgySwarm`、旧表单只读兜底 `local-dsh-swarm`、Typert 服务 `dsh-swarm`（`getSwarmSnapshot` / `watchSwarm` / `getSwarmModels`）与 `dsh-resource://swarm/...` 资源协议全部保留，已有用户配置与设置页 ID 无需迁移。
- 四个模型工具（`swarm` / `post_message` / `read_board` / `swarm_wait`）、`/swarm` 命令与 `swarm` / `swarm-monitor` 技能、门铃唤醒与零 Token 休眠语义均零回归。
## [0.1.2] - 2026-11-15

### 改进 · 外部 `agy` 空轮次权限拒绝诊断（`deniedActions`）

- 新增 `formatAgyEmptyTurnError(result)`：当外部 `agy` 轮次以 `completed` 结束但未调用 `post_message` 且无正文输出（象限 3）时，若 `result.deniedActions`（兼容 `denied_actions`）非空，自动提取被拒绝的工具名与原因追加到 `lastError`，不再一律只显示笼统的「未调用 `post_message` 且未输出任何文本」。
- 严格有界与隐私脱敏：优先读取纯工具名 `name`（避免把可能带参数片段的 `tool` 摘要优先放入错误栏），对工具名与原因先经 `redactSensitiveText` 脱敏再分别限长（80 / 120 字符），按展示内容去重后最多保留 3 类并标注总次数；写入 `lastError` 时继续经 `redactErrorText` 统一限长 400 字符。
- 零调度副作用：不改动 `dsh-agy-acp` 的终态成功判定契约，不触发隐式自动重跑；带 `deniedActions` 但正常输出文本或已发帖的轮次、以及 `failed` / `cancelled` 分支均保持原有行为不变。

### 改进 · 外部 `agy` 队友信封与协调员派单边界提示

- `buildAgyWorkerPromptEnvelope` 同时覆盖首轮与续聊信封，并按 `plan` 与非 `plan` 模式区分描述：`plan` 明确只读锁死，非 `plan` 保留分配范围内的工作区编辑说明；统一说明后台无交互子进程无法弹出额外权限审批（如 `run_command`、工作区外路径访问或用户全局挂载的其他第三方 MCP 工具请求审批时会被拒绝并可能中断当轮，被拒后应直接放弃而非换工具绕过），并说明独立进程无法把宿主 `.asar` 归档当目录读取且默认过滤 `.tmp/` 等点号隐藏目录，需通过 `post_message` `@` 原生队友代查。
- `AGY_ACP_SKILL_SECTION` 补充协调员侧派单边界说明，避免将命令执行、外网检索或 `.asar` / `.tmp/` 读取任务误分派给后台外部 `agy` 队友。

## [0.1.1] - 2026-11-15

### 修复 · 设置页「未能读取宿主模型列表」

- 真实宿主 `@deepseek-ai/dsh-api-gateway` 的一元 Remote 调用在**成功**时返回 `{ ok: true, value: <payload> }` 信封（失败时 `{ ok: false, error }`）。此前设置页把整封响应当载荷直接交给 `parseSwarmModelsResult`，`Array.isArray(response.models)` 恒为假，于是永远报「未能读取宿主模型列表」并且只留下一句 `models must be an array` 的内部错误。
- 新增 `unwrapRemoteResult(res)`：`isPlainObject(res) && res.ok === true && 'value' in res && res.value !== undefined` 时取 `res.value`，否则原样透传（插件自带的 `SwarmRemoteServiceFallback` 与离线单测替身返回裸结果，必须同样可用）。`loadSwarmModels` 与 `fetchSnapshotOnce` 统一先解包再交给校验 / 归一化函数。
- 设置页仍拉取失败时保留简化可读的错误摘要（`modelsError`）：状态行文字维持本地化提示，真实原因（截断为单行 240 字内）挂在 `title` 与 `data-models-error` 上，便于区分「宿主流未挂载」与「协议校验失败」；拉取成功或重试成功即清空。
- 新增回归：注入真实 `{ ok: true, value: { models: [...] } }` 信封给 `api.getSwarmModels`，设置页 `loadModels()` 必须解包返回全量模型；同时覆盖「裸结果透传」「失败信封不被误解包」与错误 tooltip 的出现 / 清空。

### 修复 · Host 依赖加载脱节（`MODULE_NOT_FOUND` 退回 Fallback）

- 桌面 Profile 里 `require('@deepseek-ai/dsh-typert-protocol')` / `dsh-tools` / `dsh-scope` / `dsh-llm` / `dsh-session` 全部 `MODULE_NOT_FOUND`：这些包只在 `<resourcesPath>/app.asar/dsh/node_modules` 里，插件目录解析不到，于是 `index.js` 静默退回手写 Fallback（工具定义、fork 种子、中继消息、Typert 远程服务全部降级）。
- `runtime.js` 的宿主锚点升级：除环境变量与 `require.main` / `process.argv[1]` 外，新增 `<resourcesPath>/app.asar/{dsh,lib}` 锚点，并把入口文件所在目录的若干层祖先一并当锚点，覆盖桌面版 / CLI / 便携包布局，仍然零硬编码安装路径。
- 新增 `runtime.requireHostModule(specifier)`：先普通 `require`（依赖被提升到 profile 的布局），失败则 `resolveHostModule` 定位宿主 `app.asar` 入口再 `require(entry)`；`ERR_REQUIRE_ESM`、asar 读取失败等一律返回 `null`（结果含失败一并缓存），调用方继续走兜底，**绝不因为可选依赖缺失而崩溃**。`index.js` 的 `tryRequire` 改为委托它；`loadSchemastery` 复用同一条链路。
- `mountSwarmRemoteService` 加固：真实 `typertProto.Remote` 装饰器失败时退回手写 `remote-methods` 描述符；`new SwarmRemoteService(ctx)` 抛错（宿主 Cordis / Typert 契约漂移）时退回 `SwarmRemoteServiceFallback`；描述符定义失败也不再影响服务本身。
- 纯 Node 离线单测零依赖兜底 100% 保留：无 `resourcesPath`、无 `@deepseek-ai/*` 时所有解析都返回 `null`，全部用例仍跑在兜底实现上。

### 修复 · GitHub Actions 在 Node 22 报 `exit code 9`

- `npm test` 里的 `--test-isolation=none` 是为 Windows 沙盒（命名管道 `spawn EPERM`）准备的；Linux/macOS 并不需要，而 Node 22.13 之前的版本不认这个参数，会以 `exit code 9`（Invalid Argument）直接失败。
- `package.json` 新增 `"test:ci"`（不带 `--test-isolation`），保留 `"test"` 兼容 Windows 沙盒；`ci.yml` 与 `publish.yml` 的测试步改调 `npm run test:ci`。
- Matrix 的 `22` 改为 `22.19`，对齐 `engines.node` 的 `^22.19.0`，避免 setup-node 拉到 22.13 以下的小版本。

### 修复 · 严格白名单空名单的权限反转

- 新增持久化开关 `strictAllowlist`（默认 `false`）：白名单激活条件改为「`strictAllowlist === true` 或 `allowedModels` 非空」。此前「严格模式下取消最后一个勾选」会写入 `allowedModels: []`，被误判成「未启用白名单 → 全部放行」，权限方向反转；现在空名单一律**全禁**，报错明确提示「已启用严格白名单模式但允许列表为空」。
- 设置页开关与白名单写入路径均改为先持久化 `strictAllowlist` 再更新 `allowedModels`（包括 legacy 仅非空名单激活时清空最后一项，也会先钉住 `strictAllowlist: true`；关闭时先写 `strictAllowlist: false` 再清空），任一步保存失败即回滚到已持久化快照并显示保存失败，绝不停留在未落盘的开关状态。
- 新增 5 项设置页回归（含取消最后一个勾选、移除最后一个白名单胶囊、空目录开启严格模式、legacy 仅非空名单清空、保存失败不误显示）以及对应 Host / 协议回归。

### 新增 · 可视化模型派发权限

- 新增三个 volatile 配置字段：`strictAllowlist`（严格白名单开关，默认 `false`）、`allowedModels`（白名单，`[]` 且未开严格模式 = 不启用）与 `blockedModels`（黑名单，优先拦截），**默认完全放行**，仓库内不硬编码任何模型名。
- 新增纯校验函数 `normalizeModelRuleList` / `isSwarmModelAllowed` / `assertSwarmModelAllowed`：匹配大小写不敏感，同时检查 `provider/model` 与裸 `model` 名；`agy/<alias>` 先归一化为 `agy/<规范名>` 再判定。
- 全链路硬拦截：显式 `model`、省略 `model` 继承协调员默认路由、`swarm{action:"model"}` 热切（原生与 `agy/…` 两个分支）都会被拒绝并给出清晰错误；继承来的默认模型被禁时额外提示「请显式指定允许的模型」。绝不静默降级。
- `listAvailableModels` 默认过滤被禁条目（`swarm{action:"models"}` 只列出可派发候选），`includeBlocked: true` 时保留全量并附带 `{ allowed, blocked }` 标记。
- Typert 服务新增 `getSwarmModels`（`SWARM_METHODS` 同步扩展为三项）：请求 `{}` / `{ probeAgy?: boolean }`，结果 `{ models: [{ key, provider, model, name, backend, allowed, blocked }] }`，零子进程启动。
- 设置页新增「模型派发权限控制」卡片：黑名单模式勾选、严格白名单模式开关、手动添加 `provider/model` 规则、ACP 规则叠加提示；`resetDefaults` 同时清空两个数组。
- `applyVolatileConfig` 支持局部补丁：只更新传入的运行期字段，不再把未提到的字段回落成默认值。
- 文档与离线单测补齐：Config 校验与热更新、显式 / 继承 / 白名单 / `agy` 别名拦截、模型清单过滤、`getSwarmModels` 协议、设置页勾选与恢复默认、零私人模型硬编码。

## 0.1.0

首个开源发布版本。

### 新增

- 共享 `#seq` 留言板与频道系统，`board.jsonl` 追加写 + `state.json` 原子替换 + 单写者互斥，半截尾行自愈。
- 门铃路由：`@name`、`@组前缀`、`@#channel`、`@all`，词边界精确匹配。
- `swarm_wait` 排他结轮休眠，休眠期零 Token 消耗；冷态成员经 `ctx.agents.resume` 精准唤醒。
- 四工具按会话动态暴露；`/swarm` 采用原样用户输入 + 独立上下文注入，用户气泡与会话标题零篡改。
- 右侧栏实时面板：留言流 / 成员花名册 / `@mention` 拓扑图，长留言折叠与深链跳转。
- `workspace: "share"` 隔离工作区（委托宿主 `ctx.worktrees.create`）、`fork` 热分叉、无损热切模型。
- 专属设置页与四个 volatile 配置字段，保存即热更新。
- 可选 `dsh-agy-acp` 集成：`agy/<model>` 外部队友、`agy_mode` 权限夹逼、MCP 留言板桥（一次性 Token + 五重校验）、`agyLive` / `agyUsage` 面板指标。

### 开源发布版改造

- 包名与插件身份统一为 `dsh-agy-swarm`（设置页 `dsh-agy-swarm`，locale 命名空间 `settings.dshAgySwarm`），保留对旧表单 id 的只读兼容。
- 清除全部个人路径与私有模型白名单/禁令，改为「默认继承当前 DSH 路由、以 `swarm{action:"models"}` 为准」的中立表述。
- 新增 `src/redaction.js`：`lastError`、`activity` 与桥接报错统一脱敏（凭据、Token、个人主目录路径）。
- 未安装 `dsh-agy-acp` 时不再向协调员或成员注入任何 `agy/<model>` 派发说明；显式指定时给出明确安装提示。
- Node 可执行探测改为基于 `process.resourcesPath` 与 `execPath` 的跨平台候选，删除硬编码安装路径；`nodeExecutable` 增加 `trim()` 与存在性/非目录校验。
- 测试改为自包含：主套件使用内置契约级 ACP 替身，真实 ACP 端到端降级为可选集成套件（`npm run test:acp-integration`）。
- 补齐 `LICENSE`（MIT）、`.gitignore`、发布 workflow 与四篇分层文档。
