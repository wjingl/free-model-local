/**
 * dsh-session-queue — 对话队列（宿主半身）。
 *
 * 从 dsh-free-model-local 里抽出来的独立插件：只管「还没发出去的话」，
 * 不碰模型、不碰渠道、不碰候选链，因此可以被任何一个 DSH 组合单独安装。
 *
 * 两块职责：
 *  1. 持久队列：会话里排队的条目落盘到 `<data>/pending-queue.json`，DSH 崩了/重启了还在；
 *  2. 原生队列镜像：DSH 自带队列（inbox 的 next-turn）只活在内存里，出现一条就备份一条，
 *     真的执行掉了才删备份 —— 崩溃重启后仍能接手。
 *
 * 「已经发过的话」（提示词历史 / ↑ 键回顾）已经拆到独立插件 dsh-prompt-history，
 * 本插件不再订阅 session/event、不再读写 prompt-history.json。
 *
 * 数据面：POST /api/session-queue（仅本机 loopback），客户端半身直接打这个路由。
 * 与 free-model-local 共用同一个 data 目录（都读本包的 data-dir.txt），所以老用户升级时
 * 队列天然延续，不需要迁移脚本。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url))
const DATA_ROUTE = '/api/session-queue'
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version } catch { return '0.0.0' }
})()
const MAX_QUEUE_SIZE = 32
/** 原生队列备份的保鲜期：超过 2 小时的备份基本是「已经发过、只是页面重载过」的残影。 */
const BACKUP_TTL_MS = 2 * 60 * 60_000

/** 产品根：包目录往上两级，能用 data-dir.txt 指路就用它（与 free-model-local 保持一致）。 */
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

/** 数据目录：显式配置 → SESSION_QUEUE_DATA → FREE_MODEL_LOCAL_DATA → 产品根/data。 */
export function resolveDataDir(config) {
  if (typeof config?.dataDir === 'string' && config.dataDir.trim() !== '') return path.resolve(config.dataDir)
  const own = process.env.SESSION_QUEUE_DATA
  if (typeof own === 'string' && own.trim() !== '') return path.resolve(own)
  const shared = process.env.FREE_MODEL_LOCAL_DATA
  if (typeof shared === 'string' && shared.trim() !== '') return path.resolve(shared)
  return path.join(productRoot(), 'data')
}

export const name = 'session-queue'

