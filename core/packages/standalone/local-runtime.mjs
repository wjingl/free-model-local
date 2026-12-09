// 本地模型生命周期管理器（增量模块，不影响原有 forward / dsh 路径）。
// - 懒加载：首次请求才 spawn 独立 Python 子进程，默认不预热
// - 空闲卸载：idleUnloadSec 后终止子进程并等待退出，主进程 RSS 回落
// - 并发排队：maxConcurrent + maxQueue + queueTimeoutMs，避免打爆内存
// - 预算守门：maxModelBytes / memoryBudgetMB / 规模档位白名单
// - 纯规则兜底：没有本地模型或超预算时返回规则结果（kind=rules）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'

export const ROOT = path.resolve(import.meta.dirname, '../../..')

export const DEFAULT_LOCAL_RUNTIME_CONFIG = {
  enabled: true,
  host: '127.0.0.1',
  port: 18911,
  // 子进程必须监听不同端口，否则会与生命周期服务自身端口冲突。
  providerPort: 0,
  providerPortOffset: 1,
  preload: false,
  idleUnloadSec: 300,
  maxConcurrent: 1,
  maxQueue: 4,
  queueTimeoutMs: 15_000,
  loadTimeoutMs: 120_000,
  unloadTimeoutMs: 5_000,
  maxModelBytes: 1024 * 1024 * 1024,
  memoryBudgetMB: 4096,
  allowedTiers: ['tiny', 'small'],
  pythonPath: 'python',
  providerScript: 'tools/local-provider.py',
  defaultModelId: 'qwen2.5-0.5b-instruct-local',
  logFile: 'data/local-runtime.log',
  stateFile: 'data/local-runtime-state.json',
  tiers: {
    tiny: { maxParamsB: 0.3, maxBytes: 300 * 1024 * 1024, label: '≤0.3B / ≤300MB' },
    small: { maxParamsB: 1, maxBytes: 1024 * 1024 * 1024, label: '≤1B / ≤1GB' },
    base: { maxParamsB: 3, maxBytes: 3 * 1024 * 1024 * 1024, label: '≤3B / ≤3GB（需显式放行）' }
  },
  models: [
    {
      id: 'qwen2.5-0.5b-instruct-local',
      kind: 'hf',
      tier: 'small',
      paramsB: 0.49,
      quant: 'fp32',
      bytes: 999588589,
      contextWindow: 32768,
      path: process.env.FREE_MODEL_LOCAL_HF_DIR ?? ''
    },
    {
      id: 'rules-only-local',
      kind: 'rules',
      tier: 'tiny',
      paramsB: 0,
      quant: 'none',
      bytes: 0,
      contextWindow: 0
    }
  ]
}

const RULE_EMOTIONS = [
  [/博士|毕业|论文|答辩/, 'doctor', ['mortarboard', 'glasses', 'book']],
  [/晚安|睡觉|困|熬夜/, 'night', ['moon', 'zzz']],
  [/摸鱼|划水|带薪/, 'slack', ['fish']],
  [/emo|难过|伤心|失落/i, 'emo', []],
  [/发疯|崩溃|抓狂/, 'crazy', ['spiral']],
  [/生日|蛋糕|庆祝/, 'birthday', ['cake']],
  [/下雨|雨天|淋雨/, 'rainy', ['rain']],
  [/无语|沉默|汗/, 'speechless', ['sweat']],
  [/开心|高兴|笑/, 'happy', []],
  [/生气|怒|气死/, 'angry', ['anger']]
]

function rulesCompletion(messages) {
  const text = messages.map(m => typeof m.content === 'string' ? m.content : '').join(' ').slice(-400)
  let hit = null
  for (const [re, emotion, prop] of RULE_EMOTIONS) {
    if (re.test(text)) { hit = { emotion, prop }; break }
  }
  const intensity = /超级|非常|特别|极其/.test(text) ? 3 : /有点|稍微|略/.test(text) ? 1 : 2
  const payload = hit
    ? { emotion: hit.emotion, prop: hit.prop, intensity, rule: 'keyword-rules' }
    : { emotion: 'neutral', prop: [], intensity, rule: 'keyword-rules-fallback' }
  return {
    content: JSON.stringify(payload),
    usage: { prompt_tokens: text.length, completion_tokens: 12, total_tokens: text.length + 12, inferenceMs: 0 }
  }
}

