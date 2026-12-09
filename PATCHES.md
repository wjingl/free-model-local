# 变更审计 —— 相对上游的差异

基线：`Ebony-Vinyl/dsh-our-free-model`（上游 2.8.0 之 Fish-under-sea fork，其 `packages/standalone`
独立本地服务 + 渠道包被整体内嵌为 `core/`）。Apache/MIT 各文件在 `core/LICENSE`、
`core/vendor/channel-pack/{LICENSE,NOTICE.md}` 保留原文与署名。

## 核心原则

- **只走自有账号**：TRAE / CodeBuddy（WorkBuddy 国内版）/ MiniMax / OpenCode 四渠道。
- **无作者侧中央服务**：EAC（协付渠道）、公告 feed、插件自更新、magpie 引擎、DSH 宿主判定全部移除。
- **零新依赖**：运行体只使用 Node 内置模块 + 上游预打包的渠道业务包。

## 补丁清单

### 1. `core/packages/standalone/channels/worker.mjs`
- 顶部新增私有渠道白名单 `PRIVATE_CHANNELS = {trae, codebuddy, minimax, opencode}`；
  `ctx.llm.registerAdapter` 被改为按白名单过滤 —— 其余渠道的适配器仍存在于业务包内，
  但不再注册、不进模型目录、不被调度。
- `apply(ctx, { disableOpencode: true })` → `false`：启用 OpenCode 渠道（上游默认禁用）。

### 2. `core/packages/standalone/service.mjs`
- 删除 `createStandaloneEac` 挂载、`sealedCredential` 注入与 `eac.dispose()`；
  capability 里 `eac: false`（health / management 两处）。
- 产品名 `our-free-model-standalone` → `free-model-local`。
- `resolveStandaloneDataDir` 默认改为 `<产品根>/data`（可被 `OFM_HOME` / `--data-dir` 覆盖）。

### 3. `core/packages/standalone/cli.mjs`
- 重写为产品级入口：默认数据目录 = 产品根 `data/`；帮助文本描述私有化行为与固定白名单。

### 4. 删除的文件
- `core/packages/standalone/eac.mjs`（EAC 授权/密封通道）
- `core/packages/standalone/desktop-update.mjs` 及前端对应源（桌面壳自更新）
- `core/vendor/channel-pack/pack.js`、`qoder-auth-wasm.wasm`（仅独立服务构建需要，未删企业声明文件）

### 5. 未动（沿用上游）
- 每日自动签到（utc+8、启动延迟 30 秒、可在渠道页关闭）
- 账号池轮换、限流解禁、余额选号（BuddyBalanceSelector）、积分锁定与账本
- `/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages`（Bearer forwardKey 鉴权）
- 网页控制台（概览/渠道/模型/用量/设置/路由六页，未重建 UI —— web/ 预构建产物直接复用）
- 匿名免费车道与 Kilo 免费池（公共网关，非作者服务；不可用时保留缓存）
- combo 路由组（模型优先级调度链）

## 新增（本产品层）

| 文件 | 作用 |
| --- | --- |
| `start.cmd` | Windows 一键启动 |
| `package.json` | 产品元数据与脚本 |
| `tools/sync-opencode.mjs` | 假接口 → OpenCode `opencode.json`（只增不改，自动备份原配置） |
| `tools/install-dsh.mjs` | DSH 包安装（免 pnpm：package.json 字段 + node_modules junction） |
| `tools/smoke-dsh-adapter.mjs` | 不开 DSH 的协议翻译冒烟测试 |
| `tools/smoke-dsh-plugin.mjs` | 用 stub ctx 跑插件全链路（进程内拉起 → 整理 → 降链 → 卸载回收） |
| `tools/probe-lane.mjs` | 匿名车道直连试探 |
| `packages/dsh-free-model-local/` | DSH 半身插件（见下） |

## DSH 插件（packages/dsh-free-model-local）—— 生命周期与整理器

插件是**服务生命周期的所有者**，而非挂在手动服务上的协议翻译层：

- **进程内拉起**：`apply()` 时动态 `import` `core/packages/standalone/service.mjs` 并
  `startStandalone({ dataDir, port, logger })`，服务随 DSH 启动、随 DSH 退出（effect 收尾
  调 `close()`）。数据目录被占（`service.lock` 活进程）则清陈旧锁后重试；确实共联则转
  HTTP remote 模式，只做客户端。进程级单实例由 `Symbol.for('free-model-local.boot')` 守护。
- **零配置**：密钥与端口自动从 `data/settings.json` 读取（`forwardKey` / `standalonePort`），
  用户无需在任何客户端配 API 地址。
- **整理器（curator）**：`/v1/models` 的原始行只取渠道前缀行（trae/codebuddy/minimax/opencode），
  剥 `-free`/`-auto`/`-preview` 等后缀按归一化名聚合为一个整理条目，链序跟
  `data/curator.json` 的 `channelPriority`（默认 trae→codebuddy→minimax→opencode）；
  匿名/Kilo 公共车道原样保留不聚合；`pools`/`hidden` 支持手工组合与隐藏。
- **总代理（0.3.0）**：选择器默认只出「本地免费总代理」（free-proxy）一个条目，
  链路 = 设置页 `links`（尊重给定顺序）或自动聚合；`proxyOnly:false` 恢复列出全部整理条目，
  `showLanes` 额外显示公共车道。
- **正式插件形态（0.3.0 / 0.3.1）**：`Config`（schemastery schema）→ DSH 设置界面投影本插件的
  配置表单；client 半身（`exports["./client"]`，`window.__ModuleLoader__.load` 封装）往插件
  管理器的 `plugins.row.config` slot（key = `dsh-free-model-local#free-model-local`）注入
  详情页面板：服务状态 / 总代理链路 / 打开管理控制台，以及经 `props.form`（configForms：
  `state.value` 读、`mutate(ops, revision)` 写）落盘的配置编辑器；数据面经
  `ctx.provide('freeModelLocal')` + `typert.register` 远程调用 `status()`。
  两个关键宿主判据（0.3.1 修复）：① junction/link 安装下 node 按真实路径解析裸导入，
  profile 的 `@deepseek-ai/schemastery` 不可达 —— 已 vendor 进本包（MIT，3.18.5 + cosmokit）；
  ② 宿主 settings 服务只投影 `.volatile()` 字段（`volatileForm`），无 volatile 字段的
  schema 不生成表单、命名空间不被 serve。以上均通过宿主自身 CLI
  （`dsh --dump-config-schema`）对真实 profile 端到端验证 entry `status: "schema"`。
- **链式降级**：候选链语义与上游 `runCombo` 对齐 —— 25 秒静默即换路（`awaitOrSilence`）、
  提交门 = 首个 text/tool-call 增量（思考增量不算）、提交前失败冷却 15 分钟后同调用内
  试下一链、全败以 `finish(kind: error, code: QUOTA_CHAIN_EXHAUSTED)` 收尾。

内核契约要点（照上游 `dsh-our-free-model` 摸出的校验面实现）：
- `inject: ['llm']`；`registerAdapter(['free-model-local'], adapter)`；注册返回值兼容
  可调用注销器与带 `replace/dispose` 的声明对象两种形状；
- `providerRetryPolicy()` 退避字段扁平置顶（内核不认嵌套 backoff）；
- stream() 逐帧翻译 OpenAI SSE（text/reasoning/tool-call 三类块 + usage + finish），
  可选字段用条件展开省略键（lossless-JSON 快照拒绝 undefined）；
- `resolveModel` 永远给 `context.contextWindow`（未知模型兜底 131072）；
- 目录 5 分钟自动刷新，刷新后 `emitAdaptersUpdated()` + `registration.replace()` 重声明。
- 服务发现：`FREE_MODEL_LOCAL_DATA` 环境变量 > config.dataDir > 本包上两级 `data/`。


## v1.13.0 硬化：本机门 422 无感自愈 + 重载跨进程自证（2026-11-11）

### 1. 「四个渠道全部 422」的真实原因（不是额度）

线上现象：同一轮对话里 `trae/deepseek-v4.1-flash`、`lobsterai/deepseek-v4-flash`、
`trae/DeepSeek-V4-Flash`、`raccoon/sn-deepseek-v4-1-flash-1017` 全部返回

