/**
 * free-model-local — DSH 半身插件（Host half，自带本地服务编排）。
 *
 * 不再需要单独启动本地服务：apply() 时自动把 free-model-local 独立服务的核心
 * 在本进程内拉起（同上游 OFM 的"装上即用"），DSH 退出时自动收干净。若数据目录
 * 已被另一个实例占用（例如手动跑过 start.cmd），则转为 HTTP 客户端挂它的假接口。
 *
 * 设置页（plugins.row.config → 本插件行）由 host 数据面驱动，displayed 全是真实状态：
 *  - 概览：服务模式 / 假接口 / 管理控制台 / 目录同步 / 账号接入 / 当前链规模；
 *  - 候选链路：总代理背后逐条候选（渠道、可用性、TTFT、冷却）与单模型实测；
 *  - 渠道账号：管理面 account.list 的真实账号与限流窗口（登录/签到在管理控制台）；
 *  - 模型目录：原始模型 + 整理组 + 是否在链上 + 可用性筛选；
 *  - 设置：chainPolicy / maxChain / links（选择器）/ showLanes / dataDir / port。
 *
 * 候选链：默认 auto 覆盖「有账号的渠道模型 → Kilo 公共车道 → 匿名车道」，按
 * availability（listed > unknown > throttled > region-blocked）与 TTFT 排序；links 支持
 * 原始 id、channel:/group:/pool:/lane:、all；手写全部未命中时回退自动并给出 warning。
 *
 * 内核契约要点：inject 只注入 'llm'；registerAdapter 的 providers 是纯字符串路由数组；
 * providerRetryPolicy() 的退避字段扁平置顶；stream chunk 任何字段不得为 undefined
 * （可选键条件展开省略）；必须以 finish 帧收尾；resolveModel 永远给 context.contextWindow；
 * 目录刷新后 emitAdaptersUpdated()，同时 registration.replace() 重声明路由。
 *
 * @module index.js
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

// 提前压缩 / 里程碑压缩的纯逻辑（窗口取法、触发判定、安全切段）放在同目录 compact.js：
// 它不碰任何宿主服务，可以单独跑断言，改阈值时不用把整条链路拉起来验证。
import { decideCompaction, normalizeCompactConfig, resolveProxyWindow, selectRetainedRange, estimateTextTokens, planMessageFold, renderFoldTranscript, decideContextPolicy, CONTEXT_POLICY_DEFAULTS, mergeFoldSummaries, foldPrefixStillValid } from './compact.js'

export const name = 'free-model-local'

const PKG_DIR = fileURLToPath(new URL('./', import.meta.url))

function readPackageVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version ?? '')
  } catch { return '' }
}
// 导出值给宿主清单用；buildStatus 走 liveVersion()，这样热重载后设置页显示的版本不会停留在旧值。
export const version = readPackageVersion()
const liveVersion = () => readPackageVersion() || version

// 构建指纹：插件两个文件的 mtime + 大小。热重载是否真的把新代码装上了，只能靠它自证 ——
// 「点了刷新、显示 ✓、但插件还是旧代码」在 1.8.1 及以前真实发生过（走的是目录刷新而不是插件重载）。
function buildStamp() {
  // 只看宿主半身（index.js）：客户端 bundle 的更新由 clientModules 单独回报（clientRebuilt），
  // 把它算进这个指纹会让「只改了客户端」也报「宿主待刷新」，反而是误报。
  try {
    const stat = fs.statSync(path.join(PKG_DIR, 'index.js'))
    return "index.js:" + String(stat.mtimeMs) + ":" + String(stat.size)
  } catch { return "index.js:missing" }
}

// 模块加载那一刻的磁盘指纹。它跟 buildStamp() 实时读到的值对比，就能回答
// 「热重载到底装上的是不是磁盘上这份新代码」——磁盘变了而这份没变，说明这一轮并没有真的重载。
const LOADED_BUILD = buildStamp()

// 这一份代码被载入的时刻。热重载会重新 import 本模块，于是它能回答
// 「现在跑的是哪一次重载装进来的代码」。
// 重载自证入口：data/reload-status.json + plugins.reloadStatus（installed / ghost / adopted）
// reload-self-proof-marker 2026-11-11T13:08:24.748Z
const LOADED_AT = Date.now()

export const inject = ['llm']

/**
 * 解包 schemastery 的 volatile 引用。
 *
 * 为什么必须做：本插件的 Config 字段全部 .volatile()（宿主 settings 服务只投影 volatile
 * 字段，否则设置页拿不到表单），而 volatile 字段经 schema 解析后拿到手的是**引用对象**
 * `{ get(), [Symbol.for('cosmokit.volatile.write')] }`，不是 number / string / array。
 * 直接 Number(ref) 得到 NaN、String(ref) 得到 '[object Object]'、Array.isArray(ref) 为 false，
 * 于是 patch 层写进来的 maxChain / contextWindowMode / links 全部静默退回默认值。
 * 宿主自己的写法也是解包后再用（见 dsh-llm-deepseek 的 isVolatile(value) ? value.get() : value）。
 */
export function volatileValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function' && Object.isFrozen(value)) return value.get()
  if (typeof value.get === 'function' && Object.keys(value).length <= 1) return value.get()
  return value
}

/** 把 apply(ctx, config) 收到的配置整体解包成普通对象（volatile 引用逐个 get()）。 */
export function plainConfig(config) {
  const out = {}
  for (const [key, value] of Object.entries(config ?? {})) out[key] = volatileValue(value)
  return out
}

/**
 * 设置页配置 → 适配器运行参数（纯函数，apply 与热更新共用）。
 *
 * 为什么单独抽出来：宿主对「只改了 volatile 字段」的变更走热更新路径（不重建 fiber、
 * 不重跑 apply，只发 loader/volatile-update），所以必须有一份能在运行时重算的投影。
 */
export function proxyConfigFrom(config) {
  const cfg = plainConfig(config)
  const chainPolicy = CHAIN_POLICIES.includes(cfg.chainPolicy) ? cfg.chainPolicy : 'auto'
  const maxChain = Number.isFinite(Number(cfg.maxChain)) ? Math.max(1, Math.min(64, Math.trunc(Number(cfg.maxChain)))) : 12
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
  const strList = value => (Array.isArray(value) ? value.filter(id => typeof id === 'string' && id.trim() !== '') : [])
  return {
    proxyOnly: cfg.proxyOnly !== false,
    chainPolicy,
    maxChain,
    links: strList(cfg.links),
    // 模型优先级（从强到弱）：自动候选链的主排序轴，渠道只在同模型内部 tie-break
    modelPriority: strList(cfg.modelPriority),
    showLanes: cfg.showLanes === true,
    forbidPaidChannels: cfg.forbidPaidChannels !== false,
    smartScheduling: cfg.smartScheduling !== false,
    rotateCandidates: cfg.rotateCandidates !== false,
    strictPriority: cfg.strictPriority !== false,
    autoBalanceAccounts: cfg.autoBalanceAccounts !== false,
    showSwitchNotice: cfg.showSwitchNotice !== false,
    compactSidebar: cfg.compactSidebar !== false,
    thinkingDepth: num(cfg.thinkingDepth, 0),
    autoCompact: cfg.autoCompact !== false,
    compactRatio: num(cfg.compactRatio, 0.55),
    compactRetainRatio: num(cfg.compactRetainRatio, 0.2),
    milestoneCompact: cfg.milestoneCompact !== false,
    milestoneRatio: num(cfg.milestoneRatio, 0.35),
    milestoneSteps: Number.isFinite(Number(cfg.milestoneSteps)) ? Math.trunc(Number(cfg.milestoneSteps)) : 6,
    contextFold: cfg.contextFold !== false,
    contextWindowMode: ["head", "lead", "min", "max"].includes(String(cfg.contextWindowMode ?? "")) ? String(cfg.contextWindowMode) : "head",
  }
}

/* ── 设置页 schema（schemastery）：有它设置界面才会出现本插件的配置表单 ──
 * 注意：junction/link 安装下 node 按真实路径解析裸导入，profile 的 schemastery 不可达，
 * 所以直接 vendor 进本包（MIT，来自 @deepseek-ai/schemastery 3.18.5）。 */

import * as __schemastery from './vendor/schemastery/index.mjs'
const Schema = __schemastery.default ?? __schemastery.Schema ?? __schemastery

/**
 * 插件设置详情页的表单即由本 schema 投影生成；值写入 patch 层后经 apply(ctx, config) 传入。
 * 每个字段必须 .volatile()：宿主 settings 服务只投影 volatile 字段，否则命名空间不会被
 * serve、插件管理详情页拿不到 form（对照 dsh-wsl-tool 的做法）。
 */
export const Config = Schema.object({
  proxyOnly: Schema.boolean().default(true).description('对话模型选择器只显示「本地免费总代理」一个条目，不罗列各工具的内部原始选项。').volatile(),
  chainPolicy: Schema.string().default('auto').description('未手写链路时自动候选的取法：auto = 渠道账号 → Kilo → 匿名（推荐）；accounts = 只用渠道账号模型；public = 只用 Kilo / 匿名公共车道。').volatile(),
  maxChain: Schema.number().default(12).description('总代理候选链最多保留几条（1–64）。免费车道会限流，过长会把一次对话拖成多轮 25 秒等待。').volatile(),
  links: Schema.array(Schema.string()).default([]).description('手写候选链，从上到下即优先级；每行支持原始 id、channel:渠道、group:整理组、pool:组合名、lane:车道、all。留空 = 按 chainPolicy 自动生成。').volatile(),
  showLanes: Schema.boolean().default(false).description('在选择器里额外列出匿名 / Kilo 公共免费车道（全网共享池，非自有账号积分）。').volatile(),
  channelPriority: Schema.array(Schema.string()).default([]).description('渠道优先级覆盖（如 trae, codebuddy, minimax, opencode）；留空 = 读 data/curator.json。').volatile(),
  modelPriority: Schema.array(Schema.string()).default([]).description('模型优先级（模型名，从强到弱，如 glm-4.6, deepseek-v4-flash）；留空 = 自动推导（curator.json → 本项 → data/chain.json 手写链 → 目录顺序）。这是自动候选链的主排序轴：渠道只在同一个模型内部决定先后。').volatile(),
  dataDir: Schema.string().default('').description('数据目录（账号、目录缓存、控制台配置）；留空 = 产品根 data/ 或 FREE_MODEL_LOCAL_DATA。').volatile(),
  port: Schema.number().default(0).description('假接口端口；0 = 沿用 data/settings.json 的 standalonePort（默认 18900），被占用时自动共联已有实例。').volatile(),
  forbidPaidChannels: Schema.boolean().default(true).description('严格禁止调度到付费渠道 / DSH 官方 API；开启后候选链只保留免费模型，完全白嫖。').volatile(),
      thinkingDepth: Schema.number().default(0).description('思考深度档位：0=自动适配，1=浅，2=中，3=深，后台自动映射到对应模型的实际思考强度').volatile(),
  compactSidebar: Schema.boolean().default(true).description('压缩侧边栏面板条目（插件 / 自动化任务等）与工作区列表的行高和字号，把纵向空间还给主工作区。').volatile(),
  showActiveModel: Schema.boolean().default(true).description('在概览页小字条实时显示当前正在工作的渠道+模型。').volatile(),
  showSwitchNotice: Schema.boolean().default(true).description('对话中途换路时，在回答里插一行小字说明「已切到哪个渠道的哪个模型续写」；关闭则静默续写。').volatile(),
  smartScheduling: Schema.boolean().default(true).description('智能调度：把账号池的额度窗口（modelRateLimits）与各渠道余额纳入选路，绕开已明确没额度的模型，并把余额为 0 的渠道排到后面。').volatile(),
  rotateCandidates: Schema.boolean().default(true).description('候选领路（粘性固定）：上一轮真正成功的候选继续钉在链首以保住上游前缀缓存（换一条候选就要重新编码整段上下文，实测命中率从 95% 掉到 0），只有它冷却 / 限流 / 余额为 0 / 连续失败 2 次时才让位给同档下一条。关闭后严格按配置顺序取第一条可用候选。').volatile(),
  strictPriority: Schema.boolean().default(true).description('严格优先级：每轮都从候选链第一个开始找，用「最靠前的可用候选」；前面的候选冷却结束或额度恢复后会立刻回位，不会因为曾经让位过就一直排在后面。关闭则退回「粘性领路」——上一轮成功的候选一直钉在链首，只有它坏了才让位（前缀缓存更热，但前面的候选恢复后不会自动回位）。').volatile(),
  autoBalanceAccounts: Schema.boolean().default(true).description('额度轮流（键名沿用 autoBalanceAccounts）：同一渠道有多个账号时，让当前在用的账号一直用到额度见底，再按余额降序把下一个顶上——换号次数最少，守住上游前缀缓存。关闭后完全按你手动的账号顺序，前面账号见底也不会自动调整。').volatile(),
  autoCompact: Schema.boolean().default(true).description('提前压缩会话上下文：在到达窗口上限之前（默认 55%）就先把前半段历史摘要掉，而不是等原生 80% 水位甚至撞上限之后。压缩用的也是一次免费模型调用，所以留了最小间隔 90 秒。').volatile(),
  compactRatio: Schema.number().default(0.55).description('提前压缩的水位比例（0.2–0.95）：当前上下文 token 占「总代理上报窗口」多少时开始压缩。默认 0.55，明显早于原生阈值（1000000 × 0.8 = 80 万）。').volatile(),
  compactRetainRatio: Schema.number().default(0.2).description('压缩时保留尾部多少比例的上下文（0.02 起，必须低于水位比例）：默认保留最近 20%，其余摘要成一条检查点。').volatile(),
  milestoneCompact: Schema.boolean().default(true).description('里程碑压缩：每跑满若干 step 就顺手压一次（即使还没到水位），避免长工具链把上下文拖到临近上限才开始降智。').volatile(),
  milestoneRatio: Schema.number().default(0.35).description('里程碑压缩的水位比例（0.1 起，且必须低于 compactRatio）：跑满 milestoneSteps 且上下文已超过这个比例时压一次。').volatile(),
  milestoneSteps: Schema.number().default(6).description('里程碑间隔（1–64 个 step）：每跑满这么多 step 且上下文已超过里程碑水位时压一次。').volatile(),
  contextFold: Schema.boolean().default(true).description('请求级上下文折叠：每次真正发请求前先按与本地门同口径（UTF-8 字节/4×1.14）量体，超过模型窗口 90%（或本地门 90 万 token）就把中段历史折叠成一条摘要。宿主原生压缩被 billion-context 接管、而它又没给这次请求归属时，这是唯一还能兜住「超窗 422」的位置。').volatile(),
  contextWindowMode: Schema.string().default('head').description('总代理向宿主上报的上下文窗口取法：head = 链首前几条里最小的（推荐，中途换路不会立刻爆窗口）；lead = 当前领路候选；min / max = 整条链最小 / 最大。原生压缩阈值完全取自这个数字，报大了就永远压不到。').volatile(),
}).description('本地免费总代理（free-model-local）')

/** 进程级单实例：热重载或重复 apply 时复用同一个已拉起的服务。 */
const BOOT_KEY = Symbol.for('free-model-local.boot')

/** 链路候选的静默判定窗口（与上游 CHAIN_SILENCE_MS 同档）。 */
const CHAIN_SILENCE_MS = 25_000
/** 断流续写时引用「已写出的结尾」的字符数上限：太长会把整段答案再发一遍，白烧 token。 */
const CONTINUE_TAIL_MAX = 600
/** 同一候选「不花钱的空失败」连续几次就按「模型不可用」压 6 小时（用户：2 次就可以直接跳了）。 */
const STRIKE_LIMIT = 2
/** 渠道余额情报多久后就被视为过期（过期就不据余额为 0 跳过，宁可试）。 */
const CHANNEL_HEALTH_TTL = 45 * 60_000

/**
 * 断流续写指令：把「已写出的结尾」引用给下一条候选，让它只写剩余部分。
 *
 * 为什么不用 assistant 前缀：实测（多个免费渠道 × 多种参数）把已写正文作为 assistant 前缀
 * 塞回上游时，有的模型直接从头重写（「好的，继续为您介绍杭州。以下是三句话：…」），有的把
 * 前缀原样重播，用户会看到同一段话出现两遍。改成引用式指令后各模型都只写剩余部分。
 */
export function continuationMessage(text) {
  const value = typeof text === 'string' ? text : ''
  if (value === '') return ''
  const tail = value.length > CONTINUE_TAIL_MAX ? value.slice(-CONTINUE_TAIL_MAX) : value
  return '【断流续写】上面这条回答在传输中断掉了，已经写出的结尾是："""' + tail + '"""'
    + '\n请紧接着这段结尾继续往下写剩余部分：不要重复已写的内容，不要重新开头，不要解释或总结，直接续写正文。'
}

/* ─────────────────────────── 服务编排 ─────────────────────────── */

/** 找产品根目录：本包上两级（free-model-local/）。 */
function productRoot() {
  const marker = path.join(PKG_DIR, 'data-dir.txt')
  try {
    const wanted = fs.readFileSync(marker, 'utf8').trim()
    if (wanted !== '' && fs.existsSync(wanted)) return path.resolve(wanted, '..')
  } catch {}
  const guess = path.resolve(PKG_DIR, '..', '..')
  if (fs.existsSync(path.join(guess, 'core', 'packages', 'standalone', 'service.mjs'))) return guess
  return guess
}

export function resolveDataDir(config) {
  const wanted = volatileValue(config?.dataDir)
  if (typeof wanted === 'string' && wanted.trim() !== '') return path.resolve(wanted)
  const env = process.env.FREE_MODEL_LOCAL_DATA
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env)
  return path.join(productRoot(), 'data')
}

function lockAlive(lockFile) {
  try {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    let alive = false
    try { process.kill(lock.pid, 0); alive = true } catch {}
    return { alive, pid: lock.pid }
  } catch { return { alive: false, pid: 0 } }
}

export function readServiceFile(dataDir) {
  const file = path.join(dataDir, 'settings.json')
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return {} }
}

/**
 * 在本进程内拉起服务；被占用则改走 HTTP 假接口（对端进程负责生命周期）。
 * 返回 { mode, service?, url, port, key, endpoint, dispose() }。
 */

/** 用 Electron 自带的 Node 运行时跑一次性 CLI 服务；健康检查通过即认领，退出时杀掉。 */
async function spawnService({ dataDir, port, logger }) {
  const cli = path.join(productRoot(), 'core', 'packages', 'standalone', 'cli.mjs')
  if (!fs.existsSync(cli)) return undefined
  const savedPort = Number.isInteger(port) && port > 0 ? port : 18900
  let child
  try {
    child = spawn(process.execPath, [cli], {
      cwd: path.dirname(path.dirname(path.dirname(cli))),
      detached: false,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FREE_MODEL_LOCAL_CHILD: '1' },
    })
  } catch (error) {
    logger?.warn?.(`free-model-local: 子进程拉起失败（${error?.message ?? error}）`)
    return undefined
  }
  child.on?.('error', error => logger?.warn?.(`free-model-local: 子进程异常（${error?.message ?? error}）`))
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await healthOk(savedPort)) {
      logger?.info?.(`free-model-local: 服务由子进程托管（${savedPort}，pid ${child.pid ?? '?'}）`)
      return {
        mode: 'local', url: `http://127.0.0.1:${savedPort}`, port: savedPort,
        key: readServiceFile(dataDir).forwardKey, child: true,
        dispose: () => { try { child.kill() } catch {} },
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  try { child.kill() } catch {}
  return undefined
}

async function healthOk(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) })
    return response.ok
  } catch { return false }
}

const bootFailures = []

export async function bootService({ dataDir, port, logger }) {
  const savedPort = Number.isInteger(port) && port > 0
    ? port
    : (Number.isInteger(readServiceFile(dataDir).standalonePort) ? readServiceFile(dataDir).standalonePort : 18900)
  // 已有服务在跑（上一代插件拉起的子进程、或用户自己起的独立服务）：直接挂接。
  // 否则进程内启动会撞上 service.lock 的 EEXIST，把插件降级成"服务没起来"的半坏状态。
  if (await healthOk(savedPort)) {
    const liveKey = readServiceFile(dataDir).forwardKey
    if (typeof liveKey === 'string' && liveKey.length >= 8) {
      logger?.info?.(`free-model-local: 挂接已在运行的服务（http://127.0.0.1:${savedPort}）`)
      return { mode: 'attached', url: `http://127.0.0.1:${savedPort}`, port: savedPort, key: liveKey, dispose: undefined }
    }
  }
  let started
  try {
    const servicePath = path.join(productRoot(), 'core', 'packages', 'standalone', 'service.mjs')
    const module = await import(`file://${servicePath.replace(/\\/g, '/')}`)
    fs.mkdirSync(dataDir, { recursive: true })
    started = await module.startStandalone({ dataDir, ...(Number.isInteger(port) && port > 0 ? { port } : {}), refresh: true, logger })
    return {
      mode: 'local', service: started,
      url: started.url, port: started.port, key: readServiceFile(dataDir).forwardKey,
      dispose: () => started.close(),
    }
  } catch (error) {
    const stale = error?.code === 'EEXIST' && !lockAlive(path.join(dataDir, 'service.lock')).alive
    if (stale) {
      try { fs.unlinkSync(path.join(dataDir, 'service.lock')) } catch {}
      return bootService({ dataDir, port, logger })
    }
    const reason = String(error?.message ?? error)
    if (error?.code !== 'EEXIST') logger?.warn?.(`free-model-local: 服务进程内拉起失败（${reason}），尝试挂接已有假接口`)
    bootFailures.push(reason)
    // 宿主进程（Electron）里 import 服务模块可能因环境差异失败：退一步用「子进程」方式拉起，
    // 仍然随 DSH 一起启动、随 DSH 退出收掉，而不是把用户丢给一个不存在的独立服务。
    const child = await spawnService({ dataDir, port: savedPort, logger })
    if (child !== undefined) return child
    const key = readServiceFile(dataDir).forwardKey
    if (typeof key !== 'string' || key.length < 8) return undefined
    logger?.warn?.(`free-model-local: 模式 = 独立服务共联（http://127.0.0.1:${savedPort}/v1），本插件只做协议翻译`)
    return { mode: 'remote', url: `http://127.0.0.1:${savedPort}`, port: savedPort, key, dispose: undefined, bootError: reason }
  }
}

/* ─────────────────────────── 整理（聚合与链） ─────────────────────────── */

const STRIPPED_TOKENS = ['-free', ':free', '-auto', '-preview', '-official', '-swe', '-latest', ':latest', '-max', '-thinking']
export function groupKeyOf(rawId, channels) {
  for (const channel of channels) {
    if (rawId === channel) return undefined
    const marker = `${channel}/`
    if (rawId.startsWith(marker) && rawId.length > marker.length) {
      let key = rawId.slice(marker.length).toLowerCase()
      for (const token of STRIPPED_TOKENS) key = key.replace(token, '')
      key = key.replace(/-+/g, '-').replace(/^-|-$/g, '')
      if (key === 'free' || key === 'auto' || key === '' ) return undefined
      return { channel, key }
    }
  }
  return undefined
}

/**
 * 候选的「模型身份」——自动候选链的主排序轴。
 *
 * 为什么主轴是模型而不是渠道：用户要的是「优先级高的模型烧干了（额度用完）才去用优先级低的模型」。
 * 按渠道排会出现反直觉的结果——弱模型挂在高优先级渠道上时，会把额度还充足的强模型挤到后面，
 * 于是额度先被弱模型烧光。模型优先之后，同一个模型的多条渠道候选连成一块（相邻出现），
 * 渠道优先级只在**同一个模型内部**做 tie-break。
 *
 * 归一化口径必须与 groupKeyOf 完全一致（同一套 STRIPPED_TOKENS、去首尾 '-'）：
 * 否则同一个模型在「整理组」和「自动候选」里会被当成两个模型。
 */
export function modelKeyOf(rawId) {
  const id = String(rawId ?? '')
  const slash = id.indexOf('/')
  if (slash < 0) return undefined
  const key = normalizeModelKey(id.slice(slash + 1))
  if (key === 'free' || key === 'auto' || key === '') return undefined
  return key
}

/** 裸模型名（curator.json / 设置项里写的就是模型名）归一成同一个 key。 */
export function modelKeyFromName(name) {
  const key = normalizeModelKey(String(name ?? ''))
  if (key === 'free' || key === 'auto' || key === '') return undefined
  return key
}

function normalizeModelKey(name) {
  let key = String(name ?? '').toLowerCase()
  for (const token of STRIPPED_TOKENS) key = key.replace(token, '')
  return key.replace(/-+/g, '-').replace(/^-|-$/g, '')
}

/**
 * 模型优先级阶梯：一份「从强到弱」的模型名单。
 *
 * 推导顺序（先到先得，同一个模型只记一次）：
 *   1. data/curator.json 的 modelPriority（用户手工写的模型顺序，权威性最高）；
 *   2. 设置项 Config.modelPriority（设置页里写的模型顺序）；
 *   3. data/chain.json 手写链（按模型首次出现去重）——手写链本身就是用户写下的意图；
 *   4. 目录里模型的首次出现顺序（最后的兜底）。
 *
 * 名单里写的是模型名（如 glm-4.6），按同一套归一化口径比较。
 */
export function modelOrderOf(rows, { curatorPriority = [], configPriority = [], chainIds = [] } = {}) {
  const order = []
  const push = key => {
    if (key !== undefined && key !== '' && !order.includes(key)) order.push(key)
  }
  for (const name of Array.isArray(curatorPriority) ? curatorPriority : []) push(modelKeyFromName(name))
  for (const name of Array.isArray(configPriority) ? configPriority : []) push(modelKeyFromName(name))
  for (const id of Array.isArray(chainIds) ? chainIds : []) {
    const text = String(id ?? '')
    // 带渠道前缀的取模型部分；裸 id 只能当模型名看（它没有模型身份，进不了分桶）
    push(text.includes('/') ? modelKeyOf(text) : modelKeyFromName(text))
  }
  for (const row of Array.isArray(rows) ? rows : []) push(modelKeyOf(String(row?.id ?? '')))
  return order
}

/**
 * 运行期模型阶梯的模块级缓存。
 *
 * 为什么放模块级：候选链的组装入口 installProxyRow() 的签名不能改（有人在同时改它），
 * 它拿不到这份阶梯；放进模块级缓存后，resolveChain 在没拿到显式 modelOrder 时直接取这份，
 * 于是「预览里看到的顺序」和「实际发请求时的顺序」永远是同一份，不会各排各的。
 */
let MODEL_ORDER_HINT = []
export function setModelOrderHint(order) {
  MODEL_ORDER_HINT = Array.isArray(order) ? order.filter(key => typeof key === 'string' && key !== '') : []
}
export function modelOrderHint() {
  return [...MODEL_ORDER_HINT]
}

/** dataDir/curator.json：渠道优先级、模型优先级、人工链、隐藏组。 */
export function readCurator(dataDir) {
  const file = path.join(dataDir, 'curator.json')
  const fallback = { channelPriority: ['trae', 'codebuddy', 'minimax', 'opencode'], modelPriority: [], pools: {}, hidden: [] }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      channelPriority: Array.isArray(raw.channelPriority) && raw.channelPriority.length > 0 ? raw.channelPriority.filter(id => typeof id === 'string') : fallback.channelPriority,
      modelPriority: Array.isArray(raw.modelPriority) ? raw.modelPriority.filter(id => typeof id === 'string' && id.trim() !== '') : fallback.modelPriority,
      pools: raw.pools && typeof raw.pools === 'object' && !Array.isArray(raw.pools) ? raw.pools : fallback.pools,
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter(id => typeof id === 'string') : fallback.hidden,
    }
  } catch { return fallback }
}

/** 由原始目录行构建"整理后"的目录：聚合链条目 + 不参与聚合的原始条目。 */
export function buildCurated(rawRows, curator, cooldowns) {
  const channels = curator.channelPriority
  const groups = new Map()
  const lanes = []
  for (const row of rawRows) {
    const grouped = groupKeyOf(row.id, channels)
    if (!grouped) { lanes.push(row); continue }
    const bucket = groups.get(grouped.key) ?? { key: grouped.key, links: new Map() }
    const byChannel = bucket.links.get(grouped.channel) ?? []
    byChannel.push(row)
    bucket.links.set(grouped.channel, byChannel)
    groups.set(grouped.key, bucket)
  }

  const curated = new Map()
  const rawIds = new Set(rawRows.map(row => row.id))
  const summaries = []
  for (const [key, bucket] of groups) {
    const orderedChannels = [...channels].filter(channel => bucket.links.has(channel))
    const links = orderedChannels.flatMap(channel => bucket.links.get(channel).map(row => row.id))
    if (links.length === 0) { continue }
    // id 冲突时退到 `-pooled` 后缀，保证整理 id 永远唯一
    let id = key
    while (rawIds.has(id) || curated.has(id) === true) id = `${key}-pooled`
    const anchors = orderedChannels.flatMap(channel => bucket.links.get(channel))
    curated.set(id, {
      id,
      name: anchors[0]?.name ? anchors[0].name.replace(new RegExp(`(${STRIPPED_TOKENS.map(reEscape).join('|')})$`, 'i'), '') .replace(/-+$/, '') : key,
      vision: anchors.some(row => row.vision === true),
      contextWindow: Math.max(0, ...anchors.map(row => row.contextWindow ?? 0)) || undefined,
      maxOutput: Math.min(...anchors.map(row => row.maxOutput ?? Number.POSITIVE_INFINITY)) || undefined,
      links,
      chain: orderedChannels.map(channel => ({ channel, models: bucket.links.get(channel).map(row => row.id) })),
    })
    summaries.push({ id, name: curated.get(id).name, links: orderedChannels })
  }
  for (const row of lanes) {
    if (curator.hidden.includes(row.id)) continue
    if (curated.has(row.id)) continue
    curated.set(row.id, row.links === undefined ? { ...row } : row)
  }
  for (const [poolId, links] of Object.entries(curator.pools)) {
    const id = poolId.startsWith('pool:') ? poolId : `pool:${poolId}`
    const members = links.filter(link => rawIds.has(typeof link === 'string' ? link : link.id))
    if (members.length === 0) continue
    curated.set(id, {
      id, name: `组合：${poolId}`,
      vision: members.some(link => rawRows.find(row => row.id === link)?.vision === true),
      contextWindow: Math.max(0, ...members.map(link => rawRows.find(row => row.id === link)?.contextWindow ?? 0)) || undefined,
      maxOutput: Math.min(...members.map(link => rawRows.find(row => row.id === link)?.maxOutput ?? Number.POSITIVE_INFINITY)) || undefined,
      links: members,
      manual: true,
    })
  }
  // 冷却按"整理条目"所属链入口记录；这里给排序函数用
  return { rows: [...curated.values()], summaries }
}
const reEscape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/* ─────────────────────── 候选链解析（设置页可视化与运行共用） ─────────────────────── */

export const CHAIN_POLICIES = ['auto', 'accounts', 'public']
const AVAILABILITY_ORDER = { listed: 0, healthy: 0, unknown: 1, throttled: 2, 'region-blocked': 3 }

export const PROVIDER_LABELS = Object.freeze({
  trae: 'TRAE', buddy: 'CodeBuddy', codebuddy: 'CodeBuddy', minimax: 'MiniMax',
  opencode: 'OpenCode', workbuddy: 'WorkBuddy', loomy: 'Loomy',
  lobsterai: 'LobsterAI', qoder: 'Qoder', qodercn: 'Qoder CN',
  cline: 'Cline', zcode: 'ZCode', raccoon: 'Raccoon', codearts: 'CodeArts',
})

export function providerLabel(id) {
  return PROVIDER_LABELS[id] ?? id
}

/** 原始行的渠道归属：目录 summary 优先，其次按 `渠道/` 前缀，最后归入 kilo / anonymous。 */
export function channelOfRow(row, channels = [], summary = new Map()) {
  const fromSummary = summary.get(row?.id)?.channel
  if (typeof fromSummary === 'string' && fromSummary !== '') return fromSummary
  if (typeof row?.channel === 'string' && row.channel !== '') return row.channel
  const id = String(row?.id ?? '')
  for (const channel of channels) if (id.startsWith(`${channel}/`)) return channel
  // 匿名车道是裸名（beam-free），其余带 `提供方/模型` 前缀的行来自 Kilo 公共目录
  if (id.includes('/')) return 'kilo'
  return 'anonymous'
}

function availabilityOf(id, summary, availability) {
  return summary.get(id)?.availability ?? availability.get(id)?.availability ?? 'unknown'
}

function ttftOf(id, summary, availability) {
  const value = summary.get(id)?.ttftMs ?? availability.get(id)?.ttftMs
  return typeof value === 'number' && value >= 0 ? value : Number.POSITIVE_INFINITY
}

/**
 * 自动候选顺序：**模型优先**（模型优先级阶梯 → 同模型内按渠道优先级 → 可用性 → TTFT）。
 *
 * 为什么主轴是模型而不是渠道（用户原话：「按模型优先级，优先级高的模型烧干了以后才去用优先级低的模型，
 * 主顺序是模型而不是渠道」）：按渠道排会出现反直觉的结果 —— 挂在高优先级渠道上的**弱模型**
 * 会排在挂在低优先级渠道上的**强模型**前面，于是额度先被弱模型烧光，强的反而没机会上。
 * 模型优先之后，同一个模型的多条渠道候选连成一块（相邻出现），
 * 渠道优先级只在**同一个模型内部**做 tie-break —— 这正是「渠道顺序作用于同名整理组内部」那条规则。
 *
 * policy 只决定**资格**（谁有资格进链），不决定顺序：
 *   auto     = 账号渠道 + Kilo 公共车道 + 匿名公共车道；
 *   accounts = 只有账号渠道（channelPriority 里配的那些）；
 *   public   = 只有公共车道（Kilo + 匿名）。
 * 明确 region-blocked 的车道不占候选位；其余（throttled 等）排在后面，额度恢复后自动上位。
 *
 * @param {string[]} modelOrder 模型优先级阶梯（模型 key，从强到弱）；留空则按目录出现顺序兜底。
 */
export function orderAutoRows(rows, { policy = 'auto', channels = [], summary = new Map(), availability = new Map(), modelOrder = [] } = {}) {
  const rank = channel => {
    const index = channels.indexOf(channel)
    return index === -1 ? channels.length + 1 : index
  }
  const enriched = rows.map(row => ({
    row,
    channel: channelOfRow(row, channels, summary),
    modelKey: modelKeyOf(row.id),
    availability: availabilityOf(row.id, summary, availability),
    ttft: ttftOf(row.id, summary, availability),
  }))
  const byQuality = (a, b) => (AVAILABILITY_ORDER[a.availability] ?? 1) - (AVAILABILITY_ORDER[b.availability] ?? 1)
    || a.ttft - b.ttft || a.row.id.localeCompare(b.row.id)
  // policy 只管资格：谁有资格进候选链（顺序一律由模型阶梯决定）
  const eligible = enriched.filter(entry => {
    if (policy === 'accounts') return channels.includes(entry.channel)
    if (policy === 'public') return !channels.includes(entry.channel)
    return true
  })
  // 按模型分桶：同一个模型的所有渠道候选必须连成一块（相邻出现），
  // 这样「这个模型在渠道 A 撞额度 → 换渠道 B 继续试」才成立。
  const buckets = new Map()
  for (const entry of eligible) {
    const key = entry.modelKey ?? ''
    const bucket = buckets.get(key) ?? []
    bucket.push(entry)
    buckets.set(key, bucket)
  }
  // 模型优先级阶梯：名单里靠前的模型排前面；没进名单的模型排后面；
  // 认不出模型身份的行（裸 id 公共车道）垫底 —— 它们没有强弱可比性。
  const ladder = Array.isArray(modelOrder) ? modelOrder.filter(key => typeof key === 'string' && key !== '') : []
  const modelRank = key => {
    if (key === '') return ladder.length + 2
    const index = ladder.indexOf(key)
    return index === -1 ? ladder.length + 1 : index
  }
  const ordered = [...buckets.values()]
    .sort((a, b) => modelRank(a[0].modelKey ?? '') - modelRank(b[0].modelKey ?? ''))
    .flatMap(bucket => bucket.sort((a, b) => rank(a.channel) - rank(b.channel) || byQuality(a, b)))
  const usable = ordered.filter(entry => entry.availability !== 'region-blocked')
  return (usable.length > 0 ? usable : ordered).map(entry => entry.row.id)
}

