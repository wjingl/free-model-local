# 本机门 422 自愈 与 重载自证（v1.13.0 操作手册）

本文只写「怎么验证它真的工作了」和「出问题时怎么恢复」，原理与改动清单见 `PATCHES.md` 的
v1.13.0 小节，完整审计见 `docs/free-api-audit.md`。

## 一、这次到底修的是哪种 422

用户看到的四行「上游报错」长这样：

```
HTTP 422（billion-context refused this request locally: the bili proxy did not co…
```

它**不是渠道额度**。这条 422 由本机 billion-context 在把请求发出去之前产生，原因只有两类：

| 本地门判定 | 日志特征 | 含义 |
| --- | --- | --- |
| 超窗 | `oversized request refused locally … core text est ~N tok … exceeds the 1,000,000 tok window` | 请求体超过它 1,000,000 token 的兜底窗口（`字节/4×1.14`） |
| 无归属/代理不在 | `takeover gate refused … no active initiator attribution` / `the bili proxy did not come up` | 这一轮 llm/stream 没有 sessionId 归属，ACP 无法接管与压缩 |
| ACP 归属压缩（v1.13.4 单列） | `dsh native compaction call refused by billion-context … bili owns compression on this lane` | 这是一次**原生压缩调用**，ACP 声明压缩归它管，于是按内容拒绝；与请求体大小、与渠道额度都无关 |

旧行为：插件把同一条本地拒绝当成「上游报错」，`cooldownMs = 15min`，并把渠道连续失败计数升级到
`model-dead 6h`；四条候选全灭后输出「可以直接重发」。于是既冤枉了渠道，又把负担推回给用户。

## 二、现在的行为（同一轮内自愈）

1. 发请求**之前**按 ACP 同一口径量体（UTF-8 字节 ÷ 4 × 1.14）。
2. 超预算 → 把中段折成一条摘要消息（切线只落在 `role === 'user'`，不切断 tool_call/tool_result 配对）；
   摘要优先用当前候选链做一次非流式调用，失败则用确定性提纲兜底，并在正文里写明折叠了多少条。
3. 仍被本地门挡回 → 退避（local-gate 1.2s / oversize 0.4s），用 **45% 预算**再折一次，重跑候选。
4. 门类失败 `cooldownMs === 0`、不计连续失败，绝不把渠道押进黑名单。
5. 只有所有上游都拒绝时才给说明，且说明里写「不是队列卡住、不是额度烧干」，不再要求重发。

例外（v1.13.4）：`acp-compaction`（ACP 说「压缩归我」）不参与第 3 步的恢复轮 —— 它按调用
**内容**判定（像原生压缩就拒），压小重发只会原样再撞一次。这类失败只记录原因、不置
`gateBlocked`，收尾文案单列一句「原生压缩调用被 ACP 归属规则拒绝，与渠道额度无关，对话没丢，
不必重发」。

### 自证命令

```bash
# 1) 插件状态里能看到最近一次折叠的完整账本
curl -s -X POST http://127.0.0.1:51500/api/free-model-local \
  -H 'content-type: application/json' \
  -d '{"method":"status","args":{}}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(JSON.stringify(j.value.compact,null,1))})"

# 2) 四个"曾经失败"的渠道现在都能直接过
for m in trae/deepseek-v4.1-flash lobsterai/deepseek-v4-flash \
         trae/DeepSeek-V4-Flash raccoon/sn-deepseek-v4-1-flash-1017; do
  curl -s -X POST http://127.0.0.1:51500/api/free-model-local \
    -H 'content-type: application/json' \
    -d "{\"method\":\"testModel\",\"args\":{\"model\":\"$m\"}}" | head -c 200; echo
done
```

`compact.lastFold` 会给出 `triggered / before / after / dropped / droppedTokens / budget / summarized / cached`。

## 三、重载按钮：怎么确认"真的装上了"

`data/reload-status.json` 是唯一的跨进程凭据。一次成功的重载会留下：

```json
{"at":1794402504760,"note":"宿主重组完成","asked":true,"rebooted":true,"installed":true,
 "ghost":false,
 "bootedBuild":"index.js:1794402504760.5112:220296",
 "disk":"index.js:1794402504760.5112:220296",
 "boot":{"build":"index.js:1794402504760.5112:220296","matchesDisk":true}}
```