```
HTTP 422（billion-context refused this request locally: the bili proxy did not co…）
```

证据链（`~/.local/state/billion-context/bili.log`）：

- `oversized request refused locally instead of direct send — core text est ~4,195,100 tok
  (3,679,912 tok optimistic floor; 14,719,646 B / 4 × 1.14) exceeds the 1,000,000 tok window`
  —— 20:12:09–20:13:21 共 106 条，4–5 条一组、组间隔 230–300ms（= 我们 4 条候选各一次）。
- 同时段 takeover gate：`refused … currentInitiator() threw (cannot get required service
  "agents" in inactive context)`，refusals 累计 330→340。
- 全文 **0 条 429 / 0 条 quota**；`data/scheduler-memory.json` 的 `channelQuotaGates` 为空；
  978 次转发 0 次指向免费渠道域名。
- 反向验证：事件后直接 `testModel` 打这四个模型，全部 ok（1468 / 755 / 1620 / 1902 ms）。

结论：请求在离开本机之前就被 billion-context 的本地门拒绝（上下文 ~419 万 token 超过它
1,000,000 token 的兜底窗口，且当轮 llm/stream 没有 sessionId 归属、代理不可用），
四条候选**一次都没到上游**。插件把同一条本地拒绝当成四条「上游报错」逐条重编码，
并把渠道一个个押进冷却，最后让用户重发 —— 这才是「要求重发」的机械来源。

### 2. 修了什么

| 位置 | 改动 |
| --- | --- |
| `classifyLinkFailure()` | 新增 `kind:'oversize'`（超窗）与 `kind:'local-gate'`（本地门/代理/归属），`cooldownMs:0` |
| `describeLinkError()`（新导出） | 用 `x-bili-gate` 响应头兜底：头里含 oversize → 超窗，否则本地门。文案改版/空正文也不会误判 |
| `noteFailure()` / `noteStrike()` | `cooldownMs<=0` 只记 failureNotes，不设冷却、不押 channelQuotaGates、不计连续失败（旧版 13 秒内把 53 个候选判 model-dead 6h） |
| `translateOnce()` | 错误对象补 `status` 与 `gate`（`x-bili-gate`） |
| `compact.js` | 新增 `estimateTextTokens()`（UTF-8 字节 / 4 × 1.14，与 ACP 本地门同口径）、`planMessageFold()`（切线只落 user 边界，不切断 tool_call/tool_result）、`renderFoldTranscript()` |
| `prepareRequest()` | 发请求前量体；超预算把中段折成一条摘要（先试前 2 条候选做非流式摘要，失败用确定性提纲兜底），按首/末折叠消息缓存 |
| `run()` | 外层恢复轮（最多 1 轮）：被本地门挡回 → 退避 1.2s、用 45% 预算再折一次、重跑候选；不再输出「可以直接重发」 |
| `maybeCompact()` | ACP 在场时不再完全不测：仍然量体，超 `min(window, 900k) × 0.9` 记 `acp-gate-near` 并告警 |
| `refreshAll()` | `hmr.reconcileProfile([])`（原来把 running 当 requiredIds 传，语义错误） |
| 启动自证 | 新实例写回 `bootId/bootedAt/bootedBuild`；`writeReloadRecord` 读盘合并且不许旧实例收尾覆盖（`prev.at > next.at` 直接丢弃，同轮保留自证字段） |
| `plugins.reloadStatus` | `installed = asked && rebooted && bootedBuild === disk`，新增 `boot:{id,at,build,matchesDisk}` |

### 3. 测试

`node tools/smoke-dsh-plugin.mjs`（含新增用例）：

- 「本机门分类」：三条真实 422 文案 → local-gate / oversize，`cooldownMs === 0`；
  `describeLinkError` 在 body 为空时靠 header 仍能分类。
- 「请求级折叠」：`estimateTextTokens` 与 ACP 同口径；`planMessageFold` 切线落在 user；
  预算足够时不折。
- 「本机门豁免」：门类失败不写 cooldowns、不押 channelQuotaGates、连续两次不升级；
  真 quota 仍照常冷却（反证）。
- 「本机门自愈（端到端）」：临时 HTTP 服务器先回 422 + `x-bili-gate`，随后正常出流 →
  2 次请求内成功、文案不含「重发」、每次请求体都带折叠说明且体积单调下降。
- 「ACP 让路」：ACP 在场时仍量体，`compact.services.route === 'acp'`、`lastReason === 'acp-gate-near'`。

### 4. 已知限制（本轮未做，如实记录）

1. 单条超大消息折不动（`messages.length < 6` 直接跳过；找不到 user 边界时 `no-user-boundary`）。
2. `contextGateWall()` 的 900,000 是硬编码，未来应改成读 ACP 配置。
3. 四条候选都被 `skipReason` 跳过时不会进入恢复轮。
4. ACP 在场且代理健康时，插件仍不主动压缩（只量体 + 告警），压缩归 ACP；代理不健康时
   目前只靠"被挡回后折叠"这一条路。
5. 折叠便签用 `role:'user'` 紧跟已有 user 消息，个别严格上游可能 400。
6. `core/` 与 standalone 网关未审计，网关侧没有请求日志。

## v1.13.2 收尾：不再把「重发」交回用户 + 日志轮转 + 诊断口径统一（2026-11-11）

### 1. 兜底文案彻底去掉「再发一次」

v1.13.0 只让**自愈成功**的路径不提重发；这次连**自愈用尽**的路径也改掉。

| 位置 | 旧文案 | 新行为 |
| --- | --- | --- |
| `index.js` gateSeen 收尾（本地门 / 超窗两遍重试都失败） | 「请检查本地代理…或把这段对话另开一个新会话继续 —— 不要重发同一条消息」 | 只报事实：这一轮没过本机上下文门（不是渠道额度用完）、已自动折叠到约 N token 并原地重试过一次、下一轮会自动再压一档。冒烟 `tools/smoke-dsh-plugin.mjs` 断言正文不含「重发」，所以措辞刻意绕开这两字 |
| `index.js` 空链兜底（目录一条候选都解不出） | 「稍等几秒直接重发即可」 | 先 `for (const waitMs of [800, 1600, 3200])` 自己重取三次目录（免费池冷启动常见 1–3 秒窗口），仍为空才报「已经自动重取了三次目录…下一轮会自动重新解析，不需要手动再发一次」 |

理由：把「能否继续」交回用户，等于把插件该做的事变成用户的活。凡是插件自己能重试的，
就在这一轮里重试完再说。

### 2. `data/scheduler.log` 按大小轮转

`core/packages/standalone/scheduler.mjs`：`log.maxBytes`（默认 4 MiB，下限 64 KiB）—
超过就 `rename` 成 `scheduler.log.1`（只留一代）再继续追加；rename 失败也继续写。
之前这个文件已涨到 1.12 MB 且只增不减。

实测（预置 200 KiB 日志 + `{log:{maxBytes:65536}}` 启动）：`scheduler.log.1=204801`、
新 `scheduler.log` 只含本轮 4 行（330 B）。

轮转发生在 `log()` 里，所以对**已经在跑的**调度器进程不生效 —— 需要一次
「概览 → 重启本地服务」（或重启 DSH）；重启后写第一行日志时就会把当时的 1.1 MB 挪成 .1。

`data/stats.json`（约 620 KiB）不需要轮转：`recordUsage` 的延迟样本本就是 400 条环形缓冲
（`core/src/store.js`），日桶由 `pruneDays(state, 120)` 裁剪。

### 3. 上报窗口只剩一个口径

`status.compact.reportedWindow` / `reportedWindowPrompt` 现在与 `status.settings.reportedWindow`
同源（都读 `resolveProxyWindow(...)` 的结果），并新增 `compact.wall`（本机门硬墙 900000）。
以前两处会读到 0 与 200000 两个不同分母，设置页与诊断对不上。实测 22:2x：
`settings.reportedWindow=200000`、`compact.reportedWindow=200000`、`wall=900000`。
注意 `status.compact.reportedWindow` 必须写 `adapter.contextGateWall()`（实例方法），
裸调 `contextGateWall()` 会 ReferenceError。

