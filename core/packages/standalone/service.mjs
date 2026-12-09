import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createModelRuntime, createRuntimeStores } from '../../src/core/runtime.js'
import { generateKey, startForwardServer } from '../../src/forward.js'
import { isLoopbackHost } from '../../src/trust.js'
import { createManagement } from './management.mjs'
import { createChannelRuntime } from './channels/runtime.mjs'

// 私有化补丁（free-model-local）：EAC 为原作者中央网关车道，无法本地化，按需求整体移除。
const PRODUCT = 'free-model-local'
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

const SCHEDULER_OFF = new Set(['0', 'false', 'off', 'no', 'disabled'])
/** 增量开关：默认开启，OFM_SCHEDULER=0/false/off 关闭；启动失败只告警，不影响原服务。 */
function schedulerEnabled(env = process.env, dataDir) {
  const raw = typeof env.OFM_SCHEDULER === 'string' ? env.OFM_SCHEDULER.trim().toLowerCase() : ''
  if (raw !== '' && SCHEDULER_OFF.has(raw)) return false
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'scheduler.config.json'), 'utf8'))
    if (config.enabled === false) return false
  } catch { /* 首次启动还没有配置文件 */ }
  return true
}
function optionalPort(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const port = Number(value)
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined
}

export function resolveStandaloneDataDir(env = process.env, home = os.homedir()) {
  // 私有化补丁：默认数据目录随产品目录走（<产品>/data），保持完全本地私有。
  const configured = typeof env.OFM_HOME === 'string' ? env.OFM_HOME.trim() : ''
  if (configured !== '') return path.resolve(configured)
  try { return path.resolve(path.join(import.meta.dirname, '..', '..', '..', 'data')) } catch { return path.join(home, '.free-model-local') }
}

