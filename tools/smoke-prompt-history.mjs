/**
 * dsh-prompt-history 插件级冒烟：不装进 DSH，直接用 stub ctx 跑 apply()，
 * 验证「包形状 → 数据面守卫 → 按会话隔离的增删清 → 宿主 session/event 记录 →
 * v1 迁移为 legacy → 并入会话 → 从会话日志回填 → 每会话 200 条 / 最多 100 个会话」。
 *
 * 用法：node tools\smoke-prompt-history.mjs
 *
 * 注意：只写临时目录（PROMPT_HISTORY_DATA + 假的 USERPROFILE），不碰用户真实历史与会话日志。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PRODUCT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG_DIR = path.join(PRODUCT_ROOT, 'packages/dsh-prompt-history')
for (const rel of ['index.js', 'client/index.js', 'package.json', 'cordis.patch.yml', 'catalog/dsh-plugin.json']) {
  assert.ok(fs.existsSync(path.join(PKG_DIR, rel)), '插件包缺文件：' + rel)
}
const mod = await import(new URL('file:///' + path.join(PKG_DIR, 'index.js').replace(/\\/g, '/')).href)

assert.equal(mod.name, 'prompt-history', '插件名必须是 prompt-history（与 cordis.patch.yml 的 name 一致）')
assert.ok(Array.isArray(mod.inject) && mod.inject.length === 0, '不应依赖任何服务，否则不能独立安装')
assert.equal(mod.internals.MAX_HISTORY_SIZE, 200, '每会话上限 200 条')
assert.equal(mod.internals.MAX_SESSIONS, 100, '最多保留 100 个会话的格子')
assert.equal(mod.internals.BACKFILL_LIMIT, 40, '回填一次最多 40 条')
assert.equal(mod.internals.DATA_ROUTE, '/api/prompt-history')
assert.equal(mod.internals.LEGACY_KEY, '__legacy__', '无主体记录落在 legacy 格，不混进任何会话')
console.log('✓ 包形状：独立插件（零服务依赖）+ 分会话常量契约')

/* ── 装配声明：cordis.patch.yml / package.json / catalog 三者要对得上 ───────── */

const patch = fs.readFileSync(path.join(PKG_DIR, 'cordis.patch.yml'), 'utf8')
assert.ok(/id:\s*prompt-history/.test(patch), 'cordis.patch.yml 必须 insert id: prompt-history')
assert.ok(/name:\s*['"]?dsh-prompt-history/.test(patch), 'cordis.patch.yml 的 name 必须是 dsh-prompt-history')
const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
assert.equal(pkg.name, 'dsh-prompt-history')
assert.equal(pkg.version, '0.2.2', '机器说明过滤后版本应为 0.2.2')
assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml', 'package.json 要声明 bundle patch 入口')
assert.equal(pkg.dsh?.client?.platform, 'web', '客户端 bundle 必须声明 platform: web')
for (const rel of ['cordis.patch.yml', 'catalog/dsh-plugin.json']) {
  assert.ok(pkg.files?.includes(rel), 'files 必须带上 ' + rel)
}
const catalog = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'catalog/dsh-plugin.json'), 'utf8'))
assert.equal(catalog.id, 'local.prompt.history')
assert.equal(catalog.version, pkg.version, 'catalog 版本必须与 package.json 同步')
console.log('✓ 装配声明：' + pkg.name + ' v' + pkg.version + ' · ' + catalog.id)

/* ── 客户端：右侧栏栏目 + 输入区回填 + 设置页，且不再有悬浮窗 ─────────────── */

