# 拆分 dsh-prompt-history（↑/↓ 提示词历史）实施记录

日期：2026-11-11
范围：`packages/dsh-prompt-history/**`、`packages/dsh-session-queue/**`、`tools/install-dsh.mjs`、profile 配置。未改 `packages/dsh-free-model-local/**`。

## 改了什么

### 1. 新插件 dsh-prompt-history（补全半成品）
- `packages/dsh-prompt-history/cordis.patch.yml`（新建）：bundle 补丁，插入 `id: prompt-history / name: 'dsh-prompt-history' / config: {}`。`config.dataDir` 可选，缺省按 `PROMPT_HISTORY_DATA` → `FREE_MODEL_LOCAL_DATA` → 产品根 `data` 回落。
- `packages/dsh-prompt-history/index.js`：修掉第 11 行注释里 `session-*/` 的提前终止注释；宿主负责订阅 `session/event` 的 `user/message`、落盘 `<data>/prompt-history.json`（上限 200）、`POST /api/prompt-history`（loopback + POST-only）与 `history.backfill` 会话日志回填。
- `packages/dsh-prompt-history/client/index.js`：补上 HistoryPage 里两处缺失的右括号（`el(Card,{title:'怎么用'})`、`el(Card,{title:'记录状态'})`）。客户端注册 `conversation.input.right`（id `prompt-history-assist`，order 62）与 `settings.section`（id `prompt-history`，order 43），数据端点用相对路径 `api/prompt-history`。
- `catalog/dsh-plugin.json`（id `local.prompt.history`）与 `data-dir.txt` 原本就在，随 `files` 一起发布。

### 2. dsh-session-queue 去历史化
- `index.js`：删掉 `historyPath`、`readHistoryDisk/writeHistoryDisk/recordPrompt/promptTextOf`、`historyHook` 自检、启动回填、`session/event` 订阅、`dispatch` 里 `history.*` 五个分支、status 的 `historyPath/counts.history/historyHook` 与 `internals.MAX_HISTORY_SIZE`；不再 import `zlib`/`os`。头注释改为「队列」单职责，并注明历史已拆到 dsh-prompt-history。
- `client/index.js`：删掉历史浮层状态（items/index/itemsRef/indexRef）、`refreshHistory`、整段 ↑/↓ 键盘捕获、↺ 历史按钮、设置页的「历史提示词」卡片与 `host.history`；浮层只剩待发队列（可拖动排序、单条发/删、发下一条、收起）。删掉不再被引用的 `.fml-hist-list/.fml-hist-item*/.fml-hist-idx` 样式；`.fml-hist/.fml-hist-head/.fml-hist-text/.fml-hist-uses` 仍被队列浮层复用，保留。

### 3. tools/install-dsh.mjs 泛化
`node tools/install-dsh.mjs [包名|目录]`，缺省仍是 `dsh-free-model-local`（旧用法不变）；支持 `dsh-prompt-history`。做的事不变：备份 profile `package.json` → `dependencies[名]=link:<绝对路径>` → `dsh.profile.bundles` 去重追加 → `node_modules` 建 junction → 写包内 `data-dir.txt`；若包声明了 `dsh.bundle.patch` 会提示还需补 profile 的 `cordis.patch.yml` 条目。

### 4. tools/fix-dsh-profile.mjs（新增，profile 一键修）
幂等修 profile：把 `dsh-session-queue` 的坏 link 改回正确路径、写入 `dsh-prompt-history` 的 link、补两条 bundles、给 `cordis.patch.yml` 追加入口、建两个 node_modules junction，最后自检。**必须在 DSH 沙箱之外的普通终端里跑**（见下方阻塞说明）。

## 怎么验证（本机实跑结果）