判据：

- `asked`：磁盘上的 `index.js` 与当时加载的不同 —— 这轮确实有新代码。
- `rebooted`：记录之后有**新实例**起来（`bootedAt >= at`）。
- `installed`：`asked && rebooted && bootedBuild === disk`。
- `ghost`：`asked` 但没有新实例以磁盘那份起来 → 需要重启 DSH。
- `adopted`：这条记录不晚于本实例的载入时刻。

### 没有 GUI 时怎么触发重载（逃生口，已实测）

宿主没有对外的「重载插件」HTTP 接口；reload 只在 GUI 内部。但 profile 的
`cordis.patch.yml` 被 chokidar 监听，追加一行 YAML 注释就会触发 profile 重组：

```bash
PROFILE="$HOME/.dsh/profiles/desktop"
cp "$PROFILE/cordis.patch.yml" "$PROFILE/cordis.patch.yml.bak-touch"
printf '\n# reload-trigger %s\n' "$(date +%s)" >> "$PROFILE/cordis.patch.yml"
# 约 4 秒后宿主重组，改动过的插件被重启；随后看 data/reload-status.json 的 installed
```

## 四、改代码时的两条硬规则（踩过的坑）

1. **改注释也要整行替换**。曾用「删掉 `//` 前缀」的方式清理一行注释，留下裸 ISO 时间戳 →
   `SyntaxError` → 插件加载失败、`/api/free-model-local` 直接 401（路由根本没注册）。
2. **每次改完先 `node --check` 再触发 reload**：

```bash
cd <repo>
node --check packages/dsh-free-model-local/index.js
node --check packages/dsh-free-model-local/client/index.js
node tools/smoke-dsh-plugin.mjs | tail -5
```

## 五、prompt-history 独立插件（本轮拆分产出）

- 包：`packages/dsh-prompt-history`（服务端 + 客户端 slot `conversation.input.right`，
  id `prompt-history-assist`；设置页「历史提示词」order 43）。
- 历史数据：`data/prompt-history.json`（上限 200 条），可从 `~/.dsh/sessions/**/session.v*.jsonl(.zstd)`
  回填。
- 安装：`node tools/install-dsh.mjs dsh-prompt-history`，或一次性修 profile：
  `node tools/fix-dsh-profile.mjs`（幂等，自动 .bak）。
- 数据面：`POST /api/prompt-history`（loopback + POST-only）。
- **UI 需要刷新页面才出现**：客户端 bundle 图在页面加载时构建，装完插件后按一次 Ctrl+R
  （或重启 DSH），设置页才会出现「历史提示词」、输入框右上才会出现 ↑/↓。

## 六、v1.13.2 之后的新行为（收尾）

1. **兜底文案不再说「重发」**：本地门自愈用尽时，收尾只写事实 —— 没过本机上下文门（不是额度用完）、
   已自动折叠到约 N token 并原地重试过一次、下一轮会自动再压一档。冒烟
   `tools/smoke-dsh-plugin.mjs` 会断言正文**不含**「重发」二字，改文案时别写回去。
2. **空链自己等目录**：一条候选都解不出时，先按 0.8s / 1.6s / 3.2s 重取三次目录，仍为空才提示
   「总代理这边还在同步渠道目录」。
3. **`scheduler.log` 会轮转**：超过 `log.maxBytes`（默认 4 MiB，下限 64 KiB）改名为
   `scheduler.log.1`，只留一代。
4. **上报窗口单一口径**：`status.compact.reportedWindow` 与 `status.settings.reportedWindow` 同源，
   `compact.wall` 是本机门硬墙（900000）。设置页仪表的分母就是前者。

自证：

```bash
curl -s -X POST http://127.0.0.1:51500/api/free-model-local -H 'content-type: application/json' \
  -d '{"method":"status","args":{}}' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=JSON.parse(s).value;console.log(v.version, JSON.stringify({w:v.settings.reportedWindow,cw:v.compact.reportedWindow,wall:v.compact.wall,policy:v.compact.policy.level,ratio:v.compact.policy.ratio}))})"
```