const client = fs.readFileSync(path.join(PKG_DIR, 'client/index.js'), 'utf8')
assert.ok(client.includes("inject('sidebar.right.pane.tab'"), '客户端必须注册右侧栏页正文（keyed by TAB_ID）')
assert.ok(client.includes("inject('sidebar.right.pane.tab.title'"), '客户端必须注册右侧栏页标题')
assert.ok(client.includes('sidebarRightTabs'), '客户端必须把页类型注册进 sidebarRightTabs')
assert.ok(/key:\s*TAB_ID/.test(client), 'keyed seat 的 key 必须是页类型 id')
assert.ok(client.includes("id: 'prompt-history-assist'"), '输入区助手 slot id 必须是 prompt-history-assist')
assert.ok(client.includes("inject('settings.section'"), '客户端必须注册设置分区')
assert.ok(client.includes("id: 'prompt-history'"), '设置分区 id 必须是 prompt-history')
assert.ok(client.includes("const DATA_ENDPOINT = 'api/prompt-history'"), '数据端点必须是无前导斜杠的相对路径（GUI base href）')
assert.ok(!client.includes('position: fixed'), '历史列表不再用悬浮窗（不得有 fixed 定位浮层）')
assert.ok(/\.ph-list\{[^}]*overflow-y:auto/.test(client), '列表容器必须可上下滚动')
assert.ok(client.includes('scrollIntoView'), '键盘翻到屏幕外时列表要跟着滚动')
assert.ok(client.includes('sessionId'), '记录必须按会话取用')
assert.ok(!client.includes('session-queue'), '客户端不得依赖 dsh-session-queue')
console.log('✓ 客户端外壳：右侧栏栏目 + 输入区回填 + 设置分区；无浮层、列表可滚动')

/* ── stub ctx ─────────────────────────────────────────────────────── */

const makeCtx = () => {
  const routes = []
  const logs = []
  const listeners = []
  const logger = ['info', 'warn', 'error', 'debug'].reduce((acc, level) => {
    acc[level] = (...args) => logs.push('[' + level + '] ' + args.join(' '))
    return acc
  }, {})
  const ctx = {
    logger,
    get() { return undefined },
    inject(_deps, body) { body({ webServer: ctx.webServer, effect: ctx.effect, get: ctx.get }) },
    webServer: { register(route) { routes.push(route); return () => { route.disposed = true } } },
    effect(fn) { fn() },
    on(event, handler) {
      listeners.push({ event, handler })
      return () => { const at = listeners.findIndex(item => item.handler === handler); if (at >= 0) listeners.splice(at, 1) }
    },
  }
  const emit = (event, payload, session) => {
    for (const item of listeners.filter(entry => entry.event === event)) item.handler(session ?? null, payload)
  }
  return { ctx, routes, logs, listeners, emit }
}

