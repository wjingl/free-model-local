// 增量模块：免费模型动态调度器（不改变原 forward/dsh 接口）。
// - 动态发现 /v1/models，按能力标签 + 运行时视觉探活归类（不写死模型 ID）
// - 文本/视觉分池打分，按 能力匹配 → 成功率 → 延迟 → 冷却状态 选择
// - 指数退避冷却 + 熔断 + 半开重试 + 并发上限
// - /scheduler/health、/scheduler/route、/scheduler/discover 可观测端点
// - 独立监听端口，作为 OpenAI 兼容代理使用；原服务端口与 dsh 路径完全不变
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'

export const DEFAULT_CONFIG = {
  enabled: true,
  portOffset: 1,
  port: 0,
  upstreamTimeoutMs: 60000,
  discovery: {
    intervalMs: 10 * 60_000,
    timeoutMs: 12_000,
    visionProbe: true,
    visionProbeTtlMs: 6 * 60 * 60_000,
    // 限制每轮视觉探活数量，避免启动时把免费池当成压测目标。
    maxVisionProbes: 6,
    probeConcurrency: 4,
    longContextTokens: 32768,
    /** 启动时是否做文本探活；为控制免费额度消耗，仍只探活 probesPerCycle 个。 */
    textProbeOnStartup: true
  },
  health: {
    // 默认 10 分钟一轮、每轮 3 个模型，降低免费池额度与限流压力。
    intervalMs: 600_000,
    timeoutMs: 15_000,
    windowSize: 20,
    probeMaxTokens: 4,
    probesPerCycle: 3
  },
  cooldown: {
    baseMs: 5_000,
    factor: 2,
    maxMs: 5 * 60_000,
    openAfterConsecutiveFailures: 3,
    halfOpenAfterMs: 60_000
  },
  routing: {
    weights: { capability: 0.4, success: 0.3, latency: 0.2, cooldown: 0.1, provider: 0 },
    maxConcurrency: 4,
    latencyBudgetMs: 30_000,
    requestTimeoutMs: 60_000,
    maxAttempts: 3,
    prefer: 'none'
  },
  providers: []
}

const VISION_PROBE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const deepMerge = (base, patch) => {
  if (!patch || typeof patch !== 'object') return base
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object'
      ? deepMerge(base[k], v)
      : v
  }
  return out
}

const nowIso = () => new Date().toISOString()
const round = n => Math.round(n * 10) / 10

function pct(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

async function timedFetch(url, options, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function readConfig(dataDir, upstreamBaseUrl, override = null) {
  const file = path.join(dataDir, 'scheduler.config.json')
  let saved = {}
  if (fs.existsSync(file)) {
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { saved = {} }
  }
  const base = {
    ...DEFAULT_CONFIG,
    providers: upstreamBaseUrl ? [{ id: 'remote', kind: 'openai', baseUrl: upstreamBaseUrl, enabled: true }] : [],
    upstream: upstreamBaseUrl ? { baseUrl: upstreamBaseUrl } : {}
  }
  const merged = deepMerge(deepMerge(base, saved), override || {})
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, JSON.stringify(merged, null, 2), 'utf8') } catch { }
  }
  return { config: merged, file }
}

