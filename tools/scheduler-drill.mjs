// 故障演练：mock 上游注入 502 / 超时 / 429，验证调度器自动切换、冷却、熔断与半开。
// 运行：node tools/scheduler-drill.mjs
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createScheduler } from '../core/packages/standalone/scheduler.mjs'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'data', 'drill')
const workDir = path.join(root, '.tmp', 'drill-data')
const MOCK_PORT = 18902
const BASE = `http://127.0.0.1:${MOCK_PORT}`
const timeline = []
const mock = { models: [], behavior: {}, calls: [] }
const t0 = Date.now()
const mark = (message, extra) => timeline.push(`${new Date().toISOString()} +${Date.now() - t0}ms ${message}${extra ? ' ' + JSON.stringify(extra) : ''}`)

function behaviorFor(model) {
  const fn = mock.behavior[model]
  if (typeof fn === 'function') {
    mock.calls.push({ model, at: Date.now() })
    return fn(mock.calls.filter(c => c.model === model).length)
  }
  mock.calls.push({ model, at: Date.now() })
  return { status: 200, delay: 0 }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE)
  const send = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  if (url.pathname === '/v1/models') {
    return send(200, { object: 'list', data: mock.models })
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    const model = String(body.model || '')
    const behavior = behaviorFor(model)
    if (behavior.delay) await new Promise(r => setTimeout(r, behavior.delay))
    if (behavior.status !== 200) {
      mark('mock fail', { model, status: behavior.status })
      return send(behavior.status, { error: { message: `mock ${behavior.status} for ${model}`, type: 'server_error' } })
    }
    mark('mock ok', { model })
    return send(200, {
      id: `chatcmpl-${model}-${mock.calls.length}`, object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: `ok:${model}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  }
  return send(404, { error: { message: 'not found' } })
})

const commonConfig = {
  discovery: { intervalMs: 3_600_000, visionProbe: false, textProbeOnStartup: false, probeConcurrency: 1 },
  health: { intervalMs: 3_600_000, timeoutMs: 1_500, probesPerCycle: 0 },
  cooldown: { baseMs: 800, factor: 2, maxMs: 4_000, openAfterConsecutiveFailures: 2, halfOpenAfterMs: 1_500 },
  routing: { maxAttempts: 3, requestTimeoutMs: 2_000, maxConcurrency: 4 },
  providers: [{ id: 'mock', kind: 'openai', baseUrl: `${BASE}/v1`, enabled: true }]
}

const results = []
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitReady(scheduler, expected) {
  for (let i = 0; i < 40; i++) {
    const state = await fetch(`${scheduler.url}/scheduler/health`).then(r => r.json())
    if (state.modelCount >= expected) return state
    await sleep(100)
  }
  throw new Error(`discovery timeout, expected ${expected} models`)
}

async function readResponse(res) {
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { }
  return { status: res.status, json, text: text.slice(0, 300) }
}

async function startScenario(id, models, behaviors) {
  mock.models = models
  mock.behavior = behaviors
  mock.calls = []
  const dataDir = path.join(workDir, id)
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const scheduler = await createScheduler({
    dataDir,
    logger: { info: () => { }, warn: () => { } },
    port: 0,
    config: commonConfig,
  })
  await waitReady(scheduler, models.length)
  mark(`scenario ${id} ready`, { scheduler: scheduler.url, models: models.map(m => m.id) })
  return { scheduler, dataDir }
}

async function attempt(scheduler, body, label) {
  const before = Date.now()
  try {
    const result = await scheduler.execute(body)
    const response = await readResponse(result.res)
    return {
      label, ok: response.status === 200, ms: Date.now() - before,
      selected: result.decision.selected?.model ?? null,
      attempts: result.attempts,
      candidates: result.decision.candidates?.slice(0, 4).map(c => ({ model: c.model, score: c.score, availability: c.availability })),
      reason: result.decision.reason,
      body: response.json
    }
  } catch (error) {
    return {
      label, ok: false, ms: Date.now() - before,
      error: String(error?.message || error),
      attempts: error.attempts ?? [],
      reason: error.decision?.reason ?? null,
      candidates: error.decision?.candidates?.slice(0, 4).map(c => ({ model: c.model, score: c.score, availability: c.availability }))
    }
  }
}

async function run() {
  fs.mkdirSync(outDir, { recursive: true })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(MOCK_PORT, '127.0.0.1', resolve)
  })
  mark('mock upstream started', { port: MOCK_PORT })

  /* A) 502 自动切换（走 HTTP 代理端点，验证响应头） */
  {
    const { scheduler, dataDir } = await startScenario('502-fallback', [
      { id: 'mock-text-bad', capabilities: ['text'], context_window: 8192, owned_by: 'mock' },
      { id: 'mock-text-good', capabilities: ['text'], context_window: 8192, owned_by: 'mock' }
    ], {
      'mock-text-bad': () => ({ status: 502, delay: 0 }),
      'mock-text-good': () => ({ status: 200, delay: 0 })
    })
    const response = await fetch(`${scheduler.url}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
    })
    const body = await readResponse(response)
    const entry = {
      id: '502-fallback', title: '上游 502 → 自动切到下一个模型',
      httpStatus: body.status,
      schedulerModel: response.headers.get('x-scheduler-model'),
      schedulerAttempts: response.headers.get('x-scheduler-attempts'),
      body: body.json,
      passed: body.status === 200 && response.headers.get('x-scheduler-model') === 'mock/mock-text-good'
    }
    mark('scenario 502 result', { passed: entry.passed, model: entry.schedulerModel, attempts: entry.schedulerAttempts })
    results.push(entry)
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, '502-fallback.scheduler.log'))
    await scheduler.close()
  }

  /* B) 超时 → 自动切换 */
  {
    const { scheduler, dataDir } = await startScenario('timeout-fallback', [
      { id: 'mock-text-slow', capabilities: ['text'], context_window: 8192, owned_by: 'mock' },
      { id: 'mock-text-good', capabilities: ['text'], context_window: 8192, owned_by: 'mock' }
    ], {
      'mock-text-slow': () => ({ status: 200, delay: 3_500 }),
      'mock-text-good': () => ({ status: 200, delay: 0 })
    })
    const result = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'timeout')
    const entry = {
      id: 'timeout-fallback', title: '上游超时（请求 2s 上限）→ 自动切到下一个模型',
      elapsedMs: result.ms,
      selected: result.selected,
      passed: result.ok && result.selected === 'mock/mock-text-good' &&
        result.attempts.some(a => !a.ok && a.model === 'mock/mock-text-slow'),
      attempts: result.attempts,
      candidates: result.candidates
    }
    mark('scenario timeout result', { passed: entry.passed, elapsedMs: result.ms })
    results.push(entry)
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'timeout-fallback.scheduler.log'))
    await scheduler.close()
  }

  /* C) 429 限流 → 自动切换 */
  {
    const { scheduler, dataDir } = await startScenario('ratelimit-fallback', [
      { id: 'mock-text-429', capabilities: ['text'], context_window: 8192, owned_by: 'mock' },
      { id: 'mock-text-good', capabilities: ['text'], context_window: 8192, owned_by: 'mock' }
    ], {
      'mock-text-429': () => ({ status: 429, delay: 0 }),
      'mock-text-good': () => ({ status: 200, delay: 0 })
    })
    const result = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, '429')
    const entry = {
      id: 'ratelimit-fallback', title: '上游 429 限流 → 自动切到下一个模型',
      elapsedMs: result.ms,
      selected: result.selected,
      passed: result.ok && result.selected === 'mock/mock-text-good' &&
        result.attempts.some(a => !a.ok && a.model === 'mock/mock-text-429'),
      attempts: result.attempts,
      candidates: result.candidates
    }
    mark('scenario ratelimit result', { passed: entry.passed })
    results.push(entry)
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'ratelimit-fallback.scheduler.log'))
    await scheduler.close()
  }

  /* D) 连续失败 → 熔断 → 半开重试成功 */
  {
    const { scheduler, dataDir } = await startScenario('circuit-halfopen', [
      { id: 'mock-text-recovering', capabilities: ['text'], context_window: 8192, owned_by: 'mock' }
    ], {
      // 第 1-2 次 502，第 3 次起恢复
      'mock-text-recovering': count => (count <= 2 ? { status: 502, delay: 0 } : { status: 200, delay: 0 })
    })
    const steps = []
    const first = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'circuit-1')
    steps.push(first)
    await sleep(900)
    const second = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'circuit-2')
    steps.push(second)
    const third = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'circuit-3-open')
    steps.push(third)
    mark('circuit opened', { secondOk: second.ok, thirdOk: third.ok, thirdError: third.error })
    await sleep(1_800)
    const fourth = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'circuit-4-halfopen')
    steps.push(fourth)
    const openBlocked = !third.ok && String(third.error || '').includes('冷却/熔断')
    const entry = {
      id: 'circuit-halfopen', title: '连续失败熔断 → 冷却期内拒绝 → 半开重试成功',
      passed: !first.ok && !second.ok && openBlocked && fourth.ok && fourth.selected === 'mock/mock-text-recovering',
      steps: steps.map(s => ({
        label: s.label, ok: s.ok, ms: s.ms, selected: s.selected, error: s.error,
        attempts: s.attempts, reason: s.reason, candidates: s.candidates
      }))
    }
    mark('scenario circuit result', { passed: entry.passed })
    results.push(entry)
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'circuit-halfopen.scheduler.log'))
    await scheduler.close()
  }

  /* E) 能力路由：文本池 / 视觉池 */
  {
    const { scheduler, dataDir } = await startScenario('capability-routing', [
      { id: 'mock-text-only', capabilities: ['text'], context_window: 8192, owned_by: 'mock' },
      { id: 'mock-vision-only', capabilities: ['vision'], context_window: 8192, owned_by: 'mock' }
    ], {
      'mock-text-only': () => ({ status: 200, delay: 0 }),
      'mock-vision-only': () => ({ status: 200, delay: 0 })
    })
    const textRoute = await fetch(`${scheduler.url}/scheduler/route`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: 'text' })
    }).then(r => r.json())
    const visionRoute = await fetch(`${scheduler.url}/scheduler/route`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: 'vision' })
    }).then(r => r.json())
    const visionCall = await attempt(scheduler, {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
    }, 'vision')
    const textCall = await attempt(scheduler, { messages: [{ role: 'user', content: 'hi' }] }, 'text')
    const entry = {
      id: 'capability-routing', title: '按能力标签分池：文本走 text 池，图像理解走 vision 池',
      passed: textRoute.decision?.poolSize === 1 && visionRoute.decision?.poolSize === 1 &&
        visionCall.selected === 'mock/mock-vision-only' && textCall.selected === 'mock/mock-text-only',
      textPool: textRoute.decision?.poolSize, visionPool: visionRoute.decision?.poolSize,
      textSelected: textCall.selected, visionSelected: visionCall.selected,
      textReason: textRoute.decision?.reason, visionReason: visionRoute.decision?.reason
    }
    mark('scenario capability result', { passed: entry.passed, text: textCall.selected, vision: visionCall.selected })
    results.push(entry)
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'capability-routing.scheduler.log'))
    await scheduler.close()
  }

  const passed = results.every(r => r.passed)
  const report = {
    generatedAt: new Date().toISOString(),
    mockUpstream: BASE,
    config: commonConfig,
    passed,
    scenarios: results
  }
  fs.writeFileSync(path.join(outDir, 'scheduler-drill.json'), JSON.stringify(report, null, 2), 'utf8')
  fs.writeFileSync(path.join(outDir, 'scheduler-drill.log'), timeline.join('\n') + '\n', 'utf8')
  console.log(JSON.stringify({ passed, scenarios: results.map(r => ({ id: r.id, passed: r.passed, detail: r.selected ?? r.schedulerModel ?? r.steps?.map(s => `${s.label}:${s.ok}`) })) }, null, 2))
  server.close()
  if (!passed) process.exitCode = 1
}

try {
  await run()
} catch (error) {
  mark('drill failed', { error: String(error?.message || error) })
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'scheduler-drill.log'), timeline.join('\n') + '\n', 'utf8')
  console.error(error)
  server.close()
  process.exit(1)
}
