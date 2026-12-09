# 免费 API 插件审计：能力、调度、断点，与「额度到底烧没烧」

审计对象：`packages/dsh-free-model-local`（index.js / compact.js / client/index.js）与 `packages/dsh-session-queue`。
审计方式：只读。全部结论来自源码与我们自己的运行数据；外部行为以 `~/.local/state/billion-context/bili.log` 的真实日志为准。

| 项 | 值 |
|---|---|
| 审计时间 | 2026-11-11 20:4x–21:0x（Asia/Shanghai） |
| index.js 快照 | 3937 行 / 218 KB / mtime 2026-11-11T12:50:57Z（本次审计期间 Lead 仍在改同一文件） |
| compact.js 快照 | 291 行（原 194 行，新增请求级折叠层） |
| client/index.js | 2236 行 |
| session-queue | index.js 331 行 / client/index.js 892 行 |
| bili.log | 4,002,178 B / 21,675 行（持续增长） |
| 运行数据 | `data/scheduler-memory.json`、`data/availability.json`、`data/reload-status.json`、`data/catalog.json`、`data/chain.json` |

> 行号说明：本文件所有引用都写成 `文件:行号`（函数名），因为 index.js 正在被并行修改，单看行号会漂。
> 行号对不上的时候，请按「函数名」在文件里检索同一处代码。—— 只要函数名还在，结论就还在。

---

## 0. 先给结论

1. **能力是齐的。** 目录同步、候选链、冷却/额度门、多候选容错、断流续写、窗口上报、两层压缩、设置页 RPC、模型测试、余额重排、服务自愈、重载自证 —— 12 件事都有实现，不是半成品（§2 逐条）。
2. **容错的前提被打破了。** 整套容错假设「失败是上游给的」。2026-11-11 20:12:09–20:13:21 的 106 次失败，全部由 billion-context 在**出站 fetch 之前**本地 422 拒绝（`x-bili-gate`），请求体从未离开本机。旧版 `classifyLinkFailure` 没有这一类，把它记成「上游报错」→ 15 分钟冷却 → 连撞两次升 `model-dead` 6 小时。53 条候选被同一根因判死（§4、§5）。
3. **免费渠道没有烧干。** 4 个（实际 4–5 个）候选一个都没到上游：bili.log 的 978 次 `forward POST` 里 732 次指向 `127.0.0.1:18900`、263 次指向 `api.deepseek.com`，**0 次**指向任何免费渠道域名；整份日志 **0 条** 429/quota 文本；`data/scheduler-memory.json` 的 `channelQuotaGates` 是**空**的；53 条冷却的 message 全部是同一句本地拒绝文案（§5）。
4. **修了一半（当前快照）。** 新增 `oversize` / `local-gate` 分类且冷却 0（`index.js:589`）、门类失败不再计 strike（`index.js:913`）、「被门挡回 → 压小 → 重发同一轮」（`index.js:1624-1635` / `1835`）、请求级折叠（`index.js:1493`）、重载传 `[]` 并写 `bootId` 自证（`index.js:3419`）。
5. **还差的（本文件 §6 的 A 系列）：** 900k 硬墙不可配（`index.js:1431`）、分类仍靠中文/英文文案正则（`index.js:597`/`603`，`x-bili-gate` 头抓了却没用）、单条超大消息无解（`index.js:1500`）、`maybeCompact` 只要 ACP 服务在就无条件让位（`index.js:2820`）、历史冷却会被读回并继续压制调度（`index.js`–`scheduler-memory` 恢复段）。

---

## 1. 运行时形状：一次请求到底经过谁

```
  DSH 内核 (llm service)
    │  按 provider 选 adapter；provider = 'free-model-local'
    ▼
  index.js  Adapter.run(options)                        ← 宿主进程内，纯 JS
    │  resolve → chainFor → skipReason → prepareRequest(折叠)
    ▼
  fetch POST http://127.0.0.1:18900/v1/chat/completions  ← 关键：这一步被 ACP 全局 patch 拦
    │        ├─ ACP 放行且超窗 → 本地 422（x-bili-gate），请求体不出本机
    │        ├─ ACP 无归属但够小 → DIRECT（不压缩）直发
    │        └─ ACP 有归属 → 折叠/压缩后 forward POST → 18900（bili.log 记 510KiB 一例）
    ▼
  独立服务（startStandalone，18900）
    │  渠道账号/签到/余额/调度（data/scheduler.config.json，discovery/health 各 10 分钟）
    ▼
  各免费渠道（trae / lobsterai / raccoon / …）→ 上游模型
    │  出站**没有**出现在 bili.log（见 §4.6）
    ▼
  SSE 回到 adapter → committed 判定 → yield 给会话
```

三个进程/边界要分清，后面 70% 的困惑都来自混淆它们：

| 边界 | 谁在里面 | 我们能控制什么 |
|---|---|---|
| 宿主进程（Electron） | 插件 index.js、client bundle、ACP 的 fetch 补丁 | 全部插件代码；ACP 只读 |
| 独立服务 18900 | `core/packages/standalone`，渠道与账号的账本、签到、余额 | 只能通过 `data/` 与 `/api/management/*` 间接影响 |
| 渠道上游 | trae/lobsterai/raccoon/… 的免费额度 | 不能控制，只能分类失败 |

服务拉起有四种形态（`index.js:222` `bootService`，`:180` `spawnService`）：

1. `attached`：18900 已经健康且有 `forwardKey` → 挂接（`:232`）；
2. `local`：动态 import `core/packages/standalone/service.mjs` 在本进程内 `startStandalone`（`:240`）；
3. `local`+`child:true`：进程内启动失败（EEXIST/环境差异）→ `spawn(process.execPath, cli.mjs)` 且 `ELECTRON_RUN_AS_NODE=1`（`:186-191`）；
4. `remote`：前三条都不行，插件退化成纯协议翻译，只连 18900（`:261-262`）。

`index.js:3929-3935` 把服务生命周期交给宿主：local 模式随 DSH 退出 `dispose()`。

---

## 2. 能力清单（逐条给位置与结论）

### 2.1 频道/模型目录同步

- 入口 `refresh()`（`index.js:1184`）：`GET {endpoint}/models`，10s 超时；随后用 `managementCall`（`index.js:2309`）打 `POST /api/management/summary`（12s）拿跨工具同名模型的聚合摘要。
- **部分快照保护**：新抓到的行数少于 `max(50, 旧行数 × 60%)` 时保留旧行（`index.js:1184` 函数体内，注释「部分快照」）。目的：渠道 worker 慢启动时不要把「20 条核心行」当成完整目录缓存下来。
- 同步完成后 `installProxyRow()` 重算代理行（`index.js:1246`），并 `registration.replace(['free-model-local'])` + `ctx.llm.emitAdaptersUpdated()`（`index.js:2903-2904`）让宿主重新发现路由。
- 管理面接口清单（全部经 `managementCall`，走 `Bearer` 头，管理面**不受 ACP 门影响**，见 §4.6）：`/api/management/summary`（`:2333` 区）、`channels/rpc`（`:2356` 区）、`models/refresh`、`models/test`。
- 冷启动等目录铺开：`waitForChannelCatalog`（`index.js:3836`）轮询 `/models` 直到 `rows.length >= 100`（核心目录只有 20 行，所以用行数当就绪代理），最多 20s；bootstrap 随后还在 20s / 90s 各补一次刷新（`index.js:3900-3907`）。
- 周期：`every(5 * 60_000, refreshAndNotify)`（`index.js:3917`）。

**结论**：可用。弱点只有一个但不小 —— 「行数 ≥ 100」是魔数，渠道变少时会一直等到超时（20s），表现为启动慢而不是错。