const callRoute = async (route, method, args, options = {}) => {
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

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-history-smoke-'))
process.env.PROMPT_HISTORY_DATA = sandbox

const A = makeCtx()
mod.apply(A.ctx, {})
const route = A.routes.find(item => item.path === '/api/prompt-history')
assert.ok(route, 'apply 必须注册 /api/prompt-history 同源路由')
assert.equal(route.kind, 'exact', '数据路由必须是 exact 匹配')

const call = (method, args, options) => callRoute(route, method, args, options)
const value = async (method, args) => {
  const out = await call(method, args)
  assert.equal(out.body.ok, true, method + ' 失败：' + JSON.stringify(out.body))
  return out.body.value
}

/* ── 数据面守卫 ───────────────────────────────────────────────────── */

const blocked = await call('status', {}, { remoteAddress: '192.168.1.20' })
assert.equal(blocked.status, 403, '非本机请求必须 403')
const wrongMethod = await call('status', {}, { httpMethod: 'GET' })
assert.equal(wrongMethod.status, 405, 'GET 必须 405（只接受 POST）')
const noMethod = await call('', {})
assert.ok(/缺少 method/.test(noMethod.body.error.message))
const unknown = await call('nope.nope')
assert.ok(/未知数据方法/.test(unknown.body.error.message))
assert.ok(!A.routes.some(item => item.path === '/api/session-queue'), '不得注册队列插件的路由')
console.log('✓ 数据面守卫：非本机 403 / GET 405 / 缺 method 与未知方法都给可读错误')

/* ── status ───────────────────────────────────────────────────────── */

const status = await value('status')
assert.equal(status.plugin, 'prompt-history')
assert.equal(status.version, '0.2.2')
assert.equal(status.dataDir, sandbox, '显式 PROMPT_HISTORY_DATA 必须被尊重（冒烟不碰真实历史）')
assert.equal(status.counts.max, 200)
assert.equal(status.counts.maxSessions, 100)
assert.equal(status.historyPath, path.join(sandbox, 'prompt-history.json'))
assert.equal(status.historyHook.installed, true, '宿主必须装上 session/event 记录钩子')
assert.equal(status.historyHook.error, '')
console.log('✓ status：数据目录/上限/记录钩子都在（钩子装上了才可能记到东西）')

/* ── 按会话隔离：两个对话互不串味 ─────────────────────────────────── */

// 插件在历史为空时会自动按最近日志回填，先清干净再测语义
await value('history.clear', { sessionId: 'sess-A' })
await value('history.clear', { sessionId: 'sess-B' })

const marker = '冒烟历史 ' + Date.now()
const a1 = await value('history.add', { sessionId: 'sess-A', text: marker })
assert.equal(a1[0].text, marker, '新提示词排最前')
assert.equal(a1[0].uses, 1, '首次 uses 应为 1')

const a2 = await value('history.add', { sessionId: 'sess-A', text: marker })
assert.equal(a2.filter(item => item.text === marker).length, 1, '同一句话不得重复入历史')
assert.equal(a2[0].uses, 2, '重复发送累加 uses')

await value('history.add', { sessionId: 'sess-B', text: 'B 会话专属 ' + Date.now() })
const aList = await value('history.list', { sessionId: 'sess-A' })
const bList = await value('history.list', { sessionId: 'sess-B' })
assert.equal(aList.items.length, 1, 'A 会话只看到自己那一条')
assert.equal(bList.items.length, 1, 'B 会话只看到自己那一条')
assert.equal(aList.items[0].text, marker, 'A 会话内容没被 B 改动')
assert.ok(!aList.items.some(item => item.text.startsWith('B 会话专属')), 'A 会话不得看到 B 会话的句子')
assert.equal(aList.sessions.length, 2, 'history.list 要带回会话总览')
assert.ok(Array.isArray(aList.legacy), 'history.list 要带回 legacy（升级前的记录）')
console.log('✓ 按会话隔离：A/B 两个对话各存一格，add 累加 uses 只在同一会话内生效')

const disk = JSON.parse(fs.readFileSync(path.join(sandbox, 'prompt-history.json'), 'utf8'))
assert.equal(disk.v, 2, '落盘必须是 v2 形状（buckets 分会话）')
assert.equal(disk.buckets['sess-A'].items[0].text, marker, '会话内容要落在 buckets[sessionId]')
assert.ok(Array.isArray(disk.legacy), '落盘要有 legacy 槽')

const removed = await value('history.remove', { sessionId: 'sess-A', id: a2[0].id })
assert.equal(removed.some(item => item.text === marker), false, 'history.remove 按 id 删除')
assert.equal((await value('history.list', { sessionId: 'sess-B' })).items.length, 1, '删 A 的条目不影响 B')
await value('history.clear', { sessionId: 'sess-A' })
assert.deepEqual((await value('history.list', { sessionId: 'sess-A' })).items, [], 'history.clear 只清自己那一格')
console.log('✓ 落盘与增删：v2 buckets 结构 / 按 id 删 / 清空只影响本会话')

/* ── 宿主 session/event 记录（带会话归属） ─────────────────────────── */

assert.ok(A.listeners.some(item => item.event === 'session/event'), '必须订阅宿主 session/event')
const hostMarker = '宿主事件记录 ' + Date.now()
A.emit('session/event', {
  type: 'user/message',
  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: hostMarker }] },
}, { header: { id: 'sess-C', title: '冒烟对话 C' } })
const cList = await value('history.list', { sessionId: 'sess-C' })
assert.equal(cList.items[0]?.text, hostMarker, 'user/message 必须立刻进该会话的历史')
assert.equal(cList.title, '冒烟对话 C', '会话标题要跟着记下来')

const NL = String.fromCharCode(10)
A.emit('session/event', {
  type: 'user/message',
  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一行' }, { type: 'image', url: 'x' }, { type: 'text', text: '第二行' }] },
}, { header: { id: 'sess-C' } })
assert.equal((await value('history.list', { sessionId: 'sess-C' })).items[0]?.text, '第一行' + NL + '第二行', '多段文本拼成一条（图片块不算字）')

