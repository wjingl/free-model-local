// 签到实证工具：直接向服务端的积分接口取证，回答「今天到底签到了没有、积分到底进没进」。
//
// 为什么不看 credits.claimAll 的返回值：那个接口对「今天已签到」是幂等的——重复调用
// 一样返回成功、一样给 claimed 计数，光看返回值分不清「真领到了」和「早就领过了」。
// 只有两种证据算数：
//   1) 积分包里出现「今天这一笔」（签到奖励/每日登录奖励，remaining>0 或 used>0，
//      且到期日 ≈ 今天 + 该渠道的奖励有效期）；
//   2) 签到前后余额差为正（插件 checkin.run 里的 balanceProof 就是干这个的）。
// 这个脚本走第 1 条：逐个渠道、逐个账号打印积分包明细，人工可直接核对。
//
// 用法：node tools/checkin-proof.mjs [provider...]
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const settings = JSON.parse(fs.readFileSync(path.join(root, 'data/settings.json'), 'utf8'))
const port = Number.isInteger(settings.standalonePort) ? settings.standalonePort : 18900
const key = settings.forwardKey
if (typeof key !== 'string' || key.length < 8) {
  console.error('data/settings.json 里没有 forwardKey，读不到管理面接口')
  process.exit(1)
}

const rpc = async (method, payload = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/management/channels/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ method, payload }),
    signal: AbortSignal.timeout(45_000),
  })
  const body = await res.json()
  if (body?.ok === false) throw new Error(`${method}: ${body.error?.message ?? 'failed'}`)
  return body?.value
}

const today = new Date()
const dayOf = ms => (ms ? new Date(ms).toISOString().slice(0, 10) : '')
const daysFromToday = ms => (ms ? Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date(today).setHours(0, 0, 0, 0)) / 86_400_000) : null)

// 「今天这一笔」的判据：奖励类积分包，且到期日在未来 60 天内（各渠道有效期 7~30 天，
// 太远的多半是更早的历史包，太近的已经过期用不上）。
const isReward = name => /签到|每日登录|每日赠送|每日额度|资源包|套餐/.test(String(name))

const wanted = process.argv.slice(2)
const providers = wanted.length > 0
  ? wanted
  : ['trae', 'lobsterai', 'minimax', 'loomy', 'qodercn', 'qoder', 'zcode']

let exitCode = 0
for (const provider of providers) {
  let badge
  try {
    badge = await rpc('usage.badge', { provider, force: true })
  } catch (error) {
    console.log(`\n=== ${provider} ===\n  读取失败：${error.message}`)
    exitCode = 1
    continue
  }
  const accounts = Array.isArray(badge?.accounts) ? badge.accounts : []
  console.log(`\n=== ${provider} ===`)
  if (accounts.length === 0) {
    console.log('  没有账号')
    continue
  }
  for (const account of accounts) {
    const balance = account?.balance ?? (typeof account?.total === 'number' ? account : null)
    const total = Number(balance?.total) || 0
    const packages = Array.isArray(balance?.packages) ? balance.packages : []
    if (typeof account?.error === 'string' && account.error !== '') {
      console.log(`  ${account.accountId}  读取失败：${account.error}`)
      exitCode = 1
      continue
    }
    const rewards = packages.filter(item => isReward(item?.name))
    console.log(`  ${account.accountId}  合计 ${Math.round(total * 100) / 100}`)
    if (rewards.length === 0) {
      // 没有积分包明细的渠道（如 minimax 只回一个总额）：只能报总额，不臆测来源。
      console.log(`    无积分包明细，仅有总额 ${total}`)
      continue
    }
    for (const item of rewards) {
      const remaining = Number(item?.remaining) || 0
      const capacity = Number(item?.total) || 0
      const expiresIn = daysFromToday(item?.deductionEndTime)
      const label = expiresIn === null ? '无到期日' : (expiresIn >= 0 && expiresIn <= 60 ? `剩 ${expiresIn} 天到期` : (expiresIn < 0 ? '已过期' : '到期日过远'))
      const flag = remaining > 0 ? '未用完' : '已用完'
      console.log(`    ${String(item?.name ?? '').padEnd(12)} ${String(remaining).padStart(9)}/${String(capacity).padEnd(7)} ${flag}  ${dayOf(item?.deductionEndTime)} ${label}`)
    }
  }
}

console.log(`\n判读方法：每个账号只要有一条「奖励类积分包」且到期日在未来几天内，就说明它今天/最近确实领到了；\n若某账号所有奖励包都是「已用完」且没有新包，则它今天没签到成功（或该渠道今天无可领额度）。日期基准：${dayOf(today.getTime())}`)
// 不要 process.exit()：Windows 上 fetch 连接池还没收尾时强退会触发 libuv 断言。
process.exitCode = exitCode