export async function createScheduler({
  dataDir,
  upstreamBaseUrl = '',
  key = '',
  logger = console,
  host = '127.0.0.1',
  port = null,
  basePort = 0,
  config: override = null
} = {}) {
  const { config, file: configFile } = readConfig(dataDir, upstreamBaseUrl, override)
  const listenPort = Number.isInteger(port) && port >= 0
    ? port
    : (Number.isInteger(config.port) && config.port > 0
        ? config.port
        : (basePort > 0 ? basePort + (Number.isInteger(config.portOffset) ? config.portOffset : 1) : 0))
  const providers = (config.providers || []).filter(p => p.enabled !== false && p.baseUrl).map(p => ({
    ...p,
    baseUrl: p.baseUrl.replace(/\/$/, ''),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
  }))
  if (!providers.length) throw new Error('scheduler 没有可用 provider')

  const models = new Map()
  const decisions = []
  const activeCount = new Map()
  const startedAt = Date.now()
  let discoveryTimer = null
  let healthTimer = null
  let stateTimer = null
  let discovering = null
  let lastDiscoveryAt = null
  let lastHealthAt = null
  let closing = false

  const stateFile = path.join(dataDir, 'scheduler-state.json')
  const logFile = path.join(dataDir, 'scheduler.log')
  // 这条日志是 append-only 排障流水，长期运行会一直涨（实测 1.1MB）。超过上限滚成
  // scheduler.log.1（只留一代），滚动失败也继续追加 —— 丢日志可以，丢调度不行。
  const logMaxBytes = Math.max(64 * 1024, Number(config.log?.maxBytes) || 4 * 1024 * 1024)
  let logBytes = 0
  try { logBytes = fs.statSync(logFile).size } catch { logBytes = 0 }

  const rotateLog = () => {
    try { fs.renameSync(logFile, `${logFile}.1`) } catch { /* 滚不动就继续追加 */ }
    logBytes = 0
  }

  const log = (message, extra = null) => {
    const line = `${nowIso()} ${message}${extra ? ' ' + JSON.stringify(extra) : ''}`
    if (logBytes > logMaxBytes) rotateLog()
    try {
      fs.appendFileSync(logFile, line + '\n')
      logBytes += Buffer.byteLength(line) + 1
    } catch { }
    logger.info?.(`scheduler: ${message}`)
  }

  const getModel = (provider, id) => {
    const key = `${provider.id}:${id}`
    if (!models.has(key)) {
      models.set(key, {
        key, id, provider: provider.id, providerKind: provider.kind || 'openai',
        capabilities: new Set(['text']),
        contextWindow: 0,
        stats: {
          success: 0, fail: 0, latencies: [], failures: [], lastFailure: null,
          consecutiveFailures: 0, cooldownUntil: 0, circuit: 'closed', halfOpenAt: 0,
          lastProbeAt: 0, lastVisionProbeAt: 0, lastError: null
        }
      })
    }
    return models.get(key)
  }

  const providerFor = model => providers.find(p => p.id === model.provider) || providers[0]

  function recordSuccess(model, ms, source = 'chat') {
    const s = model.stats
    s.success++
    s.consecutiveFailures = 0
    s.cooldownUntil = 0
    s.circuit = 'closed'
    s.halfOpenAt = 0
    if (typeof ms === 'number') {
      s.latencies.push({ at: Date.now(), ms, source })
      if (s.latencies.length > config.health.windowSize) s.latencies.shift()
    }
  }

  function recordFailure(model, error, source = 'chat') {
    const s = model.stats
    s.fail++
    s.consecutiveFailures++
    s.lastFailure = Date.now()
    const cause = error?.cause?.code || error?.cause?.message
    s.lastError = `${String(error?.message || error)}${cause ? ` (${cause})` : ''}`.slice(0, 180)
    s.failures.push({ at: s.lastFailure, error: s.lastError, source })
    if (s.failures.length > config.health.windowSize) s.failures.shift()
    const c = config.cooldown
    const cd = Math.min(c.maxMs, c.baseMs * Math.pow(c.factor, Math.max(0, s.consecutiveFailures - 1)))
    s.cooldownUntil = Date.now() + cd
    const opened = s.consecutiveFailures >= c.openAfterConsecutiveFailures
    if (opened) {
      s.circuit = 'open'
      s.halfOpenAt = Date.now() + c.halfOpenAfterMs
    }
    // 只记录首次失败与熔断，避免周期性探活把日志刷满；完整计数在 /scheduler/health。
    if (s.consecutiveFailures === 1 || opened) {
      log(`failure ${model.provider}/${model.id}`, { error: s.lastError, consecutive: s.consecutiveFailures, cooldownMs: cd, circuit: s.circuit })
    }
  }

  function availability(model, at = Date.now()) {
    const s = model.stats
    if (s.circuit === 'open') {
      if (at >= s.halfOpenAt) { s.circuit = 'half-open'; return { available: true, state: 'half-open', waitMs: 0 } }
      return { available: false, state: 'open', waitMs: s.halfOpenAt - at }
    }
    if (s.cooldownUntil > at) return { available: false, state: 'cooldown', waitMs: s.cooldownUntil - at }
    return { available: true, state: s.circuit === 'half-open' ? 'half-open' : 'closed', waitMs: 0 }
  }

  function latencyStats(model) {
    const list = model.stats.latencies.map(x => x.ms).sort((a, b) => a - b)
    return {
      count: list.length,
      p50: list.length ? round(pct(list, 50)) : null,
      p95: list.length ? round(pct(list, 95)) : null
    }
  }

  function successRate(model) {
    const s = model.stats
    return (s.success + 1) / (s.success + s.fail + 2)
  }

  function classifyFromMeta(row, model) {
    const modalities = [
      ...(Array.isArray(row?.modalities) ? row.modalities : []),
      ...(Array.isArray(row?.capabilities) ? row.capabilities : []),
      ...(Array.isArray(row?.architecture?.input_modalities) ? row.architecture.input_modalities : []),
      ...(Array.isArray(row?.input_modalities) ? row.input_modalities : [])
    ].map(x => String(x).toLowerCase())
    const declared = Array.isArray(row?.capabilities)
      ? row.capabilities.map(x => String(x).toLowerCase()).filter(x => x === 'text' || x === 'vision')
      : []
    if (declared.length) {
      model.capabilities = new Set(declared)
    }
    const explicitVision = row?.vision === true || modalities.some(m => m.includes('image') || m.includes('vision'))
    if (explicitVision) model.capabilities.add('vision')
    const ctx = Number(row?.context_window ?? row?.contextWindow ?? row?.context_length ?? 0)
    if (ctx) model.contextWindow = ctx
    if (ctx >= config.discovery.longContextTokens) model.capabilities.add('long-context')
    return { explicitVision, ctx }
  }

  async function probe(model, task = 'text', timeoutMs = config.health.timeoutMs) {
    if (closing) return { ok: false, skipped: true, task }
    const provider = providerFor(model)
    const messages = task === 'vision'
      ? [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK' }, { type: 'image_url', image_url: { url: VISION_PROBE_PNG } }] }]
      : [{ role: 'user', content: 'Reply with OK' }]
    const started = Date.now()
    try {
      const res = await timedFetch(`${provider.baseUrl}/chat/completions`, {
        method: 'POST', headers: provider.headers,
        body: JSON.stringify({ model: model.id, messages, max_tokens: config.health.probeMaxTokens, temperature: 0, stream: false })
      }, timeoutMs)
      const text = await res.text()
      if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 100)}`)
      const ms = Date.now() - started
      recordSuccess(model, ms, task)
      if (task === 'vision') {
        model.capabilities.add('vision')
        model.stats.lastVisionProbeAt = Date.now()
      }
      model.stats.lastProbeAt = Date.now()
      return { ok: true, ms, task }
    } catch (error) {
      recordFailure(model, error, task)
      model.stats.lastProbeAt = Date.now()
      if (task === 'vision') model.stats.lastVisionProbeAt = Date.now()
      return { ok: false, ms: Date.now() - started, task, error: String(error?.message || error) }
    }
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length)
    let idx = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++
        out[i] = await fn(items[i], i)
      }
    })
    await Promise.all(workers)
    return out
  }

  async function discover(reason = 'interval') {
    if (closing) return null
    if (discovering) return discovering
    const started = Date.now()
    discovering = (async () => {
      let total = 0
      for (const provider of providers) {
        try {
          const res = await timedFetch(`${provider.baseUrl}/models`, { headers: provider.headers }, config.discovery.timeoutMs)
          const text = await res.text()
          if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 80)}`)
          const json = JSON.parse(text)
          const rows = json.data || json.models || []
          if (!Array.isArray(rows)) throw new Error('/v1/models 返回格式不是数组')
          for (const row of rows) {
            if (!row?.id) continue
            const model = getModel(provider, String(row.id))
            model.rawMeta = { context_window: row.context_window ?? row.contextWindow ?? null, owned_by: row.owned_by ?? null }
            classifyFromMeta(row, model)
            total++
          }
          log(`discovered ${rows.length} models from ${provider.id}`, { reason })
        } catch (error) {
          log(`discovery failed for ${provider.id}`, { error: String(error?.message || error) })
        }
      }
      lastDiscoveryAt = Date.now()

      // 运行时视觉探活：只有元数据未显式声明 vision 的模型才需要
      if (config.discovery.visionProbe) {
        const ttl = config.discovery.visionProbeTtlMs
        const candidates = [...models.values()]
          .filter(m => !m.capabilities.has('vision') && (!m.stats.lastVisionProbeAt || Date.now() - m.stats.lastVisionProbeAt > ttl))
          .slice(0, config.discovery.maxVisionProbes)
        await mapLimit(candidates, config.discovery.probeConcurrency, m => probe(m, 'vision', config.discovery.timeoutMs))
        log(`vision probes ${candidates.length}`, { pass: candidates.filter(m => m.capabilities.has('vision')).length })
      }

      // 文本轻量探活：启动与后续都只取少量轮转样本
      const all = [...models.values()]
      const targets = reason === 'startup'
        ? (config.discovery.textProbeOnStartup ? all.slice(0, config.health.probesPerCycle) : [])
        : all
          .filter(m => !m.stats.lastProbeAt || Date.now() - m.stats.lastProbeAt > config.health.intervalMs)
          .slice(0, config.health.probesPerCycle)
      if (targets.length) await mapLimit(targets, config.discovery.probeConcurrency, m => probe(m, 'text', config.health.timeoutMs))
      lastHealthAt = Date.now()
      log('discovery cycle complete', { models: models.size, totalRows: total, ms: Date.now() - started })
      scheduleStateWrite()
    })().finally(() => { discovering = null })
    return discovering
  }

  function capabilitiesOf(model) {
    return [...model.capabilities]
  }

  function scoreModel(model, task, at = Date.now()) {
    const av = availability(model, at)
    const w = config.routing.weights
    const latency = latencyStats(model)
    const capability = task === 'vision'
      ? (model.capabilities.has('vision') ? 1 : 0)
      : (model.capabilities.has('text') ? 1 : 0) + (model.capabilities.has('long-context') ? 0.15 : 0)
    const success = successRate(model)
    const latencyScore = latency.p50 == null ? 0.5 : Math.max(0, 1 - Math.min(latency.p50, config.routing.latencyBudgetMs) / config.routing.latencyBudgetMs)
    const cooldown = av.available ? 1 : 0
    const active = activeCount.get(model.key) || 0
    const concurrencyPenalty = active >= config.routing.maxConcurrency ? -0.25 : 0
    const providerPref = config.routing.prefer === 'local'
      ? (model.provider === 'local' ? 1 : 0)
      : config.routing.prefer === 'remote' ? (model.provider === 'remote' ? 1 : 0) : 0
    const score = capability * w.capability + success * w.success + latencyScore * w.latency +
      cooldown * w.cooldown + providerPref * (w.provider || 0) + concurrencyPenalty
    return {
      model: `${model.provider}/${model.id}`,
      provider: model.provider,
      id: model.id,
      key: model.key,
      score: round(score * 1000) / 1000,
      components: {
        capability: round(capability * 100) / 100,
        success: round(success * 100) / 100,
        latency: round(latencyScore * 100) / 100,
        latencyP50: latency.p50,
        latencyP95: latency.p95,
        cooldown: round(cooldown * 100) / 100,
        provider: round(providerPref * 100) / 100,
        active,
        concurrencyPenalty
      },
      capabilities: capabilitiesOf(model),
      availability: av.state,
      cooldownMs: av.waitMs,
      consecutiveFailures: model.stats.consecutiveFailures,
      lastError: model.stats.lastError
    }
  }

  function route(task = 'text', { exclude = new Set() } = {}) {
    const at = Date.now()
    const pool = [...models.values()].filter(m => task === 'vision' ? m.capabilities.has('vision') : m.capabilities.has('text'))
    const candidates = pool.filter(m => !exclude.has(m.key)).map(m => scoreModel(m, task, at))
      .sort((a, b) => b.score - a.score)
    const selected = candidates.find(c => c.availability !== 'open' && c.cooldownMs === 0)
    return {
      at: nowIso(),
      task,
      selected: selected || null,
      candidates: candidates.slice(0, 8),
      poolSize: pool.length,
      excluded: [...exclude],
      reason: selected
        ? `${task} 池 ${pool.length} 个，按 能力(${selected.components.capability}) → 成功率(${selected.components.success}) → P50(${selected.components.latencyP50 == null ? 'n/a' : selected.components.latencyP50 + 'ms'}) → 冷却(${selected.availability}) 选出 ${selected.model}`
        : `无可用的 ${task} 模型（冷却/熔断/并发都受限）`
    }
  }

  function rememberDecision(decision, attempts = null) {
    const entry = { ...decision, attempts, decidedAt: nowIso() }
    decisions.push(entry)
    if (decisions.length > 60) decisions.shift()
    scheduleStateWrite()
    return entry
  }

  function scheduleStateWrite() {
    if (stateTimer) return
    stateTimer = setTimeout(() => {
      stateTimer = null
      try {
        const payload = {
          generatedAt: nowIso(),
          uptimeMs: Date.now() - startedAt,
          configFile,
          providers: providers.map(p => ({ id: p.id, baseUrl: p.baseUrl, kind: p.kind })),
          lastDiscoveryAt: lastDiscoveryAt ? new Date(lastDiscoveryAt).toISOString() : null,
          lastHealthAt: lastHealthAt ? new Date(lastHealthAt).toISOString() : null,
          models: [...models.values()].map(m => ({
            model: `${m.provider}/${m.id}`,
            capabilities: capabilitiesOf(m),
            contextWindow: m.contextWindow,
            stats: { ...m.stats, latencies: undefined, failures: m.stats.failures.slice(-3) },
            latency: latencyStats(m),
            successRate: round(successRate(m) * 100) / 100,
            availability: availability(m).state,
            cooldownMs: availability(m).waitMs
          })),
          decisions: decisions.slice(-10)
        }
        fs.writeFileSync(stateFile, JSON.stringify(payload, null, 2), 'utf8')
      } catch { }
    }, 250)
    stateTimer.unref?.()
  }

  function detectTask(body) {
    if (body?.task === 'vision' || body?.task === 'text') return body.task
    const messages = Array.isArray(body?.messages) ? body.messages : []
    for (const m of messages) {
      if (Array.isArray(m?.content)) {
        if (m.content.some(part => part?.type === 'image_url' || part?.type === 'input_image' || part?.image_url)) return 'vision'
      }
    }
    return 'text'
  }

  async function execute(body, { task = detectTask(body), timeoutMs = config.routing.requestTimeoutMs, maxAttempts = config.routing.maxAttempts } = {}) {
    const tried = new Set()
    const attempts = []
    for (let i = 0; i < maxAttempts; i++) {
      const decision = route(task, { exclude: tried })
      if (!decision.selected) {
        rememberDecision(decision, attempts)
        throw Object.assign(new Error(decision.reason), { attempts, decision })
      }
      const model = models.get(decision.selected.key)
      const provider = providerFor(model)
      const started = Date.now()
      activeCount.set(model.key, (activeCount.get(model.key) || 0) + 1)
      try {
        const payload = { ...body, model: model.id }
        delete payload.task
        const res = await timedFetch(`${provider.baseUrl}/chat/completions`, {
          method: 'POST', headers: provider.headers, body: JSON.stringify(payload)
        }, timeoutMs)
        if (!res.ok) {
          const text = await res.text()
          throw new Error(`${res.status} ${text.slice(0, 120)}`)
        }
        const ms = Date.now() - started
        recordSuccess(model, ms, 'chat')
        activeCount.set(model.key, Math.max(0, (activeCount.get(model.key) || 1) - 1))
        attempts.push({ model: `${model.provider}/${model.id}`, ok: true, ms, status: res.status })
        const remembered = rememberDecision({ ...decision, reason: `${decision.reason}；实际耗时 ${ms}ms` }, attempts)
        return { res, model, decision: remembered, attempts, tried }
      } catch (error) {
        activeCount.set(model.key, Math.max(0, (activeCount.get(model.key) || 1) - 1))
        recordFailure(model, error, 'chat')
        attempts.push({ model: `${model.provider}/${model.id}`, ok: false, ms: Date.now() - started, error: String(error?.message || error).slice(0, 160) })
        tried.add(model.key)
      }
    }
    const decision = route(task)
    rememberDecision(decision, attempts)
    throw Object.assign(new Error(`所有候选模型均失败（${attempts.length} 次尝试）`), { attempts, decision })
  }

  /* ---------------- HTTP ---------------- */

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}`)
    const json = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Scheduler-Task' })
      res.end(JSON.stringify(payload))
    }
    const readBody = () => new Promise((resolve, reject) => {
      let data = ''
      req.on('data', c => { data += c; if (data.length > 10 * 1024 * 1024) { reject(new Error('body too large')); req.destroy() } })
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (e) { reject(e) } })
      req.on('error', reject)
    })

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Scheduler-Task', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' })
      return res.end()
    }

    try {
      if (url.pathname === '/scheduler/health' || url.pathname === '/health') {
        const at = Date.now()
        return json(200, {
          ok: true,
          service: 'free-model-local-scheduler',
          uptimeMs: at - startedAt,
          configFile,
          providers: providers.map(p => ({ id: p.id, baseUrl: p.baseUrl })),
          lastDiscoveryAt: lastDiscoveryAt ? new Date(lastDiscoveryAt).toISOString() : null,
          lastHealthAt: lastHealthAt ? new Date(lastHealthAt).toISOString() : null,
          modelCount: models.size,
          models: [...models.values()].map(m => ({
            model: `${m.provider}/${m.id}`,
            capabilities: capabilitiesOf(m),
            contextWindow: m.contextWindow,
            latency: latencyStats(m),
            successRate: round(successRate(m) * 100) / 100,
            success: m.stats.success,
            fail: m.stats.fail,
            consecutiveFailures: m.stats.consecutiveFailures,
            lastFailure: m.stats.lastFailure ? new Date(m.stats.lastFailure).toISOString() : null,
            lastError: m.stats.lastError,
            availability: availability(m).state,
            cooldownMs: availability(m).waitMs,
            circuit: m.stats.circuit
          })),
          decisions: decisions.slice(-8)
        })
      }
      if (url.pathname === '/scheduler/route') {
        const body = req.method === 'POST' ? await readBody() : {}
        const task = body.task === 'vision' ? 'vision' : 'text'
        return json(200, { ok: true, decision: route(task) })
      }
      if (url.pathname === '/scheduler/discover' && req.method === 'POST') {
        await discover('manual')
        return json(200, { ok: true, modelCount: models.size, lastDiscoveryAt: new Date(lastDiscoveryAt).toISOString() })
      }
      if (url.pathname === '/v1/models') {
        const provider = providers[0]
        const upstream = await timedFetch(`${provider.baseUrl}/models`, { headers: provider.headers }, config.discovery.timeoutMs)
        const text = await upstream.text()
        res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' })
        return res.end(text)
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        const body = await readBody()
        const task = req.headers['x-scheduler-task'] === 'vision' ? 'vision' : detectTask(body)
        const result = await execute(body, { task })
        res.writeHead(result.res.status, {
          'Content-Type': result.res.headers.get('content-type') || 'application/json',
          'X-Scheduler-Model': `${result.model.provider}/${result.model.id}`,
          'X-Scheduler-Task': task,
          'X-Scheduler-Attempts': String(result.attempts.length),
          'X-Scheduler-Decision': encodeURIComponent(JSON.stringify({ selected: result.decision.selected?.model, candidates: result.decision.candidates?.slice(0, 3), attempts: result.attempts }))
        })
        if (result.res.body) {
          for await (const chunk of result.res.body) res.write(chunk)
        }
        return res.end()
      }
      return json(404, { ok: false, error: `not found: ${url.pathname}` })
    } catch (error) {
      return json(error.attempts ? 503 : 500, { ok: false, error: String(error?.message || error), attempts: error.attempts || null })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, host, () => resolve())
  })
  const actualPort = server.address().port

  // 异步引导，不阻塞原 standalone 服务启动
  void discover('startup')
  discoveryTimer = setInterval(() => { void discover('interval') }, config.discovery.intervalMs)
  discoveryTimer.unref?.()
  healthTimer = setInterval(() => {
    if (closing) return
    const all = [...models.values()]
    const targets = all
      .filter(m => !m.stats.lastProbeAt || Date.now() - m.stats.lastProbeAt > config.health.intervalMs)
      .sort((a, b) => (a.stats.lastProbeAt || 0) - (b.stats.lastProbeAt || 0))
      .slice(0, config.health.probesPerCycle)
    if (targets.length) mapLimit(targets, config.discovery.probeConcurrency, m => probe(m, 'text', config.health.timeoutMs)).then(() => { lastHealthAt = Date.now() })
  }, config.health.intervalMs)
  healthTimer.unref?.()

  log('scheduler started', { port: actualPort, providers: providers.map(p => p.id), upstream: providers[0]?.baseUrl })

  return {
    port: actualPort,
    url: `http://${host === '::1' ? '[::1]' : host}:${actualPort}`,
    config,
    configFile,
    stateFile,
    logFile,
    discover: () => discover('manual'),
    route,
    execute,
    getState: () => ({ models: [...models.values()].map(m => ({ ...m, stats: { ...m.stats } })), decisions: [...decisions] }),
    close() {
      if (closing) return closing
      closing = (async () => {
        clearInterval(discoveryTimer)
        clearInterval(healthTimer)
        if (stateTimer) clearTimeout(stateTimer)
        await new Promise(resolve => server.close(resolve))
        scheduleStateWrite()
      })()
      return closing
    }
  }
}

export default createScheduler