/** 直接创建核心和 HTTP 服务，不加载插件入口、Cordis 或 DSH 凭据。 */
export async function startStandalone({
  dataDir = resolveStandaloneDataDir(), host = '127.0.0.1', port,
  logger = console, refresh = true, probe,
} = {}) {
  if (!isLoopbackHost(host)) throw new TypeError('the standalone service binds a loopback address only')
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be an absolute path')
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const lockFile = path.join(dataDir, 'service.lock')
  const lock = fs.openSync(lockFile, 'wx', 0o600)
  let stores
  let runtime
  let listener
  let management
  let channels
  let scheduler
  let timer
  let refreshInFlight
  let closing
  let stopped = false
  const releaseLock = () => {
    fs.closeSync(lock)
    fs.unlinkSync(lockFile)
  }
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, product: PRODUCT }))
    stores = createRuntimeStores({ dataDir, logger })
    const { settings } = stores
    const savedPort = settings.get().standalonePort
    const requestedPort = port ?? (Number.isInteger(savedPort) && savedPort >= 0 && savedPort <= 65535 ? savedPort : 18900)
    const existingKey = settings.get().forwardKey
    const key = typeof existingKey === 'string' && existingKey !== '' ? existingKey : generateKey()
    settings.update({ forwardKey: key, ...probe === undefined ? {} : { standaloneProbe: probe === true } })
    settings.flush()
    if (settings.writeFailed) throw new Error('could not persist the standalone API key')
    runtime = createModelRuntime({
      ...stores, logger, attributionUserAgent: `${PRODUCT}/${VERSION}`,
    })
    channels = await createChannelRuntime({ dataDir, logger, stats: stores.stats })
    const core = runtime
    runtime = {
      ...core,
      get egress() { return core.egress },
      get gatewayLatency() { return core.gatewayLatency },
      get catalog() { return [...core.catalog, ...channels.publicModelRows().map(row => ({ ...row, contextWindow: row.context_window, maxOutput: row.max_tokens }))] },
      state: () => ({ ...core.state(), catalog: [...core.catalog, ...channels.publicModelRows()] }),
      publicModelRows: () => [...core.publicModelRows(), ...channels.publicModelRows()],
      complete: (request, onChunk) => channels.handles(request.model) ? channels.complete(request, onChunk) : core.complete(request, onChunk),
      async refreshCatalog(options) {
        if (stopped) return
        await Promise.all([core.refreshCatalog(options), channels.refresh().catch(error => { if (!stopped) throw error })])
      },
    }
    management = createManagement({
      stores, runtime, channels, eac: undefined,
      info: () => ({
        product: PRODUCT, version: VERSION, dataDir,
        baseUrl: `http://${host === '::1' ? '[::1]' : host}:${listener?.port ?? requestedPort}`,
        automaticRefresh: refresh,
        networkMode: process.env.OFM_TEST_UPSTREAM ? 'fixture' : 'live',
        capabilities: { anonymous: true, kilo: true, eac: false, accountChannels: true, webUi: true },
      }),
      onSettingsChanged: () => { if (!refreshInFlight) scheduleRefresh() },
    })
    listener = await startForwardServer({
      config: () => ({ host, port: requestedPort, enabled: settings.get().enabled !== false, key: settings.get().forwardKey }),
      complete: runtime.complete,
      modelRows: runtime.publicModelRows,
      health: () => ({
        ok: true, service: PRODUCT, product: 'standalone', version: VERSION,
        capabilities: { anonymous: true, kilo: true, eac: false, accountChannels: true, webUi: true },
      }),
      handleRequest: management.handleRequest,
      log: message => logger.warn?.(`our-free-model standalone: ${message}`),
    })
    management.setPort(listener.port)
    settings.update({ standalonePort: listener.port })
    settings.flush()

    // 增量调度器：独立端口上的 OpenAI 兼容代理，原端口与 dsh 路径不变。
    if (settings.get().enabled !== false && schedulerEnabled(process.env, dataDir)) {
      try {
        const { createScheduler } = await import('./scheduler.mjs')
        const explicitPort = optionalPort(process.env.OFM_SCHEDULER_PORT)
        scheduler = await createScheduler({
          dataDir,
          upstreamBaseUrl: `http://${host === '::1' ? '[::1]' : host}:${listener.port}/v1`,
          key: settings.get().forwardKey,
          logger,
          host,
          ...(explicitPort === undefined ? { basePort: listener.port } : { port: explicitPort }),
        })
      } catch (error) {
        scheduler = undefined
        logger.warn?.(`our-free-model standalone: scheduler unavailable (${error?.message ?? error})`)
      }
    }

    function scheduleRefresh() {
      clearTimeout(timer)
      if (stopped || !refresh) return
      const minutes = Number(settings.get().probeIntervalMinutes)
      timer = setTimeout(() => { void refreshModels() }, (Number.isFinite(minutes) && minutes > 0 ? Math.max(1, minutes) : 15) * 60_000)
      timer.unref?.()
    }
    function refreshModels(force = false) {
      if (refreshInFlight) return refreshInFlight
      refreshInFlight = runtime.refreshCatalog({ probe: settings.get().standaloneProbe === true, force })
        .catch(error => {
          if (!stopped) logger.warn?.(`our-free-model standalone: catalog refresh failed (${error?.message ?? error})`)
        })
        .finally(() => { refreshInFlight = undefined; scheduleRefresh() })
      return refreshInFlight
    }
    // 启动可强制探测；后续周期刷新遵守核心的限流退避。
    const ready = Promise.all([channels.ready, refresh ? refreshModels(settings.get().standaloneProbe === true) : Promise.resolve()])
    return {
      product: PRODUCT, version: VERSION, dataDir,
      url: `http://${host === '::1' ? '[::1]' : host}:${listener.port}`,
      managementUrl: `http://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.bootstrapFragment}`,
      port: listener.port,
      scheduler, schedulerUrl: scheduler?.url,
      keyFile: path.join(dataDir, 'settings.json'),
      runtime, channels, ready,
      close() {
        if (closing !== undefined) return closing
        stopped = true
        clearTimeout(timer)
        management.dispose()
        runtime.dispose()
        closing = (async () => {
          try { await Promise.all([listener.close(), channels.close(), scheduler?.close()]) } finally {
            stores.dispose()
            releaseLock()
          }
        })()
        return closing
      },
    }
  } catch (error) {
    stopped = true
    clearTimeout(timer)
    management?.dispose()
    runtime?.dispose()
    await scheduler?.close()
    if (listener) await listener.close()
    await channels?.close()
    stores?.dispose()
    releaseLock()
    throw error
  }
}