### 4. 版本

`package.json` 与 `catalog/dsh-plugin.json` 同步 bump 到 **1.13.2**（此前 catalog 落后在 1.12.0，
两处版本号不一致会让宿主清单与设置页显示的版本对不上）。四套冒烟全绿，
`status.version` 实读 1.13.2。

## v1.13.3 取证修正：ACP「压缩归我」的 422 不是渠道坏了（2026-11-12）

### 背景：一次误导性的「全渠道已坏」判罚

2026-11-12 08:13:24，`scheduler-memory.json` 里 6 条候选
（nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free、kilo-auto/free、
cohere/north-mini-code:free、openrouter/free、dots-studio/dots-3-note-preview:free、
stealth/glyph-cluster）被同时按「模型不可用（连续失败已达上限）」压了 6 小时。

### 根因

它们的失败文案是：

```
HTTP 422（dsh native compaction call refused by billion-context: bili owns
compression on this lane (#1729, cf. #1772/#1206). A landed dsh compaction
checkpoint durably shadows the raw conversation history, which destroys the
proxy's compression substrate. …）
```

这是 billion-context（ACP）对「DSH 原生压缩调用」的**第二代拒绝**：不是代理没起来（那
是 v1.13.0 已识别的 `billion-context refused this request locally`），而是它明确表示
「压缩归我」，于是把整个原生压缩请求 422 掉。文案里既没有 `refused this request
locally`、也没有 `x-bili-gate` 响应头兜底，被 `classifyLinkFailure` 接住后落进了
默认 `error` 档（cooldownMs 15min）——连续两次后 `noteStrike` 把整批按 model-dead
压 6 小时。这条本地拒绝与任何渠道无关：换任何候选重发同一份 body 结果完全一样。

### 修了什么

- `index.js` `classifyLinkFailure()` 在 quota 规则之前插一条新规则，匹配
  `native compaction call refused by billion-context` / `bili owns compression
  on this lane` / `dsh compaction checkpoint durably shadows` → `cooldownMs:0`。
  本地门拒绝本来就不该冷却候选、不该押渠道封印、不该计连续失败，v1.13.0 为旧文案
  已实现了这条路径；新文案现在也被同一条路径承接。
  （v1.13.4 复核后把它从 `local-gate` 独立成 `acp-compaction`：见下一节。）
- `tools/smoke-dsh-plugin.mjs` 新增 3 条断言覆盖该文案（整句 / 截断变体都认，
  cooldownMs === 0）。

### 取证与修复后实测

- poc 脚本复现：这条 422 文案新分类返回 `{kind:'local-gate', cooldownMs:0}`。
- 线上 `scheduling.clearCooldowns` 一次清掉被误判的 53 条冷却（含这 6 条 + 另外
  47 条历史上同样被误判的），`cooling` 归 0、`leadLink` 复位。
- 之后 `plugins.reload` 触发热重载：新构建
  `index.js:1794455693189.4253:230249` 已经装上、`boot.matchesDisk:true`、
  `stale:false`，四个曾失败模型（trae/deepseek-v4.1-flash、lobsterai/deepseek-v4-flash、
  trae/DeepSeek-V4-Flash、raccoon/sn-deepseek-v4-1-flash-1017）实测全部 ~1–2s 直接
  回 "OK" —— 再次证明：当时「这四个渠道全 422」是**本地门/归属压缩拒绝**，不是额度
  耗尽，也不是渠道坏了。

### 版本

`package.json` 与 `catalog/dsh-plugin.json` 同步 bump 到 **1.13.3**。
冒烟 `tools/smoke-dsh-plugin.mjs` 全绿（含新增 3 条 ACP 压缩拒绝断言），
`node --check` 通过，`plugins.reload` 后 `build.loaded === build.disk`。

## v1.13.4 复核：ACP 归属压缩拒绝从 `local-gate` 独立成 `acp-compaction`（2026-11-12）

### 为什么要再拆一次

v1.13.3 把它并进 `local-gate`，治好了「一条本地拒绝压死 6 条候选 6 小时」这个最痛的症状，
但合并带来一个副作用：`local-gate` 的语义是「请求太大 / 代理没起来，压小再发有救」，
而这条拒绝**与请求体大小无关** —— billion-context 是用 `DSH_COMPACTION_INSTRUCTION_PREFIX`
认出「这是一次原生压缩调用」才拒的。压小同一轮只会原样再撞一次，白烧一次上下文重编码，
收尾文案还会说成「没能通过本机上下文门」，与事实不符。

### 改了什么

- `classifyLinkFailure()` 该规则的 `kind` 由 `'local-gate'` 改为 `'acp-compaction'`，
  `cooldownMs` 仍为 0（不冷却、不封印、不计 strike），label 改为
  「ACP 接管压缩（原生压缩调用被拒，与渠道无关）」。
- `run()` 失败分支：`verdict.kind === 'acp-compaction'` 时只记 `gateSeen = 'acp-compaction'`，
  **不置 `gateBlocked`** —— 恢复轮（折叠 → 原轮重发）不再为它触发，因为那次重发注定再撞。
- 收尾文案新增专用分支：点明这是原生压缩调用被归属规则挡下、与渠道额度无关、对话完整、
  不需要重发，也不再谎称「已折叠到 N token 再试过一次」。

### 验证

- `tools/smoke-dsh-plugin.mjs`：3 条 ACP 断言从 `local-gate` 改判 `acp-compaction`，
  另加 3 条（label 含「与渠道无关」、明确 `!== 'local-gate'`、只带中间半句也认），全绿。
- `node --check packages/dsh-free-model-local/index.js` 通过；四套冒烟（plugin / client /
  session-queue / prompt-history）全绿。
- 版本 `package.json` 与 `catalog/dsh-plugin.json` 同步 bump 到 **1.13.4**。

## v1.13.5 主动压缩：设置页按钮 + /compact + 候选窗口可见（2026-11-12）

### 为什么要手动入口

v1.13.1 的三档水位（70% 找机会 / 90% 必须压）解决的是「别撞墙」，但它只在**请求发生时**判定；
而免费池的麻烦是「下一轮会落到哪条候选、那条候选的窗口多大」事先不可知：
同一条链上可能同时挂着 32k、128k、1M。用户刚粘进长日志、或刚从 1M 渠道切到 32k 免费车道时，
需要的是**当场**把请求压下来，而不是等它 422 一次再重试。

最要紧的一点：ACP（billion-context）接管 profile 后，`bili-compaction-gate` 会在 `internal/config`
阶段把 `dsh-compaction-basic` / `dsh-command-compact` 整行 `disabled: true`，
`ctx.get('compaction')` 为 `undefined` —— 原生 `/compact` 根本不存在。
此时本插件唯一还能主动施加的压缩是**请求级折叠**（`prepareRequest` 折请求体、不动宿主历史）。
所以手动入口必须走这一层，而不是去调一个已经被拆掉的命令。

### 改了什么

- 适配器新增两个状态：`forceFoldOnce`（排队标记，`{ratio, at, source}`）与
  `manualFold`（最近一次手动折叠的真实账目 `{at, before, after, note}`，绝不虚报「已压」）。
- `contextFoldBudget(links, {aggressive, ratio})` 的比例不再写死 `aggressive ? 0.45 : 0.9`，
  改为可传入并夹到 0.1–0.9，返回值多带 `ratio`。
  （v1.14.4 起这个函数的**分母**也跟 `contextWindowMode` 走、与上报窗口同源，见文末 v1.14.4 小节。）
- `prepareRequest(..., {manual})`：`manual` 绕过水位判定与 90 秒节流、
  `level` 记为 `forced`、`policyReason` 记为 `manual`；失败原因（请求级折叠被关 / 消息太少 /
  找不到安全切线 / 中段太短 / 本来就在目标内）逐条写进 `manualFold.note`。
- **手动目标修正**：早期实现直接拿 `窗口 × 比例` 当目标（20 万 × 0.45 = 9 万，而当前只有 5.7 万），
  `planMessageFold` 判 `under-budget`，用户点按钮界面回「已排队」却什么都没发生。
  现在取 `min(窗口 × 比例, 当前体量 × 50%)`，地板 24000，任何体量点下去都会真压。
