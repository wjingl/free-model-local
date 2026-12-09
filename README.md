# free-model-local —— 本地私有免费模型中转

[![smoke](https://github.com/wjingl/free-model-local/actions/workflows/smoke.yml/badge.svg)](https://github.com/wjingl/free-model-local/actions/workflows/smoke.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> 仓库：<https://github.com/wjingl/free-model-local> · 许可证 MIT（上游版权见 [CREDITS.md](CREDITS.md)）
>
> 克隆后 `data/` 目录不存在是**正常的**：里面全是凭据、账号池与积分账本，被 `.gitignore` 排除，
> 首次运行时由服务自己生成（`settings.json` 会自动带一个随机 `forwardKey`）。
> 想验证装得对，先跑 `npm run smoke`（五个冒烟套件，不需要任何账号，也不联网）。
>
> 平台：**Windows**。远程配置靠 `wsl.exe` + WSL 里的 `sshfs`，其它平台没有这套东西；
> 冒烟套件在 Linux/macOS 上会跳过依赖 WSL 的断言，照常跑完剩下的部分。

把 TRAE、CodeBuddy（WorkBuddy 国内版）、MiniMax Code、OpenCode 四个工具的**你自己的账号**做成
一个多账号积分池：每日自动签到领积分、按剩余积分自动选号，对外只暴露**一个本机假接口**
（OpenAI 兼容），模型名随各工具的真实清单自动抓取更新。

在 DSH 里它以**插件**形态工作：装好即用、无感启动 —— 插件把服务核心在自己的进程内直接拉起
（不是需要单独启用的本地服务），DSH 退出时自动收干净；只有当数据目录被别的实例占用时才
转而挂接已有假接口。模型选择器里只出现**整理后的模型项**：跨工具同名模型自动聚合为一条，
内部**先按模型强弱**串成失败降链（同一个模型的多个渠道才按渠道优先级排先后，详见下文「总代理候选链」）；各工具的原始内部选项不上榜。

> 代码基线：Ebony-Vinyl/dsh-our-free-model（MIT，经 Fish-under-sea fork 恢复 CodeBuddy 渠道）。
> 已整体拆除 EAC 协付渠道、公告推送、自更新、局域网中继。全部改动清单见 `PATCHES.md`。

## 目录结构

```
free-model-local/
├── start.cmd                  ← 手动启动（管理控制台 + 假接口；OpenCode 站点模式用，DSH 用户一般不需要）
├── data/                      ← 全部私有数据：凭据、账号池、积分、账本、密钥
├── core/packages/standalone/  ← 服务本体（含 web 控制台、渠道业务包）
├── packages/dsh-free-model-local/  ← DSH 插件：进程内拉起服务 + 整理模型选择器
└── tools/
    ├── sync-opencode.mjs      ← 把假接口写进 OpenCode 模型配置（opencode.json）
    ├── install-dsh.mjs        ← 把 DSH 插件装进 ~/.dsh/profiles/desktop
    ├── smoke-dsh-plugin.mjs      ← 用 stub ctx 冒烟测试插件全链路（拉起→整理→降链→卸载）
    ├── smoke-client.mjs          ← 用假 React 跑设置页组件，抓引用错误与数据形状
    ├── smoke-session-queue.mjs   ← 队列插件：排序、上限、续发握手
    ├── smoke-prompt-history.mjs  ← 提示词历史：分会话隔离、迁移、日志回填
    ├── smoke-remote-workspace.mjs ← 远程配置：路径解析、凭据托管、路由外壳、浏览器半体
    └── smoke-dsh-adapter.mjs     ← 不开 DSH 直接冒烟测试协议翻译
```

## 快速上手（DSH 插件模式，推荐）

1. **安装插件**：跑一次

   ```powershell
   node tools\install-dsh.mjs
   ```

2. **完整重启 DSH**：完全退出并重新打开。**只刷新页面不够**：宿主在进程启动时扫描并缓存每个包的
   `dsh.client` 客户端半身（缓存键是包名 + 解析基点，进程内不会失效），所以新增或改动插件包只有
   重启进程才会进入页面的插件表。插件随宿主自动拉起服务 —— 无需 start.cmd、无需配置 API 地址
   （自动用 `data/settings.json` 里的 `forwardKey` 接好）。
3. **登录账号**：首次运行在 DSH 日志里找管理页面一次性登录链接（10 分钟内有效；过期后在
   设置页「概览 → 打开管理控制台」用 `data/settings.json` 里的 `forwardKey` 作为登录令牌进入）→
   「白嫖渠道」各渠道卡 → 用你的 TRAE / CodeBuddy / MiniMax / OpenCode 账号登录，
   支持**每渠道多账号**。未登录渠道的模型会在登录后自动出现在选择器里。
4. **选模型 / 看状态**：对话模型选择器里只出现一个条目 —— **「本地免费总代理」（free-proxy）**，
   请求按链路自动降级。打开 **DSH 设置 → 侧栏「本地免费模型」**（同一页面也挂在
   **设置 → 插件 → 本地免费模型 → `free-model-local` 行 → 配置** 按钮上）的详情页，五块内容都是实时数据：
   - **概览**：服务模式（进程内 / HTTP）、假接口地址、管理控制台入口、目录同步时间、账号接入数、
     总代理候选数；
   - **候选链路**：总代理背后逐条候选（模型、渠道、可用性、TTFT、冷却、上下文），每条可单独「实测」，
     手写链路时逐来源回显命中数与无效项；
   - **渠道账号**：按供应商分组的真实账号池 —— 每个供应商卡头显示该渠道积分合计并带「刷新积分」
     按钮（`usage.badge` 直查上游，失败如实显示错误、不填假数），每个账号行**直接列出**积分胶囊与
     各积分包明细（名称 + 剩余/总量，超过 4 个显示「另 N 个包」，不需要悬停也不进网页控制台），
     可直接改名、启停单账号、上下移（决定自动选号优先级）、
     重置单账号 / 整渠道限流，导出与导入账号备份（导入是**整体替换**，会二次确认）；
     顶部是**每日签到**卡：开关「每日自动签到」、看今日是否已签到、点「立即签到」立即领取积分
     （立即签到会直接对每个已登录渠道调用 `credits.claimAll`，不受「今日已签到」短路，
     并逐个账号回显结果：已领取 / 今日已领 / 待开通 / 无接口 / 失败，汇总成「本次领取 N 个账号」）。
     没有签到接口的渠道如实显示「无签到接口」，未在官方客户端开通的账号显示「待开通」并给出开通提示，
     不会伪造领取结果。
     新增账号（OAuth 登录）仍需跳管理控制台完成，插件不代填凭据；
   - **模型目录**：按渠道分组的卡片（组头显示渠道名、条数、可用/暂不可用/链上条数，可逐组展开收起），
     组内按可用性排序、可搜索与过滤，这样 500+ 条目录不会铺成一整张长表；
   - **设置**：`proxyOnly`、`chainPolicy`（`auto` / `accounts` / `public`）、`maxChain`、`links`、
     `showLanes`、`dataDir`、`port`，保存后宿主按新配置重新应用插件并重算链路。
   设置页里的数值全部来自服务当前状态，模型目录会随各家免费额度伸缩（例如某个渠道额度用尽后
   该渠道行会变少），不要把它当清单。设置页通过宿主同源路由 `POST api/free-model-local` 取数
   （DSH 的原生 remote 装配只认构建期声明的命名空间，第三方插件无法注入自己的服务）。

   开发时的刷新：本插件自带热重载，不依赖任何第三方刷新插件。设置页（含侧栏「本地免费模型」）
   有「重载插件（热更新）」按钮，它走宿主 `hmr` 服务 `runExclusive(reconcileProfile(...))`，
   把改过的宿主代码换进正在运行的进程，**不会中断正在进行的对话**（客户端会先回响应再拆自己）。
   Agent 侧也可以直接调数据面 `plugins.reload` 达到同样效果。

   点完按钮**能自证到底装没装上**，不是只回一句「已提交」：宿主侧比较「加载时记录的构建戳」与
   「磁盘现在的构建戳」（`index.js:<mtime>:<size>`），客户端侧逐个比对 `graph().entries` 里每个
   bundle 的 rev 前后是否真的变了。四种结果写进 `data/reload-status.json`，也显示在按钮下面：

   | 状态 | 含义 |
   | --- | --- |
   | `asked` | 已排队重组，新实例还没起来写回执（再等 1–2 秒） |
   | `installed` | 新代码真是当前运行的代码（`build.loaded === build.disk` 且 `bootedBuild` 一致） |
   | `ghost` | 报了「已提交」但加载的还是旧构建 —— 界面直接说没装上，不说谎 |
   | `adopted` | 重组没换实例（rev 未变），但磁盘构建与运行一致，按「已采纳」计 |

   实测（2026-11-11）：点一次返回 `running:216`、`clientChecked:100`、`clientRebuilt:[]`；
   约 4 秒后 `status.build.loaded` 从 `index.js:1794405431088.6184:228381` 变为
   `index.js:1794406222720.5452:228850`（与 disk 同值、`stale:false`），
   `reload-status.json` 写回同一个 `buildLoaded` + `note:"宿主重组完成"`，状态 `installed`。

   **`clientChecked:100 / clientRebuilt:[]` 是正常结果，不是失败**：客户端 bundle 由 HMR 每
   500 ms 轮询 `stat`，保存 `client/index.js` 后它通常已先行换新，等到点按钮时 rev 早变过一轮，
   这里自然「没得再变」；宿主侧改动由上面的 `installed` 自证。

   注意：热重载只换宿主/插件代码，**不会重建浏览器页面**；改**客户端**代码（`client/index.js`）
   后仍需浏览器自己刷新一次页面（Ctrl+R），这是浏览器侧行为，插件无法代劳。
   卸载旧的外部刷新插件（`dsh-unlag`）不会影响本插件。

   签到节奏：服务端在启动约 30 秒后自动跑一次（`<data>/channel-pack/auto-checkin.json` 记录
   `enabled / lastDate / lastResult`），插件每 30 分钟检查一次并在「今天还没签到」时补触发，
   **并且会自己再逐渠道调一遍 `credits.claimAll` 补漏**（服务端的自动签到会漏渠道：实测
   2026-11-07 它把 qodercn 报成「2 个未开启」，直接 claim 却给 `qodercn-4e1619ab` 领到了 +100）。
   所以进程跨过午夜也能自动领到当天积分；关掉「每日自动签到」后两侧都会跳过。
   想临时看到各渠道原始条目，把设置里的 `proxyOnly` 关掉或打开 `showLanes`。

  > **不要依赖服务端的「今日已签到」标记。** 它有两个硬缺陷（`core/packages/standalone/channels/business.mjs`
  > 里的 `createAutoCheckin`）：
  >
  > 1. `isAutoCheckinExcluded(provider) => provider === ZCODE.id` —— **zcode 被整条排除**在自动签到
  >    之外，界面上那句「需手动签到」是它写死的文本，不是真的需要你手动点。
  > 2. `shouldMarkToday(totals) => totals.coversToday > 0` —— 只要**任意一个**渠道领到或已领过，
  >    当天就整体记「已完成」，之后不再重试；某个渠道首轮失败就永久漏掉。
  >
  > 所以插件另建自己的每日标记 `<data>/checkin-tail.json`（`readCheckinTail` / `writeCheckinTail` /
  > `utc8Today`，`CHECKIN_TAIL_MAX_ATTEMPTS = 8`），判据是「今天既没有失败、**也没有待开通**」才算
  > 彻底收工；只要还剩 `failed` 或 `inactive`，最多再补 8 轮。设置页签到卡下方会多出一块
  > 「插件补漏」逐渠道回显 —— 那里能看到 zcode，也能看到每个渠道真实的原因。
  >
  > 实测：2026-11-11 首次补漏就把 zcode 的 1 个账号签成「今日已领」（服务端永远不会做这件事）；
  > 当天 `attempts` 因 2 个待开通账号而继续累加，等你在官方客户端开通后，下一次巡检会自动领到。

### 要不要在本地装官方客户端？

**只有 Qoder 例外，其余都不需要。** 账号凭据全部存在本插件自己的
`<data>/channel-credentials.json` 里（`core/packages/standalone/channels/credentials.mjs` 文件头写得很
清楚：「独立应用凭据仓库……**从不读取 DSH 文件**」）。全仓 grep `APPDATA / LOCALAPPDATA / homedir`
只剩两处，都不是硬依赖：

| 位置 | 用途 | 删掉客户端会怎样 |
|---|---|---|
| `qoder` 读 `%APPDATA%/Qoder/SharedClientCache/cache/machine_token.json` | 可选机器头 | 没有也能领，只是少一个设备标识 |
| `zcode` 找系统 Edge/Chrome 铸 captcha | 签到领积分要过阿里云 captcha | 与 zcode 客户端无关，只要系统有 Edge 就行 |

`zcode` 旧实现会去解密官方客户端的 `~/.zcode/v2/credentials.json`，那段**已经被整体删除**
（`channels/business.mjs:52380` 的注释留了记录），现在凭据只有一个来源：插件自己存的那份。
所以本机装的 ZCode / OpenCode / MiniMax 客户端**对签到没有任何贡献**，可以删：

| 已装客户端 | 占用 | 能否删 |
|---|---|---|
| `~/.zcode` | 6.9 G | 能。zcode 账号已存在 `channel-credentials.json`，重登走设置页「登录新账号」的 zcode OAuth |
| `%APPDATA%/ZCode` | 1.2 G | 能。只是缓存与 session |
| `%LOCALAPPDATA%/Programs/ai.opencode.desktop` | 843 M | 能。仓库里**完全没有引用**这个路径，opencode 走 `sk-` key 或匿名槽 |
| `%LOCALAPPDATA%/MiniMax` | 4 K（空壳） | 能。minimax 凭据在插件里，续期走 refresh_token |

**唯一必须装一次的是 Qoder 客户端**：qoder 与 qodercn 各有一个账号显示「待开通」，原因是 Qoder
服务端要求该账号**先在官方客户端登录一次**才开通每日 100 Credits（`NOT_ACTIVATED_HINT`，
`channels/business.mjs`）。这不是插件能代劳的步骤 —— 装一次 Qoder、登录那两个账号、确认
能看到额度，之后就可以卸载；插件每天会自动领。

### 怎么证明「签到真的签到了、积分真的进了」

`credits.claimAll` 的返回值对「今天已签到」是幂等的 —— 重复调用一样返回成功，光看它分不清
「真领到了」和「早就领过了」。本插件用两条硬证据：

1. **签到前后余额差**：`checkin.run` 在逐渠道 claim 之前和之后各读一次 `usage.badge`，
   逐账号对账；界面「渠道账号」页的签到卡会显示「余额核对：真正到账 +N 积分」与每个账号的
   `before → after`。余额接口这轮读不到时如实显示「无法用余额核对」，不会拿 `claimed` 顶替。
2. **积分包明细**：`node tools/checkin-proof.mjs trae lobsterai qodercn` 直接打印每个账号的
   奖励类积分包（签到奖励 / 每日登录奖励）的 `剩余/总量` 与到期日 —— 只要有一条到期日在几天内
   的新包，就是那天真签到了。这个脚本只读不写，可以随时复验。

> 已实测的结论（2026-11-07）：TRAE 三个账号每个都有 6 条「签到奖励」包（到期日 11-30 / 12-03 /
> 12-05 / 12-06×2 / 12-07），lobsterai 三个账号各有 4~6 条「每日登录奖励」，qodercn 那个「待开通」
> 的账号在手动 claim 后从 900 涨到 1000。剩下 2 个 qoder 账号必须先用 Qoder 官方客户端登录一次，
> 插件侧无法代做（服务端明确返回「尚未在 Qoder 侧开通每日领取」）。

## 快速上手（OpenCode 站点模式，可选）

只在想把模型池供给 OpenCode 而不开 DSH 时需要：

1. **启动服务**：运行 `start.cmd`，控制台打印管理链接与假接口地址 `http://127.0.0.1:18900/v1`。
2. **登录账号 / 每日签到**：同上（默认开启自动签到，UTC+8 日期算法；「渠道用量」区可看积分）。
3. **接进 OpenCode**：服务运行时跑一次

   ```powershell
   node tools\sync-opencode.mjs
   ```

   它会在 `~/.config/opencode/opencode.json` 新增 `local-free` 供应商（**不碰你已有的任何
   供应商**，改前自动备份），模型列表来自假接口。各工具下次推送新模型后，重跑本脚本即适配。

## 整理接口（模型选择器的聚合规则）

- **只聚合渠道前缀行**：`trae/…`、`codebuddy/…`、`minimax/…`、`opencode/…` 四类前缀的原始行，
  去掉 `-free`、`:free`、`-auto`、`-preview` 等后缀后按归一化名分组 —— 同名即同一条整理项。
- **整理组内链序即渠道优先级**（组内成员是同一个模型的不同渠道）：默认 `trae → codebuddy → minimax → opencode`，可在
  `data/curator.json` 的 `channelPriority` 改。链内降级语义与上游 combo 一致：候选 25 秒静默即
  换路、思考增量不算"开始回答"、提交前失败的链接冷却 15 分钟，调用方全程无感。
- **提交后断流也能无缝接上**：如果上游在已经吐出正文之后断流（额度耗尽、`upstream stream ended
  before a completion event`、连接重置），插件会把**已输出的正文作为 assistant 前缀**交给下一条
  候选继续写，并在回答里插一行小字（`*（上一段上游中断，已切到 trae/xxx 续写）*`）说明实际在用的
  渠道模型；前缀被上游原样重放时会自动去重。设置页 `showSwitchNotice` 可关掉这行小字。
  整条链都试完仍无候选时，保留已输出的回答并按正常结束收尾，不再把整轮打成错误。
- **换路小字一轮只插一次**：只有「已经吐过正文、又被上游截断、需要换下一跳续写」才提示，而且
  一轮回答最多提示一次；首条候选静默失败后换到的下一条不算切换（那只是「第一个真正干活的模型」）。
  想看当前在用哪个模型，看会话上方的常驻胶囊即可，它是 2 秒轮询的真实状态。
- **单轮最多尝试 4 条候选**：每次换路都要把整段上下文重发一遍（长对话动辄十几万 token），
  所以插件给每轮设了硬上限（`MAX_CANDIDATES = 4`），同一候选在一轮里也只真正调用一次。
  这是防止积分被「一条长链从头试到尾」烧干的护栏，不是渠道不够用。
- **公共车道不聚合**：匿名车道与 Kilo 免费池（`kilo-auto/free` 等）是全网共享池而非自有账号
  积分，按原样单独上榜（不并进同名整理项）。
- **手工定制**：`data/curator.json` 支持四项 —— `channelPriority`（渠道优先级）、
  `modelPriority`（**模型优先级**，从强到弱写模型名，如 `["glm-4.6", "deepseek-v4-flash"]`；
  自动候选链的主排序轴，渠道只在**同一个模型**的多个渠道之间决定先后）、
  `pools`（`{"名字": ["trae/glm-4.7", "minimax/K2.5"]}`，上榜为 `pool:名字`）、`hidden`（隐藏指定条目）。
- 原始 id 仍可通过 resolveModel 直达（兜底），只是不进选择器榜单。

## 候选链路（data/chain.json）

- **谁说了算**：设置页手写的 `links` > `data/chain.json` > 自动链路（渠道账号 → 公共车道）。
  前者是「配置」，后者是「数据」——改完 `data/chain.json` 只要点一次全局刷新/刷新数据就生效，
  不用重载 DSH 配置层。
- **文件格式**：`data/chain.json` 就是一个数组，元素是目录里的原始 id（`渠道/模型`），顺序即优先级：

  ```json
  ["trae/deepseek-v4.1-flash", "trae/DeepSeek-V4-Pro-Official", "minimax/MiniMax-M3"]
  ```

  也接受 `{"links": [...]}` 包裹写法。目录里没有的 id 会被跳过并给出警告，不会让整条链失效；
  文件里写多少条就走多少条（上限 64），不受设置页 `maxChain` 截断。
- **当前这条链**：54 条，四梯队降序 —— ① DeepSeek Flash 家族（用户点名优先，快且便宜）
  ② 旗舰推理（V4-Pro / qwen3.8-max / kimi-k3 / glm-5.3 / MiniMax-M3 …）③ 通用中坚（各 flash / plus /
  turbo / code 档）④ 公共免费车道（nvidia / kilo / cohere / openrouter / reflection … 不烧自有账号积分）。
  每条都经过真实联网探测（128 个在线模型逐个发请求，57 个可用），不可用的当场剔除。
- **目录塌陷自愈**：服务的渠道目录偶尔只报核心行 + 少量渠道行（`cline` 461 → 3），这时链里大批 id
  匹配不上。插件检测到「`data/chain.json` 里有 id 不在当前目录」就自动打一次管理面模型刷新，
  让服务重扫渠道目录后重拉一次（每分钟最多一次），不用人工点刷新。
- **不放进链里的**：`code-review-judge`、embedding、rerank、OCR 等专用模型（不是对话模型）——
  `code-review-judge` 曾排在链首，单轮就能吞掉上千万 token，是「积分一下烧干」的主因之一；
  `cline/cline-pass/*`（返回 403 未订阅）、`opencode/*`（免费额度已限流）、`zcode/*`（当日额度用尽）、
  `qoder*/*`（需要先在官方客户端登录一次）。

## 会话里的「实际在用哪个模型」

- **常驻小字**：页面顶部居中的一枚胶囊，**一直在**。它先读会话**真实选中的模型**：如果会话用的是
  别的供应商（例如 `deepseek-account · deepseek-flash`），胶囊如实显示那个 `供应商 · 模型` 并标
  `运行中`/`直连`，绝不再挂着一个过期的「free-proxy 尝试中」。只有会话确实选中本插件时，才显示
  当前**真实发起调用**的免费渠道 `渠道 · 模型`（例如 `minimax · MiniMax-M3`），状态为 `尝试中`
  （已发起、还没吐字）/`生成中`（开始返回内容）/`待命`（这一轮已结束，保留上一次真实调用便于对照）。
  不再有「多久没心跳就隐藏」的规则——思考、工具调用阶段本来就没有正文心跳；而插件热重载会让宿主
  状态瞬时归零，所以 `activeModel` 会落盘到 `<dataDir>/active-model.json`，刷新插件后胶囊照旧显示
  上一次真实调用。悬停可看完整 id、状态、时间与最近 8 次切换记录。
- **换路小字**：真正的切换仍在对话里插一行（见上节 `showSwitchNotice`）——一次是事件，
  胶囊是状态，两者互补。
- **全局刷新按钮**：主界面右上角（会话头部的工具行，和 `open-in-app` 等图标并排）有一枚 `⟳`，
  悬停提示「全局刷新」。它不属于任何页面，**任何会话里都能点**，语义就是**重启一次 DSH**，但不会
  打断正在执行的任务：
  1. 客户端：`clientModules.rebuilt(id)` 把每个已加载 bundle 从磁盘重算一遍，宿主通过 SSE
     `/plugins/events` 推 `rebuilt {id, rev}` 帧，页面里的模块被热替换——**不用再按 Ctrl+R**；
  2. 宿主：`hmr.reconcileProfile(requiredIds)` 只重启「文件真的变了」的插件条目，其余条目和正在跑
     的 Agent turn 都继续运行。
  数据面方法是 `plugins.reload`，返回 `{ scheduled, running, clientRebuilt, note }`。
  点击后字形变成 `…` → `✓`（失败为 `!`）。设置页「本地免费总代理」标题旁只保留 `刷新数据`
  （那是刷新本插件自己的目录与积分，不是全局能力）。
  实测（活宿主）：`plugins.reload` → `98 个客户端 bundle 重算 + 215 个插件条目保持运行`。

  **它会自证生效，而且证据是跨进程的**（v1.12.0 重做）。早先的两个「证据」其实都是假的：

  1. `clientRebuilt` 只有长度没有内容 —— `clientModules.rebuilt(id)` 在 rev **没变**时也会返回 rev
     （内部 `if (rev === record.entry.rev) return rev`），所以旧数组长度永远等于全部 entries（99），
     调用过 ≠ 重载过。现在改为：调用前后各取一次 `graph().entries` 的 `Map(id → rev)`，
     只有 **rev 真的变了** 的 id 才进 `clientRebuilt`，同时回报 `clientChecked`（一共查了几个）。
  2. 重载会重启插件自己，内存里的记录必然清零 —— 直接读 `plugins.reloadStatus` 只会拿到空表。
     现在发起重载、`reconcileProfile` 成功/失败时都写一份 `data/reload-status.json`（原子 rename），
     插件重新加载后用新的 `LOADED_AT` / `LOADED_BUILD` 去比对这份磁盘记录，得出三种结论：

     | `previous` 字段 | 含义 |
     | --- | --- |
     | `asked` | 磁盘上的 `index.js` 与当时加载的不同 → 这一轮确实有新代码要装 |
     | `rebooted` | 记录之后有**新实例**起来（`bootedAt >= at`）→ 重载真的重启了插件 |
     | `installed` | `asked` 且 `rebooted` 且新实例自报的 `bootedBuild` **就是磁盘那份** → 新代码真的装上了 |
     | `ghost` | `asked` 但没有新实例以磁盘那份起来 → 点了刷新却没装上，必须重启 DSH |
     | `adopted` | 这条记录不晚于本实例的载入时刻 → 本实例正是那一次重载装进来的 |

  **v1.13.0：自证改成跨进程握手。** 新实例载入时把自己的 `bootId` / `bootedAt` /
  `bootedBuild` 写回同一份记录；旧实例随后的 `reconcileProfile` 收尾（`then`/`catch`）
  写盘时会**保留**这些字段，也不会用旧记录覆盖更晚发起的那一轮。必须这样做的原因很具体：
  重载会重启本插件，旧实例的 `.then` 常在新实例启动**之后**才执行，早先它用空值把新实例的
  自证盖掉，于是界面永远停在「发起重载」——这正是「点了刷新没反应」的机械原因。
  活宿主实测（v1.13.0）：

  ```json
  {"prevNote":"宿主重组完成","asked":true,"rebooted":true,"installed":true,"ghost":false,
   "bootedBuild":"index.js:1794402504760.5112:220296","disk":"index.js:1794402504760.5112:220296"}
  ```

  `plugins.reload` 现在返回 `{ scheduled, running, clientRebuilt, clientChecked, build, note }`，
  `note` 会直说「X/Y 个客户端 bundle 的 rev 真的变了并热替换」。按钮点完先拿这个返回值，
  再轮询 `plugins.reloadStatus` 直到 `reconcile` / `error` 有值（最多 10 秒），然后才报结论；
  客户端 `describeReload()` 会把「客户端换了几个 / 宿主替换了几个模块 / 有 N 条告警 /
  本插件跑的是磁盘上的新代码」一次说清。活宿主实测两轮：
  `{"asked":true,"installed":true,"ghost":false,"adopted":true,
  "buildLoaded":"index.js:1794393072383.9824:202679","buildDisk":"index.js:1794393306358.0708:202784"}`。
- **思考深度**：设置页「思考深度」四档 —— `自动适配`（默认）/`浅（快速响应）`/`中（平衡）`/
  `深（长思考/高输出）`。它写进 `thinkingDepth` 配置，插件在每次调用前把它映射成该模型实际接受的
  参数（`reasoning_effort: low|medium|high` 与 `max_tokens: 4096|8192|16384`），并**不覆盖**上游
  已经显式传入的同名字段。换模型时档位跟着配置走，不需要为每个渠道单独记一遍。
- **兜底不报错**：整条候选链一个字都没产出时，插件会忽略冷却把整条链再跑一遍；仍然失败也不会
  抛出「候选链耗尽 · 运行失败」，而是给一句可读说明并正常收尾。**新版不再要求你重发**：
  如果失败原因属于「请求根本没离开本机」（ACP 本地门的 422：超窗 / 无归属 / 代理没起来），
  插件会当场把历史折叠掉并换候选重试（见下一条），只有在确实所有上游都拒绝时才给说明，
  且说明里会写清「不是队列卡住、不是额度烧干」。
- **本机门 422 的自愈（v1.13.0）**：以前四个渠道同时报 422，看上去像"渠道全烧干"，实际上四条候选
  一次都没到上游——是本机 billion-context 的接管门在发请求之前拒绝了**超窗/无归属**的请求体
  （实测日志：core text est ~4,195,100 tok 超过 1,000,000 tok 窗口，106 条本地拒绝）。
  现在这条路径被单独分类（不看文案看 `x-bili-gate` 头，文案换版也不会再误判）：
  - 本地门拒绝 → **冷却 0、不计连续失败**，绝不把渠道押进 6 小时黑名单（旧版会把 53 个候选在
    13 秒内误判 model-dead 6h）；
  - 发请求**之前**就按同一口径量体（UTF-8 字节 / 4 × 1.14），超预算先把中段折叠成一条摘要
    （切线只落在 user 边界，不会切断 tool_call/tool_result 配对），再发；
  - 真被挡回来 → 同轮内退避 1.2s、用更狠的预算（45%）再折一次并重跑候选（最多 1 轮）；
  - 结果：同一轮内自愈，用户不需要重发。
  另外 `free-proxy` 自己永远不会成为候选——目录还没同步好时用「最近一次已知的代理链」兜底，
  避免把代理名再发回服务端（那会得到 `model "free-proxy" not found` 或直接断流）。
  极端情况下候选表暂时为空（例如刚全局刷新、渠道目录还在同步），插件会**自己重取三次目录**
  （间隔 0.8s / 1.6s / 3.2s，免费池冷启动常见 1–3 秒窗口），仍然为空才回一句
  「总代理这边还在同步渠道目录」，正常结束而不是把这一轮打成失败。这一句是陈述事实，
  不是让你再发一次：下一轮会自动重新解析候选。
- **专用模型不上链**：目录里混着 `code-review-judge`、embedding、rerank、OCR 这类非对话模型，
  拿它们当对话候选只会白等，整理候选链时会直接剔除（剔空才退回原样）。
- **忙碌时发送**：排队是 DSH 原生能力，不需要插件实现。运行中按 Enter 默认进入队列
  （输入框上方的队列条目可编辑 / 删除 / 插话发送），在 设置 → 通用 → 「忙碌时 Enter」里可切
  成「插话发送」（steer）。本插件不拦截你的发送，也不自建队列。

## 把免费额度轮流用上，同时守住缓存

服务端选号（`AccountPool.getAvailableAccount`）是**严格按账号池的手动顺序取第一个可用账号**，
并且会自己跳过「额度见底 / 被限流」的账号。所以「前面的账号用到见底、后面的账号顶上」
本来就是服务端行为 —— 插件要保证的不是「把顺序每轮洗一遍」，而是两件事：

1. **顶上来的是还有额度的那个**，不会因为顺位第一见底了就一直卡在那里；次日签到到账后，
   第一顺位恢复可用，**立刻回到首位**（额度轮流，不是降级）。
2. **在用的账号不随便挪位**。每换一次账号 = 换一套上游凭据，上游前缀缓存随之归零，
   长会话一次几万 token 要重新编码。旧版按「今天谁用得少谁先上」平摊，等于每轮抓阄，
   省下的免费额度还不够烧掉的缓存 —— 现在改成**额度轮流**。

设置页 → 设置 → **智能调度**里的开关 **「额度轮流（前一个见底再换下一个）」**（默认开启，
键名沿用 `autoBalanceAccounts`，老配置不用迁移）做的就是这件事。插件读 `usage.badge`
（谁还有额度）+ `usage.tokenLedgerHistory`（今天谁用了多少），用服务端自己的
`account.reorder` 维护顺序：

1. **按额度档位分组**：还有额度的（档 0）→ 查不到余额的（档 1）→ 已知为 0 的沉底（档 2）；
2. **在用的账号只要还有额度就钉在首位**（缓存保持热，连续对话不重编码）；
3. 它见底/限流后，顶上来的按**余额降序**选 —— 让下一个账号一次吃到见底，把换号次数压到最低；
4. `usedToday` 只在「同档余额打平」时做次要 tie-break，不再主导换号。

实测数据说明了「每轮换号」的代价：trae 三个账号的历史累计是
`f28c1b1e` 8080 万 / `688643da` 4180 万 / `b9210fef` 0 token —— 早期按用量平摊确实把
第三个账号激活了，但每轮都在换上游凭据；改成额度轮流后，同一个账号会连续吃满，
只在真的见底时才换人，缓存命中明显更稳。

三条保守边界：余额**查不到**的账号不当作 0（夹在「已知有额度」和「已知为 0」之间，
宁可去试也不因一次查询失败就把账号打入冷宫）；只有启用账号 ≥ 2 的渠道才重排；
顺序没变就不调 RPC（每 10 分钟最多调一次，不白写盘）。

渠道账号页每行会显示 **「第 N 顺位」** 与 **今日输入 token**，所以「现在谁在用」是能直接看出来的：
顺位第一就是服务端当前取号的那个账号。它见底之后，下一轮刷新会把它挪下去、把还有余额的顶上来。

## 输入区助手分成两个插件

以前「↑/↓ 翻历史」和「待发队列」挤在同一个插件里，改队列就得动历史、装队列就得连带历史。
现在拆成两个能各自安装、各自卸载的包：

| 插件 | 管什么 | 数据 |
| --- | --- | --- |
| `dsh-prompt-history` | 右侧栏「历史提示词」栏目（按对话隔离、可上下滚动）、输入区 `↺` 与 `↑`/`↓` 回填、老会话回填 | `data/prompt-history.json` |
| `dsh-session-queue` | `⇥ 数字` 待发队列、`⤓` 存草稿、`⏵` 继续、跑完自动接着发 | `data/pending-queue.json` |

两者不互相 `require`、不共享数据面命名空间，也不共享宿主订阅：历史插件只碰
`session/event` 的 `user/message`，队列插件完全不订阅会话事件（`packages/dsh-session-queue/index.js:13`
写明「本插件不再订阅 session/event、不再读写 prompt-history.json」）。装哪个都行，装在一起也不冲突。

```bash
node tools/install-dsh.mjs dsh-prompt-history   # 只装历史
node tools/install-dsh.mjs dsh-session-queue    # 只装队列
node tools/install-dsh.mjs                      # 缺省仍装 dsh-free-model-local
```

装完要在 `cordis.patch.yml` 补一条（安装脚本只提示、不代改配置）：

```yaml
- id: prompt-history
  name: dsh-prompt-history
```

### 队列侧按钮（`dsh-session-queue`）

输入框右侧（模型选择器旁边）多了一组小按钮：

| 按钮 | 作用 |
| --- | --- |
| `⇥ 数字` | 待发队列条数；点一下就把队首取进输入框并发出去 |
| `⤓` | 把当前草稿存进待发队列（草稿非空时才出现） |
| `⏵` | 草稿为空且空闲时发一句「继续」，这一轮跑完自动按队列接着发 |

### 历史侧：右侧栏独立栏目 + ↑/↓ 回填（`dsh-prompt-history` v0.2.2）

历史不再弹浮层。它现在是右侧栏里的一栏（kind `prompt-history`），正文注册在
keyed 席位 `sidebar.right.pane.tab`（key = 页类型 id `local.dsh-prompt-history`），
标题注册在 `sidebar.right.pane.tab.title`；页类型本身注册进 `ctx.sidebarRightTabs`
（`priority: 'extension'`，另给一张 guide 卡，侧栏「+」里能直接开）。

| 入口 | 行为 |
| --- | --- |
| 侧栏「+」→ 历史提示词 | 打开这一栏，看到**本对话**说过的话 |
| 输入区 `↺` | 刷新并打开同一栏 |
| 输入框按 `↑` | 取最近一条填进草稿，并**打开侧栏高亮那一条**（不再弹浮层） |
| 继续 `↑` / `↓` | 往上翻更早的 / 往下回到更新的；翻过头就清空草稿 |

- **按对话隔离**：每句都带 `session.header.id`，不同对话各存一格，互不串味。
  栏内下拉可回看其他对话的记录（只读，避免误把别处的句子填进来）。
- **可上下滚动**：列表容器 `overflow-y: auto`；键盘翻到屏幕外时 `scrollIntoView({ block: 'nearest' })`
  会跟着滚，不用手动拖滚动条。
- **点一条就填进输入框，不会自动发送**：看得见、能改、确认后再按 Enter。
  侧栏 tab 的 props 里没有 `inputActions`（那是输入区的），所以点选走插件内部一条小频道，
  由输入区的助手代为 `setDraft`。
- 键盘监听挂在 `document` 的**捕获阶段**并 `stopPropagation`，所以不会和编辑器自己的方向键抢：
  只要草稿里还有字，`↑` 就仍然是编辑器行为（移光标），不会突然变历史。
- **记录点在宿主，不在输入框**：对话真正提交后，宿主侧订阅 `session/event` 的
  `user/message` 事件再落盘。之前挂在客户端的 `phase === "submitting"` 上是个真 bug —— DSH 普通发送
  走 `beginDetached()`，phase 恒为 `plain`，只有 `/命令` 才会到 `submitting`，所以正常打字的提示词
  一条都记不下（历史永远是空的，`↑` 自然「没反应」）。现在只收 `source.kind === 'user'` 的消息，
  模型消息、运行时上下文注入、审批回复、插件注入全部忽略。
- **空历史时按 `↑` 会先回读一次**：以前列表为空就直接弹「还没有历史提示词」，连数据面都没问。
  现在先 `history.list()` 再判断，并且条件反射式 `preventDefault`（Lexical 也在听方向键）。
- **打开就是满的（v0.2.1）**：会话里的记录**以会话日志为准**。宿主钩子在某些 DSH 版本上拿不到
  `source.kind === 'user'` 的用户消息（被 `ptc-mode` 这类注入源盖住时尤其明显），所以
  `history.list` 发现「这一格是空的」会**当场从本会话日志回填一次**（同一会话 30 秒内只试一次，
  免得面板 8 秒轮询反复解压日志），返回值里带 `autoBackfill: N` 告诉客户端这次补了几条。
  `status.historyHook.skipped` 是**跳过原因直方图**（如 `{"source.kind=ptc-mode":7}`）、
  `lastSkip` 是最后一条的形状凭据（`reason | keys=… src=… parts=…`）：`candidates` 涨而
  `recorded` 不涨时，一眼看出是被哪条规则挡下的，不用猜。
- **老会话可以回填**：`history.backfill` 从 `~/.dsh/sessions/<项目>/session-*/session.v4.jsonl.zstd`
  里捞出历史 `user/message`（zstd 是多帧拼接，按 magic `28 b5 2f fd` 切帧逐帧解压），倒序去重取最近
  40 条；首次启动历史为空时自动跑一次，侧栏与设置页都有 **「从会话日志回填」**
  可以手动再来一遍（回填只补新的，不会把已有条目冲掉；找不到本对话的日志时给
  「这个会话还没有可读的日志（可能刚开），先发一句就有了」而不是报错）。
- **打开空的对话格会自动补一次（v0.2.1）**：会话日志才是真相。`history.list` 发现这一格是空的，
  就当场按 `sessionId` 从日志回填一次并返回 `autoBackfill: N`；同一会话 30 秒内只试一次，
  免得面板 8 秒轮询把 zstd 日志反复解压。这样即便事件钩子某天漏收（不同 DSH 版本给用户消息
  打的 `source.kind` 不一样），打开侧栏也看得见内容，而不是一句「还没有记录」。
- **记录链路有自检计数**：`status.historyHook` 报 `events / candidates / recorded`，
  外加 `skipped`（按挡下原因分类的直方图）与 `lastSkip`（最近一条的 `dataKeys / sourceKind / partTypes`）。
  `candidates` 涨而 `recorded` 不涨时，看一眼 `skipped` 就知道是被哪条规则挡的——
  `source.kind=ptc-mode` / `tool-jobs` / `time-context` 这些都是插件注入，本来就该忽略；
  真实的用户输入 `source.kind` 是 `user`。
- **载荷形态两种都认**：`event.data` 既可能是 message 本体（会话日志里就是这样），
  也可能外面再包一层 `{ message }`；`content` 既可能是 parts 数组，也可能是纯字符串。
  这一页属于 `dsh-prompt-history` 自己（`ctx.slots.inject('settings.section', …)`），
  队列插件卸载后它照样在，反之亦然。
- 同一句话重复发送只累加 `×次数`（只在同一会话内累加），不会堆出一堆副本。
- **机器说明不算「说过的话」（v0.2.2）**：免费链整轮没接上时，插件会给这一轮追加一段可读说明
  （`（免费渠道这一轮都没有接上：…）` / `（这一轮没能通过本机上下文门…）`）。它和用户紧接着打的下一句
  常常**粘成同一条消息**，以前会被当成用户输入记进历史（实测 6 条，最长 763 字）。现在写入、回填、
  读盘三条路都过 `cleanPromptText`：按括号配平把整段说明剪掉，只留用户自己那半句；剪完只剩标点就整条丢弃；
  老版本已经写进盘的脏句在下次读盘时自动洗净（`normalizeItems` 里做，顺带去重）。
  侧栏里双击一条即可删除。
- **存储是 v2、按会话分桶**（`data/prompt-history.json`）：

  ```json
  { "v": 2, "updatedAt": 0,
    "legacy": [],
    "buckets": { "<sessionId>": { "sessionId": "", "title": "", "updatedAt": 0, "items": [] } } }
  ```

  每桶最多 200 条，整体最多留 100 个会话（按 `updatedAt` 丢最老的）。
  v1 那版是全局一条流水账，读到就整批搬进 `legacy` 并立刻回写 v2 —— 不硬塞进任何会话；
  侧栏会提示「升级前还有 N 条全局记录」，点 **「并入本对话」** 才搬进当前对话。

### 队列：DSH 意外关掉也不丢

队列条目落在 `data/pending-queue.json`，每次增删改都立刻写盘，不靠内存。分两层：

1. **你自己的待发队列**（`⤓` 存进去的、设置页里手动加的），关掉 DSH 再开仍在。
2. **DSH 原生排队消息的备份**：DSH 自己的「忙碌时 Enter」会把消息排进原生队列，
   而原生队列存在会话里 —— 进程被强杀就没了。插件每 3 秒读一次原生队列
   （`inbox` 投影的 `next-turn`），见到新条目就把 `{nativeId, text, backup:true}` 落一份到同一个文件；
   原生队列里的那条真正发出去之后，备份自动删掉。
   **重启后原生队列是空的，这些 `nativeId` 一次都没见过，所以备份不会被误删** —— 这就是断点续发的依据。

   两条避免重复发送的保护：

   - **本次运行期镜像出来的备份不自动重发**：它还归 DSH 原生队列管，DSH 自己会发；徽标上的数字也只数
     「真正还没发出去」的那几条，镜像备份不计入（悬停提示里会说明另有多少条是备份）。
   - **超过 2 小时的备份自动丢弃**（`BACKUP_TTL_MS`，启动读盘与运行期各扫一次）：崩溃重启后要接手的队列
     不会等两小时，留太久的备份基本是「已经发过、只是页面重载过」的残影。

续发有三条路，互不打扰：

- **自动**：一轮跑完（会话从运行中变空闲）且队列非空，自动取下一条发出去；
  发之前先比对原生队列，若队列里那条已经交给 DSH 原生排队，就直接删掉备份、不重复发送。
  不想自动就在设置页关掉 **「本轮结束后自动接着发队列」**（写 `data/queue-autodrain.disabled` 标记文件）。
- **手动一句「继续」**：点 `⏵` 或自己发「继续」，这一轮真跑完后队列自动接上 —— 掉线重开后最稳的姿势。
- **手动逐条**：点 `⇥ 数字` 取队首发一条；或设置页 **「继续执行当前计划工作」**，
  它只是举手（`pendingQueue.requestDrain` 让握手计数 +1），由插件在空闲时接住去发，不再像早期版本那样直接清空队列。

设置页 → 设置 → **持久任务队列** 里能看见两个开关、队列正文、以及每条来自哪里（原生队列备份带 `备` 标记）。

## 界面密度：把侧边栏压回一行行

侧边栏里的「插件」「自动化任务」「roost」这类面板条目和工作区会话行原本是 36px 行高 + 14px 字号，
条目一多就把纵向空间吃掉。设置页 → 设置 → **界面密度**里有一个开关
**「压缩侧边栏（插件 / 自动化任务等条目）」**，默认开启，切换即时生效、不必全局刷新：

- 面板行：`36px → 26px`，内边距 `7px 8px → 2px 8px`，字号 `14px → 13px`，图标 `18px → 14px`；
  条目之间的 `gap` 归零，列表下边距 `8px → 4px`。
- 新建会话按钮 `38px → 28px`（只压按钮本身，内层文字容器不动，避免「新会话」字样偏移），
  logo 行 `60px(Windows 40px) → 34px`，顶部色带 `52px → 32px`。
- 工作区区段标题 `36px → 24px`、字号 `11px`；项目行/会话行 `→ 26px`，标题 `13px`；底部条目 `24px`。

实现方式是**根属性开关**：开启时 `<html>` 带 `data-fml-compact-sidebar="1"`，插件注入的那组
`html[data-fml-compact-sidebar="1"] [class*="_sidebarCol"] [class*="_panelRow"]{…}` 规则才生效；
关掉即移除属性，全部还原成 DSH 原生尺寸，不改宿主文件、不动 asar。

选择器用 `[class*="_panelRow"]` 匹配 CSS Module 的**类名后缀**（DSH 用的是 `wtg9ga_panelRow`、
`GAkraW_sessionRow` 这种带哈希前缀的名字），所以 DSH 升级换了前缀也照样命中；整组规则限定在
`[class*="_sidebarCol"]` 作用域内，不会波及正文和设置页。宽度（默认 280px）由 layout store 决定，
不在 CSS 里，本开关只管纵向密度。

## 总代理候选链（free-proxy 的 links）

整理组决定"选择器里有哪些模型"，`links` 决定"点总代理时按什么顺序试"。两者独立：不配置 `links`
时由 `chainPolicy` 自动生成，配置了就按你写的顺序。

- **`chainPolicy: auto`（默认）**：**主排序轴是模型** —— 先按模型优先级排（
  `data/curator.json` 的 `modelPriority` → 设置项「模型优先级」→ `data/chain.json` 手写链里的模型先后
  → 目录里的出现顺序；留空 = 自动推导），**同一个模型**的多条渠道才按 `channelPriority`，
  再按可用性（`listed` > 未知 > `throttled` > `region-blocked`）与 TTFT 排序；
  `region-blocked` 默认剔除，全部不可用时才回退保留。
  也就是说：强模型的额度烧干之前，不会因为某条弱模型挂在高优先级渠道上就先去试它。
- **`chainPolicy: accounts`**：只收有账号渠道（自有积分优先，公共池兜底不进链）。
- **`chainPolicy: public`**：只用 Kilo / 匿名公共车道。
- **`links` 选择器**（从高到低，一行一个）：
  | 写法 | 含义 |
  | --- | --- |
  | `trae/glm-4.7`、`kilo-auto/free` | 原始模型 id（精确一条） |
  | `channel:opencode` | 某渠道的全部候选 |
  | `group:glm-4.7` | 某整理组的全部内部候选 |
  | `pool:夜间` | `data/curator.json` 里自定义的池 |
  | `lane:beam-free` | 单条公共车道 |
  | `accounts` / `public` / `all` | 全部账号渠道 / 全部公共车道 / 全部 |
- `maxChain`（默认 12）截断候选数；手写 token 一个都没命中时**不会让总代理消失**，而是回退自动链
  并在设置页回显每条的命中数或无效原因。
- 设置页「候选链路 → 编辑链路」里改了立即预览（含逐来源命中数与告警）；保存后宿主按新配置
  重新应用插件，链路随之重算（仍显示旧链时点「重新探测」）。

## 严格按优先级：前面的候选一恢复就回位

候选链的顺序就是你的优先级。但「排到后面就回不到前面」曾经是真实存在的 bug，而且是两层叠加：

**第一层：惩罚项比的是绝对时间戳。** `chainFor()` 重排候选时用的是

```js
const penaltyOf = link => (penalties?.get(link) ?? cooldowns.get(link) ?? 0)
```

冷却表里存的是**解禁时刻**（`Date.now() + 冷却毫秒`，1.79e12 量级）。一条候选只要失败过一次，
这个数就永久大于「从未失败过」的候选（0）；稳定排序于是把它压在链尾，**冷却早就结束了也回不来**。
实测复现（`trae/a` 冷却已过一小时，配置顺序 a → b → c）：

```
penalty: A=1794386361081  B=0
排序结果： trae/b → trae/c → trae/a
```

修复后按「还剩多少毫秒」比较，已解禁的候选归零、与从未失败的完全同档：

```js
const penaltyOf = link => {
  const until = penalties?.get(link) ?? cooldowns.get(link) ?? 0
  return until > now ? until - now : 0
}
```

**第二层：领路只会单向让位。** 粘性领路是「谁上轮跑通就钉住谁，只有它坏了才让位」，
所以一旦让位到后面的候选，前面那条即使恢复也不会被重新提起。

现在默认开启 **严格优先级**（设置页 → 设置 → 智能调度 → 「严格按优先级（前面一恢复就回位）」）：

- 每轮都从候选链**第一个**开始找，用最靠前的干净候选。
- 链首一直健康 → 每轮都是它，前缀缓存照样热，不会无谓换上游。
- 链首坏了让位给链中 → **链首一恢复就立刻回到链首**。
- 整条链一条干净的都没有 → 才退回领路 / 轮替兜底，绝不交空链。

关掉它才回到上一节的纯粘性领路（缓存更热，但前排恢复后不会自动回位）。

## 粘性领路：别为了摊额度把前缀缓存打掉

原来的策略是「同档最前 4 条候选每轮换一条起手」，看起来均衡，实际很贵。实测（3635 token 的同一段上下文，
同一条候选连打两次，读 `usage.prompt_tokens_details.cached_tokens`）：

| 候选 | 第一次 | 第二次 |
| --- | --- | --- |
| `lobsterai/deepseek-v4-flash` | `prompt=3635 cached=0 (0%)` 953ms | `cached=3456 (95%)` 965ms |
| `raccoon/sn-deepseek-v4-1-flash-1017` | `cached=0` 1606ms | `cached=0` 1669ms |
| `trae/deepseek-v4.1-flash` | `cached=0` 1420ms | `cached=0` 1248ms |

也就是说：**同渠道复用能吃到 95% 的前缀缓存，换一条候选就等于让新上游把整段上下文重新编码一遍**。
DSH 的会话动辄几万 token，每轮换起手等于每轮重算一次。所以把「轮流起手」改成了**粘性领路**：

- 真正跑通的候选记成 `leadLink` 钉在链首，下一轮还是它 —— 缓存保持热，首字更快，也更省积分。
- 只有三种情况才让位：它进冷却 / 渠道余额为 0 或没有启用账号 / **连续失败 2 次**（`STRIKE_LIMIT = 2`）。
  让位时退回「同档最前 4 条里挑一条干净的」轮替逻辑，不会因为一次抖动就换掉热候选。
- 让位后如果新候选也跑通，它就成了新的 `leadLink`。

### 失败前先看积分，不白撞

`skipReason()` 在**发起调用之前**就判掉三类注定失败的候选：账号额度窗口未解禁、渠道余额为 0、渠道没有启用账号。
调度情报有时间戳，超过 45 分钟（`CHANNEL_HEALTH_TTL`）就不拿它惩罚候选 —— 宁可试一次，也不因为过期情报误杀。
关掉「智能调度」则完全按链序来，只认本地冷却。

### 连续失败 2 次直接停用 6 小时

对上游秒回空流、或报错文本无法归类的候选，计 `strikes`；到 2 次就压 6 小时并标成「模型不可用（连续失败已达上限）」。
已经能归类的失败（额度用尽 / 模型下架 / 凭据未激活）仍按各自档位冷却，不会被这 6 小时覆盖 ——
额度类是等一会儿就好，不该按「模型坏了」处理。吐过正文再断流的不算失败（那是截断，走续写逻辑）。

### 一条撞额度，先封模型再封渠道（v1.8.1 → v1.13.8）

`cooldowns` 是按「一条候选」记的。但额度用尽、限流这类失败从来不是某一条候选的问题 ——
同一个模型在所有渠道背后都是同一份配额，同渠道下所有候选背后也是同一个账号池。
旧行为是：第一条撞额度 → 只押它 45 分钟 → 循环继续试同渠道第二条、第三条……
每条都要重新发一次整段上下文（换候选 = 重编码 prefix），结果一轮里白烧掉几万 token，
换来的全是同一句「额度用尽」。

现在 `classifyLinkFailure` 把「额度」拆成三档，后果各不相同：

- **额度用尽**（`free usage limit` / `quota` / `额度` / `限额`）→ **模型级封印**：
  烧干的是这个**模型**的配额，换到别的渠道也是同一堵墙。记进 `modelQuotaGates`（45 分钟窗口），
  `skipReason()` 直接返回「模型额度已用尽」，`isClean()` 一并返回 false（领路候选也要让位），
  **别的模型完全不受牵连**。
- **余额 / 积分不足**（`余额不足` / `充值` / `欠费`）→ **渠道级封印**：账号本身没钱了，
  这条渠道剩下的候选都别试。记进 `channelQuotaGates`，`skipReason()` 返回「渠道额度已用尽」。
- **限流**（`429` / `too many requests`）→ 只冷却这一条候选，不牵连同模型或同渠道的其他候选。

两类封印都跟着 `scheduler-memory.json` 落盘，重启后照样认得这个窗口（额度窗口是上游的账，
重启并不会让它变好）；「清空本地冷却」会把它们一起清掉，充值后不必等 45 分钟。

冒烟里对应 `✓ 额度封印分层：额度用尽封模型（换渠道同样跳过）、余额不足封渠道`。

## 调度与无感顺延：一次深度审计修掉了四个真实缺陷（v1.6.2）

对「模型候选 / 渠道候选轮替 + 提交后断流无缝顺延」做过一轮代码级 + 真实上游的双重审计，
发现并修掉四个会实际影响体验的问题。结论：**这四个问题都出在插件自己的调度逻辑，不在上游参数**。

1. **断流续写会「重写前半段」**。旧实现把已写出正文当 `assistant` 前缀塞回上游，实测多种免费模型
   要么从头重写、要么把前缀原样重播、要么直接返回空——「无缝接上」并不成立。改为**尾部引用式续写指令**：
   只带已写出结尾的最多 600 字，附一句「请紧接着这段结尾继续往下写剩余部分，不要重复已写的内容」。
   实测 7/7 免费模型都只写剩余部分，不再重述前半段。

2. **四条「死模型 id」能把第 5 条好候选拦在门外**。旧逻辑 `MAX_CANDIDATES = 4` 按「尝试过的候选数」截断，
   而服务端对不存在的模型也是 HTTP 200 秒回一条空 delta（不报错），四条陈旧 id 就能把真正的可用候选
   前面挡死。改为**「秒回空流的空尝试」与「真的发出上下文等字的尝试」分开计额度**：空尝试几乎不花 token、
   另给更宽的额度；只有真正花 token 的尝试才受 `MAX_CANDIDATES = 4` 限制。

3. **同渠道第一个账号会被用到见底，其余账号千古闲置**。见「把免费额度轮流用上」一节——
   已改为额度轮流（前一个见底再换下一个，不每轮换号，保住前缀缓存）。

4. **只吐工具调用的流会暴露参数残缺的 tool-call 块**。旧逻辑把「任何帧」都算提交，工具参数分片到一半
   就先把残缺 JSON 交给会话。改为**只有正文帧（text-delta）才算提交**，纯工具调用流要等收流成功才整体
   交出（并正确补记 finish 帧，避免把自己的结束帧误判成「上游没结束」白白换下一条）。

另有三处经审计**确认无问题、保持原样**：第二轮「忽略本地冷却重试」路径真实有效（账号级额度窗口两轮都认，
不会白撞）；目录塌陷时回退到最近一次已知代理链而非把 `free-proxy` 自己递归发回；全链都不通且已产出过正文时，
保留那截回答正常收尾、不把整轮打成失败。

两个冒烟（`tools/smoke-dsh-plugin.mjs`、`tools/smoke-client.mjs`）全绿，新增了「候选轮替窗口」「秒退空尝试预算」
「引用式续写指令」「工具调用缓冲」四组用例。真实复测：连续五轮对话，起手候选按轮**真的换了**（该轮链上同档干净候选只有两条，
所以在两者之间交替；`data/chain.json` 当前链首 4 条健康度同档，窗口就是 4 条轮流起手）；
伪造断流后换路续写，全篇「杭州是」只出现一次（没有重述前半段）。

## 调度记忆跨重启 + 思考流实时下发（v1.8.0）

继续对调度与无感顺延做的两处加固：

1. **失败冷却、连续失败计分、领路候选现在跨重启**。旧实现这些只活在内存里 —— 上一轮刚连撞两次的
   「模型在此渠道不存在」候选，重启后又从链首白试一遍（每次都要等 25~45 秒才换路）。现在每次失败/成功
   都会把证据落到 `data/scheduler-memory.json`（1.5 秒防抖），重启时读回：未过期的冷却仍按规则跳过、
   连续失败满 2 次的仍按「模型不可用」停用、上一轮跑通的领路候选仍钉在链首（保住上游前缀缓存）。
   上限保护：记忆只保留最近 400 条；「清空本地冷却」会把内存与磁盘一起清掉，避免旧证据在重启后又压回来。

2. **思考帧边到边发，不再攒到正文才吐**。长思考模型会把几万 token 的推理写在正文前，旧逻辑把它们全缓冲在
   后台，用户盯着空屏几十秒才看到第一行字。思考是独立的块类型，半截思考不像半截工具参数那样有害，所以现在
   思考增量一到达就实时发给会话，长思考立刻可见。顺带修了一个连带问题：**只吐思考、正文一个字都没有就收流
   的候选不再被当成「秒回空流」记连续失败**——它只是换行文节奏，下次很可能正常；而换路放弃一条候选时会先
   把它的思考块收一个干净的 `block-end`，下一候选从新块序号继续，不会出现序号断裂。

实测：`trae/deepseek-v4.1-flash` 首思考 1258ms 即下发（旧版要等首正文）、首正文 2669ms；思考与正文块序号连续。
两个冒烟加「思考流」「调度记忆」两组用例，全绿。

## 提前压缩：别等上下文撞上限才开始降智（v1.9.0）

DSH 内核本来就有自动压缩（`dsh-super-code/compaction`），但它的触发条件是**固定**的：
「上报窗口 × 0.8」。这个「上报窗口」来自适配器的 `resolveModel`，而本插件原来的写法是取
**整条候选链里最大的那个** `contextWindow` —— 链里有一批模型标着 100 万，于是阈值被抬到 80 万 token；
可实际这一轮常常落在 20 万甚至 3.4 万窗口的候选上。结果就是：水位永远压不到，等到真的快到上限时，
模型已经开始丢细节、答非所问了。

v1.9.0 从三个方向治这个问题：

1. **上报窗口按候选链取，默认「链首前几条里最小的」**（`contextWindowMode: 'head'`）。链首是真正会被选中的候选，
   取其中最小窗口，中途换路落到更小的候选时也还有余量。可选 `lead`（当前领路候选）、`min`、`max`。
   （v1.14.4 起本机 profile 配的是 `lead`：链首第 2 条是 131k 的免费车道，`head` 会把 1M 的领路候选
   连同插件自己的折叠水位一起压到 131k，见下文「v1.14.4」。）
2. **更早的水位**：默认 55% 就开始压（而不是 80%），保留最近 20% 原样不动，其余摘要成一段。
3. **里程碑触发**：长工具链会在很多步里反复追加工具结果，水位涨得慢但上下文一直在往后推。所以再加一条：
   每跑满 6 个 step、且上下文超过 35% 时顺手压一次。

实现上挂在 `agent/pre-step`（与原生压缩同一时机、在 turn 内，所以 `compactRegion` 的 owner 校验能过），
判断与切线位置全部走 `packages/dsh-free-model-local/compact.js` 的纯函数：切线会往回退到
「工具调用与结果成对」的边界，绝不会把一条 tool-call 和它的结果劈成两半（那会让上游直接报 400）。

两条护栏：**两次压缩至少间隔 90 秒**（压缩本身也是一次免费模型调用，同一段历史反复摘要纯属白烧额度）；
**压缩失败只记日志**，这一轮对话照常继续，不会因为摘要调用失败就把整轮打成错误。

设置页「提前压缩」卡片可以调水位 / 保留比例 / 里程碑间隔 / 窗口取法，并显示运行期状态
（窗口多大、现在多少 token、已压几次、上次是水位还是里程碑触发）。
冒烟里覆盖了窗口取法、水位与里程碑判定、冷却期、工具对边界，以及「压缩抛错不打断」五组用例。

### v1.9.1：先搞清「谁在压」，别压两遍

装了这个 profile 之后发现一件更根本的事：**DSH 原生压缩并没有在跑**。
`billion-context`（ACP）通过自己的 gate（`bili-compaction-gate`）在 `internal/config` 阶段
把 `dsh-compaction-basic` / `dsh-command-compact` 整行 `disabled: true`，并 `provide` 一个
`biliBasicCompactionPolicy` 标记 —— 两套压缩同时跑会互相拆台，所以 ACP 接管后就把原生那套关掉。
这也解释了为什么插件里 `ctx.get('compaction')` 永远是 `undefined`：不是隔离作用域拿不到，是它根本没被挂载。

所以 v1.9.1 的语义变成「按归属工作」：

- 检测到 `biliBasicCompactionPolicy` 时，`maybeCompact` 直接让路（`owner = billion-context`），
  一个 token 都不测、一次都不压；设置页的开关与比例会置灰，卡片标题下直接写出
  「压缩由 billion-context（ACP）接管」以及它当前的水位。
- 没有 ACP 的 profile 里，v1.9.0 那套提前压缩照旧生效（水位 + 里程碑 + 90 秒冷却）。
- ACP 的实时水位从 `~/.local/state/billion-context/bili.log` 尾部读（最多 256KB，只读、无网络、无写入），
  取最后一条 `nudge idle: usage=N% (used/window)`，在 `status.compact.acp` 里回给设置页。

**上报窗口的修正（`contextWindowMode` 取法，默认 `head`）仍然保留且仍然有用**：它决定 DSH 自己的上下文计量与任何原生压缩的阈值基准，
报成 100 万会让所有下游都以为还有 80 万可用。只是这个 profile 里最终拍板压缩的是 ACP，
所以别指望改水位比例能影响它 —— 要调 ACP 的水位，改 `~/.config/billion-context/billion-context.json` 的
`compress.maxContextLimit`（默认 `"75%"`）或 `compress.nudgeGrowthTokens`（默认 50000）。

### v1.13.1：70% 找机会压、90% 必须压（三档水位 + 增量折叠）

v1.9 那条「55% 水位」只在**没有 ACP** 的 profile 里有效；这个 profile 里 ACP 接管后会先让路，
而 ACP 只压「`llm/stream` 归属成功」的请求 —— 归属失败时请求走 DIRECT、没人压，上下文就一路涨到它的
1M 本地门才被拒绝（实测 4.19M 的会话，106 条本地拒绝、0 条上游 429）。所以「自动压缩」必须有一条
**不依赖归属**的兜底路径，并且明确写出两个数字：**70% 找机会压、90% 必须压**。

判定全部在 `compact.js` 的 `decideContextPolicy()`（纯函数，冒烟可直接断言）：

| 水位（占「窗口 / 本地门窄者」） | 档位 | 行为 |
| --- | --- | --- |
| < 70% | `ok` | 完全不动历史。压缩会改写历史，不值得为一点空间牺牲忠实度 |
| 70%–90% | `opportunistic` | 找机会压：距上次折叠不足 90 秒，或新增不足 5 万 token，就先等下一次请求 |
| ≥ 90% | `forced` | 必须压：不看间隔、不看增长，请求发出去之前先折叠 |

三处接线，任何一条路径都能压：

1. **请求级折叠**（`prepareRequest`，`packages/dsh-free-model-local/index.js`）：每发一次真实请求判一次水位。
   一轮对话里几十次请求就是几十次机会 —— 不等会话结束、也不等 turn 结束。90% 档把目标压到 55%，
   70% 档压到 64.8%，低于 70% 一次摘要调用都不发。
2. **原生提前压缩**（`maybeCompact`，`agent/pre-step`）：没有 ACP 时照旧按水位 + 里程碑压；
   90% 档现在**越过 90 秒冷却直接压**（`reason: 'forced-watermark'`），70% 档仍受冷却保护。
3. **ACP 在场时**：`maybeCompact` 仍然让路（不压第二遍），但**照样量体**并按同一套 70/90 水位记账，
   `status.compact.policy` 会报 `level/ratio`，日志分别记 `acp-gate-ok` / `acp-gate-70` / `acp-gate-90`。

**增量折叠**（`mergeFoldSummaries` / `foldPrefixStillValid`）：请求级折叠不改写宿主历史，
下一次请求仍带着完整历史进来，切线只会越走越远。如果每次都把整段中段重摘一遍，70% 以上每个 step
都要白烧一次上游调用，同一段历史还会被反复改写。所以这里记住上一份摘要覆盖到第几条（角色 + 量体做锚），
下一次只把**新增的那几条**送去摘要，再与前一份拼接：

- 前缀仍成立（锚能对上）→ 只摘新增，`fold.incremental = 'append'`；没有任何新增就复用旧摘要（`'reused'`）。
- 前缀被改写（宿主压缩换掉了历史）→ 退回整段重摘（`'full'`），正确性优先于省钱。

设置页「上下文压缩」卡片现在直接写出三档语义与当前档位，ACP 接管时还会多一行折叠账本
（兜底折叠几次、强制/机会各几次、累计省下多少 token）。冒烟新增三组用例：
水位纯函数（含 69%/89.5% 边界与节流）、`prepareRequest` 真跑（水位以下不调摘要、90% 真折、
第二次只摘新增、前缀变了退回整段）、以及原生路径 90% 越过冷却。

### 诊断字段与日志体量（v1.13.2）

- **上报窗口只有一个口径**：`settings.reportedWindow`（写进模型条目、宿主上下文仪表的分母）与
  `compact.reportedWindow`（设置页「上下文压缩」诊断）现在同源，都读
  `resolveProxyWindow(...)` 的结果；`reportedWindowPrompt` 是对应的上一轮真实 prompt 体量。
  二者一起看才知道仪表为什么顶到 100%：分母小于分子时，界面只能夹到 100%。
  `compact.wall` 另报本机门的硬墙（ACP 的 1M 窗口留 10%，即 900000），折叠目标永远按
  `min(窗口, 硬墙)` 算。
- **`data/scheduler.log` 会自己轮转**：超过 `scheduler.config.json` 里的 `log.maxBytes`
  （默认 4 MiB，最小 64 KiB）就改名为 `scheduler.log.1`（只留一代）再继续追加。
  滚动失败也继续写，丢日志不能丢调度。实测：预置 200 KiB 日志 + `maxBytes:65536` 启动后
  `scheduler.log.1=204801`、新 `scheduler.log` 只含本轮 4 行。
  注意轮转逻辑在**调度器进程内**：正在跑的那个进程还是旧代码，下次「概览 → 重启本地服务」
  （写下一行日志时就会立刻轮转）之后才生效。
- **`data/stats.json` 不会无限涨**：`recordUsage` 的延迟样本本就是 400 条的环形缓冲，
  日桶按 120 天 `pruneDays` 裁剪；现在约 620 KiB，主要是 400 条样本 + 415 个模型的生命周期计数。


### 本地门的第二代文案：ACP 说「压缩归我」（v1.13.3 → 拆成独立种类 v1.13.4）

billion-context 会用两种口气拒绝：早先那句是「代理没起来 / 请求超大」
（`billion-context refused this request locally`、`oversized request refused locally`），
v1.13.0 已经按本地门 / 超窗处理；2026-11-12 又抓到第二种：

```
HTTP 422（dsh native compaction call refused by billion-context: bili owns compression on
this lane (#1729, cf. #1772/#1206). A landed dsh compaction checkpoint durably shadows the
raw conversation history, which destroys the proxy's compression substrate. …）
```

它的意思是「DSH 原生压缩别做，压缩归我」，与渠道毫无关系。但文案里既没有
`refused this request locally`，也没有 `x-bili-gate` 响应头，于是掉进 `error` 兜底档
（15 分钟冷却）——连续两次后 `noteStrike` 升级成 model-dead 6 小时。实测后果：
08:13:24 那一条本地拒绝，让 6 条候选（nvidia/nemotron-3-nano-omni…:free、kilo-auto/free、
cohere/north-mini-code:free、openrouter/free、dots-studio/dots-3-note-preview:free、
stealth/glyph-cluster）同时被判定「模型不可用」，界面上看起来就是「这批渠道全坏了」。

现在 `classifyLinkFailure` 在 quota 之前就认出这三种特征串
（`native compaction call refused by billion-context` / `bili owns compression on this lane` /
`dsh compaction checkpoint durably shadows`），单列一个种类 `acp-compaction`，
`cooldownMs: 0`：不冷却候选、不押渠道封印、不计连续失败。
设置页看到的原因文案是「ACP 接管压缩（原生压缩调用被拒，与渠道无关）」。

**为什么单列一类，而不是并进 `local-gate`**（v1.13.4）：这条拒绝是按**调用内容**判定的 ——
ACP 用 `DSH_COMPACTION_INSTRUCTION_PREFIX` 认出「这是一次原生压缩调用」就拒，跟请求体有多大
完全无关。所以「折叠 → 原轮重发」对它没有任何意义（只会原样再撞一次），恢复轮不再为它触发；
收尾文案也换成了专用说明：点明这是原生压缩调用被归属规则挡下、与额度无关、对话没丢、
不需要重发。`local-gate` 仍保留给「代理没起来 / 请求超大」那两类真正和体量有关的拒绝。

排查同类问题的通用办法：先 `data/scheduler-memory.json` 的 `failureNotes` 看**原始错误全文**，
再用 `testModel` 直接打那条模型 —— 如果模型 1 秒回 OK，那就不是渠道/额度问题。
清干净误判用数据面 `scheduling.clearCooldowns`（只清本地冷却，账号级额度窗口保留）。

### 主动压缩：设置页按钮 + /compact（v1.13.5 → v1.14.0 起当场压）

自动压缩（上一节的 70%/90% 水位）解决的是「你没注意的时候别撞墙」；但有些时候你就是知道
下一轮会很大 —— 比如刚粘进一份长日志、或者刚从 100 万窗口的渠道切到 32k 的免费车道。
这时需要一个**当场生效**的入口，而不是等它 422 一次。

两条入口做的是同一件事：**当场压会话历史**（v1.14.0 起）。
拿得到当前会话时，它们在会话 log 上真建一条原生压缩事务
（`compaction/start → summary → user/message 替换 → end`）：历史当场被改写成一条 checkpoint，
不必等下一轮，也不必重发。只有在**这一轮还在跑**（open turn —— 往正在跑的 log 里插替换会破坏
它的 surface，内核手动压缩同样会拒）或拿不到会话时，才退回请求级排队
（`prepareRequest` 的中段折叠）—— ACP 接管时原生压缩整行被 disabled，这是本插件还能主动施加的那一层。

- **设置页「上下文压缩」卡片的「立即压缩」按钮**：右边输入目标比例（0.1–0.9，默认 0.45，
  表示「压到 `min(候选窗口, 本机门硬墙 900000)` 的这个比例」），点一下**当场压**；
  旁边「查询结果」读回真实账目。不填比例就直接用 45%。
- **`/compact` 斜杠命令**：空参数 = 45%；`/compact 30` 与 `/compact 0.3` 等价；
  `/compact 0` = 压到最狠（夹到 0.1）；超出范围一律夹到 0.1–0.9。命令只在**没有**官方
  `dsh-command-compact` 时注册 —— 宿主同名注册会抛错，抢名字会把原生命令弄坏。
- 数据面方法 `compact.now`（`{ratio?, source?}`）是上面两者的共同后端，返回
  `{queued, executed, ratio, owner, window, prompt, budget, folded, droppedTokens, note}`，
  `owner` 为 `billion-context` 时文案会点明「这是本插件能主动施加的那一层，不会与 ACP 互相拆台」。

记账如实：`status.compact.manual` 记最近一次的 `{at, before, after, note}`。
压不动的时候（这一轮本来就在目标之内、消息太少没有中段、找不到安全切线、请求级折叠被关）
`note` 写的是**真实原因**，不虚报「已压」。

「这一轮本来就在目标之内」这条分支值得单说：早期实现直接拿 `窗口 × 比例` 当目标，
20 万窗口 × 0.45 = 9 万，而当前对话只有 5.7 万 —— 用户点了按钮，界面回「已排队」，
实际什么都没发生。现在手动目标取 `min(窗口×比例, 当前体量 × 50%)`，只要求「压掉一半」，
任何体量点下去都会真压。

### 仪表的分母为什么不是候选里最大的窗口（v1.13.5 → v1.14.0）

免费池同一条链上可能同时挂着 32k、128k、1M 的候选。上报给宿主的 `contextWindow` 只有一个数
（默认 `head` 档取链首前几条里最小的那条，装不下本轮 prompt 的候选按未知剔除；
本机 profile 自 v1.14.4 起改成 `lead` 档，跟着当前领路候选走），
所以仪表的分母**可能**小于某些候选的窗口 —— 这不是 bug，而是保守取法的代价。

v1.14.0 起这个分母还多跟了一件事：**跟运行时候选序走**。
免费池里一次限流、一次额度烧干就会换模型，上一轮的窗口对这一轮就是错的；
所以插件在每次真正发请求之后（以及领路候选变化、目录刷新、点按钮、敲 `/compact` 时）
按**这一轮真实的候选序**重算一次上报窗口，而不是一直拿配置序的旧值当分母 ——
否则 148k 的 prompt 会被放在 131k 的旧分母上直接顶到 100%，而用户看到的还是「装得下」。

设置页现在把这条链摆出来：`status.compact.candidates` 给出
`{prompt, promptKnown, headCandidates, mode, source, configured, total, rows:[{index,order,id,window,windowKnown,lead,active,fits,fitsKnown}]}`，
`rows` 是**运行时序**（不是配置序），`source` 说明摆的是 `runtime`（这一轮真实的候选序）还是 `configured`（配置序），
卡片里渲染前 8 条，标出「← 领路」「★ 本轮用的」和「⚠ 装不下本轮 prompt」。有候选装不下时给一句结论：
换路落到它就会先 422（本地门）或被上游截断，点「立即压缩」把请求压下来比等它失败再重试省一趟。

同批新增的字段是给「上下文显示正确」用的：

- `status.compact.activeCandidateId` / `activeWindow`：这一轮真正在用的候选与它的窗口（未知时为 0）；
- `status.compact.reportedWindowStale`：上报窗口是否已经过期（换过模型/渠道，还没重算）；
- `status.compact.reportedWindowAt` / `reportedWindowSource`：上一次重算的时刻与来源。

客户端只在两个数都在场时才敢说「装得下 / 装不下」；缺一个就写「未知（需比较）」，不替用户下结论。
服务端同理：`rows[].fits` 是**三态** —— prompt 或窗口任一未知时给 `null`（`fitsKnown:false`），
不拿 `false` 冒充「装不下」（那会让用户以为该换链，其实只是还没数据）。

### 手动压缩要「下一回合」才看得到账目（v1.13.6 —— v1.14.0 起当场压，这段只对排队分支成立）

点「立即压缩」只是**排队**：`compact.now` 把 `{ratio, at, source}` 写进适配器的 `forceFoldOnce`，
真正的折叠发生在下一次请求发出之前的 `prepareRequest` 里。所以点完当场读 `status.compact.manual`
还是空的（`{at:0, before:0, after:0}`），必须先说一句话，让它真的发一次请求。实测：

```
manual = { at: 1794467398740, before: 2284334, after: 98195,
           note: "已折叠 2679 条历史：2284334 → 98195 token（摘要），下一轮请求生效" }
```

省 2,186,139 token。随后这一轮的自动水位判定照常报 `below-watermark` 不动 ——
手动那一刀和自动水位是两层，不会互相拆台。

> v1.14.0 起，上面这条「要下一回合才看得到账目」只适用于**排队分支**：拿得到会话时，
> 「立即压缩」与 `/compact` 会在会话 log 上当场建原生压缩事务，历史当场被改写，账目当场可读。

### v1.14.0：上报窗口跟运行时候选序走，界面不再替用户下结论

三件事一起做，因为它们是同一个病：**免费额度下渠道/模型随时会换，而界面显示的是上一次的旧数字**。

1. **上报窗口重算**：插件新增 `updateProxyWindow()`，按这一轮真实的候选序
   （`chainFor` 重排 + 粘性领路之后的顺序）重算上报给宿主的 `contextWindow`，
   在每次真实请求、领路候选变化、目录刷新、点按钮、敲 `/compact` 时都会重算；
   链解析用的 `links`（配置序）**不动** —— 那是链的来源，不是窗口的来源。
2. **状态字段如实**：`status.compact` 新增 `activeCandidateId` / `activeWindow` /
   `reportedWindowStale` / `reportedWindowAt` / `reportedWindowSource`；
   `status.compact.candidates` 改成运行时序，补 `order` / `windowKnown` / `total` / `source`。
3. **界面不猜**：设置页不再无条件说「装得下」，而是拿**候选自己的窗口**和**本轮 prompt** 比；
   两个数缺一个就写「未知（需比较）」；候选表列全并如实标注截断；
   「立即压缩」的比例目标跨刷新保留。

另外 `/compact 0` 现在按「压到最狠」处理（夹到 0.1），不再被当成「没写目标」。

### v1.14.4：设置页里写的值终于真的生效了（volatile 解包）+ 折叠水位跟窗口取法同口径

这一轮修的是两个「配置写了但没人读」的静默失效，外加一处过期数据。

**一、Config 的 27 个字段全是 `.volatile()`，解析后拿到的是引用对象**

插件把全部字段声明成 volatile 是有原因的：宿主 settings 服务只投影 volatile 字段，
不这么写设置页就没有表单。但 schemastery 的 `Schema.resolve` 对 volatile 字段返回的是
`createVolatile(value)` —— 一个 frozen 的 `{ get() }` 引用对象，而 apply 里拿到的
`config` 就是解析结果。于是投影块里那些直读全部落空：

```
Number(config.maxChain)          → NaN                → maxChain 恒 12
String(config.contextWindowMode) → '[object Object]'  → 白名单不中，恒 'head'
Array.isArray(config.links)      → false              → links 恒 []
typeof config.dataDir === 'string' → 'object'         → dataDir 恒走默认
Number.isInteger(config.port)    → false              → 端口恒走 data/settings.json
```

更麻烦的是宿主对**纯 volatile 变更**的处理：`cordis-plugin-loader` 的 `Entry.update`
里 `equalExceptVolatile` 把 volatile 字段一律视为相等，`volatileOnly` 成立时直接
`_commitVolatile()` + `return` —— **fiber 不重建、apply 不重跑**，只把新值写进旧引用的
内部，然后发一个 `loader/volatile-update` 事件。插件原来既不监听这个事件，也没有任何
解包代码，所以「改 patch → 全局刷新 → 值还是旧的」，看起来像配置没写对。

修法：

- 新增三个导出纯函数：`volatileValue(v)`（`{get()}` 引用 → 真值，其它原样返回）、
  `plainConfig(config)`、`proxyConfigFrom(config)`（整套投影，冒烟可直接断言）。
- apply 里的投影块换成 `const proxyConfig = proxyConfigFrom(config)`；
  `resolveDataDir` 的 `dataDir`、`channelPriority`、`port` 三处调用点也先 `volatileValue()`。
- 新增 `ctx.on('loader/volatile-update', …)`：重新投影 + `installProxyRow()` + `notify()`，
  这样设置页改值不必重启宿主（否则又要等一次全量重载）。

`.volatile()` 一个都没去掉 —— 去掉会丢设置页表单，冒烟里也有断言盯着这条契约。

**二、折叠水位原来不跟 `contextWindowMode` 走**

`contextFoldBudget()` 早期只看 `links.slice(0, 4)` 的窗口最小值，与「上报窗口」是两套口径：
本机链首第 2 条 `lobsterai/deepseek-v4-flash` 是 131k，于是上报窗口按 `lead` 变成 1M 之后，
**插件自己的折叠水位还停在 131k**（wall 131k、常规预算 117964），而手动压缩又按 lead 窗口算。
三个数互相打架。

现在 `contextFoldBudget` 与上报窗口同源：`contextWindowMode` 决定取哪些候选（`head` 取前
`headCandidates` 条，其余取全链），再交给同一个 `resolveProxyWindow`，候选窗口先查
`rawById` 再退 `curatedById`（组合行/池行只在前者里出现），领路用 `links.indexOf(leadLink)`。
**刻意不传 `needTokens`**：折叠要按最严分母算，传了反而会在 prompt 已经超窗时不肯折。
`status.compact` 新增 `foldWindow` / `foldBudget` / `foldMode`，设置页与诊断都能直接看到这个分母。

本机实测（`lead`）：`foldWindow 1000000`、`foldBudget 810000`（wall 900000 × 0.9，恢复轮 0.45）；
改之前是 `foldWindow 131072` / `foldBudget 117964`。

**三、patch 里那份 `links` 清单过期了，显式留空**

上面第一条修好之后有个副作用：`proxy.links` 从恒 `[]` 变成真的 45 条，
而 `installProxyRow` 的规则是「显式 links 非空就不读 `data/chain.json`」。
patch 里那份清单是几周前抄的，45 条里有 26 条当前目录里已经没有（cline 全系、
lobsterai 的 kimi/glm-5.3/deepseek-flash、minimax/MiniMax-M3 等），
生效后链会从 45 条塌到 38 条，且 `cline/*` 的 `contextWindow` 是 0 —— `lead` 档一旦落到
它们就会报兜底窗口。所以 profile patch 里改成 `links: []` 并写明原因：
**链路真相继续由 `data/chain.json` 提供**，patch 只负责 `contextWindowMode` 与 `maxChain`。

**验证**

- `node --check packages/dsh-free-model-local/index.js` → 0。
- `node tools/smoke-dsh-plugin.mjs` → exit 0，新增两组断言：
  `✓ volatile 解包：patch 里的 maxChain / contextWindowMode / links / dataDir 真的到达适配器`
  （含「引用对象确实是 `[object Object]`」的反证，与越界值夹取）；
  `✓ G2 折叠水位：head 档不变、lead 档跟领路、激进比例仍夹 0.1–0.9 且有 24k 地板`。
- `tools/smoke-client.mjs` / `tools/smoke-session-queue.mjs` → exit 0。
- 活宿主自证：`plugins.reload` 后 `build.stale=false`、`loaded === disk`，
  `settings.maxChain` 12 → 48、`contextWindowMode` `head` → `lead`、
  `settings.reportedWindow` 131072 → 1000000、`chain.total` 保持 45（`policy:'file'`）、
  `compact.foldWindow` 1000000、`compact.foldBudget` 810000。

### 「客户端 0/100 个 bundle」不是重载失败（v1.13.6 起，v1.13.7 修正自证覆盖顺序）

全局刷新会做两件事：客户端 bundle 重算、宿主按文件指纹重组插件条目。只改宿主 `index.js` 时，
客户端 bundle 的 rev 本来就不会变（而且 HMR 每 500ms 轮询，保存后往往已经先行换新），
于是界面上看到的还是 `0/100`。判断「新代码到底在不在跑」要看另外两个字段：

```
status.build              = { loaded: "index.js:…:242937", disk: "…（同）…", stale: false }
plugins.reloadStatus.boot = { build: "index.js:…:242937", matchesDisk: true }
plugins.reloadStatus.previous = { asked: true, rebooted: true, installed: true, ghost: false }
```

`installed:true` 的含义是「发起时磁盘与内存不同，而现在跑的就是磁盘那份」，
它由**新实例自己**在启动时写回 `reload-status.json`（`bootedBuild`），不是旧实例自说自话。

这里有个 v1.13.7 修掉的坑：同一个 `reload-status.json` 有三个写者 ——
发起方（旧实例）、新实例（启动自证）、旧实例的收尾 `then/catch`。
收尾那条的 `at` 可能反而更大，于是它带着**旧实例**的启动指纹把新实例的自证盖回去，
`rebooted` 恒假、界面永远显示 `ghost:true`「点了刷新但没装上」——
而实际上 `status.build.stale` 是 `false`、`boot.matchesDisk` 是 `true`，新代码就在跑。
现在按「谁的 `bootedAt` 更晚」取舍，与 `at` 的先后无关。

如果看到 `installed:false` + `ghost:true`，先比这两个指纹再下结论：

```
plugins.reloadStatus.previous.bootedBuild  vs  plugins.reloadStatus.previous.buildDisk
status.build.loaded                       vs  status.build.disk
```

前者落后而后者相等 = 记录被旧实例盖了，重载本身是成功的。

## 账号来源与可调用范围

设置页「渠道账号」里的账号来自服务自己的 `data/channel-pack/state.json` + `data/channel-credentials.json`，
凭据值不会回传给页面（只显示 `hasCredential`）。

- 从别的安装导入账号：用设置页的「导入备份」，或在数据面调用 `backup.import`，payload 形如
  `{format:"dsh-codearts-auth/backup", version:1, credentials:{ref: JSON字符串}, accounts:[...]}`（整体替换）。
- 账号能看到，不等于模型能被调用：`core/packages/standalone/channels/worker.mjs` 的渠道白名单
  现在**默认放开全部渠道**（TRAE / CodeBuddy / WorkBuddy / MiniMax / OpenCode / LobsterAI / Qoder /
  Qoder CN / Cline / Loomy / Raccoon / ZCode / CodeArts / Gemini 等）。需要收窄时给宿主进程设置
  环境变量 `FML_CHANNELS=trae,minimax`（逗号分隔，留空 = 全部放开）再重启服务。
- 渠道 worker 只在服务启动时创建：改过 `core/packages/standalone/**` 或 `worker.mjs` 之后，
  用设置页「概览 → 重启本地服务」换一个新 worker（约 5–20 秒，期间请求会失败），不必重启整个 DSH。

## 只监听本机

服务只绑定回环地址；没有局域网转继、没有 EAC、没有公告/自更新 —— 这三块已被移除。
凭据明文落在 `data/`（格式为渠道自助登录产生），请像对待密码一样保管该目录：
不要放在会被同步到网盘的位置，或对目录启用 BitLocker。

## 哪些数据会出网

- 登录、签到、模型清单、对话推理 —— 只发往对应工具的官方服务器（trae/api.trae.cn 等）。
- 匿名免费车道（可选保留，作为兜底免费池）—— 发往 opencode.ai / kilo.ai 的公共网关。
- 本项目本身**没有任何遥测、公告、升级检查** —— 与上游仓库不同。

## OpenCode 双角色说明

OpenCode 在本项目里同时是**账号渠道**（用你的 OpenCode 账号连 opencode.ai 的 Zen 网关，
享受账号级额度）和**客户端**（通过 `local-free` 供应商使用整套模型池）。匿名车道无需账号
也能白嫖，但额度按 IP 全网池算，撞上限流时用自己的账号或 combo 里的其它工具模型。

## 常见问题

**端口想换**：`start.cmd --port 18901`（会记住）。要改 OpenCode / DSH 的接入，须重跑对应
同步脚本。

**某模型一直报 429 / QUOTA**：该模型在所有已登录账号上的额度都被限流了。渠道会报出
最近的解禁时间；把模型加入 combo 的后置位可以让请求自动落到别的工具。

**重装/搬家**：整体拷贝目录 + 系统里装了 node（22.19+ 或 24+）即可；凭据跟着 `data/` 走。

**设置里找不到「本地免费模型」/ 还是旧版块**：两个入口 —— 设置侧栏的「本地免费模型」，以及
设置 → 插件 → 本地免费模型 → `free-model-local` 行的「配置」。若两个都没有，先**完全退出并重开
DSH**（刷新页面只重建浏览器侧；客户端插件表由宿主在进程启动时扫描 `dsh.client` 并缓存，
包一旦在启动时解析失败就会被缓存成"无客户端半身"，进程内不会自行恢复）。重启后仍在，检查
`package.json` 是否导出 `"./package.json"` 与 `"./client"`（扫描用 `require.resolve('<包名>/package.json')`）。

**管理控制台要求登录令牌**：令牌就是 `data/settings.json` 的 `forwardKey`（本机有效，别外发）；
启动日志里的一次性登录链接 10 分钟后失效。

**候选链没按我写的顺序走**：先看「候选链路」页的解析来源与告警 —— 无效 token 会被回退；
`region-blocked` 候选默认剔除，`maxChain` 会截断，冷却中的候选仍留在链上但会被跳过。
另外「链路**配置**顺序」与「链路**生效**顺序」是两件事：智能调度会把「账号已被限流」的候选沉底、
把余额为 0 的渠道往后放，但**只按证据重排、不按渠道聚堆**，所以你没有的证据的条目仍保持原顺序。

**为什么只有一个账号在消耗积分**：这是**有意的**。服务端取号是「按顺序取第一个可用账号」，
而每换一次账号就换一套上游凭据、前缀缓存直接归零（长会话一次几万 token 要重新编码）。
所以「额度轮流」的策略是：**在用的账号一直用到见底/限流，再让下一个顶上**，而不是每轮抓阄。
开「额度轮流」后，顶上来的是余额最多的可用账号；渠道账号页每行的「第 N 顺位」是取号顺序，
「今日 N tok」是它今天已经吃掉的输入。若某账号顺位第一却毫无消耗，说明它登录状态有问题。
次日签到到账后，第一顺位恢复可用会立刻回到首位（不会被永久降级）。

**签到显示「成功」但积分没涨**：TRAE 的 claim 对「今天已签到」是幂等的 —— 重复领取同样返回
`{code:0, message:"success"}`，与真领取无法区分。插件走的是 `precheckStatus`（先查签到状态端点的
`checked_in`），只有确实没签才调 claim，并在 claim 成功后**再查一次状态**取当日积分作为真领取额。
所以「本次领取 0 个账号」是真实结果，不是失败。想独立复验用 `node tools/checkin-proof.mjs`：
它把每个账号的奖励类积分包与到期日打出来，有到期日在几天内的新包就是真签到了。