### 2.2 候选链生成（chainFor / pinLead / curatedById / pools）

- `chainFor(rawId, curatedById, cooldowns, channels, extra)`（`index.js:649`）：把「代理自己的模型 id」从链里剔掉，否则会把 `free-proxy` 再发给服务端自我递归；目录塌陷时退回最近一次已知链。
- 链 token 语法由 `resolveChain` 解析：`all` / `accounts` / `public` / `channel:<id>` / `group:<id>` / `pool:<id>` / `lane:<id>` / 裸模型 id；`data/chain.json` 可覆盖（`index.js:1247` 区，`data/chain.json` 现在是 45 条，`trae` 与 `lobsterai` 交替打头）。
- `curatedById` 是「渠道 × 模型」的真实目录行（含 `contextWindow`、是否聊天模型）；`pools` 是聚合池（跨工具同名模型合成一条）。
- 排序由 `orderAutoRows` 决定：账号渠道轮转交错 → kilo → 匿名；地区封锁的渠道直接丢弃。
- `pinLead`（`index.js:949`）：`strictPriority` 时取配置顺序里第一个干净候选，否则 `rotateCleanHead`（`index.js:972`，按 `turnCount % head.length` 轮转）。钉住 chain 头是为了保住上游 **prefix cache**（README 里明确写了这个动机）。
- 罚款：`chainFor` 用 `penaltyMap`（`index.js` 内，随冷却剩余时间）排序，但**代理行只按证据排序**，不参与罚款。

**结论**：设计是「账号级轮转 + 渠道级隔离 + 链头保缓存」，比常见的一把梭容错成熟。问题在 §2.3。

### 2.3 健康度与冷却（cooldowns / strikes / channelQuotaGates / accountLimits）

四个账本各管一件事，互不复用：

| 账本 | 位置 | 单位 | 写入点 | 读取点 |
|---|---|---|---|---|
| `cooldowns` | `index.js:852` `noteFailure` | 单条候选（渠道/模型） | 失败分类后 | `isClean`（`:881`）/ `skipReason`（`:985`） |
| `strikes` | `index.js:910` `noteStrike` | 单条候选，连续失败计数 | 失败与秒回空流 | 同上 |
| `channelQuotaGates` | `index.js:867-870` 区 | 渠道（`link.slice(0, 第一个 '/')`） | 只有 `kind === 'quota'` | `isClean` |
| `accountLimits` | `index.js:2921` `refreshSchedulingIntel` → `applyAccountSnapshot` | 渠道 × 账号 | 账号快照（所有启用账号都对某模型限流） | `isClean` / `skipReason` |

- 冷却档位：quota 45 分钟 / model-dead 6 小时 / auth 20 分钟 / truncated 15 分钟 / oversize 与 local-gate **0**（`:595-606`）/ 默认 error 15 分钟（`:633`）。
- 断流（已提交但无 finish）会把冷却压到**最多 3 分钟**（`noteFailure` 内 `committed && kind !== 'quota'` 分支），避免一次断流把渠道封印 45 分钟。
- `skipReason`（`index.js:985`）返回四种「不发就别浪费时间」的原因：`渠道额度已用尽` / `账号额度窗口未解禁` / `冷却中` / `渠道余额为 0` / `渠道没有启用账号`。命中即跳过，**不计尝试额度**（`:1652-1656`）。
- 落盘：`data/scheduler-memory.json`，1.5s 防抖，上限 400/400/400/200，重启后读回（`index.js` apply 段的 restore/write）。

**结论**：账本结构是对的，`channelQuotaGates` 用「渠道」而不是「候选」做粒度尤其对（一条撞额度，同渠道其余候选不再挨个重编码）。但账本的**输入**依赖分类器，而分类器是纯文案正则 —— 这是整条链路最薄的一环（§6 A1）。

### 2.4 断流续写（committed / prefill）

- `translateOnce`（`index.js:1870`）里，`text-delta` 先进 `held[]` 缓冲，只有「第一次提交」才整体交出：提交点有两处 —— 首个正文块（`commitAnswer`）与「只吐了工具调用」（`index.js:1783-1797`）。工具调用也要缓冲，理由写在注释里：参数残缺的 tool-call 比没吐更糟。
- 思考帧**不缓冲**（`index.js:1677-1687`）：长思考模型憋到首字才吐会让用户盯几十秒空屏。放弃候选时补一个 `block-end` 把块收干净，下一个候选的块序号从其后开始。
- 已提交后断流 / 没有 finish 帧：`answer += text`、`blockBase` 前推、换下一条候选**带前缀续写**（`index.js:1769-1778` / `1799-1806`）。
- 续写实现：`continuationMessage(text)`（`index.js:130-136`）把**最后 600 字符**（`CONTINUE_TAIL_MAX = 600`，`:117`）包成一条新的 user 消息追加到 messages 末尾（`translateOnce` 内 `1722-1723` 区）。**assistant 前缀不重发**。
- 用户可见：换路只提示一次 `*（上一段上游中断，已切到 X 续写）*`（`index.js:1690-1698`），之后静默，常驻胶囊显示当前真实模型。

**结论**：能救命，但不是无损续写。只回灌 600 字符意味着上游看不到自己刚写的大段文本，长答案断流后**有重复段落风险**（模型会重述）。建议改为「assistant 增量 + 显式 continue 指令」或按块对齐（§6 A10）。

### 2.5 上下文窗口上报（resolveProxyWindow / contextWindowMode）

- `resolveModel`（`index.js:1796`）保证 `contextWindow` 一定有值（缺省 131072），否则宿主会拿 0 去算百分比。
- `installProxyRow`（`index.js:1671`）/ `updateProxyWindow`（`index.js:1738`）对代理行调用 `resolveProxyWindow`（实现在 `compact.js:82-118`）：
  - `contextWindowMode = 'head'`（默认）：取**前 4 个**（`headCandidates`）已知窗口的 `min`；
  - `lead`：取当前粘性领路候选的窗口（领路窗口未知时退回链首第一条已知的，**不放宽到 max**）；
    `min` / `max` 是整条链的最小 / 最大；
  - 会**丢掉装不下当前 `lastPromptTokens` 的候选**再取 min（否则表盘永远 113%）；
  - 永不返回 0，兜底 131072；
  - `maxOutput` 取各候选 `min`。
- `lastPromptTokens` 在 `translateOnce` 的 usage 帧里更新，随后重算代理行。`buildStatus` 把它作为 `settings.reportedWindowPrompt` 上报（`index.js:3314` / `:3340`）。
- **v1.14.4 起的口径统一**：折叠水位（`contextFoldBudget`，`index.js:1906`）也走同一个
  `resolveProxyWindow`，且**不传 `needTokens`**（折叠要按最严分母算，传了反而会在 prompt 已超窗时不肯折）。
  本机 profile 配的是 `lead`：链首第 2 条 `lobsterai/deepseek-v4-flash` 是 131k，`head` 会把 1M 的领路候选
  连同折叠水位一起压到 131k。改 `lead` 后上报窗口与 `status.compact.foldWindow` 都是 1000000。

**结论**：机制正确，语义是「按最窄的那条可路由通道报窗口」，这是保守的做法。真正的坑是它只影响**显示**
（以及宿主原生压缩 / 本插件折叠的阈值基准），不直接影响**发送体积** —— 事故期间表盘满格但请求照样 14MB 发出去（§4）。

### 2.6 提前压缩（maybeCompact / decideCompaction / selectRetainedRange + 请求级折叠）

两层，彼此独立：