- `run()` 在下一次真实请求发出前消费 `forceFoldOnce`（只消费一次；恢复轮仍走 `aggressive`）。
- 数据面新增 `compact.now`（`{ratio?, source?}`）：排队并返回
  `{queued, ratio, owner, window, prompt, budget, note, status}`；
  `owner` 由 `ctx.get('biliBasicCompactionPolicy')` 判定，ACP 在场时为 `billion-context`。
- `buildStatus().compact` 新增 `candidates`（`{prompt, headCandidates, rows:[{index,id,window,lead,fits}]}`）
  与 `manual`。
- 新增 `/compact` 命令：`ctx.inject(['commands'])`，**先探测 `ctx.get('compaction')`**，
  官方 `dsh-command-compact` 在场就跳过注册（宿主同名 register 会抛错，抢名字会把原生命令弄坏）；
  参数空 = 0.45，`30` 与 `0.3` 等价，`>1` 按百分数除 100，夹 0.1–0.9。
- 设置页：数字输入（0.1–0.9）+「立即压缩」+「查询结果」+ 回显行；
  「候选窗口」区块列出链上前 8 条（标 ← 领路 / ⚠ 装不下本轮 prompt），
  并在有候选装不下时给出「点立即压缩比等它失败再重试省一趟」的结论；
  另加「最近一次手动压缩」行（时间、before → after、省下多少、note）。

### 验证

- `tools/smoke-dsh-plugin.mjs` 新增三组用例并全绿：
  ① 手动折叠绕过水位（同体量下自动判 `below-watermark` 不动、`manual` 真折；
  `level=forced`、`policyReason=manual`、`foldStats.forced` 递增；消息太少时 note 如实报「没有可折叠的中段」）；
  ② `/compact` 命令注册与参数解析（空→0.45、`30`→0.3、`0.6`→0.6、`99`→0.9、`source=command`）；
  ③ `compact.now` 数据面（ratio 夹到 0.9、`owner=dsh`；注入 gate 后 `owner=billion-context` 且 note 含 ACP）。
- 四套冒烟（plugin / client / session-queue / prompt-history）全绿；`node --check` 五个入口通过。
- 版本 `package.json` 与 `catalog/dsh-plugin.json` 同步 bump 到 **1.13.5**。

## v1.13.7 收尾：手动压缩端到端验收 + 重载自证的两个真 bug（覆盖顺序、证据清零）（2026-11-12）

### 手动压缩真的压了（实测链，不是推断）

用户在会话里点「立即压缩」后，下一回合由 `prepareRequest` 消费 `forceFoldOnce`：

```
status.compact.manual = { at: 1794467398740, before: 2284334, after: 98195,
  note: "已折叠 2679 条历史：2284334 → 98195 token（摘要），下一轮请求生效" }
status.compact.fold   = { triggered: false, before: 120173, after: 120173,
  level: "ok", ratio: 0.3004, policyReason: "below-watermark", ... }
status.compact.promptTokens = 86421
```

也就是说：手动那一刀把 2,284,334 token 的历史压到 98,195（省 2,186,139），
随后这一轮的自动判定按水位正常报 `below-watermark` 不再动 —— 两层不打架。
`manual` 之前一直是 `{at:0,before:0,after:0,note:""}`，是因为它只有在**真实请求**发出前才会写回；
排完队必须真的发一句话才看得到账目，这一点写进 README 免得下次又以为是坏的。

### 候选窗口的来历 + 点击链路都进了冒烟

`tools/smoke-client.mjs` 补齐三件事（此前只验渲染、不验行为）：

- 断言设置页列出「候选窗口」「上报窗口取前 4 条里最小的一条」「← 领路」「⚠ 装不下本轮 prompt」
  「换路落到它就会先 422」——分母为什么是这个数，界面上要有答案。
- 断言「压到硬墙的 / 立即压缩 / 查询结果」与账目行「2,284,334 → 98,195（省 2,186,139）」。
- **真的点一次**：假 fetch 记录 `compact.now` 的入参，断言 `ratio=0.45`、`source=settings`，
  并把后端返回拼成屏上文案（「目标 90,000 token」「上报窗口 200,000」「45%」
  「ACP 接管下这是唯一能主动压的一层」「下一个回合」）；再点「查询结果」时用后端返回的
  `manual.note` 验证「压不动」也如实上屏（「这一轮本来就在目标之内…没有可压的」）。
- 为此给两个按钮补了 `title`（「立即压缩」/「查询结果」），冒烟才能像用户那样按名字找到它们。

### 重载自证补上 `asked=false` 这一档

`refreshAll()` 写 `reload-status.json` 时，原先只写 `buildLoaded/buildDisk`，
`bootedAt/bootedBuild/bootId` 留空，要等新实例启动才补。于是「磁盘没变、本轮无需换构建」
（`asked=false`）的情形下，磁盘记录里没有启动指纹，`previous.rebooted` 恒为假，
界面上就只剩一句「宿主文件没有变化」。现在发起时就把**发起方自己的**启动指纹写进去：

- `asked=false` → 发起方就是最终状态，记录立刻自洽（`installed=false`、`ghost=false`、`adopted=true`）。
- `asked=true` → 旧构建指纹先落盘，但 `rebooted`（`bootedAt >= at-2s`）为假、
  `installed` 还要求 `bootedBuild === 磁盘构建`，所以不会被误判成「装上了」。

### 但覆盖顺序错了：收尾那条记录会把新实例的自证盖回去

上面那句「新实例起来后用同一 `at` 覆盖成新值」是错的 —— 实测连续两次重载都判成 `ghost:true`：

```
boot   {"id":"17788-1794469245016-qdcxx4","build":"index.js:…:244737","matchesDisk":true}
prev   {"at":1794469244094,"bootedAt":1794469060674,"asked":true,"rebooted":false,
        "installed":false,"ghost":true,
        "bootedBuild":"index.js:…:244497","buildDisk":"index.js:…:244737"}
status {"build":{"loaded":"…:244737","disk":"…:244737","stale":false}}   ← 新代码其实在跑
```

`boot.matchesDisk` 为真、`build.stale` 为假，说明新构建**确实**装上了；但记录里的
`bootedBuild` 停在**上一轮**的 `…:244497`。三方都在写同一个 `reload-status.json`：

| 写者 | 内容 | at |
| --- | --- | --- |
| 发起方（旧实例） | at + 旧 `bootedBuild` | 发起时刻 |
| 新实例（启动自证） | 自己的 `bootedAt/bootedBuild` | 继承发起方的 at |
| 旧实例收尾（then/catch） | at + **旧实例**的启动指纹 | 可能更大 |

收尾那条 `at` 反而更大，于是它带着旧指纹把新实例的自证盖掉 → `rebooted` 恒假 → 永远 `ghost`。
判据只能是「谁的 `bootedAt` 更晚」，与 `at` 的先后无关。现在 `writeReloadRecord` 无条件保留
`bootedAt` 较大的那份启动自证（原先只在 `prevAt === nextAt` 时才比，正是漏掉了这一档）：

```
PROOF {"installed":true,"ghost":false,
       "bootedBuild":"…779.351:244901","disk":"…779.351:244901","matchesDisk":true}
```

### 折叠账本跨重载：别让一次「全局刷新」把证据清零

`foldStats`（累计折叠次数 / 省下 token）与 `manualFold`（最近一次手动压缩的账目）原先只在内存里。
全局刷新会**重启本插件**，于是刚做完的手动压缩一刷新就归零，用户看到的是「按钮没生效」。

现在两者随 `scheduler-memory.json` 一起落盘（`foldStats` / `manualFold` 两个字段），
`restoreSchedulerMemory` 里按原样装回，每次折叠成功后 `this.touch()` 触发 1.5 秒防抖写盘。
冒烟里加了断言：写 7 次折叠 / 省 123456 token 后必须读到同样的值，且 `status.compact` 如实投影。

实测（改完代码 → 点重载 → 新实例读回）：

```
BEFORE {"stale":true, "folds":4, "saved":8905492}
AFTER  {"stale":false,"folds":4, "saved":8905492}   ← 账本跨重启保留
```

### 活宿主实测：改一行宿主代码后点重载，确实换上了

