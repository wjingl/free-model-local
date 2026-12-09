// 本地 provider 实跑：动态发现 local 模型 → 统一调度 → 优先本地 / 远端故障时本地兜底。
// 前置：python tools/local-provider.py 已在 18910 端口启动。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createScheduler } from '../core/packages/standalone/scheduler.mjs'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'data', 'drill')
const workDir = path.join(root, '.tmp', 'local-check-data')
const MOCK_PORT = 18903
const LOCAL_URL = 'http://127.0.0.1:18910/v1'
const BASE = `http://127.0.0.1:${MOCK_PORT}`

const mockServer = http.createServer((req, res) => {
  const url = new URL(req.url, BASE)
  const send = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
  }
  if (url.pathname === '/v1/models') {
    return send(200, { object: 'list', data: [{ id: 'mock-remote-bad', capabilities: ['text'], context_window: 8192, owned_by: 'mock' }] })
  }
  if (url.pathname === '/v1/chat/completions') {
    return send(502, { error: { message: 'mock remote 502', type: 'server_error' } })
  }
  return send(404, { error: { message: 'not found' } })
})

const baseConfig = {
  discovery: { intervalMs: 3_600_000, visionProbe: false, textProbeOnStartup: false, probeConcurrency: 1 },
  health: { intervalMs: 3_600_000, timeoutMs: 5_000, probesPerCycle: 0 },
  cooldown: { baseMs: 800, factor: 2, maxMs: 4_000, openAfterConsecutiveFailures: 2, halfOpenAfterMs: 1_500 },
  routing: { maxAttempts: 3, requestTimeoutMs: 30_000, maxConcurrency: 2, weights: { capability: 0.4, success: 0.3, latency: 0.2, cooldown: 0.1, provider: 0.25 } },
  providers: [
    { id: 'remote', kind: 'openai', baseUrl: `${BASE}/v1`, enabled: true },
    { id: 'local', kind: 'openai', baseUrl: LOCAL_URL, enabled: true }
  ]
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitModels(scheduler, expected) {
  for (let i = 0; i < 60; i++) {
    const state = await fetch(`${scheduler.url}/scheduler/health`).then(r => r.json())
    if (state.modelCount >= expected) return state
    await sleep(100)
  }
  throw new Error('local scheduler discovery timeout')
}

async function call(scheduler, label) {
  const started = Date.now()
  try {
    const result = await scheduler.execute({
      messages: [{ role: 'user', content: '只回复 OK 两个字母' }], max_tokens: 16, temperature: 0
    })
    const text = await result.res.text()
    return {
      label, ok: true, elapsedMs: Date.now() - started,
      selected: result.decision.selected?.model ?? null,
      attempts: result.attempts,
      body: JSON.parse(text)
    }
  } catch (error) {
    return { label, ok: false, elapsedMs: Date.now() - started, error: String(error?.message || error), attempts: error.attempts ?? [] }
  }
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true })
  await new Promise((resolve, reject) => {
    mockServer.once('error', reject)
    mockServer.listen(MOCK_PORT, '127.0.0.1', resolve)
  })
  const localHealth = await fetch('http://127.0.0.1:18910/health').then(r => r.json())
  const output = { generatedAt: new Date().toISOString(), localHealth, scenarios: [] }

  // A) 优先本地：local 权重生效，直接选本地并成功
  {
    const dataDir = path.join(workDir, 'prefer-local')
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.mkdirSync(dataDir, { recursive: true })
    const scheduler = await createScheduler({ dataDir, logger: { info: () => { }, warn: () => { } }, config: { ...baseConfig, routing: { ...baseConfig.routing, prefer: 'local' } } })
    await waitModels(scheduler, 2)
    const result = await call(scheduler, 'prefer-local')
    output.scenarios.push({
      id: 'prefer-local', title: '优先本地：prefer=local', passed: result.ok && result.selected === 'local/qwen2.5-0.5b-instruct-local',
      selected: result.selected, elapsedMs: result.elapsedMs, attempts: result.attempts,
      content: result.body?.choices?.[0]?.message?.content,
      localMetrics: result.body?.local, usage: result.body?.usage
    })
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'local-prefer-local.scheduler.log'))
    await scheduler.close()
  }

  // B) 优先远端 + 远端 502 → 本地兜底
  {
    const dataDir = path.join(workDir, 'remote-fallback-local')
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.mkdirSync(dataDir, { recursive: true })
    const scheduler = await createScheduler({ dataDir, logger: { info: () => { }, warn: () => { } }, config: { ...baseConfig, routing: { ...baseConfig.routing, prefer: 'remote' } } })
    await waitModels(scheduler, 2)
    const result = await call(scheduler, 'remote-fallback-local')
    output.scenarios.push({
      id: 'remote-fallback-local', title: '优先远端：远端 502 → 本地兜底', passed: result.ok && result.selected === 'local/qwen2.5-0.5b-instruct-local' &&
        result.attempts.some(a => !a.ok && a.model.startsWith('remote/')),
      selected: result.selected, elapsedMs: result.elapsedMs, attempts: result.attempts,
      content: result.body?.choices?.[0]?.message?.content,
      localMetrics: result.body?.local, usage: result.body?.usage
    })
    fs.copyFileSync(path.join(dataDir, 'scheduler.log'), path.join(outDir, 'local-remote-fallback.scheduler.log'))
    await scheduler.close()
  }

  output.passed = output.scenarios.every(s => s.passed)
  fs.writeFileSync(path.join(outDir, 'local-provider-check.json'), JSON.stringify(output, null, 2), 'utf8')
  console.log(JSON.stringify(output, null, 2))
  mockServer.close()
  if (!output.passed) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  mockServer.close()
  process.exit(1)
})