**A 层：宿主 compaction（`maybeCompact`，`index.js:2797`）**
- 触发：`ctx.on('agent/pre-step')`（`index.js:2894`），比原生更早（注释：「等到 80% 才压，长工具链早就开始降智了」）。
- 前置：provider 必须是 `free-model-local`（`:2813`）、窗口 > 0、有 tokenMeter（`:2816`）。
- **ACP 门**（`:2820-2842`）：`ctx.get('biliBasicCompactionPolicy') !== undefined` → `route='acp'`、`owner='billion-context'`、只 `measure()` 报个体温，然后 **`return null`**。
- 否则：`resolveCompaction`（`:2844`）找宿主 compaction 服务 → `decideCompaction`（`compact.js:131-149`，水位 55% / 里程碑 35% + 6 步，90s 最小间隔）→ `selectRetainedRange`（`compact.js:164-194`，倒着累计保留量，并**回退切线直到 tool-call/result 配平**，绝不切开一对）→ `compaction.compactRegion(start, end, agent, signal)`。

**B 层：请求级折叠（`prepareRequest`，`index.js:1989`）**
- 动机写在函数上方注释：ACP 把原生 compaction 关了，适配器只能自己折出站 messages。
- 预算：`contextFoldBudget`（`index.js:1906`）= `max(24_000, floor(min(窗口, 900_000) × ratio))`，
  常规 `ratio = 0.9`、恢复轮 / 手动 `0.45`（传入值夹 0.1–0.9）；
  **窗口按 `contextWindowMode` 取**（`head` 取链首前 `headCandidates` 条、其余取全链），
  与上报窗口同源、同 `resolveProxyWindow`、但不传 `needTokens`（见 §2.5）。
- 量体：`requestTokens`（`index.js:1946`）= 对 messages + system + tools 逐个 `estimateTextTokens`（`compact.js:210`：`ceil(utf8字节数 / 4 × 1.14)`，并把 >200 字符的 data URL 替换成 `data:<inline>`，与 ACP 的门公式同源）。
- 切点：`planMessageFold`（`compact.js:233`）保留尾部 `retainRatio`（默认 0.35，恢复轮 0.2），**切线必须落在 `role === 'user'`**，否则报 `no-user-boundary`（切在 assistant(tool_calls) 与 tool 之间上游会 400）。
- 摘要：`foldSummary`（`index.js:1955`）用链上**前两个**候选做一次 `stream:false, max_tokens:900` 的压缩请求；失败则退化成「前 40 条的逐条开头」确定性提纲，并如实写明「摘要模型这次不可用」。**绝不静默丢历史**。
- 落位：在 `messages.slice(0,start)` 与 `messages.slice(end+1)` 之间插一条 `role:'user'` 的「【自动上下文折叠】…」说明。
- `foldCache`（上限 4，key = `end|dropped|lastDroppedMsgTokens`）避免恢复轮重复付摘要钱。

**结论**：B 层是这次事故里唯一真正能自救的机制，设计也克制（不静默丢、保留 tool 配对、摘要失败有兜底）。A 层在当前环境**等于只读表盘**：ACP 服务存在就 `return null`，而 ACP 一旦归属失败（§4），没人压缩，会话只涨不降。

### 2.7 设置页数据面

三条通道，一条数据源（`dispatch(method, args)`，`index.js:3455` 区）：

1. **HTTP 数据面**：`POST /api/free-model-local`（`DATA_ROUTE`，`index.js:3687`），`isLoopback`（`:3688`，允许空 `remoteAddress`）+ POST-only + 1.5MB body 上限（`dataHandler`，`:3692` 区），envelope `{method,args}`，**永远 HTTP 200** 回 `{ok, value|error}`。注册在 `scope.webServer.register({kind:'exact'})`（`:3732`）。
2. **typert RPC**：`ctx.inject(['typert'], …)` 才注册（`index.js:2671`，注释解释了旧写法为什么静默跳过），`remoteApi` 在 `:2647` 起，同时 `scope.provide('freeModelLocal', remoteApi)`。
3. **客户端 `$mount` descriptor**：`:2153` 起的 descriptor 表，和 1/2 同源。

case 覆盖（`index.js:3455-3686`）：`compact.owner`（`:3458`，返回 `{gate, nativeCompaction, acp}`，设置页「压缩」区块就读这个）、`status`（`:3468`）、`scheduling.refresh`、`scheduling.clearCooldowns`（`:3472` 区，清冷却/strikes/lead，**保留** `accountLimits`）、`accounts.balance`（`:3491`）、`plugins.reloadStatus`（`:3496`）、`plugins.reload`/`refresh`、`service.restart`（`:3546`）、`credits`、`catalog`、`accounts`、`chainPreview`、`testModel`（`:3558`，90s 超时）、`refreshCatalog`、`account.update/reorder/reset/resetAll`、`provider.setEnabled`、`account.create/pollLogin`、`opencode.addAnonymous/addAccount/setProxy/testProxy`、`backup.export/import`、`checkin.get/set/run`（`:3661`）、`activeModel.get/set`（`:3674`）。

客户端（`client/index.js`，2236 行）：`OverviewTab`（:349）、`ChainTab`（:439）、`AccountsTab`（:668）、`ModelsTab`（:968）、`SettingsTab`（:1166）、`ActiveModelChip`（:1676）、`GlobalReloadButton`（:1765）、`Page`（:1840）—— 五个 tab + 两个聊天内浮层。

**结论**：数据面完整、无状态、易测。风险是鉴权只靠 loopback（§6 A11）。

### 2.8 模型测试

- 入口 `testModel`（`index.js:3558`）→ `managementCall('POST','/api/management/models/test', …)` 90s。
- 注意：这是**管理面**，路径不被 ACP 认作模型端点（§4.6），所以事故期间模型测试可能正常，而真实聊天全 422 —— 这条差异很容易误导排查。

### 2.9 账号余额与重排

- `refreshSchedulingIntel`（`index.js:2921`）：4 分钟节流；`accountsView`（`:2428`）+ `creditsView`（`:3250`，带 `force`）；产出 `accountLimits`。
- `balanceAccounts`（`index.js:2961`）：10 分钟；分档 `credit > 0 → 0`、`unknown → 1`、`0 → 2`，同档内按 `usedToday` 升序 + `credit` 降序，然后调 `rpc account.reorder` 把高余额账号排前。
- `creditsView` 会读 `usage.badge`，并合并 `data/channel-pack/state.json` 的 provider 列表（`providerIds`）。
- 签到：`claimAllChannels`（`index.js:3129`）逐 provider `credits.claimAll`，120s 超时，**前后各取一次余额做证明**；用 `summary.totalCredit` 而不是账号数判成功。`checkinWatchdog`（`:3785`）用插件侧 `data/checkin-tail.json` 的日尾标记，而不是服务端 `ranToday`（原因是服务端自动签到会漏渠道，日志注释里有 2026-11-07 的实例），每天最多 8 次。

**结论**：这一段是全插件最扎实的部分（有前后证据、有幂等、有日界）。

### 2.10 服务自愈（bootstrap / restart）

- `bootstrap`（`index.js:3875`）：共享 `boot` 记录指向的服务不可达 → 丢掉重拉（`:3878-3882`）；`boot.promise` 复用避免并发双启；`mode === 'local'` 时先等目录再刷；就绪后 20s/90s 两次补刷；失败只 `warn` 不抛。
- `restartService`（`index.js:3860`）：dispose 旧网关（`:3864`）→ 清 `setGateway('','')`（`:3868`）→ 重新 `bootstrap` + `waitForChannelCatalog` + `refreshAndNotify` → 返回 `buildStatus()`。
- 自愈还包括：`refreshAndNotify` 发现 `data/chain.json` 缺失时，POST `/api/management/models/refresh {probe:false}` 兜底（60s 保护）。