```
BEFORE build {"loaded":"index.js:1794466791686.149:242328",
              "disk":"index.js:1794468001462.3503:242937","stale":true}
RELOAD  {"scheduled":true,"rebuilt":0,"checked":100,"build":{... "stale":true}}
AFTER   status.build {"loaded":"index.js:1794468001462.3503:242937",
              "disk":"index.js:1794468001462.3503:242937","stale":false}
PREV    {"asked":true,"rebooted":true,"installed":true,"ghost":false,"adopted":true,
         "bootedBuild":"index.js:1794468001462.3503:242937", "bootId":"17788-1794468150841-a9sudc"}
```

`clientRebuilt` 是 0 —— 这一轮只改了宿主 `index.js`，客户端 bundle rev 本来就没变；
HMR 每 500ms 轮询，保存后往往已经先行换新。`installed:true` + `boot{\.build}.matchesDisk:true`
才是「新代码真的在跑」的证据，`clientRebuilt:0` 不是失败。

### 链首四条候选的真实可用性（逐条 testModel，不再只看 fits）

```
trae/deepseek-v4.1-flash            ok  10043ms
lobsterai/deepseek-v4-flash          ok    449ms
trae/DeepSeek-V4-Flash               ok   2287ms
raccoon/sn-deepseek-v4-1-flash-1017  ok   1594ms
```

四条全部真回，说明此前的 422 确实与渠道无关（是 ACP 归属压缩的本地拒绝），
v1.13.4 把它们从 `local-gate` 里单列成 `acp-compaction`（`cooldownMs: 0`，不封印、不计 strike）是对的。

### 验证

- 四套冒烟全绿：plugin（含「手动折叠 / `/compact` / `compact.now`」三组，另加折叠账本落盘、
  重载记录「更新的启动自证不许被收尾写入盖掉」与反向覆盖两条断言）、client（新增点击链路与候选窗口断言）、
  session-queue、prompt-history。
- `node --check` 五个入口通过；数据面 `status` 实读 `version=1.13.7`。
- 版本 `package.json` 与 `catalog/dsh-plugin.json` 同步 bump 到 **1.13.7**。

## v1.13.8 模型优先路由：主排序轴从渠道改成模型（2026-11-12）

### 需求

「应当优先是模型尝试，而不是渠道重试：按模型优先级，优先级高的模型烧干了以后才去用优先级低的模型。
主顺序是模型而不是渠道。」

### 改了什么

- `orderAutoRows()` 重写成模型优先：候选先按**模型**分桶，桶按模型优先级排序，桶内（同一个模型的
  多个渠道）才按 `channelPriority` → 可用性 → TTFT → id。渠道顺序不再能把弱模型抬到强模型前面。
- 新增模型身份归一 `modelKeyOf()`：第一个 `/` 之后的模型名 → 小写 → 去 `-free` / `-auto` /
  `-preview` 等后缀 → 连续 `-` 收敛 → 去首尾 `-`；与整理组 `groupKeyOf()` 同一套，
  认不出模型身份的裸 id 返回 `undefined`。
- 模型优先级来源可配置，依次为：`data/curator.json` 的 `modelPriority` → 设置项「模型优先级」
  （`Config.modelPriority`）→ `data/chain.json` 手写链里的模型先后（按首次出现去重）→ 目录里的出现顺序。
  留空 = 自动推导，用户不需要额外配置。
- `classifyLinkFailure()` 把「额度」拆成三档：`balance`（余额 / 积分不足 → 渠道级封印）、
  `quota`（额度用尽 → **模型级**封印）、`throttle`（429 / too many requests → 只冷却这一条候选）。
  `noteFailure()` 按档位分别写 `channelQuotaGates` / `modelQuotaGates`；`skipReason()` 新增
  「模型额度已用尽」；两类封印都跟着 `scheduler-memory.json` 落盘，并在「清空本地冷却」时一起清。
- 不动的部分：手写链 `data/chain.json` 的顺序仍是用户的最高意图；整理组内部仍按渠道优先级；
  严格优先级仍然让候选在冷却结束后回到原位。

### 验证

- `node tools\smoke-dsh-plugin.mjs` → exit 0，47 行 ✓（新增「模型优先」「额度封印分层」两组断言，
  改写原「渠道级额度封印」与「自动链顺序」两处旧断言并注明原因）。
- 行为探针：弱模型 + 高优渠道排在强模型 + 低优渠道之后；同一模型的两个渠道由 `channelPriority`
  定序且相邻；`modelKeyOf('trae/glm-4.6-free') === 'glm-4.6'`、`modelKeyOf('kilo-auto/free') === undefined`。

## v1.14.0 上报窗口跟运行时候选序走 + 上下文显示如实（2026-11-12）

### 需求

「加一个 /compact 命令，并确保上下文显示是正确的，尤其是使用免费额度的时候，
有时候因为渠道不同上下文容量不一样，要做到随时应对情况。」

### 改了什么

- `updateProxyWindow()`（`packages/dsh-free-model-local/index.js`）：按**这一轮真实的候选序**
  （`chainFor` 重排 + 粘性领路之后的顺序）重算上报给宿主的 `contextWindow`。
  触发点：每次真实请求（`run()`）、领路候选变化（`noteSuccess()`）、目录刷新（`installProxyRow()`）、
  点「立即压缩」与敲 `/compact`（两者都先重算再读窗口）。
  只改 `contextWindow` 这一个字段；`row.links`（链解析的来源 = 配置序）**不动**。
  没有运行时序时宁可保持原值，也不用 fallback 覆盖 —— 覆盖会把已知窗口降级成 131072。
- `status.compact` 新增 `activeCandidateId` / `activeWindow` / `reportedWindowStale` /
  `reportedWindowAt` / `reportedWindowSource`；`status.compact.candidates` 改成**运行时序**，
  并补 `order` / `windowKnown` / `total` / `source` / `configured`。
  `settings.reportedWindow` 与 `compact.reportedWindow` 仍指宿主实际在用的那个数（不换口径）。
  `candidates.source` 说明摆的是 `runtime`（这一轮真实的候选序）还是 `configured`（配置序）；
  `candidates.promptKnown` 与 `rows[].fitsKnown` 标出「比得了比不了」；
  `rows[].fits` 是三态：prompt 或窗口任一未知时给 `null`，不拿 `false` 冒充「装不下」。
- 客户端（`packages/dsh-free-model-local/client/index.js`）：
  - 仪表与候选表只在**两个数都在场**时才说「装得下 / 装不下」，缺一个写「未知（需比较）」；
  - 候选表按 `order` 渲染，标出「★ 本轮用的」，超出上限时如实写截断条数；
  - 目标比例存进 `localStorage`（键 `free-model-local:compactTarget`），跨刷新保留；
  - 状态轮询 5 秒一次、可见性感知、单实例，卸载时释放，不再叠加。
- `/compact` 的比例解析：`/compact 0` 从「当成没写目标 → 45%」改成「压到最狠 → 夹到 0.1」；
  空参数仍是 45%，`30` / `0.3` / `%45` / `99` 的语义不变。

### 验证

- `node --check packages\dsh-free-model-local\index.js` 与 `client\index.js` → 通过。
- `node tools\smoke-dsh-plugin.mjs` → exit 0，新增两组断言：
  「✓ G1 窗口真值：上报窗口跟运行时候选序走，配置序 links 不被改写」与
  「✓ G1 status 投影：候选 N 条、本轮 …、窗口 …、过期标记 …」。
- `node tools\smoke-client.mjs` → exit 0（「上下文显示：装不下不谎称装得下、候选表列全、
  状态轮询不叠加、压缩比例跨刷新保留」）。

### 已知限制

- 上报给宿主的窗口仍然只有一个数（链首几条里最小的那个），比链上某些候选小是设计如此：
  宿主拿它当分母，宁可保守也不让上游 422。逐候选的真实窗口只在设置页的候选表里可见。
## v1.14.1 三层优先级补全：登录即签到 + 额度轮流（不再每轮换号）+ 模型优先级可配（2026-11-14）

### 需求

