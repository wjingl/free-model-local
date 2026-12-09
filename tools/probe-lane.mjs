import fs from 'node:fs'
const settings = JSON.parse(await fs.promises.readFile(new URL('../data/settings.json', import.meta.url), 'utf8'))
for (const model of ['kilo-auto/free', 'openrouter/free', 'mimo-v2.6-flash-free', 'deepseek-v4.1-flash-free']) {
  const res = await fetch('http://127.0.0.1:18900/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.forwardKey}` },
    body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: '只回复两个字：收到' }], max_tokens: 512 }),
  })
  const text = await res.text()
  const ok = !text.includes('error')
  console.log('===', model, res.status, ok ? 'OK' : 'REJECTED')
  console.log(text.replaceAll('\n', ' ').slice(0, 700))
  if (ok) break
}