/**
 * 同渠道多账号的取号顺序（第三层优先级：渠道内的额度轮流）。
 *
 * 服务端 AccountPool 严格按手动顺序取第一个可用账号。这里要解决的问题**不是**
 * 「第一个账号被用到见底、其余闲置」（那是特征，不是缺陷），而是「前面账号见底后
 * 后面的账号能不能立刻顶上、以及能不能守住缓存」。
 *
 * 曾经的实现是「按今日用量平摊」：谁今天用得少谁排第一。它确实把消耗摊开了，
 * 但代价是**每轮都换账号 = 每轮都换上游凭据**，上游前缀缓存随之归零 ——
 * 长会话一次几万 token 重编码，省下的免费额度还不一定够烧掉的缓存。
 * 用户要的是「额度轮流」：一个账号吃到见底，再轮到下一个，而不是每轮抓阄。
 *
 * 现在的规则：
 *   ① 分档：还有额度（>0）→ 未知（查不到，不当成 0）→ 已知为 0；
 *   ② 领号账号（当前顺序第一位）只要不是「已知见底」就**钉死在首位**（余额查不到也钉着：
 *      为一次查询抖动换号，等于白付一次整段上下文重编码），缓存保持热；
 *   ③ 它见底/限流后，顺位顶上来的是「余额最多」的可用账号 —— 让它一次吃到见底，
 *      把换号次数压到最低；
 *   ④ usedToday 只做同档平手的次要 tie-break，不再主导换号。
 *
 * 余额未知排在「有额度」之后、「已为 0」之前 —— 与智能调度同一原则：宁可试，
 * 也不因为一次查询失败就把一个账号打入冷宫。
 *
 * @param {string[]} accounts 启用账号 id（当前顺序）
 * @param {{creditOf?: Map<string, number>, usedToday?: Map<string, number>}} intel
 * @returns {string[]} 期望顺序（新数组）
 */
export function planAccountOrder(accounts, { creditOf = new Map(), usedToday = new Map() } = {}) {
  const ids = (Array.isArray(accounts) ? accounts : []).filter(id => typeof id === 'string' && id !== '')
  const band = id => {
    const credit = creditOf.get(id)
    if (credit === undefined) return 1
    return credit > 0 ? 0 : 2
  }
  const lead = ids[0]
  const keyOf = id => {
    const credit = creditOf.get(id)
    // 余额降序：余额大的先用，让它一个账号吃到见底再换（减少换号次数＝减少缓存重编码）
    return credit === undefined ? 1 : credit > 0 ? 1 + credit : 0
  }
  return [...ids].sort((a, b) => {
    /*
     * 领号账号钉在首位，只要它不是「已知见底」（band 0 = 还有额度，band 1 = 查不到）。
     * 把 band 1 也钉住是必须的：余额查询偶尔失败一次就把正在用的账号换掉，等于为了一次
     * 查询抖动付一次整段上下文重编码。真的见底了也不要紧——服务端自己会跳过它。
     */
    if (a === lead && band(a) !== 2) return -1
    if (b === lead && band(b) !== 2) return 1
    const ba = band(a)
    const bb = band(b)
    if (ba !== bb) return ba - bb
    const ka = keyOf(a)
    const kb = keyOf(b)
    if (ka !== kb) return kb - ka
    const ua = usedToday.get(a) ?? 0
    const ub = usedToday.get(b) ?? 0
    if (ua !== ub) return ua - ub
    return 0
  })
}

/**
 * 签到的「收工判据」：今天到底算不算签完。
 *
 * 只看 failed/inactive 是不够的——服务刚起来时账号还没读出来，一趟「问了 0 个渠道」
 * 也会被记成「今日已完成」，之后一整天 30 分钟一次全都直接 return，一分没领
 * （用户实测：开机那天所有渠道都没签到）。所以必须再加一条覆盖度：
 *   1) 预期要问的渠道（有启用账号的那些）一个都不能漏；
 *   2) 不能有失败，也不能有待开通；
 *   3) expected 为 0 = 一个账号都没读到 → 那是没开工，不是收工。
 *
 * @param {{expected?: string[], asked?: string[], counts?: {failed?: number, inactive?: number}}} input
 * @returns {{complete: boolean, coverage: {expected: number, asked: number, missed: string[]}}}
 */
export function checkinVerdict({ expected = [], asked = [], counts = {}, carried = [] } = {}) {
  const expectedIds = (Array.isArray(expected) ? expected : []).filter(id => typeof id === 'string' && id !== '')
  const askedSet = new Set(Array.isArray(asked) ? asked : [])
  // carried = 今天更早一趟已经问出结论、这一趟不再重复打的渠道。它们不是「漏问」：
  // 补漏趟只重打 failed/待开通的那几个，剩下的按已收工记账（见 checkinVerdictRows）。
  for (const id of Array.isArray(carried) ? carried : []) {
    if (typeof id === 'string' && id !== '') askedSet.add(id)
  }
  const missed = expectedIds.filter(id => !askedSet.has(id))
  const failed = Number(counts?.failed) || 0
  const inactive = Number(counts?.inactive) || 0
  return {
    coverage: { expected: expectedIds.length, asked: expectedIds.length - missed.length, missed },
    complete: expectedIds.length > 0 && missed.length === 0 && failed === 0 && inactive === 0,
  }
}

/**
 * 逐渠道判定「今天还有没有事」：签到收工不能只看全局 failed/inactive 计数——
 * 那样一个过期凭据（lobsterai 实测）加几个待开通账号（qoder/qodercn 共 3 个）会把
 * 已经 `already-claimed` 的 6 个渠道一起拖着，每 30 分钟全量重打一遍 10 个渠道。
 * claimed / already-claimed / unsupported 都是「今天已有结论」；failed（额度、凭据）与
 * inactive（待开通）还没结论，下一趟只重打它们。空渠道 = 本轮没问到 → 也算没结论。
 */
export function checkinVerdictRows(channels = []) {
  const open = []
  const settled = {}
  for (const entry of Array.isArray(channels) ? channels : []) {
    const provider = String(entry?.provider ?? '')
    if (provider === '') continue
    const pending = (Number(entry?.failed) || 0) + (Number(entry?.inactive) || 0)
    const got = (Number(entry?.claimed) || 0) + (Number(entry?.alreadyClaimed) || 0)
    const asked = got + (Number(entry?.unsupported) || 0) + pending
    if (pending > 0 || asked === 0) { open.push(provider); continue }
    settled[provider] = {
      text: String(entry?.text ?? ''),
      claimed: Number(entry?.claimed) || 0,
      alreadyClaimed: Number(entry?.alreadyClaimed) || 0,
      unsupported: Number(entry?.unsupported) || 0,
      // 收工时该渠道有几个启用账号：数量涨了（下午又接入一个）就不能跳过它，
      // 否则新账号整天不会签。
      accounts: Number(entry?.accounts) || 0,
      // 无签到接口的渠道本来就问不出结论，按账号数判会整天重打，直接记收工。
      noInterface: got === 0,
    }
  }
  return { open, settled }
}

/**
 * 已收工的渠道要不要重新问一遍。跳过已收工是省额度的关键（一个过期凭据拖着 10 个渠道
 * 每 30 分钟全量重打是纯烧），但两种情况必须重打：
 *   1) 收工之后又接入了新账号（启用账号数涨了）——新那个号今天的分还没人问过；
 *   2) 上一趟问出的只是「无签到接口」（noInterface，零真结论）——渠道能力可能是后来才
 *      打开的（实测服务端漏报过 qodercn「未开启」，直接 claim 却领到 +100），
 *      不能一次「不支持」就记一辈子。
 */
export function checkinChannelNeedsRetry(prior, liveAccounts = 0) {
  if (prior === null || prior === undefined) return true
  if (prior.noInterface === true) return true
  return (Number(liveAccounts) || 0) > (Number(prior.accounts) || 0)
}

/** `channel:trae` / `group:glm-4.6` / `pool:名字` / `lane:id` / `all` / 裸 id。 */
export function parseChainToken(token) {
  const text = String(token ?? '').trim()
  if (text === '') return undefined
  if (text === 'all' || text === '*') return { kind: 'all', value: '' }
  if (text === 'accounts' || text === 'channels') return { kind: 'accounts', value: '' }
  if (text === 'public' || text === 'lanes') return { kind: 'public', value: '' }
  for (const prefix of ['channel:', 'group:', 'pool:', 'lane:']) {
    if (text.startsWith(prefix)) {
      const value = text.slice(prefix.length).trim()
      return value === '' ? undefined : { kind: prefix.slice(0, -1), value }
    }
  }
  return { kind: 'id', value: text }
}

/**
 * 自动链的下限保障：账号渠道占满候选上限时，仍给 Kilo 与匿名各留一条公共候选，
 * 否则所有账号同时限流时总代理会无路可退。
 */
export function reservePublicTail(links, { limit = 12, channels = [], summary = new Map() } = {}) {
  const bounded = Array.isArray(links) ? links : []
  if (bounded.length <= limit) return bounded
  const channelOf = id => channelOfRow({ id }, channels, summary)
  const publicIds = bounded.filter(id => {
    const channel = channelOf(id)
    return channel === 'kilo' || channel === 'anonymous'
  })
  if (publicIds.length === 0) return bounded.slice(0, limit)
  const reserved = []
  for (const channel of ['kilo', 'anonymous']) {
    const first = publicIds.find(id => channelOf(id) === channel)
    if (first !== undefined) reserved.push(first)
  }
  const publicSet = new Set(publicIds)
  const accounts = bounded.filter(id => !publicSet.has(id))
  const head = accounts.slice(0, Math.max(0, limit - reserved.length))
  const tail = reserved.slice(0, Math.max(0, limit - head.length))
  return [...head, ...tail]
}

/**
 * 把设置页的 tokens / 自动策略解析成一条候选链，并逐 token 给出「命中了什么 / 为什么没命中」。
 * 这是运行期 installProxyRow() 与设置页预览共用的唯一实现。
 */
export function resolveChain({
  tokens = [], policy = 'auto', rows = [], groups = new Map(), pools = {},
  channels = [], summary = new Map(), availability = new Map(), maxChain = 12, forbidPaidChannels = false, thinkingDepth = 0,
  // 模型优先级阶梯（主排序轴）：没显式给就取模块级缓存（运行期由 refresh() 写入）
  modelOrder = modelOrderHint(),
} = {}) {
  const rawIds = new Set(rows.map(row => row.id))
  const rawById = new Map(rows.map(row => [row.id, row]))
  const policyUsed = CHAIN_POLICIES.includes(policy) ? policy : 'auto'
  const limit = Number.isFinite(maxChain) ? Math.max(1, Math.min(64, Math.trunc(maxChain))) : 12
  const list = (Array.isArray(tokens) ? tokens : []).filter(token => typeof token === 'string' && token.trim() !== '')

  const PAID_CHANNELS = new Set(['deepseek', 'deepseek-account', 'ds', 'ds-api', 'doubao', 'zhipu', 'anthropic', 'openai', 'azure-openai'])
  const isPaid = id => {
    const channel = channelOfRow(rawById.get(id), channels, summary)
    return PAID_CHANNELS.has(channel) || [...PAID_CHANNELS].some(p => id.startsWith(`${p}/`))
  }
  const filterPaid = ids => forbidPaidChannels ? ids.filter(id => !isPaid(id)) : ids

  const expand = spec => {
    if (spec === undefined) return undefined
    if (spec.kind === 'all') return orderAutoRows(rows, { policy: 'auto', channels, summary, availability, modelOrder })
    if (spec.kind === 'accounts') return orderAutoRows(rows, { policy: 'accounts', channels, summary, availability, modelOrder })
    if (spec.kind === 'public') return orderAutoRows(rows, { policy: 'public', channels, summary, availability, modelOrder })
    if (spec.kind === 'channel') {
      return orderAutoRows(rows, { policy: 'auto', channels, summary, availability, modelOrder })
        .filter(id => channelOfRow(rawById.get(id), channels, summary) === spec.value || id.startsWith(`${spec.value}/`))
    }
    if (spec.kind === 'group') {
      const group = groups.get(spec.value)
      return group === undefined ? undefined : [...group.links].filter(id => rawIds.has(id))
    }
    if (spec.kind === 'pool') {
      const members = pools[spec.value] ?? pools[`pool:${spec.value}`] ?? pools[spec.value.replace(/^pool:/, '')]
      return members === undefined ? undefined : members.map(link => typeof link === 'string' ? link : link?.id).filter(id => rawIds.has(id))
    }
    if (spec.kind === 'lane') return rawIds.has(spec.value) ? [spec.value] : undefined
    // 裸 id：原始模型 → 整理组 → 组合池，依次兼容，避免旧配置里的 group id 失效
    if (rawIds.has(spec.value)) return [spec.value]
    const group = groups.get(spec.value)
    if (group !== undefined) return [...group.links].filter(id => rawIds.has(id))
    const members = pools[spec.value]
    if (members !== undefined) return members.map(link => typeof link === 'string' ? link : link?.id).filter(id => rawIds.has(id))
    return undefined
  }

  const sources = []
  const collected = []
  for (const token of list) {
    const spec = parseChainToken(token)
    const ids = expand(spec)
    if (spec === undefined) {
      sources.push({ token, kind: 'id', value: token, count: 0, error: '无法解析' })
      continue
    }
    if (ids === undefined) {
      sources.push({ token, kind: spec.kind, value: spec.value, count: 0, error: '目录中没有匹配项' })
      continue
    }
    if (ids.length === 0) {
      sources.push({ token, kind: spec.kind, value: spec.value, count: 0, error: '匹配为空' })
      continue
    }
    const unique = [...new Set(ids)]
    collected.push(...unique)
    sources.push({ token, kind: spec.kind, value: spec.value, count: unique.length })
  }

  const configured = list.length > 0
  const autoOrdered = () => orderAutoRows(rows, { policy: policyUsed, channels, summary, availability, modelOrder })
  const autoLinks = () => reservePublicTail(filterPaid(autoOrdered()), { limit, channels, summary })
  let links = configured ? filterPaid(collected) : autoLinks()
  links = [...new Set(links)]
  // 评审/向量/重排这类专用模型不是对话模型，排在链首只会白等：从整理结果里剔掉（剔空则保留原样）。
  const chatOnly = links.filter(id => !NON_CHAT_MODEL.test(String(id)))
  if (chatOnly.length > 0) links = chatOnly
  const matched = links.length
  links = links.slice(0, limit)
  const total = links.length
  const warnings = []
  if (forbidPaidChannels && matched > 0 && matched < [...new Set(collected)].length) {
    warnings.push('已过滤付费渠道，候选链只保留免费模型')
  }
  if (configured) {
    for (const source of sources) if (source.error !== undefined) warnings.push(`${source.token}：${source.error}`)
    if (links.length === 0) {
      warnings.push('手写链路一条都没命中，已回退到自动候选')
      links = autoLinks()
      return { policy: 'auto', configured: true, fallback: true, links, total: links.length, sources, warnings, maxChain: limit }
    }
  }
  if (matched > total) warnings.push(`候选 ${matched} 条，按上限只保留前 ${total} 条`)
  return { policy: configured ? 'custom' : policyUsed, configured, fallback: false, links, total, sources, warnings, maxChain: limit }
}

const NON_CHAT_MODEL = /(judge|embed|rerank|ocr|moderation|guard|tts|asr|vision-ocr)/i
const PROXY_ID = 'free-proxy'
const PROXY_NAME = '本地免费总代理'

/**
 * 失败原因归类 —— 决定这条候选该压多久、以及设置页该怎么如实解释。
 *
 * 免费渠道的失败五花八门，用同一条 15 分钟冷却糊住会造成两种反向损害：
 *  - 「模型已下架 / 地区受限」这类短期不可能恢复的，15 分钟后又去撞，白等一次 25 秒；
 *  - 「今日免费额度用尽」这类要按天恢复的，15 分钟后又去撞，同样白等。
 * 所以按「多久之后可能真的不一样」分档，而不是一律 15 分钟。
 *
 * @param {string} message 上游错误文案
 * @returns {{kind: string, label: string, cooldownMs: number}}
 */
export function classifyLinkFailure(message) {
  const text = String(message ?? '')
  const rules = [
    // 本地门 / 硬墙必须排在最前面：这类失败文案里常带着 429/限流字样或上游回传的错误壳，
    // 被 quota 规则先接住就会给候选压 45 分钟冷却，而真正的问题在本机上下文体量。
    // 它们也不该被当成「这条候选坏了」——换任何候选重发同一份超窗 body 都是一样的结果。
    {
      kind: 'oversize',
      re: /(oversized request refused locally|exceeds the [\d,]+ ?tok window|context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|request too large)/i,
      label: '上下文超窗（本地门 / 上游硬墙）',
      cooldownMs: 0,
    },
    {
      kind: 'local-gate',
      re: /(billion-context refused this request locally|x-bili-gate|takeover gate refused|no active initiator attribution|bili proxy did not come up|bili proxy died|unresponsive within the wait budget)/i,
      label: '本地门拒绝（代理/归属，不是渠道）',
      cooldownMs: 0,
    },
    {
      // ACP（billion-context）对「DSH 原生压缩调用」的第二代拒绝文案：不是代理没起来，
      // 而是它明确表示「压缩归我」，于是把整个原生压缩请求 422 掉。它与渠道毫无关系 ——
      // 实测 2026-11-12 08:13:24 一条这样的本地拒绝，被下面的 error 档接住、连续两次后
      // 把 6 条候选一起按「模型不可用」压了 6 小时（用户看到的就是「这批渠道全坏了」）。
      // 文案里既没有 "refused this request locally"、也没有 x-bili-gate 时，只能靠这句特征。
      //
      // 为什么单独一个 kind（而不是并进 local-gate）：这条拒绝是**按内容**判定的 ——
      // ACP 用 DSH_COMPACTION_INSTRUCTION_PREFIX 认出「这是一次原生压缩调用」就拒，
      // 与请求体有多大无关。所以「折叠后重发同一轮」对它没有任何意义（只会再撞一次），
      // 收尾文案也不该说「本机上下文门」—— 真正发生的事是「这次调用本来就不该发」。
      kind: 'acp-compaction',
      re: /(native compaction call refused by billion-context|bili owns compression on this lane|dsh compaction checkpoint durably shadows)/i,
      label: 'ACP 接管压缩（原生压缩调用被拒，与渠道无关）',
      cooldownMs: 0,
    },
    {
      // 余额 / 积分不足 = **渠道账号**本身没钱了 → 渠道级封印：这个渠道剩下的候选都别试。
      kind: 'balance',
      re: /(余额不足|积分不足|余额已用尽|请充值|充值|欠费|\bbalance\b|\bcredits?\b)/i,
      label: '渠道余额 / 积分不足',
      cooldownMs: 45 * 60_000,
    },
    {
      // 额度用尽 = 账号在这个**模型**上的配额烧干了 → 模型级封印：
      // 同一个模型换到别的渠道也一样撞墙（配额跟着模型走），但别的模型不受牵连。
      kind: 'quota',
      re: /(free usage limit|free_usage_limit|usage limit reached|usage_limit|quota|额度|限额|exceeded your current quota)/i,
      label: '模型额度用尽',
      cooldownMs: 45 * 60_000,
    },
    {
      // 限流 = 只是这一下太快，换条候选/等会儿再来就行 → 只冷却这一条候选，不牵连同模型/同渠道。
      kind: 'throttle',
      re: /(too many requests|rate limit|rate_limit|\b429\b)/i,
      label: '上游限流',
      cooldownMs: 15 * 60_000,
    },
    {
      kind: 'model-dead',
      re: /(model[^\n]{0,24}not found|model is not found|no such model|not available in your country|地区|已停用|invalid model|does not exist)/i,
      label: '模型不可用（下架 / 地区受限）',
      cooldownMs: 6 * 60 * 60_000,
    },
    {
      kind: 'auth',
      re: /(unauthorized|invalid api key|401|403|credential|凭据|未激活|inactive|login required|请先登录)/i,
      label: '账号未激活 / 凭据失效',
      cooldownMs: 20 * 60_000,
    },
    {
      kind: 'truncated',
      re: /(upstream stream ended before a completion event|stream ended|unexpected end|premature|aborted)/i,
      label: '上游提前断流',
      cooldownMs: 15 * 60_000,
    },
  ]
  for (const rule of rules) if (rule.re.test(text)) return { kind: rule.kind, label: rule.label, cooldownMs: rule.cooldownMs }
  return { kind: 'error', label: '上游报错', cooldownMs: 15 * 60_000 }
}

/**
 * 把「错误对象」还原成可分类的文案。
 *
 * 为什么需要它：本地门（ACP / bili）拒绝时，HTTP 头 x-bili-gate 才是权威信号，正文有时是空的、
 * 有时是一句改过写法的新文案。只按 message 做正则，迟早会漏 —— 一漏就给候选压 15 分钟冷却
 * 甚至升 model-dead 6 小时，于是「本机上下文太大」被记成「这批渠道全坏了」。
 * 这里把 header 拼进文案，让 classifyLinkFailure 无论如何都能命中。
 *
 * @param {unknown} error translateOnce 抛出的错误（可能带 gate/status 字段）
 * @returns {string}
 */
export function describeLinkError(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const gate = error !== null && typeof error === 'object' && typeof error.gate === 'string' ? error.gate : ''
  if (gate === '') return raw
  const lower = gate.toLowerCase()
  // oversize 变体（oversize-refusal-unattributed 等）要落到「超窗」而不是泛化的「本地门」
  return lower.includes('oversize')
    ? `oversized request refused locally（x-bili-gate: ${gate}）：${raw}`
    : `x-bili-gate ${gate}：${raw}`
}

/** 模型名归一化：`Kimi-K3.1-Pro` 与账号限流里记的 `kimi-k3.1-pro` 要能对上。 */
export function normalizeModelName(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * 候选降链：整理条目为 links（按渠道优先级 + 失败冷却重排），原始 id 为 [自身]；总代理尊重配置顺序。
 *
 * 第 5 个参数 `extra` 是本轮新增的「智能调度」注入点：
 *  - `penalties`：link → 解禁时刻（合并了本地冷却、账号级 modelRateLimits、额度耗尽）；
 *  - `health`：渠道健康度名次（额度还能用的渠道排前面，余额为 0 的排后面）。
 * 两个都可省略 —— 省略时行为与旧版完全一致（冒烟测试就是按 4 参调用的）。
 */
export function chainFor(rawId, curatedById, cooldowns, channels, extra) {
  const row = curatedById.get(rawId)
  if (row === undefined) return [rawId]
  const rank = channelId => {
    const index = channels.indexOf(channelId)
    return index === -1 ? channels.length : index
  }
  const channelOf = linkId => {
    for (const channel of channels) if (linkId.startsWith(`${channel}/`)) return channel
    return ''
  }
  const penalties = extra?.penalties
  const health = typeof extra?.health === 'function' ? extra.health : undefined
  const now = Date.now()
  // 惩罚必须按「还剩多久解禁」比较，不能直接比较绝对时间戳。
  //
  // 旧写法是 `penalties.get(link) ?? cooldowns.get(link) ?? 0` —— 冷却表里存的是**绝对解禁时刻**，
  // 一条候选失败过一次以后，这个数就是 1.79e12 量级的大正数；即使冷却早就结束，它依然比
  // 「从未失败过」的候选（0）大得多，稳定排序于是把它永久压在链尾：**一旦排到后面就再也回不到前面**。
  // 实测复现：trae/a 冷却结束一小时后，顺序仍是 trae/b → trae/c → trae/a。
  // 改成剩余毫秒后，已解禁的候选归零、与从未失败的候选完全同档，排序自动回到配置顺序。
  const penaltyOf = link => {
    const until = penalties?.get(link) ?? cooldowns.get(link) ?? 0
    return until > now ? until - now : 0
  }
  // 代理行（总代理）本身就是候选链，它的顺序既是整理结果也是执行顺序 ——
  // 一旦有账号级限流 / 渠道健康情报，就必须重新排序，否则智能调度在主路径上等于没生效。
  // 但代理行**只用「证据」重排**（penalty、health），绝不再按渠道优先级聚堆：
  // 链是人工按 DS Flash 优先交替排出来的（trae / lobsterai 交替），按渠道分组会毁掉这个顺序。
  // Array.prototype.sort 是稳定排序，所以没有证据的候选保持配置顺序。
  const sortLinks = (links, ranked) => [...links]
    .map(link => {
      const channel = channelOf(link)
      return { link, channel, penalty: penaltyOf(link), health: health === undefined ? 0 : health(channel) }
    })
    .sort((a, b) => (ranked
      ? a.penalty - b.penalty || a.health - b.health || rank(a.channel) - rank(b.channel)
      : a.penalty - b.penalty || a.health - b.health))
    .map(entry => entry.link)
  if (row.proxy === true) {
    const links = Array.isArray(row.links) && row.links.length > 0 ? row.links : [rawId]
    return extra === undefined ? [...links] : sortLinks(links, false)
  }
  if (!Array.isArray(row.links) || row.links.length <= 1) return row.links?.length ? row.links : [rawId]
  return sortLinks(row.links, true)
}

/* ─────────────────────────── 协议翻译 ─────────────────────────── */

const SILENT = Symbol('free-model-local.silent')
async function awaitOrSilence(promise, ms) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(SILENT), ms) }),
    ])
  } finally { clearTimeout(timer) }
}
/**
 * 什么算「已经交出去的答案」：只有正文增量。
 *
 * 工具调用增量不能算提交 —— 一旦提交就要立刻把帧吐给会话，而工具调用的 arguments 是分片来的，
 * 上游在半个 JSON 处断流时，会话里会留下一个参数残缺的 tool-call 块。所以工具调用帧先缓在
 * held 里，收流成功后再整体交出。
 */
const commitsAnswer = chunk => chunk?.type === 'text-delta'

class SseReader {
  constructor(body) { this.reader = body.getReader(); this.buffer = '' }
  async *events() {
    let rest = this.buffer
    while (true) {
      const { done, value } = await this.reader.read()
      if (done) break
      rest += new TextDecoder().decode(value, { stream: true })
      let index
      while ((index = rest.indexOf('\n\n')) !== -1) {
        const frames = rest.slice(0, index)
        rest = rest.slice(index + 2)
        for (const frame of frames.split('\n')) {
          const line = frame.replace(/\r$/, '')
          if (line.startsWith('data:')) yield line.slice(5).trim()
        }
      }
    }
  }
}

const MODEL_DEFAULT_CONTEXT = 131072
const MODEL_DEFAULT_OUTPUT = 8192

function mapUsage(usage) {
  const cached = Number(usage?.prompt_tokens_details?.cached_tokens ?? 0) || 0
  const reasoning = Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0) || 0
  return {
    inputTokens: Math.max(0, Number(usage?.prompt_tokens ?? 0) - cached) || 0,
    outputTokens: Number(usage?.completion_tokens ?? 0) || 0,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    totalTokens: Number(usage?.total_tokens ?? 0) || 0,
  }
}

/* ─────────────────────────── 适配器 ─────────────────────────── */

/** 兜底视觉估算 —— 结构照抄上游 FALLBACK_IMAGE_PRICING。 */
const FALLBACK_IMAGE_PRICING = Object.freeze({
  priceImages(images) {
    return images.map(image => image.offloaded === true
      ? { visualTokens: 0, text: '[image omitted]' }
      : { visualTokens: 1024, text: '[image]' })
  },
})

export class FreeModelLocalAdapter {
  constructor({ logger, channels }) {
    this.logger = logger
    this.channels = channels
    this.endpoint = ''
    this.apiKey = ''
    /** @type {Map<string, object>} 原始目录行 */
    this.rawById = new Map()
    /** @type {Map<string, object>} 整理后目录行（聚合链 / 手工组 / 公共车道） */
    this.curatedById = new Map()
    /** @type {Map<string, object>} 原始模型 id → 管理面目录行（含 channel / availability / ttftMs） */
    this.summary = new Map()
    /** @type {Map<string, object>} 原始模型 id → 可用性（summary 缺席时由 /v1/models 兜底） */
    this.availability = new Map()
    /** @type {Map<string, {links: string[], channels: string[]}>} 整理组 id → 成员 */
    this.groups = new Map()
    /** @type {Record<string, string[]>} curator.json 的手工组合池 */
    this.pools = {}
    /** 管理面同步结果 */
    this.catalogSyncedAt = 0
    this.probedAt = 0
    this.channelsState = { state: 'unknown', error: '' }
    this.lastRefreshAt = 0
    this.lastRefreshError = ''
    /** 最近一次链解析结果（设置页/概览展示） */
    this.chainInfo = { policy: 'auto', configured: false, fallback: false, links: [], total: 0, sources: [], warnings: [], maxChain: 12 }
    /** link 失败冷却：link id → 解禁时刻 */
    this.cooldowns = new Map()
    /**
     * 账号级限流（来自服务端账号池的 modelRateLimits）：link id → 解禁时刻。
     *
     * 与 `cooldowns` 分开是因为语义不同：`cooldowns` 是**本地观察到的失败**（可能只是网络抖动），
     * 而这里是**上游明确告知的额度窗口**（服务端持久化在账号包里）。后者在 pass 2「忽略冷却重试」
     * 时也不该被忽略 —— 撞进去注定还要再等 25 秒，白白消耗一次上下文重发的 token。
     */
    this.accountLimits = new Map()
    /** link id → { kind, label, message, at }：最近一次失败的真实原因（设置页如实展示） */
    this.failureNotes = new Map()
    /** 频道健康度：channel → 0（额度正常 / 未知）/ 1（已知余额为 0）/ 2（没有启用账号） */
    this.channelHealth = new Map()
    this.accountLimitsAt = 0
    /**
     * 频道级额度封印（live quota gate）：channel → 解禁时刻。
     *
     * 与「一条候选的冷却」不同：一条候选撞上「额度用尽 / 限流」时，同渠道下其它候选
     * 大概率也撞同一个账号池/n 配额，继续试只会每条都白烧一次上下文重发的 token
     * （换候选 = 重新编码整段 prefix）。所以 fair 失败时把**整个渠道**押进同一个窗口，
     * skipReason 会在它试之前直接跳过，而不是把同渠道剩下的候选挨个撞一遍。
     */
    this.channelQuotaGates = new Map()
    /**
     * 模型级额度封印（live model quota gate）：模型 key → 解禁时刻。
     *
     * 与渠道级封印分开：额度用尽通常是「账号在这个模型上的配额烧干」，
     * 同一个模型换到别的渠道也会撞同一堵墙，所以按模型封印；
     * 而「余额 / 积分不足」才是渠道整体没钱了，按渠道封印。
     */
    this.modelQuotaGates = new Map()
    /** 模型优先级阶梯（模型 key，从强到弱）：自动候选链的主排序轴。 */
    this.modelOrder = []
    this.lastSummaries = []
    /** 轮次计数：同档候选轮替起手用（每轮 +1，只影响起点，不影响候选顺序）。 */
    this.turnCount = 0
    /**
     * 领路候选（sticky leader）：上一轮真正成功产过字的候选。
     *
     * 前提事实（实测）：换一条候选 = 换一个上游，服务端要重新对整段 prefix 做 KV 前缀缓存，
     * 已缓存的部分全部作废（同渠道连打第二次 95% 命中 → 换渠道立刻 0%，长会话就白烧几万 token）。
     * 所以正确策略不是「每轮都换一条起手」，而是**粘住当前领路**：只要它仍干净（未冷却 / 未被账号
     * 限流 / 渠道还有余额），就一直放它首位续用（缓存保持热），只把请求摊开没有意义——摊开的前提是
     * 领路真的坏了。它失效或连续失败达到阈值，才换到同档下一条并重记领路。
     */
    this.leadLink = ''
    /** 领路候选连续失败的次数（未提交的失败才累计；满阈值下一轮换掉领路）。 */
    this.leadFailures = 0
    /**
     * 连续失败计分：link → 连续失败次数。同一候选「不花钱的空失败」连续 2 次就直接按
     * 「模型不可用」压 6 小时，别再一轮轮白试（用户：重试不好的，2 次就可以直接跳了）。
     */
    this.strikes = new Map()
    /**
     * 上一轮真实发出去的 prompt token（inputTokens + cacheReadTokens）。
     * 用途：算「上报窗口」时先把装不下这么多 token 的候选剔掉 —— 否则拿 131k 窗口的候选
     * 当分母，仪表会按 148k/131k = 113% 直接顶到 100%（实测就是这个现象）。
     */
    this.lastPromptTokens = 0
    /**
     * 运行时真实候选序（这一轮真正会按什么顺序试）。
     *
     * 与 lastProxyLinks（配置序）分开存：配置序是「设置页/chain.json 写的那条链」，
     * 运行时序是 chainFor（按冷却、账号限流、渠道健康度重排）+ pinLead（领路提到链首）
     * 之后真正发给上游的顺序。上下文窗口必须按运行时序算 ——
     * 免费池里换一次渠道就换一次窗口，拿配置序的分母会长期是旧值。
     */
    this.runtimeProxyLinks = []
    /** 上报窗口最后一次重算的时刻（ms）与来源（init/run/lead/prompt），用于如实标注新旧。 */
    this.proxyWindowUpdatedAt = 0
    this.proxyWindowSource = 'init'
    /** 最近一次请求级折叠的真实数字（设置页/诊断用）。 */
    this.lastFold = null
    /** 折叠摘要缓存：同一切线位置不重复花一次摘要调用。 */
    this.foldCache = new Map()
    /** 最近一次成功折叠的时间/体量：70% 机会档靠它做节流（避免每个 step 都去花一次摘要）。 */
    this.lastPolicyFoldAt = 0
    this.lastPolicyFoldTokens = 0
    /** 折叠账本：机会档 / 强制档各自的次数与省下的 token（设置页与审计用）。 */
    this.foldStats = { folds: 0, forced: 0, opportunistic: 0, savedTokens: 0, lastLevel: '', lastRatio: 0, lastReason: '' }
    /**
     * 手动「立即压缩」排队标记：ACP 接管时原生 compaction 被它整行 disabled，
     * 我们唯一能主动施加的压缩就是请求级折叠 —— 它只能作用在「下一次真要发出去的请求」上，
     * 所以按钮/命令在这里排一次队，prepareRequest 消费一次后清空（绝不重复压同一段）。
     */
    this.forceFoldOnce = null
    /**
     * 最近一次真实请求所属的会话 id（由内核在 llm/stream 的 options.sessionId 里给出）。
     * 设置页点「立即压缩」时数据面没有 initiator 边界，只能靠它反查活着的 agent ——
     * 否则按钮永远退化成「排到下一轮」，正是用户反对的做法。
     */
    this.lastSessionId = ''
    /** 最近一次手动压缩的真实结果（设置页与 /compact 回显用，绝不虚报「已压」）。 */
    this.manualFold = { at: 0, before: 0, after: 0, note: '' }
    /** 上一份折叠摘要（覆盖到第几条、边界那条的角色与量体）：增量折叠靠它只摘新增部分。 */
    this.lastPolicySummary = null
  }

  /** 调度记忆有变化：宿主侧据此落盘（重启后不再白撞已知坏掉的候选）。 */
  touch() {
    try { this.onSchedulerChange?.() } catch { /* 落盘失败不影响调度 */ }
  }

  /** 记录一条候选的失败原因，并按「多久之后可能真的不一样」给它对应的冷却时间。 */
  noteFailure(link, message, { committed = false } = {}) {
    const verdict = classifyLinkFailure(message)
    // 本地门拒绝 / 上下文超窗与这条候选无关：请求根本没出本机（或出本机也必被上游拒）。
    // 给它冷却只会让下一轮少一条可用候选，真正该做的是把请求压小 —— 所以只记录原因。
    if (!(verdict.cooldownMs > 0)) {
      this.failureNotes.set(link, { kind: verdict.kind, label: verdict.label, message: String(message ?? '').slice(0, 200), at: Date.now(), cooldownMs: 0 })
      this.touch()
      return verdict
    }
    // 已提交过正文的（断流续写场景）压短一些：那条路通常是偶发抖动，不是真的没额度
    const cooldownMs = committed && verdict.kind !== 'quota' && verdict.kind !== 'balance' ? Math.min(verdict.cooldownMs, 3 * 60_000) : verdict.cooldownMs
    this.cooldowns.set(link, Date.now() + cooldownMs)
    this.failureNotes.set(link, { kind: verdict.kind, label: verdict.label, message: String(message ?? '').slice(0, 200), at: Date.now(), cooldownMs })
    // 额度要分清是「哪个模型的配额」还是「哪个渠道的余额」：
    //  - 额度用尽（free usage limit / quota）= 账号在这个**模型**上的配额烧干 →
    //    按**模型**封印：同一模型换到别的渠道也一样撞墙，不该白跑一趟；别的模型不受牵连。
    //  - 余额 / 积分不足 = 渠道账号本身没钱了 → 按**渠道**封印：这个渠道剩下的候选都别试。
    //  - 限流（429 / too many requests）= 只是这一下太快 → 只冷却这一条候选。
    if (verdict.kind === 'quota') {
      const modelKey = modelKeyOf(link)
      // 认不出模型身份的行（裸 id）不拿 undefined 当键，只冷却它自己
      if (modelKey !== undefined) this.modelQuotaGates.set(modelKey, Math.max(this.modelQuotaGates.get(modelKey) ?? 0, Date.now() + cooldownMs))
    }
    if (verdict.kind === 'balance') {
      const channel = link.slice(0, Math.max(0, link.indexOf('/')))
      if (channel !== '') this.channelQuotaGates.set(channel, Math.max(this.channelQuotaGates.get(channel) ?? 0, Date.now() + cooldownMs))
    }
    this.touch()
    return verdict
  }

