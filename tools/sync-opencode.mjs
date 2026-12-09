#!/usr/bin/env node
// 将本机 free-model-local 的"假接口"写入 OpenCode 的模型配置（~/.config/opencode/opencode.json）。
// 规则：只新增/更新名为 `local-free` 的 provider 条目，绝不改动用户已有的其它 provider。
// 模型清单自动从假接口 /v1/models 抓取 —— 各渠道的工具更新模型后，重跑一次本脚本即可适配。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PRODUCT_DIR = path.resolve(import.meta.dirname, '..')
const dataDir = process.env.OFM_HOME ? path.resolve(process.env.OFM_HOME) : path.join(PRODUCT_DIR, 'data')
const settingsPath = path.join(dataDir, 'settings.json')
const PROVIDER_ID = 'local-free'

const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
const port = Number.isInteger(settings.standalonePort) && settings.standalonePort > 0 ? settings.standalonePort : 18900
const key = settings.forwardKey
if (typeof key !== 'string' || key.length < 8) { console.error(`settings.json 中没有 API Key：${settingsPath}`); process.exit(1) }

const base = `http://127.0.0.1:${port}/v1`
const listed = await (await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` } })).json()
if (!Array.isArray(listed?.data) || listed.data.length === 0) { console.error('假接口没有返回任何模型，先启动服务并确认渠道已登录账号'); process.exit(1) }

const models = {}
for (const row of listed.data) {
  models[row.id] = { name: row.name ?? row.id }
}
// 有序输出，避免 diff 噪音
const ordered = Object.fromEntries(Object.entries(models).sort(([a], [b]) => a.localeCompare(b)))

const configDir = path.join(os.homedir(), '.config', 'opencode')
const configPath = path.join(configDir, 'opencode.json')
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : { $schema: 'https://opencode.ai/config.json' }
if (JSON.stringify(config).length > 2) {
  fs.copyFileSync(configPath, path.join(configDir, `opencode.json.bak-${Date.now()}`))
}
config.provider = config.provider ?? {}
const previous = config.provider[PROVIDER_ID]
config.provider[PROVIDER_ID] = {
  name: '本地免费中转',
  npm: '@ai-sdk/openai-compatible',
  options: { baseURL: base, apiKey: key },
  models: ordered,
}
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

const now = new Set(Object.keys(ordered))
const before = new Set(Object.keys(previous?.models ?? {}))
const added = [...now].filter(id => !before.has(id))
const removed = [...before].filter(id => !now.has(id))
console.log(`已写入 ${configPath}`)
console.log(`provider: ${PROVIDER_ID} → ${base}（本地假接口，模型 ${Object.keys(ordered).length} 个，PC 环境回环地址仅本机可用）`)
if (added.length) console.log(`新增模型：${added.join(', ')}`)
if (removed.length) console.log(`移除模型：${removed.join(', ')}`)
if (!added.length && !removed.length) console.log('模型清单无变化')
