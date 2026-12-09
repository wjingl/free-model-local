// 本地模型生命周期实测：懒加载、空闲卸载、RSS 回落、3 轮不泄漏、并发排队、预算回落、规则兜底。
// 运行：node tools/local-lifecycle-check.mjs
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')
const OUT_DIR = path.join(ROOT, 'data', 'drill')
fs.mkdirSync(OUT_DIR, { recursive: true })
const MODEL_ID = 'qwen2.5-0.5b-instruct-local'

const sleep = ms => new Promise(r => setTimeout(r, ms))

function rssMb(pid) {
  if (!pid) return null
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
    const m = out.match(/"([^"]+)","(\d+)","[^"]*","[^"]*","([^"]+)"/)
    if (!m) return null
    return Math.round((Number(String(m[3]).replace(/[^\d]/g, '')) / 1024) * 10) / 10
  } catch { return null }
}

async function request(port, method, pathname, body, timeoutMs = 140000) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = { raw: text } }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), json }
}

async function startService({ port, idleUnloadSec = 3600, maxModelBytes, maxQueue = 4, preload = false }) {
  const args = ['tools/local-runtime-service.mjs', '--port', String(port), '--idle-unload-sec', String(idleUnloadSec), '--max-queue', String(maxQueue)]
  if (maxModelBytes) args.push('--max-model-bytes', String(maxModelBytes))
  if (preload) args.push('--preload', 'true')
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let banner = ''
  child.stdout?.on('data', d => { banner += d.toString() })
  child.stderr?.on('data', d => { banner += d.toString() })
  const started = Date.now()
  let info = null
  for (let i = 0; i < 80; i++) {
    await sleep(150)
    try {
      const r = await request(port, 'GET', '/health', null, 1500)
      if (r.status === 200) {
        info = r.json
        break
      }
    } catch { /* not ready */ }
  }
  if (!info) throw new Error(`service ${port} 启动失败：${banner.slice(-300)}`)
  const line = banner.split('\n').find(l => l.trim().startsWith('{'))
  let meta = null
  try { meta = line ? JSON.parse(line) : null } catch { meta = null }
  return { child, pid: child.pid, port, info, meta, bootMs: Date.now() - started }
}

async function stopService(svc) {
  try { await request(svc.port, 'POST', '/admin/unload', {}, 20000) } catch { }
  try { svc.child.kill('SIGTERM') } catch { }
  await Promise.race([
    new Promise(resolve => svc.child.once('exit', resolve)),
    sleep(6000)
  ])
}