const beforeIgnored = (await value('history.list', { sessionId: 'sess-C' })).items.length
A.emit('session/event', { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '模型说的话' }] } }, { header: { id: 'sess-C' } })
A.emit('session/event', { type: 'user/message', data: { role: 'user', source: { kind: 'plugin' }, content: [{ type: 'text', text: '插件注入的' }] } }, { header: { id: 'sess-C' } })
A.emit('session/event', { type: 'user/message', data: { role: 'user', source: { kind: 'user-approval' }, content: [{ type: 'text', text: '批准' }] } }, { header: { id: 'sess-C' } })
A.emit('session/event', { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [] } }, { header: { id: 'sess-C' } })
assert.equal((await value('history.list', { sessionId: 'sess-C' })).items.length, beforeIgnored, '模型消息 / 插件注入 / 审批回复 / 空消息都不得进历史')
assert.equal((await value('history.list', { sessionId: 'sess-A' })).items.length, 0, '别处的事件不得漏进 A 会话')
console.log('✓ 宿主记录：按 session.header.id 分桶；多段拼接；模型/插件/审批/空消息全忽略')

/* ── 从会话日志回填：只捞本会话的、只读、幂等 ───────────────────────── */

const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-history-home-'))
const realHome = process.env.USERPROFILE ?? process.env.HOME
process.env.USERPROFILE = fakeHome
process.env.HOME = fakeHome
const sessionDir = path.join(fakeHome, '.dsh', 'sessions', '--proj--', 'session-sess-D')
fs.mkdirSync(sessionDir, { recursive: true })
const logLine = text => JSON.stringify({ event: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } })
const logNoise = JSON.stringify({ event: { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '模型的话' }] } } })
fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl'), [logNoise, logLine('回填一'), logLine('回填二'), logNoise].join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8')

const bf = await value('history.backfill', { sessionId: 'sess-D' })
assert.equal(bf.ok, true, '找到日志就应回填成功：' + JSON.stringify(bf))
assert.equal(bf.added, 2, '只回填用户说的两句（模型的话不算）')
assert.deepEqual(bf.items.map(item => item.text), ['回填二', '回填一'], '日志顺序倒过来：最新的排最前')
assert.ok(bf.scanned.includes('session-sess-D'), '回填要报出读了哪个日志')

const bfAgain = await value('history.backfill', { sessionId: 'sess-D' })
assert.equal(bfAgain.added, 0, '同一批句子不得回填两遍')
assert.ok(/已经有这些提示词/.test(bfAgain.note), '重复回填要给可读说明')

const bfMissing = await value('history.backfill', { sessionId: 'sess-not-exist' })
assert.equal(bfMissing.ok, false, '找不到该会话日志时不假装成功')
assert.ok(/先发一句/.test(bfMissing.note), '给用户可操作的说明，而不是报错')
console.log('✓ 回填：只读会话日志、只捞本会话用户消息、倒序、幂等、找不到有可读说明')

/* ── zstd 多帧日志也能解 ──────────────────────────────────────────── */

import zlib from 'node:zlib'
if (typeof zlib.zstdCompressSync === 'function') {
  const zDir = path.join(fakeHome, '.dsh', 'sessions', '--proj--', 'session-sess-Z')
  fs.mkdirSync(zDir, { recursive: true })
  const frame = text => zlib.zstdCompressSync(Buffer.from(logLine(text) + String.fromCharCode(10), 'utf8'))
  fs.writeFileSync(path.join(zDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame('zstd 一'), frame('zstd 二')]))
  const zBack = await value('history.backfill', { sessionId: 'sess-Z' })
  assert.equal(zBack.added, 2, 'zstd 多帧要逐帧解开拼起来：' + JSON.stringify(zBack))
  assert.deepEqual(zBack.items.map(item => item.text), ['zstd 二', 'zstd 一'])
  console.log('✓ zstd 多帧日志：逐帧解压拼接后照样按会话回填')
} else {
  console.log('· 本机 Node 没有 zstd 压缩接口，跳过 zstd 帧回填用例（解压路径仍按 magic 分帧）')
}

