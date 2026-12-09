#!/usr/bin/env node
// DSH 半身插件冒烟测试：不启动 DSH，直接对运行中的 free-model-local 假接口
// 走一遍 listModels → resolveModel → stream() 的 harness shape 翻译流。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FreeModelLocalAdapter } from '../packages/dsh-free-model-local/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = process.env.FREE_MODEL_LOCAL_DATA ? path.resolve(process.env.FREE_MODEL_LOCAL_DATA) : path.join(root, 'data')
const settingsFile = path.join(dataDir, 'settings.json')
if (!fs.existsSync(settingsFile)) { console.error('没有找到 data/settings.json，先 start.cmd 启动服务'); process.exit(1) }
const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
const port = Number.isInteger(settings.standalonePort) && settings.standalonePort > 0 ? settings.standalonePort : 18900
const adapter = new FreeModelLocalAdapter({ logger: console, channels: [] })
adapter.setGateway(`http://127.0.0.1:${port}/v1`, settings.forwardKey)
await adapter.refresh()
const rows = [...adapter.rawById.keys()]
const firstFree = rows.find(id => id === 'kilo-auto/free') ?? rows.find(id => !id.includes('/')) ?? rows[0]
console.log('模型数:', adapter.rawById.size)
console.log('测试模型:', firstFree)

const resolved = await adapter.resolveModel('free-model-local', firstFree)
console.log('resolveModel:', JSON.stringify(resolved))

const call = await adapter.prepareCall('free-model-local', firstFree)
const chunks = []
const options = {
  provider: 'free-model-local',
  model: firstFree,
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] },
  ],
  maxTokens: 1024,
  signal: undefined,
}
const timer = setTimeout(() => console.error('超时（60s）未完成'), 60_000)
const a = call.stream(options)
for await (const chunk of a) {
  chunks.push(chunk)
  // 每帧错误字段检查：不得携带 undefined 值
  for (const [k, v] of Object.entries(chunk)) {
    if (v === undefined && chunk.type !== 'usage') throw new Error(`chunk ${chunk.type} 有 undefined 字段：${k}`)
  }
  if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
}
clearTimeout(timer)
const kinds = chunks.map(c => c.type).join(',')
console.log(`\n--- 帧序: ${kinds}`)
const usage = chunks.find(c => c.type === 'usage')
console.log('usage:', JSON.stringify(usage))
console.log('finish:', JSON.stringify(chunks.at(-1)))
if (chunks.at(-1)?.type !== 'finish') throw new Error('最后一帧不是 finish')
console.log('SMOKE OK')