async function oneCycle(svc, index) {
  const baseMain = rssMb(svc.pid)
  const loadStart = Date.now()
  const load = await request(svc.port, 'POST', '/admin/load', { reason: `cycle-${index}` })
  const loadMs = Date.now() - loadStart
  const afterLoad = await request(svc.port, 'GET', '/state')
  const peakMain = rssMb(svc.pid)
  const childPeak = afterLoad.json.childRssMB
  const chat = await request(svc.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 4, stream: false
  })
  const inferenceMs = Number(chat.headers['x-local-infer-ms'] || 0)
  const afterInfer = await request(svc.port, 'GET', '/state')
  const warmMainRssMB = rssMb(svc.pid)
  const childWarmRssMB = afterInfer.json.childRssMB
  const second = await request(svc.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 4, stream: false
  })
  const warmInferenceMs = Number(second.headers['x-local-infer-ms'] || 0)
  const unloadStart = Date.now()
  const unload = await request(svc.port, 'POST', '/admin/unload', {})
  const unloadMs = Date.now() - unloadStart
  await sleep(900)
  const after = await request(svc.port, 'GET', '/state')
  const mainAfter = rssMb(svc.pid)
  const cycle = {
    cycle: index,
    baselineMainRssMB: baseMain,
    loadedMainRssMB: peakMain,
    childPeakRssMB: childPeak,
    childWarmRssMB,
    warmMainRssMB,
    treeBaselineRssMB: baseMain,
    treePeakRssMB: warmMainRssMB != null && childWarmRssMB != null ? Math.round((warmMainRssMB + childWarmRssMB) * 10) / 10 : null,
    treeAfterRssMB: mainAfter,
    treeReleasedMB: warmMainRssMB != null && childWarmRssMB != null && mainAfter != null
      ? Math.round((warmMainRssMB + childWarmRssMB - mainAfter) * 10) / 10 : null,
    releasedVsBaselineMB: baseMain != null && mainAfter != null ? Math.round((peakMain - mainAfter) * 10) / 10 : null,
    afterUnloadMainRssMB: mainAfter,
    childAfterUnloadRssMB: after.json.childRssMB,
    loadMs,
    coldInferenceMs: inferenceMs,
    warmInferenceMs,
    unloadMs,
    loaded: after.json.loaded,
    pid: load.json.state?.pid ?? null,
    model: load.json.state?.model ?? null
  }
  return cycle
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    platform: { node: process.version, os: process.platform, cpus: (await import('node:os')).cpus().length },
    cycles: [],
    idleUnload: null,
    concurrency: null,
    budget: null,
    rulesOnly: null,
    leak: null
  }

  // ---------- 1) 三轮懒加载 / 卸载，观察 RSS ----------
  const svc = await startService({ port: 18911, idleUnloadSec: 3600 })
  const baseline = { mainRssMB: rssMb(svc.pid), childRssMB: null, at: new Date().toISOString() }
  for (let i = 1; i <= 3; i++) {
    report.cycles.push(await oneCycle(svc, i))
    await sleep(400)
  }
  const finalMain = rssMb(svc.pid)
  report.leak = {
    baselineMainRssMB: baseline.mainRssMB,
    finalMainRssMB: finalMain,
    deltaMB: baseline.mainRssMB != null && finalMain != null ? Math.round((finalMain - baseline.mainRssMB) * 10) / 10 : null,
    loadedAfterAll: (await request(svc.port, 'GET', '/state')).json.loaded,
    childRssAfterAll: (await request(svc.port, 'GET', '/state')).json.childRssMB,
    leakDetected: finalMain != null && baseline.mainRssMB != null ? finalMain - baseline.mainRssMB > 120 : null
  }

  // ---------- 2) 并发 3 请求：先预热，再看排队与总耗时 ----------
  await request(svc.port, 'POST', '/admin/load', { reason: 'concurrency' })
  await request(svc.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 4, stream: false
  })
  const t0 = Date.now()
  const chunk = () => request(svc.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 4, stream: false
  })
  const responses = await Promise.all([chunk(), chunk(), chunk()])
  const totalMs = Date.now() - t0
  const ids = (await request(svc.port, 'GET', '/state')).json
  report.concurrency = {
    requests: responses.map(r => ({
      status: r.status,
      queuedMs: Number(r.headers['x-local-queued-ms'] || 0),
      inferMs: Number(r.headers['x-local-infer-ms'] || 0),
      model: r.headers['x-local-model'] || null
    })),
    totalWallMs: totalMs,
    queuePeak: ids.queuePeak,
    maxConcurrent: ids.config.maxConcurrent,
    maxQueue: ids.config.maxQueue,
    any429: responses.some(r => r.status === 429)
  }
  await request(svc.port, 'POST', '/admin/unload', {})

  // ---------- 3) 纯规则兜底（无模型参与） ----------
  const rulesStart = Date.now()
  const rules = await request(svc.port, 'POST', '/v1/chat/completions', {
    model: 'rules-only-local', messages: [{ role: 'user', content: '晚安王八' }], max_tokens: 8, stream: false
  })
  report.rulesOnly = {
    status: rules.status,
    fallback: rules.headers['x-local-fallback'] || null,
    model: rules.headers['x-local-model'] || null,
    ms: Date.now() - rulesStart,
    content: rules.json?.choices?.[0]?.message?.content || null,
    childSpawned: (await request(svc.port, 'GET', '/state')).json.loaded
  }
  await stopService(svc)

  // ---------- 4) 空闲自动卸载 ----------
  const idleSvc = await startService({ port: 18914, idleUnloadSec: 3, maxQueue: 2 })
  await request(idleSvc.port, 'POST', '/admin/load', { reason: 'idle-test' })
  const idleStart = Date.now()
  let idleResult = null
  for (let i = 0; i < 30; i++) {
    await sleep(500)
    const st = await request(idleSvc.port, 'GET', '/state')
    if (!st.json.loaded && st.json.unloads > 0) { idleResult = st.json; break }
  }
  report.idleUnload = {
    configuredSec: 3,
    observedMs: Date.now() - idleStart,
    loadedAfter: idleResult ? idleResult.loaded : (await request(idleSvc.port, 'GET', '/state')).json.loaded,
    unloads: idleResult?.unloads ?? null,
    mainRssMB: rssMb(idleSvc.pid),
    childRssMB: idleResult?.childRssMB ?? null
  }
  await stopService(idleSvc)

  // ---------- 5) 预算守门：maxModelBytes 太小 → 拒绝加载并回落规则 ----------
  const budgetSvc = await startService({ port: 18916, maxModelBytes: 1000, maxQueue: 2 })
  const budgetChat = await request(budgetSvc.port, 'POST', '/v1/chat/completions', {
    model: MODEL_ID, messages: [{ role: 'user', content: '博士王八' }], max_tokens: 8, stream: false
  })
  report.budget = {
    configuredMaxModelBytes: 1000,
    status: budgetChat.status,
    fallback: budgetChat.headers['x-local-fallback'] || null,
    reason: budgetChat.headers['x-local-fallback-reason'] || null,
    childSpawned: (await request(budgetSvc.port, 'GET', '/state')).json.loaded,
    rejectedLoads: (await request(budgetSvc.port, 'GET', '/state')).json.rejects
  }
  await stopService(budgetSvc)

  report.finishedAt = new Date().toISOString()
  report.pass = {
    threeCycles: report.cycles.length === 3 && report.cycles.every(c => c.loaded === false && c.childPeakRssMB != null && c.childWarmRssMB != null),
    treeRssReleased: report.cycles.every(c => c.treeReleasedMB != null && c.treeReleasedMB > 500),
    noLeak: report.leak.leakDetected === false,
    idleUnload: report.idleUnload.loadedAfter === false,
    concurrency: report.concurrency.any429 === false && report.concurrency.queuePeak >= 2,
    budgetFallback: report.budget.fallback === 'rules' && report.budget.reason === 'MODEL_TOO_LARGE',
    rulesOnly: report.rulesOnly.status === 200 && report.rulesOnly.childSpawned === false
  }
  report.allPass = Object.values(report.pass).every(Boolean)

  const file = path.join(OUT_DIR, 'local-lifecycle.json')
  fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ file, pass: report.pass, allPass: report.allPass, leak: report.leak, cycles: report.cycles.map(c => ({ cycle: c.cycle, main: c.baselineMainRssMB, peak: c.loadedMainRssMB, childCold: c.childPeakRssMB, childWarm: c.childWarmRssMB, treePeak: c.treePeakRssMB, treeAfter: c.treeAfterRssMB, released: c.treeReleasedMB, after: c.afterUnloadMainRssMB, loadMs: c.loadMs, coldInferMs: c.coldInferenceMs, warmInferMs: c.warmInferenceMs })) }, null, 2))
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