/* ── 机器说明必须剪掉、用户自己写的那半句必须留住 ─────────────────────── */

const notice = '（免费渠道这一轮都没有接上：trae/deepseek-v4.1-flash（中断：upstream stream ended before a completion event）; lobsterai/deepseek-v4-flash（冷却中）。插件已在本轮内换过候选并忽略冷却重试过，上面这几条渠道本轮确实不可用，不是队列卡住。）'
assert.equal(mod.internals.stripPluginNotices(notice), '', '整条都是机器说明时要剪成空')
assert.equal(mod.internals.cleanPromptText(notice), '', 'cleanPromptText 对纯机器说明返回空串')
assert.equal(mod.internals.isPluginNotice(notice), true)
const mixed = notice + '？这次是真的用完了吗？真的换过渠道了？'
assert.equal(mod.internals.cleanPromptText(mixed), '这次是真的用完了吗？真的换过渠道了？', '粘在后面的用户提问必须留下，且剪掉后残留的引导标点要吃掉：' + JSON.stringify(mod.internals.cleanPromptText(mixed)))
const userFirst = '帮我看看这个功能能不能拆出去。' + notice
assert.equal(mod.internals.cleanPromptText(userFirst), '帮我看看这个功能能不能拆出去。', '机器说明粘在用户话后面也要剪掉')
assert.equal(mod.internals.cleanPromptText('普通的一句话'), '普通的一句话', '没有机器说明的句子原样返回')

await value('history.clear', { sessionId: 'sess-notice' })
await value('history.add', { sessionId: 'sess-notice', text: notice })
await value('history.add', { sessionId: 'sess-notice', text: mixed })
const noticeList = await value('history.list', { sessionId: 'sess-notice' })
assert.equal(noticeList.items.length, 1, '纯机器说明不入库、粘连的那条只留用户半句：' + JSON.stringify(noticeList.items.map(i => i.text)))
assert.ok(!noticeList.items[0].text.includes('免费渠道这一轮都没有接上'), '库里不得再有机器说明')
// 老盘上已经被污染的条目：换个数据目录重装一次，读盘时就要洗掉（不能只靠新写入把关）
const sandboxDirty = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-history-dirty-'))
fs.writeFileSync(path.join(sandboxDirty, 'prompt-history.json'), JSON.stringify({
  v: 2, updatedAt: Date.now(), legacy: [],
  buckets: {
    'sess-dirty': {
      sessionId: 'sess-dirty', title: '', updatedAt: Date.now(),
      items: [
        { id: 'd1', text: notice, at: 1, uses: 1 },
        { id: 'd2', text: '（这一轮没能通过本机上下文门，不是渠道额度用完。插件已自动把上下文折叠到约 12 token、重新估算体量并原地再试过一次，仍被拒绝；下一轮会自动再压一档接着试，你不必再手动发送这条消息。）', at: 2, uses: 1 },
        { id: 'd3', text: '真正的人话', at: 3, uses: 1 },
      ],
    },
  },
}, null, 2), 'utf8')
process.env.PROMPT_HISTORY_DATA = sandboxDirty
const D = makeCtx()
mod.apply(D.ctx, {})
delete process.env.PROMPT_HISTORY_DATA
const routeD = D.routes.find(item => item.path === '/api/prompt-history')
const outD = await callRoute(routeD, 'history.list', { sessionId: 'sess-dirty' })
assert.equal(outD.body.ok, true, '读脏盘失败：' + JSON.stringify(outD.body))
assert.deepEqual(outD.body.value.items.map(item => item.text), ['真正的人话'], '读盘时要洗掉老版本写下的机器说明：' + JSON.stringify(outD.body.value.items.map(i => i.text)))
fs.rmSync(sandboxDirty, { recursive: true, force: true })
console.log('✓ 机器说明过滤：整条丢弃 / 粘连只留用户半句 / 老盘读入即洗，用户自己写的句子不受影响')

process.env.USERPROFILE = realHome ?? ''
process.env.HOME = realHome ?? ''