### 2.11 重载（refreshAll / plugins.reload / plugins.reloadStatus）

- `refreshAll`（`index.js:3359`）：先用 `clientModules.rebuilt` 按 graph rev 逐条比对算出真正变了的客户端 bundle（`:3359-3379`），排除自己（`options.id !== 'free-model-local' && fiber.state === 2`）后统计 `running` 数量（`:3384-3392`）。
- 写记录 `note:'发起重载'`（`:3409` 区）→ `setTimeout(300ms)` → `hmr.runExclusive(() => hmr.reconcileProfile([]))`（`:3419`）。注释（`:3412-3414`）明确说了 `requiredIds` 的语义是「**必须保持运行**的条目 id」，不是「要重载的」；旧版把 `running` 数组传进去，等于告诉宿主「这 209 个都必须活着」，于是重载更容易被判失败。
- 完成/失败会写 `宿主重组完成` / `宿主重组失败`（`:3422` / `:3427`）。
- 自证：记录里带 `bootedAt / bootedBuild / bootId`（`:3350-3351`），`plugins.reloadStatus`（`:3496`）用 `asked && target === LOADED_BUILD` 判 `installed`、`target !== LOADED_BUILD` 判 `ghost`、`record.at >= LOADED_AT - 5000` 判 `adopted`。
- **但重载会重启本插件自己**（`:3346` 注释原文），旧实例的 `.then` 回调可能在销毁后不再执行 —— `data/reload-status.json` 的化石正好是这一条（§6 A7）。

### 2.12 `packages/dsh-session-queue`（顺带审计）

定位：只存「还没发出去的话」，不碰模型/渠道/链，`inject = []`（`index.js:57`），**不在 llm 调度链里**。数据面同样是 loopback `POST /api/session-queue`（`:25`），与 free-model-local 共用 data 目录（`data-dir.txt` marker，`resolveDataDir` `:46-53`）。

- 上限 32（`:29`），备份 TTL 2 小时（`:31`）。
- `moveItem`（`:107-115`）：先摘后插，`to` 按移动完成后下标解释，`id` 不存在抛 `队列项不存在`。
- `reorderItems`（`:118-133`）：客户端发完整 id 顺序；服务端按顺序落地，**客户端没提到的条目按原顺序补在尾部（绝不丢）**，再 `slice(32)`。
- 17 个方法：`status`（`:138`）、`pendingQueue.list`（`:149`）、`.add`（`:152`，满 32 抛异常）、`.edit/.pop/.restore/.remove/.move/.reorder/.clear/.interrupt/.autoResume/.state/.mirror/.forgetNative/.requestDrain/.autoDrain`。
- 「手动启动队列」是 `drainRequest` 计数器握手（`:96`）：设置页按一下 +1，输入区助手下一次轮询看到就接手 —— 依赖页面在轮询。

**结论**：小、清楚、可测。三个隐患：写盘失败全静默（`:78`/`:84`）、镜像备份 2 小时后按残留清理（宿主离线超 2h 会静默丢队列）、drain 握手靠客户端轮询（页面关着就不动）。

---

## 3. 调度真流程：从 `adapter.run(options)` 到 `yield finish`

### 3.1 入口与前置

1. 宿主按 provider 选中我们（注册：`ctx.llm.registerAdapter(['free-model-local'], adapter)`，`index.js:2313`）。
2. `run(options)`（`index.js:1542`）拿到宿主的 `options`（messages/system/tools/signal/…）。**注意：index.js 全文出现 0 次 `sessionId`** —— 这条事实决定了 ACP 能不能给我们归属（§4.2）。
3. `resolve(ignoreCooldown)`（`:1545-1570` 区内联函数）：`chainFor(...)` + 罚款；候选池空时 `await this.refresh()` 再 `resolve(true)`；仍然空 → `*（总代理这边还在同步渠道目录…）*` + `finish stop` 直接收（`:1585-1592`）。

### 3.2 请求级折叠（每轮一次，恢复轮再来一次）

4. `prepared = await this.prepareRequest(options, links)`（`:1618`）：见 §2.6 B 层。折叠是**发送前**发生的，所以对上游完全透明。

### 3.3 两轮 × 两遍 × 候选循环

5. 外层 `for (let round = 0; round < 2; round += 1)`（`:1624`）。`round > 0` 的进入条件在 `:1835`：**只有当 `answer === '' && gateBlocked !== ''`** 才恢复 —— 即「本轮一个字都没产出，且失败被归为本地门/超窗」。真正额度用尽、真下架、真凭据失效**不会**触发重发（注释说得很清楚：重发同一份 body 不会有任何不同）。
6. 恢复轮动作（`:1625-1635`）：按门类型退避（local-gate 1200ms / 其它 400ms）→ `prepareRequest(..., {aggressive:true})`（预算 0.45、保留比 0.2）→ 清空 `triedOnce / realAttempts / cheapFailures / gateBlocked` → 写一行 warn「被本地门挡回，已把上下文折叠到 N token 后重发同一轮」。
7. 内层 `for (let pass = 0; pass < 2; pass += 1)`（`:1636`）：`pass === 1` 时若已有产出就跳出（`:1638`），否则 `links = resolve(true).filter(id => !triedOnce.has(id))`（`:1639`）—— **第二遍忽略本地冷却，重试第一遍没试过的候选**。这是「不把偶发冷却丢给用户」的那一手。
8. 候选循环（`:1642-1830`），每个决策点：

| # | 决策 | 代码 | 判据 | 不满足时 |
|---|---|---|---|---|
| D1 | 真实尝试额度 | `:1643` | `realAttempts >= 4`（`MAX_CANDIDATES`，`:1600`） | 跳出候选循环 |
| D2 | 空尝试额度 | `:1645` | `triedOnce.size >= 4 + cheapFailures + 8` | 跳出 |
| D3 | 跳过判定 | `:1648` `skipReason` | 冷却/账号额度/渠道额度/余额 0/无账号 | `tried.push(原因)`，**不消耗额度**，continue |
| D4 | 去重 | `:1658` | 两遍里同一条只真调一次 | continue |
| D5 | 激活展示 | `:1662` | `onActive(link)` | 吞异常 |
| D6 | 切换提示 | `:1667` | `showNotice && !noticedOnce && index>0 && continuing` | 静默 |
| D7 | 调用 | `:1689` | `translateOnce(link, prepared.options, warnings, {text, blockBase}, thinkingDepth)` | 抛错走 E |
| D8 | 静默超时 | `:1703` 区 | 首条 45s / 其余 25s（`CHAIN_SILENCE_MS`，`:119`） | `awaitOrSilence` 放弃该候选 |
| D9 | 提交判定 | `:1724`/`:1783` | 首个正文块或 tool-call 缓冲到齐 | 继续缓冲 |
| D10 | 成功 | `:1798` | `committed && sawFinish` | `return`（yield finish 已在 `translateOnce` 里发出） |
| D11 | 已提交无 finish | `:1799-1806` | 同上 | 记账 + 前缀续写下一候选 |
| D12 | 未提交自然结束 | `:1808-1829` | 无异常但一个字没出 | 60s 冷却 + `noteStrike('上游秒回空流')` |

9. **错误路径**（`:1747-1778`）严格三分：
   - `options.signal.aborted` → `finish {kind:'aborted'}`，`return`；
   - **未提交**且不是早断流：`noteFailure`（分类）→ 若 `oversize`/`local-gate` 则 `gateBlocked = gateSeen = kind`（`:1761`，这就是恢复轮的唯一扳机）→ `noteStrike` → `countAttempt(false)` → 下一条；
   - **已提交**：`noteFailure(committed)` → `countAttempt(true)` → `answer += text` → `strikes.delete(link)`（已吐字说明模型活着）→ 下一条续写。