  /** 读一条候选当前的失败原因（没有就 undefined），供设置页展示。 */
  failureNote(link) {
    return this.failureNotes.get(link)
  }

  /** 一条候选干净吗：没冷却、没被账号限流、渠道健康度正常。 */
  isClean(link, now = Date.now()) {
    if ((this.cooldowns.get(link) ?? 0) > now) return false
    if ((this.accountLimits.get(link) ?? 0) > now) return false
    const channel = link.slice(0, Math.max(0, link.indexOf('/')))
    // 同渠道刚撞过额度用尽：连领路一起让位，否则下一轮领路又拿这整条渠道重新编码一遍
    if (channel !== '' && (this.channelQuotaGates.get(channel) ?? 0) > now) return false
    // 同一个模型的配额烧干了：换到别的渠道也是同一堵墙 → 连领路一起让位
    const modelKey = modelKeyOf(link)
    if (modelKey !== undefined && (this.modelQuotaGates.get(modelKey) ?? 0) > now) return false
    return this.healthOf(channel) === 0
  }

  /**
   * 这一轮真正产出了正文：把这条候选记成领路候选，并清掉它的连续失败计分。
   *
   * 记领路的意义不在「记住谁好用」，而在**保住上游前缀缓存**：同一上游连着用，
   * 第二次起整段上下文都从 KV 缓存里读（实测 95% 命中）；换一条候选就得重新编码全文。
   */
  noteSuccess(link) {
    this.leadLink = link
    this.leadFailures = 0
    this.strikes.delete(link)
    // 领路候选变了 → 这一轮真正在走哪条路变了 → 上报窗口跟着重算
    this.updateProxyWindow(this.runtimeProxyLinks, { source: 'lead' })
    this.touch()
  }

  /**
   * 一次未提交的失败：累计连续失败，满 2 次按「模型不可用」压 6 小时。
   *
   * 免费渠道里最常见的失败是「秒回空流」（模型在当前渠道其实是下架的，服务端却回 HTTP 200），
   * 这类失败按 60 秒冷却处理等于每轮都再撞一次。连续两次说明它对当前渠道就是不存在，
   * 按模型下架处理才是对的 —— 满 6 小时后再试的成本可以忽略。
   */
  noteStrike(link, message) {
    // 本地门拒绝 / 超窗跟候选自身无关，不计连续失败：否则一次超窗就能把整条链的领路候选
    // 全按「模型不可用」压 6 小时，下一轮直接无路可走。
    if (!(classifyLinkFailure(message).cooldownMs > 0)) return this.strikes.get(link) ?? 0
    const count = (this.strikes.get(link) ?? 0) + 1
    this.strikes.set(link, count)
    if (link === this.leadLink) this.leadFailures = count
    if (count < STRIKE_LIMIT) { this.touch(); return count }
    const verdict = classifyLinkFailure(message)
    // 已经明确归类的（额度用尽、模型下架、凭据失效）不要再用 6 小时覆盖：
    // 那几类该等多久是有依据的（额度按天恢复 / 下架本来 6 小时 / 凭据 20 分钟），
    // 只有「说不清的报错」和「秒回空流」才需要靠连续次数升级。
    if (verdict.kind !== 'error') return count
    const cooldownMs = 6 * 60 * 60_000
    this.cooldowns.set(link, Date.now() + cooldownMs)
    this.failureNotes.set(link, {
      kind: 'model-dead',
      label: '模型不可用（连续失败已达上限）',
      message: String(message ?? '').slice(0, 200),
      at: Date.now(),
      cooldownMs,
    })
    if (this.leadLink === link) { this.leadLink = ''; this.leadFailures = 0 }
    this.touch()
    return count
  }

  /**
   * 粘性领路 + 失效才轮换。
   *
   * 旧行为是「每轮无条件把同档最前几条转一格」——额度上是公平了，代价是每轮都换上游、
   * 每轮都丢掉前缀缓存（长会话一次几万 token 重编码）。新行为：
   *  1. 上一轮成功的候选仍然干净 → 原样放首位，本轮继续用它（缓存保持热）；
   *  2. 它不干净了（冷却 / 账号限流 / 余额为 0）→ 从同档干净候选里取下一个当领路；
   *  3. 没有领路记录（刚启动 / 刚清空）→ 退回「同档最前几条轮流」，但一旦有一条成功就钉住。
   *
   * 摊开额度这件事没丢：领路候选真坏掉时才轮换，而且账号级「额度轮流」
   * （balanceAccounts，前面账号见底才换下一个）与服务端换号仍在工作，只是
   * 「每轮强行换一个上游」这种既伤缓存又没必要的动作没了。
   */
  pinLead(links, window = 4) {
    if (!Array.isArray(links) || links.length <= 1) return [...(links ?? [])]
    if (this.proxy?.rotateCandidates === false) return [...links]
    // 严格优先级（默认开）：**只看配置顺序**，永远取「最靠前的一条干净候选」。
    //
    // 领路机制原本是「谁上轮跑通就钉住谁，只有它坏了才让位」，副作用是单向的：
    // 一旦让位到后面的候选，前面那条冷却结束 / 额度恢复后也不会被重新提起 ——
    // 用户实测反馈「队列排到后面就回不到前面了」。严格优先级把回位补上：
    // 每轮都从配置顺序的第一个开始找，找到第一条干净的就用它，因此
    //   ① 链首一直健康 → 每轮都是它（前缀缓存照样热，不会无谓换上游）；
    //   ② 链首坏了让位给链中 → 链首一恢复就立刻回到链首（用户要的就是这个）；
    //   ③ 一条都不干净 → 才退回旧的领路 / 轮替逻辑，绝不空链。
    if (this.proxy?.strictPriority !== false) {
      const now = Date.now()
      const firstClean = links.findIndex(link => this.isClean(link, now))
      if (firstClean === 0) return [...links]
      if (firstClean > 0) {
        const head = links[firstClean]
        return [head, ...links.filter(link => link !== head)]
      }
      // 全都不干净：下面的领路逻辑继续兜底（它会挑最近跑通过的那条，而不是硬取链首）
    }
    // 没有领路记录：沿用「同档最前几条轮流起手」，让每个候选都有机会证明自己
    if (this.leadLink === '' || this.leadFailures >= STRIKE_LIMIT) return this.rotateCleanHead(links, window)
    const lead = this.leadLink
    if (!links.includes(lead) || !this.isClean(lead)) return this.rotateCleanHead(links, window)
    return [lead, ...links.filter(link => link !== lead)]
  }

  /**
   * 一条候选为什么这轮不该调用（返回原因文本），空串表示可以调用。
   *
   * 「看积分够不够」就落在这里：渠道余额已经被读到 0 的，直接跳过，不再发一次几万 token
   * 的上下文去换一个必然失败的 25 秒等待。余额未知（查不到）不跳 —— 宁可试，也不要因为
   * 没查到就把一条路彻底不用。
   */
  skipReason(link, { ignoreCooldown = false } = {}) {
    const now = Date.now()
    // 同渠道上一候选刚撞了「额度用尽」，这条大概率也撞同一个账号池 → 直接跳过，
    // 省下面候选各自重新编码整段上下文的白烧。账号级限流窗口两遍都认，见下方说明。
    const channel = link.slice(0, Math.max(0, link.indexOf('/')))
    if (channel !== '' && (this.channelQuotaGates.get(channel) ?? 0) > now) return '渠道额度已用尽'
    // 模型级封印：这个模型在别的渠道也撞过额度用尽，换渠道同样是死路
    const modelKey = modelKeyOf(link)
    if (modelKey !== undefined && (this.modelQuotaGates.get(modelKey) ?? 0) > now) return '模型额度已用尽'
    if ((this.accountLimits.get(link) ?? 0) > now) return '账号额度窗口未解禁'
    if (!ignoreCooldown && (this.cooldowns.get(link) ?? 0) > now) return '冷却中'
    if (this.proxy?.smartScheduling === false) return ''
    // 余额情报太旧就不据此跳过：额度是会补回来的，拿半小时前的 0 当永久事实会误封好渠道
    if (now - this.accountLimitsAt > CHANNEL_HEALTH_TTL) return ''
    const healthChannel = link.slice(0, Math.max(0, link.indexOf('/')))
    const health = this.channelHealth.get(healthChannel)
    if (health === 1) return '渠道余额为 0'
    if (health === 2) return '渠道没有启用账号'
    return ''
  }

  /** 账号池 + 余额快照 → 账号级限流与渠道健康度（智能调度用）。 */
  applyAccountSnapshot(snapshot, credits) {
    // 开关关闭 = 完全回到旧行为（只看本地冷却），不悄悄改用户的链路顺序
    if (this.proxy?.smartScheduling === false) {
      this.accountLimits = new Map()
      this.channelHealth = new Map()
      this.accountLimitsAt = Date.now()
      return
    }
    const limits = new Map()
    const health = new Map()
    const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : []
    const now = Date.now()
    for (const provider of providers) {
      const accounts = Array.isArray(provider?.accounts) ? provider.accounts : []
      const enabled = accounts.filter(account => account?.enabled !== false)
      if (enabled.length === 0) { health.set(provider.id, 2); continue }
      // 只有「这个渠道的全部启用账号都对该模型限流」才算这条候选不可用 ——
      // 单个账号限流时服务端会换号重试，链路上不该因此把它整条摘掉。
      const byModel = new Map()
      for (const account of enabled) {
        for (const limit of Array.isArray(account?.rateLimits) ? account.rateLimits : []) {
          const until = Number(limit?.until) || 0
          if (until <= now) continue
          const key = normalizeModelName(limit?.model)
          if (key === '') continue
          const bucket = byModel.get(key) ?? []
          bucket.push(until)
          byModel.set(key, bucket)
        }
      }
      for (const [key, untils] of byModel) {
        if (untils.length < enabled.length) continue
        const until = Math.max(...untils)
        // 反查目录里所有属于这个渠道、且模型名能对上的候选
        for (const row of this.rawById.values()) {
          const id = String(row.id ?? '')
          if (!id.startsWith(`${provider.id}/`)) continue
          const model = id.slice(provider.id.length + 1)
          if (normalizeModelName(model) !== key && !normalizeModelName(model).startsWith(key)) continue
          const current = limits.get(id) ?? 0
          if (until > current) limits.set(id, until)
        }
      }
      health.set(provider.id, 0)
    }
    // 余额为 0 的渠道排后面（余额未知不惩罚：宁可去试，也不要因为没查到就把一条路彻底不用）
    const creditProviders = Array.isArray(credits?.providers) ? credits.providers : []
    for (const provider of creditProviders) {
      if (health.get(provider.id) === 2) continue
      const accounts = Array.isArray(provider?.accounts) ? provider.accounts : []
      if (accounts.length === 0 || provider?.error) continue
      const total = accounts.reduce((sum, entry) => sum + (Number(entry?.total) || 0), 0)
      health.set(provider.id, total <= 0 ? 1 : 0)
    }
    this.accountLimits = limits
    this.channelHealth = health
    this.accountLimitsAt = now
  }

  /** 合并「本地冷却」与「账号级限流」，取两者里更晚解禁的时刻。 */
  penaltyMap() {
    if (this.accountLimits.size === 0) return this.cooldowns
    const merged = new Map(this.cooldowns)
    for (const [link, until] of this.accountLimits) {
      const current = merged.get(link) ?? 0
      if (until > current) merged.set(link, until)
    }
    return merged
  }

  /** 渠道健康度名次（0 最好）；未知渠道按 0 处理，不留偏。 */
  healthOf(channel) {
    const value = this.channelHealth.get(channel)
    return typeof value === 'number' ? value : 0
  }

  /** 运行时实际候选顺序（只做排序，不发请求），供设置页展示与排查「显示顺序 ≠ 调用顺序」。 */
  effectiveChain(links) {
    if (!Array.isArray(links) || links.length <= 1) return [...(links ?? [])]
    // 渠道优先级必须用配置里的完整渠道表（this.channels），不能用健康表的键 ——
    // 否则 nvidia / kilo 这类公共车道会因为「健康表里没登记」被判成最低优先级而整体沉底。
    return chainFor('free-proxy', new Map([['free-proxy', { id: 'free-proxy', proxy: true, links }]]), this.cooldowns, this.channels, {
      penalties: this.penaltyMap(),
      health: channel => this.healthOf(channel),
    })
  }

  /**
   * 模型候选轮替：只轮替「同档干净候选」（未冷却、未被账号限流、渠道健康度相同）的最前几条，
   * 其余候选顺序原样保留。
   *
   * 为什么需要它：链首固定 → 服务端在该渠道内按账号顺序取号 → 该模型所在账号被用到见底，
   * 其余同档候选（同样是 DS Flash，只是走另一个渠道/账号）全程闲置。轮替把请求摊开，
   * 但只在同一档里轮，所以「DS Flash 优先」的人工顺序不会被破坏。
   */
  rotateCleanHead(links, window = 4) {
    if (!Array.isArray(links) || links.length <= 1) return [...(links ?? [])]
    const now = Date.now()
    const channelOf = link => {
      const cut = link.indexOf('/')
      return cut === -1 ? link : link.slice(0, cut)
    }
    const head = []
    for (const link of links) {
      if (head.length >= window) break
      if ((this.cooldowns.get(link) ?? 0) > now) break
      if ((this.accountLimits.get(link) ?? 0) > now) break
      if (head.length === 0) { head.push(link); continue }
      // 只有健康度完全同档的候选才入轮替窗口：混进一条「余额为 0」的渠道等于每轮拿一次冷板凳
      if (this.healthOf(channelOf(link)) !== this.healthOf(channelOf(head[0]))) break
      head.push(link)
    }
    if (head.length <= 1) return [...links]
    const offset = this.turnCount % head.length
    return [...head.slice(offset), ...head.slice(0, offset), ...links.slice(head.length)]
  }

  setGateway(endpoint, apiKey) {
    this.endpoint = String(endpoint).replace(/\/+$/, '')
    this.apiKey = apiKey
  }

  /** 管理面摘要装载器（apply 注入；remote/local 共用同一条 HTTP 路径）。 */
  setSummaryLoader(loader) {
    this.summaryLoader = loader
  }

  /** 把 /api/management/summary 落到适配器：目录行、可用性、整理组、组合池。 */
  applySummary(snapshot) {
    const catalog = Array.isArray(snapshot?.catalog) ? snapshot.catalog : []
    this.summary = new Map()
    this.availability = new Map()
    for (const row of catalog) {
      if (typeof row?.id !== 'string' || row.id === '') continue
      this.summary.set(row.id, row)
      this.availability.set(row.id, { availability: row.availability ?? 'unknown', ttftMs: row.ttftMs ?? undefined })
    }
    this.catalogSyncedAt = Number(snapshot?.catalogSyncedAt ?? 0) || 0
    this.probedAt = Number(snapshot?.probedAt ?? 0) || 0
    this.channelsState = {
      state: typeof snapshot?.channels?.state === 'string' ? snapshot.channels.state : 'unknown',
      error: typeof snapshot?.channels?.error === 'string' ? snapshot.channels.error : '',
    }
  }

  /** /v1/models 兜底行 → 目录行（summary 缺席时也要能展示与排序）。 */
  rowsFromModels(payload) {
    const rows = []
    for (const row of payload.data) {
      if (typeof row?.id !== 'string' || row.id === '') continue
      rows.push({
        id: row.id,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
        vision: Array.isArray(row.input) ? row.input.includes('image') : row.vision === true,
        contextWindow: typeof row.context_window === 'number' && row.context_window > 0 ? row.context_window : undefined,
        maxOutput: typeof row.max_tokens === 'number' && row.max_tokens > 0 ? row.max_tokens : undefined,
        description: typeof row.description === 'string' ? row.description : undefined,
      })
    }
    return rows
  }

