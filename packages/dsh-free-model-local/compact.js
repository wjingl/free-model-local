/**
 * 提前压缩 / 里程碑压缩的纯逻辑（不含任何宿主服务调用，便于单独测试）。
 *
 * 为什么需要这一层：DSH 原生压缩（compaction-basic / super-code 的 window 策略）本身是
 * 「按水位触发」的，但它的阈值完全取自适配器上报的 `contextWindow`。我们的总代理把
 * 「链里最大的窗口」报了上去（实测链里 29 条写着 1000000），于是原生阈值变成 1000000 × 0.8
 * = 80 万 token —— 而真正被调用的候选常常只有 20 万甚至 3.4 万窗口，等水位到 80 万时，
 * 会话早就先在候选那边爆掉、或者在临近上限的区间里已经开始降智了。
 *
 * 所以这里做三件事：
 *   1. `resolveProxyWindow()`：总代理该向宿主报多大的窗口（而不是无脑取最大值）；
 *   2. `decideCompaction()`：什么时候压 —— 水位（窗口 × 比例）与里程碑（每 N 个 step 一次）
 *      两条独立触发，都明显早于原生阈值；
 *   3. `selectRetainedRange()`：压哪一段 —— 保留尾部 N% 的最近上下文，且切线落在
 *      工具调用/结果的成对边界上（半对切开会让下一个模型看到「有调用没结果」）。
 */

/** 缺省档位：0.55 水位 + 0.35 里程碑，都远早于原生的 0.8。 */
export const COMPACT_DEFAULTS = Object.freeze({
  autoCompact: true,
  compactRatio: 0.55,
  compactRetainRatio: 0.2,
  milestoneCompact: true,
  milestoneRatio: 0.35,
  milestoneSteps: 6,
  contextWindowMode: 'head',
  headCandidates: 4,
})

/** 两次自动压缩之间的最小间隔：防止「压完还是超阈」把自己拖进循环。 */
export const COMPACT_MIN_INTERVAL_MS = 90_000

/** 总代理窗口取法的合法值。 */
export const WINDOW_MODES = Object.freeze(['head', 'lead', 'min', 'max'])

const clampNumber = (value, fallback, min, max) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/** 把设置页/配置里那组压缩参数收敛成合法值（越界的比例不会把会话压成空壳）。 */
export function normalizeCompactConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const ratio = clampNumber(source.compactRatio, COMPACT_DEFAULTS.compactRatio, 0.2, 0.95)
  // 里程碑水位必须严格低于常规水位：否则它先触发，常规水位那条规则永远轮不到，
  // 而里程碑本意是「顺手多压一次」，不是「唯一的触发」。
  const milestone = Math.min(
    clampNumber(source.milestoneRatio, COMPACT_DEFAULTS.milestoneRatio, 0.1, 0.94),
    Math.round((ratio - 0.05) * 100) / 100,
  )
  // 保留比例必须低于触发比例，否则一次压缩腾不出空间（原生引擎同样拒绝这种组合）。
  const retain = clampNumber(
    source.compactRetainRatio,
    COMPACT_DEFAULTS.compactRetainRatio,
    0.02,
    Math.max(0.05, ratio - 0.1),
  )
  return {
    autoCompact: source.autoCompact !== false,
    compactRatio: ratio,
    compactRetainRatio: retain,
    milestoneCompact: source.milestoneCompact !== false,
    milestoneRatio: Math.max(0.1, milestone),
    milestoneSteps: Math.trunc(clampNumber(source.milestoneSteps, COMPACT_DEFAULTS.milestoneSteps, 1, 64)),
    contextWindowMode: WINDOW_MODES.includes(source.contextWindowMode) ? source.contextWindowMode : COMPACT_DEFAULTS.contextWindowMode,
    headCandidates: Math.trunc(clampNumber(source.headCandidates, COMPACT_DEFAULTS.headCandidates, 1, 16)),
  }
}

/**
 * 总代理向宿主上报的上下文窗口。
 *
 * 传入的是「候选链上每一条的真实窗口」（没有声明的用 0 / undefined 表示未知，会被跳过）。
 *  - head：链首前 N 条里最小的那个 —— 这是最实用的一种：中途换路只会落在链首几条里，
 *          按它们的最小窗口来算，换到哪条都不会立刻爆掉（实测链首 4 条 = 1M/1M/200k/1M
 *          → 取 200k，而只写 1000000 的条目会让阈值虚高到 80 万）；
 *  - lead：当前粘性领路候选的窗口（最贴近「这一轮真的在用谁」）；
 *  - min / max：整条链的最小 / 最大（max 就是原生默认行为，留作对照）。
 * 全部未知时退回 fallback，绝不返回 0（宿主会以 INVALID_MODEL_CONTEXT 拒收）。
 */