10. **收尾**（`:1830-1862`）：`answer !== ''` → 可选的「以上回答可能不完整」+ `usage` + `finish stop`；`answer === ''` → 按 `gateSeen` 分两种文案（本地门 vs 渠道不可用）+ `finish stop`。**任何情况下都不把整轮打成 `error` finish**，目的是让宿主不要弹「运行失败」并自动重试。`finally` 里 `onIdle` 让胶囊回待命（`:3863-3865`）。

### 3.4 空尝试记账为什么危险（`cheapFailures`）

`countAttempt`（`:1609-1612`）：未提交且耗时 < `CHEAP_WINDOW_MS = 1500` → 记 `cheapFailures`，否则记 `realAttempts`。设计意图是好的：链首几条陈旧 id 秒回空流时不该挤占 4 次真实额度。

但本地门的 422 是**秒回**（日志里 230–300ms），所以它被记成「空尝试」，从而把 D2 的上限从 4 抬到 `4 + cheap + 8`。在事故那种「每条候选都在 250ms 内被本地拒」的场景下，一次 sweep 可以白撞十几次，每次都要先把 14MB 的 messages 做一遍 `estimateTextTokens` + JSON 序列化 —— 这就是 72 秒里 106 次拒绝、事件循环被拖住的那部分代价。

---

## 4. 与 billion-context（ACP）的关系：我们的请求到底被谁挡了

### 4.1 ACP 的两个钩子

**钩子一：`llm/stream` 归属（决定「有没有资格被压缩」）**

ACP 在 `dist/agent/dsh-native.js` 里（单行 bundle，逻辑在 L160-161）注册：

```js
ctx.inject(['llm'], () => {
  onEvent('llm/stream', (options, next) => {
    const sid = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : undefined
    if (sid === undefined) return next()                 // ← 没有 sessionId 就完全不进 scope
    const scope = { sid, msgIds: hostMsgIdsOf(options?.messages) }
    return runLlmDispatch(scope, () => wrapScopedIterable(next(), scope))
  })
})
```

`runLlmDispatch` 用 `AsyncLocalStorage`，`wrapScopedIterable` 对 `next()` 返回的迭代器每个 `next/return/throw` 都重新进入 scope —— 于是**适配器在 `next()` 内部做的 fetch 都带着归属**。

**钩子二：全局 fetch 拦截（决定「能不能出去」）**

`attributionOf(ctx)`：先看 ALS scope（有 `sid` → `ok`），没有就 `ctx.agents.currentInitiator()?.session?.id`（`ok`/`none`），抛异常则 `{state:'threw'}`。

然后是分叉：

- 归属 `ok` → 交给 ACP 的压缩管线（`forward POST`）；
- 归属 `none`/`threw` 且 body **不超窗** → `DIRECT`（不压缩直发，每 10 次记一行日志）；
- 归属 `none`/`threw` 且 body **超窗** → **本地 422**，请求体不出本机（`x-bili-gate`）。

超窗判定：`bodyOverWindowDetail2` 用 `bytes / 4 × 1.14`，窗口取 `max(声明窗口, MIN_ASSUMED_WINDOW_TOKENS = 1e6)`。

### 4.2 我们插件的位置：**没有任何办法自证归属**

- `index.js` 里 `sessionId` 出现 **0 次**（本次审计实测）。插件不读、不传、不记录。
- ACP 也没有提供任何 header 归属通道（`x-bili-session` / `x-bili-session-id` / `biliSession` / `x-session-id` 全部 0 命中）。
- 所以归属**完全**取决于两件事：(a) DSH 调 adapter 时是否把 `options.sessionId` 塞进了 `llm/stream` 的 options；(b) `ctx.agents.currentInitiator()` 是否还活着。
- 事故当时是 (b) 坏了：日志 `currentInitiator() threw (cannot get required service "agents" in inactive context) — agent scope disposed/closing mid-request?`。那一瞬间起，**同一个 14MB 请求**从「被压缩后转发」变成「本地 422」。

### 4.3 我们收到的 422 长什么样

`dsh-native.js` 里有四种拒绝构造器，全部 422 + `x-bili-gate` 头：

| 头 | code | 触发 |
|---|---|---|
| `oversize-refusal` | `bili_gate_oversize_refusal` | 归属查询抛异常且 body 超窗（#2924） |
| `oversize-refusal-unattributed` | `bili_gate_oversize_refusal_unattributed` | 无归属且 body 超 1M |
| `dsh-compaction-refused` | `bili_gate_dsh_compaction_refused` | 无代理时拒绝 DSH 原生压缩的 summarize 调用 |
| `empty-slot-*` | … | slot 为空时的变体 |

body 统一是 `{error:{type:'server_error', code:'bili_gate_…', message, retryable:false}}`（`/messages` 路径是 Anthropic 形状）。

**关键**：`message` 里明确写了 `billion-context refused this request locally` 与 `exceeds the 1,000,000 tok window` —— 这两句正是我们现在分类器 catch 的文本（`index.js:595-606`）。

### 4.4 我们 `translateOnce` 怎么处理它

`index.js:1870` `translateOnce` 的 fetch 段：

1. `!response.ok` → 读 `response.json()` 的 `error.message`（截 300 字符）→ 读 `x-bili-gate` 头存到局部变量 `gate`（`:1975`）→ `throw Object.assign(new Error('HTTP ' + status + '（' + message + '）'), { code: status===429?'QUOTA':status===401?'TRANSPORT':'SERVER', status, gate })`（`:1976-1979`）。
2. `classifyLinkFailure`（`:589`）**只看 `message` 文本**，不看 `error.status`、不看 `error.gate`。

这就是整条事故链的接线错误：**证据已经抓到了（header），却没有参与判定。**

### 4.5 事故时间线（bili.log 原文）

```
20:11:42.754  [sess=…7854b771] request: 9449 msgs, inbound=14.0MiB, outbound=510.3KiB, local=1071ms
20:11:42.754  forward POST → http://127.0.0.1:18900/v1/chat/completions      ← 压缩成功，正常转发
20:11:42.578  [fold-reconcile] resent history drifted: 2504 covered id(s) missing …  ← ACP 自己的 fold 也在丢
20:12:00.263  [acp-usage] input=138617 cached=0 (cache hit 0%)
20:12:09.418  model request sent DIRECT (uncompressed) — takeover gate refused …/v1/chat/completions:
              currentInitiator() threw (cannot get required service "agents" in inactive context)      ← 归属开始坏
20:12:10.911  takeover gate stopped settle-retrying after 3 consecutive thrown request(s) — refusing immediately
20:12:09.533  ① oversized request refused locally … est ~4,195,099 tok … exceeds the 1,000,000 tok window
   …          106 条同类，4–5 条一组、间隔 230–300ms，直到 20:13:21.053                          ← 每轮候选循环一次 sweep
20:17:02.283  llm/stream attribution active — session id rides the request object (#4082)             ← 重启后恢复
20:17:02.753  [window] model=deepseek-flash native=1048576 base=1048576
20:17:0x      nudge idle: usage=10% (78267/792576) … 15% … 17%                                        ← 会话已经小回去了
```

注意 20:11:42 那一行：**同一个 14MB 会话，在一分钟前是被成功压缩到 510KB 并转发出去的**。所以「14MB 太大」不是事实，事实是「压缩那次没轮到我们」。

### 4.6 哪些路径被接管、哪些没有（实测计数）