  /** Explicit chain file: data/chain.json (array or {links: []}). Missing ids are skipped by catalog check. */
  readChainFile() {
    const dir = this.dataDir ?? ''
    if (dir === '') return []
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'chain.json'), 'utf8'))
      if (Array.isArray(raw)) return raw
      return Array.isArray(raw?.links) ? raw.links : []
    } catch { return [] }
  }

  /** data/chain.json 里配了、但当前目录里没有的 id（目录塌陷自愈用）。 */
  chainFileMissing() {
    const wanted = this.readChainFile()
    if (!Array.isArray(wanted) || wanted.length === 0) return []
    return wanted.map(id => String(id).trim()).filter(id => id !== '' && !this.rawById.has(id))
  }

  async refresh() {
    const response = await fetch(`${this.endpoint}/models`, { headers: { authorization: `Bearer ${this.apiKey}` }, signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw Object.assign(new Error(`模型清单请求失败：HTTP ${response.status}`), { code: 'SERVER' })
    const payload = await response.json()
    if (!Array.isArray(payload?.data)) throw Object.assign(new Error('模型清单响应不是对象数组'), { code: 'SERVER' })
    let rawRows = this.rowsFromModels(payload)
    if (rawRows.length === 0) throw Object.assign(new Error('上游清单为空，保留旧缓存'), { code: 'EMPTY_RESPONSE' })

    this.lastRefreshError = ''
    if (typeof this.summaryLoader === 'function') {
      try {
        this.applySummary(await this.summaryLoader())
      } catch (error) {
        this.lastRefreshError = String(error?.message ?? error)
      }
    }
    // 管理面目录是权威行：补名字、视觉、上下文、渠道、可用性；/v1/models 多出来的行原样保留
    if (this.summary.size > 0) {
      rawRows = rawRows.map(row => {
        const managed = this.summary.get(row.id)
        if (managed === undefined) return row
        return {
          ...row,
          name: typeof managed.name === 'string' && managed.name !== '' ? managed.name : row.name,
          vision: managed.vision === true || row.vision === true,
          contextWindow: typeof managed.contextWindow === 'number' && managed.contextWindow > 0 ? managed.contextWindow : row.contextWindow,
          maxOutput: typeof managed.maxOutput === 'number' && managed.maxOutput > 0 ? managed.maxOutput : row.maxOutput,
          channel: typeof managed.channel === 'string' ? managed.channel : row.channel,
        }
      })
    }

    // 服务刚拉起时 /v1/models 可能只回核心的 20 行（渠道 worker 还没报就绪、或冷启动较慢）。
    // 这种「部分快照」不能直接覆盖已有目录，否则候选链会瞬间塌成 2 条；缺失的行沿用旧缓存。
    if (this.rawById.size > 0 && rawRows.length < Math.max(50, Math.floor(this.rawById.size * 0.6))) {
      const seen = new Set(rawRows.map(row => row.id))
      const kept = [...this.rawById.values()].filter(row => !seen.has(row.id))
      if (kept.length > 0) {
        this.lastRefreshError = `上游本次只返回 ${rawRows.length} 条，已沿用 ${kept.length} 条旧目录（服务可能还在启动）`
        rawRows = [...rawRows, ...kept]
      }
    }

    const curator = readCurator(this.dataDir ?? '')
    this.pools = curator.pools
    this.curator = curator
    const { rows: curatedRows, summaries } = buildCurated(rawRows, curator, this.cooldowns)
    this.lastSummaries = summaries
    this.groups = new Map(curatedRows.filter(row => Array.isArray(row.chain) && row.chain.length > 0).map(row => [
      row.id,
      { links: [...row.links], channels: row.chain.map(entry => entry.channel) },
    ]))
    this.rawById = new Map(rawRows.map(row => [row.id, row]))
    this.curatedById = new Map(curatedRows.map(row => [row.id, row]))
    // 模型优先级阶梯（自动候选链的主排序轴）：curator.json → 设置项 → 手写链 → 目录顺序。
    // 算完写进模块级缓存：resolveChain() 不用改签名也能拿到同一份阶梯，
    // 于是「设置页预览里看到的顺序」和「实际发请求时的顺序」永远是同一份。
    this.modelOrder = modelOrderOf(rawRows, {
      curatorPriority: curator.modelPriority ?? [],
      configPriority: this.proxy?.modelPriority ?? [],
      chainIds: this.readChainFile?.() ?? [],
    })
    setModelOrderHint(this.modelOrder)
    this.installProxyRow()
    this.lastRefreshAt = Date.now()
  }

  /**
   * 「总代理」条目：对话选择器唯一上榜（proxyOnly 时）。链路 = 设置页手写 tokens 的解析结果；
   * 未配置 = 按 chainPolicy 自动覆盖「渠道账号 → Kilo → 匿名」。解析失败的 token 回显在
   * chainInfo.warnings 里，链路一条都不命中时回退自动候选，不让总代理凭空消失。
   */
  installProxyRow() {
    const info = resolveChain({
      tokens: this.proxy?.links,
      policy: this.proxy?.chainPolicy,
      rows: [...this.rawById.values()],
      groups: this.groups,
      pools: this.pools,
      channels: this.channels ?? [],
      summary: this.summary,
      availability: this.availability,
      maxChain: this.proxy?.maxChain,
      forbidPaidChannels: this.proxy?.forbidPaidChannels !== false,
    })
    this.chainInfo = info
    // data/chain.json（可选）：写死的链路顺序，优先级高于设置页 tokens；目录里没有的 id 自动跳过。
    const explicit = Array.isArray(this.proxy?.links) ? this.proxy.links.filter(id => typeof id === 'string' && id.trim() !== '') : []
    const fileChain = explicit.length > 0 ? [] : (this.readChainFile?.() ?? [])
    let links = info.links
    if (Array.isArray(fileChain) && fileChain.length > 0) {
      const wanted = [...new Set(fileChain.map(id => String(id).trim()).filter(id => id !== ''))]
      const kept = wanted.filter(id => this.rawById.has(id))
      const limit = Math.max(1, Math.min(64, Math.max(Number(this.proxy?.maxChain) || 0, kept.length)))
      if (kept.length > 0) {
        links = kept.slice(0, limit)
        const warnings = [...(info.warnings ?? [])]
        if (kept.length < wanted.length) warnings.push(`data/chain.json 里有 ${wanted.length - kept.length} 个模型当前目录中没有，已跳过`)
        this.chainInfo = { ...info, links, policy: 'file', configured: true, fallback: false, total: links.length, warnings }
      }
    }
    if (links.length === 0) { this.curatedById.delete(PROXY_ID); return }
    this.lastProxyLinks = [...links]
    const members = links.map(id => this.rawById.get(id)).filter(row => row !== undefined)
    this.curatedById.set(PROXY_ID, {
      id: PROXY_ID,
      name: PROXY_NAME,
      vision: members.some(row => row.vision === true),
      // 上报窗口 = 压缩阈值。取「链首前几条里最小的」而不是整链最大：
      // 报大了水位永远压不到，报小了又会一有历史就压。中途换路落到小窗口候选时
      // 也还有余量（换路本来就是按可用性重排，未必要压到最坏情况）。
      contextWindow: resolveProxyWindow(members.map(row => row.contextWindow), {
        mode: this.proxy?.contextWindowMode,
        headCandidates: this.proxy?.compactHeadCandidates,
        leadIndex: links.indexOf(this.leadLink),
        fallback: MODEL_DEFAULT_CONTEXT,
        // 装不下本轮 prompt 的候选不能当分母（见 compact.js resolveProxyWindow 注释）
        needTokens: this.lastPromptTokens,
      }),      maxOutput: Math.min(...members.map(row => row.maxOutput ?? Number.POSITIVE_INFINITY)) || undefined,
      links,
      chain: [{ channel: '总代理', models: links }],
      proxy: true,
    })
    // 装好行之后按「运行时序（有运行时序就用它，没有才退回配置序）」重算一次窗口：
    // 目录刷新与 prompt 体量变化都会走到这里，上报值必须跟着真实链路走。
    this.updateProxyWindow()
  }

  /**
   * 按运行时真实候选序重算「上报给宿主的上下文窗口」。
   *
   * 为什么不能只在 installProxyRow 算一次：那里算的是**配置序**，
   * 而真正发请求的顺序是 chainFor（按冷却/账号限流/渠道健康度重排）+ pinLead（领路提到链首）。
   * 免费池里一次换渠道/换模型就换一次窗口，拿配置序当分母，
   * 仪表会把 148k 的 prompt 放在 131k 的旧分母上直接顶到 100%，而用户看到的还是「装得下」。
   *
   * @param {string[]} [links] 本轮真实候选序；不给就用最近一次的运行时序。
   * @param {{source?: string}} [options] source 记进状态，用来解释「这个数是什么时候算的」。
   */
  updateProxyWindow(links, { source = 'runtime' } = {}) {
    const ids = Array.isArray(links)
      ? links.filter(id => typeof id === 'string' && id !== '')
      : []
    if (ids.length > 0) this.runtimeProxyLinks = [...ids]
    const order = this.runtimeProxyLinks.length > 0 ? [...this.runtimeProxyLinks] : []
    const row = this.curatedById?.get?.(PROXY_ID)
    if (row === undefined || order.length === 0) return
    const members = order.map(id => this.rawById?.get?.(id)).filter(item => item !== undefined)
    if (members.length === 0) return
    const window = resolveProxyWindow(members.map(item => item.contextWindow), {
      mode: this.proxy?.contextWindowMode,
      headCandidates: this.proxy?.compactHeadCandidates,
      leadIndex: order.indexOf(this.leadLink),
      fallback: MODEL_DEFAULT_CONTEXT,
      needTokens: this.lastPromptTokens,
    })
    if (!(window > 0)) return
    // 只改窗口，不动 row.links：links 是 chainFor 的链路来源（配置序），改了会串改调度语义。
    if (row.contextWindow !== window) row.contextWindow = window
    this.proxyWindowUpdatedAt = Date.now()
    this.proxyWindowSource = source
  }

  providerInfo(provider) {
    return { id: provider, name: '本地免费中转' }
  }

  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal', maxRetries: 2,
      retryableCodes: ['SERVER', 'TRANSPORT', 'TIMEOUT', 'EMPTY_RESPONSE'],
      initialDelayMs: 700, maxDelayMs: 8000, jitterRatio: 0.2,
    })
  }

  imageRequestPricing() { return FALLBACK_IMAGE_PRICING }

  async listModels(provider) {
    return this.visibleRows().map(row => ({
      provider,
      id: row.id,
      name: row.name ?? row.id,
      description: this.describes(row),
      inputModalities: row.vision === true ? ['text', 'image'] : ['text'],
    }))
  }

  describes(row) {
    if (row.proxy === true) {
      const links = row.links ?? []
      return `总代理链（${links.length}）：${links.slice(0, 4).join(' → ')}${links.length > 4 ? ' → …' : ''}`
    }
    if (row.manual === true) return '手工组合池'
    if (row.chain === undefined) return '公共免费车道'
    return row.chain.map(entry => `${entry.channel}(${entry.models.length})`).join(' → ')
  }

  async resolveModel(provider, model) {
    const curated = this.curatedById.get(model) ?? this.rawById.get(model)
    const row = curated
    return {
      provider,
      id: row?.id ?? model,
      name: row?.name ?? model,
      inputModalities: row?.vision === true ? ['text', 'image'] : ['text'],
      context: { contextWindow: typeof row?.contextWindow === 'number' && row.contextWindow > 0 ? row.contextWindow : MODEL_DEFAULT_CONTEXT },
      defaultMaxTokens: Math.min(typeof row?.maxOutput === 'number' && row.maxOutput > 0 ? row.maxOutput : MODEL_DEFAULT_OUTPUT, MODEL_DEFAULT_OUTPUT),
    }
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  /** 选择器榜单：proxyOnly 时只出总代理（可选附带公共车道），否则出全部整理条目。 */
  visibleRows() {
    const rows = [...this.curatedById.values()]
    if (this.proxy?.proxyOnly === false) return rows
    const lanes = this.proxy?.showLanes === true
      ? rows.filter(row => row.proxy !== true && row.manual !== true && row.chain === undefined)
      : []
    return [...rows.filter(row => row.proxy === true), ...lanes]
  }

  /** 总代理当前链路（client 设置页展示用）。 */
  proxyLinks() {
    return [...(this.curatedById.get(PROXY_ID)?.links ?? [])]
  }

  /** 设置页预览：给定 tokens 只解析、不改运行期链。 */
  previewChain(tokens) {
    const effective = Array.isArray(tokens) && tokens.length > 0 ? tokens : this.readChainFile?.() ?? []
    return resolveChain({
      tokens: effective,
      policy: this.proxy?.chainPolicy,
      rows: [...this.rawById.values()],
      groups: this.groups,
      pools: this.pools,
      channels: this.channels ?? [],
      summary: this.summary,
      availability: this.availability,
      maxChain: Math.max(Number(this.proxy?.maxChain) || 0, effective.length, 1),
      forbidPaidChannels: this.proxy?.forbidPaidChannels !== false,
    })
  }

  /** 模型目录（设置页「模型目录」页）：每行带渠道、可用性、冷却、是否在链上。 */
  catalogView() {
    const chain = this.chainInfo?.links ?? []
    const position = new Map(chain.map((id, index) => [id, index]))
    const now = Date.now()
    const rows = [...this.rawById.values()].map(row => {
      const managed = this.summary.get(row.id) ?? {}
      const coolingUntil = this.cooldowns.get(row.id) ?? 0
      return {
        id: row.id,
        name: row.name ?? row.id,
        channel: channelOfRow(row, this.channels ?? [], this.summary),
        vision: row.vision === true,
        reasoning: managed.reasoning === true,
        contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : 0,
        maxOutput: typeof row.maxOutput === 'number' ? row.maxOutput : 0,
        availability: managed.availability ?? this.availability.get(row.id)?.availability ?? 'unknown',
        ttftMs: typeof managed.ttftMs === 'number' ? managed.ttftMs : 0,
        routable: managed.routable !== false,
        groups: [...this.groups.entries()].filter(([, group]) => group.links.includes(row.id)).map(([id]) => id),
        inChain: position.has(row.id),
        chainIndex: position.get(row.id) ?? -1,
        coolingUntil: coolingUntil > now ? coolingUntil : 0,
      }
    }).sort((a, b) => {
      const left = a.chainIndex === -1 ? Number.MAX_SAFE_INTEGER : a.chainIndex
      const right = b.chainIndex === -1 ? Number.MAX_SAFE_INTEGER : b.chainIndex
      return left - right || a.channel.localeCompare(b.channel) || a.id.localeCompare(b.id)
    })
    const counts = { listed: 0, throttled: 0, 'region-blocked': 0, unknown: 0 }
    for (const row of rows) counts[row.availability] = (counts[row.availability] ?? 0) + 1
    return {
      generatedAt: this.lastRefreshAt,
      catalogSyncedAt: this.catalogSyncedAt,
      probedAt: this.probedAt,
      channels: this.channelsState,
      lastError: this.lastRefreshError,
      counts,
      groups: [...this.groups.entries()].map(([id, group]) => ({ id, links: group.links, channels: group.channels })),
      pools: Object.keys(this.pools),
      rows,
    }
  }

  /** 候选降链请求（combo 语义：提交前静默即换路、思考不计提交、冷却跳过、提交后断流自动续写）。 */
  /** ACP 本地门的硬墙：billion-context 的 MIN_ASSUMED_WINDOW_TOKENS = 1e6，我们留出 10% 余量。 */
  contextGateWall() {
    return 900_000
  }

  /**
   * 这一轮该把请求压到多少 token：取链上真实窗口与本地门硬墙的较小值。
   *
   * 窗口必须与「上报给宿主的窗口」同口径（同一个 resolveProxyWindow + 同一个 mode），
   * 否则会出现最糟的一种错配：设置页写着 lead 档、仪表分母是 1M，折叠水位却仍按
   * 「链首 4 条最小值」（实测 131072）算，70%/90% 水位被压低 7 倍 —— 会话明明还很空
   * 就被折掉一大段历史。head 档的行为与旧实现完全一致（只看链首 headCandidates 条）。
   */
  contextFoldBudget(links, { aggressive = false, ratio } = {}) {
    const order = Array.isArray(links) && links.length > 0
      ? links.filter(id => typeof id === 'string' && id !== '')
      : (Array.isArray(this.runtimeProxyLinks) && this.runtimeProxyLinks.length > 0
        ? [...this.runtimeProxyLinks]
        : (Array.isArray(this.lastProxyLinks) ? [...this.lastProxyLinks] : []))
    const mode = ['head', 'lead', 'min', 'max'].includes(String(this.proxy?.contextWindowMode))
      ? String(this.proxy.contextWindowMode)
      : 'head'
    const headCandidates = Math.max(1, Math.min(16, Math.trunc(Number(this.proxy?.compactHeadCandidates)) || 4))
    // head 档只看链首几条（中途换路只会落在这几条里），min/max/lead 要看整条链
    const source = mode === 'head' ? order.slice(0, headCandidates) : order
    // 窗口来源：目录原始行（rawById）优先，没有就用整理行（curatedById）——
    // 组合行 / 冒烟里的候选只出现在整理表里，拿不到就会退回兜底分母。
    const windowOf = id => {
      const raw = Number(this.rawById?.get?.(id)?.contextWindow) || 0
      if (raw > 0) return raw
      return Number(this.curatedById?.get?.(id)?.contextWindow) || 0
    }
    const windows = source.map(windowOf)
    const cached = Number(this.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0
    const window = resolveProxyWindow(windows, {
      mode,
      headCandidates,
      leadIndex: order.indexOf(this.leadLink),
      // 整条链都没有窗口声明时：用当前上报窗口（它本身就是保守值），再退到历史常量
      fallback: cached > 0 ? cached : 128_000,
      // 刻意不传 needTokens：折叠要按「最严的那个分母」算，装不下本轮 prompt 的候选
      // 不能从分母里被剔掉 —— 否则恰恰在 prompt 已经超窗时反而不折，直接撞上游 422。
    })
    const wall = Math.min(window, this.contextGateWall())
    // 常规只在 90% 窗口处折叠（正常长度的会话完全不动）；被本地门挡回后的恢复轮压到 45%；
    // 手动「立即压缩」可以指定更狠的目标（不传就与恢复轮同档 45%，最多压到墙的 10%）。
    const budgetRatio = aggressive
      ? Math.min(0.9, Math.max(0.1, Number(ratio) > 0 ? Number(ratio) : 0.45))
      : 0.9
    return { window, wall, budget: Math.max(24_000, Math.floor(wall * budgetRatio)), aggressive, ratio: budgetRatio, mode, candidates: source.length }
  }

  /** 量一份请求体在当前口径下有多大（与本地门同口径，见 compact.js estimateTextTokens）。 */
  requestTokens(options) {
    let total = 0
    for (const message of options?.messages ?? []) total += estimateTextTokens(message)
    total += estimateTextTokens(options?.system ?? '')
    if (Array.isArray(options?.tools) && options.tools.length > 0) total += estimateTextTokens(options.tools)
    return total
  }

  /** 用一条候选把被折叠的历史压成摘要；失败返回空串（调用方走确定性提纲兜底）。 */
  async foldSummary(links, transcript, signal) {
    for (const link of (links ?? []).slice(0, 2)) {
      try {
        const response = await fetch(this.endpoint + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
          signal,
          body: JSON.stringify({
            model: link,
            stream: false,
            max_tokens: 900,
            messages: [
              { role: 'system', content: '你是上下文压缩器。把用户给出的历史对话压成一份事实清单：保留任务目标、已确认的结论、关键文件路径/命令/数字、未完成的事项；删掉寒暄与重复内容。只输出摘要正文，不要评论。' },
              { role: 'user', content: transcript },
            ],
          }),
        })
        if (!response.ok) continue
        const payload = await response.json().catch(() => null)
        const text = payload?.choices?.[0]?.message?.content
        if (typeof text === 'string' && text.trim() !== '') return text.trim()
      } catch { /* 换下一条候选；摘要失败不允许打断主请求 */ }
    }
    return ''
  }

  /**
   * 请求级上下文折叠：发送前把中段历史折叠成一条摘要消息。
   *
   * 为什么必须在适配器里做：DSH 原生压缩被 ACP 整行 disabled，而 ACP 只在它自己的
   * llm/stream 归属成功时才压缩。归属失败（inactive context / 第三方 in-process 调用）时
   * 请求直接 DIRECT 发出，没有任何人压缩，上下文就一路涨到本地门的 1M 墙（实测 4.19M），
   * 然后四条候选全部收到同一个本地 422 —— 那根本不是渠道额度问题。
   */
  async prepareRequest(options, links, { aggressive = false, manual = false, ratio } = {}) {
    const messages = Array.isArray(options?.messages) ? options.messages : []
    const before = this.requestTokens(options)
    const budgetInfo = this.contextFoldBudget(links, { aggressive: aggressive || manual, ratio })
    // 水位策略（compact.js 的 decideContextPolicy）：每发一次请求判一次 —— 一轮对话里
    // 几十次请求就是几十次机会，不等会话结束、也不等 turn 结束。低于 70% 不动；
    // 70% 起找机会压（带间隔与增长节流）；90% 起必须压（不看间隔，发出去之前先折叠）。
    const policy = decideContextPolicy({
      totalTokens: before,
      window: budgetInfo.window,
      wall: budgetInfo.wall,
      lastFoldAt: this.lastPolicyFoldAt,
      lastFoldTokens: this.lastPolicyFoldTokens,
      hasRange: messages.length >= 6,
    })
    // 手动压缩不看水位与节流：用户点了「立即压缩」，就必须按指定目标真的压一次。
    // 但目标不能高于当前体量 —— 否则「压到 45% 硬墙」在 20 万窗口下是 9 万，
    // 而当前只有 5.7 万，等于「已经比目标小了」，planMessageFold 会诚实地判 under-budget，
    // 用户点了按钮却什么都没发生。所以手动目标取 min(指定目标, 当前体量的一半)：
    // 既尊重用户选的比例，又保证「点了就一定压得下去」。
    const manualTarget = Math.max(24_000, Math.min(budgetInfo.budget, Math.floor(before * 0.5)))
    const budget = manual
      ? manualTarget
      : aggressive ? budgetInfo.budget : policy.budgetTokens
    const fold = {
      triggered: false, before, after: before, dropped: 0, droppedTokens: 0,
      budget, budgetDefault: budgetInfo.budget, window: budgetInfo.window, wall: budgetInfo.wall,
      level: manual || aggressive ? 'forced' : policy.level,
      ratio: manual ? Number(budgetInfo.ratio.toFixed(4)) : Number(policy.ratio.toFixed(4)),
      policyReason: manual ? 'manual' : aggressive ? 'recovery-round' : policy.reason,
      summarized: false, cached: false, error: '', at: Date.now(),
    }
    this.lastFold = fold
    // 手动压缩：无论成没成，都留一条可读的结论给设置页与 /compact 回显
    if (manual) this.manualFold = { at: Date.now(), before, after: before, note: '进行中：正在按 ' + String(Math.round(budgetInfo.ratio * 100)) + '% 目标折叠' }
    this.foldStats.lastLevel = fold.level
    this.foldStats.lastRatio = fold.ratio
    this.foldStats.lastReason = fold.policyReason
    if (this.proxy?.contextFold === false) {
      fold.error = 'disabled'
      if (manual) this.manualFold = { ...this.manualFold, note: '请求级折叠已被关闭（设置页「请求级上下文折叠」），没有可用的压缩手段' }
      return { options, fold }
    }
    // 机会档被节流、或水位没到：这次原样发出去（下一 step 再判）；手动压缩不受这条约束
    if (!aggressive && !manual && policy.fire !== true) { fold.error = policy.reason; return { options, fold } }
    if (messages.length < 6) {
      fold.error = 'too-few-messages'
      if (manual) this.manualFold = { ...this.manualFold, note: '这一轮只有 ' + String(messages.length) + ' 条消息，没有可折叠的中段（至少 6 条）' }
      return { options, fold }
    }
    // 手动压缩是「就要现在压」，不是「超预算才压」：只要够得着预算就折，哪怕请求本来装得下
    if (!manual && before <= budget) { fold.error = 'under-budget'; return { options, fold } }
    const plan = planMessageFold({ messages, budgetTokens: budget, retainRatio: aggressive || manual ? 0.2 : (policy.level === 'forced' ? 0.25 : 0.35), totalTokens: before })
    if (plan.fold !== true) {
      fold.error = String(plan.reason ?? 'no-fold-range')
      if (manual) {
        this.manualFold = {
          ...this.manualFold,
          note: plan.reason === 'no-user-boundary'
            ? '找不到安全的切线（折叠只能落在 user 消息边界，否则会切断工具调用配对），这次不压'
            : plan.reason === 'under-budget'
              ? '这一轮本来就在目标之内（' + String(before) + ' token ≤ 目标 ' + String(budget) + '），没有可压的'
              : '中段太短（不到 2 条可折叠消息），这次不压',
        }
      }
      return { options, fold }
    }
    const droppedMessages = messages.slice(plan.start, plan.end + 1)
    const cacheKey = String(plan.end) + '|' + String(plan.dropped) + '|' + String(estimateTextTokens(droppedMessages[droppedMessages.length - 1] ?? ''))
    const previous = this.lastPolicySummary
    const incremental = foldPrefixStillValid({ messages, previous })
    // 增量折叠：上一份摘要覆盖的前缀仍然成立时，只把「新增的那一段」送去摘要，
    // 再与前一份合并 —— 否则 70% 以上每个 step 都要把整段中段重摘一次，白白烧额度。
    const freshFrom = incremental ? previous.count : plan.start
    const freshMessages = freshFrom <= plan.end ? messages.slice(freshFrom, plan.end + 1) : []
    let summary = String(this.foldCache.get(cacheKey) ?? '')
    if (summary !== '') {
      fold.summarized = true
      fold.cached = true
    } else if (freshMessages.length === 0 && incremental) {
      summary = String(previous.text ?? '')
      fold.summarized = true
      fold.cached = true
      fold.incremental = 'reused'
    } else {
      const freshText = await this.foldSummary(links, renderFoldTranscript(freshMessages.length > 0 ? freshMessages : droppedMessages), options.signal)
      if (freshText !== '') {
        const merged = incremental ? mergeFoldSummaries(previous.text, freshText) : { text: freshText, trimmed: true }
        summary = merged.text
        fold.summarized = true
        fold.incremental = incremental ? (merged.trimmed ? 'append' : 'overflow') : 'full'
        this.foldCache.set(cacheKey, summary)
        if (this.foldCache.size > 4) this.foldCache.delete(this.foldCache.keys().next().value)
      }
    }
    if (summary !== '') {
      // 记住这份摘要覆盖到哪：下一 step 若前缀仍成立，就只摘新增部分
      this.lastPolicySummary = {
        text: summary,
        count: plan.end + 1,
        lastRole: String(messages[plan.end]?.role ?? ''),
        lastTokens: estimateTextTokens(messages[plan.end] ?? ''),
      }
    }
    if (summary === '') {
      // 确定性兜底：摘要模型也不可用时，至少把「丢了哪些」如实写清楚，绝不静默丢历史
      const outline = droppedMessages.slice(0, 40).map(message => {
        const raw = message?.content
        const text = typeof raw === 'string'
          ? raw
          : Array.isArray(raw) ? raw.filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join(' ') : ''
        return '- ' + String(message?.role ?? '?') + '：' + text.replace(/\s+/g, ' ').slice(0, 100)
      }).join('\n')
      summary = '（较早的 ' + String(plan.dropped) + ' 条历史已被自动折叠：摘要模型这次不可用，下面是逐条开头。）\n' + outline
    }
    const note = {
      role: 'user',
      content: [{ type: 'text', text: '【自动上下文折叠】以下是较早 ' + String(plan.dropped) + ' 条消息（约 ' + String(plan.droppedTokens) + ' token）的摘要，用于让对话在窗口内继续：\n\n' + summary }],
    }
    const nextMessages = [...messages.slice(0, plan.start), note, ...messages.slice(plan.end + 1)]
    const nextOptions = { ...options, messages: nextMessages }
    fold.triggered = true
    fold.dropped = plan.dropped
    fold.droppedTokens = plan.droppedTokens
    fold.after = this.requestTokens(nextOptions)
    // 记账：上次折叠的时间/体量驱动机会档节流；savedTokens 是设置页能看到的真实收益
    this.lastPolicyFoldAt = Date.now()
    this.lastPolicyFoldTokens = fold.after
    this.foldStats.folds += 1
    if (fold.level === 'forced') this.foldStats.forced += 1
    else this.foldStats.opportunistic += 1
    this.foldStats.savedTokens += Math.max(0, fold.before - fold.after)
    if (manual) {
      this.manualFold = {
        at: Date.now(), before: fold.before, after: fold.after,
        note: '已折叠 ' + String(plan.dropped) + ' 条历史：' + String(fold.before) + ' → ' + String(fold.after) + ' token（' + (fold.summarized ? '摘要' : '兜底提纲') + '），下一轮请求生效',
      }
    }
    // 账本与手动结论都要落盘：全局刷新会重启本插件，不落盘就等于把刚做完的证据清零
    this.touch()
    this.logger?.warn?.('free-model-local: 请求级上下文折叠 [' + String(fold.level) + ' ' + String(fold.ratio * 100).slice(0, 5) + '%] ' + String(fold.before) + ' → ' + String(fold.after) + ' token（折叠 ' + String(plan.dropped) + ' 条，' + (fold.summarized ? '摘要' : '兜底提纲') + '）')
    return { options: nextOptions, fold }
  }

  async *run(options) {
    const tried = []
    // 宿主压缩引擎（dsh-compaction-basic / dsh-super-code 的 BudgetCompactionEngine）发起压缩时
    // 会把 options.purpose 设成 'compaction'。这类调用**不能**像普通对话那样用一句「本轮没接上」
    // 的说明正常收尾：宿主会把那段说明当成压缩摘要落地，用几百字替换掉几万 token 的真实历史
    // （实测本机 30 次压缩里 28 次就是这么变成垃圾 checkpoint 的，上下文被反复清空重建）。
    // 压缩调用失败必须 throw —— 宿主 compactSurfaceRegion 会 catch 后只写一条带 error 的
    // compaction/end 再 rethrow，压缩事务整体回滚，历史保持原样。
    const compactionCall = options?.purpose === 'compaction'
    // 候选解析：把「代理自己」从链路里剔掉（否则会把 free-proxy 再发给服务端自我递归）；
    // 目录塌陷时 chainFor 只会回 [model]，用最近一次已知的代理链兜底。
    const NON_CHAT = /(judge|embed|rerank|ocr|moderation|guard|tts|asr|vision-ocr)/i
    const usable = list => list
      .filter(id => id !== PROXY_ID)
      // 目录里混着评审/向量/重排这类专用模型，拿它们当对话候选只会白等
      .filter(id => !NON_CHAT.test(String(id).split('/').slice(1).join('/') || String(id)))
    const resolve = ignoreCooldown => {
      const cooldowns = ignoreCooldown ? new Map() : this.cooldowns
      // 智能调度：候选顺序按「本地冷却 + 账号级限流（额度窗口）+ 渠道健康度」重排。
      // ignoreCooldown 只忽略本地冷却；账号级限流是上游明确告知的额度窗口，
      // 忽略它只会白撞一次 25 秒等待，所以始终生效。
      const penalties = ignoreCooldown ? this.accountLimits : this.penaltyMap()
      const health = channel => this.healthOf(channel)
      let links = usable(chainFor(options.model, this.curatedById, cooldowns, this.channels, { penalties, health }))
      if (options.model === PROXY_ID && links.length < 2) {
        const known = Array.isArray(this.lastProxyLinks) ? usable(this.lastProxyLinks) : []
        links = [...new Set([...links, ...known])]
      }
      // 过滤后一条都不剩时退回未过滤结果，绝不交空链
      if (links.length === 0) {
        const raw = chainFor(options.model, this.curatedById, cooldowns, this.channels).filter(id => id !== PROXY_ID)
        const known = Array.isArray(this.lastProxyLinks) ? this.lastProxyLinks.filter(id => id !== PROXY_ID) : []
        links = [...new Set([...raw, ...known])]
      }
      return links
    }
    this.turnCount += 1
    let links = resolve(false)
    if (links.length === 0) links = resolve(true)
    // 只在「整理后的总代理链」上做领路固定：单模型条目只有一个候选，没有可轮换的余地；
    // 目录塔陷时的应急兜底链（lastProxyLinks）也不动 —— 那不是可用性排序的结果，
    // 保持最近一次已知顺序更便于排查。
    if (options.model === PROXY_ID && (this.proxy?.rotateCandidates ?? true) && this.curatedById.get(options.model)?.proxy === true) {
      links = this.pinLead(links)
    }
    if (links.length === 0) {
      // 刚重建总代理链 / 目录还没同步完时会短暂为空：现场补目录再解析，绝不把前台打成失败。
      // 免费池冷启动常见 1–3 秒的窗口，这里退避重试三次（0.8s / 1.6s / 3.2s），
      // 能自己等到目录就绪就不要把「再发一次」这件事交回给用户。
      for (const waitMs of [800, 1600, 3200]) {
        try { await this.refresh() } catch { /* 补目录失败就按空链处理 */ }
        links = resolve(true)
        if (links.length > 0) break
        await new Promise(done => setTimeout(done, waitMs))
      }
    }
    if (links.length === 0) {
      if (compactionCall) {
        throw new Error(`free-model-local: compaction 调用没有可用候选（链 ${options.model} 尚未同步出渠道），拒绝用说明文本冒充压缩摘要`)
      }
      this.logger?.warn?.(`free-model-local: 链 ${options.model} 暂时解析不出候选（目录尚未同步），按可读说明收尾`)
      const waiting = '\n\n*（总代理这边还在同步渠道目录：已经自动重取了三次目录，这一轮仍没有可用的免费候选。下一轮会自动重新解析，不需要手动再发一次；若持续出现，可在设置页「概览」点「刷新目录」查看渠道是否就绪。）*\n\n'
      yield { type: 'text-delta', index: 0, text: waiting }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: waiting } }
      yield { type: 'usage', inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    // 这一轮真正会用的候选序已经定下来了：把它记成「运行时序」并按它重算上报窗口。
    // 换一次渠道就换一次窗口，窗口必须跟着真实链路走，不能拿配置序的旧值凑合。
    this.updateProxyWindow(links, { source: 'run' })
    // 记住本适配器最近一次真实请求属于哪个会话：设置页点「立即压缩」时没有 agent 上下文
    // （currentInitiator 在数据面里是 undefined），只能靠这条线索反查活着的 agent。
    if (typeof options.sessionId === 'string' && options.sessionId !== '') this.lastSessionId = options.sessionId
    // 压缩调用是后台事务：把「已切到 X 工作」这类换路小字写进摘要只会污染 checkpoint，一律不发。
    const showNotice = compactionCall ? false : (options.switchNotice ?? this.proxy?.showSwitchNotice ?? true) !== false
    // 已提交给会话的答案正文：断流换路时作为 assistant 前缀续写，保证「无缝接上」而不是整轮失败。
    let answer = ''
    let blockBase = 0
    // 单轮尝试上限：每次换路都要把整段上下文重发一遍（DSH 一轮上下文常见 4–6 万 token，
    // 长会话十几万），不设上限的话「一条长链从头试到尾」本身就能把账号积分烧干。
    const MAX_CANDIDATES = 4
    const triedOnce = new Set()
    // token 预算只花在「真的发出上下文、等过字」的尝试上。上游秒退的空尝试（模型在当前渠道
    // 不提供时就是秒回一条空 delta）几乎不花钱，不该挤占这个额度 —— 否则链首几条陈旧 id
    // 就能把第 5 条明明能用的候选拦在门外（实测：4 条死 id + 1 条好模型 → 用户只看到「都没接上」）。
    let realAttempts = 0
    let cheapFailures = 0
    const CHEAP_WINDOW_MS = 1500
    /** 一次尝试结束后记账：秒退且一字未出算空尝试，其余算真实的 token 尝试。 */
    const countAttempt = (committedFlag, startedAt) => {
      if (!committedFlag && Date.now() - startedAt < CHEAP_WINDOW_MS) cheapFailures += 1
      else realAttempts += 1
    }
    // 一轮里只在第一次真正换路时插一行小字；之后再换路静默（常驻胶囊会一直显示当前模型），
    // 避免长回答里反复出现「已切到 X」的噪声。
    let noticedOnce = false
    // 请求级折叠：ACP 归属失败时没有任何人压缩，body 会一路涨到本地门的 1M 硬墙。
    // 这里在发送前量体、必要时把中段折叠成摘要（不依赖宿主 compaction 服务，ACP 在不在都生效）。
    // 手动压缩排队：设置页按钮 / slash 命令排的那一次，必须落在「下一次真实请求」上 ——
    // 请求级折叠拿到的就是这一份 messages，压完立刻发给上游，账目与真实请求一致。
    const manualQueued = this.forceFoldOnce
    this.forceFoldOnce = null
    let prepared = await this.prepareRequest(options, links, manualQueued === null ? {} : { manual: true, ratio: manualQueued.ratio })
    // gateBlocked：本轮是否被本地门/超窗挡回（决定要不要压小重来一遍）；gateSeen 是跨轮记忆，用于收尾文案。
    let gateBlocked = ''
    let gateSeen = ''
    // 两遍：第一遍按冷却挑路；一条都没产出一字时，第二遍忽略冷却重试「还没试过」的候选。
    try {
    for (let round = 0; round < 2; round += 1) {
      if (round > 0) {
        // 恢复轮：请求根本没到上游（本地门拒绝）或必被拒（超窗）。先按门类型有界退避，
        // 再把预算收紧重新折叠 —— 绝不把「重发」这件事丢回给用户。
        try { await new Promise(resolve => setTimeout(resolve, gateBlocked === 'local-gate' ? 1_200 : 400)) } catch { /* 中断即可 */ }
        prepared = await this.prepareRequest(options, links, { aggressive: true })
        triedOnce.clear()
        realAttempts = 0
        cheapFailures = 0
        gateBlocked = ''
        this.logger?.warn?.('free-model-local: 链 ' + options.model + ' 被本地门挡回，已把上下文折叠到 ' + String(prepared.fold.after) + ' token 后重发同一轮')
      }
    for (let pass = 0; pass < 2; pass += 1) {
      if (pass === 1) {
        if (answer !== '') break
        links = resolve(true).filter(id => !triedOnce.has(id))
        if (links.length === 0) break
      }
      for (let index = 0; index < links.length; index += 1) {
        if (realAttempts >= MAX_CANDIDATES) break
        // 空尝试另给一个更宽的额度：它们不花 token，但也不能无限空转
        if (triedOnce.size >= MAX_CANDIDATES + cheapFailures + 8) break
        const now = Date.now()
        // 不看积分的重试是浪费：账号级限流、本地冷却、渠道余额为 0 都先跳过
        const skip = this.skipReason(links[index], { ignoreCooldown: pass === 1 })
        if (skip === '账号额度窗口未解禁') { tried.push(`${links[index]}（账号额度窗口未解禁）`); continue }
        if (skip === '冷却中') { tried.push(`${links[index]}（冷却中）`); continue }
        if (skip === '渠道额度已用尽') { tried.push(`${links[index]}（同渠道已撞额度用尽）`); continue }
        if (skip !== '') {
          // 渠道余额为 0 / 没有启用账号：根本不会成功，跳过不发，也不计尝试额度
          tried.push(`${links[index]}（${skip}）`)
          continue
        }
        // 同一条候选两遍里只真正调用一次，避免「冷却空转」把整段上下文重复发多遍
        if (triedOnce.has(links[index])) continue
        triedOnce.add(links[index])
        const attemptStart = Date.now()
        // 真正要被调用时才记「实际在用的渠道 + 模型」，供会话里的常驻小字显示。
        try { this.onActive?.(links[index]) } catch { /* 纯展示钩子，不允许影响调度 */ }
        const continuing = answer !== ''
        // 只有「这条候选真的吐过字、又断流要换下一条续写」才算切换；首条候选静默失败后
        // 换到的下一条只是「第一个真正干活的模型」，不是切换，避免每轮都蹦「已切到 X 工作」。
        // 一轮只提示一次：后续换路不再重复插小字（常驻胶囊始终显示当前真实模型）。
        const wantNotice = showNotice && !noticedOnce && index > 0 && continuing
        if (wantNotice) noticedOnce = true
        const noticeIndex = wantNotice ? blockBase : -1
        const startBlock = wantNotice ? blockBase + 1 : blockBase
        let committed = false
        let noticeSent = false
        let sawFinish = false
        let maxSeen = -1
        let text = ''
        const held = []
        // 思考帧不缓冲：长思考模型（几万 token 的推理）憋到首字才吐，用户会盯着空屏几十秒。
        // 思考是独立的块类型，半截思考不像半截工具参数那样有害，边到边发即可。
        // 放弃这条候选时补一个 block-end 把块收干净，下一候选的块序号从其后开始。
        let reasoningIndex = -1
        let reasoningText = ''
        let reasoningClosed = false
        const closeReasoning = function* () {
          if (reasoningIndex < 0 || reasoningClosed) return
          reasoningClosed = true
          yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
        }
        const warnings = []
        const iterator = this.translateOnce(links[index], prepared.options, warnings, { text: continuing ? answer : '', blockBase: startBlock }, this.proxy?.thinkingDepth ?? 0)
        const noticeText = continuing
          ? `\n\n*（上一段上游中断，已切到 ${links[index]} 续写）*\n\n`
          : `*（已切到 ${links[index]} 工作）*\n\n`
        const emitNotice = function* () {
          if (noticeIndex < 0 || noticeSent) return
          noticeSent = true
          yield { type: 'text-delta', index: noticeIndex, text: noticeText }
          yield { type: 'block-end', index: noticeIndex, block: { type: 'text', text: noticeText } }
        }
        let row
        try {
          while (true) {
            // 首个候选要吞下整段上下文，给更长的首字等待；后续候选按短超时快速换路
            row = committed ? await iterator.next() : await awaitOrSilence(iterator.next(), index === 0 ? 45_000 : CHAIN_SILENCE_MS)
            if (row === SILENT) {
              try { iterator.return?.(undefined) } catch {}
              break
            }
            if (row.done === true) break
            const chunk = row.value
            if (!committed) {
              if (chunk?.type === 'reasoning-delta') {
                if (reasoningIndex < 0) reasoningIndex = typeof chunk.index === 'number' ? chunk.index : 0
                reasoningText += typeof chunk.text === 'string' ? chunk.text : ''
                maxSeen = Math.max(maxSeen, reasoningIndex)
                yield chunk
                continue
              }
              if (chunk?.type === 'block-end' && chunk?.block?.type === 'reasoning') {
                reasoningClosed = true
                if (typeof chunk.index === 'number') maxSeen = Math.max(maxSeen, chunk.index)
                yield chunk
                continue
              }
              held.push(chunk)
              if (commitsAnswer(chunk)) {
                committed = true
                // 这条候选真的产出正文了：钉成下一轮的领路（保住上游前缀缓存）
                this.noteSuccess(links[index])
                try { this.onWorking?.(links[index]) } catch { /* 展示钩子 */ }
                for (const notice of emitNotice()) yield notice
                for (const pending of held) {
                  if (pending?.type === 'text-delta') text += pending.text
                  if (typeof pending?.index === 'number') maxSeen = Math.max(maxSeen, pending.index)
                  yield pending
                }
                held.length = 0
              }
              continue
            }
            if (chunk?.type === 'text-delta') text += chunk.text
            // 任何帧都算「还在干活」：思考、工具调用阶段的胶囊也不该超时消失
            try { this.onTick?.() } catch { /* 展示钩子 */ }
            if (chunk?.type === 'finish') sawFinish = true
            if (typeof chunk?.index === 'number') maxSeen = Math.max(maxSeen, chunk.index)
            yield chunk
          }
        } catch (error) {
          const message = describeLinkError(error)
          const isEarlyTruncation = message.includes('upstream stream ended before a completion event')
          if (options.signal?.aborted === true) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message, code: 'ABORTED' } } }
            return
          }
          if (!committed && !isEarlyTruncation) {
            for (const frame of closeReasoning()) yield frame
            if (maxSeen >= 0) blockBase = Math.max(blockBase, maxSeen + 1)
            // 按真实错误分类给冷却：额度用尽压 45 分钟、模型下架/地区受限压 6 小时，
            // 别再用统一 15 分钟到期后又白撞一次 25 秒。
            const verdict = this.noteFailure(links[index], message)
            // 本地门/超窗：不是候选坏了，是请求体本身过不去 —— 记下来，稍后压小重发
            if (verdict.kind === 'oversize' || verdict.kind === 'local-gate') { gateBlocked = verdict.kind; gateSeen = verdict.kind }
            // ACP 归属压缩的拒绝是按内容判定的，压小再发只会原样再撞一次，故不触发恢复轮：
            // 只记下「这一轮为什么没发出去」，收尾时如实说明对话完整、不必重发。
            else if (verdict.kind === 'acp-compaction') gateSeen = 'acp-compaction'
            // 连续失败 2 次就不再来回试：直接按「模型不可用」压 6 小时
            const strikes = this.noteStrike(links[index], message)
            countAttempt(false, attemptStart)
            const tail = strikes >= STRIKE_LIMIT ? '，连续失败已到上限，先停用 6 小时' : ''
            tried.push(`${links[index]}（${verdict.label}：${message.slice(0, 80)}${tail}）`)
            continue
          }
          // 提交后断流 / 上游提前收流：把这条候选压到链尾，带前缀换下一条续写
          const verdict = this.noteFailure(links[index], message, { committed })
          countAttempt(committed, attemptStart)
          tried.push(`${links[index]}（中断：${message.slice(0, 80)}）`)
          answer += text
          if (maxSeen >= 0) blockBase = Math.max(blockBase, maxSeen + 1)
          // 已经吐出正文，换个上游续写是必要的一次跳转，不算这条候选「连续失败」
          this.strikes.delete(links[index])
          this.logger?.warn?.(`free-model-local: 链 ${options.model} 在 ${links[index]} 断流（${verdict.label}），切下一条续写`)
          continue
        }
        // 只吐了工具调用（没有正文）的情况：缓冲到这里，收流成功才整体交出，
        // 避免把参数残缺的 tool-call 块交给会话。空 delta 不算数——那是上游秒回空流。
        const hasToolCall = held.some(pending => pending?.type === 'tool-call-delta')
        if (!committed && hasToolCall) {
          committed = true
          this.noteSuccess(links[index])
          try { this.onWorking?.(links[index]) } catch { /* 展示钩子 */ }
          for (const notice of emitNotice()) yield notice
          for (const pending of held) {
            if (typeof pending?.index === 'number') maxSeen = Math.max(maxSeen, pending.index)
            if (pending?.type === 'text-delta') text += pending.text
            // 结束帧可能也在缓冲里：这里必须把「见过 finish」补记上，
            // 否则会把自己的 finish 当成「上游没给结束帧」，白白换下一条再写一遍。
            if (pending?.type === 'finish') sawFinish = true
            yield pending
          }
          held.length = 0
        }
        if (committed && sawFinish) return
        if (committed) {
          // 已提交但流没有 finish 帧（上游提前收流）：同样换下一条续写
          this.noteFailure(links[index], 'upstream stream ended before a completion event', { committed: true })
          countAttempt(true, attemptStart)
          tried.push(`${links[index]}（未见结束帧）`)
          answer += text
          if (maxSeen >= 0) blockBase = Math.max(blockBase, maxSeen + 1)
          continue
        }
        // 未提交且流自然结束（例如上游直接报 400/配额耗尽）：进下一个候选
        for (const frame of closeReasoning()) yield frame
        if (maxSeen >= 0) blockBase = Math.max(blockBase, maxSeen + 1)
        countAttempt(false, attemptStart)
        // 只吐了思考、正文一个字没有就收流：这不是「模型在此渠道不存在」，
        // 记连续失败会让它被按「模型不可用」压 6 小时，而它下次很可能只是换了行文节奏。
        const reasoningOnly = reasoningIndex >= 0
        if ((this.cooldowns.get(links[index]) ?? 0) <= now) {
          // 一字未出又没有错误：多半是上游把请求吞了，压 60 秒即可（下一轮就会再试）
          this.cooldowns.set(links[index], Date.now() + 60_000)
          if (reasoningOnly) {
            this.failureNotes.set(links[index], { kind: 'empty', label: '只出思考没有正文', message: '', at: Date.now(), cooldownMs: 60_000 })
          } else {
            this.failureNotes.set(links[index], { kind: 'empty', label: '上游秒回空流', message: '', at: Date.now(), cooldownMs: 60_000 })
            // 空失败也要累计：同一候选连续 2 次就按「模型不可用」停用 6 小时
            this.noteStrike(links[index], '上游秒回空流')
          }
        }
        tried.push(reasoningOnly
          ? `${links[index]}（只出思考没有正文，换下一条）`
          : `${links[index]}（上游秒回空流，该模型在此渠道可能不提供）`)
        this.logger?.debug?.(`free-model-local: 链 ${options.model} 已越过于 ${links[index]}（${tried.length} 次尝试）`)
      }
      if (answer !== '') break
    }
    // 一个字都没产出、且失败全是本地门/超窗：值得压小重发一遍（round 1）。
    // 其它失败（真额度用尽、真下架、真凭据失效）重发同一份 body 不会有任何不同，直接收尾。
    if (answer !== '' || gateBlocked === '') break
    }
    // 已经给会话产出过正文：宁可带着这一截回答正常收尾，也不要把整轮打成失败
    if (answer !== '') {
      // 压缩调用只吐了半截摘要：宿主只把 max-tokens 当失败，半截 checkpoint 会静默落地，
      // 所以这里主动 throw，让压缩事务回滚，历史保持原样。
      if (compactionCall) {
        this.logger?.warn?.(`free-model-local: 压缩调用只产出半截摘要（${answer.length} 字符），抛错让宿主回滚`)
        throw new Error(`free-model-local: compaction 摘要不完整（只产出 ${answer.length} 字符后断流；候选：${tried.join('; ') || '无'}）`)
      }
      if (showNotice) {
        const tail = '\n\n*（免费渠道暂时都不通，以上回答可能不完整）*'
        yield { type: 'text-delta', index: blockBase, text: tail }
        yield { type: 'block-end', index: blockBase, block: { type: 'text', text: tail } }
      }
      yield { type: 'usage', inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      yield { type: 'finish', reason: { kind: 'stop' } }
      this.logger?.warn?.(`free-model-local: 链 ${options.model} 后半段无可用候选，已保留已产出的回答（${tried.join('; ')}）`)
      return
    }
    // 一个字都没产出：仍然不把整轮打成「运行失败」，而是给一句可读说明并正常收尾，下一轮自动重试
    const brief = tried.slice(0, 4).join('; ')
    this.logger?.warn?.(`free-model-local: 链 ${options.model} 本轮全部候选失败（${tried.join('; ')}）`)
    // 压缩调用一字未出：绝不能把下面的「可读说明」当摘要交出去（见 run() 开头 compactionCall 注释）。
    if (compactionCall) {
      const why = gateSeen === 'acp-compaction'
        ? 'billion-context 接管了本机压缩，原生压缩调用被 422 拒绝'
        : gateSeen !== ''
          ? `本机上下文门拒绝（${gateSeen}）`
          : '免费渠道本轮都没有接上'
      this.logger?.warn?.(`free-model-local: 压缩调用失败（${why}），抛错让宿主回滚，不落地空摘要`)
      throw new Error(`free-model-local: compaction 未产出任何摘要（${why}；候选：${brief || '无'}）`)
    }
    // 三种失败必须分开说：
    //  - 本地门/超窗：请求压根没到上游，重发同一份超窗 body 结果完全一样，只能靠压小上下文解决；
    //  - ACP 归属压缩：拒绝是按调用内容判定的（像原生压缩就拒），压小重发只会再撞一次，
    //    对话本身完好，说明清楚即可，既不要用户重发也不要谎称折叠过；
    //  - 渠道真不可用：本轮内已经换过候选并忽略冷却重试过，该如实说明而不是让用户再点一次。
    const folded = this.lastFold ?? null
    const note = gateSeen === 'acp-compaction'
      // 这不是「渠道坏了」，也不是「上下文太大」：billion-context 明确表示原生压缩归它管，
      // 于是对**内容像原生压缩**的调用直接 422。对话本身完好（ACP 自己会压），用户这一轮
      // 其实什么都没丢 —— 如实说明即可：不让他重发，也不谎称我们折叠过。
      ? `\n\n*（这一轮是一次「原生压缩调用」，被 billion-context 按归属规则拒绝了：本机压缩由 ACP 接管，原生压缩请求一律不发。这与渠道额度无关，对话内容也没有丢；这类拒绝不会冷却任何候选，也不会麻烦你重发，下一轮照常继续。）*\n\n`
      : gateSeen !== ''
        ? `\n\n*（这一轮没能通过本机上下文门，不是渠道额度用完。插件已自动把上下文折叠到约 ${folded?.triggered === true ? folded.after : (folded?.before ?? 0)} token、重新估算体量并原地再试过一次，仍被拒绝；下一轮会自动再压一档接着试，你不必再手动发送这条消息。若连续多轮如此，说明本机门与折叠口径不一致，可在设置页「上下文压缩」区块查看门状态与折叠账本。）*\n\n`
        : `\n\n*（免费渠道这一轮都没有接上：${brief}。插件已在本轮内换过候选并忽略冷却重试过，上面这几条渠道本轮确实不可用，不是队列卡住。）*\n\n`
    yield { type: 'text-delta', index: blockBase, text: note }
    yield { type: 'block-end', index: blockBase, block: { type: 'text', text: note } }
    yield { type: 'usage', inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      // 本轮结束：胶囊回到待命（纯展示钩子，异常一律吞掉）
      try { this.onIdle?.() } catch { /* 展示钩子 */ }
    }
  }

  /** 单模型一次性翻译；prefill 用于断流续写（助手前缀 + 块序号基址 + 前缀回放去重）。 */
  async *translateOnce(model, options, warnings, prefill = {}, thinkingDepth = 0) {
    let textBlock
    let reasoningBlock
    let blockCursor = typeof prefill.blockBase === 'number' ? prefill.blockBase : 0
    let usage
    let finishReason
    const toolBlocks = new Map()

    const messages = toChatMessages(options.messages, options.system, warnings)
    // 断流续写：把「已写出的结尾」引用进一条续写指令，而不是把 assistant 前缀塞回上游。
    // 实测（2026-11-07 五个免费渠道 × 四种参数，记录在 README 的调度审计段）：
    //   assistant 前缀 → 3 个模型直接从开头重写（"好的，继续为您介绍杭州。以下是完整的三句话：…"），
    //                    2 个把前缀原样重播；用户会看到同一段话出现两遍，或干脆拿不到新内容。
    //   引用式续写指令 → 7 个模型全部只写剩余部分，不复述、不重开。
    // 所以这里只带结尾引用，前缀本身不再重发（也就不再需要吞「前缀回放」）。
    const prefix = typeof prefill.text === 'string' ? prefill.text : '';
  // 思考深度适配：0=自动，1=浅，2=中，3=深
  const depthMap = {
    0: { max_tokens: 8192, reasoning_effort: 'medium' },
    1: { max_tokens: 4096, reasoning_effort: 'low' },
    2: { max_tokens: 8192, reasoning_effort: 'medium' },
    3: { max_tokens: 16384, reasoning_effort: 'high' }
  };
  const depth = depthMap[thinkingDepth] ?? depthMap[0];
    const continuation = continuationMessage(prefix)
    if (continuation !== '') messages.push({ role: 'user', content: continuation })
    const body = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages,
    }
    // depth defaults: explicit options below override these
    if (Number.isFinite(depth.max_tokens)) body.max_tokens = depth.max_tokens
    if (typeof depth.reasoning_effort === 'string') body.reasoning_effort = depth.reasoning_effort
    const tools = toToolDefs(options.tools)
    if (tools.length > 0) {
      body.tools = tools
      if (options.toolChoice !== undefined) body.tool_choice = options.toolChoice
    }
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
    if (typeof options.reasoningEffort === 'string' && options.reasoningEffort !== '') body.reasoning_effort = options.reasoningEffort

    const finishKind = { stop: 'stop', 'tool_calls': 'tool-calls', 'max_tokens': 'max-tokens', length: 'max-tokens', 'content_filter': 'stop' }

    // 前缀回放去重：只在「把正文作为 assistant 前缀重发」时才需要。现在续写走引用式指令，
    // 上游不会重放前缀，因此 echo 恒为空（保留 filterText 只为兼容旧路径，不做任何吞字）。
    let echo = ''
    let pendingEcho = ''
    const filterText = value => {
      if (echo === '') return value
      pendingEcho += value
      if (echo.startsWith(pendingEcho)) return ''
      if (pendingEcho.startsWith(echo)) {
        const extra = pendingEcho.slice(echo.length)
        echo = ''
        pendingEcho = ''
        return extra
      }
      const extra = pendingEcho
      echo = ''
      pendingEcho = ''
      return extra
    }

    let response
    try {
      response = await fetch(`${this.endpoint}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        signal: options.signal,
        body: JSON.stringify(body),
      })
    } catch (error) {
      for (const warning of warnings) this.logger?.warn?.(`free-model-local: 消息投影警告 ${warning}`)
      throw error
    }
    // Some channels reject reasoning_effort / max_tokens: retry once without them before failing the link.
    if (!response.ok && (response.status === 400 || response.status === 422)) {
      let detail = ''
      try { detail = String((await response.clone().json())?.error?.message ?? '') } catch { detail = '' }
      if (/(reasoning_effort|max_tokens|unsupported|unknown parameter|extra fields|unrecognized)/i.test(detail)) {
        delete body.reasoning_effort
        delete body.max_tokens
        if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
        try {
          response = await fetch(`${this.endpoint}/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
            signal: options.signal,
            body: JSON.stringify(body),
          })
        } catch { /* fall through to the !response.ok branch */ }
      }
    }
    if (!response.ok || response.body === null) {
      let message = ''
      try {
        const payload = await response.json()
        message = String(payload?.error?.message ?? '').slice(0, 300)
      } catch {}
      for (const warning of warnings) this.logger?.warn?.(`free-model-local: 消息投影警告 ${warning}`)
      // 把状态码与本地门标记一起带出去：分类要看得出「这是本机上下文/代理拒绝」而不是上游额度。
      let gate = ''
      try { gate = String(response.headers?.get?.('x-bili-gate') ?? '') } catch { gate = '' }
      throw Object.assign(
        new Error(`HTTP ${response.status}${message ? `（${message}）` : ''}`),
        { code: response.status === 429 ? 'QUOTA' : response.status === 401 ? 'TRANSPORT' : 'SERVER', status: response.status, gate },
      )
    }

    try {
      for await (const frame of new SseReader(response.body).events()) {
        if (frame === '[DONE]' || frame === '[done]') break
        let event
        try { event = JSON.parse(frame) } catch { continue }
        if (event?.error !== undefined) {
          throw Object.assign(new Error(String(event.error?.message ?? '上游错误').slice(0, 300)), {
            code: 'UPSTREAM',
            wire: event.error,
          })
        }
        if (event?.usage !== undefined) usage = mapUsage(event.usage)
        const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined
        if (choice === undefined) continue
        const delta = choice?.delta ?? {}
        const reasoning = delta.reasoning_content ?? delta.reasoning
        if (typeof reasoning === 'string' && reasoning !== '') {
          if (reasoningBlock === undefined) reasoningBlock = { index: blockCursor++, text: '' }
          reasoningBlock.text += reasoning
          yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
        }
        if (typeof delta.content === 'string' && delta.content !== '') {
          const addition = filterText(delta.content)
          if (addition !== '') {
            if (textBlock === undefined) textBlock = { index: blockCursor++, text: '' }
            textBlock.text += addition
            yield { type: 'text-delta', index: textBlock.index, text: addition }
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const call of delta.tool_calls) {
            const slot = typeof call?.index === 'number' ? call.index : String(call?.id ?? '')
            let column = toolBlocks.get(slot)
            if (column === undefined) {
              column = { index: blockCursor++, id: '', name: '', arguments: '' }
              toolBlocks.set(slot, column)
            }
            if (typeof call?.id === 'string' && call.id !== '' && column.id === '') column.id = call.id
            if (typeof call?.function?.name === 'string') column.name += call.function.name
            if (typeof call?.function?.arguments === 'string') column.arguments += call.function.arguments
            yield {
              type: 'tool-call-delta', index: column.index, id: column.id, name: column.name,
              ...(call?.function?.arguments === undefined ? { argumentsDelta: '' } : { argumentsDelta: call.function.arguments }),
            }
          }
        }
        if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason
      }
      // 收流：end 帧携带完整累积文本 / 补齐 id-name-arguments
      if (reasoningBlock !== undefined) yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
      if (textBlock !== undefined) yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
      for (const column of toolBlocks.values()) {
        yield { type: 'block-end', index: column.index, block: { type: 'tool-call', id: column.id, name: column.name, arguments: column.arguments === '' ? '{}' : column.arguments } }
      }
    } finally {
      for (const warning of warnings) this.logger?.warn?.(`free-model-local: 消息投影警告 ${warning}`)
    }

    if (usage === undefined) usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    // 记下这一轮真实 prompt 体量：上报窗口要用它剔除「装不下」的候选，
    // 否则仪表的分母会小于分子（Math.min(100, …) 一夹就永远显示 100%）。
    const promptTokens = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0)
    if (promptTokens > 0 && promptTokens !== this.lastPromptTokens) {
      this.lastPromptTokens = promptTokens
      try { this.installProxyRow() } catch { /* 重算失败就用上一份窗口，不影响这一轮流式输出 */ }
    }
    yield { type: 'usage', ...(usage) }
    yield { type: 'finish', reason: { kind: finishKind[finishReason ?? 'stop'] ?? 'stop' } }
  }

  stream(options) {
    const self = this
    let iterator
    const ensure = () => iterator ??= self.run(options)
    return {
      [Symbol.asyncIterator]() { return this },
      next() { ensure(); return iterator.next() },
      return(value) { ensure(); return iterator.return?.(value) ?? Promise.resolve({ done: true, value }) },
      throw(error) { ensure(); return iterator.throw?.(error) ?? Promise.resolve({ done: true, value: undefined }) },
    }
  }
}