（原文）「确保每次登录都能正确签到，且按照模型内的渠道顺序优先调用……确保确实签到成功，
有可能当日第一顺序渠道烧干了，第二天签到后又有积分了，但是却使用的不是第一渠道而是依旧后续的。
此外的，确保每个渠道内的多账号都能用上而不是只用一个，这里是三层的优先级层次。」
随后更正（原文）：「不是账号平摊，而是额度轮流，为了保证缓存命中。」

三层分别是：**① 模型顺序 → ② 模型内渠道顺序 → ③ 渠道内账号顺序**。

### 改了什么

**① 登录成功即签到（checkin.afterLogin）**

- 新增数据面方法 checkin.afterLogin（packages/dsh-free-model-local/index.js）：
  入参 provider → claimAllChannels(signal, { only: provider }) → balanceAccounts(force:true)
  → refreshSchedulingIntel(force:true) → installProxyRow() → notify() → readCheckin()；
  返回值把签到结果与账号顺位一起给浮层。
- claimAllChannels() 加 { only } 选项：登录后**只补签刚接入的那个渠道**，不会把 10 个渠道全打一遍。
- 客户端 LoginOverlay 的 finish() 改成异步两段：先 onDone（关闭浮层、刷新账号/额度/签到），
  再 host.checkinAfterLogin(provider)；浮层显示「已签到 · 领取 N 个账号 · 到账 +X · 解除 N 条额度封印」。
- 新增 unsealAfterCheckin({ only })：签到**真有到账**（gainedSum > 0）时清掉该渠道的
  channelQuotaGates 并重置 accountLimitsAt，让「昨天烧干、今天签到到账」的第一顺位
  **立刻回到链首**，而不是继续被额度封印压着用后面的渠道。模型级封印（modelQuotaGates）故意不清：
  模型额度是上游按模型的账，签到到账不代表模型恢复。

**② 渠道内账号：从「按今日用量平摊」改成「额度轮流」**

- planAccountOrder() 重写：**在用的账号（当前顺位第一）只要还有额度就钉在首位**；
  它见底/限流后才让位，顶上来的按**余额降序**选；usedToday 降级为同档平手的次要 tie-break。
- 理由（用户原话「为了保证缓存命中」）：每换一次账号 = 换一套上游凭据，上游前缀缓存随之归零，
  长会话一次几万 token 要重新编码。旧的「谁今天用得少谁先上」等于每轮抓阄，摊开了额度但烧掉了缓存。
- balanceAccounts() 的注释、日志、note、Config.autoBalanceAccounts 描述与设置页开关文案
  统一改成「额度轮流（前一个见底再换下一个）」。**键名 autoBalanceAccounts 保留**，老配置不需要迁移。
- 三层优先级的顺序没变：orderAutoRows() 仍是模型分桶 → 模型优先级 → 桶内 channelPriority
  → 可用性；pinLead() 的严格优先级仍让链首在冷却结束/额度恢复后立刻回位。

**③ 模型优先级（第一层）可配**

- buildStatus().settings 补 modelPriority 投影；设置页新增「模型优先级」输入框
  （逗号分隔，留空 = 读 data/curator.json 的 modelPriority → 再退到 data/chain.json 手写链顺序）。
  这一层比渠道优先级更靠上：强模型烧干后才会去用弱模型。

### 验证

- 插件冒烟：node tools/smoke-dsh-plugin.mjs → exit 0，「全部通过 ✅」。
  新增/改写的断言：planAccountOrder 领号见底才让位、在用账号有额度必须钉首位、
  余额未知夹在「有额度」与「0」之间、单账号与空数组不抛错。
- 三层优先级真值：orderAutoRows 模型分桶 + 渠道定序断言、modelKeyOf 归一断言、
  checkin.get/set/run 数据面断言均通过。
- 组件冒烟：node tools/smoke-client.mjs → 「全部组件冒烟通过」。新增两条行为断言：
  登录浮层打完 checkin.afterLogin 后如实回显领取/到账/解封（失败不谎称领到）；
  设置页真的点一次「保存配置」，断言 modelPriority 被按逗号切成数组写进 patch 层并带 revision CAS。
- 活宿主（http://127.0.0.1:56908）自证：POST plugins.reload 后 status.build.stale=false，
  settings.modelPriority 已投影，链上 54 条按 trae/deepseek-v4.1-flash 领路。

### 已知限制

- 「额度轮流」不改变服务端取号逻辑，只维护账号顺序；某个账号的余额查询持续失败时，
  它会被当作「未知」排在已知有额度的账号之后（宁试不废），可能因此长期排在后面。
- usedToday 仍要读一次账本（只在余额打平时用作 tie-break），账本读不到时按空表处理，不臆造。
## v1.14.2 开机全渠道自动签到：拆掉「空跑记完成」的根因（2026-11-14）

### 需求

（原文）「确保每日自动签到足够每日自动登录 dsh 时候就会自动全部所有渠道所有账号签到完成。」

意思是：每天打开 DSH，全渠道、全账号的签到在开机时就已经自动完成，不需要手动点。

### 根因

两处叠加，导致「开机那天所有渠道一个分都没签到」：

1. **timers 清理器写错（关键）**：ctx.effect 的回调在注册那一刻就执行本体，stopped 从启动起就是 true。于是 every() 的 tick 每轮结束看到 stopped 都不再排下一轮——目录刷新、签到巡检、提前压缩全都只跑了第一次；开机签到也因为 checkinCatchup 的 if (stopped) return 直接跳过。清理逻辑必须写在返回的 disposer 里。

2. **空跑被记成「今日已完成」**：固定 20 秒后就跑首趟，冷启动时本地服务还没把账号读出来，这一趟「问了 0 个渠道」照样写标记；判据只认 failed/inactive，于是被当完成，之后一整天 30 分钟一次全都 return，一分没领。

### 改了什么

**timers 生命周期（修复根因）**：ctx.effect(() => () => { stopped = true … }) 清理器改成回调返回的函数，注册时不执行本体。冒烟测试新加断言直接盯这个契约。

**开机即签到：等 bootstrap 完成再跑，按覆盖度决定收工**：删掉固定 20 秒首趟，改成 bootstrap() 真正完成后立刻补签，every 30 分钟常规巡检保留。

- 新增纯函数 checkinVerdict()（packages/dsh-free-model-local/index.js）：收工 = 每个有账号的渠道都问过 + 无失败 + 无待开通 + expected 非 0。expected 为 0 是「没开工」不是「收工」。

- 预期名单 = 有启用账号的渠道 + 读账号失败的渠道（account.list 一失败 accounts 就是空数组，不列进来这一趟没问它也进不了 missed，会误报收工）。

- claimAllChannels() 返回 { coverage: { expected, asked, missed }, complete }；每日标记（data/checkin-tail.json）记下 coverage。

- 收工重试策略：只有「漏问」才值得开机后几分钟内密集重补（90s → 5min → 15min），那是冷启动竞态；待开通/失败交给 30 分钟巡检跟进，避免每趟全打一遍的空转。

- 手动 checkin.run 也写标记（带 coverage），免得看门狗半小时后又全打一遍。

**老标记兼容**：升级当天已有的 checkin-tail.json 没有 coverage。不能默认它问全了（那正是被修的 bug 留下的记录），当作「未验证」补跑一趟拿到真覆盖度再判断。

### 验证

- 插件冒烟：node tools/smoke-dsh-plugin.mjs → exit 0，新增/改写断言：checkinVerdict（漏问必点名 / 空读不算完成 / 失败与待开通不认）、timers disposer 契约、老标记无 coverage 不认 / 跨日重跑。

- 活宿主自证：改完后 POST refresh → reload-status.json 里 bootedBuild 翻转、bootedAt 更新；checkin-tail.json 出现 coverage: { expected: 10, asked: 10, missed: [] }。

## v1.14.3 签到补漏改成逐渠道记账：不再为一个失败渠道全量重打（2026-11-17）

### 问题

v1.14.2 的收工判据（failed === 0 && inactive === 0 && missed === 0）是**全局**计数。实测账号池里
天然存在两类当天不可能归零的项：

- lobsterai-1280d6f8 上游 slot/余额双失败（活动槽位查询失败），要等它自己恢复；
- qoder / qodercn 共 3 个「待开通」，要用户去官方客户端点一次才开通。