| 目标 | 日志表现 | 结论 |
|---|---|---|
| `127.0.0.1:18900/v1/chat/completions` | `forward POST` ≈ 730 条 | **被接管**：ACP 压缩后转发给我们自己的网关 |
| `api.deepseek.com/anthropic/v1/messages` | `forward POST` ≈ 260 条 | 被接管 |
| 任意免费渠道域名 | **0 条** | **未被接管**（服务跑在子进程 / 自建 HTTP 客户端） |
| `/api/management/*`（channels/rpc、models/refresh、summary…） | `request sent DIRECT … is not a recognized model endpoint` | **穿透**，永不被压缩也永不被 422 |
| `POST /api/free-model-local`（设置页数据面） | 同上门禁之外 | 穿透 |

这条表解释了一个非常误导人的现象：**事故期间设置页一切正常、模型测试可能正常，只有聊天全挂。**

### 4.7 `x-bili-gate` 与「1M 硬墙」的定性

- 1M 是 ACP 的 `MIN_ASSUMED_WINDOW_TOKENS = 1e6`（`dsh-native.js` L127；omp-native.js L125 / opencode.js L312 / pi-native.js L371 同源）——**它是本地保护阈值，不是任何上游模型的真实窗口**。
- 我们的 `contextGateWall()`（`index.js:1431-1433`）硬编码 900_000，注释写「留 10% 余量」，但**没有任何配置项**，也没有从 ACP 读取实际常量的通道。ACP 若把它改成按模型窗口算（日志里已经有 `effectiveContextWindow(ctx)` 和 `declared D`），我们这 900k 会静默失配。

---

## 5. 免费渠道到底烧干了没有

### 5.1 四个候选，一个都没到上游

事故窗口内的候选（`data/scheduler-memory.json` 的 `failureNotes` 键）：`trae/deepseek-v4.1-flash`、`lobsterai/deepseek-v4-flash`、`trae/DeepSeek-V4-Flash`、`raccoon/sn-deepseek-v4-1-flash-1017`、`trae/DeepSeek-V4-Pro-Official` … 共 53 条被写进冷却。

证据链：

| 判据 | 期望（真烧干） | 实测 |
|---|---|---|
| 上游是否收到请求 | 渠道侧 429/额度文本 | bili.log 里 `/HTTP 429/`、`/free_usage_limit/`、`/usage limit reached|exceeded your current quota/`、`/rate_limit/`、`/too many requests/` **全部 0 命中** |
| 渠道是否被封印 | `channelQuotaGates` 有值 | **空**：`{ }`（一条都没有） |
| 失败种类 | 混合（quota/model-dead/auth） | 53/53 的 message 前缀都是同一句 `HTTP 422（billion-context refused this request locally: the bili proxy did not come up…` |
| 失败时间 | 分散在各渠道 | 全部落在 `2026-11-11T12:13:08.100Z`–`12:13:21.053Z`（= 本地 20:13:08–20:13:21，**13 秒内**） |
| 是否到过 18900 | 网关应有入站记录 | 拒绝发生在 fetch 之前；同一时段 `forward POST` 计数没有对应增长 |

13 秒内 53 条候选被判死，只可能是同一个**请求级**原因，不可能是 53 个独立渠道在同一瞬间没额度。

**结论：没有烧干。** 真实情况是「请求从未离开本机」，我们的调度器把「本机门拒绝」误读成「上游报错」，然后自己把 53 条候选全部封印了 15 分钟到 6 小时。用户看到的「免费渠道全挂」，是**我们自己的账本**造成的。

### 5.2 但有另一种「真额度」不要混起来

`data/availability.json` 与 `data/scheduler-state.json` 里有真实限流，长得像但不是同一件事：

```
flint-40b-free / mimo-v2.6-flash-free / nemotron-3.5-super-vl-free …
  state: throttled
  detail: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go …
```

这些是**独立服务自己的聚合免费层**（`-free` 后缀、公共 IP 池、按全网共享额度），由 `data/scheduler.config.json` 那层调度管，和插件候选链里的 `trae` / `lobsterai` / `raccoon` 渠道账号是两套账。

所以完整答案是两句：

1. **插件候选链的渠道账号没有被扣**（本次事故一分钱没花，一次上游请求都没发出去）；
2. **独立服务的 `-free` 聚合层是真的限流过**（`throttled`），但那是公共池，重启/换 IP/等窗口都能恢复，且它不属于 `channelQuotaGates` 的管辖范围。

---

## 6. 断点与风险清单

每条给：现象 / 代码证据 / 影响 / 建议。A = 事故直接相关（修复优先级高），B = 长期隐患。

### A1（已修一半）分类器把「本地门」当「上游报错」

- **现象**：HTTP 422 + `x-bili-gate` 的本地拒绝被记成 `{kind:'error', label:'上游报错', cooldownMs: 900000}`，连撞两次升 `model-dead` 6 小时。
- **旧版证据**：`data/scheduler-memory.json` 里 53 条 `failureNotes`，52 条 `kind:'model-dead'` + 1 条 `kind:'error'`，message 全是同一句 ACP 文案。
- **现状**：`classifyLinkFailure`（`index.js:589`）已加 `oversize`（`:595-600`）与 `local-gate`（`:601-606`），`cooldownMs: 0`；`noteFailure`（`:852`）对 0 冷却只记录不封印（`:856-860`）；`noteStrike`（`:910`）对 0 冷却直接返回（`:913`）。
- **残留风险**：分类 100% 靠文案正则。`translateOnce` 已经把 `x-bili-gate` 抓进 `error.gate`（`:1975`），但 `classifyLinkFailure(message)` 只收 `message`，**头字段没被使用**。ACP 改一句措辞、或 body 解析失败（空 message），就掉回 `default → 上游报错 → 15 分钟 + strike → 6 小时`。
- **建议**：`classifyLinkFailure` 改签名为 `(message, {status, gate})`，**先按 `gate` 前缀与 `status===422` 判定**，文案只作兜底；再加一条「`status` 存在且 `gate` 为空但 body 含 `refused` → local-gate」的模糊兜底。

### A2 900k 硬墙与 ACP 的 1e6 靠约定耦合

- **现象**：`contextGateWall()` 返回字面量 `900_000`（`index.js:1431-1433`），注释说「ACP 的 MIN_ASSUMED_WINDOW_TOKENS = 1e6，留 10% 余量」。
- **影响**：ACP 升级换常量、或改成按模型声明窗口（日志里已有 `effectiveContextWindow`），我们的预算会静默失配 —— 要么保守得永远折太多（质量下降），要么在 ACP 调低时继续撞墙。它也**不可配**，用户没法按自己的机器调。
- **建议**：配置项 `contextGateWall`（默认 900k）+ 从 ACP 读取实际值的尽力而为路径（ACP 日志里的 `[window] … native=…` 或共享服务），取 `min(配置, 读到的值 × 0.9)`；同时在 `buildStatus.compact` 里暴露 `wall` 让设置页显示。

### A3 单条超大消息无法折叠（最可能的下一篇事故）

- **现象**：`prepareRequest` 在 `messages.length < 6` 时直接返回（`index.js:1500`）；`planMessageFold` 找不到 `role === 'user'` 边界时报 `no-user-boundary`（`compact.js:246-247`）；`dropped < 2` 报 `too-little`（`:251`）。**没有任何 per-message 截断。**
- **影响**：一次 2MB 的粘贴、一个巨大的工具结果（base64/data URL/长日志）就能让整个请求超窗，而折叠救不了它 —— 恢复轮也只是把 ratio 从 0.9 降到 0.45，仍然只折「中段」，动不了那一条巨型消息。用户会稳定复现「新会话第一句就挂」。
- **建议**：折叠前先做 per-message 预处理：(a) `data:` URL >200 字符替换为占位（`estimateTextTokens` 已经这么做，但只影响估算，不影响实际发送 —— 要真的替换）；(b) 单条消息超过预算 1/3 时截断为「头 1/3 + 省略标记 + 尾 1/3」；(c) 若 `no-user-boundary`，允许在超大消息**之前**插入合成边界（`role:'user'` 的占位说明）而不是放弃折叠。

