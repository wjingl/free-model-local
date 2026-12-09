#!/usr/bin/env node
// free-model-local 私有入口 —— 基于 Ebony-Vinyl/dsh-our-free-model (v2.x) 的
// packages/standalone 独立服务改制的完全本地化免费模型中转。
// 数据、凭据、账本全部落在 <产品>/data，不依赖 DSH / Cordis / 宿主凭据库 / 原作者网关。
import path from 'node:path'
import fs from 'node:fs'
import { startStandalone } from './service.mjs'

const DEFAULT_PORT = 18900
const PRODUCT_DIR = path.resolve(import.meta.dirname, '..', '..', '..')
const DEFAULT_DATA_DIR = path.join(PRODUCT_DIR, 'data')
const usage = `free-model-local —— 本地私有免费模型中转
用法：node core/packages/standalone/cli.mjs [选项]（或直接运行产品根目录的 start.cmd）

  --port <端口>       监听端口，默认 ${DEFAULT_PORT}（冲突时自动选择可用端口，并记住）
  --data-dir <目录>   数据目录，默认 <产品目录>/data；也可用环境变量 OFM_HOME 覆盖
  --no-refresh        跳过启动与周期刷新；仍可手动刷新和推理（不影响签到/续期/登录轮询）
  --probe             启动时强制发可用性探测（会产生上游请求，并保存设置）
  --help              显示帮助

固定行为：
  · 渠道白名单：OpenCode、TRAE（字节）、CodeBuddy（WorkBuddy 国内版）、MiniMax Code
  · 无 EAC / 无公告 / 无自更新 / 无局域网中继 —— 全部移除
  · 每日自动签到（UTC+8 计算日期，可在网页设置的渠道页关闭）
  · /v1/models 与 /v1/chat/completions 需携带 Bearer <API Key>（Key 在 data/settings.json）
  · 只监听 127.0.0.1
`

async function main() {
  const options = {}
  for (let index = 2; index < process.argv.length; index++) {
    const flag = process.argv[index]
    if (flag === '--help') { process.stdout.write(usage); return }
    if (flag === '--no-refresh') { options.refresh = false; continue }
    if (flag === '--probe') { options.probe = true; continue }
    if (!['--port', '--data-dir'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
      throw new Error(`未知选项或缺少参数：${flag}`)
    }
    const value = process.argv[++index]
    if (flag === '--port') {
      if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('端口必须为 0 到 65535 的整数')
      options.port = Number(value)
    } else options.dataDir = path.resolve(value)
  }
  if (!options.dataDir) options.dataDir = DEFAULT_DATA_DIR
  fs.mkdirSync(PRODUCT_DIR, { recursive: true })
  const service = await startStandalone(options)
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    void service.close().catch(error => {
      process.stderr.write(`停止失败：${error.message}\n`)
      process.exitCode = 1
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.stdout.write(`${service.product} ${service.version}\n管理页面（10 分钟内一次性登录链接）：${service.managementUrl}\n假接口：${service.url}/v1\nAPI Key 保存在：${service.keyFile}\n`)
}

main().catch(error => {
  process.stderr.write(`启动失败：${error.code === 'EEXIST' ? '数据目录已被服务占用，请检查 data/service.lock 中的进程；确认旧进程停止后再移除锁文件。' : error.message}\n`)
  process.exitCode = 1
})