/* ─────────────────────────── 消息投影 ─────────────────────────── */

/** harness 消息 → OpenAI Chat 消息（子集版，语义对齐上游 src/messages.js toChatMessages）。 */
export function toChatMessages(messages, system, warnings) {
  const out = []
  if (typeof system === 'string' && system !== '') out.push({ role: 'system', content: system })
  const followUp = []
  const flush = () => { if (followUp.length > 0) out.push({ role: 'user', content: followUp.splice(0) }) }
  for (const message of messages ?? []) {
    const raw = message?.content
    // accept a plain string too: dropping it would send an empty conversation upstream
    const content = Array.isArray(raw) ? raw : typeof raw === 'string' && raw !== '' ? [{ type: 'text', text: raw }] : []
    const toolResults = message.role === 'tool'
      ? [{ callId: message.toolCallId ?? '', content }]
      : content.filter(block => block?.type === 'tool-result').map(block => ({ callId: block.callId ?? '', content: Array.isArray(block.content) ? block.content : [] }))
    if (toolResults.length > 0) {
      flush()
      for (const result of toolResults) {
        const text = result.content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n').trim()
        out.push({ role: 'tool', tool_call_id: result.callId, content: text !== '' ? text : '(no output)' })
      }
    } else flush()
    const blocks = content.filter(block => block?.type !== 'tool-result')
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = blocks.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n').trim()
        if (text) out.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        const parts = []
        for (const block of blocks) {
          if (block?.type === 'text' && block.text) parts.push({ type: 'text', text: block.text })
          else if (block?.type === 'image') {
            const url = block?.url ?? block?.attachment?.url ?? ''
            if (typeof url === 'string' && url.startsWith('data:')) parts.push({ type: 'image_url', image_url: { url } })
            else if (warnings) warnings.push('image-dropped')
          }
        }
        if (parts.length === 0) break
        if (toolResults.length > 0) followUp.push(...parts)
        else out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts })
        break
      }
      case 'assistant': {
        const text = blocks.filter(block => block?.type === 'text').map(block => block.text ?? '').join('')
        const calls = blocks.filter(block => block?.type === 'tool-call').map(block => ({
          id: String(block.id ?? ''),
          type: 'function',
          function: { name: String(block.name ?? ''), arguments: typeof block.arguments === 'string' ? block.arguments : '{}' },
        }))
        if (text === '' && calls.length === 0) break
        const entry = { role: 'assistant', content: text === '' ? null : text }
        if (typeof message.reasoning_content === 'string') entry.reasoning_content = message.reasoning_content
        if (calls.length > 0) entry.tool_calls = calls
        out.push(entry)
        break
      }
      default: break
    }
  }
  flush()
  return out
}

/** harness 工具定义 → OpenAI function 工具（支持 flat 与已包 OpenAI 两种传入形状）。 */
export function toToolDefs(tools) {
  const list = []
  for (const tool of tools ?? []) {
    const source = tool && typeof tool.function === 'object' && tool.function !== null && !Array.isArray(tool.function)
      ? tool.function
      : tool
    const toolName = String(source?.name ?? '').trim()
    if (toolName === '') continue
    const parameters = source?.parameters && typeof source.parameters === 'object' && !Array.isArray(source.parameters)
      ? source.parameters
      : { type: 'object', properties: {} }
    list.push({
      type: 'function',
      function: { name: toolName, description: typeof source?.description === 'string' ? source.description : '', parameters },
    })
  }
  return list
}

/* ─────────────────────────── 插件入口 ─────────────────────────── */

/* 设置页数据面：descriptor 声明同时用于 host typert 注册与客户端 $mount（dsh-ops 同款形状）。 */
const jsonCodec = (name, parse = value => value) => ({
  mode: 'strict', typeSymbol: `dsh-free-model-local#${name}`, create: () => ({ parse }),
})
const parseTokenList = value => {
  if (!Array.isArray(value)) throw new Error('expected string[]')
  return value.map(token => String(token))
}
const parseModelId = value => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('expected model id')
  return value.trim()
}
function remoteMethod(name, parameters = [], cancellable = false) {
  return {
    id: `dsh-free-model-local#freeModelLocal/${name}`,
    service: 'freeModelLocal', namespace: 'freeModelLocal', method: name,
    invocation: { kind: 'direct' },
    result: jsonCodec(`${name[0].toUpperCase()}${name.slice(1)}Result`),
    parameters: parameters.map(parameter => ({
      name: parameter.name, wire: parameter.name, source: 'json',
      codec: jsonCodec(parameter.type, parameter.parse),
    })),
    ...(cancellable ? { cancellation: { parameter: 'signal' } } : {}),
  }
}

export const REMOTE_DESCRIPTORS = Object.freeze([
  remoteMethod('status'),
  remoteMethod('catalog'),
  remoteMethod('accounts'),
  remoteMethod('refreshCatalog', [], true),
  remoteMethod('testModel', [{ name: 'model', type: 'ModelId', parse: parseModelId }], true),
  remoteMethod('previewChain', [{ name: 'tokens', type: 'TokenList', parse: parseTokenList }]),
])

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const dataDir = resolveDataDir(config)
  let boot = globalThis[BOOT_KEY]
  if (boot === undefined) {
    globalThis[BOOT_KEY] = boot = { promise: undefined, service: undefined }
  }

  const configuredChannels = volatileValue(config?.channelPriority)
  const channels = Array.isArray(configuredChannels) && configuredChannels.length > 0
    ? configuredChannels.filter(id => typeof id === 'string')
    : readCurator(dataDir).channelPriority

  /*
   * 待发送队列与提示词历史已经搬进独立插件 dsh-session-queue（它自己的数据面是
   * POST /api/session-queue，落盘在同一个 data 目录，老用户升级时队列天然延续）。
   * 本插件只管模型路由，不再持有任何队列状态。
   */

  const adapter = new FreeModelLocalAdapter({ logger, channels })
  adapter.dataDir = dataDir
  /*
   * 调度记忆要跨重启：失败冷却、连续失败计分、领路候选原本只活在内存里，
   * DSH 一重启就全忘 —— 上一轮刚连撞两次的模型下架候选，又从头白试一遍
   * （每次都要等 25~45 秒才换路）。落盘之后重启仍按已知证据跳过。
   */
  const memoryPath = path.join(dataDir, 'scheduler-memory.json')
  const readMemory = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(memoryPath, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  const restoreSchedulerMemory = () => {
    const memory = readMemory()
    const now = Date.now()
    const cooldowns = new Map()
    for (const [link, until] of Object.entries(memory.cooldowns ?? {})) {
      const value = Number(until)
      if (value > now) cooldowns.set(link, value)
    }
    adapter.cooldowns = cooldowns
    adapter.failureNotes = new Map(Object.entries(memory.failureNotes ?? {}))
    adapter.leadLink = typeof memory.leadLink === 'string' && cooldowns.has(memory.leadLink) === false ? memory.leadLink : ''
    adapter.leadFailures = Number(memory.leadFailures) || 0
    adapter.strikes = new Map(Object.entries(memory.strikes ?? {}).map(([link, count]) => [link, Number(count) || 0]))
    // 渠道级额度封印也跨重启：额度窗口是上游的账（45 分钟级），重启后照样不该再去撞
    const gates = new Map()
    for (const [channel, until] of Object.entries(memory.channelQuotaGates ?? {})) {
      const value = Number(until)
      if (value > now) gates.set(channel, value)
    }
    adapter.channelQuotaGates = gates
    // 模型级额度封印同样跨重启：模型配额是上游的账，重启后不该再去撞同一堵墙
    const modelGates = new Map()
    for (const [modelKey, until] of Object.entries(memory.modelQuotaGates ?? {})) {
      const value = Number(until)
      if (value > now) modelGates.set(modelKey, value)
    }
    adapter.modelQuotaGates = modelGates
    /*
     * 折叠账本与「最近一次手动压缩」也要跨重启：它们记的是**已经发生过的事实**
     * （手动那一刀折了多少、省了多少），没有理由因为点了一次「全局刷新」
     * （那会重启本插件）就把证据清零，让用户以为按钮没生效。
     */
    const ledger = memory.foldStats
    if (ledger && typeof ledger === 'object') {
      adapter.foldStats = {
        folds: Number(ledger.folds) || 0,
        forced: Number(ledger.forced) || 0,
        opportunistic: Number(ledger.opportunistic) || 0,
        savedTokens: Number(ledger.savedTokens) || 0,
        lastLevel: typeof ledger.lastLevel === 'string' ? ledger.lastLevel : '',
        lastRatio: Number(ledger.lastRatio) || 0,
        lastReason: typeof ledger.lastReason === 'string' ? ledger.lastReason : '',
      }
    }
    const manual = memory.manualFold
    if (manual && typeof manual === 'object' && Number(manual.at) > 0) {
      adapter.manualFold = {
        at: Number(manual.at) || 0,
        before: Number(manual.before) || 0,
        after: Number(manual.after) || 0,
        note: typeof manual.note === 'string' ? manual.note : '',
      }
    }
    if (gates.size > 0) logger.info?.('free-model-local: 恢复了 ' + gates.size + ' 条跨重启的渠道额度封印')
    if (modelGates.size > 0) logger.info?.('free-model-local: 恢复了 ' + modelGates.size + ' 条跨重启的模型额度封印')
    if (cooldowns.size > 0) logger.info?.('free-model-local: 恢复了 ' + cooldowns.size + ' 条跨重启的候选冷却')
  }
  let memoryTimer
  const writeSchedulerMemory = () => {
    memoryTimer = undefined
    const now = Date.now()
    const cooldowns = {}
    for (const [link, until] of adapter.cooldowns) if (until > now) cooldowns[link] = until
    const strikes = {}
    for (const [link, count] of adapter.strikes) if (count > 0) strikes[link] = count
    // 上限保护：跨重启记忆只保留最近 400 条，长跑不会把文件一直撑大
    const capMap = (map, limit) => {
      const keys = Object.keys(map)
      if (keys.length <= limit) return map
      const kept = {}
      for (const key of keys.slice(-limit)) kept[key] = map[key]
      return kept
    }
    const failureNotes = {}
    for (const [link, note] of adapter.failureNotes) {
      if (cooldowns[link] !== undefined) failureNotes[link] = note
    }
    const channelQuotaGates = {}
    for (const [channel, until] of adapter.channelQuotaGates) if (until > now) channelQuotaGates[channel] = until
    const modelQuotaGates = {}
    for (const [modelKey, until] of adapter.modelQuotaGates) if (until > now) modelQuotaGates[modelKey] = until
    try {
      fs.writeFileSync(memoryPath, JSON.stringify({
        cooldowns: capMap(cooldowns, 400),
        strikes: capMap(strikes, 400),
        failureNotes: capMap(failureNotes, 400),
        channelQuotaGates: capMap(channelQuotaGates, 200),
        modelQuotaGates: capMap(modelQuotaGates, 200),
        leadLink: adapter.leadLink,
        leadFailures: adapter.leadFailures,
        // 折叠账本只增不减，记的是已发生的事实，重启后仍要能看见
        foldStats: { ...adapter.foldStats },
        manualFold: { ...adapter.manualFold },
      }, null, 2), 'utf8')
    } catch { /* 落盘失败不影响调度 */ }
  }
  const scheduleMemoryWrite = () => {
    if (memoryTimer !== undefined) return
    memoryTimer = setTimeout(writeSchedulerMemory, 1500)
    memoryTimer.unref?.()
  }
  adapter.onSchedulerChange = scheduleMemoryWrite
  restoreSchedulerMemory()
  // 设置页（Config schema 投影）写入的值在这里生效；未配置时按默认「只出总代理」。
  // 投影走 proxyConfigFrom：它会先把 volatile 引用解包成真值（否则 patch 里的值全部失效）。
  const proxyConfig = proxyConfigFrom(config)
  adapter.proxy = {
    ...proxyConfig,
    compactCnt: 0, compactLastAt: 0, compactSteps: 0,  }
  // 目录刷新时顺带取管理面摘要（渠道归属 + 可用性 + TTFT），供自动候选排序与设置页展示。
  adapter.setSummaryLoader(() => managementCall('/api/management/summary', { timeoutMs: 12_000 }))

  // 立即注册（空目录可被内核校正）——服务就绪后刷新并通知
  let registration
  try { registration = ctx.llm.registerAdapter(['free-model-local'], adapter) } catch (error) {
    logger.error?.(`free-model-local: 模型车道挂载失败：${error?.message ?? error}`)
    return
  }
  ctx.effect(() => () => {
    // 内核可能返回可调用注销器，或带 replace/dispose 的路由声明对象，两种形状都兼容
    if (typeof registration === 'function') registration()
    else if (typeof registration?.dispose === 'function') registration.dispose()
  }, 'free-model-local routes')

  // ── 设置页数据面 ────────────────────────────────────────────────────────
  // 目录/可用性/账号/测试统一走管理面 HTTP（local 与 remote 同一路径，键来自 settings.json）。
  const managementOrigin = () => {
    const gateway = boot.service
    const base = typeof gateway?.managementUrl === 'string' && gateway.managementUrl !== ''
      ? gateway.managementUrl
      : gateway?.url
    return typeof base === 'string' ? base.replace(/\/+$/, '') : ''
  }

  const managementCall = async (pathname, options = {}) => {
    const origin = managementOrigin()
    if (origin === '') throw new Error('本地服务尚未就绪（bootstrap 未完成）')
    const key = adapter.apiKey || readServiceFile(dataDir).forwardKey || boot.service?.key || ''
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 8000)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    const response = await fetch(`${origin}${pathname}`, {
      method: options.method ?? 'GET',
      headers: {
        authorization: `Bearer ${key}`,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal,
    })
    const text = await response.text()
    let payload
    try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { raw: text.slice(0, 400) } }
    if (!response.ok) throw new Error(`管理面 HTTP ${response.status}${payload?.error ? `：${payload.error}` : ''}`)
    return payload
  }

  const rpc = async (method, payload, signal, timeoutMs = 20_000) => {
    const result = await managementCall('/api/management/channels/rpc', {
      method: 'POST', body: { method, payload }, signal, timeoutMs,
    })
    if (result?.ok === false) {
      const detail = typeof result.error === 'string'
        ? result.error
        : (result.error?.message || result.error?.code || '')
      throw new Error(`RPC ${method} 失败${detail ? `：${detail}` : ''}`)
    }
    return result?.value ?? result
  }

  const mapAccount = (account, index) => {
    const limits = account?.modelRateLimits && typeof account.modelRateLimits === 'object' && !Array.isArray(account.modelRateLimits)
      ? Object.entries(account.modelRateLimits).map(([model, until]) => ({
        model, until: Number(until) || 0, remainingMs: Math.max(0, (Number(until) || 0) - Date.now()),
      })).sort((a, b) => a.until - b.until)
      : []
    return {
      id: typeof account?.id === 'string' ? account.id : '',
      provider: typeof account?.provider === 'string' ? account.provider : '',
      nickname: typeof account?.nickname === 'string' && account.nickname !== '' ? account.nickname : '未命名账号',
      enabled: account?.enabled !== false,
      refreshable: account?.refreshable === true,
      createdAt: Number(account?.createdAt) || 0,
      hasCredential: typeof account?.credentialRef === 'string' && account.credentialRef !== '',
      rateLimits: limits,
      // 服务端选号严格按这个顺序取「第一个可用账号」—— 给界面看，才知道谁会先用
      order: Number.isInteger(index) ? index + 1 : 0,
    }
  }

  /** 今日各账号的输入 token（账本读不到就返回空表，不臆造）。 */
  const readUsedToday = async signal => {
    const used = new Map()
    try {
      const history = await rpc('usage.tokenLedgerHistory', { sinceDays: 1 }, signal, 20_000)
      for (const day of Array.isArray(history?.history) ? history.history : []) {
        for (const channel of Array.isArray(day?.channels) ? day.channels : []) {
          for (const provider of Array.isArray(channel?.providers) ? channel.providers : []) {
            for (const account of Array.isArray(provider?.accounts) ? provider.accounts : []) {
              const id = String(account?.accountId ?? '')
              if (id === '') continue
              const item = used.get(id) ?? { inputTokens: 0, requests: 0 }
              item.inputTokens += Number(account?.totals?.inputTokens) || 0
              item.requests += Number(account?.totals?.requests) || 0
              used.set(id, item)
            }
          }
        }
      }
    } catch { /* 账本不可用：界面不显示今日用量，不影响调度 */ }
    return used
  }

  // 注意：CodeBuddy 在服务里的 provider id 是 `buddy`，`codebuddy` 只是别名，不能进查询列表
  // （usage.badge 对未知 provider 报 unsupported provider）。
  const ACCOUNT_PROVIDERS = ['trae', 'buddy', 'minimax', 'opencode', 'workbuddy', 'loomy', 'codearts', 'lobsterai', 'qoder', 'qodercn', 'cline', 'zcode', 'raccoon']

  /** 账号包里出现过的供应商并入查询列表，避免导入的第三方渠道被过滤掉。 */
  const providerIds = () => {
    const ids = new Set(ACCOUNT_PROVIDERS)
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack', 'state.json'), 'utf8'))
      for (const account of Array.isArray(state?.accounts) ? state.accounts : []) {
        if (typeof account?.provider === 'string' && account.provider !== '') ids.add(account.provider)
      }
    } catch { /* 未初始化时只用内置列表 */ }
    return [...ids]
  }

  /** 账号/渠道接入实况；管理面不可用时退回 data/channel-pack/state.json（只读、不碰凭据值）。 */
  const accountsView = async signal => {
    let statuses = {}
    let statusError = ''
    try {
      statuses = (await rpc('provider.status', { providers: providerIds() }, signal))?.statuses ?? {}
    } catch (error) { statusError = String(error?.message ?? error) }
    const used = await readUsedToday(signal)
    const ids = Object.keys(statuses).filter(id =>
      (statuses[id]?.models?.total ?? 0) > 0 || (statuses[id]?.accounts?.total ?? 0) > 0)
    // 管理面没给出任何状态时，不能退回写死的 4 个渠道——那会让「给所有渠道签到」变成
    // 「只给 4 个渠道签到」，其余渠道的分整天没人领。退回内置列表 + 账号包里出现过的全部。
    const wanted = ids.length > 0 ? ids : providerIds()
    const providers = await Promise.all(wanted.map(async id => {
      try {
        const value = await rpc('account.list', { provider: id }, signal)
        const raw = Array.isArray(value?.accounts) ? value.accounts : []
        const accounts = raw.map(mapAccount)
        return { id, label: providerLabel(id), status: statuses[id] ?? {}, accounts, error: '' }
      } catch (error) {
        return { id, label: providerLabel(id), status: statuses[id] ?? {}, accounts: [], error: String(error?.message ?? error) }
      }
    }))
    let source = 'management'
    if (providers.every(provider => provider.error !== '') && statusError !== '') {
      try {
        const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack', 'state.json'), 'utf8'))
        const list = Array.isArray(state?.accounts) ? state.accounts : []
        const grouped = new Map()
        for (const account of list) {
          const id = typeof account?.provider === 'string' ? account.provider : 'unknown'
          const bucket = grouped.get(id) ?? { id, label: providerLabel(id), status: {}, accounts: [], error: '' }
          bucket.accounts.push(mapAccount(account, bucket.accounts.length))
          grouped.set(id, bucket)
        }
        if (grouped.size > 0) {
          return finalizeAccounts([...grouped.values()], 'file', statusError === '' ? '' : `管理面 RPC 不可用（${statusError}），已回退读取账号包文件`)
        }
      } catch { /* 文件也读不到时保留管理面错误 */ }
    }
    return finalizeAccounts(providers, source, statusError)

    function finalizeAccounts(list, from, error) {
      const total = list.reduce((sum, provider) => sum + provider.accounts.length, 0)
      const enabled = list.reduce((sum, provider) => sum + provider.accounts.filter(account => account.enabled).length, 0)
      return {
        source: from,
        error,
        fetchedAt: Date.now(),
        usedToday: Object.fromEntries(used),
        totals: { accounts: total, enabled, providers: list.length, models: Object.values(statuses).reduce((sum, status) => sum + (status?.models?.total ?? 0), 0) },
        providers: list.sort((a, b) => {
          const left = ACCOUNT_PROVIDERS.indexOf(a.id)
          const right = ACCOUNT_PROVIDERS.indexOf(b.id)
          return (left < 0 ? 99 : left) - (right < 0 ? 99 : right)
        }),
      }
    }
  }

  /** 设置页展示的服务/目录/链快照；不触发网络（刷新由 refreshCatalog / 5 分钟定时器负责）。 */
  const buildStatus = () => {
    const gateway = boot.service
    const settings = readServiceFile(dataDir)
    const now = Date.now()
    let accountTotal = 0
    let accountEnabled = 0
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-pack', 'state.json'), 'utf8'))
      const list = Array.isArray(state?.accounts) ? state.accounts : []
      accountTotal = list.length
      accountEnabled = list.filter(account => account?.enabled !== false).length
    } catch { /* 未初始化时按 0 展示 */ }
    const availability = { listed: 0, throttled: 0, 'region-blocked': 0, unknown: 0 }
    for (const row of adapter.rawById.values()) {
      const value = adapter.summary.get(row.id)?.availability ?? 'unknown'
      availability[value] = (availability[value] ?? 0) + 1
    }
    const chain = adapter.chainInfo ?? { policy: 'auto', links: [], sources: [], warnings: [], maxChain }
    const groups = adapter.groups.size
    const lanes = [...adapter.curatedById.values()].filter(row => row.proxy !== true && row.manual !== true && row.chain === undefined).length
    const cooling = [...adapter.cooldowns.entries()]
      .filter(([, until]) => until > now)
      .map(([id, until]) => {
        const note = adapter.failureNote(id)
        return {
          id, until, remainingMs: until - now,
          kind: note?.kind ?? '',
          reason: note?.label ?? '',
          message: note?.message ?? '',
        }
      })
      .sort((a, b) => a.until - b.until)
    // 账号级限流（上游额度窗口）单列一份，设置页要能区分「本地冷却」与「真没额度」
    const accountLimits = [...adapter.accountLimits.entries()]
      .filter(([, until]) => until > now)
      .map(([id, until]) => ({ id, until, remainingMs: until - now }))
      .sort((a, b) => a.until - b.until)
    const channelHealth = [...adapter.channelHealth.entries()]
      .map(([channel, level]) => ({ channel, level, label: level === 1 ? '余额为 0' : level === 2 ? '没有启用账号' : '正常' }))
      .sort((a, b) => b.level - a.level)
    // 上下文窗口快照：上报窗口必须按「这一轮真正会用的候选序」算，而不是设置页写的配置序。
    // 免费池里换一次渠道/模型就换一次窗口，拿配置序当分母，
    // 仪表会把 148k 的 prompt 放在 131k 的旧分母上直接顶到 100%，而用户看到的还是「装得下」。
    const proxyWindowSnapshot = (() => {
      // 有运行时序就摆运行时序（那一轮真正会按什么顺序试），没有才退回配置序：
      // 两者不是一回事，摆在设置页上的必须是前者，否则「候选表」与真实链路对不上。
      const hasRuntimeOrder = Array.isArray(adapter.runtimeProxyLinks) && adapter.runtimeProxyLinks.length > 0
      const runtime = hasRuntimeOrder
        ? [...adapter.runtimeProxyLinks]
        : (Array.isArray(adapter.lastProxyLinks) ? [...adapter.lastProxyLinks] : [])
      const prompt = Number(adapter.lastPromptTokens) || 0
      const wall = adapter.contextGateWall()
      const windows = runtime.map(id => Number(adapter.rawById?.get?.(id)?.contextWindow) || 0)
      const leadIndex = runtime.indexOf(adapter.leadLink)
      const reported = resolveProxyWindow(windows, {
        mode: adapter.proxy?.contextWindowMode,
        headCandidates: adapter.proxy?.compactHeadCandidates,
        leadIndex,
        fallback: MODEL_DEFAULT_CONTEXT,
        needTokens: prompt,
      })
      const cached = Number(adapter.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0
      const activeId = leadIndex >= 0 ? runtime[leadIndex] : (runtime[0] ?? '')
      const activeRaw = activeId !== '' ? (Number(adapter.rawById?.get?.(activeId)?.contextWindow) || 0) : 0
      return {
        runtime,
        chainSource: hasRuntimeOrder ? 'runtime' : 'configured',
        prompt,
        wall,
        mode: adapter.proxy?.contextWindowMode ?? 'head',
        reported,
        cached,
        // 缓存里的窗口（宿主真正在用的分母）与「按当前链路重算」的结果不一致 = 已过期
        stale: cached !== reported,
        activeId,
        activeWindow: activeRaw > 0 ? Math.min(activeRaw, wall) : 0,
        updatedAt: Number(adapter.proxyWindowUpdatedAt) || 0,
        source: String(adapter.proxyWindowSource ?? ''),
      }
    })()
    // 折叠水位（自动折叠真正在用的分母）：与上报窗口同口径，设置页要能直接对账。
    // 折叠水位按「这一轮真正会试的候选序」算（与上报窗口同源），配置序只在没有运行时序时兜底
    const foldBudget = adapter.contextFoldBudget(
      proxyWindowSnapshot.runtime.length > 0 ? proxyWindowSnapshot.runtime : (chain.links ?? []),
    )
    return {
      product: 'free-model-local',
      version: liveVersion(),
      build: {
        loaded: LOADED_BUILD,
        disk: buildStamp(),
        stale: LOADED_BUILD !== buildStamp(),
      },
      mode: gateway?.mode ?? 'off',
      bootError: String(gateway?.bootError ?? ''),
      rev: 'spawn-2',
      url: adapter.endpoint !== '' ? adapter.endpoint : gateway !== undefined ? `${String(gateway.url).replace(/\/+$/, '')}/v1` : '',
      managementUrl: managementOrigin(),
      port: Number(gateway?.port ?? settings.standalonePort ?? 0) || 0,
      dataDir,
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      channels: adapter.channelsState,
      catalogSyncedAt: adapter.catalogSyncedAt,
      probedAt: adapter.probedAt,
      lastRefreshAt: adapter.lastRefreshAt,
      lastRefreshError: adapter.lastRefreshError,
      counts: {
        raw: adapter.rawById.size,
        curated: adapter.curatedById.size,
        groups,
        lanes,
        chain: (chain.links ?? []).length,
        accounts: accountTotal,
        accountsEnabled: accountEnabled,
      },
      availability,
      cooling,
      accountLimits,
      channelHealth,
      scheduling: {
        intelAt: adapter.accountLimitsAt,
        limitedLinks: adapter.accountLimits.size,
        quarantined: adapter.failureNotes.size,
      },
      chain: {
        policy: chain.policy ?? 'auto',
        configured: chain.configured === true,
        fallback: chain.fallback === true,
        links: chain.links ?? [],
        // 运行时真正会用的顺序（已按账号限流 / 渠道健康 / 优先级重排），
        // 与上面的「配置顺序」分开暴露，避免设置页显示顺序与实际调用顺序不符。
        effective: adapter.effectiveChain(chain.links ?? []),
        total: chain.total ?? (chain.links ?? []).length,
        maxChain: chain.maxChain ?? maxChain,
        sources: chain.sources ?? [],
        warnings: chain.warnings ?? [],
      },
      settings: {
        proxyOnly: adapter.proxy?.proxyOnly !== false,
        chainPolicy: adapter.proxy?.chainPolicy ?? 'auto',
        maxChain: adapter.proxy?.maxChain ?? maxChain,
        showLanes: adapter.proxy?.showLanes === true,
        configuredLinks: (adapter.proxy?.links ?? []).length,
        thinkingDepth: adapter.proxy?.thinkingDepth ?? 0,
        forbidPaidChannels: adapter.proxy?.forbidPaidChannels !== false,
        compactSidebar: adapter.proxy?.compactSidebar !== false,
        smartScheduling: adapter.proxy?.smartScheduling !== false,
        rotateCandidates: adapter.proxy?.rotateCandidates !== false,
        strictPriority: adapter.proxy?.strictPriority !== false,
        autoBalanceAccounts: adapter.proxy?.autoBalanceAccounts !== false,
        // 第一层：模型之间的顺序（模型优先于渠道）。空数组 = 跟随 curator.json / 链序推导。
        modelPriority: Array.isArray(adapter.proxy?.modelPriority) ? adapter.proxy.modelPriority.slice(0, 32) : [],
        showSwitchNotice: adapter.proxy?.showSwitchNotice !== false,
        autoCompact: adapter.proxy?.autoCompact !== false,
        compactRatio: Number(adapter.proxy?.compactRatio) || 0.55,
        contextWindowMode: adapter.proxy?.contextWindowMode ?? 'head',
        // 上报给宿主的窗口：这就是原生压缩与本插件压缩共用的阈值基准。
        // 它必须 ≥ 上一轮真实 prompt，否则对话区的上下文仪表会把分母算小、直接顶到 100%。
        reportedWindow: Number(adapter.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0,
        reportedWindowPrompt: Number(adapter.lastPromptTokens) || 0,
      },
      compact: {
        enabled: adapter.proxy?.autoCompact !== false,
        ratio: Number(adapter.proxy?.compactRatio) || 0.55,
        retainRatio: Number(adapter.proxy?.compactRetainRatio) || 0.2,
        milestone: adapter.proxy?.milestoneCompact !== false,
        milestoneRatio: Number(adapter.proxy?.milestoneRatio) || 0.35,
        milestoneSteps: Number(adapter.proxy?.milestoneSteps) || 6,
        windowMode: adapter.proxy?.contextWindowMode ?? 'head',
        window: compactRuntime.lastWindow,
        totalTokens: compactRuntime.lastTokens,
        count: compactRuntime.count,
        steps: compactRuntime.steps,
        lastAt: compactRuntime.lastAt,
        lastReason: compactRuntime.lastReason,
        lastError: compactRuntime.lastError,
        // 谁在实际负责压缩：ACP（billion-context）接管时原生 compaction 会被整行 disabled，
        // 我们只做展示与提示，不再重复压。
        owner: compactRuntime.owner,
        // 最近一次真实请求的折叠结果：before/after 都按本地门口径估算，不是拍脑袋
        fold: adapter.lastFold ?? null,
        // 上一轮真实 prompt 体量 + 上报窗口是否装得下：用来解释「仪表为什么不是 100%」。
        // 这两个字段必须与 settings.reportedWindow* 同源，否则设置页与诊断读到的分母会不一样。
        promptTokens: Number(adapter.lastPromptTokens) || 0,
        reportedWindow: Number(adapter.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0,
        reportedWindowPrompt: Number(adapter.lastPromptTokens) || 0,
        // 窗口的新鲜度：换过渠道/模型后上报窗口要跟着重算。
        // 缓存值 ≠ 按当前链路重算的值时如实标「已过期」，不再拿旧分母说「装得下」。
        reportedWindowStale: proxyWindowSnapshot.stale,
        reportedWindowAt: proxyWindowSnapshot.updatedAt,
        reportedWindowSource: proxyWindowSnapshot.source,
        // 这一轮真正在用的是哪条候选、它自己的窗口是多少（比上报窗口更贴近这一轮的真实余量）
        activeCandidateId: proxyWindowSnapshot.activeId,
        activeWindow: proxyWindowSnapshot.activeWindow,
        // 本机门的硬墙（ACP 的 1M 窗口留 10% 余量）：折叠目标永远按 min(上报窗口, 硬墙) 算
        wall: adapter.contextGateWall(),
        // 自动折叠真正在用的分母与目标（与 settings.reportedWindow 同口径，lead 档跟领路走）。
        // 这两项与 reportedWindow 分开暴露：窗口是对宿主的承诺，折叠水位是本插件自己的动作。
        foldWindow: foldBudget.window,
        foldBudget: foldBudget.budget,
        foldMode: foldBudget.mode ?? adapter.proxy?.contextWindowMode ?? 'head',
        services: {
          meter: typeof ctx.get === 'function' && ctx.get('tokenMeter') !== undefined,
          compaction: resolveCompaction(ctx.get?.('agents')?.currentInitiator?.()).service !== undefined,
          gate: typeof ctx.get === 'function' && ctx.get('biliBasicCompactionPolicy') !== undefined,
          route: compactRuntime.route,
        },
        // 水位策略（70% 找机会压 / 90% 必须压）：level 是当前所处档位，ratio 是按硬墙算的真实水位
        policy: {
          ...CONTEXT_POLICY_DEFAULTS,
          level: compactRuntime.policyLevel || adapter.foldStats.lastLevel,
          ratio: compactRuntime.policyRatio || adapter.foldStats.lastRatio,
          reason: compactRuntime.lastReason,
        },
        // 折叠账本：真的折叠了几次、其中几次是 90% 强制、累计省下多少 token
        folds: { ...adapter.foldStats },
        // ACP 自己的实时水位（读日志尾部，不碰其进程）
        acp: readAcpCompaction(),
        // 各候选的真实窗口：免费池里同一轮请求可能落到 32k / 128k / 1M 的候选上，
        // 上报给宿主的只有一个数（head 档取链首最小的），所以仪表分母必然小于某些候选的窗口。
        // 把整条链摆出来 + 标出装不下本轮 prompt 的那几条，用户才知道「分母为什么是这个数」。
        candidates: (() => {
          // 摆「运行时序」：那是这一轮真正会按什么顺序试的链。
          // 配置序只是用户写的那条链，两者常常不同（限流/冷却/领路固定都会改顺序），
          // 摆在设置页上的必须是后者，否则「候选表」与真实链路对不上。
          const ids = proxyWindowSnapshot.runtime
          const prompt = proxyWindowSnapshot.prompt
          const rows = ids.map((id, index) => {
            const row = adapter.rawById?.get?.(id)
            const window = Number(row?.contextWindow) || 0
            return {
              index,
              order: index,
              id,
              window,
              windowKnown: window > 0,
              lead: id === adapter.leadLink,
              active: id === proxyWindowSnapshot.activeId,
              // 比不了就是比不了：prompt 或窗口任一未知，fits 给 null，
              // 不拿 false 冒充「装不下」（那会让用户以为该换链了，其实只是还没数据）。
              fits: window > 0 && prompt > 0 ? window >= prompt : null,
              fitsKnown: window > 0 && prompt > 0,
            }
          })
          return {
            prompt,
            promptKnown: prompt > 0,
            headCandidates: Number(adapter.proxy?.compactHeadCandidates) || 4,
            mode: proxyWindowSnapshot.mode,
            // 摆的是哪一条链：运行时序还是配置序（两者不同时要说清楚）
            source: proxyWindowSnapshot.chainSource,
            configured: Array.isArray(adapter.lastProxyLinks) ? [...adapter.lastProxyLinks] : [],
            total: rows.length,
            rows,
          }
        })(),
        // 最近一次手动压缩（按钮 / slash 命令）的真实结论；从没点过就是空，不虚报
        manual: adapter.manualFold,
      },
scheduler: {
        // 领路候选（粘性固定，保住上游前缀缓存）与它的连续失败计数
        lead: adapter.leadLink,
        leadFailures: adapter.leadFailures,
        strikes: adapter.strikes.size,
      },
    }
  }

  /* ── 设置页数据面 ────────────────────────────────────────────────────────
     客户端不再依赖 ctx.remote 的自定义命名空间（DSH 的 api-remotes 能力集
     在构建期固定，第三方插件无法通过 $mount 注入自己的服务），改为：
       1. webServer 同源路由 POST /api/free-model-local —— 设置页实际使用；
       2. typert 方法（保留给宿主内其它插件）。
     两条通道共用同一份 dispatch，返回 {value} 或抛错。 */
  const remoteApi = {
    async status() {
      return dispatch('status')
    },
    async catalog() {
      return dispatch('catalog')
    },
    async accounts(signal) {
      return dispatch('accounts', {}, signal)
    },
    async refreshCatalog(signal) {
      return dispatch('refreshCatalog', {}, signal)
    },
    async testModel(model, signal) {
      return dispatch('testModel', { model }, signal)
    },
    async previewChain(tokens) {
      return dispatch('chainPreview', { tokens: Array.isArray(tokens) ? tokens : [] })
    },
  }

  // typert 必须等依赖就绪再注册：apply 阶段它可能尚未 provide，
  // 旧写法 ctx.get('typert')?.register?.() 会静默跳过且不报错。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['typert'], scope => {
      try {
        scope.provide?.('freeModelLocal', remoteApi)
        scope.get?.('typert')?.register?.({
          package: 'dsh-free-model-local', face: 'host', schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: REMOTE_DESCRIPTORS,
        })
      } catch (error) {
        logger.warn?.(`free-model-local: typert 注册失败（设置页改用同源路由）：${error?.message ?? error}`)
      }
    })
  }

  let stopped = false
  const timers = new Set()
  const every = (ms, body) => {
    const tick = () => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void Promise.resolve()
          .then(body)
          .catch(error => logger.warn?.(`free-model-local: ${error?.message ?? error}`))
          .finally(() => { if (!stopped) tick() })
      }, ms)
      timer.unref?.()
      timers.add(timer)
    }
    tick()
  }
  // 注意：ctx.effect 的回调在注册时立刻执行，清理逻辑必须写在**返回的函数**里。
  // 旧写法把 stopped = true 写在回调本体中，于是插件一启动 stopped 就是 true：
  // every() 的 tick 每轮结束都看到 stopped 并停止排下一轮，所有周期任务（目录刷新、
  // 签到巡检、提前压缩）实际只跑了第一次；开机签到也因为 checkinCatchup 的
  // 「if (stopped) return」直接跳过——用户看到的就是「今天一个分都没签到」。
  ctx.effect(() => () => {
    stopped = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }, 'free-model-local timers')

  /* ── 提前压缩：水位 + 里程碑 ────────────────────────────────────────
   * 原生压缩（dsh-super-code/compaction，pressureBasis=window）只在「上报窗口 × 0.8」
   * 才动手；我们的总代理上报窗口取自链首，本来就已经偏保守，但仍然太靠后 ——
   * 等到 80% 才压，长工具链早就开始降智了。这里在 agent/pre-step（与原生同一时机、
   * 在 turn 内，所以 compactRegion 的 owner 校验能过）先按更早的水位判断一次。
   * 触发条件、切线位置全部走 compact.js 的纯函数，便于单测。
   */
  const compactRuntime = {
    route: '', owner: '', count: 0, lastAt: 0, lastReason: '', lastError: '', lastWindow: 0, lastTokens: 0, steps: 0,
    policyLevel: '', policyRatio: 0 }
  const proxyWindow = () => {
    const row = adapter.curatedById?.get?.(PROXY_ID)
    const window = Number(row?.contextWindow)
    return Number.isFinite(window) && window > 0 ? Math.trunc(window) : 0
  }
  /** 一个 surface 事件对「未闭合工具调用数」的增量（与内核 tool-pairing 同口径）。 */
  const surfaceDelta = (session, seq) => {
    const event = session?.eventAt?.(seq)
    if (event === undefined) return 0
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      return Array.isArray(content) ? content.filter(block => block?.type === 'tool-call').length : 0
    }
    if (event.type === 'tool/result') return -1
    return 0
  }
  /**
   * 当场执行一次原生会话压缩（不排队、不等下一次请求）。
   *
   * 为什么必须自己建事务：这个 profile 里 ACP（billion-context）把 DSH 原生 compaction
   * 与 dsh-command-compact 整行 disabled 了，ctx.get('compaction') 恒为 undefined ——
   * 没有可调用的 compactNow。而 ACP 自己的 /__bili/plugin/compact 只打 markCompactionBoundary，
   * 并不真正替换历史。剩下的唯一"真实"压缩通路是请求级折叠，但它要排到下一次请求发出才
   * 生效 —— 正是用户反对的"click 后要等下一轮"。
   *
   * 所以这里按内核 compaction-basic 的同一套事务在会话 log 上自建一条 surface 替换：
   *   compaction/start → compaction/summary → user/message(replace 覆盖选中范围) → compaction/end
   * 摘要由我们自己的免费链生成（不走 ACP 转发，绕开它那条 422）。落地的 checkpoint 符合 ACP
   * 的 checkpoint 识别规则（PREAMBLE + <compacted-summary> 标签），ACP 下次见到会 rebase 到它，
   * 不会当成未知历史。
   *
   * session.append 是原子且当场校验、当场发布的，所以这只是"执行"，不是"排队"。唯一例外：
   * 会话当前正处于 open turn（agent 正在跑这一轮、你点按钮时还没收尾）时，往 log 里注入替换
   * 会破坏这一轮的 surface —— 内核手动压缩同样拒绝（ManualCompactionError busy）。那种情况
   * 回 error:'busy-open-turn'，由调用方落到请求级排队并如实说明。
   */
  const immediateSurfaceCompact = async ({ agent, ratio = 0.45, links, signal, source = 'manual' }) => {
    const session = agent?.session
    if (session === undefined || session === null) return { ok: false, error: 'no-session' }
    if (typeof session.append !== 'function' || typeof session.requestHeader !== 'function') {
      return { ok: false, error: 'no-session-api' }
    }
    // open turn 检查：从尾部往回扫，先见 turn/end = 无活动轮（安全），先见 turn/start = 还在跑
    let openTurn = null
    try {
      for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt?.(seq)
        if (event === undefined) continue
        if (event.type === 'turn/end') break
        if (event.type === 'turn/start') { openTurn = event.data?.turn ?? true; break }
      }
    } catch { openTurn = null }
    if (openTurn !== null) return { ok: false, error: 'busy-open-turn', openTurn }
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const provider = header?.config?.provider
    if (provider !== 'free-model-local') return { ok: false, error: 'wrong-provider' }
    const surface = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    if (surface.length === 0) return { ok: false, error: 'empty-surface' }
    // 节点顺序只认 session.surface.nodes —— surfaceOp 的 startSeq / endSeq 必须在 surface 里
    // 找得到，而 measure().nodes 是 {seq, tokens} 行对象：既不能当 seq 用，也不能假定顺序一致。
    // 所以 surface 定序，measure 只按 seq 取计价 token。
    const tokensBySeq = new Map()
    const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
    if (meter !== undefined) {
      try {
        const measured = meter.measure(session)
        const rows = Array.isArray(measured?.nodes) ? measured.nodes : []
        for (const row of rows) {
          if (Number.isInteger(row?.seq)) tokensBySeq.set(row.seq, Math.max(0, Number(row?.tokens) || 0))
        }
      } catch { /* 量体失败就按 1 记，只要切线不落在工具配对中间仍安全 */ }
    }
    const nodes = surface.slice()
    const tokens = nodes.map(seq => tokensBySeq.get(seq) ?? 1)
    const window = proxyWindow()
    if (window <= 0) return { ok: false, error: 'no-window' }
    const wall = Math.min(window, adapter.contextGateWall())
    const target = Math.max(24_000, Math.floor(wall * Math.min(0.9, Math.max(0.1, Number(ratio) || 0.45))))
    const retainTokens = Math.floor(target * 0.2)
    const firstEvent = surface.length > 0 ? session.eventAt?.(surface[0]) : undefined
    const systemHead = firstEvent?.type === 'system/message'
    const range = selectRetainedRange({
      nodeSeqs: nodes, nodeTokens: tokens, systemHead,
      deltaOf: seq => surfaceDelta(session, seq),
      retainTokens,
    })
    if (range === null) return { ok: false, error: 'no-range' }
    // 闭合检查：startIndex 之前的切点必须工具配对平衡（对应 selectRetainedRange 的 balance）
    let balanced = true
    try {
      let bal = 0
      for (let j = 0; j < range.startIndex; j += 1) bal += surfaceDelta(session, nodes[j])
      balanced = bal === 0
    } catch { balanced = true }
    if (!balanced) return { ok: false, error: 'unbalanced-start' }
    const transcript = []
    for (const seq of nodes.slice(range.startIndex, range.endIndex + 1)) {
      const event = session.eventAt?.(seq)
      const message = event === undefined ? null : (typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data)
      if (message !== null && message !== undefined) transcript.push(message)
    }
    const linkList = (Array.isArray(links) && links.length > 0) ? links : Array.isArray(adapter.lastProxyLinks) ? adapter.lastProxyLinks : []
    const resolvedLinks = linkList.length > 0 ? linkList : (() => {
      try { return chainFor(header?.config?.model ?? PROXY_ID, adapter.curatedById, adapter.cooldowns, adapter.channels).filter(id => id !== PROXY_ID) } catch { return [] }
    })()
    let summary = ''
    try { summary = await adapter.foldSummary(resolvedLinks, renderFoldTranscript(transcript), signal) } catch { summary = '' }
    const preamble = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'
    let body
    if (summary !== '') {
      body = preamble + '\n\n<compacted-summary>\n' + summary + '\n</compacted-summary>'
    } else {
      const outline = transcript.slice(0, 40).map(message => {
        const raw = message?.content
        const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).join(' ') : ''
        return '- ' + String(message?.role ?? '?') + '：' + text.replace(/\s+/g, ' ').slice(0, 100)
      }).join('\n')
      body = preamble + '\n\n<compacted-summary>\n（较早的 ' + String(range.endIndex - range.startIndex + 1) + ' 条历史已被压缩：摘要模型不可用，以下是逐条开头。）\n' + outline + '\n</compacted-summary>'
    }
    // user/message 的 data 本身就是一条完整 message：内核 assertMessageEventShape 会检查
    // 非空 id、role 与 source.kind（data/_x_..._dsh-session_lib_index.js:1195-1207），
    // 少了 id/source 真实 session.append 直接抛「lacks an identified message」。
    // source 用内核同款 compact-checkpoint 标记，ACP 靠它认出这是压缩检查点并 rebase。
    const compactionId = 'fml-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    // 形状必须与内核 createUserMessage + compactCheckpointSource 完全一致：
    // assertMessageEventShape（session lib:1195-1207）要求 user/message 的 data 本身就是一条
    // 完整 message —— 非空 id、role 'user'、source 是 {kind:string} 对象、content 是数组。
    // ACP 又靠 source.kind === 'compact-checkpoint' 认这是压缩检查点并 rebase，少一样都不行。
    const checkpoint = {
      id: 'msg-' + randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'compact-checkpoint', compactionId },
    }
    const lifecycle = { compactionId }
    const shadowedSeqs = nodes.slice(range.startIndex, range.endIndex + 1)
    const startEvent = session.append('compaction/start', lifecycle)
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary,
      shadowedRange: { start: range.start, end: range.end },
      shadowedSeqs,
      shadowedTokenCount: range.compactedTokens,
      provider: 'free-model-local',
      model: 'manual',
    })
    session.append('user/message', checkpoint, {
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    })
    const endEvent = session.append('compaction/end', lifecycle)
    const folded = range.endIndex - range.startIndex + 1
    adapter.foldStats.folds += 1
    adapter.foldStats.forced += 1
    adapter.foldStats.savedTokens += Math.max(0, range.compactedTokens)
    adapter.foldStats.lastLevel = 'forced'
    adapter.foldStats.lastRatio = Number((Number(ratio) || 0.45).toFixed(4))
    adapter.foldStats.lastReason = 'manual'
    const note = (summary !== '' ? '摘要模型' : '兜底提纲') + '已当场折叠 ' + String(folded) + ' 条历史（' + String(range.compactedTokens) + ' token）压成一条 checkpoint，写入会话 log（ACP 会 rebase 到它）'
    const replacementEnd = session.surface?.replaceGeneration ?? 0
    adapter.manualFold = { at: Date.now(), before: range.compactedTokens, after: range.retainedTokens, note }
    adapter.lastFold = { triggered: true, before: range.compactedTokens, after: range.retainedTokens, dropped: folded, droppedTokens: range.compactedTokens, summarized: summary !== '', level: 'forced', ratio: Number((Number(ratio) || 0.45).toFixed(4)), policyReason: 'manual', at: Date.now() }
    adapter.touch()
    logger.warn?.('free-model-local: 当场压缩（' + source + '）' + note)
    return {
      ok: true, folded, droppedTokens: range.compactedTokens, retainedTokens: range.retainedTokens,
      startSeq: startEvent.seq, endSeq: endEvent.seq, replaceGeneration: replacementEnd, note,
    }
  }
  /** 返回 null（无需压缩）或一条压缩结果说明。永不抛错：压缩失败不能把这一轮对话打断。 */
  /**
   * 解析 compaction 服务。
   *
   * profile 里 compaction 这一组声明了 `isolate: { compaction: true }`，组内插件（含
   * dsh-super-code/compaction）注册的服务只在该隔离作用域可见 —— 插件在根上下文直接
   * ctx.get('compaction') 只会拿到 undefined（实测 status 里 services.compaction === false）。
   * 所以按「根 → agent 预设作用域 → agent 自己的 ctx」逐级尝试，谁给实例就用谁。
   */
  const resolveCompaction = agent => {
    const attempts = [
      ['ctx', () => (typeof ctx.get === 'function' ? ctx.get('compaction') : undefined)],
      ['agentPresets', () => (typeof ctx.get === 'function' ? ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction') : undefined)],
      ['agent.ctx', () => agent?.ctx?.get?.('compaction')],
      ['agent.scope', () => agent?.scope?.ctx?.get?.('compaction')],
    ]
    for (const [route, read] of attempts) {
      try {
        const service = read()
        if (service !== undefined && service !== null && typeof service.compactRegion === 'function') {
          return { service, route }
        }
      } catch { /* 这条路走不通就换下一条 */ }
    }
    return { service: undefined, route: '' }
  }

  /**
   * 读 billion-context（ACP）的实时压缩水位。
   *
   * 这个 profile 里 DSH 原生 compaction 被 ACP 的 gate（bili-compaction-gate）整行
   * disabled 了 —— 两套压缩同时跑会互相拆台，所以 ACP 接管后就把原生的关掉。
   * 于是「快到上限前先压」实际由 ACP 负责；它把每次水位判断写进
   * ~/.local/state/billion-context/bili.log 的 `nudge idle: usage=..% (used/window)` 行。
   * 这里只读日志尾部（最多 256KB），不碰 ACP 进程、不发网络请求、不写任何状态。
   */
  const readAcpCompaction = () => {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    if (home === '') return { detected: false }
    const logPath = path.join(home, '.local', 'state', 'billion-context', 'bili.log')
    let tail = ''
    try {
      const stat = fs.statSync(logPath)
      const bytes = Math.min(stat.size, 256 * 1024)
      const handle = fs.openSync(logPath, 'r')
      const buffer = Buffer.alloc(bytes)
      fs.readSync(handle, buffer, 0, bytes, stat.size - bytes)
      fs.closeSync(handle)
      tail = buffer.toString('utf8')
    } catch { return { detected: false } }
    const lines = tail.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const match = /nudge idle: usage=(\d+)% \((\d+)\/(\d+)\)/.exec(lines[index])
      if (match === null) continue
      const atMatch = /^(\d{4}-\d\d-\d\dT[\d:.]+)/.exec(lines[index])
      return {
        detected: true,
        usagePct: Number(match[1]),
        usedTokens: Number(match[2]),
        windowTokens: Number(match[3]),
        at: atMatch === null ? '' : atMatch[1],
      }
    }
    return { detected: true, usagePct: 0, usedTokens: 0, windowTokens: 0, at: '' }
  }
  const maybeCompact = async (agent, signal) => {
    const configView = normalizeCompactConfig({
      autoCompact: adapter.proxy?.autoCompact !== false,
      compactRatio: adapter.proxy?.compactRatio,
      compactRetainRatio: adapter.proxy?.compactRetainRatio,
      milestoneCompact: adapter.proxy?.milestoneCompact !== false,
      milestoneRatio: adapter.proxy?.milestoneRatio,
      milestoneSteps: adapter.proxy?.milestoneSteps,
      contextWindowMode: adapter.proxy?.contextWindowMode,
    })
    if (!configView.autoCompact) return null
    const session = agent?.session
    if (session === undefined) return null
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const provider = header?.config?.provider
    // 只压「走我们这条免费链」的会话：别的 provider 自己的窗口它自己清楚，别替它做主
    if (provider !== 'free-model-local') return null
    const window = proxyWindow()
    if (window <= 0) return null
    const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
    if (meter === undefined) return null
    // 压缩归属：挂了 billion-context（ACP）时它会 gate 掉 DSH 原生 compaction，
    // 由它自己按自己的水位压 —— 这时我们不做第二次，避免两套压缩互相拆台。
    const acpGate = typeof ctx.get === 'function' && ctx.get('biliBasicCompactionPolicy') !== undefined
    if (acpGate) {
      compactRuntime.route = 'acp'
      compactRuntime.owner = 'billion-context'
      // ACP 在场时我们不做第二次压缩（避免两套压缩互相拆台），但**必须仍然量体**：
      // ACP 只在自己的 llm/stream 归属成功时才压缩，归属失败时请求走 DIRECT、无人压缩，
      // 上下文就会一路涨到它自己的 1M 本地门（实测 4.19M 会话就是这么来的）。
      // 量到的数字给设置页看，也让「请求级折叠」能在适配器侧提前介入。
      try {
        const measured = meter.measure(session)
        const total = Number(measured?.totalTokens) || 0
        compactRuntime.lastWindow = window
        compactRuntime.lastTokens = total
        adapter.compactTokens = total
        adapter.compactWindow = window
        // 同一套 70/90 水位：ACP 在场也要盯，因为 ACP 只压缩「归属成功」的请求，
        // 归属失败时请求走 DIRECT、无人压缩，只能靠适配器侧的请求级折叠兜住。
        const wall = Math.min(window, adapter.contextGateWall())
        const policy = decideContextPolicy({ totalTokens: total, window, wall, hasRange: true })
        compactRuntime.policyLevel = policy.level
        compactRuntime.policyRatio = Number(policy.ratio.toFixed(4))
        adapter.foldStats.lastLevel = policy.level
        adapter.foldStats.lastRatio = compactRuntime.policyRatio
        adapter.foldStats.lastReason = policy.reason
        if (policy.level === 'forced') {
          compactRuntime.lastReason = 'acp-gate-90'
          logger.warn?.(`free-model-local: 上下文 ${total} token 已到 ${Math.round(policy.ratio * 100)}% 水位（硬墙 ${wall}）—— 下一次请求发出去之前会强制折叠`)
        } else if (policy.level === 'opportunistic') {
          compactRuntime.lastReason = 'acp-gate-70'
          logger.info?.(`free-model-local: 上下文 ${total} token 到 ${Math.round(policy.ratio * 100)}%，已进入「找机会压」档（ACP 归属成功时它压，失败时请求级折叠接手）`)
        } else {
          compactRuntime.lastReason = 'acp-gate-ok'
        }
      } catch { /* 量体失败不影响对话 */ }
      return null
    }
    const resolved = resolveCompaction(agent)
    const compaction = resolved.service
    compactRuntime.route = resolved.route
    compactRuntime.owner = compaction === undefined ? '' : 'dsh'
    if (compaction === undefined) return null
    let measurement
    try { measurement = meter.measure(session) } catch { return null }
    const totalTokens = Number(measurement?.totalTokens) || 0
    compactRuntime.steps += 1
    // 同一套 70/90 水位先判一次：90% 是硬门槛，必须越过冷却与里程碑直接压；
    // 70% 起交给 decideCompaction 的机会档（仍受 90 秒冷却保护，不重复摘要同一段历史）。
    const nativePolicy = decideContextPolicy({
      totalTokens, window, wall: Math.min(window, adapter.contextGateWall()),
      lastFoldAt: compactRuntime.lastAt, hasRange: true,
    })
    compactRuntime.policyLevel = nativePolicy.level
    compactRuntime.policyRatio = Number(nativePolicy.ratio.toFixed(4))
    adapter.foldStats.lastLevel = nativePolicy.level
    adapter.foldStats.lastRatio = compactRuntime.policyRatio
    adapter.foldStats.lastReason = nativePolicy.reason
    let decision = decideCompaction({
      totalTokens, window, config: configView,
      lastCompactAt: compactRuntime.lastAt, stepsSinceCompact: compactRuntime.steps,
    })
    if (nativePolicy.level === 'forced') decision = { fire: true, reason: 'forced-watermark', threshold: Math.floor(window * CONTEXT_POLICY_DEFAULTS.forced) }
    compactRuntime.lastWindow = window
    compactRuntime.lastTokens = totalTokens
    if (!decision.fire) {
      compactRuntime.lastReason = nativePolicy.reason
      return null
    }
    const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : []
    if (nodes.length === 0) return null
    const seqs = nodes.map(node => node.seq)
    const tokens = nodes.map(node => Number(node.tokens) || 0)
    const surface = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
    const firstEvent = surface.length > 0 ? session.eventAt?.(surface[0]) : undefined
    const systemHead = firstEvent?.type === 'system/message'
    const range = selectRetainedRange({
      nodeSeqs: seqs, nodeTokens: tokens, systemHead,
      deltaOf: seq => surfaceDelta(session, seq),
      retainTokens: Math.floor(window * configView.compactRetainRatio),
    })
    if (range === null) return null
    try {
      await compaction.compactRegion(range.start, range.end, agent, signal)
    } catch (error) {
      compactRuntime.lastError = String(error?.message ?? error).slice(0, 300)
      adapter.compactLastError = compactRuntime.lastError
      logger.warn?.(`free-model-local: 提前压缩失败（${compactRuntime.lastError}），这一轮照常继续`)
      return null
    }
    compactRuntime.count += 1
    compactRuntime.lastAt = Date.now()
    compactRuntime.lastReason = decision.reason
    compactRuntime.lastError = ''
    compactRuntime.steps = 0
    adapter.compactCnt = compactRuntime.count
    adapter.compactLastAt = compactRuntime.lastAt
    adapter.compactSteps = 0
    adapter.compactLastError = ''
    logger.info?.(`free-model-local: 已提前压缩（${decision.reason}，窗口 ${window}，压缩 ${range.compactedTokens} token 历史，保留 ${range.retainedTokens}）`)
    return { reason: decision.reason, window, range }
  }
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      try { await maybeCompact(payload?.agent, payload?.signal) } catch (error) {
        logger.debug?.(`free-model-local: 压缩检查跳过（${error?.message ?? error}）`)
      }
      return typeof next === 'function' ? next() : undefined
    })
  }

