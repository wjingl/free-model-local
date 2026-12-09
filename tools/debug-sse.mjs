/** 一次性调试：进程内拉起服务 → 直接对本地假接口打 kilo-auto/free → 打印 SSE 事件 → 关闭。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const service = await import(`file:///${path.join(root, 'core/packages/standalone/service.mjs').replace(/\\/g, '/')}`)
const started = await service.startStandalone({ dataDir: path.join(root, 'data'), refresh: false })
console.log('service at', started.url)
const settings = JSON.parse(fs.readFileSync(path.join(root, 'data', 'settings.json'), 'utf8'))
const key = settings.forwardKey
const port = started.port
const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: 'kilo-auto/free', stream: true, stream_options: { include_usage: true }, max_tokens: 64, messages: [{ role: 'user', content: '回复一个字：好' }] }),
})
console.log('HTTP', res.status)
const text = await res.text()
for (const frame of text.split('\n')) if (frame.startsWith('data:')) {
  const s = frame.slice(5).trim()
  if (s === '[DONE]') { console.log('[DONE]'); continue }
  try {
    const event = JSON.parse(s)
    console.log('event keys:', Object.keys(event), '| choices[0] keys:', event.choices?.[0] ? Object.keys(event.choices[0]) : '-', '| usage:', event.usage === undefined ? '-' : JSON.stringify(event.usage))
  } catch { console.log('raw:', s) }
}
await started.close()
console.log('service closed')