### A4 恢复轮只被「候选错误」触发，跳过路径不触发

- **现象**：`gateBlocked` 只在候选抛错且分类为 `oversize`/`local-gate` 时设置（`index.js:1761`）；`skipReason` 命中的候选（`:1648-1656`）走的是 `continue`，**不设置** `gateBlocked`。
- **影响**：如果四条候选恰好都在冷却/额度门里被跳过（事故后 53 条冷却正好造成这种局面），本轮一个请求都没发，`gateBlocked === ''`，`:1835` 直接 break，用户看到「免费渠道这一轮都没有接上」，**没有任何折叠尝试**。这就是事故后第二波「怎么都不行」的来源。
- **建议**：把预检前移 —— 在 `:1618` 之后加「若 `requestTokens > wall × 0.95` 就直接 aggressive 折叠一次」，用**体积**而不是**错误**触发恢复；`skipReason` 全跳过时也写 `gateSeen = 'skipped-all'` 让收尾文案说实话。

### A5 `maybeCompact` 在 ACP 存在时无条件让位

- **现象**：`index.js:2820-2842`，只要 `ctx.get('biliBasicCompactionPolicy') !== undefined` 就 `route='acp'` + `return null`，只做 `measure()` 与一句 warn（`lastReason='acp-gate-near'`）。
- **背景**：ACP 的 `dsh-compaction-gate.js` 在 `apply` 里**无条件** `ctx.reflect.provide('biliBasicCompactionPolicy', …)` —— 服务存在 ≠ ACP 在压缩。
- **影响**：ACP 归属一坏（§4.2），两台发动机同时熄火：ACP 不压（拒绝）、我们也不压（让位）。会话只涨不降，直到 4.19M token，然后每条候选都被 422。
- **建议**：把「让位」的判据从「服务存在」改成「ACP 本轮真的压过」——可读 `readAcpCompaction()`（`index.js:2768`，解析 bili.log 的 `nudge idle: usage=…%`）的**增长趋势**，或读 ACP 的 `compact` 事件；无证据时自己压。至少当 `total > wall × 0.9` 且 ACP 日志在最近 N 分钟没有 forward 记录时，打一条显式错误日志并在设置页红灯。

### A6 归属依赖宿主，插件无法自证（结构性）

- **现象**：`index.js` 全文 0 次 `sessionId`；ACP 的 `llm/stream` 钩子在没有 `options.sessionId` 时直接 `next()`（不进 scope）；`ctx.agents.currentInitiator()` 在 `agent scope disposed/closing` 时会抛。
- **影响**：任何一次「scope 已销毁但请求还在」的时序（重启、会话切换、后台 lane、第三方 in-process 调用）都会把我们打回「无归属」，然后大 body 直接被 422。这是 ACP 的设计，不是我们的 bug，但**后果由我们承担**。
- **建议**：三条并行：(a) 永远让 body < 1M（A3/A4 的折叠是主防线）；(b) 如果宿主 options 里带 `sessionId`（现在可能带但没用），把它写进 `failureNotes` 与日志，事故时能一眼看出「归属丢了」；(c) 在 `translateOnce` 里对 422 + `x-bili-gate` 做一次**进程内标记**（`gateSeen`），下一个 pre-step 立刻 aggressive 折叠，不必等下一条候选失败。

### A7 重载：完成态仍不可证（语义已修）

- **现象**：`reconcileProfile([])` 已修正（`index.js:3419`，注释 `:3412-3414` 解释语义）；`bootId/bootedAt/bootedBuild` 自证已加（`:3350-3351`），`plugins.reloadStatus`（`:3496`）能区分 `installed/ghost/adopted`。
- **残留**：`data/reload-status.json` 的化石是 `{running: 209, reconcile: null, note:'发起重载', buildLoaded:'index.js:1794395255645:202784'}` —— 旧构建把 209 个运行中插件当成 `requiredIds`，**完成记录从未写出**（`reconcile` 永远是 null）。原因：`refreshAll` 会重启本插件自己（`:3346` 注释原文），旧实例的 `.then` 可能在销毁后不再执行。
- **影响**：设置页的「重载」按钮点下去，用户无法区分「正在重载」「重载完了」「悄悄失败了」。
- **建议**：改成**谁写谁盖章**的三段式：旧实例写 `phase:'requested'`，新实例 bootstrap 时写 `phase:'booted'` + `bootId`，超时（例如 15s 后仍 requested）由新实例守门改判 `phase:'stalled'`；UI 只读 `phase`，不读 `note` 文案。

### A8 历史冷却会「复活」并继续压制调度

- **现象**：`scheduler-memory.json` 里 53 条 `cooldowns`（到本地次日 02:13）+ 52 条 `strikes = 2`，apply 时按上限读回。
- **影响**：修好分类器之后，用户仍然会看到「渠道全在冷却」——因为**旧账被读回来了**。`scheduling.clearCooldowns`（`:3472` 区）是全清，粒度不够（会把真实额度封印也清掉，而真实额度封印本来就该留）。
- **建议**：恢复时按 `failureNotes[kind]` 过滤：`kind` 为 `local-gate`/`oversize`/`empty` 的冷却**不恢复**（或恢复为 0），并在 UI 上给一个「清掉本机门误判」的按钮（只清这三类）。

### A9 空尝试记账在门场景下放大白撞

- **现象**：`countAttempt`（`index.js:1609-1612`）把 <1.5s 的未提交失败记 `cheapFailures`，D2 上限随之变成 `4 + cheap + 8`（`:1645`）。
- **影响**：本地 422 是 250ms 级，完美满足「空尝试」，于是一次 sweep 能白撞十几次，每次都要对 14MB 历史做 token 估算 + 序列化（bili.log 里 72 秒 106 次拒绝即是痕迹）。这不但浪费 CPU，还会把事件循环拖住（ACP 自己也记了 `slow-session … starving the event loop`）。
- **建议**：`local-gate`/`oversize` 不计 `cheapFailures`，并且一旦命中就 `break` 出候选循环（没有意义的重复发送），直接进恢复轮。

### A10 续写只回灌 600 字符

- **现象**：`CONTINUE_TAIL_MAX = 600`（`index.js:117`），`continuationMessage`（`:130-136`）把最后 600 字符包成新的 user 消息追加（`translateOnce` `:1722-1723` 区）；assistant 前缀不重发。
- **影响**：长答案断流后，模型看不到自己刚写的段落，会重述甚至改写风格；600 字符对上万 token 的回答覆盖率太低。
- **建议**：改为「assistant 前缀（截断到可接受长度）+ user 的一条 `继续，不要重复已完成部分`」，或按 block/段落对齐续写；同时把 `CONTINUE_TAIL_MAX` 做成配置。

### A11 数据面只靠 loopback

- **现象**：`isLoopback`（`index.js:3688`）接受空 `remoteAddress`、`127.0.0.1`、`::1`；`dataHandler`（`:3692` 区）只校验 loopback + POST + 1.5MB；无 token。
- **影响**：本机任何进程（含被投毒的 npm 脚本、其它插件的 bug）都能改写渠道配置、清账号、触发重载、导出备份。风险等级中低（需要本机代码执行），但「导出备份」会把凭据吐出去。
- **建议**：数据面与 typert 都加一个短期 HMAC（`forwardKey` 派生，页面每次加载拿一次），或至少对 `backup.export` 单独要求二次确认。

### A12 `waitForChannelCatalog` 的 100 行魔数