export const inject = []

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const dataDir = resolveDataDir(config)
  try { fs.mkdirSync(dataDir, { recursive: true }) } catch { /* 目录不可写时后续读写会各自失败 */ }

  const queuePath = path.join(dataDir, 'pending-queue.json')
  const resumeFlagPath = path.join(dataDir, 'resume-queue.enabled')
  const autoDrainPath = path.join(dataDir, 'queue-autodrain.disabled')

  const pruneBackups = list => {
    const now = Date.now()
    return list.filter(item => !(item?.backup === true && now - Number(item.at ?? 0) > BACKUP_TTL_MS))
  }
  const readQueueDisk = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(queuePath, 'utf8'))
      if (!Array.isArray(parsed)) return []
      const kept = pruneBackups(parsed)
      if (kept.length !== parsed.length) {
        try { fs.writeFileSync(queuePath, JSON.stringify(kept, null, 2), 'utf8') } catch { /* 静默失败 */ }
      }
      return kept.slice(0, MAX_QUEUE_SIZE)
    } catch { return [] }
  }
  const writeQueueDisk = next => {
    try { fs.writeFileSync(queuePath, JSON.stringify(next, null, 2), 'utf8') } catch { /* 静默失败 */ }
  }
  const pendingQueue = readQueueDisk()
  const sweepBackups = () => {
    const kept = pruneBackups(pendingQueue)
    if (kept.length === pendingQueue.length) return
    pendingQueue.length = 0
    pendingQueue.push(...kept)
    writeQueueDisk(pendingQueue)
  }

  /** 「手动启动队列」的握手信号：设置页按一下，输入区助手下一次轮询就接手。 */
  let drainRequest = 0
  const autoResumeQueue = () => fs.existsSync(resumeFlagPath)
  const autoDrainQueue = () => !fs.existsSync(autoDrainPath)

  /**
   * 拖拽排序的核心：把一项挪到目标位置。
   *
   * 用「先摘出来、再插进去」而不是交换 —— 拖拽的语义是「插到这个位置之前/之后」，
   * 交换只会让中间那些条目的相对顺序原地打转。
   * `to` 按移动完成后的下标解释：0 = 队首，length = 队尾。
   */
  const moveItem = (id, to) => {
    const index = pendingQueue.findIndex(item => item.id === id)
    if (index === -1) throw new Error('队列项不存在')
    const [item] = pendingQueue.splice(index, 1)
    const target = Math.max(0, Math.min(Number.isFinite(Number(to)) ? Math.trunc(Number(to)) : pendingQueue.length, pendingQueue.length))
    pendingQueue.splice(target, 0, item)
    writeQueueDisk(pendingQueue)
    return pendingQueue.slice()
  }

  /** 整表重排：客户端拖完把完整 id 顺序发上来，服务端按这个顺序落地（防并发漂移）。 */
  const reorderItems = ids => {
    if (!Array.isArray(ids)) throw new Error('ids 必填')
    const wanted = ids.map(id => String(id))
    const known = new Map(pendingQueue.map(item => [item.id, item]))
    const next = []
    for (const id of wanted) {
      const item = known.get(id)
      if (item !== undefined && !next.includes(item)) next.push(item)
    }
    // 客户端没提到的条目（并发新增）按原顺序补在尾部，绝不丢
    for (const item of pendingQueue) if (!next.includes(item)) next.push(item)
    pendingQueue.length = 0
    pendingQueue.push(...next.slice(0, MAX_QUEUE_SIZE))
    writeQueueDisk(pendingQueue)
    return pendingQueue.slice()
  }

  const dispatch = async (method, args = {}) => {
    const input = args && typeof args === 'object' ? args : {}
    switch (method) {
      case 'status':
        return {
          plugin: 'session-queue',
          version: PKG_VERSION,
          dataDir,
          queuePath,
          counts: { queued: pendingQueue.length, max: MAX_QUEUE_SIZE },
          autoResume: autoResumeQueue(),
          autoDrain: autoDrainQueue(),
          drainRequest,
        }
      case 'pendingQueue.list':
        sweepBackups()
        return pendingQueue.slice(0, MAX_QUEUE_SIZE)
      case 'pendingQueue.add': {
        if (typeof input.text !== 'string' || input.text.trim() === '') throw new Error('text 必填')
        if (pendingQueue.length >= MAX_QUEUE_SIZE) throw new Error(`队列已满（上限 ${MAX_QUEUE_SIZE}）`)
        pendingQueue.push({ id: String(input.id || crypto.randomUUID()), text: input.text, createdAt: Date.now() })
        writeQueueDisk(pendingQueue)
        return pendingQueue.slice()
      }
      case 'pendingQueue.edit': {
        const idx = pendingQueue.findIndex(item => item.id === input.id)
        if (idx === -1) throw new Error('队列项不存在')
        if (typeof input.text !== 'string' || input.text.trim() === '') throw new Error('text 必填')
        pendingQueue[idx].text = input.text
        pendingQueue[idx].updatedAt = Date.now()
        writeQueueDisk(pendingQueue)
        return pendingQueue.slice()
      }
      /*
       * 取队首。带 id 时按 id 取 —— 客户端要跳过「归 DSH 原生队列管的镜像备份」，
       * 盲取队首会把备份当成待发再发一遍（双发）。
       */
      case 'pendingQueue.pop': {
        const wanted = typeof input.id === 'string' ? input.id.trim() : ''
        let popped = null
        if (wanted === '') popped = pendingQueue.shift() ?? null
        else {
          const idx = pendingQueue.findIndex(item => item.id === wanted)
          if (idx !== -1) popped = pendingQueue.splice(idx, 1)[0] ?? null
        }
        writeQueueDisk(pendingQueue)
        return popped
      }
      case 'pendingQueue.restore': {
        if (typeof input.text !== 'string' || input.text.trim() === '') return pendingQueue.slice()
        const item = {
          id: typeof input.id === 'string' && input.id !== '' ? input.id : crypto.randomUUID(),
          text: input.text,
          createdAt: Number(input.createdAt) || Date.now(),
          restoredAt: Date.now(),
        }
        if (pendingQueue.some(existing => existing.id === item.id)) return pendingQueue.slice()
        const at = Number.isFinite(Number(input.index)) ? Math.max(0, Math.trunc(Number(input.index))) : 0
        pendingQueue.splice(Math.min(at, pendingQueue.length), 0, item)
        if (pendingQueue.length > MAX_QUEUE_SIZE) pendingQueue.length = MAX_QUEUE_SIZE
        writeQueueDisk(pendingQueue)
        return pendingQueue.slice()
      }
      case 'pendingQueue.remove': {
        const idx = pendingQueue.findIndex(item => item.id === input.id)
        if (idx !== -1) pendingQueue.splice(idx, 1)
        writeQueueDisk(pendingQueue)
        return pendingQueue.slice()
      }
      /* 拖拽排序：单条挪位（输入区小面板用） */
      case 'pendingQueue.move':
        return moveItem(String(input.id ?? ''), input.to)
      /* 拖拽排序：整表落地（设置页长列表用，一次提交完整顺序） */
      case 'pendingQueue.reorder':
        return reorderItems(input.ids)
      case 'pendingQueue.clear':
        pendingQueue.length = 0
        writeQueueDisk([])
        return []
      case 'pendingQueue.interrupt': {
        pendingQueue.length = 0
        writeQueueDisk([])
        logger?.info?.('session-queue: 任务队列已清空')
        return { interrupted: true }
      }
      case 'pendingQueue.autoResume': {
        const next = Boolean(input.enabled)
        if (next) fs.writeFileSync(resumeFlagPath, '1', 'utf8')
        else { try { fs.unlinkSync(resumeFlagPath) } catch { /* 本来就没有 */ } }
        return { autoResume: next, items: pendingQueue.slice() }
      }
      case 'pendingQueue.state':
        sweepBackups()
        return { items: pendingQueue.slice(), autoResume: autoResumeQueue(), autoDrain: autoDrainQueue(), drainRequest, max: MAX_QUEUE_SIZE }
      /*
       * DSH 原生队列（inbox 的 next-turn）只活在会话里，DSH 一崩就没了。
       * 每次原生队列里出现新的一条，就在磁盘上留一份备份；原生那条真的被执行掉
       * （我们亲眼看到它从队列里消失）才删备份。崩溃后原生队列是空的 —— 但我们
       * 从未观察到那些条目消失，所以备份会留着，下次启动仍可手动/自动续发。
       */
      case 'pendingQueue.mirror': {
        const nativeId = typeof input.nativeId === 'string' ? input.nativeId.trim() : ''
        const text = typeof input.text === 'string' ? input.text : ''
        if (nativeId === '' || text.trim() === '') return pendingQueue.slice()
        const existing = pendingQueue.find(item => item.nativeId === nativeId)
        if (existing !== undefined) {
          if (existing.text !== text) { existing.text = text; writeQueueDisk(pendingQueue) }
          return pendingQueue.slice()
        }
        pendingQueue.push({ id: crypto.randomUUID(), text, nativeId, backup: true, at: Date.now() })
        if (pendingQueue.length > MAX_QUEUE_SIZE) pendingQueue.splice(0, pendingQueue.length - MAX_QUEUE_SIZE)
        writeQueueDisk(pendingQueue)
        return pendingQueue.slice()
      }
      case 'pendingQueue.forgetNative': {
        const nativeId = typeof input.nativeId === 'string' ? input.nativeId : ''
        if (nativeId === '') return pendingQueue.slice()
        const kept = pendingQueue.filter(item => item.nativeId !== nativeId)
        if (kept.length !== pendingQueue.length) {
          pendingQueue.length = 0
          pendingQueue.push(...kept)
          writeQueueDisk(pendingQueue)
        }
        return pendingQueue.slice()
      }
      case 'pendingQueue.requestDrain':
        drainRequest += 1
        return { drainRequest, items: pendingQueue.slice() }
      case 'pendingQueue.autoDrain': {
        const next = Boolean(input.enabled)
        try {
          if (next) { if (fs.existsSync(autoDrainPath)) fs.unlinkSync(autoDrainPath) }
          else fs.writeFileSync(autoDrainPath, '1', 'utf8')
        } catch { /* 写不了标记文件就只在本次进程内生效 */ }
        return { autoDrain: next, items: pendingQueue.slice() }
      }
      default:
        throw new Error(`未知数据方法：${method}`)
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
        scope.effect?.(() => () => { try { dispose?.() } catch { /* 已释放 */ } }, 'session-queue data route')
        logger.debug?.(`session-queue: 数据面已挂载（POST ${DATA_ROUTE}）`)
      } catch (error) {
        logger.warn?.(`session-queue: 数据路由注册失败：${error?.message ?? error}`)
      }
    })
  }

  logger.info?.(`session-queue: 队列就绪（${pendingQueue.length}/${MAX_QUEUE_SIZE} 条，${dataDir}）`)
}

export const internals = { MAX_QUEUE_SIZE, BACKUP_TTL_MS, DATA_ROUTE, productRoot }