结果这 4 项把当天已经签成的 6 个渠道一起拖着：checkinWatchdog 每 30 分钟把 10 个渠道全量
claimAll 一遍，一天 48 趟 × 10 渠道，纯烧上游额度，而结论一个都不会变。

### 改了什么

**逐渠道记账**（packages/dsh-free-model-local/index.js）：

- 新增纯函数 checkinVerdictRows(channels) → { open, settled }：open = 有 failed / 有 inactive /
  本轮压根没问到（空跑）的渠道；settled = 今天已有结论的渠道，记下
  { text, claimed, alreadyClaimed, unsupported, accounts, noInterface }。
- 新增纯函数 checkinChannelNeedsRetry(prior, liveAccounts)：默认跳过已收工渠道，但两种情况必须重打
  —— ① 收工后又接入新账号（启用数涨了，否则新号整天不签）；② 上一趟只报「无签到接口」
  （noInterface，零真结论；实测服务端漏报过 qodercn，不能一次不支持记一辈子）。
- claimAllChannels 增加 { skipDone } 入参：跳过的渠道以 carriedOver 行留在结果里（界面 10 个渠道
  今天的结论都还在），但**不并进本趟 counts**——counts/headline 是「本次这一趟」的口径，把上午的
  6 个「已领」重加一遍会谎报成本次成果。
- checkinVerdict 增加 carried 入参：carried 计入「已问过」，否则补漏趟只重打 3 个渠道时 coverage 会把
  另外 7 个误报成漏问，判据永远收不了工。
- 收工判据换成 coverage 问全 + verdictState.open 为空；标记（data/checkin-tail.json）新增 verdict 段。
- 老标记没有 verdict 段 → 不认，补跑一趟只为拿回真判定（与 v1.14.2 处理无 coverage 的方式一致）。
- verdictState 必须限定 attemptedToday：昨天收工的记账拿到今天来跳过 = 整天不签到。
- 前后余额快照按「本趟真正打的渠道」scope（一次 usage.badge = 一次上游请求），两边用同一个
  creditScope，范围不一致会漏掉「涨了但没量到」。scope 显式传空数组 = 这趟一个都不打，返回空表
  而不是回退全量扫描。
- exhausted 日志带上「还差：渠道名」，只写「试了 8 趟」用户不知道该动哪个账号。

**顺手修掉一个真 bug**：row 上新增了 accounts 字段后，for (const key of Object.keys(row))
counts[key] += row[key] 会写进 counts.accounts，随后 counts.claims 计算出现 NaN。改成显式键名列表。

### 验证

- node --check packages/dsh-free-model-local/index.js → 0
- node tools/smoke-dsh-plugin.mjs → exit 0，全部通过。新增断言：
  checkinVerdictRows（待重打只含失败/待开通/空跑；已领完与无接口收工；记账留下 accounts 与
  noInterface）、checkinChannelNeedsRetry（账号数没变跳过 / 涨了重打 / noInterface 重问 / 无记账照打）、
  carried 不算漏问、carriedOver 行必须被调用方过滤（否则本趟零结论会被误判待重打）、
  每日标记新增「无逐渠道 verdict 不认 / 还有待重打不认」两例。

**活宿主自证（2026-11-17）**：本机 webServer 端口随宿主启动变化，本次 GUI 回环 = 127.0.0.1:52037（旧文档写的 51500 已无监听）。

- POST `refresh` → 轮询 `plugins.reloadStatus`：`boot.matchesDisk=true`、`build.stale=false`、
  `previous.installed=true`、`ghost=false`，装载构建 `index.js:1794880266899.4583:308428` —— 新代码真的进了活宿主。
- 升级前 `data/checkin-tail.json` 没有 verdict 段，第一趟按设计全量补跑，只为拿回逐渠道判定；跑完变成
  `coverage:{expected:10,asked:10,missed:[]}` + `verdict.open:[lobsterai, qoder, qodercn]`、`settled` 7 个渠道 ——
  下一趟就只重打这 3 个，7 个已收工的走 carriedOver（counts 记 0，不谎报本次成果）。
- qodercn 这一趟报「待开通 2 个」，而上一趟是「+100积分、1 个未开启、非今日轮次」——逐渠道记账把两种
  口径分开留存，界面上今天的结论仍然逐条可见。
- 读签到结果用 `checkin.get`（没有 `checkin.status` 这个方法；未知 method 会返回空 channels，容易被误读成「没数据」）。

**逐渠道记账的实测账单（第 4 趟，2026-11-17 10:27，升级后第二趟巡检）**——这一趟是「carried-only」的第一手证据：

```
counts { claimed:1, alreadyClaimed:2, inactive:2, failed:1, unsupported:3 }
verdict.open   [lobsterai, qoder, qodercn]
verdict.settled 7 个：trae/minimax/loomy/zcode(已领) + opencode/cline/raccoon(noInterface)
coverage { expected:10, asked:10, missed:[] }
```

- **跳过确实发生了**：已收工的 trae(3)、minimax(3)、loomy(1)、zcode(1) 共 8 个「已领」账号没有进 counts
  （counts.alreadyClaimed 只有 2，全部来自 lobsterai）；若照旧全量重打，这里会是 10。
- **noInterface 的重问策略也在跑**：opencode/cline/raccoon 三个「无签到接口」渠道被重新问了一遍，
  counts.unsupported=3 就是这么来的——它们不算收工（noInterface 是零真结论，不能一次不支持记一辈子）。
- **重问真的换回了分**：上一趟 qodercn 报「待开通 2 个」，这一趟报「领取 1 个 · 待开通 1 个」，
  headline「本次领取 1 个账号（+100 积分）」——正是 checkinChannelNeedsRetry 存在的原因。
- 记账读回时 provenance 是 normalizeCheckinVerdict 在**读**的时候补的（文件里只存 { open, settled }），
  所以 checkin-tail.json 里看不到 provenance 字段是正常的，不代表判定失效。

## v1.14.4 设置页里写的值终于生效（volatile 解包）+ 折叠水位跟窗口取法同口径（2026-12-04）

### 需求

（原文）「卸载用不上的插件能直接省 token……不用的直接卸。contextWindowMode 从 head 改成 lead：
现在插件上报窗口是 131072，因为 head 档取了链首 4 条的最小值……这会把插件自己的折叠水位（0.7/0.9）
压得过低。改 lead 后跟当前领路走。」

按字面改配置之后，status 里 `maxChain` 还是 12、`contextWindowMode` 还是 `head`，
全局刷新也不动 —— 于是往下挖，挖出两个「配置写了但没人读」的静默失效。

### 根因

**1. Config 的 27 个字段全是 `.volatile()`，apply 拿到的是引用对象**

全字段声明 volatile 是必要的：宿主 settings 服务只投影 volatile 字段，否则设置页没有表单。
但 schemastery 的 `Schema.resolve` 对带 `meta.volatile` 的 schema 走
`return [createVolatile(value), adapted]`，而 cordis 的 `_runner.execute` 把
`resolveConfig()` 的结果直接当 `config` 传给 `apply()`。于是投影块里的直读全部落空：

- `Number(config.maxChain)` → `NaN` → 恒回默认 12；
- `String(config.contextWindowMode)` → `'[object Object]'` → 白名单不中 → 恒 `'head'`；
- `Array.isArray(config.links)` → `false` → links 恒 `[]`（所以链路一直来自 `data/chain.json`）；
- `typeof config.dataDir === 'string'` → `'object'` → dataDir 恒走默认；
- `Number.isInteger(config.port)` → `false` → 端口恒走 `data/settings.json`。

**2. 宿主对纯 volatile 变更不重建 fiber**

`cordis-plugin-loader` 的 `Entry.update` 里 `equalExceptVolatile()` 把 volatile 字段一律视为相等
（`if (schema?.meta?.volatile) return true`），`volatileOnly` 成立时只做
`fiber.rawConfig = options.config` + `_commitVolatile()` 然后 `return` —— **fiber 不重建、apply 不重跑**，
只把新值写进旧引用的内部并发一个 `loader/volatile-update` 事件。
插件既不监听这个事件、也没有解包代码，所以「改 patch → 全局刷新 → 值还是旧的」，
看起来像配置写错，其实是没人读。

