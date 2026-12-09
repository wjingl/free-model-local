import { FreeModelLocalAdapter } from '../packages/dsh-free-model-local/index.js'

const captured = []
const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'

globalThis.fetch = async (url, init) => {
  captured.push(JSON.parse(init.body))
  const bytes = new TextEncoder().encode(sse)
  let sent = false
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined }
            sent = true
            return { done: false, value: bytes }
          },
          cancel() {},
          releaseLock() {},
        }
      },
    },
  }
}

const adapter = new FreeModelLocalAdapter({ logger: { debug() {}, warn() {}, info() {} }, channels: ['trae'] })
adapter.setGateway('http://127.0.0.1:1/v1', 'k'.repeat(16))

for (const depth of [0, 1, 3]) {
  captured.length = 0
  for await (const chunk of adapter.translateOnce('trae/x', { messages: [{ role: 'user', content: 'hi' }] }, [], {}, depth)) void chunk
  const body = captured[0] ?? {}
  console.log(`depth=${depth} reasoning_effort=${body.reasoning_effort} max_tokens=${body.max_tokens}`)
}

captured.length = 0
for await (const chunk of adapter.translateOnce('trae/x', { messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'low', maxTokens: 123 }, [], {}, 3)) void chunk
console.log('explicit override:', captured[0].reasoning_effort, captured[0].max_tokens)
