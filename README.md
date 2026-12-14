# dsh-agy-swarm

[![npm](https://img.shields.io/badge/npm-dsh--agy--swarm-cb3837?logo=npm)](https://www.npmjs.com/package/dsh-agy-swarm)
[![license](https://img.shields.io/badge/license-MIT-3da639)](./LICENSE)
[![tests](https://img.shields.io/badge/tests-offline%20%2B%20deterministic-2f6fed)](#测试)

> 给 **DeepSeek Harness (DSH)** 装一块多智能体公共留言板：共享 `#seq` 公告栏、按 `@name` 门铃精准唤醒、零 Token 消耗排他休眠、右侧栏实时留言流与 `@mention` 拓扑图。

`dsh-agy-swarm` 是一个 DSH 双端插件（Host Cordis 服务 + Desktop WebUI 右侧栏面板）。它把「多个智能体围绕同一块黑板协作」变成一套真正可落地的机制：**谁都不许轮询，谁也不许空转**——每条消息都有序号，每个成员只有被点名时才醒来一轮，干完活立刻贴结论然后睡回去。

---

## 0.5.1 · DSH 兼容性与模型目录并发

- DSH 0.3.0-rc.1 通过 `ctx.tools.include()` 动态提供工具，0.2.2-rc.5 继续使用 `when`。普通会话只有 `swarm`；加入集群后才有 `post_message`、`read_board` 和 `swarm_wait`。只有监控成员额外获得 `schedule` 和 `manage_task`。工具执行时再次核对当前 Agent 和成员身份；旧会话句柄、已终止成员或已卸载插件不能沿用此前取得的工具。
- 模型目录仍优先读取宿主 LLM 服务。没有原生条目时，使用新版 `modelController.catalog()` 或旧版 `sessionController.modelCatalog()`。派生时在子会话记录通过派发权限检查的模型，避免分叉历史覆盖指定路由。
- `swarm` 工具仅在普通模型目录查询（`action:"models"` 且省略 `all` 或严格 `all:false`）时按调用参数标记为可并行；`all:true` 探测、`status`、频道、写操作及未知/畸形参数默认独占。`read_board` 保持并行，其余工具保持独占；老宿主静态 `executionMode` 回退仍为独占，不并行化 provider 内部循环。
- 以上为离线双版本模拟覆盖，不代表已在目标桌面安装或调用真实模型。

## 为什么不是「再写一个编排框架」

大多数多智能体方案把注意力花在拓扑上，真正吃掉预算的是**等待**：轮询留言、等待子任务、把上下文反复灌进每个成员。Swarm 用三个约束把它压掉：

1. **留言板是唯一事实源**：单调递增 `#seq`，增量读板 `read_board{since}`，不需要任何成员记住全局状态。
2. **门铃即调度**：只有帖子正文里出现 `@name` / `@组前缀` / `@#channel` / `@all` 才会唤醒对应成员；中间交接只 `@` 下一棒。
3. **排他结轮休眠**：`swarm_wait` 是排他屏障，先把前序发帖落盘，再检查 `seq > since`，没有新门铃就 `concludeTurn()` 立即结束轮次——休眠期间零 Token 消耗。

## 核心特性

| 能力 | 说明 |
| --- | --- |
| 共享留言板与频道 | `#main` 默认频道 + 按领域划分的 `#channel`；`board.jsonl` 追加写 + `state.json` 原子替换 + `writer.lock` 单写者互斥，半截尾行自愈；超长帖（默认 >12000 字符）自动原子落盘 `attachments/seq-<n>.md`，板面仅留安全摘要与路径指针防 Context DoS |
| 门铃路由与异常观测 | `@name`、`@组前缀`（展开 `prefix-1..k`）、`@#channel`（显式拒绝 `@#main`）、`@all`；正文代码块内的 `@` 不算门铃；`read_board{status:true}` 零成本暴露同伴乒乓连击（`ping_pong_streak`）与连续报错（`error_streak`），`monitor` 命中阈值自动向 `@coordinator` 告警 |
| 零轮询休眠 | `swarm_wait` 排他屏障 + `concludeTurn`；被唤醒时用 `agent.followup`（冷态先 `ctx.agents.resume`）精准唤醒 |
| 动态工具暴露 | 未建群时只暴露 `swarm`；建群后才暴露 `post_message` / `read_board` / `swarm_wait` |
| 右侧栏面板 | `dsh-resource://swarm/<sessionId>` 实时渲染 **留言流 / 成员花名册 / @mention 拓扑图**，长留言折叠，顶栏快捷入口与聊天内深链胶囊 |
| 隔离工作区 | `workspace: "inherit" \| "share"`，`share` 直接委托宿主 `ctx.worktrees.create`，由宿主在会话归档时回收 |
| 无损热切模型 | `swarm{action:"model"}` 在保留完整对话历史的前提下切换已配置且被允许派发的路由 |
| 纯原生为主 · 可选合规 ACP 主会话与队友 | 默认 100% 原生 DSH 子代理（`ctx.agents.create` / `resume`）；若宿主额外安装了可选扩展 `dsh-agy-acp`（软探测 `ctx.get('agyAcp')`），**主会话选 `agy-acp/<model>` 时无需敲 `/swarm` 也能直接拉起并统筹集群**（经独立隔离的协调员 Stdio MCP 桥），并可按需混派原生 DSH 队友与 `agy-acp/<model>`（兼容 `agy/<model>` 简写）外部 ACP 队友；未安装时零泄漏、零硬依赖 |
| 可视化模型派发权限 | 设置页勾选白名单 / 黑名单（`allowedModels` / `blockedModels`），Host 在工具入口硬拦截：被禁模型与「继承来的默认路由」都会被拒绝并给出明确错误，绝不静默降级；**开源默认两个列表都为空 = 完全放行** |


## 架构

```
                       ┌────────────────────────────────────────────┐
   用户 /swarm ───────▶ │  Coordinator 会话（主控）                   │
                       │  swarm / post_message / read_board /        │
                       │  swarm_wait 四工具按需暴露                  │
                       └───────────────┬────────────────────────────┘
                                       │ 门铃 @name
                 ┌─────────────────────┼─────────────────────┐
                 ▼                     ▼                     ▼
          ┌────────────┐        ┌────────────┐        ┌────────────┐
          │ Worker A   │        │ Worker B   │        │ monitor    │
          │ DSH 子会话 │        │ DSH 子会话 │        │ 巡检守护   │
          └─────┬──────┘        └─────┬──────┘        └─────┬──────┘
                │  post_message       │                     │
                ▼                     ▼                     ▼
        ╔═══════════════════════════════════════════════════════════╗
        ║  BoardStore：board.jsonl（#seq 单调）+ state.json（原子）  ║
        ╚═══════════════════════════════════════════════════════════╝
                ▲
                │ 快照 / 事件流（Typert dsh-swarm 服务）
        ┌───────┴────────┐
        │ 右侧栏面板      │
        │ Feed/Members/  │
        │ Graph          │
        └────────────────┘
```

## 快速开始

```bash
# 安装（宿主 @deepseek-ai/* 依赖由 DSH 提供，均为 optional peer）
npm install dsh-agy-swarm
```

在 DSH 会话里输入：

```
/swarm 把这批文件的类型注解补齐，并让 @reviewer 独立跑一遍单测
```

协调员会拉起成员并在右侧栏生成面板。之后你什么都不用做——同伴之间通过 `@` 直接交接，返工在集群内闭环，只有在**最终成果就绪**或**需要你拍板**时才会回头找你。

## 模型派发权限（可视化勾选）

默认**完全放行**：`allowedModels: []`、`blockedModels: []`，本仓库里没有任何具体模型名或私人偏好硬编码。

在 **设置 → 插件 → Swarm 协作集群 → 模型派发权限控制** 里：

- 卡片会异步拉取宿主已发现模型（`getSwarmModels`，零子进程启动），拉取失败也不影响其它设置，仍可手写规则；
- **黑名单模式（默认）**：每个模型一个「允许」勾选，取消勾选即加入 `blockedModels`，重新勾选即移出；
- **严格白名单模式**：打开开关会先落 `strictAllowlist: true`，再把当前勾选允许的模型全部写进 `allowedModels`，此后只有白名单内的模型能被派发；关掉即回退到 `strictAllowlist: false` + `allowedModels: []`；
- **空名单 = 全禁**：严格模式取消最后一个勾选（或移除最后一个白名单胶囊、或目录为空就开启）时，开关仍是开的、名单为空，此时**所有模型一律拒绝**——绝不会反转成放行；保存失败时开关回滚到已保存状态并提示错误；
- 手动输入支持直接加入禁用或允许列表；「恢复默认」同时清空两个数组。

拦截发生在所有入口：显式 `model`、**省略 `model` 继承协调员当前路由**、以及 `swarm{action:"model"}` 热切。匹配大小写不敏感，`provider/model` 与裸 `model` 名都参与判定。宿主模型目录里不存在的 provider 会按「未配置 provider」当场拒绝，绝不会把一个不存在的后端静默塞给子代理。详见 [配置](./docs/configuration.md#模型派发权限allowedmodels--blockedmodels)。

## 可选外部 ACP 主会话与队友（零耦合软探测 `dsh-agy-acp`）

从 `0.3.0` 起，本插件在保持纯原生 DSH 多智能体集群 100% 干净零回归的基础上，通过 `ctx.get('agyAcp')` 软探测可选扩展 `dsh-agy-acp`（并于 `0.4.0` 补齐 ACP 主会话协调员支持）：

- **未安装 `dsh-agy-acp` 时**：纯原生行为、协调员/Worker 提示词、`swarm{action:"models"}`、设置页均零泄漏、无假模型；若显式或继承请求 `agy-acp/<model>` / `agy/<model>` 会当场明确报错提示安装扩展，绝不落入原生 DSH Worker 导致缺少留言板工具死锁；
- **已安装 `dsh-agy-acp` 时**：
  - `swarm{action:"models"}` 默认零子进程通过 `peekModels()` 并入 `agy-acp/<id>` 条目（`all:true` 可调用 `listModels({ probe: true })` 并失败降级），同样受 `strictAllowlist` / `allowedModels` / `blockedModels` 约束；
  - `swarm{action:"add"}` 支持 `model: "agy-acp/<model>"`（兼容 `agy/<model>` 简写）、可选 `agy_mode?: "plan" | "accept-edits" | "auto" | "default"` 与 `wait_for?`（搭配 `wait: true`），遵循父会话 Plan / 只读沙盒权限夹逼（只收紧不提权）；成员名与已 `kill` 的墓碑记录碰撞时默认报错并给出建议替补名，显式传 `replaceKilled: true` 可把旧记录归档为 `<name>@killed-<ts>` 后复用 `<name>`（活跃成员仍严格禁止覆盖）；
  - **角色化零依赖 Stdio MCP 桥（`src/mcp-stdio-entry.js` → `src/mcp-bridge-server.js`）**：按成员角色严格分权，统一采用一次性 32B 随机 Bearer Token（SHA-256 + `timingSafeEqual`）、五重校验、服务端绑定成员身份，轮次结束后立即吊销并删除落盘凭据：
    - **ACP 队友（Worker）**：按成员派生隔离服务名 `dsh_swarm_bridge_<8hex>`，仅暴露 `read_board` / `post_message`（调用集群管理接口返回 `403`）；
    - **ACP 主会话协调员（Coordinator）**：通过 `ctx.agyAcp.registerChatTurnProvider` 按主会话派生 `dsh_swarm_coord_<8hex>`（`--role coordinator`），仅暴露 `swarm` / `read_board` / `post_message` / `swarm_wait` 四工具（仍严格遵循合规边界，不向 AGY 暴露其他 DSH 原生工具）。支持普通对话免 `/swarm` 直接拉起集群、`/swarm <任务>`、混派原生 DSH Worker 与 `agy-acp/*` 队友，以及主会话在原生模型与 `agy-acp/*` 间热切续接同一留言板；受跨引擎边界约束，ACP 协调员不支持 `fork: true`，并单调继承主会话 `planMode` / `sandboxMode` 权限（`/plan` 或 `read-only` 下禁止越权派发可写成员）；
  - 支持实时 `agyLive` 阶段、`agyUsage` 累计 Token 账单渲染，以及四种结局收敛（主动发帖 / 纯文本兜底归档（剥离同伴门铃、至多提醒 `@coordinator`）/ 空输出附脱敏 `deniedActions` / 失败取消不代发）。
  - `swarm{action:"model"}` 的外部 ACP 边界：只能在 `agy-acp/…` 之间无损热切，与 DSH 原生模型互切一律报错（需 `kill` 后重新 `add`）；**修改 `agy_mode` 时必须同时显式传现有的 ACP `model`**——原生协调员省略 `model` 会因解析不出目标模型而报错，ACP 主会话协调员省略 `model` 则会把目标静默换成协调员自己的模型；`working` 成员须等其进入休眠后再切，`killed` 成员须重建。

### 外部 ACP 成员恢复顺序

成员停止却未交付时，先查 `swarm{action:"status"}` 的 `members[]` 再决定动作。**`stopped` 不是完成证明**：它只说明本轮已经结束，不代表工作已完成。也不要在核实前重建成员或扩大权限。

| 现象 | 优先处理 |
| --- | --- |
| 审查员写报告被拒 | 留在 `plan`，发结论与定位；长报告交给派单指定的可写成员整理，审查员核对后署结论。不要为了写报告放开写权限 |
| 作者能改文件，不能跑命令 | 保留作者与上下文，把命令、工作目录、预期结果转交具备终端能力的成员或协调员代跑；不为单次测试切换 `auto` 或扩大权限 |
| 停止且没有新帖 | 查 `members[]` 的 `state`、`last_error`（仅非空时出现）、`last_post_seq`、`activation_count`、上下文重置提示与实际产物。失败或取消不会代发残缺回复；**未发帖（`postCount === 0`）且空输出**会停在 `stopped` 并写入 `last_error`（成员被拒后仍发帖或自动归档时该字段会被清空，故须同时核对帖子与产物）。确认未重复执行后再续接 |
| 同一 ACP 成员确需改职责 | 仅对非 `working`、非 `killed` 成员生效：`swarm{action:"model"}` 在 `agy-acp/…` 之间热切，**务必同时显式传现有 ACP `model` 与新 `agy_mode`**，否则目标模型会被误解析；若 `last_error` 非空，即使模型未变也会尝试自动续跑一轮，且若投递异常模型/模式已落盘不回滚，操作前先核对状态 |
| 必须重建 | 先核实未交接产物与文件所有权。`kill` 不等于释放名字：仅当在线工具定义声明 `replaceKilled` 时才可显式归档已终止记录并同名重建（不要使用未入 schema 的别名），否则换名；不得覆盖活跃成员 |

## 诚实边界

| 项目 | 事实 |
| --- | --- |
| 测试依赖 | 离线单测**不启动真实模型推理、不访问网络**，**纯 Node 即可运行**（宿主 `@deepseek-ai/*` 存在时自动复用，缺失时 `runtime.js` 回退到内置 Standard Schema）。不是「零磁盘依赖」：会创建临时文件 |
| 频道隔离 | `#channel` 只是注意力路由，**不是权限或保密边界**：任何成员都可能被 `@#频道` 拉进讨论 |
| 内循环轮次 | 自治内循环**不设轮次上限**：返工在留言板内闭环，直到实测全绿才唤醒协调员。这是刻意选择，代价是可能长时间占用会话 |
| 模型派发权限默认值 | 两个列表默认空 = 完全放行。开源版**不预置任何模型白名单或禁令**；限制完全是你自己在设置页勾出来的 |
| 设置页兼容 | 升级前安装在旧 patch entry（`local-dsh-swarm`）下的用户：设置页按宿主 `whileServed` 实际服务的命名空间选择表单，新旧任一存在即可正常读写；两者都不存在则不显示设置页 |
| 平台 | 只依赖 Node 标准库与 DSH 宿主服务；Windows / macOS / Linux 同一套代码，无任何盘符硬编码 |

## 目录结构

```
index.js                  Host Cordis 插件：Config、主入口与五个条件工具、Typert 服务、成员生命周期
client.js                 Desktop 右侧栏面板 / 顶栏按钮 / 工具卡片渲染 / 设置页
runtime.js                宿主 @deepseek-ai/schemastery 惰性加载（缺省回退零依赖 Schema）
src/protocol.js           前后端共享快照协议与 Typert 描述符
src/board-store.js        留言板存储引擎、门铃路由、权限状态机
src/prompts.js            协调员技能 / Worker 简报 / 巡检技能正文
src/redaction.js          凭据、Token、个人主目录路径脱敏
src/mcp-bridge-server.js  可选外部 ACP 角色化 Loopback HTTP 留言板桥（一次性 Bearer Token + 五重校验）
src/mcp-stdio-entry.js    零依赖 Stdio MCP Server 入口（Worker 仅暴露 read_board / post_message；Coordinator 暴露四工具）
docs/                     配置、参考、开发与变更日志
```

## 测试

```bash
npm run check                                   # 全量 node --check
npm test                                        # 全部四个离线套件
npm run test:sandbox                            # 不派生子进程
npm run test:spawn                              # 仅运行子进程集成测试
npm run test:ci                                 # 同一套件的 CI 版，不带 --test-isolation
npm pack --dry-run --json                       # 打包清单预演
```

Windows 沙盒环境跑 `node --test` 必须带 `--test-isolation=none`（子进程命名管道在受限令牌下会 `spawn EPERM`）；Linux / macOS 反而不能带（Node 22.13 之前不认该参数，会以 `exit code 9` 失败），CI 因此统一走 `npm run test:ci`。

## 许可

[MIT](./LICENSE) © 2026 higekibaka