```
node --check packages/dsh-prompt-history/index.js          # OK
node --check packages/dsh-prompt-history/client/index.js   # OK
node --check packages/dsh-session-queue/index.js           # OK
node --check packages/dsh-session-queue/client/index.js    # OK
node --check tools/install-dsh.mjs                         # OK
node --check tools/fix-dsh-profile.mjs                     # OK
node --check tools/smoke-prompt-history.mjs                # OK
node --check tools/smoke-session-queue.mjs                 # OK

node tools/smoke-session-queue.mjs   # 全部通过（含「历史已拆走」与「拆分干净」两段断言）
node tools/smoke-prompt-history.mjs  # 全部通过（新增：包形状 / 装配声明 / 客户端外壳 / 403·405 / 历史读写
                                     #   落盘·uses 累加·按 id 删·清空 / session/event 过滤 / 回填 / 200 条上限）
node tools/smoke-client.mjs          # 全部通过（free-model-local 六个页面渲染冒烟）
```

`smoke-session-queue.mjs` 里原来的历史段已改写为反向断言：`history.*` 必须报「未知数据方法」、不得订阅 `session/event`、源码里不得有 `historyPath/recordPrompt/backfillHistory/readHistoryDisk`、客户端不得出现 `host.history` 与 `fml-hist-item`。

## 未完成/需要 Lead 接手：profile 写入被沙箱拒绝

DSH 本次会话是 `workspace-write`，profile 在 `C:\Users\wjl\.dsh\profiles\desktop`（工作区之外）。`tools.write` / `tools.edit` 对它直接返回 `[sandbox: file access denied under workspace-write mode]`，且本会话审批被禁用、权限无法自内加宽，所以**profile 的那三项改动我没能落盘**（未尝试用别的 shell 绕过沙箱）。

profile 当前实测状态（`node -e` 只读校验）：

```
JSON_OK
link[queue]= "link:<repo>\\packages\\dsh-session-queue"   # 解析后含真 NUL，分隔符丢了
link[history]= undefined
bundles_has_history= false
any_NUL_in_dep_values= true
cordis_has_prompt_history_entry= false
```

（文件本身是合法 JSON——坏值写成了 `\u0000` 转义；解析出来的字符串里是真 NUL，路径分隔符全被吃掉。）

在沙箱外跑一条命令即可修好（幂等、自动备份 `package.json.bak-*` / `cordis.patch.yml.bak-*`）：

```
node tools/fix-dsh-profile.mjs
```

修完 profile 应满足：
- `dependencies["dsh-session-queue"]` = `link:<repo>\packages\dsh-session-queue`（无 NUL）
- `dependencies["dsh-prompt-history"]` = `link:<repo>\packages\dsh-prompt-history`
- `dsh.profile.bundles` 含 `dsh-prompt-history`
- `cordis.patch.yml` 末尾有 `- id: prompt-history / name: dsh-prompt-history / config: {}`
- `node_modules\dsh-prompt-history` junction 存在

改完需要**完全退出并重启 DSH**（宿主在启动时读 profile 与 bundle 补丁）。

## 残留风险

1. **宿主是否真的加载了插件**无法在本会话自证：`conversation.input.right` slot 是否被宿主装配、设置页是否出现「历史提示词」（order 43）、`POST /api/prompt-history` 是否 200，都要 DSH 重启后由 Lead 重载自证（插件的 `status.counts.history` 与 `historyHook` 正好可用来判断「钩子装上没有 / 事件来过多少」）。
2. 旧的历史数据在 `<data>/prompt-history.json`，新插件用同一个文件名与同一数据目录（`data-dir.txt` → `<repo>\data`），因此旧历史不会丢；但若 profile 里给 prompt-history 配了不同 `dataDir`，历史会从空开始（可用 `history.backfill` 从会话日志回捞）。
3. `history.backfill` 只读 `~/.dsh/sessions` 最近写的日志，zstd 多帧逐帧解压，坏帧跳过；不保证覆盖所有历史会话。
4. 队列浮层沿用了 `.fml-hist*` 系列 class 名（外部样式无依赖，属命名历史包袱，非功能残留）。
5. `tools/_dbg-ph.mjs` 是调试残留的 0 字节文件——本会话沙箱连工作区内 `rm` 都拒绝（`Permission denied`），删不掉，请顺手删除。