**3. 折叠水位与上报窗口是两套口径**

`contextFoldBudget()` 早期只看 `links.slice(0, 4)` 的窗口最小值，与 `contextWindowMode` 无关。
本机链首第 2 条 `lobsterai/deepseek-v4-flash` 是 131072，于是上报窗口按 `lead` 变成 1M 之后，
**插件自己的折叠水位还停在 131k**（wall 131072、常规预算 117964），而手动压缩又按 lead 窗口算 ——
三个数互相打架，用户说的「折叠水位被压低」这一点在改完 `lead` 之后依然成立。

### 改了什么

**volatile 解包（packages/dsh-free-model-local/index.js）**

- 新增三个导出纯函数：`volatileValue(value)`（`{get()}` 引用 → 真值，其它原样返回）、
  `plainConfig(config)`、`proxyConfigFrom(config)`（整套投影，冒烟可直接断言）。
- apply 里的投影块换成 `const proxyConfig = proxyConfigFrom(config)`，
  `adapter.proxy = { ...proxyConfig, compactCnt: 0, compactLastAt: 0, compactSteps: 0 }`。
- `resolveDataDir` 的 `dataDir`、apply 里的 `channelPriority`、`bootService` 的 `port`
  三处调用点先过 `volatileValue()`（`resolveDataDir` 本身保持纯函数签名，只改读取处）。
- 新增 `ctx.on('loader/volatile-update', …)`：重新 `proxyConfigFrom` → `Object.assign(adapter.proxy, …)`
  → `installProxyRow()` → `notify()`，设置页改值不必重启宿主。
- **`.volatile()` 一个都没去掉**：去掉会丢设置页表单，冒烟里也有断言盯着这条契约。

**折叠水位与上报窗口同源（index.js:1906 `contextFoldBudget`）**

- 候选序：入参 `links` 为空时退 `runtimeProxyLinks`、再退 `lastProxyLinks`（与 status 的运行时序一致）。
- 取法：`contextWindowMode` 为 `head` 时取前 `headCandidates`（默认 4，夹 1–16）条，其余取全链，
  再交给同一个 `resolveProxyWindow`；候选窗口先查 `rawById`、为 0 再退 `curatedById`
  （组合行 / 池行只在前者里出现，只查 `rawById` 会让本地门自愈用例退回兜底分母）。
- **刻意不传 `needTokens`**：折叠要按最严分母算，传了反而会在 prompt 已经超窗时不肯折。
- 返回值补 `mode` / `candidates`；`status.compact` 新增 `foldWindow` / `foldBudget` / `foldMode`
  （用运行时序算，不是配置序）。

**profile patch 里的 links 显式留空（C:/Users/wjl/.dsh/profiles/desktop/cordis.patch.yml）**

解包修好后 `proxy.links` 从恒 `[]` 变成真的 45 条，而 `installProxyRow` 的规则是
「显式 links 非空就不读 `data/chain.json`」。那份清单是几周前抄的：45 条里 26 条当前目录里已经
没有（cline 全系、lobsterai 的 kimi/glm-5.3/deepseek-flash、minimax/MiniMax-M3 等），
生效后链从 45 条塌到 38 条，且 `cline/*` 的 `contextWindow` 是 0 —— `lead` 档落到它们会报兜底窗口。
所以改成 `links: []` 并写明原因：**链路真相继续由 `data/chain.json` 提供**，
patch 只负责 `contextWindowMode: lead` 与 `maxChain: 48`。

### 验证

- `node --check packages/dsh-free-model-local/index.js` → 0。
- `node tools/smoke-dsh-plugin.mjs` → exit 0，新增两组断言：
  - `✓ volatile 解包：patch 里的 maxChain / contextWindowMode / links / dataDir 真的到达适配器`
    —— 先反证 `Config({maxChain:48, contextWindowMode:'lead'})` 解析出来的 `typeof` 是 object、
    `Number()` 是 NaN、`String()` 是 `[object Object]`，再断言 `volatileValue` / `plainConfig` /
    `proxyConfigFrom` 都还原成真值，越界值（`maxChain:999` → 64、`contextWindowMode:'nope'` → head）照夹。
  - `✓ G2 折叠水位：head 档不变、lead 档跟领路、激进比例仍夹 0.1–0.9 且有 24k 地板`
    —— `head` + `headCandidates:2` 仍是 131072；`lead` + 领路 1M → window 1_000_000 / wall 900_000 /
    budget 810000；领路换成 131k → window 131_072；`aggressive` 默认 0.45、`ratio:0.2` → 180000、
    `ratio:5` → 810000、`ratio:0.001` → 90000（先夹 0.1 下限）、领路 131k + `ratio:0.1` → 24000 地板。
- `tools/smoke-client.mjs` / `tools/smoke-session-queue.mjs` → exit 0。
- 活宿主自证（POST `/api/free-model-local` `{"method":"plugins.reload"}`）：
  `build.loaded === build.disk`、`stale:false`；
  `settings.maxChain` 12 → 48、`contextWindowMode` `head` → `lead`、
  `settings.reportedWindow` 131072 → 1000000、`chain.total` 保持 45（`policy:'file'`）、
  `compact.foldWindow` 1000000、`compact.foldBudget` 810000、`compact.foldMode:'lead'`。
- 目录刷新瞬间会短暂出现 `total:0 / reportedWindow:0 / foldWindow:128000`（fallback 分母），
  约 16 秒后稳定 —— 诊断时别把中间态当回归。

### 已知限制

- `compactHeadCandidates` 不在 Config schema 里、投影块也不写 → `head` 档的「前几条」恒为默认 4。
  当前 profile 用 `lead`，不受影响；要用可配的前 N 条需要新增字段（会动设置页表单，未做）。
- 设置页改值后 `loader/volatile-update` 只重投影 + 重算代理行，**不会**重启本地服务，
  所以 `port` / `dataDir` 这类只在 apply 时读一次的项仍然要重载才生效。

## 公开仓库前的移除项：Gemini OAuth 客户端（2026-12-09）

- `core/vendor/channel-pack/src/gemini-oauth.ts` 原本把 Cloud Code 的 Google OAuth client id/secret
  写死成 `GEMINI_DEFAULT_CLIENT_ID` / `GEMINI_DEFAULT_CLIENT_SECRET` 两个常量，打包产物
  `core/packages/standalone/channels/business.mjs` 里也是同样的两个字面量。
- 公开推送时 GitHub push protection 报 GH013：`Google OAuth Client ID` 与 `Google OAuth Client Secret`
  两处命中，直接拒绝 `refs/heads/main`。
- 处理：两个常量置空（源码与打包产物同步），`geminiClientId()` / `geminiClientSecret()` 在 env 与常量
  都为空时抛出可读错误，说明该设 `CMDC_PAK_GOOGLE_CLIENT_ID` / `CMDC_PAK_GOOGLE_CLIENT_SECRET`，
  以及回调地址必须是 `http://localhost:<port>/oauth-callback`。授权流程其余部分未改。
- 影响面：只有 Gemini 渠道需要自带 client；其它十二个渠道不受影响。本机 `data/channel-credentials.json`
  里没有任何 gemini 账号，所以本机现网行为不变。

## 合规与致谢

- `core/` 内所有上游代码保持 MIT 许可与 NOTICE；本项目不改变其授权承诺。
- 上游「渠道不可用时如实报错、不伪造额度、不发布密钥」等设计原则被完整保留。
- 上游 `core/vendor/channel-pack/src/gemini-oauth.ts` 内置过一份 Google OAuth 客户端凭据
  （Cloud Code 的 client id/secret）。公开仓库版本已移除：GitHub push protection 会把它当作泄露的
  OAuth Secret 直接拒绝推送，且分发他人的 client 本身不合适。Gemini 渠道改为自带凭据，
  用 `CMDC_PAK_GOOGLE_CLIENT_ID` / `CMDC_PAK_GOOGLE_CLIENT_SECRET` 环境变量提供；
  未配置时该渠道在发起授权的那一刻报出「缺什么」，不静默失败，也不影响其它渠道。
- 与原项目的积分池/EAC 中央网关没有任何连接 —— token 全部来自你自己账号的每日额度。