export function resolveProxyWindow(windows, options = {}) {
  const mode = WINDOW_MODES.includes(options.mode) ? options.mode : COMPACT_DEFAULTS.contextWindowMode
  const headCandidates = Math.trunc(clampNumber(options.headCandidates, COMPACT_DEFAULTS.headCandidates, 1, 16))
  const fallback = Math.trunc(clampNumber(options.fallback, 131_072, 1, 4_000_000))
  const list = Array.isArray(windows) ? windows : []
  const leadIndex = Number.isInteger(options.leadIndex) ? options.leadIndex : -1
  const known = list.map(value => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : null
  })
  // 还要装得下「这一轮真实要发出去的 prompt」。装不下的候选上游会直接拒，
  // 拿它的小窗口当分母只会让仪表一有历史就顶到 100%（实测 148k prompt / 131k 窗口 = 113%）。
  // 把装不下的当未知剔除，剩下的最小窗口才是这一轮真正可路由的容量。
  // 一条都装不下时不动（那说明本来就超了，让仪表如实顶到上限，别假装还有余量）。
  const needTokens = Math.max(0, Math.round(Number(options.needTokens) || 0))
  if (needTokens > 0) {
    const fits = known.some(value => value !== null && value >= needTokens)
    if (fits) {
      for (let index = 0; index < known.length; index += 1) {
        if (known[index] !== null && known[index] < needTokens) known[index] = null
      }
    }
  }
  if (mode === 'lead') {
    // 领路候选不知道窗口时，宁可按「链首第一条已知的」算，也不要放宽到 max
    const preferred = known[leadIndex >= 0 && leadIndex < known.length ? leadIndex : -1]
    if (preferred !== null && preferred !== undefined) return preferred
    const first = known.find(value => value !== null)
    return first ?? fallback
  }
  const defined = known.filter(value => value !== null)
  if (defined.length === 0) return fallback
  if (mode === 'max') return Math.max(...defined)
  if (mode === 'min') return Math.min(...defined)
  const head = known.slice(0, headCandidates).filter(value => value !== null)
  return head.length > 0 ? Math.min(...head) : Math.min(...defined)
}

/**
 * 这一 step 该不该压。
 *
 * @param state.totalTokens 当前会话压力（tokenMeter.measure 的 totalTokens）
 * @param state.window 总代理上报的窗口（见 resolveProxyWindow）
 * @param state.config normalizeCompactConfig 的结果
 * @param state.lastCompactAt 上一次自动压缩的时刻（0 表示还没压过）
 * @param state.stepsSinceCompact 距上次压缩过了多少个 step
 * @param state.now 当前时刻（便于测试注入）
 * @returns {{fire: boolean, reason: 'watermark'|'milestone'|'', threshold: number}}
 */
export function decideCompaction(state = {}) {
  const config = state.config ?? COMPACT_DEFAULTS
  const window = Number(state.window)
  const total = Number(state.totalTokens)
  const now = Number(state.now)
  if (!config.autoCompact) return { fire: false, reason: '', threshold: 0 }
  if (!Number.isFinite(window) || window <= 0) return { fire: false, reason: '', threshold: 0 }
  if (!Number.isFinite(total) || total < 0) return { fire: false, reason: '', threshold: 0 }
  const at = Number.isFinite(now) ? now : Date.now()
  const last = Number(state.lastCompactAt) || 0
  // 刚压过就再压，只会把同一段历史反复摘要（每次都是一趟真实的上游调用，白烧额度）
  if (last > 0 && at - last < COMPACT_MIN_INTERVAL_MS) return { fire: false, reason: '', threshold: 0 }
  const watermark = Math.floor(window * config.compactRatio)
  if (total >= watermark) return { fire: true, reason: 'watermark', threshold: watermark }
  if (config.milestoneCompact && (Number(state.stepsSinceCompact) || 0) >= config.milestoneSteps) {
    const milestone = Math.floor(window * config.milestoneRatio)
    if (total >= milestone) return { fire: true, reason: 'milestone', threshold: milestone }
  }
  return { fire: false, reason: '', threshold: 0 }
}