- **现象**：`index.js:3848-3850`，只有 `rows.length >= 100` 才认为目录就绪（核心目录固定 20 行）。
- **影响**：渠道变少（比如只剩 3 个可用渠道）时永远等满 20s；冷启动慢 20s 才刷目录，用户以为插件坏了。
- **建议**：改成「连续两次行数稳定」或「服务端 `/health` 报 worker ready」；行数阈值降为配置。

### B1（session-queue）写盘失败全静默

- `readQueueDisk`/`writeQueueDisk` 全部 `try/catch` 吞掉（`index.js:78`/`:84`），`apply` 里 `mkdirSync` 也吞（`:62`）。
- 影响：磁盘满/权限坏时，队列**看起来正常**但重启全丢；`pendingQueue.add` 仍返回成功。建议至少 `logger.warn` 一次（去重后每次进程一次）。

### B2（session-queue）镜像备份 2 小时后被当残留清理

- `pruneBackups`（`:68-71`）删掉 `backup === true && now - at > 2h` 的项。宿主离线超过 2 小时，用户排队的消息会被静默丢弃。建议改成「按条数上限」或延长到 24h，并在 UI 标注过期时间。

---

## 7. 结论：给用户看的版本

**发生了什么。** 那天晚上你连续看到「免费渠道都没接上」，其实一次请求都没发到渠道。你的会话历史已经涨到 14MB（约 1 万条消息），billion-context（本地代理）平时会在我们的请求出门前把它压到 500KB 再转发 —— 但那一刻它用来认「这个请求属于哪个会话」的通道断了（日志：`cannot get required service "agents" in inactive context`），它既压不了、也不肯把 14MB 原样放出去，于是在本机直接拒绝（HTTP 422）。我们的插件看到 422，误以为「渠道报错」，按渠道报错处理：冷却 15 分钟，连撞两次再停用 6 小时。四个候选、几轮重试，全部撞在同一道本机门上，53 条候选就这样被自己的账本封死了。**你看到的是自己的调度器在自我封印，不是渠道没额度。**

**为什么不是额度问题。** 三条证据：一，代理日志里整份 0 条 429/额度字样，732 次成功转发全部指向我们自己的 18900 和 deepseek 官方，没有任何一次指向免费渠道的域名；二，我们自己的账本里「渠道级额度封印」是空的 —— 那个字段只在真的撞到上游额度时才会写；三，53 条冷却的时间戳挤在 13 秒内，而失败原因文字逐字相同，是同一个请求级原因，不可能是 53 个渠道在同一瞬间一起没额度。真要查额度，看 `data/availability.json` 里那些 `-free` 结尾的聚合模型，那是另一条路（公共池，确实限过流），和这次事故无关。

**修成什么样才算完。** 标准只有一句：**用户什么都不用做，也永远看不到这段对话里的任何一个错误词**。具体拆成五条可验收的行为：

1. 发送前先量体，超过本机墙的 95% 就主动折叠（不是等 422 再折）；
2. 被本机门拒绝时，识别成「本机门」而不是「渠道坏」，**不计冷却、不计 strike**，并立刻压小重发同一轮（当前已做到一半）；
3. 折叠要能处理「单条巨型消息」和「没有 user 边界」这两种硬骨头，而不是放弃；
4. 本机门挡回之后，把上下文永久压小，下一轮不必重复付摘要成本；
5. 如果连折叠都救不了，用户看到的应该是一句明确的操作建议（「本机上下文门拒绝了这一轮，请新开会话继续」），**并且不需要重发同一条消息**。

对应到代码，就是 §6 的 A2（墙可配）、A3（单条截断）、A4（按体积预检触发）、A5（ACP 不在压时自己压）四条必修，加上 A1 的「按 `x-bili-gate` 头分类」这条卫生整改。

---

## 附录 A：关键证据索引

| 证据 | 位置 |
|---|---|
| 106 次本地拒绝原文 | `bili.log`：`oversized request refused locally instead of direct send — core text est ~4,195,099 tok … exceeds the 1,000,000 tok window: http://127.0.0.1:18900/v1/chat/completions` |
| 归属断裂原文 | `bili.log`：`currentInitiator() threw (cannot get required service "agents" in inactive context)` |
| 压缩成功对照 | `bili.log` 20:11:42：`9449 msgs, inbound=14.0MiB, outbound=510.3KiB` + `forward POST → 127.0.0.1:18900` |
| ACP 拒绝构造器 | `~/.dsh/profiles/desktop/node_modules/billion-context/dist/agent/dsh-native.js`（`oversizeRefusal` / `unattributedOversizeRefusal` / `compactionDirectRefusal`，全 422 + `x-bili-gate`） |
| ACP 归属钩子 | 同上：`onEvent('llm/stream', (options, next) => { const sid = options?.sessionId … })` |
| ACP 压缩开关 | `…/dist/agent/dsh-compaction-gate.js`（4 行）：无条件 `provide('biliBasicCompactionPolicy')` + 按 verdict 禁用原生 compaction |
| 误判化石 | `data/scheduler-memory.json`：53 cooldowns / 52 strikes=2 / `channelQuotaGates: {}` / 53 条同一句 422 |
| 重载化石 | `data/reload-status.json`：`running: 209, reconcile: null, note: '发起重载'` |
| 真实限流（另一条路） | `data/availability.json`：`*-free` 聚合模型 `state: throttled` + `Free usage limit reached … opencode.ai/go` |
| 目录规模 | `data/chain.json` 45 条；`data/catalog.json` 含 `entries` / `kiloRows` |

## 附录 B：复现命令（只读）

```bash
# 本地拒绝次数与时间范围
node -e "const t=require('fs').readFileSync(process.env.USERPROFILE+'/.local/state/billion-context/bili.log','utf8');const m=t.match(/oversized request refused locally[^\n]*/g)||[];console.log(m.length);console.log(m[0]);console.log(m.at(-1))"

# 有没有真的撞到上游额度
node -e "const t=require('fs').readFileSync(process.env.USERPROFILE+'/.local/state/billion-context/bili.log','utf8');for(const re of [/HTTP 429/,/free_usage_limit/,/usage limit reached/i,/rate_limit/,/too many requests/i])console.log(re, (t.match(re)||[]).length)"

# 转发目的地分布
node -e "const t=require('fs').readFileSync(process.env.USERPROFILE+'/.local/state/billion-context/bili.log','utf8');const h={};for(const m of t.matchAll(/forward POST → (https?:\/\/[^\s]+)/g))h[new URL(m[1]).host]=(h[new URL(m[1]).host]||0)+1;console.log(h)"
```

## 附录 C：本次审计未覆盖 / 无法证实

1. **18900 的入站记录不存在**：独立服务不写请求日志（`data/local-runtime.log` 是另一个本地 LLM 运行时，端口 18911，与网关无关）。所以「请求没到网关」是从 ACP 的拒绝发生点（fetch 之前）+ `forward POST` 计数不增长推出的，不是网关侧直接证明。
2. **`dsh-native.js` 是压缩后的单行 bundle**：本文件引用的 ACP 逻辑来自其可读源码与运行时日志，行号（L160-161、L127）指 bundle 的物理行，不指语义结构。
3. **完整渠道调用链（18900 → 各渠道）未审计**：那在 `core/packages/standalone` 里，不属于本次任务范围；本文件只到「请求是否离开本机」这一层。
4. **`client/index.js` 只做了静态阅读**（2236 行），未逐一验证每个按钮的交互态；重点在数据面契约与 tab 结构。

---

*审计者：audit-free（只读）。本文档不修改任何 `.js`；源码变更由 Lead 负责，本文件只记录「当时的代码是什么样」以及「哪里会断」。*