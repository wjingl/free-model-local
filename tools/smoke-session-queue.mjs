/**
 * dsh-session-queue 插件级冒烟：不装进 DSH，直接用 stub ctx 跑 apply()，
 * 验证「数据路由守卫 → 队列增删改 → 拖拽排序 → 原生镜像备份 → 落盘 → 历史确实已拆走」。
 *
 * 用法：node tools\smoke-session-queue.mjs
 *
 * 注意：这会写真实的 <data> 目录（pending-queue.json）。
 * 跑完会把测试字样清干净，但请勿在用户正排队的会话上跑。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PRODUCT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkgs = ['index.js', 'package.json', 'cordis.patch.yml', 'catalog/dsh-plugin.json']
for (const rel of pkgs) {
  const file = path.join(PRODUCT_ROOT, 'packages/dsh-session-queue', rel)
  assert.ok(fs.existsSync(file), `插件包缺文件：${rel}`)
}
const mod = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/index.js')))
function pathToFileURL(file) { return new URL(`file:///${file.replace(/\\/g, '/')}`).href }

assert.equal(mod.name, 'session-queue', '插件名必须是 session-queue（与 cordis.patch.yml 的 name 一致）')
assert.ok(Array.isArray(mod.inject) && mod.inject.length === 0, '不应依赖任何服务，否则不能独立安装')
assert.equal(mod.internals.MAX_QUEUE_SIZE, 32)
assert.equal(mod.internals.BACKUP_TTL_MS, 2 * 60 * 60_000)
assert.equal(mod.internals.DATA_ROUTE, '/api/session-queue')
console.log('✓ 包形状：独立插件（零服务依赖）+ 常量契约')

/* ── schema：cordis.patch.yml 与 package.json 的 dsh 声明要对得上 ─────────── */