function rssMbOf(pid) {
  if (!pid) return null
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
      const m = out.match(/"([^"]+)","(\d+)","[^"]*","[^"]*","([^"]+)"/)
      if (!m) return null
      const kb = Number(String(m[3]).replace(/[^\d]/g, ''))
      return Math.round((kb / 1024) * 10) / 10
    }
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })
    return Math.round((Number(out.trim()) / 1024) * 10) / 10
  } catch { return null }
}

const nowIso = () => new Date().toISOString()

function readConfig(dataDir) {
  const file = path.join(dataDir, 'local-runtime.config.json')
  let saved = {}
  if (fs.existsSync(file)) {
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { saved = {} }
  } else {
    try { fs.writeFileSync(file, JSON.stringify(DEFAULT_LOCAL_RUNTIME_CONFIG, null, 2), 'utf8') } catch { }
  }
  return { ...DEFAULT_LOCAL_RUNTIME_CONFIG, ...saved, tiers: { ...DEFAULT_LOCAL_RUNTIME_CONFIG.tiers, ...(saved.tiers || {}) } }
}

export function createLocalRuntime({ dataDir, logger = console, config: override = null } = {}) {
  const base = readConfig(dataDir)
  const config = override ? { ...base, ...override, tiers: { ...base.tiers, ...(override.tiers || {}) } } : base
  const childPort = config.providerPort > 0 ? config.providerPort : config.port + (config.providerPortOffset || 1)
  if (childPort === config.port) throw new Error('provider 端口不能与生命周期服务端口相同')
  config.providerPort = childPort
  const logFile = path.join(dataDir, 'local-runtime.log')
  const stateFile = path.join(dataDir, 'local-runtime-state.json')

  const state = {
    service: 'local-runtime',
    loaded: false,
    loading: false,
    model: null,
    pid: null,
    childRssMB: null,
    mainRssMB: null,
    active: 0,
    queued: 0,
    queuePeak: 0,
    loads: 0,
    unloads: 0,
    rejects: 0,
    fallbacks: 0,
    requests: 0,
    lastLoadAt: null,
    lastUnloadAt: null,
    lastLoadMs: null,
    lastUnloadMs: null,
    lastError: null,
    startedAt: nowIso()
  }
  const recent = { loads: [], unloads: [], rejections: [] }

  let child = null
  let idleTimer = null
  let loadingPromise = null
  let server = null
  let waiters = []
  let closing = false

  const log = (message, extra = null) => {
    const line = `${nowIso()} ${message}${extra ? ' ' + JSON.stringify(extra) : ''}`
    try { fs.appendFileSync(logFile, line + '\n') } catch { }
    logger.info?.(`local-runtime: ${message}`)
  }

  const snapshot = () => {
    state.mainRssMB = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
    state.childRssMB = child && child.pid ? rssMbOf(child.pid) : null
    return { ...state, queued: waiters.length, config: { ...config, models: config.models } }
  }

  const persist = () => {
    try { fs.writeFileSync(stateFile, JSON.stringify({ ...snapshot(), recent }, null, 2), 'utf8') } catch { }
  }

  const modelById = id => config.models.find(m => m.id === id) || null

  function gate(modelId) {
    const model = modelById(modelId || config.defaultModelId)
    if (!model) throw Object.assign(new Error(`未知本地模型：${modelId}`), { code: 'UNKNOWN_MODEL' })
    if (model.kind === 'rules') return { model, passthrough: true }
    const tier = config.tiers[model.tier]
    if (!config.allowedTiers.includes(model.tier)) {
      throw Object.assign(new Error(`规模档位 ${model.tier} 未放行（allowedTiers=${config.allowedTiers.join(',')}）`), { code: 'TIER_NOT_ALLOWED' })
    }
    if (tier && model.bytes > tier.maxBytes) {
      throw Object.assign(new Error(`模型体积 ${model.bytes} 超过档位 ${model.tier} 上限 ${tier.maxBytes}`), { code: 'TIER_BYTES_EXCEEDED' })
    }
    if (model.bytes > config.maxModelBytes) {
      throw Object.assign(new Error(`模型体积 ${model.bytes} 超过 maxModelBytes=${config.maxModelBytes}`), { code: 'MODEL_TOO_LARGE' })
    }
    const estimatedMb = Math.round(model.bytes / 1024 / 1024) + 512
    if (estimatedMb > config.memoryBudgetMB) {
      throw Object.assign(new Error(`预估内存 ${estimatedMb}MB 超过 memoryBudgetMB=${config.memoryBudgetMB}`), { code: 'MEMORY_BUDGET_EXCEEDED' })
    }
    return { model, passthrough: false }
  }

  function resetIdle() {
    if (idleTimer) clearTimeout(idleTimer)
    if (config.preload || config.idleUnloadSec <= 0) return
    idleTimer = setTimeout(() => { unload('idle').catch(() => { }) }, config.idleUnloadSec * 1000)
    idleTimer.unref?.()
  }

  async function load(modelId, reason = 'request') {
    const { model, passthrough } = gate(modelId)
    if (passthrough) return { model, rules: true }
    if (state.loaded && state.model === model.id) { resetIdle(); return { model } }
    if (loadingPromise) return loadingPromise
    if (state.loaded && state.model !== model.id) await unload('switch-model')

    loadingPromise = (async () => {
      state.loading = true
      const started = Date.now()
      const script = path.join(ROOT, config.providerScript)
      if (!fs.existsSync(script)) throw Object.assign(new Error(`找不到本地 provider 脚本：${script}`), { code: 'SCRIPT_MISSING' })
      if (!fs.existsSync(model.path)) throw Object.assign(new Error(`模型目录不存在：${model.path}`), { code: 'MODEL_MISSING' })

      const childEnv = { ...process.env, PYTHONUNBUFFERED: '1', LOCAL_MODEL_DIR: model.path, LOCAL_MODEL_ID: model.id }
      child = spawn(config.pythonPath, [script, '--port', String(childPort), '--model-dir', model.path, '--model-id', model.id], {
        cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      })
      state.pid = child.pid
      let stderrTail = ''
      child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk.toString()).slice(-500) })
      child.on('exit', code => {
        if (!closing) log('child exited', { code, pid: child?.pid })
      })

      const deadline = Date.now() + config.loadTimeoutMs
      let startupMs = null
      while (Date.now() < deadline) {
        if (child.exitCode != null) throw Object.assign(new Error(`本地进程提前退出：${stderrTail.slice(-200)}`), { code: 'CHILD_EXITED' })
        try {
          const res = await fetch(`http://${config.host}:${childPort}/health`, { signal: AbortSignal.timeout(1500) })
          if (res.ok) {
            const info = await res.json()
            startupMs = info.startupMs ?? null
            break
          }
        } catch { /* 尚未就绪 */ }
        await new Promise(r => setTimeout(r, 300))
      }
      if (startupMs === null && Date.now() >= deadline) throw Object.assign(new Error('本地模型加载超时'), { code: 'LOAD_TIMEOUT' })

      state.loaded = true
      state.loading = false
      state.model = model.id
      state.loads++
      state.lastLoadAt = nowIso()
      state.lastLoadMs = Date.now() - started
      const entry = { at: state.lastLoadAt, model: model.id, reason, loadMs: state.lastLoadMs, startupMs, pid: child.pid, mainRssMB: snapshot().mainRssMB, childRssMB: state.childRssMB }
      recent.loads.push(entry)
      log('loaded', entry)
      resetIdle()
      persist()
      return { model, startupMs }
    })().catch(error => {
      state.loading = false
      state.lastError = String(error?.message || error).slice(0, 240)
      try { child?.kill('SIGKILL') } catch { }
      child = null
      state.pid = null
      log('load failed', { error: state.lastError, code: error?.code })
      persist()
      throw error
    }).finally(() => { loadingPromise = null })

    return loadingPromise
  }

  async function unload(reason = 'manual') {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    if (!child) {
      state.loaded = false
      state.model = null
      state.loading = false
      persist()
      return { unloaded: false, reason }
    }
    const started = Date.now()
    const proc = child
    const before = snapshot()
    child = null
    state.loaded = false
    state.model = null
    state.loading = false
    state.loading = false
    try { proc.kill('SIGTERM') } catch { }
    const exited = await Promise.race([
      new Promise(resolve => proc.once('exit', () => resolve(true))),
      new Promise(resolve => setTimeout(() => resolve(false), config.unloadTimeoutMs))
    ])
    if (!exited) { try { proc.kill('SIGKILL') } catch { } }
    // 等待端口释放，避免下次加载撞端口
    for (let i = 0; i < 20; i++) {
      try { await fetch(`http://${config.host}:${childPort}/health`, { signal: AbortSignal.timeout(300) }); await new Promise(r => setTimeout(r, 200)) }
      catch { break }
    }
    state.unloads++
    state.lastUnloadAt = nowIso()
    state.lastUnloadMs = Date.now() - started
    const after = snapshot()
    state.pid = null
    const entry = {
      at: state.lastUnloadAt, reason, pid: proc.pid, unloadMs: state.lastUnloadMs,
      mainRssBeforeMB: before.mainRssMB, mainRssAfterMB: after.mainRssMB,
      childRssBeforeMB: before.childRssMB, releasedMB: before.childRssMB != null ? Math.round((before.childRssMB - (after.childRssMB || 0) - (after.mainRssMB - before.mainRssMB)) * 10) / 10 : null
    }
    recent.unloads.push(entry)
    log('unloaded', entry)
    persist()
    return { unloaded: true, ...entry }
  }

  async function acquire() {
    if (state.active < config.maxConcurrent) { state.active++ ; return { queuedMs: 0 } }
    if (waiters.length >= config.maxQueue) {
      state.rejects++
      recent.rejections.push({ at: nowIso(), reason: 'queue-full', queue: waiters.length })
      log('reject queue-full', { queue: waiters.length, maxQueue: config.maxQueue })
      throw Object.assign(new Error(`本地队列已满（${config.maxQueue}）`), { code: 'QUEUE_FULL', status: 429 })
    }
    const started = Date.now()
    return new Promise((resolve, reject) => {
      const waiter = { started, resolve, reject, timer: null }
      waiter.timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter)
        if (idx >= 0) waiters.splice(idx, 1)
        state.rejects++
        recent.rejections.push({ at: nowIso(), reason: 'queue-timeout', waitedMs: Date.now() - started })
        log('reject queue-timeout', { waitedMs: Date.now() - started })
        reject(Object.assign(new Error(`本地排队超时（${config.queueTimeoutMs}ms）`), { code: 'QUEUE_TIMEOUT', status: 429 }))
      }, config.queueTimeoutMs)
      waiters.push(waiter)
      state.queuePeak = Math.max(state.queuePeak, waiters.length)
      persist()
    })
  }

  function release() {
    if (waiters.length) {
      const next = waiters.shift()
      clearTimeout(next.timer)
      next.resolve({ queuedMs: Date.now() - next.started })
      // active 保持不变，直接把名额交给下一个
    } else {
      state.active = Math.max(0, state.active - 1)
    }
    persist()
  }

  async function chat(body) {
    const modelId = body?.model && modelById(body.model) ? body.model : config.defaultModelId
    const started = Date.now()
    const slot = await acquire()
    try {
      state.requests++
      let gated
      try {
        gated = gate(modelId)
      } catch (error) {
        state.rejects++
        state.fallbacks++
        recent.rejections.push({ at: nowIso(), reason: error.code || 'gate-failed', message: String(error.message).slice(0, 200) })
        log('gate rejected, fallback to rules', { modelId, code: error.code, reason: error.message })
        const out = rulesCompletion(body.messages || [])
        return { status: 200, headers: { 'X-Local-Fallback': 'rules', 'X-Local-Fallback-Reason': String(error.code || 'gate-failed'), 'X-Local-Model': modelId }, body: openaiBody(body, modelId, out) }
      }
      if (gated.passthrough) {
        state.fallbacks++
        const out = rulesCompletion(body.messages || [])
        log('rules-only response', { modelId, ms: Date.now() - started })
        return { status: 200, headers: { 'X-Local-Fallback': 'rules', 'X-Local-Model': gated.model.id, 'X-Local-Queued-Ms': String(slot.queuedMs) }, body: openaiBody(body, gated.model.id, out) }
      }
      let loaded
      try {
        loaded = await load(modelId, 'chat')
      } catch (error) {
        state.rejects++
        recent.rejections.push({ at: nowIso(), reason: error.code || 'load-failed', message: state.lastError })
        state.fallbacks++
        log('load rejected, fallback to rules', { modelId, code: error.code, reason: state.lastError })
        const out = rulesCompletion(body.messages || [])
        return { status: 200, headers: { 'X-Local-Fallback': 'rules', 'X-Local-Fallback-Reason': String(error.code || 'load-failed'), 'X-Local-Model': modelId }, body: openaiBody(body, modelId, out) }
      }
      const upstreamStart = Date.now()
      const res = await fetch(`http://${config.host}:${childPort}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, model: loaded.model.id }), signal: AbortSignal.timeout(120000)
      })
      const text = await res.text()
      resetIdle()
      persist()
      return {
        status: res.status,
        headers: { 'X-Local-Model': loaded.model.id, 'X-Local-Queued-Ms': String(slot.queuedMs), 'X-Local-Load-Ms': String(state.lastLoadMs ?? 0), 'X-Local-Infer-Ms': String(Date.now() - upstreamStart) },
        body: text.startsWith('{') ? JSON.parse(text) : { raw: text }
      }
    } finally {
      release()
    }
  }

  function openaiBody(request, modelId, out) {
    return {
      id: `chatcmpl-local-rules-${state.requests}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: out.content }, finish_reason: 'stop' }],
      usage: out.usage
    }
  }

  function send(res, status, payload, headers = {}) {
    const body = JSON.stringify(payload)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
    res.end(body)
  }

  async function start() {
    if (!config.enabled) return null
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${config.host}:${config.port}`)
      const pathname = url.pathname
      try {
        if (req.method === 'GET' && (pathname === '/health' || pathname === '/local/health')) {
          return send(res, 200, { ok: true, service: 'local-runtime', loaded: state.loaded, model: state.model, pid: state.pid, mainRssMB: snapshot().mainRssMB, childRssMB: state.childRssMB, idleUnloadSec: config.idleUnloadSec })
        }
        if (req.method === 'GET' && (pathname === '/state' || pathname === '/local/state')) {
          return send(res, 200, { ok: true, ...snapshot(), recent })
        }
        if (req.method === 'GET' && pathname === '/v1/models') {
          return send(res, 200, {
            object: 'list',
            data: config.models.map(m => ({ id: m.id, object: 'model', owned_by: 'local', tier: m.tier, paramsB: m.paramsB, quant: m.quant, bytes: m.bytes, capabilities: ['text'], context_window: m.contextWindow }))
          })
        }
        if (req.method === 'POST' && pathname === '/admin/load') {
          const body = await readJson(req)
          const out = await load(body.model, body.reason || 'manual')
          return send(res, 200, { ok: true, ...out, state: snapshot() })
        }
        if (req.method === 'POST' && pathname === '/admin/unload') {
          const out = await unload('manual')
          return send(res, 200, { ok: true, ...out, state: snapshot() })
        }
        if (req.method === 'POST' && pathname === '/v1/chat/completions') {
          const body = await readJson(req)
          const out = await chat(body)
          const isStream = body.stream === true
          if (isStream && out.status === 200) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...out.headers })
            const chunk = { id: out.body.id, object: 'chat.completion.chunk', model: out.body.model, choices: [{ index: 0, delta: { role: 'assistant', content: out.body.choices?.[0]?.message?.content || '' }, finish_reason: null }] }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
            res.write('data: [DONE]\n\n')
            return res.end()
          }
          return send(res, out.status, out.body, out.headers)
        }
        return send(res, 404, { error: { message: 'not found' } })
      } catch (error) {
        log('request failed', { path: pathname, error: String(error?.message || error).slice(0, 200), code: error?.code })
        return send(res, error.status || 500, { ok: false, error: String(error?.message || error), code: error?.code || null })
      }
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => resolve())
    })
    log('service started', { port: config.port, providerPort: childPort, preload: config.preload, idleUnloadSec: config.idleUnloadSec, maxConcurrent: config.maxConcurrent, allowedTiers: config.allowedTiers })
    if (config.preload) load(config.defaultModelId, 'preload').catch(error => log('preload failed', { error: error.message }))
    persist()
    return server
  }

  async function close() {
    closing = true
    if (idleTimer) clearTimeout(idleTimer)
    waiters.forEach(w => { clearTimeout(w.timer); w.reject(Object.assign(new Error('service closing'), { code: 'CLOSING', status: 503 })) })
    waiters = []
    await unload('shutdown').catch(() => { })
    if (server) await new Promise(resolve => server.close(() => resolve()))
    persist()
  }

  return { config, state, start, close, load, unload, chat, snapshot, logFile, stateFile }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}