/* ── 上限：每会话 200 条 / 最多 100 个会话 ─────────────────────────── */

await value('history.clear', { sessionId: 'sess-cap' })
for (let i = 0; i < 205; i += 1) await value('history.add', { sessionId: 'sess-cap', text: '上限测试 ' + i + ' ' + Date.now() })
const capped = await value('history.list', { sessionId: 'sess-cap' })
assert.equal(capped.items.length, 200, '历史必须守住每会话 200 条上限')
assert.ok(capped.items[0].text.startsWith('上限测试 204'), '最新一条排最前')
const diskCapped = JSON.parse(fs.readFileSync(path.join(sandbox, 'prompt-history.json'), 'utf8'))
assert.equal(diskCapped.buckets['sess-cap'].items.length, 200, '落盘也守 200 条')

for (let i = 0; i < 105; i += 1) await value('history.add', { sessionId: 'sess-many-' + i, text: '会话 ' + i })
const sessionsNow = (await value('history.status'.replace('history.status', 'status'))).counts.sessions
assert.ok(sessionsNow <= 100, '会话格子最多留 100 个，现在是 ' + sessionsNow)
console.log('✓ 上限：每会话 200 条、整体最多 100 个会话（落盘同步裁剪），当前 ' + sessionsNow + ' 个')

/* ── v1 扁平历史 → legacy → 一键并入当前会话 ───────────────────────── */

const sandbox2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-history-v1-'))
const v1Items = [1, 2, 3].map(index => ({ id: 'v1-' + index, text: '旧版全局记录 ' + index, at: 1700000000000 + index, uses: 1 }))
fs.writeFileSync(path.join(sandbox2, 'prompt-history.json'), JSON.stringify(v1Items), 'utf8')

process.env.PROMPT_HISTORY_DATA = sandbox2
const B = makeCtx()
mod.apply(B.ctx, {})
delete process.env.PROMPT_HISTORY_DATA
const routeB = B.routes.find(item => item.path === '/api/prompt-history')
const callB = (method, args) => callRoute(routeB, method, args)
const valueB = async (method, args) => {
  const out = await callB(method, args)
  assert.equal(out.body.ok, true, method + ' 失败：' + JSON.stringify(out.body))
  return out.body.value
}

const migrated = await valueB('status')
assert.equal(migrated.counts.legacy, 3, 'v1 扁平历史要整体进 legacy，而不是塞进某个会话')
assert.equal(migrated.counts.sessions, 0, '迁移不该凭空造出会话')
const migratedDisk = JSON.parse(fs.readFileSync(path.join(sandbox2, 'prompt-history.json'), 'utf8'))
assert.equal(migratedDisk.v, 2, '读到 v1 就立刻回写成 v2')
assert.equal(migratedDisk.legacy.length, 3)

const beforeAdopt = await valueB('history.list', { sessionId: 'sess-new' })
assert.deepEqual(beforeAdopt.items, [], '新会话一开始看不到旧记录（不串味）')
assert.equal(beforeAdopt.legacy.length, 3, '旧记录在 legacy 里等着，客户端会提示「并入本对话」')

const adopted = await valueB('history.adopt', { sessionId: 'sess-new' })
assert.equal(adopted.moved, 3, '并入要报搬了几条')
assert.equal(adopted.items.length, 3, '并入后本会话就有这三条')
const afterAdopt = await valueB('status')
assert.equal(afterAdopt.counts.legacy, 0, '并入后 legacy 清空，不会重复出现')
console.log('✓ v1 迁移：旧扁平数组 → legacy → 用户点一次并入当前会话（迁移不硬塞、不丢失）')

/* ── 收尾 ─────────────────────────────────────────────────────────── */

await valueB('history.adopt', { sessionId: 'sess-new' })  // 已是空操作，确认幂等不炸

fs.rmSync(sandbox, { recursive: true, force: true })
fs.rmSync(sandbox2, { recursive: true, force: true })
fs.rmSync(fakeHome, { recursive: true, force: true })
console.log('\n全部提示词历史插件冒烟通过（非视觉验收）')