const notify = () => {
    try { registration?.replace?.(['free-model-local']) } catch { /* 路由未变时内核可拒绝重声明 */ }
    ctx.llm?.emitAdaptersUpdated?.()
    ctx.emit?.('llm/adapters-updated')
  }

  /**
   * 设置页热更新：宿主对「只改了 volatile 字段」的变更不重建 fiber、也不重跑 apply，
   * 只把新值写进已在运行的那份配置引用并发 loader/volatile-update。不接这个事件的话，
   * 设置页改 maxChain / contextWindowMode 会一直显示旧值（必须重启宿主才生效）。
   * 这里重算投影并重装总代理行；dataDir / port / channelPriority 是启动期量，不在这里重算。
   */
  if (typeof ctx.on === 'function') {
    ctx.on('loader/volatile-update', () => {
      try {
        Object.assign(adapter.proxy, proxyConfigFrom(config))
        adapter.installProxyRow()
        notify()
      } catch (error) {
        logger.warn?.(`free-model-local: 配置热更新失败（${error?.message ?? error}）`)
      }
    })
  }

  let lastStarveHealAt = 0
  /**
   * 智能调度情报：把「账号池的限流窗口 + 各渠道余额」喂给适配器。
   *
   * 为什么必须做这一步：服务端本来就有账号级 `modelRateLimits`（例如 trae 三个账号的
   * `kimi-k3.1-pro` 各自封到某个时刻），但插件侧的候选链只看自己的本地冷却 ——
   * 于是链路会把请求反复送到一个**已经明确没额度**的模型上，每次白等 25 秒才换路，
   * 观感就是「免费额度没用上、还特别慢」。
   *
   * 这里只读不写：余额失败（如 lobsterai 的某个账号余额接口 500）如实保留 error，
   * 不用 0 冒充，也不因为查不到就惩罚整条渠道。
   */
  let lastIntelAt = 0
  const refreshSchedulingIntel = async (signal, { force = false } = {}) => {
    if (force === false && Date.now() - lastIntelAt < 4 * 60_000) return adapter.accountLimitsAt
    lastIntelAt = Date.now()
    let snapshot
    try {
      snapshot = await accountsView(signal)
    } catch (error) {
      logger.debug?.(`free-model-local: 账号快照读取失败（${error?.message ?? error}），沿用上一份调度情报`)
      return adapter.accountLimitsAt
    }
    let credits
    try {
      // force=false：走服务端的缓存徽标，不为了调度每 5 分钟去打一遍上游余额接口
      credits = await creditsView(signal, { force })
    } catch { credits = undefined }
    adapter.applyAccountSnapshot(snapshot, credits)
    const limited = adapter.accountLimits.size
    if (limited > 0) logger.debug?.(`free-model-local: 已载入 ${limited} 条账号级限流窗口，候选链会绕开它们`)
    return adapter.accountLimitsAt
  }

  /**
   * 把「谁还有额度」翻译成账号顺序 —— 让额度**轮流**用得上，同时守住前缀缓存。
   *
   * 服务端选号（`AccountPool.getAvailableAccount`）是**严格按手动顺序取第一个可用账号**，
   * 它自己会跳过额度见底/限流的账号，所以「前面的账号用到见底，后面的账号顶上」
   * 本来就是服务端行为；插件要保证的是**顶上来的是有额度的那个**，而不是把顺序
   * 每轮洗一遍。
   *
   * 早先的实现是「按今日用量平摊」（谁用得少谁排第一）。它把消耗摊开了，但**每轮
   * 都换账号 = 每轮都换上游凭据**，上游前缀缓存随之归零：长会话一次几万 token 要
   * 重新编码，省下来的免费额度还不一定够烧掉的缓存。用户明确要的是「额度轮流，
   * 为了保证缓存命中」——所以现在：
   *   - 领号账号只要还有余额就钉在首位，一直用它（缓存保持热）；
   *   - 它见底后，顶上来的按**余额降序**选，让下一个账号一次吃到见底，换号次数最少；
   *   - usedToday 只做同档平手的次要 tie-break。
   *
   * 三条保守边界：
   * - **余额查不到的账号不当作 0**（与智能调度同一原则）：排在"已知有额度"之后、
   *   "已知为 0"之前，宁可去试也不因为一次查询失败就把账号打入冷宫；
   * - 只重排**启用账号 ≥ 2** 的渠道，单账号渠道无意义；
   * - 顺序没变就不调 RPC（避免每分钟白打一次管理面）。
   */
  let lastBalanceAt = 0
  const balanceAccounts = async (signal, { force = false, dryRun = false } = {}) => {
    if (adapter.proxy?.autoBalanceAccounts === false) {
      return { changed: [], note: '自动轮换已关闭', dryRun }
    }
    if (force === false && Date.now() - lastBalanceAt < 10 * 60_000) {
      return { changed: [], note: '刚轮换过，10 分钟内不重复', dryRun }
    }
    lastBalanceAt = Date.now()
    let snapshot
    try {
      snapshot = await accountsView(signal)
    } catch (error) {
      return { changed: [], note: `账号快照读取失败：${error?.message ?? error}`, dryRun }
    }
    let credits
    try { credits = await creditsView(signal, { force: false }) } catch { credits = undefined }
    // 今天每个账号用了多少 —— 只在「同档余额打平」时做次要 tie-break，不再主导换号
    const usedLedger = await readUsedToday(signal)
    const usedToday = new Map([...usedLedger].map(([id, item]) => [id, item.inputTokens]))
    const creditOf = new Map()
    for (const provider of Array.isArray(credits?.providers) ? credits.providers : []) {
      if (provider?.error) continue
      for (const account of Array.isArray(provider?.accounts) ? provider.accounts : []) {
        if (typeof account?.error === 'string' && account.error !== '') continue
        const id = String(account?.id ?? '')
        if (id !== '') creditOf.set(id, Number(account?.total) || 0)
      }
    }
    const changed = []
    const skipped = []
    for (const provider of Array.isArray(snapshot?.providers) ? snapshot.providers : []) {
      const accounts = Array.isArray(provider?.accounts) ? provider.accounts : []
      const enabled = accounts.filter(account => account?.enabled !== false && typeof account?.id === 'string')
      if (enabled.length < 2) continue
      const current = enabled.map(account => account.id)
      // 排序规则本身是纯函数（planAccountOrder）：领号有额度就不动它（缓存热），
      // 领号见底了才按余额降序把下一个顶上——额度轮流，而不是每轮按用量洗牌。
      const desired = planAccountOrder(current, { creditOf, usedToday })
      if (desired.every((id, index) => id === current[index])) continue
      if (dryRun) { changed.push({ provider: provider.id, from: current, to: desired, applied: false }); continue }
      try {
        await rpc('account.reorder', { provider: provider.id, orderedIds: desired }, signal, 20_000)
        changed.push({ provider: provider.id, from: current, to: desired, applied: true })
        logger.info?.(`free-model-local: ${provider.id} 账号顺序已按额度轮流调整为 ${desired.join(', ')}`)
      } catch (error) {
        skipped.push({ provider: provider.id, reason: String(error?.message ?? error) })
      }
    }
    const note = changed.length === 0
      ? (skipped.length > 0 ? `有 ${skipped.length} 个渠道无法重排` : '各渠道账号顺序已经是最优，无需调整')
      : `${changed.length} 个渠道账号顺序已按额度轮流调整（前面的账号见底才换，保住前缀缓存）`
    return { changed, skipped, note, dryRun, usedToday: usedToday.size, credited: creditOf.size }
  }

  const refreshAndNotify = async () => {
    const settings = readServiceFile(dataDir)
    const port = Number.isInteger(settings.standalonePort) && settings.standalonePort > 0 ? settings.standalonePort : 18900
    const key = typeof settings.forwardKey === 'string' ? settings.forwardKey : ''
    if (adapter.endpoint === '' && key.length >= 8) adapter.setGateway(`http://127.0.0.1:${port}/v1`, key)
    await adapter.refresh()
    // 目录就位后再拉一次调度情报（账号级限流 + 余额），候选排序要用它
    await refreshSchedulingIntel(undefined, { force: false }).catch(() => {})
    // 顺带把同渠道多账号的额度轮流规则对一遍（10 分钟一次，顺序没变就不写盘）
    await balanceAccounts(undefined, { force: false }).catch(() => {})
    notify()
    // 目录塌陷自愈：服务侧的渠道目录会偶发「只报核心行 + 少量渠道行」（cline 461 → 3），
    // 此时 data/chain.json 里大批 id 匹配不上、候选链瞬间缩短。发现这种"链被饿了"的情况，
    // 主动打一次管理面模型刷新让服务重扫渠道目录，再重拉一次（每分钟最多一次，避免打转）。
    const missing = adapter.chainFileMissing?.() ?? []
    if (missing.length > 0 && adapter.endpoint !== '' && Date.now() - lastStarveHealAt > 60_000) {
      lastStarveHealAt = Date.now()
      logger.warn?.(`free-model-local: 目录里缺 ${missing.length} 个链路模型，主动让服务重扫渠道目录`)
      try {
        await managementCall('/api/management/models/refresh', {
          method: 'POST', body: { probe: false }, signal: AbortSignal.timeout(45_000), timeoutMs: 45_000,
        })
        await adapter.refresh()
        notify()
      } catch (error) {
        logger.warn?.(`free-model-local: 目录自愈失败：${error?.message ?? error}`)
      }
    }
    logger.debug?.(`free-model-local: 目录已刷新（原始 ${adapter.rawById.size} / 整理 ${adapter.curatedById.size}）`)
  }

  /* ── 活跃模型 / 任务暂存队列 ──────────────────────────────────────── */
  const activeModelFile = path.join(dataDir, 'active-model.json')
  const readActiveModelFile = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(activeModelFile, 'utf8'))
      if (raw === null || typeof raw !== 'object') return null
      return {
        id: String(raw.id ?? ''), channel: String(raw.channel ?? ''), name: String(raw.name ?? ''),
        since: Number(raw.since) || 0, updatedAt: Number(raw.updatedAt) || 0,
        status: 'idle',
        history: Array.isArray(raw.history) ? raw.history.slice(0, 8) : [],
      }
    } catch { return null }
  }
  const persisted = readActiveModelFile()
  const activeModel = persisted ?? { id: '', channel: '', name: '', since: 0, updatedAt: 0, status: 'idle', history: [] }
  /** 状态变化才落盘（不是每帧都写），刷新插件后胶囊仍能显示上一次真实调用。 */
  const saveActiveModel = () => {
    try { fs.writeFileSync(activeModelFile, JSON.stringify({ ...activeModel, status: activeModel.status }, null, 2), 'utf8') } catch { /* 展示用，写失败不影响调度 */ }
  }

  /** 记录一次真实调用（渠道/模型/时间 + 最近 8 次切换），供客户端常驻显示。 */
  const noteActive = link => {
    const raw = String(link ?? '')
    const cut = raw.indexOf('/')
    const channel = cut === -1 ? raw : raw.slice(0, cut)
    const name = cut === -1 ? raw : raw.slice(cut + 1)
    if (activeModel.id === raw) { activeModel.status = 'trying'; activeModel.since = Date.now(); activeModel.updatedAt = Date.now(); saveActiveModel(); return }
    const entry = { id: raw, channel, name, at: Date.now() }
    activeModel.id = raw
    activeModel.channel = channel
    activeModel.name = name
    activeModel.since = Date.now()
    activeModel.updatedAt = Date.now()
    activeModel.status = 'trying'
    activeModel.history.unshift(entry)
    if (activeModel.history.length > 8) activeModel.history.length = 8
    saveActiveModel()
  }
  /** 该候选真的开始吐字了（会显示成「生成中」），区别于只是发起尝试。 */
  const noteWorking = link => {
    const raw = String(link ?? '')
    if (activeModel.id !== raw) noteActive(raw)
    activeModel.status = 'working'
    activeModel.since = Date.now()
    saveActiveModel()
    activeModel.updatedAt = Date.now()
  }
  /** 每次真的收到上游内容都打一次心跳：客户端据此判断「还在工作」，而不是挂着一个陈旧的尝试。 */
  const noteTick = () => { activeModel.updatedAt = Date.now() }
  adapter.onActive = noteActive
  /** 本轮结束：状态回到待命，胶囊随之隐藏。 */
  const noteIdle = () => { activeModel.status = 'idle'; saveActiveModel() }
  adapter.onWorking = noteWorking
  adapter.onIdle = noteIdle
  adapter.onTick = noteTick

  /* ── 同源数据路由 + 每日签到守护 ──────────────────────────────────────── */

  /** 读取服务端自动签到状态（<home>/channel-pack/auto-checkin.json 的投影）。 */
  /**
   * 逐渠道、逐账号地真正调用一次 `credits.claimAll`，并把「领取结果」和「余额真的涨了多少」
   * 一起量出来。自动签到与手动「立即签到」共用这一条路径——服务端自己的 autoCheckin 会漏渠道
   * （实测 2026-11-07 service 报 qodercn「2 个未开启」，直接对 qodercn claimAll 却给
   * qodercn-4e1619ab 领到了 +100），所以不能只信它。
   */
  /**
   * 签到到账后解封印：把「余额 / 积分不足」的渠道级封印立刻清掉。
   *
   * 用户实测的坑（原话大意）：第一天第一个渠道烧干，被按 45 分钟封印排到后面；
   * 第二天签到又有积分了，可候选链依旧从后面的渠道起手 —— 因为封印窗口是「上游的账」，
   * 没人告诉它账已经补上了。签到就是那个「账被补上」的权威信号，所以这里当场解开：
   *   - 渠道级封印（余额 / 积分不足）全清（only 指定时只清这个渠道）；
   *   - 模型级封印**不清**：那是「账号在这个模型上的配额窗口」，签到加积分不代表窗口重开，
   *     清了只会让下一轮再白撞一次 25 秒；
   *   - 余额情报标记过期（accountLimitsAt = 0）：渠道健康度里「余额为 0」的结论立刻作废，
   *     skipReason 会退回「宁可试」，等下一次 refreshSchedulingIntel 用新余额重算。
   */
  const unsealAfterCheckin = ({ only = '' } = {}) => {
    const before = adapter.channelQuotaGates.size
    let cleared = 0
    if (only === '') {
      cleared = before
      adapter.channelQuotaGates.clear()
    } else {
      for (const channel of [...adapter.channelQuotaGates.keys()]) {
        if (channel !== only) continue
        adapter.channelQuotaGates.delete(channel)
        cleared += 1
      }
    }
    if (cleared > 0) {
      adapter.accountLimitsAt = 0
      adapter.touch()
      logger.info?.(`free-model-local: 签到已到账，解除 ${cleared} 条渠道额度封印（下一轮回到最靠前的渠道）`)
    }
    return { cleared }
  }

  const claimAllChannels = async (signal, { only = '', skipDone = null } = {}) => {
    const snapshot = await accountsView(signal)
    // 签到前后各量一次真实余额：claimAll 的返回值对「今天已领过」是幂等的（重复调用照样
    // 报 claimed），只有余额真的涨了才算签到成功；量不到就明说量不到，不拿 claimed 顶替积分。
    // 余额快照。scope 为空 = 全渠道；补漏趟只重打几个渠道时按那几个量，
    // 一次 usage.badge = 一次上游请求，全量扫 10 条纯属白烧。
    const creditsOf = async scope => {
      try {
        // 明确传了空数组 = 这一趟一个渠道都不打，没什么可对账的（返回空表，
        // 别让「量不到」和「不需要量」混成一次全量上游扫描）；没传才回退全渠道。
        if (Array.isArray(scope) && scope.length === 0) return new Map()
        const ids = Array.isArray(scope) ? scope : providerIds()
        const views = await Promise.all(ids.map(id => creditsView(signal, { force: true, only: id })))
        const view = { providers: views.map(v => v.providers?.[0]).filter(Boolean) }
        const map = new Map()
        for (const provider of view.providers ?? []) {
          if (typeof provider?.error === 'string' && provider.error !== '') continue
          for (const account of provider.accounts ?? []) {
            if (typeof account?.id === 'string' && account.id !== '') map.set(account.id, Number(account.total) || 0)
          }
        }
        return map
      } catch {
        return null
      }
    }
    // 本趟真正要打的渠道（跳过今日已收工的）——余额对账只量这几个
    const liveCountOf = provider => (Array.isArray(provider?.accounts) ? provider.accounts : [])
      .filter(account => account.enabled !== false).length
    // 今日已收工且无需重打 → 返回它的记账（跳过）；否则 null（这一趟真打）
    const settledCarry = provider => {
      if (skipDone === null) return null
      const prior = skipDone.settled?.[provider?.id]
      if (prior === undefined) return null
      return checkinChannelNeedsRetry(prior, liveCountOf(provider)) ? null : prior
    }
    const scopeIds = snapshot.providers
      .filter(provider => Array.isArray(provider.accounts) && provider.accounts.length > 0)
      .filter(provider => only === '' || provider.id === only)
      .filter(provider => settledCarry(provider) === null)
      .map(provider => provider.id)
    const creditScope = only !== '' ? [only] : scopeIds
    const beforeCredits = await creditsOf(creditScope)
    const channels = []
    const accounts = []
    const counts = { claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0, unsupported: 0 }
    let credits = 0
    const asked = new Set()
    // 本趟没有重新问、但今天更早一趟已有结论的渠道（见下面的 skipDone 分支）
    const carried = []
    const carriedDay = []
    // 这次到底「问过谁」：签到是否收工不能只看「有没有失败」，得看每个有账号的渠道
    // 是不是都真的被问过一遍。服务刚起来时 accountsView 可能还没读到账号，
    // 那种空跑会被记成「今天已完成」——一整天的分就全丢了（用户实测过的坑）。
    // 预期名单 = 有启用账号的渠道 + **读账号就失败了的渠道**。
    // 后者必须算进来：account.list 一失败，accounts 就是空数组，若据此把它排除，
    // 这一趟「没问它」也不会进 missed，判据会误报收工——正是要修的那类静默漏签。
    const expected = snapshot.providers
      .filter(provider => (Array.isArray(provider.accounts) && provider.accounts.some(account => account.enabled !== false))
        || (typeof provider.error === 'string' && provider.error !== ''))
      .map(provider => provider.id)
      .filter(id => only === '' || id === only)
    for (const provider of snapshot.providers) {
      if (!Array.isArray(provider.accounts) || provider.accounts.length === 0) continue
      // 登录成功后只补签到「刚接入的这个渠道」：把 10 个渠道全打一遍要几十秒，
      // 而用户此刻关心的只有「刚登的这个账号今天的分领到了没有」。
      if (only !== '' && provider.id !== only) continue
      // 今日已收工的渠道不再重打（skipDone 由补漏巡检传入）：一个过期凭据拖着 10 个
      // 渠道每 30 分钟全量扫一遍是纯烧额度。判定见上面的 settledCarry（新接入账号、
      // 上一趟只报「无签到接口」的都算还没结论，照常重打）。
      // 跳过时把旧的收工记账并入本趟结果，coverage 才不会把它误报成「漏问」。
      const prior = settledCarry(provider)
      if (prior !== null) {
        carried.push(provider.id)
        // 只记账不并进 counts：counts/headline 是「本次这一趟」的口径（UI 写「本次领取」），
        // 把上午的 6 个「已领」重新加一遍会谎报成本次成果。逐渠道行仍然保留，
        // 界面上 10 个渠道今天的结论都还在。
        channels.push({ provider: provider.id, text: prior.text, carriedOver: true,
          claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0,
          unsupported: prior.noInterface ? prior.unsupported : 0, accounts: prior.accounts })
        carriedDay.push({ provider: provider.id, ...prior })
        continue
      }
      const liveCount = provider.accounts.filter(account => account.enabled !== false).length
      asked.add(provider.id)
      const row = { claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0, unsupported: 0, accounts: liveCount }
      try {
        const value = await rpc('credits.claimAll', { provider: provider.id }, signal, 120_000)
        const summary = value && typeof value.summary === 'object' ? value.summary : null
        const results = Array.isArray(value?.results) ? value.results : []
        // 服务端 summary.claimed 是「领取成功的账号个数」，真积分在 summary.totalCredit
        // （旧代码把账号数当积分相加，导致界面显示「领取 1 个账号（+1 积分）」的假数字）。
        if (summary !== null) {
          const summaryCredit = Number(summary.totalCredit)
          if (Number.isFinite(summaryCredit) && summaryCredit > 0) credits += summaryCredit
          else if (typeof summary.totalByUnit === 'object' && summary.totalByUnit !== null) {
            credits += Number(summary.totalByUnit.credit) || 0
          }
        }
        if (results.length === 0 && summary === null) {
          row.unsupported += 1
          accounts.push({ provider: provider.id, accountId: '', nickname: '', kind: 'unsupported', message: '该渠道没有签到接口' })
        }
        for (const item of results) {
          const outcome = item?.outcome ?? {}
          const kind = String(outcome.kind ?? '')
          const message = String(outcome.message ?? '')
          accounts.push({ provider: provider.id, accountId: String(item?.accountId ?? ''), nickname: String(item?.nickname ?? ''), kind, message })
          if (kind === 'claimed') row.claimed += 1
          else if (kind === 'already-claimed') row.alreadyClaimed += 1
          else if (kind === 'inactive') row.inactive += 1
          else if (kind === 'unsupported' || /不支持|无签到接口/.test(message)) row.unsupported += 1
          else row.failed += 1
        }
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        const unsupported = /unsupported|not support|不支持|无签到/i.test(message)
        if (unsupported) row.unsupported += 1
        else row.failed += 1
        accounts.push({ provider: provider.id, accountId: '', nickname: '', kind: unsupported ? 'unsupported' : 'failed', message: message.slice(0, 160) })
      }
      // 逐渠道结论并进全局计数。row 上还挂着 accounts（启用账号数，收工记账用），
      // 不能用 Object.keys(row) 遍历：counts 没有这个键，undefined + n 会写出 NaN。
      for (const key of ['claimed', 'alreadyClaimed', 'inactive', 'failed', 'unsupported']) counts[key] += row[key]
      const parts = []
      if (row.claimed > 0) parts.push(`领取 ${row.claimed} 个`)
      if (row.alreadyClaimed > 0) parts.push(`今日已领 ${row.alreadyClaimed} 个`)
      if (row.inactive > 0) parts.push(`待开通 ${row.inactive} 个`)
      if (row.failed > 0) parts.push(`失败 ${row.failed} 个`)
      if (row.unsupported > 0 && parts.length === 0) parts.push('无签到接口')
      channels.push({ provider: provider.id, text: parts.join(' · '), ...row })
    }
    const headline = [
      counts.claimed > 0 || credits > 0 ? `本次领取 ${counts.claimed} 个账号（+${credits} 积分）` : '本次没有新的领取',
      counts.alreadyClaimed > 0 ? `今日已领 ${counts.alreadyClaimed}` : '',
      counts.inactive > 0 ? `待开通 ${counts.inactive}` : '',
      counts.failed > 0 ? `失败 ${counts.failed}` : '',
      counts.unsupported > 0 ? `无接口 ${counts.unsupported}` : '',
    ].filter(Boolean).join('，')
    // 前后余额差 = 真正落袋的积分（账号维度逐笔对账，量不到就留空而不是写 0）
    // 与签到前同一批渠道：范围不一致会让「涨了但没量到」被漏掉，全量又白烧额度
    const afterCredits = await creditsOf(creditScope)
    const deltas = []
    let gainedSum = 0
    if (beforeCredits !== null && afterCredits !== null) {
      for (const [accountId, after] of afterCredits) {
        if (!beforeCredits.has(accountId)) continue
        const delta = Math.round((after - beforeCredits.get(accountId)) * 100) / 100
        if (delta === 0) continue
        deltas.push({ accountId, before: beforeCredits.get(accountId), after, delta })
        if (delta > 0) gainedSum += delta
      }
    }
    const balanceProof = beforeCredits === null || afterCredits === null
      ? { ok: false, reason: '余额接口本轮读取失败，无法用余额核对签到结果（不代表签到没发生）' }
      : { ok: true, deltas, gained: Math.round(gainedSum * 100) / 100 }
    // 签到真的到账 = 额度确实恢复 → 立刻解掉「余额 / 积分不足」与「模型额度用尽」两档封印，
    // 否则封印还压着 45 分钟，用户看到的是「明明签到加积分了，却还在用后面的渠道」。
    const revived = gainedSum > 0 ? unsealAfterCheckin({ only }) : null
    // 覆盖度：预期要问的渠道里，实际问到了几个、漏了谁。漏掉（比如服务刚起、账号还没读出来）
    // 不能算「今天签到完成」，看门狗要据此重试。
    const verdict = checkinVerdict({ expected, asked: [...asked], counts, carried })
    // 下一趟该重打谁：本轮还得出结论的渠道（失败/待开通）+ 本轮压根没问到的。
    // 「没问到」= 服务刚起账号还没读出来那种空跑，必须继续全量重试，不能被当成收工。
    // 判定只按「这一趟真打过的渠道」算：carriedOver 行是记账（counts 全 0），
    // 把它们丢进 checkinVerdictRows 会被判成「没问过」而重新列入待重打，等于没省。
    const rows = checkinVerdictRows(channels.filter(entry => entry.carriedOver !== true))
    const nextOpen = [...new Set([...rows.open, ...verdict.coverage.missed])]
    const settled = { ...(skipDone?.settled ?? {}), ...rows.settled }
    for (const entry of carriedDay) if (settled[entry.provider] === undefined) settled[entry.provider] = entry
    for (const id of nextOpen) delete settled[id]
    // 「待重打」名单不能留着：上面 settled 里补进来的 carried 项已在 nextOpen 之外，
    // 但 rows.open 若恰好含一个 carried（不太可能，防御性清一遍）就矛盾了。
    const checkinVerdictState = { open: nextOpen, settled }
    return {
      channels, accounts, counts, text: headline, claimed: counts.claimed, credits, balanceProof, revived,
      coverage: verdict.coverage,
      complete: verdict.complete,
      // 给每日标记与下一趟补漏用：{ open: 还需重打的渠道, settled: 今日已收工的记账 }
      checkinVerdictState,
      carried: carriedDay.map(entry => entry.provider),
    }
  }

  const readCheckin = async signal => {
    const value = await rpc('usage.autoCheckin', {}, signal, 30_000)
    const state = value?.autoCheckin ?? value ?? {}
    return {
      enabled: state.enabled !== false,
      running: state.running === true,
      ranToday: state.ranToday === true,
      lastDate: typeof state.lastDate === 'string' ? state.lastDate : '',
      lastResult: state.lastResult ?? null,
      lastAt: Number(state.lastAt) || 0,
      channels: Array.isArray(state.channels) ? state.channels.slice(0, 32) : [],
      dismissed: state.dismissed === true,
      // 插件自己的逐渠道补漏记录（服务端口径看不到 zcode 与失败渠道），今天之外的不显示
      tail: (() => {
        const tail = readCheckinTail()
        return tail === null || tail.date !== utc8Today() ? null : tail
      })(),
    }
  }

  /**
   * 逐渠道、逐账号的积分/余额快照：`usage.badge` 已按渠道实现了各家的余额接口，
   * 这里只做聚合（不臆造数值，失败就带 error 显示）。force=true 会直查上游。
   */
  const creditsView = async (signal, { force = false, only = '' } = {}) => {
    // 只查一个渠道：余额对账与签到补漏常常只关心「这次真正打过的几个渠道」，
    // 全量 usage.badge 是 10 次上游请求，逐趟巡检白烧额度。
    const ids = only === '' ? providerIds() : providerIds().filter(id => id === only)
    const providers = await Promise.all(ids.map(async id => {
      try {
        const badge = await rpc('usage.badge', { provider: id, force }, signal, 25_000)
        const accounts = (Array.isArray(badge?.accounts) ? badge.accounts : []).map(entry => {
          // 余额不一定都在 balance 里：部分渠道（如 lobsterai）把 total/packages 放在顶层，
          // 只看 balance.total 会静默显示 0/undefined —— 这里两种形状都认。
          const balance = entry?.balance ?? (typeof entry?.total === 'number' ? entry : null)
          const packages = Array.isArray(balance?.packages) ? balance.packages : []
          // 明细要摊开「真正还有钱」的包：上游按到期时间升序下发，直接 slice(0, 4) 取到的永远是
          // 最早过期、早已用光的那几个（全 0/100），徽标却写着 188 —— 看起来就像积分根本没到账。
          // 所以先按「有余额优先、同档按到期升序」排序，再截断；包数/未展开余额另算，交给前端说清楚。
          const remainingOf = item => Number(item?.remaining) || 0
          const ordered = [...packages].sort((left, right) => {
            const leftAlive = remainingOf(left) > 0 ? 0 : 1
            const rightAlive = remainingOf(right) > 0 ? 0 : 1
            if (leftAlive !== rightAlive) return leftAlive - rightAlive
            return (Number(left?.deductionEndTime) || 0) - (Number(right?.deductionEndTime) || 0)
          })
          const shown = ordered.slice(0, 4)
          return {
            id: String(entry?.accountId ?? ''),
            nickname: String(entry?.nickname ?? ''),
            total: Number(balance?.total) || 0,
            unit: packages.find(item => typeof item?.unit === 'string' && item.unit !== '')?.unit ?? '',
            packages: shown.map(item => ({
              name: String(item?.name ?? ''),
              remaining: remainingOf(item),
              total: Number(item?.total) || 0,
              used: Number(item?.used) || 0,
              active: item?.active !== false,
              expiresAt: Number(item?.deductionEndTime) || 0,
            })),
            // 前端「另 N 个包」要用真实总数推算，不能拿截断后的长度去减。
            packagesTotal: packages.length,
            // 还有余额的包数：明细四行都 0 但 total>0 时，前端据此说明余额在没展开的包里。
            packagesActive: packages.filter(item => remainingOf(item) > 0).length,
            // 没展开的那几个包里还剩多少：徽标写 188、明细四行写 0/100 时，
            // 用户至少能从「另 N 个包 · 含 X 积分」看出钱没丢，只是排在后面。
            packagesRestRemaining: ordered.slice(4).reduce((sum, item) => sum + remainingOf(item), 0),
            error: typeof entry?.error === 'string' ? entry.error : '',
          }
        })
        return {
          id,
          label: providerLabel(id),
          generatedAt: Number(badge?.generatedAt) || 0,
          cached: badge?.cached === true,
          error: '',
          accounts,
          total: accounts.reduce((sum, entry) => sum + entry.total, 0),
        }
      } catch (error) {
        return { id, label: providerLabel(id), generatedAt: 0, cached: false, error: String(error?.message ?? error), accounts: [], total: 0 }
      }
    }))
    const visible = providers.filter(provider => provider.accounts.length > 0 || provider.error !== '')
    return {
      fetchedAt: Date.now(),
      force,
      totals: {
        accounts: visible.reduce((sum, provider) => sum + provider.accounts.length, 0),
        providers: visible.length,
      },
      providers: visible,
    }
  }

  /**
   * 内置热重载：直接走宿主的 hmr 服务排队重组，机制与外部刷新按钮插件相同，
   * 但由本插件自己提供，不再依赖第三方插件（也不怕它更新覆盖配置）。
   * 先回响应再拆自己：重载会 dispose 本插件，同步等待会把还没发完的 HTTP 响应带走。
   */
  /**
   * 全局刷新：等价于「重启 DSH」，但不打断执行中的任务。
   * 1) 客户端：把每个已加载 bundle 从磁盘重算一遍（clientModules.rebuilt），
   *    HMR 通过 /plugins/events 推 rebuilt 帧，页面热替换模块 —— 不需要 Ctrl+R。
   * 2) 宿主：hmr.reconcileProfile 只重启「文件真的变了」的插件条目，
   *    没变的条目继续跑；Agent 的 turn 在宿主 app 里，不受影响。
   *
   * 关键：clientModules.rebuilt(id) 在 rev 没变时**也会返回 rev**（源码里是「相同就
   * 立刻 return」），所以「调用过」不等于「真的重新加载过」。这里改成调用前后各读一次
   * graph 的 rev 逐条比对，只有 rev 真变了的才算重载；同时把 reconcileProfile 返回的
   * pending / warnings / restartReason 与本插件的构建指纹一起回传，让按钮能自证
   * 「深度重载」，而不是只显示一句「已提交」。
   */
  /*
   * 重载记录必须落盘，否则会陷入「自己证明自己」的死角：刷新本身会重启本插件，
   * 内存里的 lastReload 在新实例里必然清零，于是「点了刷新、界面显示成功、
   * 其实还是旧代码」这种情况永远查不出来。落盘之后，新实例加载时能读回
   * 「上一次是谁在什么时候、把哪份构建换了上去」，再用自己的 LOADED_BUILD 对比，
   * 就能诚实回答「新代码到底装上没有」。
   */
  // 路径可被 FREE_MODEL_LOCAL_RELOAD_RECORD 覆盖：测试与诊断要能在只读数据目录上验证自证链。
  const reloadStatusPath = (typeof process.env.FREE_MODEL_LOCAL_RELOAD_RECORD === 'string' && process.env.FREE_MODEL_LOCAL_RELOAD_RECORD.trim() !== '')
    ? path.resolve(process.env.FREE_MODEL_LOCAL_RELOAD_RECORD)
    : path.join(dataDir, 'reload-status.json')
  const reloadRecordDir = path.dirname(reloadStatusPath)
  const readReloadRecord = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(reloadStatusPath, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : null
    } catch { return null }
  }
  const writeReloadRecord = record => {
    try {
      const next = { ...record }
      const prev = readReloadRecord()
      if (prev !== null && prev !== undefined) {
        const prevAt = Number(prev.at) || 0
        const nextAt = Number(next.at) || 0
        // 迟到的收尾不许覆盖更晚发起的那一轮记录。
        if (prevAt > nextAt) return
        /*
         * 同一次重载里会有三方写同一份记录：发起方（旧实例，先写 at + 旧构建指纹）、
         * 新实例（启动自证，写自己的 bootedAt/bootedBuild）、旧实例的收尾（then/catch）。
         * 收尾那条的 at 可能反而更大（发起时刻晚于启动自证的写入），于是它带着**旧实例的**
         * 启动指纹把新实例的自证盖掉 —— 实测就是这样：bootedBuild 停在上一轮构建上，
         * installed 永远为假、界面显示 ghost。判据只能是「谁的 bootedAt 更晚」，
         * 与 at 的先后无关，所以这里无条件取 bootedAt 较大的那份启动自证。
         */
        const prevBoot = Number(prev.bootedAt) || 0
        const nextBoot = Number(next.bootedAt) || 0
        if (prevBoot > nextBoot) {
          next.bootedAt = prevBoot
          next.bootedBuild = prev.bootedBuild ?? ''
          next.bootId = prev.bootId ?? ''
        }
      }
      fs.mkdirSync(reloadRecordDir, { recursive: true })
      const draft = path.join(reloadRecordDir, '.reload-status.tmp')
      fs.writeFileSync(draft, JSON.stringify(next, null, 2), 'utf8')
      fs.renameSync(draft, reloadStatusPath)
    } catch { /* 落盘失败不影响重载本身 */ }
  }
  /*
   * 启动自证：这一份代码到底有没有被新实例装上？
   *
   * 关键事实：refreshAll 里的 hmr.reconcileProfile 会**重启本插件**，所以它自己的 then 回调
   * 永远写不完 —— 旧实例（旧模块）在重载瞬间就没了。磁盘上于是只留下「发起重载」，
   * 界面永远看不到「装好了」，用户看到的就是「点了刷新没反应」。
   * 正确做法是由新实例自己写回：它就是被装上的那份代码，它知道自己的构建指纹和载入时刻。
   */
  const BOOT_ID = String(process.pid) + '-' + String(LOADED_AT) + '-' + Math.random().toString(36).slice(2, 8)
  {
    const record = readReloadRecord()
    if (record !== null) {
      writeReloadRecord({ ...record, bootedAt: LOADED_AT, bootedBuild: LOADED_BUILD, bootId: BOOT_ID })
    }
  }
  let lastReload = { at: 0, scheduled: false, clientChanged: [], clientChecked: 0, running: 0, reconcile: null, error: '', buildLoaded: '', buildDisk: '', bootedAt: LOADED_AT, bootedBuild: LOADED_BUILD, bootId: BOOT_ID }
  const refreshAll = () => {
    const modules = typeof ctx.get === 'function' ? ctx.get('clientModules') : undefined
    const changed = []
    let checked = 0
    if (modules !== null && modules !== undefined && typeof modules.rebuilt === 'function') {
      const revOf = () => {
        const map = new Map()
        try {
          for (const entry of modules.graph()?.entries ?? []) {
            if (typeof entry?.id === 'string' && entry.id !== '') map.set(entry.id, String(entry.rev ?? ''))
          }
        } catch { /* graph 读不到就按空表处理 */ }
        return map
      }
      const before = revOf()
      for (const id of before.keys()) {
        checked += 1
        try { modules.rebuilt(id) } catch { /* 单个 bundle 重算失败不影响其它条目 */ }
      }
      const after = revOf()
      for (const [id, rev] of after) {
        const previous = before.get(id)
        if (previous !== undefined && previous !== rev) changed.push(id)
      }
    }

    const hmr = typeof ctx.get === 'function' ? ctx.get('hmr') : undefined
    const hasHmr = hmr !== null && hmr !== undefined && typeof hmr?.reconcileProfile === 'function' && typeof hmr?.runExclusive === 'function'
    const self = 'free-model-local'
    const running = []
    try {
      const loader = typeof ctx.get === 'function' ? ctx.get('loader') : undefined
      const entries = typeof loader?.entries === 'function' ? loader.entries() : []
      for (const entry of entries) {
        const id = entry?.options?.id
        if (typeof id === 'string' && id !== '' && id !== self && entry?.fiber?.state === 2) running.push(id)
      }
    } catch { /* 读不到条目就按「没有必须保持运行的插件」处理 */ }

    const started = Date.now()
    const diskBuild = buildStamp()
    lastReload = {
      at: started,
      scheduled: hasHmr,
      clientChanged: changed,
      clientChecked: checked,
      running: running.length,
      reconcile: null,
      error: '',
      // buildLoaded = 发起这次刷新时"正在运行"的构建；buildDisk = 磁盘上的构建。
      // 两者不同 → 这一轮确实有新代码要装；随后看进程里的 LOADED_BUILD 落到哪一个。
      buildLoaded: LOADED_BUILD,
      buildDisk: diskBuild,
      // 发起这一轮的实例自己也是一份「已装载的构建」：asked=false（磁盘与内存一致、没有新代码要换）
      // 时它就是最终状态，把它自己的启动指纹带上，界面才不会因为「没有新实例」而丢掉自证。
      // asked=true 时这些值属于旧构建：rebooted（bootedAt >= at-2s）为假、installed 也要求
      // bootedBuild === 磁盘构建，所以不会被误判成「装上了」；新实例起来后会用同一 at 覆盖成新值。
      bootedAt: LOADED_AT,
      bootedBuild: LOADED_BUILD,
      bootId: BOOT_ID,
    }
    writeReloadRecord({ ...lastReload, note: '发起重载' })
    if (hasHmr) {
      setTimeout(() => {
        // 参数语义是「必须保持运行的 entry id」——不是「要重载的 entry」。
        // 原来把 running 塞进去，等于要求「所有这些插件一个都不许停」，
        // 而我们明明要它们重启装新代码，于是重载反而更容易被判成失败。传空数组才是对的。
        hmr.runExclusive(() => hmr.reconcileProfile([])).then(
          result => {
            lastReload.reconcile = {
              pending: Array.isArray(result?.pending) ? result.pending.map(item => String(item?.url ?? item)) : [],
              warnings: Array.isArray(result?.warnings) ? result.warnings.map(item => String(item)) : [],
              restartReason: result?.restartReason === undefined || result?.restartReason === null ? '' : String(result.restartReason),
            }
            writeReloadRecord({ ...lastReload, note: '宿主重组完成' })
            logger.info?.(`free-model-local: 全局刷新完成（${Date.now() - started}ms，${running.length} 个插件保持运行，${changed.length}/${checked} 个客户端 bundle 真的换了 rev）`)
          },
          error => {
            lastReload.error = String(error?.message ?? error)
            writeReloadRecord({ ...lastReload, note: '宿主重组失败' })
            logger.warn?.(`free-model-local: 全局刷新失败：${lastReload.error}`)
          },
        )
      }, 300)
    }

    return {
      scheduled: hasHmr,
      running: running.length,
      clientRebuilt: changed,
      clientChecked: checked,
      build: { loaded: LOADED_BUILD, disk: buildStamp(), stale: LOADED_BUILD !== buildStamp() },
      // 注意：宿主重组会重启本插件，所以本函数的返回值只说明「已发起」；
      // 「真的装上了」由新实例在启动时写回的 bootedAt/bootedBuild 自证（见 plugins.reloadStatus）。
      // 0/100 不代表「什么都没发生」：client-hmr 每 500ms 会 stat 轮询各 bundle，
      // 保存后它往往已经先把新 bundle 推给页面了，等到点这个按钮时 rev 自然没得再变。
      // 所以这里把两种 0 讲清楚，免得用户以为按钮没生效。
      note: hasHmr
        ? `已全局刷新：${changed.length}/${checked} 个客户端 bundle 的 rev 真的变了并热替换，${running.length} 个插件条目里的变更项重启、其余保持运行（等价重启，执行中的任务不中断）；新实例起来后会写回自证，可在本页看到 installed`
          + (changed.length === 0
            ? `。（0 个变更是正常的：客户端 bundle 由 HMR 每 500ms 轮询，保存后通常已经先行换新，到这里就没得再变了；宿主侧改动由下面的 installed 自证。）`
            : '')
        : `客户端已重算 ${checked} 个 bundle（${changed.length} 个有变化）；当前宿主没有 hmr 服务，宿主侧改动需要重启 DSH`,
    }
  }

  const dispatch = async (method, args = {}, signal) => {
    const input = args && typeof args === 'object' ? args : {}
    switch (method) {
      // 压缩归属探测：profile 里挂了 billion-context（ACP）时，它会通过
      // bili-compaction-gate 把 DSH 原生 compaction-basic / command-compact 整行 disabled，
      // 于是 ctx.get('compaction') 永远是 undefined —— 那不是坏掉，是「压缩归 ACP 管」。
      case 'compact.owner': {
        const policy = typeof ctx.get === 'function' ? ctx.get('biliBasicCompactionPolicy') : undefined
        const compactionService = typeof ctx.get === 'function' ? ctx.get('compaction') : undefined
        const acp = readAcpCompaction()
        return {
          gate: policy !== undefined,
          nativeCompaction: compactionService !== undefined && typeof compactionService.compactRegion === 'function',
          acp,
        }
      }
      // 主动压缩（设置页按钮 / slash 命令共用的唯一入口）。
      // 用户要求"点了就当场压"，所以这里先尝试**当场建原生压缩事务**（immediateSurfaceCompact）：
      // 它真的改会话 log（compaction/start → summary → user/message 替换 → end），不等下一轮。
      // 只有在会话正在跑这一轮（open turn）时才退回请求级排队 —— 那时往 log 里插替换会破坏
      // 这一轮的 surface，内核手动压缩同样会拒（ManualCompactionError busy）。
      case 'compact.now': {
        const ratio = Number(input.ratio)
        const target = Number.isFinite(ratio) && ratio > 0 ? Math.min(0.9, Math.max(0.1, ratio)) : 0.45
        const policy = typeof ctx.get === 'function' ? ctx.get('biliBasicCompactionPolicy') : undefined
        const acpOwned = policy !== undefined
        // 先按当前链路重算一次上报窗口：按钮读到的必须是这一轮真正会用的那个窗口，
        // 而不是上一次换路之前的旧值。
        adapter.updateProxyWindow?.()
        const window = Number(adapter.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0
        const prompt = Number(adapter.lastPromptTokens) || 0
        const budget = window > 0 ? Math.max(24_000, Math.floor(Math.min(window, adapter.contextGateWall()) * target)) : 0
        // 取"当前会话"：命令里由调用方传入；设置页点按钮时数据面没有 initiator 边界，
        // currentInitiator 返回 undefined —— 退回用最近一次真实请求的 sessionId 反查活着的 agent，
        // 否则按钮永远只会「排队」，那正是用户反对的"点了要等下一轮"。
        const resolveAgent = () => {
          if (input.agent !== undefined && input.agent !== null) return input.agent
          let registry
          try { registry = ctx.get?.('agents') } catch { registry = undefined }
          if (registry === undefined || registry === null) return undefined
          try {
            const initiating = registry.currentInitiator?.()
            if (initiating !== undefined && initiating !== null) return initiating
          } catch { /* 不在 initiator 边界里：继续用登记表反查 */ }
          const wanted = adapter.lastSessionId
          if (typeof wanted !== 'string' || wanted === '') return undefined
          try {
            const exact = registry.get?.(wanted)
            if (exact !== undefined && exact !== null) return exact
            const all = typeof registry.list === 'function' ? registry.list() : []
            return all.find(candidate => candidate?.session?.id === wanted)
          } catch { return undefined }
        }
        const agent = resolveAgent()
        const immediate = await immediateSurfaceCompact({ agent, ratio: target, signal, source: String(input.source ?? 'manual') })
        if (immediate.ok === true) {
          notify()
          return {
            queued: false,
            executed: true,
            ratio: target,
            owner: acpOwned ? 'billion-context' : 'dsh',
            window,
            prompt,
            budget,
            folded: immediate.folded,
            droppedTokens: immediate.droppedTokens,
            retainedTokens: immediate.retainedTokens,
            startSeq: immediate.startSeq,
            endSeq: immediate.endSeq,
            // ACP 接管时要说清：原生 compaction 被它 gate 掉了，这条是插件唯一能主动压的一层
            note: `已当场压缩：${immediate.note}。会话历史已就地改写，不必等下一轮，也不必重发。` +
              (acpOwned ? '（ACP 接管下原生 compaction 被禁用，这是插件唯一能主动压的一层）' : ''),
            status: buildStatus(),
          }
        }
        // 没能当场压：把真实原因带上，再退回排队（下一轮一定生效）
        adapter.forceFoldOnce = { ratio: target, at: Date.now(), source: String(input.source ?? 'manual') }
        notify()
        const why = immediate.error === 'busy-open-turn'
          ? '当前这一轮还在跑（往 log 插替换会破坏这一轮的 surface），已改排到本轮结束后的下一次请求前'
          : immediate.error === 'no-range'
            ? '没有可安全切分的旧历史（都还够新，或切点会拆开工具调用对）'
            : immediate.error === 'under-budget'
              ? '当前体量已经小于目标，没有可压的部分'
              : immediate.error === 'wrong-provider'
                ? '当前会话不是走这条免费链的（不替别的 provider 做主）'
                : `当场压缩未执行（${String(immediate.error)}），已改排到下一次请求前`
        if (immediate.error === 'no-range' || immediate.error === 'under-budget') {
          // 这两种不是"排队就能解决"，如实回 not-queued，别让用户空等
          adapter.forceFoldOnce = null
          return {
            queued: false, executed: false, reason: immediate.error, ratio: target,
            owner: acpOwned ? 'billion-context' : 'dsh', window, prompt, budget,
            note: why + '。', status: buildStatus(),
          }
        }
        return {
          queued: true, executed: false, ratio: target,
          owner: acpOwned ? 'billion-context' : 'dsh', window, prompt, budget,
          note: `${why}（折叠到硬墙的 ${Math.round(target * 100)}%）` +
            (acpOwned ? '。ACP 接管下原生 compaction 被禁用，这是插件唯一能主动压的一层，下一次请求发出前会执行。' : '。'),
          status: buildStatus(),
        }
      }
      case 'status':
        return buildStatus()
      case 'scheduling.refresh':
        // 设置页「重新评估额度」：立刻拉一遍账号限流 + 余额，再按新情报重排候选链
        await refreshSchedulingIntel(signal, { force: input.force === true }).catch(() => {})
        adapter.installProxyRow()
        notify()
        return buildStatus()
      case 'scheduling.clearCooldowns': {
        // 手动解除本地冷却：账号刚充值 / 刚从官方客户端激活后，不必等冷却自然过期。
        // 账号级限流（真额度窗口）不清 —— 那是上游的账，清了只会白撞。
        const cleared = adapter.cooldowns.size
        adapter.cooldowns.clear()
        adapter.failureNotes.clear()
        adapter.strikes.clear()
        adapter.leadLink = ''
        adapter.leadFailures = 0
        adapter.channelQuotaGates.clear()
        adapter.modelQuotaGates.clear()
        writeSchedulerMemory()
        adapter.installProxyRow()
        notify()
        return { cleared, note: `已清空 ${cleared} 条本地冷却（账号级额度窗口保留）`, status: buildStatus() }
      }
      case 'accounts.balance': {
        // 按剩余额度重排同渠道账号顺序：预演（dryRun）不写盘，只回答「会怎么排」。
        const result = await balanceAccounts(signal, { force: true, dryRun: input.dryRun === true })
        return { ...result, accounts: await accountsView(signal) }
      }
      case 'plugins.reloadStatus': {
        const disk = buildStamp()
        const record = readReloadRecord()
        let previous = null
        if (record !== null) {
          const wanted = String(record.buildLoaded ?? '')
          const target = String(record.buildDisk ?? '')
          const asked = wanted !== '' && target !== '' && wanted !== target
          // 新实例自证：它在 record 写完之后才载入，且它自己的构建指纹就是磁盘上那一份
          const bootedAt = Number(record.bootedAt) || 0
          const bootedBuild = String(record.bootedBuild ?? '')
          const rebooted = bootedAt > 0 && bootedAt >= (Number(record.at) || 0) - 2_000
          previous = {
            at: Number(record.at) || 0,
            scheduled: record.scheduled === true,
            running: Number(record.running) || 0,
            clientChanged: Array.isArray(record.clientChanged) ? record.clientChanged : [],
            clientChecked: Number(record.clientChecked) || 0,
            reconcile: record.reconcile ?? null,
            error: typeof record.error === 'string' ? record.error : '',
            note: typeof record.note === 'string' ? record.note : '',
            buildLoaded: wanted,
            buildDisk: target,
            asked,
            // 启动自证（新实例写回，而不是旧实例自说自话）
            bootedAt,
            bootedBuild,
            bootId: typeof record.bootId === 'string' ? record.bootId : '',
            rebooted,
            // installed：本次刷新之后确实起了新实例，且新实例跑的正是磁盘上那一份 —— 真的装上了
            // 没要求换构建（asked=false）时谈不上 installed —— 否则「前后指纹相同」也会被说成装上了
            installed: asked && rebooted && bootedBuild !== '' && bootedBuild === disk,
            // ghost：要求换新构建，却始终没有新实例接管（或接管了但不是磁盘那份）—— 点过刷新但没生效
            ghost: asked && !(rebooted && bootedBuild === target),
            // adopted：这次重载发生在当前这份代码载入之前 —— 说明当前代码就是它装进来的
            adopted: Number(record.at) >= LOADED_AT - 5_000,
          }
        }
        return {
          ...lastReload,
          reconcile: lastReload.reconcile ?? previous?.reconcile ?? null,
          boot: { id: BOOT_ID, at: LOADED_AT, build: LOADED_BUILD, matchesDisk: LOADED_BUILD === disk },
          build: { loaded: LOADED_BUILD, disk, stale: LOADED_BUILD !== disk },
          loadedAt: LOADED_AT,
          previous,
        }
      }
      case 'plugins.reload':
      case 'refresh':
        return refreshAll()
      case 'service.restart':
        return restartService()
      case 'credits':
        return creditsView(signal, { force: input.force === true })
      case 'catalog': {
        if (adapter.rawById.size === 0) await refreshAndNotify().catch(() => {})
        return adapter.catalogView()
      }
      case 'accounts':
        return accountsView(signal)
      case 'chainPreview':
        return adapter.previewChain(Array.isArray(input.tokens) ? input.tokens.map(token => String(token)) : [])
      case 'testModel': {
        const model = typeof input.model === 'string' ? input.model.trim() : ''
        if (model === '') throw new Error('model 必填')
        const result = await managementCall('/api/management/models/test', {
          method: 'POST', body: { model }, signal, timeoutMs: 90_000,
        })
        return {
          ok: result?.ok !== false,
          model,
          text: typeof result?.text === 'string' ? result.text.slice(0, 400) : '',
          latencyMs: Number(result?.latencyMs) || 0,
          error: typeof result?.error === 'string' ? result.error : '',
          testedAt: Date.now(),
        }
      }
      case 'refreshCatalog': {
        await managementCall('/api/management/models/refresh', {
          method: 'POST', body: { probe: false }, signal, timeoutMs: 45_000,
        })
        await refreshAndNotify()
        return buildStatus()
      }
      case 'account.update': {
        const accountId = typeof input.accountId === 'string' ? input.accountId : ''
        if (accountId === '') throw new Error('accountId 必填')
        const patch = input.patch && typeof input.patch === 'object' ? input.patch : {}
        const allowed = {}
        if (typeof patch.nickname === 'string') allowed.nickname = patch.nickname.trim().slice(0, 60)
        if (typeof patch.enabled === 'boolean') allowed.enabled = patch.enabled
        if (Object.keys(allowed).length === 0) throw new Error('没有可更新的字段（nickname / enabled）')
        await rpc('account.update', { accountId, patch: allowed }, signal)
        return accountsView(signal)
      }
      case 'account.reorder': {
        const provider = typeof input.provider === 'string' ? input.provider : ''
        const orderedIds = Array.isArray(input.orderedIds) ? input.orderedIds.filter(id => typeof id === 'string') : []
        if (provider === '' || orderedIds.length === 0) throw new Error('provider 与 orderedIds 必填')
        await rpc('account.reorder', { provider, orderedIds }, signal)
        return accountsView(signal)
      }
      case 'account.reset': {
        const accountId = typeof input.accountId === 'string' ? input.accountId : ''
        if (accountId === '') throw new Error('accountId 必填')
        const value = await rpc('account.reset', { accountId }, signal)
        return { reset: value ?? null, accounts: await accountsView(signal) }
      }
      case 'account.resetAll': {
        const provider = typeof input.provider === 'string' ? input.provider : ''
        if (provider === '') throw new Error('provider 必填')
        const value = await rpc('account.resetAll', { provider }, signal)
        return { reset: value ?? null, accounts: await accountsView(signal) }
      }
      case 'provider.setEnabled': {
        const provider = typeof input.provider === 'string' ? input.provider : ''
        if (provider === '' || typeof input.enabled !== 'boolean') throw new Error('provider 与 enabled 必填')
        await rpc('provider.setEnabled', { provider, enabled: input.enabled }, signal)
        return accountsView(signal)
      }
      case 'account.create': {
        const provider = typeof input.provider === 'string' ? input.provider : ''
        if (provider === '') throw new Error('provider 必填')
        return rpc('account.create', { provider }, signal, 90_000)
      }
      case 'account.pollLogin': {
        const accountId = typeof input.accountId === 'string' ? input.accountId : ''
        const provider = typeof input.provider === 'string' ? input.provider : ''
        if (accountId === '' || provider === '') throw new Error('accountId 与 provider 必填')
        return rpc('login.poll', { accountId, provider }, signal, 15_000)
      }
      case 'opencode.addAnonymous': {
        const nickname = typeof input.nickname === 'string' ? input.nickname : ''
        return rpc('opencode.addAnonymous', { nickname }, signal, 30_000)
      }
      case 'opencode.addAccount': {
        const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
        if (apiKey === '') throw new Error('apiKey 必填')
        const nickname = typeof input.nickname === 'string' ? input.nickname : ''
        return rpc('opencode.addAccount', { apiKey, nickname }, signal, 30_000)
      }
      case 'opencode.setProxy': {
        const accountId = typeof input.accountId === 'string' ? input.accountId : ''
        if (accountId === '') throw new Error('accountId 必填')
        const proxy = typeof input.proxy === 'string' ? input.proxy : ''
        return rpc('opencode.setProxy', { accountId, proxy }, signal, 30_000)
      }
      case 'opencode.testProxy': {
        const proxy = typeof input.proxy === 'string' ? input.proxy : ''
        if (proxy === '') throw new Error('proxy 必填')
        return rpc('opencode.testProxy', { proxy }, signal, 30_000)
      }
      case 'backup.export':
        return rpc('backup.export', {}, signal)
      case 'backup.import': {
        if (input.payload === undefined || input.payload === null) throw new Error('payload 必填')
        return rpc('backup.import', { payload: input.payload }, signal)
      }
      case 'checkin.get':
        return readCheckin(signal)
      case 'checkin.set': {
        const enabled = input.enabled !== false
        await rpc('usage.autoCheckin', { enabled }, signal, 120_000)
        return readCheckin(signal)
      }
      case 'checkin.run': {
        // 服务端的 setEnabled(true) 只会在当天未跑时触发 runIfDue；手动「立即签到」直接对每个
        // 已登录渠道调用 credits.claimAll，跳过「今日已签到」的短路，拿到逐渠道的真实结果。
        const enabled = input.enabled !== false
        if (enabled === false) {
          await rpc('usage.autoCheckin', { enabled: false }, signal, 120_000)
          return readCheckin(signal)
        }
        const result = await claimAllChannels(signal)
        // 手动签到也算「今天跑过」：顺手写标记，免得看门狗半小时后又把全部渠道打一遍。
        // 但只有真的全部问了才记完成——手动那趟也可能碰上服务刚起、账号没读出来。
        writeCheckinTail({
          date: utc8Today(),
          at: Date.now(),
          attempts: 1,
          text: result.text,
          counts: result.counts,
          channels: result.channels.map(entry => ({ provider: entry.provider, text: entry.text })),
          coverage: result.coverage ?? null,
          verdict: result.checkinVerdictState ?? null,
        })
        return { ...(await readCheckin(signal)), forced: true, ...result, ranAt: Date.now() }
      }
      case 'checkin.afterLogin': {
        // 登录成功的那一刻是「用户刚拿到一个新账号」的权威信号，等不得下个整点的看门狗：
        // 只给刚接入的这个渠道签到（别把 10 个渠道全打一遍），随后按余额把该渠道的账号
        // 顺序对一遍（前一个见底就让下一个顶上）、重排候选链，最后回读签到状态给浮层显示。
        const provider = typeof input.provider === 'string' ? input.provider : ''
        const result = await claimAllChannels(signal, { only: provider }).catch(error => ({
          error: String(error && error.message ? error.message : error),
        }))
        const balanced = await balanceAccounts(signal, { force: true }).catch(() => null)
        await refreshSchedulingIntel(signal, { force: true }).catch(() => {})
        adapter.installProxyRow()
        notify()
        const state = await readCheckin(signal).catch(() => ({}))
        return { ...state, forced: true, afterLogin: true, provider, ...result, balanced, ranAt: Date.now() }
      }
      case 'activeModel.get':
        return activeModel
      case 'activeModel.set': {
        if (typeof input.id !== 'string' || typeof input.channel !== 'string' || typeof input.name !== 'string') throw new Error('id/channel/name 必填')
        activeModel.id = input.id
        activeModel.channel = input.channel
        activeModel.name = input.name
        activeModel.since = Date.now()
        return activeModel
      }
      default:
        throw new Error(`未知数据方法：${method}`)
    }
  }

  const DATA_ROUTE = '/api/free-model-local'
  const isLoopback = req => {
    const address = typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : ''
    return address === '' || address === '127.0.0.1' || address === '::1' || address.endsWith('127.0.0.1')
  }
  const dataHandler = async (req, res) => {
    const reply = (status, body) => {
      try {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      } catch { /* 连接已断开 */ }
    }
    if (!isLoopback(req)) {
      reply(403, { ok: false, error: { code: 'forbidden', message: '仅允许本机访问' } })
      return
    }
    if (req.method !== 'POST') {
      reply(405, { ok: false, error: { code: 'method-not-allowed', message: '仅支持 POST' } })
      return
    }
    const controller = new AbortController()
    // req 的 'close' 在请求体读完后也会触发（Node 18+ 语义），拿它中止会把
    // 还没回完的管理面调用一起砍掉（签到/探测因此报 "This operation was aborted"）。
    // 只有响应还没结束时连接断开才中止。
    res.on?.('close', () => { if (res.writableEnded !== true) controller.abort() })
    let text = ''
    try {
      for await (const chunk of req) {
        text += chunk
        if (text.length > 1_500_000) throw new Error('请求体过大（上限 1.5MB）')
      }
      const envelope = text === '' ? {} : JSON.parse(text)
      const method = typeof envelope?.method === 'string' ? envelope.method : ''
      if (method === '') throw new Error('缺少 method')
      const value = await dispatch(method, envelope?.args ?? {}, controller.signal)
      reply(200, { ok: true, value })
    } catch (error) {
      reply(200, { ok: false, error: { code: 'failed', message: String(error?.message ?? error) } })
    }
  }
  // webServer 不能直接取（cordis 会抛 "cannot get property webServer without inject"），
  // 用 ctx.inject 等它就绪再注册路由。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], scope => {
      try {
        const dispose = scope.webServer.register({ kind: 'exact', path: DATA_ROUTE, handler: dataHandler })
        scope.effect?.(() => () => { try { dispose?.() } catch { /* 已释放 */ } }, 'free-model-local data route')
        logger.debug?.(`free-model-local: 设置页数据面已挂载（POST ${DATA_ROUTE}）`)
      } catch (error) {
        logger.warn?.(`free-model-local: 设置页数据路由注册失败：${error?.message ?? error}`)
      }
    })
  } else {
    logger.warn?.('free-model-local: 宿主不支持 ctx.inject，设置页数据面不可用')
  }

  /* ── /compact 命令 ────────────────────────────────────────────────────
   * 这个 profile 里 ACP（billion-context）把 DSH 原生 compaction 与 dsh-command-compact
   * 整行 disabled 了，所以官方 /compact 根本不存在。本插件提供同名命令：
   * 优先走 immediateSurfaceCompact —— 当场在会话 log 上建原生压缩事务（真落盘、真改写历史）；
   * 只有这一轮还在跑（open turn）时才退回请求级折叠排队，因为往正在跑的 log 里插替换会破坏当前这轮。
   *
   * 注册必须让位：原生 compaction 服务存在时，dsh-command-compact 也在，同名 register 会
   * 直接抛 "command \"compact\" is already registered"。所以先看服务，再兜 try/catch。 */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], scope => {
      const commands = scope.commands
      if (commands === undefined || commands === null || typeof commands.register !== 'function') return
      const nativeCompaction = (() => {
        try { return typeof ctx.get === 'function' ? ctx.get('compaction') : undefined } catch { return undefined }
      })()
      if (nativeCompaction !== undefined) {
        // 官方 /compact 在场：它压的是会话历史（真落盘），比我们这层更彻底，不抢它的名字
        logger.debug?.('free-model-local: 原生 compaction 在场，跳过 /compact 注册（官方命令更彻底）')
        return
      }
      try {
        const dispose = commands.register({
          name: 'compact',
          description: 'Compact older history now (free-model-local)',
          handler: async (invocation) => {
            const raw = String(invocation?.rawInput ?? '').trim()
            const ratio = (() => {
              if (raw === '') return 0.45
              const parsed = Number(raw.replace(/^%/, ''))
              if (!Number.isFinite(parsed)) return 0.45
              // 允许写 "0.4" 或 "40"：免费池里同一轮可能落到 32k 的候选上，压多狠要能现场调
              // 越界一律夹到 0.1–0.9："/compact 0" 是「压到最狠」，不是「没写目标」
              const value = parsed > 1 ? parsed / 100 : parsed
              return Math.min(0.9, Math.max(0.1, value))
            })()
            // 先按当前链路重算一次上报窗口，命令回显里的分母才是这一轮真正的窗口
            adapter.updateProxyWindow?.()
            const window = Number(adapter.curatedById?.get?.(PROXY_ID)?.contextWindow) || 0
            const budget = window > 0 ? Math.max(24_000, Math.floor(Math.min(window, adapter.contextGateWall()) * ratio)) : 0
            const target = budget > 0 ? `${budget.toLocaleString('en-US')} token（上报窗口 ${window.toLocaleString('en-US')} × ${Math.round(ratio * 100)}%）` : `硬墙的 ${Math.round(ratio * 100)}%`
            const prompt = Number(adapter.lastPromptTokens) || 0
            const current = prompt > 0 ? ` 本轮 prompt 约 ${prompt.toLocaleString('en-US')} token。` : ''
            // 当场压：命令直接拿 invocation.agent（与官方 /compact 同一条通路），不再排队
            const immediate = await immediateSurfaceCompact({
              agent: invocation?.agent, ratio, signal: invocation?.signal, source: 'command',
            })
            notify()
            if (immediate.ok === true) {
              return {
                kind: 'success',
                text: `已当场压缩：${immediate.note}。会话历史已就地改写（${immediate.folded} 条历史 → 1 条 checkpoint，约省 ${immediate.droppedTokens.toLocaleString('en-US')} token），不必等下一轮，也不必重发。${current}`,
              }
            }
            const why = immediate.error === 'busy-open-turn'
              ? '这一轮还在跑，往会话 log 插替换会破坏当前这轮的 surface（官方 /compact 在这种状态下同样会拒）'
              : immediate.error === 'no-range'
                ? '没有可安全切分的旧历史：切点会拆开工具调用对，或剩余历史还不够新'
                : immediate.error === 'wrong-provider'
                  ? '当前会话不是走这条免费链的，不替别的 provider 做主'
                  : immediate.error === 'empty-surface'
                    ? '会话还没有任何历史'
                    : `当场压缩失败（${String(immediate.error)}）`
            // 退回请求级排队：这一轮结束后第一次请求发出前一定会压
            if (immediate.error === 'busy-open-turn' || immediate.error === 'no-session' || immediate.error === 'no-session-api') {
              adapter.forceFoldOnce = { ratio, at: Date.now(), source: 'command' }
              return {
                kind: 'success',
                text: `${why}。已改排到下一次请求发出前：折叠到 ${target}，之后按最近 20% 原样保留。${current}`,
              }
            }
            return { kind: 'error', text: `${why}。` }
          },
        })
        scope.effect?.(() => () => { try { dispose?.() } catch { /* 已释放 */ } }, 'free-model-local compact command')
        logger.debug?.('free-model-local: 已注册 /compact（原生 compaction 不在，由请求级折叠顶替）')
      } catch (error) {
        logger.warn?.(`free-model-local: /compact 注册失败（可能已有同名命令）：${error?.message ?? error}`)
      }
    })
  }

  /* ── 签到补漏的每日标记 ──────────────────────────────────────────────
   * 服务端自己的自动签到（channel-pack 的 createAutoCheckin）有两处天生的洞：
   *   ① 它把 zcode 整条排除（isAutoCheckinExcluded 只放行非 zcode，界面上那句
   *      「需手动签到」就是它写死的），于是 zcode 的每日积分永远不会被自动领；
   *   ② 它的「今天跑过了」判据是 lastDate，只要**任意一个**渠道领到/已领过就成立
   *      （shouldMarkToday → coversToday > 0）。也就是说某个渠道当天第一次就失败，
   *      它照样记「今日已完成」，之后不再重试。
   * 所以「服务端 ranToday === true」并不等于「每个渠道都问过了」。插件这边用自己
   * 的标记决定是否补漏，与服务端解耦：同一天最多成功补一次，失败时按 attempts
   * 有限次重试（默认 3 次，每 30 分钟一拍）。
   */
  const checkinTailFile = path.join(dataDir, 'checkin-tail.json')
  /**
   * 标记里的逐渠道判定：只认「值为 done 的渠道名」。老标记（升级前写的）没有这一段，
   * 打回 provenance='legacy' 让调用方走全量一趟拿真判定——既不默认「全都收工了」（那会
   * 整天不再试 failed/inactive），也不默认「全都还开着」（那等于没优化）。
   */
  const normalizeCheckinVerdict = raw => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
    const open = Array.isArray(raw.open) ? raw.open.filter(id => typeof id === 'string' && id !== '').slice(0, 32) : []
    const settled = raw.settled !== null && typeof raw.settled === 'object' && !Array.isArray(raw.settled)
      ? Object.fromEntries(Object.entries(raw.settled)
        .filter(([id, value]) => id !== '' && value !== null && typeof value === 'object')
        .map(([id, value]) => [id, {
          text: typeof value.text === 'string' ? value.text : '',
          claimed: Number(value.claimed) || 0,
          alreadyClaimed: Number(value.alreadyClaimed) || 0,
          unsupported: Number(value.unsupported) || 0,
          accounts: Number(value.accounts) || 0,
          noInterface: value.noInterface === true,
        }]))
      : {}
    return { open, settled, provenance: 'verdict' }
  }

  const CHECKIN_TAIL_MAX_ATTEMPTS = 8
  const utc8Today = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const readCheckinTail = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(checkinTailFile, 'utf8'))
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
      return {
        date: typeof raw.date === 'string' ? raw.date : '',
        at: Number(raw.at) || 0,
        attempts: Number(raw.attempts) || 0,
        text: typeof raw.text === 'string' ? raw.text : '',
        counts: raw.counts !== null && typeof raw.counts === 'object' ? raw.counts : null,
        channels: Array.isArray(raw.channels)
          ? raw.channels.filter(entry => entry && typeof entry.provider === 'string').map(entry => ({
            provider: entry.provider, text: typeof entry.text === 'string' ? entry.text : '',
          })).slice(0, 32)
          : [],
        // 覆盖度：这次漏问了哪些有账号的渠道。老标记没有这一段，按「没漏」读，
        // 免得升级当天的旧标记把看门狗卡住不补。
        coverage: raw.coverage !== null && typeof raw.coverage === 'object'
          ? {
            expected: Number(raw.coverage.expected) || 0,
            asked: Number(raw.coverage.asked) || 0,
            missed: Array.isArray(raw.coverage.missed)
              ? raw.coverage.missed.filter(id => typeof id === 'string').slice(0, 32)
              : [],
          }
          : null,
        // 逐渠道「今天还有没有事」的判定，供下一趟只重打未收工的渠道
        verdict: normalizeCheckinVerdict(raw.verdict),
      }
    } catch { return null }
  }
  const writeCheckinTail = tail => {
    try {
      fs.writeFileSync(checkinTailFile, JSON.stringify(tail, null, 2), 'utf8')
    } catch (error) {
      // 标记丢了最多让补漏多跑一次（claimAll 对「今天已领」是幂等的），不值得中断主流程
      logger.warn?.(`free-model-local: 签到补漏标记写入失败（不影响本次签到）：${error?.message ?? error}`)
    }
  }

  /** 进程跨过午夜后服务端不会自己再跑，插件侧补一次触发。 */
  const checkinWatchdog = async () => {
    // 返回值约定（开机补漏据此决定还要不要再跑一趟）：
    //   null            = 这一趟没跑（未启用 / 服务正在跑 / 服务还没起）→ 交给下一次巡检
    //   { complete }    = 跑了，complete 表示今天是否真的全部收工
    if (boot.service === undefined && adapter.apiKey === '') return null
    const state = await readCheckin()
    if (!state.enabled || state.running) return null
    // 不能只看 state.ranToday：那是服务端的口径（任一渠道成功即成立，且 zcode 被它
    // 整条排除）。改用插件自己的每日标记，服务端已经跑过也照样补一遍逐渠道 claimAll。
    const today = utc8Today()
    const tail = readCheckinTail()
    const attemptedToday = tail !== null && tail.date === today
    // 今天是否已经「彻底收工」：既没有失败，也没有待开通的账号。
    // 待开通（qoder/qodercn 这类要先去官方客户端登录一次才开通的）也算未完成——
    // 这样用户上午开通、下午就能被 30 分钟一次的巡检自动补上，不必等到明天。
    const missedCount = Number(tail?.coverage?.missed?.length) || 0
    // 老标记（升级前写的）没有 coverage 这一段，无从判断「问全了没有」。
    // 这时候不能默认它问全了——那正是要修的 bug 留下的记录。当作未知，补跑一趟拿真数据。
    const coverageKnown = tail?.coverage !== null && tail?.coverage !== undefined
    // 逐渠道判定：老标记同样没有这一段 → null → 这一趟照常全量，只为拿回真判定。
    // 必须限定「今天写的标记」：昨天收工的记账拿到今天来跳过，等于整天不签到。
    const verdictState = attemptedToday && tail?.verdict?.provenance === 'verdict' ? tail.verdict : null
    // 「今天已完成」= 覆盖度问全了，且逐渠道判定里已经没有待重打的渠道。
    // 旧判据看的是全局 failed/inactive 计数——一个过期凭据 + 几个待开通就能把
    // 6 个已收工的渠道一起拖着，每 30 分钟全量重打 10 个渠道。现在改按渠道判定：
    // 待重打的只剩那几个，其余跳过；用户上午在官方客户端开通 qoder，下一趟仍会补签。
    if (attemptedToday && tail.counts !== null && coverageKnown && verdictState !== null
      && missedCount === 0 && verdictState.open.length === 0) {
      return { complete: true, coverage: tail.coverage, unchanged: true }
    }
    // 重试上限只约束「今天还要不要继续每 30 分钟把 10 个渠道全打一遍」，
    // 不放弃那些还没开通的账号：用户真的去官方客户端开通后，登录成功会自动触发
    // checkin.afterLogin 当场补签那个渠道，不依赖这里的巡检。
    if (attemptedToday && tail.attempts >= CHECKIN_TAIL_MAX_ATTEMPTS) {
      return { complete: false, coverage: tail.coverage, exhausted: true, open: verdictState?.open ?? [] }
    }
    // 先让服务端自己跑一遍（它会写 lastDate/ranToday，保持状态机一致），
    // 再自己逐渠道 claimAll 补漏：服务端的自动签到会漏掉一些渠道
    // （实测 2026-11-07 它报 qodercn「2 个未开启」，而直接 claim 领到了 +100）。
    logger.info?.(`free-model-local: 今日签到补漏（第 ${attemptedToday ? tail.attempts + 1 : 1} 次，服务端 ranToday=${state.ranToday}）`)
    try {
      await rpc('usage.autoCheckin', { enabled: true }, undefined, 120_000)
    } catch (error) {
      logger.warn?.(`free-model-local: 服务端自动签到失败（继续走插件内的逐渠道签到）：${error?.message ?? error}`)
    }
    // 带上今天的收工记账：只重打还没结论的那几个渠道（老标记没有判定 → null → 全量一趟）
    const result = await claimAllChannels(undefined, { skipDone: verdictState })
    if (result.counts.claimed > 0 || result.credits > 0) {
      logger.info?.(`free-model-local: 自动签到补漏完成 —— ${result.text}`)
    }
    if (result.balanceProof?.ok === true && result.balanceProof.deltas?.length > 0) {
      logger.info?.(`free-model-local: 签到余额核对 +${result.balanceProof.gained} 积分：${result.balanceProof.deltas.map(entry => `${entry.accountId} +${entry.delta}`).join(', ')}`)
    }
    writeCheckinTail({
      date: today,
      at: Date.now(),
      attempts: attemptedToday ? tail.attempts + 1 : 1,
      text: result.text,
      counts: result.counts,
      channels: result.channels.map(entry => ({ provider: entry.provider, text: entry.text })),
      // 记录「问了几个 / 漏了谁」：下一次巡检据此判断今天是否真的收工了
      coverage: result.coverage ?? null,
      // 逐渠道记账：下一趟据此跳过已收工的，只重打 open 里的
      verdict: result.checkinVerdictState ?? null,
    })
    return result
  }

  /**
   * 重启本地服务：渠道 worker 只在服务启动时创建，改了 core/packages/standalone 或
   * worker.mjs（例如放开渠道白名单）后，必须换一个新的 worker 才会生效。
   * 宿主本身不用重启——这里只释放旧服务再拉起一次。
   */
  /**
   * 等服务把渠道 worker 的模型目录同步出来：服务刚拉起时 /v1/models 只有核心目录，
   * 渠道行要等 worker 报 ready + refresh。这里轮询到出现「非核心」行为止，最多 20s。
   */
  const waitForChannelCatalog = async (timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (adapter.endpoint === '') return false
      try {
        const response = await fetch(`${adapter.endpoint}/models`, {
          headers: { authorization: `Bearer ${adapter.apiKey}` },
          signal: AbortSignal.timeout(5_000),
        })
        if (response.ok) {
          const payload = await response.json()
          const rows = Array.isArray(payload?.data) ? payload.data : []
          // 核心目录就有 20 行，所以「有非核心行」不足以证明渠道都到齐了；
          // 用「行数 ≥ 100」当作渠道目录已经铺开，否则继续等（最多 timeoutMs）。
          if (rows.length >= 100) return true
        }
      } catch {
        // 服务还在启动，继续等
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    return false
  }

  const restartService = async () => {
    const gateway = boot.service
    if (gateway !== undefined) {
      logger.info?.(`free-model-local: 重启本地服务（${gateway.mode} ${gateway.port}）`)
      await Promise.resolve(gateway.dispose?.()).catch(error => logger.warn?.(`free-model-local: 旧服务关闭失败：${error?.message ?? error}`))
    }
    boot.service = undefined
    boot.promise = undefined
    adapter.setGateway('', '')
    await bootstrap()
    await waitForChannelCatalog()
    await refreshAndNotify().catch(error => logger.warn?.(`free-model-local: 重启后刷新目录失败：${error?.message ?? error}`))
    return buildStatus()
  }

  const bootstrap = async () => {
    // 跨 apply 共享的 boot 记录可能指向已经不存在的服务（DSH 重启/服务崩溃/早期版本没有
    // bootError）。挂不上就丢掉旧记录重新拉起，避免设置页长期停在 remote + 0 模型。
    if (boot.service !== undefined && (await healthOk(boot.service.port)) === false) {
      logger.warn?.(`free-model-local: 记录的本地服务（${boot.service.mode} ${boot.service.port}）已不可达，重新拉起`)
      boot.service = undefined
      boot.promise = undefined
    }
    if (boot.promise === undefined) {
      const wantedPort = volatileValue(config?.port)
      boot.promise = bootService({ dataDir, ...(Number.isInteger(wantedPort) ? { port: wantedPort } : {}), logger })
        .then(result => { boot.service = result; return result })
        .catch(error => { logger.error?.(`free-model-local: 服务拉起失败：${error?.message ?? error}`); boot.promise = undefined; return undefined })
    }
    const gateway = await boot.promise
    if (gateway !== undefined && adapter.endpoint === '' && gateway.key?.length >= 8) {
      adapter.setGateway(`${gateway.url.replace(/\/+$/, '')}/v1`, gateway.key)
    }
    // 服务刚拉起时 /v1/models 只有核心目录，渠道行要等 worker 报 ready；先等它，再拉目录，
    // 否则首次 apply 会把「20 条核心行」当成最终目录缓存下来（表现为设置页目录突然变空）。
    if (gateway?.mode === 'local') await waitForChannelCatalog()
    try {
      await refreshAndNotify()
      // 渠道 worker 就绪比服务监听慢，冷启动时第一次拉到的可能还是核心行；
      // 排两次延迟重同步，把完整目录补上（部分快照有旧缓存兜底，不会把链塌掉）。
      if (gateway?.mode === 'local') {
        for (const delay of [20_000, 90_000]) {
          const timer = setTimeout(() => {
            timers.delete(timer)
            void refreshAndNotify().catch(() => {})
          }, delay)
          timer.unref?.()
          timers.add(timer)
        }
      }
      if (gateway?.mode === 'local') logger.info?.(`free-model-local: 服务已随宿主启动（假接口 ${gateway.url}/v1）`)
      const summaries = adapter.lastSummaries.filter(row => row.chain !== undefined)
      if (summaries.length > 0) logger.info?.(`free-model-local: 已自动聚合 ${summaries.length} 组跨工具同名模型：${summaries.map(row => row.id).slice(0, 8).join(', ')}${summaries.length > 8 ? ' …' : ''}`)
    } catch (error) {
      logger.warn?.(`free-model-local: 首次目录拉取失败（${error?.message ?? error}），稍后自动重试`)
    }
  }
  every(5 * 60_000, refreshAndNotify)

  /* ── 开机即签到：DSH 一启动就把所有渠道、所有账号的分领干净 ────────────
   * 用户的要求很直白：每天打开 DSH 时，全渠道全账号的签到就已经完成，不用手动点。
   * 旧实现是两个隐患叠在一起：
   *   ① 固定 20 秒后就跑一次 —— 冷启动时本地服务常常还没把账号读出来，
   *      这一趟「问了 0 个渠道」照样写标记，判据只看 failed/inactive，于是被当成
   *      「今日已完成」，之后一整天 30 分钟一次全都直接 return，一分没领；
   *   ② 那一趟如果直接抛错（服务没起好），连标记都没写，只能等半小时。
   * 现在改成：等 bootstrap 真正完成（服务已监听、账号可读）再跑；跑完按
   * 「覆盖度」判断是否收工，没收工就按 90s → 5min → 15min 递进补几趟，
   * 再交给 30 分钟一次的常规巡检。
   */
  const CHECKIN_CATCHUP_DELAYS = [90_000, 5 * 60_000, 15 * 60_000]
  const scheduleCheckin = (delay, label) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void checkinCatchup(label).catch(error => logger.warn?.(`free-model-local: 签到检查失败：${error?.message ?? error}`))
    }, delay)
    timer.unref?.()
    timers.add(timer)
  }
  let checkinCatchupIndex = 0
  const checkinCatchup = async label => {
    if (stopped) return
    const result = await checkinWatchdog()
    // null = 看门狗按条件跳过（签到未启用 / 服务端正在跑 / 服务还没起）——不在这里死循环，
    // 交给 30 分钟一次的正巡检；真要补，那一次跑完也会返回未完成，再排下一趟。
    if (result === null || result === undefined) return
    if (result.complete === true) {
      checkinCatchupIndex = 0
      if (result.unchanged !== true) logger.info?.('free-model-local: 开机签到已完成，今日全渠道全账号均已处理')
      return
    }
    if (result.exhausted === true) {
      // 上限之后不再重打，但要把「还差谁」留在日志里：只写「试了 8 趟」用户不知道该动哪个账号
      const stillOpen = Array.isArray(result.open) && result.open.length > 0
        ? `（还差：${result.open.join(', ')}）` : ''
      logger.info?.('free-model-local: 今日签到已试 ' + CHECKIN_TAIL_MAX_ATTEMPTS + ' 趟，剩余项需用户侧动作（开通账号）；用户登录那次会自动补签该渠道' + stillOpen)
      return
    }
    const missed = Array.isArray(result.coverage?.missed) ? result.coverage.missed : []
    if (missed.length > 0) {
      logger.warn?.(`free-model-local: 签到漏问 ${missed.length} 个渠道（${missed.join(', ')}），稍后自动补`)
    }
    // 只有「漏问」值得在开机后几分钟内密集重试——那是冷启动竞态（账号还没读出来），
    // 几十秒后就好了。而「待开通」（qoder/qodercn 这类要先去官方客户端点一次才开通的）
    // 和「失败」（额度/凭据问题）不是几十秒能自愈的，拿 90s/5min/15min 连补三趟纯属空转，
    // 每趟还要把 10 个渠道全打一遍。它们交给 30 分钟一次的正巡检，用户上午开通下午就补上。
    if (missed.length === 0) {
      logger.info?.(`free-model-local: 今日签到已覆盖全部 ${result.coverage?.asked ?? 0} 个渠道，剩余项（待开通/失败）交由 30 分钟巡检跟进`)
      return
    }
    if (checkinCatchupIndex >= CHECKIN_CATCHUP_DELAYS.length) {
      logger.warn?.(`free-model-local: 签到补漏已达开机后重试上限，改由 30 分钟巡检接管（${label}）`)
      return
    }
    const delay = CHECKIN_CATCHUP_DELAYS[checkinCatchupIndex]
    checkinCatchupIndex += 1
    scheduleCheckin(delay, 'catchup')
  }
  void bootstrap()
    .catch(() => {})
    .then(() => {
      // bootstrap 已经等到服务监听 + 渠道目录铺开；此刻账号一定读得到，不会再空跑
      if (stopped) return
      void checkinCatchup('boot').catch(error => logger.warn?.(`free-model-local: 开机签到失败：${error?.message ?? error}`))
    })
  every(30 * 60_000, () => {
    void checkinWatchdog().catch(error => logger.warn?.('free-model-local: 签到检查失败：' + (error?.message ?? error)))
  })

  // 服务生命周期交还宿主：DSH 退出 → 服务随宿主关闭（local 模式）
  ctx.effect(() => {
    return () => {
      const gateway = boot.service
      if (gateway?.mode === 'local') void Promise.resolve(gateway.dispose?.()).catch(() => {})
      if (gateway?.mode === 'local') { boot.promise = undefined; boot.service = undefined }
    }
  }, 'free-model-local service lifecycle')
}