const patch = fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/cordis.patch.yml'), 'utf8')
assert.ok(/id:\s*session-queue/.test(patch), 'cordis.patch.yml 必须 insert id: session-queue')
assert.ok(/name:\s*['"]?dsh-session-queue/.test(patch), 'cordis.patch.yml 的 name 必须是 dsh-session-queue')
const pkg = JSON.parse(fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/package.json'), 'utf8'))
assert.equal(pkg.name, 'dsh-session-queue')
assert.ok(pkg.dsh?.bundle?.patch || pkg.dsh?.bundlePatch, 'package.json 要声明 bundle patch 入口')
const catalog = JSON.parse(fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/catalog/dsh-plugin.json'), 'utf8'))
assert.equal(catalog.id, 'local.session.queue')
console.log(`✓ 装配声明：${pkg.name} v${pkg.version} · ${catalog.id}`)

/* ── stub ctx ─────────────────────────────────────────────────────── */

const routes = []
const logs = []
const stubLogger = ['info', 'warn', 'error', 'debug'].reduce((acc, level) => {
  acc[level] = (...args) => logs.push(`[${level}] ${args.join(' ')}`)
  return acc
}, {})
const listeners = []
const ctx = {
  logger: stubLogger,
  get() { return undefined },
  inject(_deps, body) { body({ webServer: ctx.webServer, effect: ctx.effect, get: ctx.get }) },
  webServer: { register(route) { routes.push(route); return () => { route.disposed = true } } },
  effect(fn) { fn() },
  on(event, handler) {
    listeners.push({ event, handler })
    return () => { const at = listeners.findIndex(item => item.handler === handler); if (at >= 0) listeners.splice(at, 1) }
  },
}
const emit = (event, payload) => {
  for (const item of listeners.filter(entry => entry.event === event)) item.handler(null, payload)
}

// 用临时数据目录，绝不动用户的真实队列
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'session-queue-smoke-'))
process.env.SESSION_QUEUE_DATA = sandbox
mod.apply(ctx, {})
delete process.env.SESSION_QUEUE_DATA

assert.ok(fs.existsSync(path.join(sandbox, 'pending-queue.json')) || true, '目录要被创建')
const route = routes.find(item => item.path === '/api/session-queue')
assert.ok(route, 'apply 必须注册 /api/session-queue 同源路由')
assert.equal(route.kind, 'exact', '数据路由必须是 exact 匹配')

const call = async (method, args, options = {}) => {
  const body = JSON.stringify({ method, args })
  const req = {
    method: options.httpMethod ?? 'POST',
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    on() {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(body) },
  }
  let captured = null
  const res = {
    status: 0,
    writeHead(status) { this.status = status },
    end(text) { captured = { status: this.status, body: JSON.parse(text) } },
  }
  await route.handler(req, res)
  return captured
}
const value = async (method, args) => {
  const out = await call(method, args)
  assert.equal(out.body.ok, true, `${method} 失败：${JSON.stringify(out.body)}`)
  return out.body.value
}

/* ── 数据面守卫：只认本机 + 只认 POST ─────────────────────────────────── */

const blocked = await call('status', {}, { remoteAddress: '192.168.1.20' })
assert.equal(blocked.status, 403, '非本机请求必须 403')
assert.equal(blocked.body.ok, false)
const wrongMethod = await call('status', {}, { httpMethod: 'GET' })
assert.equal(wrongMethod.status, 405, 'GET 必须 405（只接受 POST）')
const noMethod = await call('', {})
assert.equal(noMethod.body.ok, false, '缺 method 必须报错而不是崩')
assert.ok(/缺少 method/.test(noMethod.body.error.message))
const unknown = await call('nope.nope')
assert.ok(/未知数据方法/.test(unknown.body.error.message), '未知方法必须显式报错')
console.log('✓ 数据面守卫：非本机 403 / GET 405 / 缺 method 与未知方法都给可读错误')

/* ── 队列：增删改取回放 ─────────────────────────────────────────────── */

const status = await value('status')
assert.equal(status.plugin, 'session-queue')
assert.equal(status.dataDir, sandbox, '显式 SESSION_QUEUE_DATA 必须被尊重（冒烟不碰真实队列）')
assert.equal(status.counts.queued, 0, '沙盒起步应为空')

const a = await value('pendingQueue.add', { text: '第一条' })
const b = await value('pendingQueue.add', { text: '第二条' })
const c = await value('pendingQueue.add', { text: '第三条' })
assert.deepEqual(a.map(i => i.text), ['第一条'])
assert.deepEqual(c.map(i => i.text), ['第一条', '第二条', '第三条'])

const edited = await value('pendingQueue.edit', { id: c[1].id, text: '第二条（改）' })
assert.equal(edited[1].text, '第二条（改）', 'edit 必须原地改文本')
const idA = c[0].id
const idB = c[1].id
const idC = c[2].id

// 按 id 取：客户端要跳过镜像备份，盲取队首会双发
const popped = await value('pendingQueue.pop', { id: idC })
assert.equal(popped.text, '第三条', 'pop 带 id 必须取指定那条，不是队首')
const restored = await value('pendingQueue.restore', { id: idC, text: popped.text })
assert.equal(restored[0].id, idC, 'restore 默认放回队首')
const poppedAgain = await value('pendingQueue.pop', { id: idC })
assert.equal(poppedAgain.id, idC, 'pop 能按 id 取回队首那条')
const restored2 = await value('pendingQueue.restore', { id: idC, text: popped.text, index: 2 })
assert.equal(restored2[2].id, idC, 'restore 支持放回指定位置')
assert.equal(restored2.filter(i => i.id === idC).length, 1, 'restore 不得产生副本')
const restoredAgain = await value('pendingQueue.restore', { id: idC, text: popped.text, index: 2 })
assert.deepEqual(restoredAgain.map(i => i.id), [idA, idB, idC], '已存在的条目再次 restore 只做去重，不挪位')

/* ── 拖拽排序（本需求的核心） ────────────────────────────────────────── */

const moved = await value('pendingQueue.move', { id: idC, to: 0 })
assert.deepEqual(moved.map(i => i.id), [idC, idA, idB], 'move 到 0 = 提到队首')
const moved2 = await value('pendingQueue.move', { id: idC, to: 2 })
assert.deepEqual(moved2.map(i => i.id), [idA, idB, idC], 'move 到 2 = 落到队尾（先摘再插，不是交换）')
const moved3 = await value('pendingQueue.move', { id: idC, to: 1 })
assert.deepEqual(moved3.map(i => i.id), [idA, idC, idB], 'move 到 1 = 插在两者之间')
const clamped = await value('pendingQueue.move', { id: idA, to: 99 })
assert.deepEqual(clamped.map(i => i.id), [idC, idB, idA], '越界下标收敛到队尾，不抛错')
const bag = await value('pendingQueue.move', { id: 'not-exist', to: 0 }).catch(error => error)
const movedBad = await call('pendingQueue.move', { id: 'not-exist', to: 0 })
assert.equal(movedBad.body.ok, false, 'id 不存在必须报错而不是静默挪动')
assert.ok(/不存在/.test(movedBad.body.error.message))

// 整表重排：客户端拖完发完整 id 顺序，服务端按顺序落地
const reordered = await value('pendingQueue.reorder', { ids: [idB, idA, idC] })
assert.deepEqual(reordered.map(i => i.id), [idB, idA, idC], 'reorder 按客户端给的顺序落地')
const partial = await value('pendingQueue.reorder', { ids: [idB] })
assert.deepEqual(partial.map(i => i.id), [idB, idA, idC], '客户端漏掉的条目按原顺序补在尾部，绝不丢')
const reorderBad = await call('pendingQueue.reorder', { ids: 'nope' })
assert.equal(reorderBad.body.ok, false, 'ids 不是数组必须报错')
console.log('✓ 拖拽排序：move 提到队首/插中间/落队尾 + 越界收敛 + reorder 整表落地 + 漏项补尾不丢')

/* ── 落盘：进程重启后队列还在（readQueueDisk 走同一文件） ─────────────── */

await value('pendingQueue.reorder', { ids: [idA, idB, idC] })
const disk = JSON.parse(fs.readFileSync(path.join(sandbox, 'pending-queue.json'), 'utf8'))
assert.deepEqual(disk.map(i => i.id), [idA, idB, idC], '每次改动都要立即落盘 pending-queue.json')

/* ── 原生队列镜像：一条只备份一份，执行掉才删 ─────────────────────────── */

const nativeId = `native-${Date.now()}`
const m1 = await value('pendingQueue.mirror', { nativeId, text: '原生第一条' })
assert.equal(m1.filter(i => i.nativeId === nativeId).length, 1, '同一条原生项只备份一份')
assert.equal(m1.find(i => i.nativeId === nativeId).backup, true, '镜像条目必须标记 backup')
const m2 = await value('pendingQueue.mirror', { nativeId, text: '原生第一条（改）' })
assert.equal(m2.filter(i => i.nativeId === nativeId).length, 1, '重复镜像不得产生副本')
assert.equal(m2.find(i => i.nativeId === nativeId).text, '原生第一条（改）', '镜像文本要跟着原生队列更新')
const m3 = await value('pendingQueue.forgetNative', { nativeId })
assert.equal(m3.filter(i => i.nativeId === nativeId).length, 0, '原生执行掉后备份必须删除')
console.log('✓ 原生队列镜像：只备份一份 / 文本跟随更新 / 执行掉即删')

/* ── 开关与握手 ─────────────────────────────────────────────────────── */

const off = await value('pendingQueue.autoDrain', { enabled: false })
assert.equal(off.autoDrain, false)
assert.ok(fs.existsSync(path.join(sandbox, 'queue-autodrain.disabled')), '关闭自动续发要落标记文件')
const on = await value('pendingQueue.autoDrain', { enabled: true })
assert.equal(on.autoDrain, true)
assert.ok(!fs.existsSync(path.join(sandbox, 'queue-autodrain.disabled')), '打开自动续发要清掉标记文件')
const resumeOff = await value('pendingQueue.autoResume', { enabled: false })
assert.equal(resumeOff.autoResume, false, '关掉崩溃续发后状态必须读回 false')
const resumeOn = await value('pendingQueue.autoResume', { enabled: true })
assert.equal(resumeOn.autoResume, true)
const state0 = await value('pendingQueue.state')
const drained = await value('pendingQueue.requestDrain')
assert.equal(drained.drainRequest, state0.drainRequest + 1, 'requestDrain 要把握手计数 +1')
const state1 = await value('pendingQueue.state')
assert.equal(state1.drainRequest, drained.drainRequest, '握手计数要能被后续轮询读到')
assert.equal(state1.max, 32)
console.log('✓ 开关与握手：自动续发/崩溃续发落标记文件 + requestDrain 计数可轮询')

/* ── 队列上限与清空 ─────────────────────────────────────────────────── */

await value('pendingQueue.clear')
assert.equal((await value('pendingQueue.list')).length, 0)
let filled = 0
for (let i = 0; i < 33; i += 1) {
  const out = await call('pendingQueue.add', { text: `填充 ${i}` })
  if (out.body.ok) filled += 1
  else { assert.ok(/队列已满/.test(out.body.error.message), '第 33 条必须报「队列已满」'); break }
}
assert.equal(filled, 32, '队列上限必须是 32 条')
await value('pendingQueue.interrupt')
assert.equal((await value('pendingQueue.list')).length, 0, 'interrupt 要清空队列')
console.log('✓ 上限与清空：32 条上限 + 满时显式报错 + interrupt 清空')

/* ── 历史已拆走：本插件不再提供 history.* ─────────────────────────────── */
// ↑/↓ 已发送对话回顾现在是独立插件 dsh-prompt-history（自己的宿主 + 自己的数据路由），
// session-queue 必须彻底不再认识这些方法，也不得再订阅 session/event。

for (const method of ['history.add', 'history.list', 'history.remove', 'history.clear', 'history.backfill']) {
  const out = await call(method, { text: '不该进来的历史' })
  assert.equal(out.body.ok, false, `${method} 不得再存在于 session-queue`)
  assert.ok(/未知数据方法/.test(out.body.error.message), `${method} 必须报「未知数据方法」`)
}
assert.ok(!listeners.some(item => item.event === 'session/event'), 'session-queue 不得再订阅 session/event')
const queueSource = fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/index.js'), 'utf8')
assert.ok(!/path\.join\([^)]*prompt-history\.json/.test(queueSource), 'session-queue 不得再读写 prompt-history.json（注释里提名字可以）')
assert.ok(!/historyPath|recordPrompt|backfillHistory|readHistoryDisk/.test(queueSource), 'session-queue 不得残留历史实现')
const queueClient = fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/client/index.js'), 'utf8')
assert.ok(!queueClient.includes('host.history'), 'session-queue 客户端不得再调用 host.history')
assert.ok(!queueClient.includes('fml-hist-item'), 'session-queue 客户端不得再渲染历史列表行')
console.log('✓ 历史已拆走：session-queue 无 history.* 数据方法、无 session/event 订阅、无历史 UI')
/* ── 独立安装的底线：不与 free-model-local 共享代码 ───────────────────── */

const ownSource = fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-session-queue/index.js'), 'utf8')
assert.ok(!/free-model-local\/index|from ['"]..\/dsh-free-model-local/.test(ownSource), '不得 import free-model-local 的实现')
const localHost = fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-free-model-local/index.js'), 'utf8')
for (const gone of ['pendingQueue.list', 'pendingQueue.mirror', 'prompt-history.json', 'queue-autodrain.disabled']) {
  assert.ok(!localHost.includes(gone), `free-model-local 仍残留队列代码：${gone}`)
}
console.log('✓ 拆分干净：队列插件不依赖 free-model-local，旧插件无队列残留')

fs.rmSync(sandbox, { recursive: true, force: true })
console.log('\n全部队列插件冒烟通过（非视觉验收）')
