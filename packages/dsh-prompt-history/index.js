/**
 * dsh-prompt-history — 已发送提示词回顾（宿主半身）。
 *
 * 从 dsh-session-queue 里拆出来的独立插件：只关心「我说过什么」，
 * 不碰队列、不碰模型、不碰渠道，因此能被任意 DSH 组合单独安装。
 *
 * 四块职责：
 *  1. 记录：订阅宿主 session/event 的 user/message（post-commit），
 *     把用户真正发出去的每一句按会话落盘到 <data>/prompt-history.json；
 *  2. 隔离：每句都带 sessionId（session.header.id），不同对话各存一格，
 *     互不串味——这是 v0.2.0 起的行为，旧版是全局一条流水账；v0.2.1 起
 *     history.list 发现某一格空着就从该会话日志当场回填（钩子漏记也不至于空栏）；
 *     v0.2.2 起把「插件自己的本轮失败说明」从记录里剪掉（它会和用户下一句粘成一条），
 *     读盘时也洗一遍，老版本写进去的脏句自动消失；
 *  3. 回填：插件装上前说过的话，从 DSH 自己的会话日志
 *     （~/.dsh/sessions/<项目>/<会话>/session.v4.jsonl.zstd）里按会话捞回来；
 *  4. 数据面：POST /api/prompt-history（仅本机 loopback + POST），客户端半身直接打它。
 *
 * 为什么记录点在宿主而不是输入框：DSH 的 SubmitMachine 普通发送走 beginDetached()，
 * phase 恒为 "plain"；只有 /命令 才到 "submitting"。早期把记录挂在客户端 phase 上，
 * 结果用户正常打字的每一句都没被记下 —— 按 ↑ 永远只看到「还没有历史提示词」。
 *
 * 数据文件（v2）：
 *   { v: 2, updatedAt, legacy: Item[], buckets: { [sessionId]: { sessionId, title, updatedAt, items: Item[] } } }
 *   Item = { id, text, at, uses }
 * v1 的扁平数组会被读成 legacy（升级前那段全局历史），客户端显示为「升级前的记录」，
 * 一键并入当前会话，不丢旧句子也不污染新会话。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url))
const DATA_ROUTE = '/api/prompt-history'
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version } catch { return '0.0.0' }
})()
const MAX_HISTORY_SIZE = 200
const BACKFILL_LIMIT = 40
const MAX_SESSIONS = 100
const LEGACY_KEY = '__legacy__'

/** 产品根：包目录往上两级，能用 data-dir.txt 指路就用它（与其它插件保持一致）。 */
function productRoot() {
  const marker = path.join(PKG_DIR, 'data-dir.txt')
  try {
    const wanted = fs.readFileSync(marker, 'utf8').trim()
    if (wanted !== '' && fs.existsSync(wanted)) return path.resolve(wanted, '..')
  } catch { /* 没写标记就按目录结构猜 */ }
  const guess = path.resolve(PKG_DIR, '..', '..')
  if (fs.existsSync(path.join(guess, 'core', 'packages', 'standalone', 'service.mjs'))) return guess
  return guess
}

/** 数据目录：显式配置 → PROMPT_HISTORY_DATA → FREE_MODEL_LOCAL_DATA → 产品根/data。 */
export function resolveDataDir(config) {
  if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '') return path.resolve(config.dataDir)
  const own = process.env.PROMPT_HISTORY_DATA
  if (typeof own === 'string' && own.trim() !== '') return path.resolve(own)
  const shared = process.env.FREE_MODEL_LOCAL_DATA
  if (typeof shared === 'string' && shared.trim() !== '') return path.resolve(shared)
  return path.join(productRoot(), 'data')
}

export const name = 'prompt-history'

export const inject = []

/*
 * 插件自己发的「本轮失败说明」不是用户说过的话。
 *
 * dsh-free-model-local 在整轮候选耗尽时不把这一轮打成失败，而是以 assistant 文本追加一句
 * 「（免费渠道这一轮都没有接上：…）」。这句话会跟着这一轮落进会话日志，某些路径下再被当成
 * user/message 读回来，而且常常和用户紧接着打的下一句**粘成同一条消息**（实测 6 条里 5 条如此）
 * —— 于是 ↑ 历史里全是几百字的机器文案，越点越乱。
 *
 * 所以不能只判「开头是不是它」：要把这段说明整段剪掉，留下用户自己打的那部分；
 * 剪完只剩标点/空白的（说明整条就是机器文案）才丢弃。说明正文里还嵌着成对的（），
 * 用括号配平扫到真正的结尾，别拿第一个「）」当结束（会把后半段留在历史里）。
 */
