// 本地模型生命周期服务入口（可选，独立进程）。
// node tools/local-runtime-service.mjs [--port 18911] [--idle-unload-sec 300] [--max-model-bytes 1073741824]
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLocalRuntime } from '../core/packages/standalone/local-runtime.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = path.join(ROOT, 'data')
const args = process.argv.slice(2)
const flag = name => {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}
const override = {}
if (flag('--port')) override.port = Number(flag('--port'))
if (flag('--idle-unload-sec')) override.idleUnloadSec = Number(flag('--idle-unload-sec'))
if (flag('--max-model-bytes')) override.maxModelBytes = Number(flag('--max-model-bytes'))
if (flag('--max-concurrent')) override.maxConcurrent = Number(flag('--max-concurrent'))
if (flag('--max-queue')) override.maxQueue = Number(flag('--max-queue'))
if (flag('--preload')) override.preload = flag('--preload') !== 'false'

const runtime = createLocalRuntime({ dataDir, config: Object.keys(override).length ? override : null })
const server = await runtime.start()
if (server) {
  const address = server.address()
  console.log(JSON.stringify({
    ready: true,
    service: 'local-runtime',
    port: address.port,
    preload: runtime.config.preload,
    idleUnloadSec: runtime.config.idleUnloadSec,
    maxConcurrent: runtime.config.maxConcurrent,
    maxQueue: runtime.config.maxQueue,
    maxModelBytes: runtime.config.maxModelBytes,
    allowedTiers: runtime.config.allowedTiers,
    logFile: runtime.logFile,
    stateFile: runtime.stateFile
  }))
}

let closing = false
async function shutdown(signal) {
  if (closing) return
  closing = true
  runtime.state && (runtime.state.lastError = `shutdown by ${signal}`)
  await runtime.close().catch(() => { })
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