/**
 * 选一段可以安全压掉的历史：保留尾部（最近上下文）到 retainTokens，切线必须落在
 * 工具对边界上，system 头部永远不进压缩范围。
 *
 * @param nodeSeqs 当前 surface 的 seq 列表（session.surface.nodes）
 * @param nodeTokens 每个 surface 节点的计价 token（tokenMeter.measure(session).nodes[i].tokens）
 * @param deltaOf (seq) => 该节点对「未闭合工具调用数」的增量
 *        assistant 消息里的 tool-call 数取正，tool/result 记 -1，其余 0
 * @param retainTokens 最少保留的尾部预算
 * @param systemHead 首个节点是不是 system/message
 * @returns {{start, end, startIndex, endIndex, retainedTokens}} 或 null（没有可压的）
 */
export function selectRetainedRange({ nodeSeqs, nodeTokens, deltaOf, retainTokens, systemHead = false } = {}) {
  const seqs = Array.isArray(nodeSeqs) ? nodeSeqs : []
  const tokens = Array.isArray(nodeTokens) ? nodeTokens : []
  if (seqs.length === 0 || tokens.length !== seqs.length) return null
  const first = systemHead ? 1 : 0
  // 切线能不能落在第 i 个节点之前 = 前面所有节点的工具调用都闭合了
  const balance = [0]
  for (let index = 0; index < seqs.length; index += 1) {
    let delta = 0
    try { delta = Number(deltaOf?.(seqs[index])) || 0 } catch { delta = 0 }
    balance.push(balance[index] + delta)
  }
  const balancedBefore = index => balance[index] === 0
  let accumulated = 0
  let keep = seqs.length
  for (let index = seqs.length - 1; index >= 0; index -= 1) {
    accumulated += Number(tokens[index]) || 0
    keep = index
    if (accumulated >= (Number(retainTokens) || 0)) break
  }
  while (keep > first && !balancedBefore(keep)) keep -= 1
  if (keep <= first) return null
  return {
    start: seqs[first],
    end: seqs[keep - 1],
    startIndex: first,
    endIndex: keep - 1,
    retainedTokens: accumulated,
    compactedTokens: tokens.slice(first, keep).reduce((sum, value) => sum + (Number(value) || 0), 0),
  }
}
/* ── 请求级上下文折叠（按 messages 数组） ─────────────────────────────
 * 为什么不复用上面的 decideCompaction：那几条纯函数按 session surface 的 seq 工作，
 * 只有 DSH 原生 compaction 服务能用；而挂了 billion-context(ACP) 时原生服务被整行
 * disabled，适配器手里只剩 messages 数组。所以这一套按「真正要发出去的 body」量体、
 * 切线、折叠 —— 与发送口径完全一致，ACP 在不在都能兜住。
 */

/**
 * ACP 本地门的量体口径（billion-context #4111/#5613）：
 * token ≈ UTF-8 字节数 / 4 × 1.14。必须与那道 1M 本地门算出同一个数字，
 * 否则会出现「它判超窗 422、我们判没超」的分裂。
 */
export const CALIBRATED_TEXT_TOKEN_RATIO = 1.14