const PLUGIN_NOTICE_MARKERS = ['（免费渠道这一轮都没有接上：', '（这一轮没能通过本机上下文门']
const stripPluginNotices = text => {
  let rest = String(text ?? '')
  for (const marker of PLUGIN_NOTICE_MARKERS) {
    for (let at = rest.indexOf(marker); at >= 0; at = rest.indexOf(marker)) {
      let depth = 0
      let end = -1
      for (let index = at; index < rest.length; index += 1) {
        const char = rest[index]
        if (char === '（') depth += 1
        else if (char === '）') {
          depth -= 1
          if (depth === 0) { end = index + 1; break }
        }
      }
      // 括号没配平（文案被截断）就一路剪到末尾，宁可少一条也不要留半句机器话
      const cutTo = end > 0 ? end : rest.length
      rest = rest.slice(0, at) + rest.slice(cutTo)
    }
  }
  return rest
}
/** 剪掉机器说明后还有没有「人说的话」。只剩标点、空白、markdown 装饰符就算没有。 */
const isPluginNotice = text => {
  const left = stripPluginNotices(text)
  if (left === String(text ?? '')) return false
  return left.replace(/[\s*>*_~`\-—–·:：,，.。!！?？;；'"“”‘’()（）\[\]【】]/g, '') === ''
}
const cleanPromptText = text => {
  const source = String(text ?? '')
  const stripped = stripPluginNotices(source)
  // 说明剪掉后常留下一个分隔用的标点（实测用户紧接着打的是「？这次是真的…」）：
  // 只有在真的剪过东西时才吃掉开头这串标点，没剪过的句子一个字都不动。
  // 开头是问号/逗号的句子不是人正常打出来的（只会是「说明 + 标点 + 用户半句」被剪过之后的残渣），
  // 这种情况也一并吃掉；正文中间的问号一个字都不动。
  const head = (stripped !== source ? stripped.replace(/^[\s？?，,。.、;；:：!！]+/, '') : stripped)
    .replace(/^[？?]+/, '')
  return head
    .replace(/^[\s*>*_~`\-]+/, '')
    .replace(/[\s*_~`]+$/, '')
    .trim()
}

const normalizeItems = raw => {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item?.text !== 'string') continue
    // 读盘时顺手洗一遍：老版本写进去的机器说明会被剪掉，剪完重复的只留一条。
    const text = cleanPromptText(item.text)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : crypto.randomUUID(),
      text,
      at: Number(item.at) || 0,
      uses: Number(item.uses) || 1,
    })
    if (out.length >= MAX_HISTORY_SIZE) break
  }
  return out
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const dataDir = resolveDataDir(config)
  try { fs.mkdirSync(dataDir, { recursive: true }) } catch { /* 目录不可写时后续读写会各自失败 */ }

  const historyPath = path.join(dataDir, 'prompt-history.json')

  const emptyStore = () => ({ v: 2, updatedAt: 0, legacy: [], buckets: {} })

  /* ── 读写 ─────────────────────────────────────────────────────────────── */

  let migrated = false
  const readStore = () => {
    let parsed
    try { parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8')) } catch { return emptyStore() }
    if (Array.isArray(parsed)) {
      // v1：全局一条流水账，没有会话归属 → 当 legacy，别硬塞进当前会话
      migrated = true
      return { v: 2, updatedAt: Date.now(), legacy: normalizeItems(parsed), buckets: {} }
    }
    if (parsed === null || typeof parsed !== 'object') return emptyStore()
    const buckets = {}
    const rawBuckets = parsed.buckets !== null && typeof parsed.buckets === 'object' ? parsed.buckets : {}
    for (const [sessionId, bucket] of Object.entries(rawBuckets)) {
      if (bucket === null || typeof bucket !== 'object') continue
      const items = normalizeItems(bucket.items)
      if (items.length === 0) continue
      buckets[sessionId] = {
        sessionId,
        title: typeof bucket.title === 'string' ? bucket.title : '',
        updatedAt: Number(bucket.updatedAt) || 0,
        items,
      }
    }
    return {
      v: 2,
      updatedAt: Number(parsed.updatedAt) || 0,
      legacy: normalizeItems(parsed.legacy),
      buckets,
    }
  }

  /** 会话格数上限：留最近的 MAX_SESSIONS 个，按 updatedAt 丢弃最老的。 */
  const trimStore = store => {
    const entries = Object.entries(store.buckets)
    if (entries.length > MAX_SESSIONS) {
      entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
      store.buckets = Object.fromEntries(entries.slice(0, MAX_SESSIONS))
    }
    for (const bucket of Object.values(store.buckets)) {
      if (bucket.items.length > MAX_HISTORY_SIZE) bucket.items = bucket.items.slice(0, MAX_HISTORY_SIZE)
    }
    return store
  }

  const writeStore = () => {
    try {
      trimStore(store)
      store.v = 2
      store.updatedAt = Date.now()
      fs.writeFileSync(historyPath, JSON.stringify(store, null, 2), 'utf8')
    } catch { /* 静默失败：历史丢一次不影响对话本身 */ }
  }

  let store = readStore()
  if (migrated) {
    writeStore()
    logger.info?.('prompt-history: 旧版扁平历史已迁移为「升级前的记录」（' + store.legacy.length + ' 条）')
  }

  const bucketOf = (sessionId, title) => {
    const key = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : LEGACY_KEY
    if (key === LEGACY_KEY) return null
    const existing = store.buckets[key]
    if (existing !== undefined) {
      if (typeof title === 'string' && title.trim() !== '') existing.title = title.trim().slice(0, 120)
      return existing
    }
    const created = { sessionId: key, title: typeof title === 'string' ? title.trim().slice(0, 120) : '', updatedAt: Date.now(), items: [] }
    store.buckets[key] = created
    return created
  }

  /**
   * 记一句：同一会话内相邻同句累加 uses，不同会话互不影响。
   * 没有 sessionId 的调用（老调用方 / 冒烟）落到 legacy。
   */
  const recordPrompt = (sessionId, text, title) => {
    // 最后一道闸：无论从哪条路进来，机器说明都在这里被剪掉（调用方已剪过则幂等）。
    const value = cleanPromptText(text)
    if (value === '') return []
    const bucket = bucketOf(sessionId, title)
    const list = bucket === null ? store.legacy : bucket.items
    const head = list[0]
    if (head?.text === value) {
      head.at = Date.now()
      head.uses = (Number(head.uses) || 1) + 1
    } else {
      const filtered = list.filter(item => item.text !== value)
      filtered.unshift({ id: crypto.randomUUID(), text: value, at: Date.now(), uses: 1 })
      list.length = 0
      list.push(...filtered.slice(0, MAX_HISTORY_SIZE))
    }
    if (bucket !== null) bucket.updatedAt = Date.now()
    writeStore()
    return list.slice()
  }

  const itemsFor = sessionId => {
    const key = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (key === '' || key === LEGACY_KEY) return store.legacy.slice()
    return (store.buckets[key]?.items ?? []).slice()
  }

  const sessionSummaries = () => Object.values(store.buckets)
    .map(bucket => ({
      sessionId: bucket.sessionId,
      title: bucket.title,
      count: bucket.items.length,
      updatedAt: bucket.updatedAt,
    }))
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))

  /* ── 会话识别 ─────────────────────────────────────────────────────────── */

  const sessionIdOf = session => {
    const id = session?.header?.id ?? session?.id ?? session?.sessionId
    return typeof id === 'string' ? id : ''
  }
  const sessionTitleOf = session => {
    const title = session?.header?.title ?? session?.title
    return typeof title === 'string' ? title : ''
  }

  /*
   * 只认用户自己敲进去的话：
   *  - 老会话里 user/message 未必带 source，缺省也当用户输入；
   *  - 但模型消息、运行时上下文注入、审批回复、技能目录、插件注入这类明确标了别的
   *    source.kind 的一律不记（真实日志里 time-context / runtime-context 的数量比
   *    用户消息还多，混进来历史就成了垃圾场）。
   */
  const promptTextOf = (event, diag) => {
    if (event?.type !== 'user/message') return ''
    // 两种载荷形态都认：直接是 message（日志里就是这样），或外面再包一层 { message }。
    const raw = event.data
    const message = raw !== null && typeof raw === 'object' && raw.content === undefined && raw.message !== null && typeof raw.message === 'object'
      ? raw.message
      : raw
    if (message === null || typeof message !== 'object') {
      if (diag !== undefined) diag.reason = 'data 不是对象'
      return ''
    }
    if (diag !== undefined) {
      diag.dataKeys = Object.keys(message).slice(0, 8).join(',')
      diag.sourceKind = String(message.source?.kind ?? '(none)')
      diag.partTypes = Array.isArray(message.content)
        ? message.content.map(part => String(part?.type ?? '?')).slice(0, 8).join('+')
        : '(no content)'
    }
    if (message.source !== undefined && message.source !== null && message.source.kind !== 'user') {
      if (diag !== undefined) diag.reason = 'source.kind=' + String(message.source?.kind)
      return ''
    }
    const guard = text => {
      // 机器说明常和用户下一句粘在同一条消息里：剪掉它、留下用户那半句。
      const cleaned = cleanPromptText(text)
      if (cleaned === '') {
        if (diag !== undefined) diag.reason = '插件失败说明（不是用户输入）'
        return ''
      }
      return cleaned
    }
    if (typeof message.content === 'string') return guard(message.content)
    if (!Array.isArray(message.content)) {
      if (diag !== undefined) diag.reason = 'content 不是数组'
      return ''
    }
    return guard(message.content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n'))
  }

  /*
   * 自检计数：↑ 没反应到底卡在哪一环，不能靠猜。这里把「钩子装上没有、看到多少事件、
   * 有多少被当成用户提示词记下」都报出来，设置页与 status 一眼就能看出断点。
   */
  const historyHook = { installed: false, error: '', events: 0, candidates: 0, recorded: 0, sessions: 0, lastAt: 0, lastText: '', lastSession: '', types: {}, skipped: {}, lastSkip: '' }
  if (typeof ctx.on === 'function') {
    try {
      ctx.effect(() => ctx.on('session/event', (session, event) => {
        historyHook.events += 1
        // 事件类型直方图：↑ 没反应时先看这里——user/message 到底有没有来过
        const seenType = typeof event?.type === 'string' ? event.type : '(none)'
        historyHook.types[seenType] = (historyHook.types[seenType] ?? 0) + 1
        if (event?.type !== 'user/message') return
        historyHook.candidates += 1
        // 逐条留证：candidates 涨而 recorded 不涨时，这里说明是被哪一条规则挡下的
        const diag = { reason: '文本为空', dataKeys: '', sourceKind: '', partTypes: '' }
        const text = promptTextOf(event, diag)
        if (text.trim() === '') {
          const key = diag.reason
          historyHook.skipped[key] = (historyHook.skipped[key] ?? 0) + 1
          historyHook.lastSkip = key + ' | keys=' + diag.dataKeys + ' src=' + diag.sourceKind + ' parts=' + diag.partTypes
          return
        }
        historyHook.recorded += 1
        historyHook.lastAt = Date.now()
        historyHook.lastText = text.slice(0, 80)
        const sessionId = sessionIdOf(session)
        historyHook.lastSession = sessionId
        recordPrompt(sessionId, text, sessionTitleOf(session))
        historyHook.sessions = Object.keys(store.buckets).length
      }), 'prompt-history record hook')
      historyHook.installed = true
    } catch (error) {
      historyHook.error = String(error?.message ?? error)
      logger.warn?.('prompt-history: 记录挂钩失败：' + historyHook.error)
    }
  } else {
    historyHook.error = '宿主没有 ctx.on，无法订阅 session/event'
  }

  /* ── 会话日志回填 ──────────────────────────────────────────────────────── */

  const sessionsRoot = () => path.join(os.homedir(), '.dsh', 'sessions')

  /** 找到某个会话的日志；sessionId 为空时退回「本机最近写过的那个」。 */
  const findSessionLog = sessionId => {
    const root = sessionsRoot()
    const wanted = typeof sessionId === 'string' ? sessionId.trim() : ''
    let best = null
    const walk = (dir, depth) => {
      if (depth > 3) return
      let entries
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { walk(full, depth + 1); continue }
        if (!/^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name)) continue
        if (wanted !== '' && !full.includes(wanted)) continue
        let stat
        try { stat = fs.statSync(full) } catch { continue }
        if (best === null || stat.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: stat.mtimeMs }
      }
    }
    walk(root, 0)
    return best?.path ?? ''
  }

  /** 解一个会话日志：zstd 是「多帧拼接」，逐帧解压再拼起来，单个坏帧不影响其余。 */
  const readSessionLines = file => {
    let buf
    try { buf = fs.readFileSync(file) } catch { return [] }
    if (!file.endsWith('.zstd')) return buf.toString('utf8').split('\n').filter(Boolean)
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const starts = []
    for (let at = buf.indexOf(magic); at >= 0; at = buf.indexOf(magic, at + 4)) starts.push(at)
    const parts = []
    for (let index = 0; index < starts.length; index += 1) {
      const end = index + 1 < starts.length ? starts[index + 1] : buf.length
      try { parts.push(zlib.zstdDecompressSync(buf.subarray(starts[index], end))) } catch { /* 坏帧跳过 */ }
    }
    return Buffer.concat(parts).toString('utf8').split('\n').filter(Boolean)
  }

  /** 从会话日志里按时间顺序取出用户真正输入过的句子。 */
  const promptsFromSessionLog = file => {
    const found = []
    for (const line of readSessionLines(file)) {
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      const event = entry?.event ?? entry
      if (event?.type !== 'user/message') continue
      const message = event.data
      if (message === null || typeof message !== 'object') continue
      if (message.source !== undefined && message.source !== null && message.source.kind !== 'user') continue
      if (!Array.isArray(message.content)) continue
      // 回填与实时记录必须同一把尺子：机器说明要剪掉，否则日志回填把脏句子又搬回来。
      const text = cleanPromptText(message.content
        .filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('\n'))
      if (text === '') continue
      found.push(text)
    }
    return found
  }

  const backfillHistory = (sessionId, options) => {
    const limit = Number(options?.limit) > 0 ? Math.floor(Number(options.limit)) : BACKFILL_LIMIT
    const key = typeof sessionId === 'string' ? sessionId.trim() : ''
    const file = findSessionLog(key)
    if (file === '') {
      return {
        ok: false,
        added: 0,
        scanned: '',
        sessionId: key,
        note: key === '' ? '找不到本机的会话日志，无法回填' : '这个会话还没有可读的日志（可能刚开），先发一句就有了',
      }
    }
    const prompts = promptsFromSessionLog(file)
    if (prompts.length === 0) return { ok: false, added: 0, scanned: file, sessionId: key, note: '会话日志里没有可用的用户提示词' }
    const bucket = bucketOf(key, '')
    const target = bucket === null ? store.legacy : bucket.items
    // 时间顺序 → 倒序（最新的排最前），去重，保留最近 limit 条
    const seen = new Set(target.map(item => item.text))
    const fresh = []
    for (let index = prompts.length - 1; index >= 0 && fresh.length < limit; index -= 1) {
      const text = prompts[index]
      if (seen.has(text)) continue
      seen.add(text)
      fresh.push({ id: crypto.randomUUID(), text, at: Date.now(), uses: 1 })
    }
    if (fresh.length === 0) return { ok: true, added: 0, scanned: file, sessionId: key, note: '这个会话的历史里已经有这些提示词了' }
    target.unshift(...fresh)
    target.length = Math.min(target.length, MAX_HISTORY_SIZE)
    if (bucket !== null) bucket.updatedAt = Date.now()
    writeStore()
    logger.info?.('prompt-history: 从会话日志回填了 ' + fresh.length + ' 条（' + (key || 'legacy') + '）')
    return { ok: true, added: fresh.length, scanned: file, sessionId: key, note: '已从本会话日志回填 ' + fresh.length + ' 条历史提示词' }
  }

  /**
   * 会话日志才是真相：事件钩子万一漏了（不同 DSH 版本注入的用户消息 source.kind 不一样），
   * 打开某一对话时若那格是空的，就当场从日志回填一次。同一会话 30 秒内只试一次，
   * 免得面板 8 秒轮询把日志反复解压。
   */
  const autoBackfillAt = new Map()
  const autoBackfill = sessionId => {
    const key = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (key === '') return null
    if ((store.buckets[key]?.items.length ?? 0) > 0) return null
    const last = autoBackfillAt.get(key) ?? 0
    if (Date.now() - last < 30_000) return null
    autoBackfillAt.set(key, Date.now())
    try {
      const result = backfillHistory(key, { limit: BACKFILL_LIMIT })
      return result.added > 0 ? result : null
    } catch (error) {
      logger.warn?.('prompt-history: 自动回填失败：' + (error?.message ?? error))
      return null
    }
  }

  // 首次装上（或刚迁移完）：legacy 与会话格都空，按最近日志回填一次，让 ↑ 当场可用。
  if (store.legacy.length === 0 && Object.keys(store.buckets).length === 0) {
    try {
      const result = backfillHistory('')
      if (result.added > 0) logger.info?.('prompt-history: ' + result.note + '（来源 ' + result.scanned + '）')
    } catch (error) {
      logger.warn?.('prompt-history: 回填失败：' + (error?.message ?? error))
    }
  }

  /* ── 数据面 ────────────────────────────────────────────────────────────── */

  const dispatch = async (method, args) => {
    const input = args && typeof args === 'object' ? args : {}
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    switch (method) {
      case 'status':
        return {
          plugin: 'prompt-history',
          version: PKG_VERSION,
          dataDir,
          historyPath,
          counts: {
            history: Object.values(store.buckets).reduce((sum, bucket) => sum + bucket.items.length, 0) + store.legacy.length,
            legacy: store.legacy.length,
            sessions: Object.keys(store.buckets).length,
            max: MAX_HISTORY_SIZE,
            maxSessions: MAX_SESSIONS,
          },
          sessions: sessionSummaries().slice(0, 20),
          historyHook: { ...historyHook },
        }
      case 'history.list': {
        // 空着就先从本会话日志补一次：用户打开面板该看到内容，而不是一句「还没有记录」
        const filled = autoBackfill(sessionId)
        return {
          sessionId,
          title: sessionId === '' ? '' : (store.buckets[sessionId]?.title ?? ''),
          items: itemsFor(sessionId),
          legacy: store.legacy.slice(),
          sessions: sessionSummaries(),
          autoBackfill: filled === null ? 0 : filled.added,
        }
      }
      case 'history.sessions':
        return { sessions: sessionSummaries(), legacy: store.legacy.length }
      case 'history.add':
        return recordPrompt(sessionId, input.text)
      case 'history.remove': {
        const key = sessionId === '' ? LEGACY_KEY : sessionId
        const list = key === LEGACY_KEY ? store.legacy : (store.buckets[key]?.items ?? [])
        const next = list.filter(item => item.id !== input.id)
        list.length = 0
        list.push(...next)
        if (key !== LEGACY_KEY && store.buckets[key] !== undefined) store.buckets[key].updatedAt = Date.now()
        writeStore()
        return next.slice()
      }
      case 'history.clear': {
        const key = sessionId === '' ? LEGACY_KEY : sessionId
        if (key === LEGACY_KEY) store.legacy = []
        else if (store.buckets[key] !== undefined) {
          store.buckets[key].items = []
          store.buckets[key].updatedAt = Date.now()
        }
        writeStore()
        return []
      }
      case 'history.adopt': {
        // 把升级前那批全局历史并进当前会话（用户显式点才做，避免串味）
        if (sessionId === '') throw new Error('缺少 sessionId，无法并入')
        const bucket = bucketOf(sessionId, '')
        const seen = new Set(bucket.items.map(item => item.text))
        const moved = store.legacy.filter(item => !seen.has(item.text))
        store.legacy = store.legacy.filter(item => seen.has(item.text))
        bucket.items = [...moved, ...bucket.items].slice(0, MAX_HISTORY_SIZE)
        bucket.updatedAt = Date.now()
        writeStore()
        return { moved: moved.length, items: bucket.items.slice() }
      }
      case 'history.backfill':
        return { ...backfillHistory(sessionId, input), items: itemsFor(sessionId), sessions: sessionSummaries() }
      default:
        throw new Error('未知数据方法：' + method)
    }
  }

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
      const value = await dispatch(method, envelope?.args ?? {})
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
        scope.effect?.(() => () => { try { dispose?.() } catch { /* 已释放 */ } }, 'prompt-history data route')
        logger.debug?.('prompt-history: 数据面已挂载（POST ' + DATA_ROUTE + '）')
      } catch (error) {
        logger.warn?.('prompt-history: 数据路由注册失败：' + (error?.message ?? error))
      }
    })
  }

  const total = Object.values(store.buckets).reduce((sum, bucket) => sum + bucket.items.length, 0) + store.legacy.length
  logger.info?.('prompt-history: 就绪（' + Object.keys(store.buckets).length + ' 个会话 / ' + total + ' 条历史，' + dataDir + '）')
}

export const internals = { MAX_HISTORY_SIZE, BACKFILL_LIMIT, MAX_SESSIONS, DATA_ROUTE, LEGACY_KEY, productRoot, stripPluginNotices, cleanPromptText, isPluginNotice, PLUGIN_NOTICE_MARKERS }