/** 单段文本/对象的 token 估计（data: URL 之类的大块二进制按占位计，不按 base64 计）。 */
export function estimateTextTokens(value) {
  let text
  if (typeof value === 'string') text = value
  else {
    try { text = JSON.stringify(value ?? '') } catch { text = String(value ?? '') }
  }
  // 内联图片的 base64 不是文本 token，按 1 个占位算，避免把 1 张图算成几万 token
  const slim = text.replace(/data:[^"]{200,}/g, 'data:<inline>')
  return Math.ceil((Buffer.byteLength(slim, 'utf8') / 4) * CALIBRATED_TEXT_TOKEN_RATIO)
}

const clampSpan = (value, min, max) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

/**
 * 规划一次「中段折叠」：头部 system 保留、尾部按 retainRatio 保留，中间整段折叠成一条摘要。
 *
 * 切线必须落在 role === 'user' 边界：切在 assistant(tool_calls) 与 tool 结果之间，
 * 上游会直接 400（tool_call 没有对应结果 / 结果没有对应调用）。
 */
export function planMessageFold({ messages, budgetTokens, retainRatio = 0.35, headKeep = 0, tokensOf = estimateTextTokens, totalTokens }) {
  const list = Array.isArray(messages) ? messages : []
  const budget = Number(budgetTokens) || 0
  const tokens = list.map(message => tokensOf(message))
  const total = typeof totalTokens === 'number' && Number.isFinite(totalTokens)
    ? totalTokens
    : tokens.reduce((sum, value) => sum + value, 0)
  if (budget <= 0 || total <= budget) return { fold: false, reason: 'under-budget', total, budget, start: 0, end: -1, dropped: 0, droppedTokens: 0, keptTokens: total }
  const retain = Math.floor(budget * clampSpan(retainRatio, 0.02, 0.95))
  let acc = 0
  let cut = list.length
  while (cut > headKeep && acc < retain) { cut -= 1; acc += tokens[cut] ?? 0 }
  // 切线往前推到最近的 user 边界，保证不切断 tool_call / tool_result 配对
  while (cut > headKeep && list[cut]?.role !== 'user') cut -= 1
  if (cut <= headKeep) return { fold: false, reason: 'no-user-boundary', total, budget, start: 0, end: -1, dropped: 0, droppedTokens: 0, keptTokens: total }
  let start = 0
  while (start < cut && list[start]?.role === 'system') start += 1
  const dropped = cut - start
  if (dropped < 2) return { fold: false, reason: 'too-little', total, budget, start: 0, end: -1, dropped: 0, droppedTokens: 0, keptTokens: total }
  const droppedTokens = tokens.slice(start, cut).reduce((sum, value) => sum + value, 0)
  return {
    fold: true,
    reason: 'over-budget',
    total,
    budget,
    start,
    end: cut - 1,
    dropped,
    droppedTokens,
    keptTokens: total - droppedTokens,
  }
}

/** 把一段消息渲染成给「压缩器」看的纯文本（角色前缀 + 正文），超长时从头尾各留一半。 */
export function renderFoldTranscript(messages, { maxChars = 120000 } = {}) {
  const parts = []
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = String(message?.role ?? 'unknown')
    const raw = message?.content
    let text = ''
    if (typeof raw === 'string') text = raw
    else if (Array.isArray(raw)) {
      text = raw.map(block => {
        if (block?.type === 'text') return String(block.text ?? '')
        if (block?.type === 'tool-call') return '[调用 ' + String(block.name ?? '') + ' ' + String(block.arguments ?? '').slice(0, 200) + ']'
        if (block?.type === 'tool-result') return '[工具结果]'
        return ''
      }).join('\n')
    }
    const trimmed = text.trim()
    if (trimmed === '') continue
    parts.push('### ' + role + '\n' + trimmed)
  }
  const transcript = parts.join('\n\n')
  if (transcript.length <= maxChars) return transcript
  const half = Math.floor(maxChars / 2)
  return transcript.slice(0, half) + '\n\n…（中间省略 ' + String(transcript.length - maxChars) + ' 字）…\n\n' + transcript.slice(-half)
}

/* ── 上下文水位策略：70% 找机会压、90% 必须压 ──────────────────────────────
 * 这是「自动压缩」的判定核心，被适配器在**每一次真实请求前**调用（不是等会话结束、
 * 也不是等 turn 结束）：长工具链一轮里会发几十次请求，每次都能重新量体、重新决定。
 *
 * 为什么水位分三档而不是一条线：
 *   - 低于 70%：完全不动。压缩会改写历史，没必要为了一点空间牺牲忠实度。
 *   - 70%–90%：找机会压（opportunistic）。仍然要压，但可以挑时机 —— 距上次折叠不足
 *     minIntervalMs，或新增内容还没到 growthTokens，就先压着不动，避免每个 step 都
 *     触发一次摘要调用（那会把免费额度耗在压缩上）。
 *   - ≥90%：必须压（forced）。不看间隔、不看增长，请求发出去之前一定先折叠一次。
 */
export const CONTEXT_POLICY_DEFAULTS = Object.freeze({
  opportunistic: 0.7,
  forced: 0.9,
  minIntervalMs: 90_000,
  growthTokens: 50_000,
  /** 三档各自把请求压到「墙」的多少：不动 > 机会档 > 强制档，越靠近墙压得越狠。 */
  keepBudgetRatio: 0.9,
  opportunisticBudgetRatio: 0.75,
  forcedBudgetRatio: 0.55,
})

/**
 * 决定这一次请求要不要折叠。
 *
 * @param {object} input
 * @param {number} input.totalTokens 这次请求按本地门口径估算的 token
 * @param {number} input.window      上报窗口
 * @param {number} input.wall        硬墙（min(窗口, 本地门)）
 * @param {number} [input.lastFoldAt] 上次成功折叠的时间戳
 * @param {number} [input.lastFoldTokens] 上次折叠后的请求体量
 * @param {number} [input.now]
 * @param {boolean} [input.hasRange] 是否存在可折叠的中段（不存在时 forced 也只能记为 no-range）
 * @param {object} [input.config]
 * @returns {{level:'ok'|'opportunistic'|'forced', fire:boolean, reason:string,
 *            ratio:number, budgetRatio:number, budgetTokens:number, limit:number}}
 */
export function decideContextPolicy(input = {}) {
  const config = { ...CONTEXT_POLICY_DEFAULTS, ...(input.config ?? {}) }
  const window = Number(input.window) > 0 ? Number(input.window) : 0
  const wall = Number(input.wall) > 0 ? Number(input.wall) : window
  const limit = window > 0 && wall > 0 ? Math.min(window, wall) : Math.max(window, wall)
  const total = Math.max(0, Number(input.totalTokens) || 0)
  const now = Number(input.now) > 0 ? Number(input.now) : Date.now()
  const lastFoldAt = Number(input.lastFoldAt) || 0
  const lastFoldTokens = Number(input.lastFoldTokens) || 0
  const hasRange = input.hasRange !== false
  const ratio = limit > 0 ? total / limit : 0
  const budgetOf = ratioOf => Math.max(24_000, Math.floor(limit * ratioOf))
  const base = { ratio, limit }
  if (ratio >= config.forced) {
    // 90% 是硬门槛：不看间隔、不看增长。压完目标就是 55%，正常情况下不会原地反复触发。
    return {
      ...base,
      level: 'forced',
      fire: hasRange,
      reason: hasRange ? 'forced-watermark' : 'forced-no-range',
      budgetRatio: config.forcedBudgetRatio,
      budgetTokens: budgetOf(config.forcedBudgetRatio),
    }
  }
  if (ratio >= config.opportunistic) {
    // 机会档的目标取「窗口的 75%」与「当前体量的 90%」中较小的那个：刚过 70% 时按比例少剪一点
    // （省一次摘要调用也够用），接近 90% 时剪到 75% 留出下一轮空间。
    const target = Math.max(24_000, Math.min(budgetOf(config.opportunisticBudgetRatio), Math.floor(total * 0.9)))
    const budget = { ...base, level: 'opportunistic', budgetRatio: Number((limit > 0 ? target / limit : 0).toFixed(4)), budgetTokens: target }
    if (!hasRange) return { ...budget, fire: false, reason: 'opportunistic-no-range' }
    if (lastFoldAt > 0 && now - lastFoldAt < config.minIntervalMs) {
      return { ...budget, fire: false, reason: 'opportunistic-wait-interval' }
    }
    if (lastFoldAt > 0 && total - lastFoldTokens < config.growthTokens) {
      return { ...budget, fire: false, reason: 'opportunistic-wait-growth' }
    }
    return { ...budget, fire: true, reason: 'opportunistic-watermark' }
  }
  return {
    ...base,
    level: 'ok',
    fire: false,
    reason: 'below-watermark',
    budgetRatio: config.keepBudgetRatio,
    budgetTokens: budgetOf(config.keepBudgetRatio),
  }
}

/**
 * 增量折叠：把「上一次已经折过的摘要」与「这次新折出来的摘要」合并成一份。
 *
 * 为什么需要它：请求级折叠不改写宿主的会话历史 —— 下一次请求仍会带着完整历史进来，
 * 切线只会越走越远。若每次都把整段中段重新摘要一遍，70% 以上每个 step 都要白烧一次
 * 上游调用，而且同一段历史会被反复改写（越改越失真）。这里只把「上次折到哪之后新增
 * 的那几条」送去摘要，再与前一份摘要拼接，既省调用也保住前面的细节。
 *
 * merged 超过 maxChars 时退回「把合并结果整体再压一次」的调用方路径（返回 trimmed=false）。
 */
export function mergeFoldSummaries(previous, next, { maxChars = 6000 } = {}) {
  const head = String(previous ?? '').trim()
  const tail = String(next ?? '').trim()
  if (head === '') return { text: tail, trimmed: true }
  if (tail === '') return { text: head, trimmed: true }
  const merged = head + '\n\n（后续新增）\n' + tail
  if (merged.length <= maxChars) return { text: merged, trimmed: true }
  return { text: merged, trimmed: false }
}

/**
 * 判断「上一次折叠的前缀是否仍然是这次消息数组的前缀」。
 *
 * 只比对折叠边界上那一条（角色 + 量体 token）与首条：请求级折叠从不改写 prefix，
 * 会话里真正改写历史的只有压缩服务本身 —— 那种情况下它会连边界一起换掉，比对必然失败，
 * 我们就退回整段重摘要（正确性优先于省钱）。
 */
export function foldPrefixStillValid({ messages, previous }) {
  if (previous === null || typeof previous !== 'object') return false
  const count = Number(previous.count) || 0
  const list = Array.isArray(messages) ? messages : []
  if (count <= 0 || count > list.length) return false
  const anchor = list[count - 1]
  if (anchor === undefined) return false
  if (String(anchor?.role ?? '') !== String(previous.lastRole ?? '')) return false
  return estimateTextTokens(anchor) === Number(previous.lastTokens)
}
