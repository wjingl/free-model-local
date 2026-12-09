/**
 * 插件级冒烟测试：用最小 stub ctx 跑 packages/dsh-free-model-local 的 apply()，
 * 验证「进程内拉起 → 目录整理 → 只出整理项 → 链式降级 → 帧契约 → 卸载回收」全链路。
 *
 * 用法：node tools\smoke-dsh-plugin.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PRODUCT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 测试进程常常只有只读的工作区（DSH 沙箱把子进程降到受限完整性），而插件本来就要往
// data/ 里写重载记录、调度记忆、active-model。为了既不污染真实记账、又能验证这些落盘，
// 把 data/ 复制到临时目录，用 FREE_MODEL_LOCAL_DATA 指过去；服务已在跑时插件会自动挂接，
// 读到的仍是同一份真实 settings.json / curator.json。
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'free-model-local-smoke-'))
const SEED_DATA = path.join(PRODUCT_ROOT, 'data')
// 全新克隆的仓库里没有 data/（.gitignore 掉的自有数据）：那就从空目录起步，
// 服务会自己建 settings.json，链路退回目录自动排序，冒烟断言不依赖具体账号。
if (fs.existsSync(SEED_DATA)) fs.cpSync(SEED_DATA, TEST_DATA_DIR, { recursive: true })
process.env.FREE_MODEL_LOCAL_DATA = TEST_DATA_DIR
process.on('exit', () => { try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响结论 */ } })
const { apply, FreeModelLocalAdapter, buildCurated, groupKeyOf, chainFor, Config, resolveChain, parseChainToken, orderAutoRows, planAccountOrder, classifyLinkFailure, describeLinkError, normalizeModelName, continuationMessage, readCurator, modelOrderOf, modelKeyOf, checkinVerdict, checkinVerdictRows, checkinChannelNeedsRetry, volatileValue, plainConfig, proxyConfigFrom, resolveDataDir } = await import(
  pathToFileURL(path.join(PRODUCT_ROOT, 'packages/dsh-free-model-local/index.js')))
const { decideCompaction, normalizeCompactConfig, resolveProxyWindow, selectRetainedRange, COMPACT_MIN_INTERVAL_MS, CALIBRATED_TEXT_TOKEN_RATIO, estimateTextTokens, planMessageFold, renderFoldTranscript, decideContextPolicy, CONTEXT_POLICY_DEFAULTS } = await import(
  pathToFileURL(path.join(PRODUCT_ROOT, 'packages/dsh-free-model-local/compact.js')))

/* ── 设置页 schema：宿主 isNativeConfigSchema + volatileForm 的判据 ─────────── */

assert.ok(Config !== undefined, 'Config 必须存在（vendor schemastery 可解析）')
assert.equal(Reflect.get(Config, Symbol.for('schemastery')), true, 'Config 必须是 native schemastery schema')
assert.equal(typeof Reflect.get(Config, 'type'), 'string', 'Config 必须带 type')
assert.ok(Config.meta !== null && typeof Config.meta === 'object', 'Config 必须带 meta')
for (const field of ['proxyOnly', 'chainPolicy', 'maxChain', 'links', 'showLanes', 'channelPriority', 'modelPriority', 'dataDir', 'port']) {
  const child = Config.dict?.[field]
  assert.ok(child !== undefined, `schema 缺字段 ${field}`)
  assert.equal(child.meta?.volatile, true, `字段 ${field} 必须 .volatile()，否则宿主不 serve 设置命名空间`)
}
console.log('✓ 设置页 schema：native schemastery + 全字段 volatile（宿主判据全过）')

/* ── volatile 解包：patch 层的值必须真的到达适配器 ────────────────────────── */
// volatile 字段经 schema 解析后是引用对象（{ get() }），不是 number / string / array。
// 曾经全部直读 config.maxChain / config.links，于是 Number(ref)=NaN、String(ref)='[object Object]'、
// Array.isArray(ref)=false —— patch 里写的 maxChain 48 / contextWindowMode lead / 45 条 links 全部
// 静默退回默认值（12 / head / []），表现为「改了配置没反应，必须重启也未必生效」。
{
  const resolved = Config({ maxChain: 48, contextWindowMode: 'lead', links: ['trae/x', '', 'kilo-auto/free'], dataDir: 'X:/tmp/data', port: 18901, contextFold: false })
  assert.equal(typeof resolved.maxChain, 'object', '前提：volatile 字段解析后是引用对象')
  assert.ok(Number.isNaN(Number(resolved.maxChain)), '前提：Number(引用对象) 是 NaN')
  assert.equal(String(resolved.contextWindowMode), '[object Object]', '前提：String(引用对象) 是 [object Object]')
  assert.equal(volatileValue(resolved.maxChain), 48, 'volatileValue 必须解包成真值')
  assert.equal(volatileValue('plain'), 'plain', '非引用对象原样返回')
  const plain = plainConfig(resolved)
  assert.equal(plain.maxChain, 48, 'plainConfig 必须解包 maxChain')
  assert.deepEqual(plain.links, ['trae/x', '', 'kilo-auto/free'], 'plainConfig 必须解包 links')
  const proxy = proxyConfigFrom(resolved)
  assert.equal(proxy.maxChain, 48, 'patch 里的 maxChain 必须到达适配器（曾经恒 12）')
  assert.equal(proxy.contextWindowMode, 'lead', 'patch 里的 contextWindowMode 必须到达适配器（曾经恒 head）')
  assert.deepEqual(proxy.links, ['trae/x', 'kilo-auto/free'], 'links 必须解包并过滤空串（曾经恒 []）')
  assert.equal(proxy.contextFold, false, 'contextFold 必须跟随配置（曾经恒 true）')
  assert.equal(proxy.compactRatio, 0.55, '未配置的数值仍取默认')
  assert.equal(resolveDataDir(resolved), path.resolve('X:/tmp/data'), 'dataDir 必须解包（曾经恒失效）')
  // 越界/非法值仍要夹回默认，不能因为解包把坏配置放进来
  const bad = proxyConfigFrom(Config({ maxChain: 999, contextWindowMode: 'nope' }))
  assert.equal(bad.maxChain, 64, 'maxChain 越界夹到 64')
  assert.equal(bad.contextWindowMode, 'head', '未知窗口取法退回 head')
  // schema 会先挡掉类型错误，运行期仍要兜住（热更新/老版本 patch 可能塞进非数组）
  assert.deepEqual(proxyConfigFrom({ links: 'not-an-array' }).links, [], '非数组 links 退回空链')
  assert.deepEqual(proxyConfigFrom({ links: ['a', ' ', 3, 'b'] }).links, ['a', 'b'], 'links 过滤空串与非字符串')
}
console.log('✓ volatile 解包：patch 里的 maxChain / contextWindowMode / links / dataDir 真的到达适配器')

/* ── 提前压缩：纯函数判据（窗口取法 / 水位 / 里程碑 / 切线边界） ────────── */

assert.equal(resolveProxyWindow([1_000_000, 200_000, 34_000], { mode: 'head', headCandidates: 3 }), 34_000, 'head 取链首几条里最小的')
assert.equal(resolveProxyWindow([1_000_000, 200_000, 34_000], { mode: 'head', headCandidates: 1 }), 1_000_000, 'headCandidates 收缩后只取链首')
assert.equal(resolveProxyWindow([1_000_000, 200_000], { mode: 'max' }), 1_000_000, 'max 取整链最大')
assert.equal(resolveProxyWindow([1_000_000, 200_000], { mode: 'min' }), 200_000, 'min 取整链最小')
assert.equal(resolveProxyWindow([1_000_000, 200_000], { mode: 'lead', leadIndex: 1 }), 200_000, 'lead 取领路候选自己的窗口')
assert.equal(resolveProxyWindow([], { mode: 'head' }), 131_072, '窗口全未知时退回 131072，绝不报 0')
assert.equal(resolveProxyWindow(['x', null, 0], { mode: 'head' }), 131_072, '非法值也按未知处理')
// 分母必须装得下这一轮真实 prompt：装不下的候选不能参与取最小，
// 否则仪表按 prompt/窗口 算出来会超过 100% 被夹成 100%（实测 148k / 131k 就是这样）。
assert.equal(resolveProxyWindow([1_000_000, 131_072, 200_000], { mode: 'head', needTokens: 148_000 }), 200_000, '装不下 prompt 的候选被剔除后再取最小')
assert.equal(resolveProxyWindow([1_000_000, 131_072, 200_000], { mode: 'head', needTokens: 0 }), 131_072, '没有 prompt 情报时保持原口径')
assert.equal(resolveProxyWindow([131_072], { mode: 'head', needTokens: 148_000 }), 131_072, '一条都装不下时如实报小窗口，不假装有余量')
assert.equal(resolveProxyWindow([1_000_000, 131_072], { mode: 'min', needTokens: 148_000 }), 1_000_000, 'min 模式同样只算装得下的')

const compactConfig = normalizeCompactConfig({ compactRatio: 0.55, milestoneRatio: 0.35 })
assert.equal(decideCompaction({ totalTokens: 549_000, window: 1_000_000, config: compactConfig }).fire, false, '水位以下不压')
assert.deepEqual(
  decideCompaction({ totalTokens: 560_000, window: 1_000_000, config: compactConfig }),
  { fire: true, reason: 'watermark', threshold: 550_000 }, '到水位就压')
assert.equal(decideCompaction({ totalTokens: 400_000, window: 1_000_000, config: compactConfig, stepsSinceCompact: 3 }).fire, false, '里程碑步数不够不压')
assert.deepEqual(
  decideCompaction({ totalTokens: 400_000, window: 1_000_000, config: compactConfig, stepsSinceCompact: 6 }),
  { fire: true, reason: 'milestone', threshold: 350_000 }, '里程碑水位 + 步数都到就压')
assert.equal(
  decideCompaction({ totalTokens: 900_000, window: 1_000_000, config: compactConfig, lastCompactAt: Date.now() - 1000 }).fire,
  false, '刚压过 ' + COMPACT_MIN_INTERVAL_MS + 'ms 内不再压（同一段历史不重复摘要）')
assert.equal(decideCompaction({ totalTokens: 900_000, window: 0, config: compactConfig }).fire, false, '窗口未知时不压（宁可不动）')
assert.equal(decideCompaction({ totalTokens: 900_000, window: 1_000_000, config: normalizeCompactConfig({ autoCompact: false }) }).fire, false, '关掉开关就不压')
assert.ok(
  normalizeCompactConfig({ compactRatio: 0.4, milestoneRatio: 0.9 }).milestoneRatio < 0.4,
  '里程碑水位必须被收敛到低于主水位（否则先里程碑再水位，等于白压两次）')

// 保留尾部 + 工具对边界：第 4 个节点前有一次未闭合的 tool-call，切线必须回退到它之前
const rangeNodes = [10, 20, 30, 40, 50]
const rangeTokens = [1000, 1000, 1000, 1000, 1000]
const deltaOf = seq => (seq === 40 ? 1 : seq === 50 ? -1 : 0)
const picked = selectRetainedRange({ nodeSeqs: rangeNodes, nodeTokens: rangeTokens, retainTokens: 1500, deltaOf })
assert.deepEqual(picked, { start: 10, end: 30, startIndex: 0, endIndex: 2, retainedTokens: 2000, compactedTokens: 3000 }, '从尾部累加够 1500 就切，切线落在工具对边界上')
// 未闭合的 tool-call 会跨过切线时，必须继续往回退到它之前
const retracted = selectRetainedRange({ nodeSeqs: [10, 20, 30, 40], nodeTokens: [1000, 1000, 1000, 1000], retainTokens: 500, deltaOf: seq => (seq === 30 ? 1 : seq === 40 ? -1 : 0) })
assert.deepEqual(retracted, { start: 10, end: 20, startIndex: 0, endIndex: 1, retainedTokens: 1000, compactedTokens: 2000 }, '切线不能落在未闭合的 tool-call 之后')
assert.equal(selectRetainedRange({ nodeSeqs: [10], nodeTokens: [1000], retainTokens: 10_000, deltaOf }), null, '整段都不够保留时返回 null（没有可压的）')
assert.equal(selectRetainedRange({ nodeSeqs: [10, 20], nodeTokens: [1000], retainTokens: 10, deltaOf }), null, 'seq 与 token 数量不一致时拒绝')
const headed = selectRetainedRange({ nodeSeqs: [1, 10, 20, 30], nodeTokens: [5, 100, 100, 100], retainTokens: 150, systemHead: true, deltaOf })
assert.equal(headed.start, 10, 'systemHead 时绝不压掉 system/message 那条')
console.log('✓ 提前压缩：窗口取法 / 水位 / 里程碑 / 冷却 / 工具对边界（纯函数全过）')

/* ── 候选链解析：选择器语法 + 自动覆盖 + 无效 token 回显 ──────────────────── */

const chainRows = [
  { id: 'trae/glm-4.6-free' }, { id: 'opencode/big-pickle' },
  { id: 'kilo-auto/free' }, { id: 'nvidia/nemotron-3-ultra:free' },
  { id: 'beam-free' }, { id: 'flint-40b-free' },
]
const chainChannels = ['trae', 'codebuddy', 'minimax', 'opencode']
const chainSummary = new Map([
  ['beam-free', { channel: 'anonymous', availability: 'region-blocked' }],
  ['flint-40b-free', { channel: 'anonymous', availability: 'throttled' }],
])
const chainAuto = resolveChain({ rows: chainRows, channels: chainChannels, summary: chainSummary, policy: 'auto', maxChain: 12 })
// 旧顺序（渠道优先）把 kilo-auto/free 排在 nvidia/nemotron-3-ultra:free 前面：kilo 车道的渠道优先级更高，
// 但 nvidia 这条有真实模型身份（nemotron-3-ultra），按「模型优先」新语义，有模型身份的一条排在认不出模型的裸 id 前面。
assert.deepEqual(chainAuto.links, ['trae/glm-4.6-free', 'opencode/big-pickle', 'nvidia/nemotron-3-ultra:free', 'kilo-auto/free', 'flint-40b-free'], '自动链主轴是模型：同一模型内再按渠道优先级 → 可用性 → TTFT，并跳过 region-blocked')
const chainPublic = resolveChain({ rows: chainRows, channels: chainChannels, summary: chainSummary, policy: 'public', maxChain: 12 })
assert.deepEqual(chainPublic.links.filter(id => chainChannels.some(c => id.startsWith(`${c}/`))), [], 'public 策略不应混入渠道账号模型')
const chainCustom = resolveChain({ rows: chainRows, channels: chainChannels, summary: chainSummary, tokens: ['channel:kilo', 'nope', 'group:glm-4.6'], maxChain: 4 })
// 同一条 channel:kilo 选择器展开出来的两条候选同属 kilo 车道，模型优先后
// 有模型身份的一条（nvidia/nemotron-3-ultra:free）排在裸 id（kilo-auto/free）前面。
assert.deepEqual(chainCustom.links.slice(0, 2), ['nvidia/nemotron-3-ultra:free', 'kilo-auto/free'], 'channel: 选择器按渠道展开，展开后主轴仍是模型')
assert.ok(chainCustom.sources.some(source => source.token === 'nope' && source.error), '无效 token 必须逐条回显')
const chainFallback = resolveChain({ rows: chainRows, channels: chainChannels, summary: chainSummary, tokens: ['nope'], maxChain: 3 })
assert.equal(chainFallback.fallback, true, '手写链路全不命中时必须回退自动候选')
assert.ok(chainFallback.links.length > 0 && chainFallback.warnings.length > 0, '回退要给出可用链和 warning')
assert.deepEqual(parseChainToken('pool:夜间'), { kind: 'pool', value: '夜间' })
assert.equal(parseChainToken('   '), undefined)
console.log('✓ 候选链解析：自动全覆盖 / 策略切换 / 选择器 / 无效 token 回显 / 回退')

/* ── 模型优先：主排序轴是模型，渠道只在同一个模型内部 tie-break ─────────────── */

{
  // ① 弱模型挂在高优先级渠道上，也必须排在强模型（低优先级渠道）后面
  const modelFirst = orderAutoRows([{ id: 'trae/weak-model' }, { id: 'opencode/strong-model' }], {
    channels: ['trae', 'codebuddy', 'minimax', 'opencode'], modelOrder: ['strong-model', 'weak-model'],
  })
  assert.deepEqual(modelFirst, ['opencode/strong-model', 'trae/weak-model'], '主顺序必须是模型：弱模型不得因为渠道靠前就插到强模型前面')
  // ② 同一个模型的多条渠道候选：相邻出现，先后由渠道优先级决定
  const sameModel = orderAutoRows([{ id: 'opencode/glm-4.6-free' }, { id: 'trae/glm-4.6-free' }], {
    channels: ['trae', 'codebuddy', 'minimax', 'opencode'], modelOrder: ['glm-4.6'],
  })
  assert.deepEqual(sameModel, ['trae/glm-4.6-free', 'opencode/glm-4.6-free'], '同一模型的多个渠道由 channelPriority 定序（渠道只在同模型内 tie-break）')
  // ③ 模型阶梯的推导顺序：curator.json → 设置项 → 手写链 → 目录顺序
  const ladder = modelOrderOf([{ id: 'trae/weak-model' }, { id: 'opencode/strong-model' }], {
    curatorPriority: ['strong-model'], chainIds: ['opencode/weak-model'],
  })
  assert.deepEqual(ladder, ['strong-model', 'weak-model'], '模型阶梯必须先听 curator.json，再接手写链')
  const curatorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-model-local-curator-'))
  try {
    fs.writeFileSync(path.join(curatorDir, 'curator.json'), JSON.stringify({ modelPriority: ['strong-model'] }), 'utf8')
    assert.deepEqual(readCurator(curatorDir).modelPriority, ['strong-model'], 'curator.json 的 modelPriority 必须被读到')
  } finally {
    fs.rmSync(curatorDir, { recursive: true, force: true })
  }
  // ③b 第三层：渠道内账号按「额度轮流」定序 —— 在用的账号有额度就不动它（保前缀缓存），
  // 它见底后才按余额降序把下一个顶上，而不是每轮按今日用量重新洗牌。
  const accountOrder = planAccountOrder(['a', 'b', 'c', 'd'], {
    creditOf: new Map([['a', 0], ['b', 300], ['c', 100], ['d', 0]]),
    usedToday: new Map([['b', 5000], ['c', 0], ['a', 0]]),
  })
  assert.deepEqual(accountOrder, ['b', 'c', 'a', 'd'], '领号见底才让位：顶上来的按余额降序，已为 0 的沉底')
  const pinnedLead = planAccountOrder(['b', 'c'], {
    creditOf: new Map([['b', 300], ['c', 900]]),
    usedToday: new Map([['b', 50_000], ['c', 0]]),
  })
  assert.deepEqual(pinnedLead, ['b', 'c'], '在用的账号还有额度就必须留在首位（换号＝换上游凭据，前缀缓存归零）')
  assert.deepEqual(
    planAccountOrder(['u', 'rich'], { creditOf: new Map([['rich', 500]]), usedToday: new Map() }),
    ['u', 'rich'],
    '在用的账号余额查不到时也要钉在首位（不能为一次查询抖动就重编码整段上下文）',
  )
  const unknownBand = planAccountOrder(['known-zero', 'unknown', 'known-rich'], {
    creditOf: new Map([['known-zero', 0], ['known-rich', 500]]),
    usedToday: new Map(),
  })
  assert.deepEqual(unknownBand, ['known-rich', 'unknown', 'known-zero'], '余额查不到的账号排在「已知有额度」之后、「已知为 0」之前（宁试不废）')
  assert.deepEqual(planAccountOrder(['only'], { creditOf: new Map(), usedToday: new Map() }), ['only'], '单账号渠道顺序不变')
  assert.deepEqual(planAccountOrder([], {}), [], '空账号列表不得抛错')
  // ④ 模型 key 必须与整理组共用一套归一化（同一个模型在不同渠道下要落进同一个桶）
  assert.equal(modelKeyOf('trae/glm-4.6-free'), 'glm-4.6', '模型 key 必须与整理组共用一套归一化')
  assert.equal(modelKeyOf('opencode/glm-4.6-free'), 'glm-4.6', '同一模型在不同渠道下必须得到同一个 key')
  assert.equal(modelKeyOf('kilo-auto/free'), undefined, '认不出模型身份的裸 id 不该有模型 key')
  console.log('✓ 模型优先：模型为主轴 / 同模型内渠道定序 / 阶梯按 curator → 手写链推导 / 渠道内账号额度轮流（在用账号钉首位）')
}

/* ── 失败分类：不同错误给不同冷却，别让「模型下架」每 15 分钟白撞一次 ────────── */

const quotaVerdict = classifyLinkFailure('opencode: 所有通道对该模型均受限（opencode-anon-64b112(free_usage_limit)）')
assert.equal(quotaVerdict.kind, 'quota', 'free_usage_limit 必须归为额度类')
assert.ok(quotaVerdict.cooldownMs >= 30 * 60_000, `额度耗尽应给长冷却（实际 ${quotaVerdict.cooldownMs}ms）`)
const deadVerdict = classifyLinkFailure("cline: Failed to create stream: 404 Model 'invalid' not found")
assert.equal(deadVerdict.kind, 'model-dead', 'model not found 必须归为模型下架')
assert.ok(deadVerdict.cooldownMs >= 3 * 60 * 60_000, `模型下架应给超长冷却（实际 ${deadVerdict.cooldownMs}ms）`)
const authVerdict = classifyLinkFailure('qoder: 凭据未激活，请先在官方客户端登录一次')
assert.equal(authVerdict.kind, 'auth', '凭据类错误必须归为 auth')
const truncVerdict = classifyLinkFailure('upstream stream ended before a completion event')
assert.equal(truncVerdict.kind, 'truncated', '断流必须归为 truncated')
const unknownVerdict = classifyLinkFailure('boom')
assert.equal(unknownVerdict.kind, 'error', '未知错误回落 error 档')
assert.ok(unknownVerdict.cooldownMs < quotaVerdict.cooldownMs, '未知错误不该比额度耗尽罚得更久')
const balanceVerdict = classifyLinkFailure('trae: 账户余额不足，请充值后重试')
assert.equal(balanceVerdict.kind, 'balance', '余额 / 积分不足必须归为渠道余额类（整条渠道封印）')
const throttleVerdict = classifyLinkFailure('HTTP 429 Too Many Requests')
assert.equal(throttleVerdict.kind, 'throttle', '429 必须归为限流（只冷却这一条，不牵连同模型 / 同渠道）')
console.log(`✓ 失败分类：额度 ${quotaVerdict.cooldownMs / 60_000}min / 余额 ${balanceVerdict.cooldownMs / 60_000}min / 限流 ${throttleVerdict.cooldownMs / 60_000}min / 下架 ${deadVerdict.cooldownMs / 60_000}min / 凭据 ${authVerdict.cooldownMs / 60_000}min / 断流 ${truncVerdict.cooldownMs / 60_000}min / 未知 ${unknownVerdict.cooldownMs / 60_000}min`)

/* ── 本机门拒绝 / 超窗：不是渠道的问题，绝不能冷却候选或让用户重发 ─────────── */

const gateVerdict = classifyLinkFailure('HTTP 422（billion-context refused this request locally: the bili proxy did not come up (spawn failed or is still starting past the wait budget)）')
assert.equal(gateVerdict.kind, 'local-gate', 'billion-context 本机拒绝必须归为 local-gate，不能算上游报错')
assert.equal(gateVerdict.cooldownMs, 0, '本机门拒绝不得冷却候选（否则 4 条候选被同一条本地拒绝全部罚下）')
const gateVerdict2 = classifyLinkFailure('takeover gate refused http://127.0.0.1:18900/v1/chat/completions: no active initiator attribution')
assert.equal(gateVerdict2.kind, 'local-gate', '归属缺失的接管门拒绝同属 local-gate')
const oversizeVerdict = classifyLinkFailure('HTTP 422（billion-context refused this request locally: oversized request refused locally instead of direct send — core text est ~4,195,100 tok exceeds the 1,000,000 tok window）')
assert.equal(oversizeVerdict.kind, 'oversize', '超窗 422 必须归为 oversize（先折叠再重试，不是换渠道）')
assert.equal(oversizeVerdict.cooldownMs, 0, '超窗不得冷却候选')
assert.equal(classifyLinkFailure('context_length_exceeded').kind, 'oversize', '上游标准超窗码也要识别')
assert.equal(classifyLinkFailure('prompt is too long: 208000 tokens > 200000 maximum').kind, 'oversize', '上游自然语言超窗也要识别')
const headerOnly = describeLinkError(Object.assign(new Error('HTTP 422（body 空）'), { status: 422, gate: 'proxy-unavailable' }))
assert.equal(classifyLinkFailure(headerOnly).kind, 'local-gate', '正文空、只有 x-bili-gate 头时也必须认出本地门')
const headerOversize = describeLinkError(Object.assign(new Error('HTTP 422'), { status: 422, gate: 'oversize-refusal-unattributed' }))
assert.equal(classifyLinkFailure(headerOversize).kind, 'oversize', 'oversize 变体的头要比泛化 local-gate 更具体')
assert.equal(describeLinkError(new Error('HTTP 429（额度）')), 'HTTP 429（额度）', '没有 gate 头时不得改写原错误文案')
// 第二代 ACP 拒绝文案：不是「代理没起来」，而是「压缩归我，所以把原生压缩调用 422 掉」。
// 它同样与渠道无关，绝不能被 error 档接住（实测会把 6 条候选一起压 6 小时）。
const acpOwnsCompaction = classifyLinkFailure('HTTP 422（dsh native compaction call refused by billion-context: bili owns compression on this lane (#1729, cf. #1772/#1206). A landed dsh compaction checkpoint durably shadows the raw conversation history, which destroys the proxy\'s compression substrate.）')
assert.equal(acpOwnsCompaction.kind, 'acp-compaction', 'ACP「压缩归我」的 422 是独立种类：按调用内容判定，与渠道无关')
assert.equal(acpOwnsCompaction.cooldownMs, 0, 'ACP 压缩拒绝不得冷却候选')
assert.equal(classifyLinkFailure('dsh compaction checkpoint durably shadows the raw conversation history').kind, 'acp-compaction', '文案被截断时也要认得')
assert.ok(/ACP/.test(acpOwnsCompaction.label) && /不是渠道|与渠道无关/.test(acpOwnsCompaction.label), '设置页文案要点明「与渠道无关」')
assert.notEqual(acpOwnsCompaction.kind, 'local-gate', 'ACP 归属压缩不得混进 local-gate：它不是体量问题，压小重发没有意义')
assert.equal(classifyLinkFailure('bili owns compression on this lane').kind, 'acp-compaction', '只带中间半句时也要认得')
console.log('✓ 本机门分类：billion-context 本地拒绝 → local-gate、超窗 → oversize；ACP 换文案/空正文时靠 x-bili-gate 头兜住，两者冷却 0（不再冒充上游报错）')
console.log('✓ ACP 归属压缩的 422（native compaction call refused）单列 acp-compaction、冷却 0：不混进 local-gate（压小无意义），也不会升级成「这批渠道全坏了」')

/* ── 请求级折叠：按消息数组量体 + 找安全切线（不切断 tool 配对） ──────────── */

assert.ok(Math.abs(estimateTextTokens({ a: 'x'.repeat(4000) }) - Math.ceil(4000 / 4 * CALIBRATED_TEXT_TOKEN_RATIO)) <= 40, '量体必须用 ACP 同口径（字节/4×1.14）')
const foldMsgs = [
  { role: 'system', content: '你是助手' },
  { role: 'user', content: 'A'.repeat(4000) },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'B'.repeat(4000) },
  { role: 'user', content: 'C'.repeat(4000) },
  { role: 'assistant', content: 'D'.repeat(4000) },
  { role: 'user', content: '最新问题' },
]
const foldPlan = planMessageFold({ messages: foldMsgs, budgetTokens: 3000, retainRatio: 0.35 })
assert.equal(foldPlan.fold, true, '超预算必须折叠')
assert.equal(foldMsgs[foldPlan.start]?.role, 'user', '折叠起点必须落在 user 边界（不切断 tool 配对）')
assert.ok(foldPlan.dropped >= 2, '至少折叠两条才算一次折叠')
assert.ok(foldPlan.end <= foldMsgs.length - 1, '最后一条（最新用户消息）必须保留')
assert.equal(planMessageFold({ messages: foldMsgs, budgetTokens: 10_000_000 }).fold, false, '没超预算不得折叠')
const foldTranscript = renderFoldTranscript(foldMsgs.slice(foldPlan.start, foldPlan.end + 1))
assert.ok(foldTranscript.includes('### user') || foldTranscript.includes('### tool'), '折叠转录要带角色标记')
console.log('✓ 请求级折叠：量体同 ACP 口径、切线落在 user 边界、未超预算不动')

/* ── 水位策略：70% 找机会压、90% 必须压、以下不动 ───────────────────────── */

{
  const policyOf = (totalTokens, extra = {}) => decideContextPolicy({ totalTokens, window: 1_000_000, wall: 1_000_000, ...extra })
  assert.equal(policyOf(500_000).level, 'ok', '50% 水位不得压缩')
  assert.equal(policyOf(500_000).fire, false)
  assert.equal(policyOf(700_000).level, 'opportunistic', '70% 起进入「找机会压」')
  assert.equal(policyOf(690_000).level, 'ok', '69% 仍不动（70% 是门槛）')
  assert.equal(policyOf(700_000).fire, true, '刚过 70% 且无上次折叠时要压')
  // 机会档节流：间隔不足或增长不足都先等着（避免每个 step 花一次摘要调用）
  assert.equal(policyOf(720_000, { lastFoldAt: Date.now() - 1_000, lastFoldTokens: 100_000 }).fire, false, '间隔不足时机会档要等')
  assert.equal(policyOf(720_000, { lastFoldAt: Date.now() - 1_000, lastFoldTokens: 100_000 }).reason, 'opportunistic-wait-interval')
  assert.equal(policyOf(720_000, { lastFoldAt: Date.now() - 600_000, lastFoldTokens: 710_000 }).fire, false, '增长不足时机会档要等')
  assert.equal(policyOf(720_000, { lastFoldAt: Date.now() - 600_000, lastFoldTokens: 710_000 }).reason, 'opportunistic-wait-growth')
  assert.equal(policyOf(720_000, { lastFoldAt: Date.now() - 600_000, lastFoldTokens: 100_000 }).fire, true, '间隔与增长都满足时机会档必须压')
  // 90% 是硬门槛：不看间隔、不看增长、也不许只挂在「找机会」上
  const forced = policyOf(900_000, { lastFoldAt: Date.now() - 1_000, lastFoldTokens: 899_000 })
  assert.equal(forced.level, 'forced', '90% 起必须强制压')
  assert.equal(forced.fire, true, '90% 时无论间隔/增长都必须压')
  assert.equal(policyOf(895_000).level, 'opportunistic', '89.5% 仍在机会档（90% 是硬门槛）')
  assert.equal(policyOf(900_000, { hasRange: false }).reason, 'forced-no-range', '没有可折中段时要如实说明而不是静默')
  // 目标预算必须单调：强制档压得比机会档狠，机会档压得比不动档狠
  assert.ok(forced.budgetTokens < policyOf(720_000).budgetTokens, '强制档的目标必须比机会档更小')
  assert.ok(policyOf(720_000).budgetTokens < policyOf(500_000).budgetTokens, '机会档的目标必须比不动档更小')
  assert.ok(forced.budgetTokens >= 24_000, '目标预算有地板，不会把请求压成空壳')
  console.log('✓ 水位策略：70% 找机会压（带间隔/增长节流）、90% 强制压、以下不动')
}

/* ── 请求级折叠接入水位策略 + 增量折叠（真跑 prepareRequest，摘要函数打桩） ───── */

{
  const local = new FreeModelLocalAdapter({ logger: { warn() {}, info() {}, debug() {} }, channels: {} })
  // 窗口刻意报小（真实链首常见 65k–128k）：水位才容易在现造的数据上到
  local.curatedById.set('free-proxy', { id: 'free-proxy', contextWindow: 50_000 })
  const seen = []
  local.foldSummary = async (links, transcript) => { seen.push(transcript.length); return '摘要#' + seen.length + '：' + transcript.slice(0, 20) }
  const big = (tag, chars = 16_000) => ({ role: 'user', content: tag + '：' + 'x'.repeat(chars) })
  const base = [
    { role: 'system', content: '你是助手' },
    big('m1'), { role: 'assistant', content: 'a1' },
    big('m2'), { role: 'assistant', content: 'a2' },
    big('m3'), { role: 'assistant', content: 'a3' },
    big('m4'), { role: 'assistant', content: 'a4' },
    { role: 'user', content: '最新问题' },
  ]
  // ① 水位以下：一次摘要都不该发（不能为「还没到 70%」白烧一次调用）
  const low = await local.prepareRequest({ model: 'free-proxy', messages: base }, ['free-proxy'])
  assert.equal(low.fold.triggered, false, '水位以下不得折叠')
  assert.equal(seen.length, 0, '水位以下不得调用摘要模型')
  assert.equal(low.fold.error, 'below-watermark')

  // ② 抬到 90%+：必须折叠，且真的把请求压下来了
  const heavy = [
    { role: 'system', content: '你是助手' },
    ...Array.from({ length: 9 }, (_, index) => big('h' + String(index), 24_000)),
    { role: 'user', content: '最新问题' },
  ]
  const first = await local.prepareRequest({ model: 'free-proxy', messages: heavy }, ['free-proxy'])
  assert.equal(first.fold.triggered, true, '90% 水位必须折叠')
  assert.equal(first.fold.level, 'forced', '90% 水位要报 forced')
  assert.ok(first.fold.after < first.fold.before, '折叠后必须真的变小')
  assert.equal(local.foldStats.forced, 1, '强制折叠要记账')
  assert.ok(local.lastPolicySummary !== null, '折叠后要记住这份摘要覆盖到哪')

  // ③ 同一份历史 + 新增两条再来一次：只摘新增部分（增量折叠），不重摘整段
  const grown = [...heavy, big('h9', 24_000), { role: 'assistant', content: '新回答' }, { role: 'user', content: '再问一句' }]
  const transcriptBefore = seen[seen.length - 1]
  const second = await local.prepareRequest({ model: 'free-proxy', messages: grown }, ['free-proxy'])
  assert.equal(second.fold.triggered, true, '增长后仍超水位必须继续折')
  assert.equal(second.fold.incremental === 'append' || second.fold.incremental === 'overflow' || second.fold.incremental === 'reused', true, '第二次必须是增量折叠')
  if (seen.length > 1) assert.ok(seen[seen.length - 1] < transcriptBefore, '增量折叠送摘要的正文必须比整段更短')
  assert.equal(local.foldStats.folds, 2, '两次折叠都要记账')

  // ④ 前缀被改写（宿主压缩换掉了历史）：必须退回整段重摘要而不是拿旧摘要硬拼
  const rewritten = [{ role: 'system', content: '你是助手' }, { role: 'user', content: '完全不同的历史' }, ...heavy.slice(1)]
  local.lastPolicySummary = { ...local.lastPolicySummary, lastTokens: 1 }
  const third = await local.prepareRequest({ model: 'free-proxy', messages: rewritten }, ['free-proxy'])
  if (third.fold.triggered) assert.notEqual(third.fold.incremental, 'reused', '前缀变了就不能复用旧摘要')
  console.log('✓ 请求级折叠：水位以下不动、90% 真折、第二次只摘新增、前缀变了退回整段重摘')
}

/* ── 模型名归一：目录 id 与账号限流条目对得上 ─────────────────────────────── */

assert.equal(normalizeModelName('trae/Kimi-K3.1-Pro'), 'traekimik31pro', '目录全 id 归一')
assert.equal(normalizeModelName('kimi-k3.1-pro'), 'kimik31pro', '账号限流里的裸模型名归一')
assert.ok(normalizeModelName('trae/Kimi-K3.1-Pro').endsWith(normalizeModelName('kimi-k3.1-pro')), '裸模型名必须能在目录 id 尾部命中')
console.log('✓ 模型名归一：Kimi-K3.1-Pro ↔ kimi-k3.1-pro 可对上')

/* ── 智能调度：账号限流窗口把候选压到后面，余额为 0 的渠道也靠后 ───────────── */

const smartRows = [
  { id: 'trae/kimi-k3.1-pro' }, { id: 'trae/deepseek-v4.1-flash' },
  { id: 'minimax/MiniMax-M3' }, { id: 'kilo-auto/free' },
]
const smartCurated = new Map(smartRows.map(row => [row.id, { ...row, channel: row.id.split('/')[0] }]))
smartCurated.set('free-proxy', { id: 'free-proxy', proxy: true, links: smartRows.map(row => row.id) })
const limitedUntil = Date.now() + 30 * 60_000
const withLimits = chainFor('free-proxy', smartCurated, new Map(), ['trae', 'minimax', 'kilo-auto'], {
  penalties: new Map([['trae/kimi-k3.1-pro', limitedUntil]]),
  health: channel => (channel === 'minimax' ? 1 : 0),
})
assert.equal(withLimits[0], 'trae/deepseek-v4.1-flash', `被限流窗口封住的候选必须排到后面（实际首位 ${withLimits[0]}）`)
assert.equal(withLimits[withLimits.length - 1], 'trae/kimi-k3.1-pro', '限流候选必须沉到链尾')
assert.equal(withLimits.indexOf('minimax/MiniMax-M3'), 2, '余额为 0 的渠道要排在同档健康渠道之后')
assert.deepEqual(
  chainFor('free-proxy', smartCurated, new Map(), ['trae', 'minimax', 'kilo-auto']),
  ['trae/kimi-k3.1-pro', 'trae/deepseek-v4.1-flash', 'minimax/MiniMax-M3', 'kilo-auto/free'],
  '不传情报时行为必须与旧版完全一致',
)
console.log('✓ 智能调度排序：限流候选沉底 / 空余额渠道靠后 / 无情报时保持旧序')

function pathToFileURL(file) { return new URL(`file:///${file.replace(/\\/g, '/')}`).href }

/* ── stub ctx（形状来自 DSH kern 契约研究） ────────────────────────── */

const disposers = []
const registered = []
const events = []
const logs = []
const provided = {}
const listeners = new Map()
const services = new Map()
const registeredInvocations = []
const routes = []
// /compact 命令注册收在这里：断言「注册了」与「同名冲突时让路」都要能看见
const commandRegistrations = []
const stubLogger = ['info', 'warn', 'error', 'debug'].reduce((acc, level) => {
  acc[level] = (...args) => logs.push(`[${level}] ${args.join(' ')}`)
  return acc
}, {})

const ctx = {
  logger: stubLogger,
  emit: (topic, payload) => events.push({ topic, payload }),
  llm: {
    registerAdapter(providers, adapter) {
      assert.ok(Array.isArray(providers) && providers.every(id => typeof id === 'string'), 'providers 必须是纯字符串数组')
      registered.push({ providers, adapter })
      let replaced = null
      return {
        replace(routes) { replaced = routes },
        get routes() { return replaced },
        [Symbol.toPrimitive]() { return 'registration' },
      }
    },
    emitAdaptersUpdated() { events.push({ topic: 'llm/adapters-updated' }) },
  },
  provide(name, value) { provided[name] = value },
  // 事件订阅：插件用 agent/pre-step 挂提前压缩，冒烟里记下来直接调用
  on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
  get(name) {
    if (name === 'typert') return { register(manifest) { registeredInvocations.push(...(manifest.invocations ?? [])) } }
    return services.get(name)
  },  // 宿主里 ctx.inject(deps, cb) 会等依赖就绪再回调；这里直接同步调用，
  // 等价于「typert 已就绪」的时序，正是设置页数据面需要的场景。
  inject(deps, body) {
    body({
      provide(name, value) { ctx.provide(name, value) },
      get(name) { return ctx.get(name) },
      webServer: ctx.webServer,
      // 只有声明了 commands 依赖才给这个服务，跟宿主 ctx.inject 的语义一致
      commands: deps.includes('commands') ? ctx.commands : undefined,
      effect: ctx.effect,
    })
  },
  commands: {
    register(definition) {
      const existing = commandRegistrations.find(entry => entry.name === definition.name)
      // 宿主 register 遇到同名会抛（NamedEntries），冒烟也要能复现这个行为
      if (existing !== undefined) throw new Error(`command "${definition.name}" is already registered`)
      commandRegistrations.push(definition)
      return () => {
        const index = commandRegistrations.indexOf(definition)
        if (index >= 0) commandRegistrations.splice(index, 1)
      }
    },
  },
  webServer: {
    register(route) { routes.push(route); return () => { route.disposed = true } },
  },
  effect(fn, tag) {
    const dispose = fn()
    disposers.push({ tag, dispose })
  },
}

/* ── 静态：聚合整理的纯函数断言（不依赖服务） ──────────────────────── */

const channels = ['trae', 'codebuddy', 'minimax', 'opencode']
const synthetic = [
  { id: 'trae/glm-4.6-free', name: 'GLM-4.6', vision: true, contextWindow: 200000, maxOutput: 4096 },
  { id: 'codebuddy/glm-4.6-free', name: 'GLM-4.6 (free)', vision: false, contextWindow: 131072, maxOutput: 8192 },
  { id: 'minimax/glm-4.6', name: 'GLM-4.6', vision: true, contextWindow: 256000, maxOutput: 16384 },
  { id: 'kilo-auto/free', name: 'Kilo (auto)', vision: false }, // 公共车道：不聚合
]
const curated = buildCurated(synthetic, { channelPriority: channels, pools: {}, hidden: [] }, new Map())
const groupRow = curated.rows.find(row => row.id === 'glm-4.6')
assert.ok(groupRow, '同名跨渠道模型应聚合为一个整理条目')
assert.deepEqual(groupRow.links, ['trae/glm-4.6-free', 'codebuddy/glm-4.6-free', 'minimax/glm-4.6'], '链序应跟随渠道优先级')
assert.equal(groupRow.vision, true, 'vision 应取并集')
assert.equal(groupRow.maxOutput, 4096, 'maxOutput 应取交集（最小）')
assert.ok(!curated.rows.some(row => row.id === 'kilo-auto/free-effective'), '公共车道不应被改名聚合')
assert.ok(curated.rows.some(row => row.id === 'kilo-auto/free'), '公共车道应原样保留上榜')
assert.deepEqual(groupKeyOf('trae/glm-4.6-free', channels), { channel: 'trae', key: 'glm-4.6' })
assert.equal(groupKeyOf('trae', channels), undefined, '裸渠道名不算成员')
assert.equal(groupKeyOf('kilo-auto/free', channels), undefined, '匿名渠道不参与聚合')
console.log('✓ 聚合整理纯函数（分组/链序/并集/车道保留）')

/* ── 签到收工判据：全渠道全账号，问没问过要能分辨 ─────────────────────── */

// 用户的要求：每天打开 DSH 就自动把**所有**渠道、**所有**账号签完，不需要手动点。
// 这条判据是它的关节：只问了一半的渠道不能算完成（实测那天服务刚起，一趟空跑
// 写了「今日已完成」，之后一整天所有巡检直接 return，一分没领）。
assert.deepEqual(
  checkinVerdict({ expected: ['trae', 'minimax'], asked: ['trae', 'minimax'], counts: { failed: 0, inactive: 0 } }),
  { coverage: { expected: 2, asked: 2, missed: [] }, complete: true },
  '每个有账号的渠道都问过、且无失败无待开通 → 今日收工')
assert.deepEqual(
  checkinVerdict({ expected: ['trae', 'minimax', 'zcode'], asked: ['trae'], counts: {} }).coverage,
  { expected: 3, asked: 1, missed: ['minimax', 'zcode'] },
  '漏问的渠道必须点名，不能含糊成「部分完成」')
assert.equal(
  checkinVerdict({ expected: ['trae', 'minimax'], asked: ['trae'], counts: {} }).complete,
  false, '漏问即未完成（看门狗据此重试，而不是收工）')
assert.equal(
  checkinVerdict({ expected: [], asked: [], counts: {} }).complete,
  false, '一个账号都没读到是「没开工」，绝不能记成已完成')
assert.equal(
  checkinVerdict({ expected: ['trae'], asked: ['trae'], counts: { failed: 1 } }).complete,
  false, '有渠道失败未完成')
assert.equal(
  checkinVerdict({ expected: ['trae'], asked: ['trae'], counts: { inactive: 2 } }).complete,
  false, '待开通账号未完成（用户上午开通、下午要能被自动补上）')
assert.equal(
  checkinVerdict({}).coverage.expected, 0, '空输入不炸，如实报 0')
// carried = 今天更早一趟已有结论、这一趟没重打的渠道：它们不算漏问，否则补漏趟
// 只重打 3 个渠道时 coverage 会把另外 7 个误报成「漏问」，判据永远收不了工。
assert.deepEqual(
  checkinVerdict({ expected: ['a', 'b', 'c', 'd'], asked: ['a'], carried: ['b', 'c'], counts: {} }).coverage,
  { expected: 4, asked: 3, missed: ['d'] },
  'carried 计入已问过，只剩真漏的进 missed')
console.log('✓ 签到收工判据：覆盖度（漏问必点名）/ 失败 / 待开通 / 空读不算完成 / carried 不算漏问')

/* ── 逐渠道收工记账：省额度的关节 ─────────────────────────────────────── */
// 实测痛点：lobsterai 一个过期凭据 + qoder/qodercn 3 个待开通，把已经签成的 6 个渠道
// 一起拖着，每 30 分钟全量重打 10 个渠道。收工判定必须落到每个渠道，而不是全局计数。
const rowsIn = [
  { provider: 'trae', text: 'ok', claimed: 0, alreadyClaimed: 3, inactive: 0, failed: 0, unsupported: 0, accounts: 3 },
  { provider: 'lobsterai', text: 'bad', claimed: 0, alreadyClaimed: 2, inactive: 0, failed: 1, unsupported: 0, accounts: 3 },
  { provider: 'qoder', text: 'pending', claimed: 0, alreadyClaimed: 0, inactive: 1, failed: 0, unsupported: 0, accounts: 1 },
  { provider: 'cline', text: 'none', claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0, unsupported: 1, accounts: 2 },
  { provider: 'zcode', text: 'empty', claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0, unsupported: 0, accounts: 0 },
]
const vrows = checkinVerdictRows(rowsIn)
assert.deepEqual(vrows.open, ['lobsterai', 'qoder', 'zcode'],
  '待重打 = 有失败 / 有待开通 / 这轮压根没问到（空跑）；已领完与无接口的不再打')
assert.deepEqual(Object.keys(vrows.settled).sort(), ['cline', 'trae'], '今日已收工的只有 trae 与 cline')
assert.equal(vrows.settled.trae.accounts, 3, '收工记账要留下当时的启用账号数，用于判断后来有没有新接入')
assert.equal(vrows.settled.cline.noInterface, true, '只有无签到接口的渠道标 noInterface（零真结论）')
assert.equal(vrows.settled.trae.noInterface, false, '领到过结论的不算 noInterface')
assert.equal(checkinChannelNeedsRetry(vrows.settled.trae, 3), false, '账号数没变 → 跳过，不再重打')
assert.equal(checkinChannelNeedsRetry(vrows.settled.trae, 4), true, '收工后又接入新账号 → 必须重打，否则新号整天不签')
assert.equal(checkinChannelNeedsRetry(vrows.settled.cline, 2), true, '上一趟只报无接口 → 定期重问，能力可能后来才打开')
assert.equal(checkinChannelNeedsRetry(undefined, 1), true, '没收工记账 → 照打')
assert.deepEqual(checkinVerdictRows([]), { open: [], settled: {} }, '空输入不炸')
// carriedOver 行是「上一趟结论的记账」，本趟计数被刻意归零（不谎报本次成果）；
// 若把它丢进 checkinVerdictRows 会被判成「没问过」而重新列入待重打，等于没省额度。
const carriedRow = { provider: 'trae', text: 'ok', carriedOver: true,
  claimed: 0, alreadyClaimed: 0, inactive: 0, failed: 0, unsupported: 0, accounts: 3 }
assert.deepEqual(checkinVerdictRows([carriedRow]).open, ['trae'],
  '记账行本身零结论 → 单看会被判待重打，所以调用方必须先按 carriedOver 过滤')
console.log('✓ 逐渠道收工记账：只重打未收工 / 新账号与无接口要重打 / 空跑仍算未问')

/* ── 每日标记：老标记没有覆盖度 → 当作未验证，必须补跑 ─────────────────── */
// 「今天已完成」这个标记一旦误写，当天所有巡检都会直接 return（实测那天一分没领）。
// 升级前写的标记只有 failed/inactive 两个计数，无从判断渠道问全了没有——
// 不能默认它问全了，否则修复当天照旧不补。这条断言钉死「无 coverage ⇒ 不认」。
// 与插件里 checkinWatchdog 的收工判据保持一致：覆盖度问全 + 逐渠道判定里没有待重打。
// 旧判据看全局 failed/inactive —— 一个过期凭据就能把 6 个已收工的渠道整天拖着反复打。
const tailState = (tail, today) => {
  const attemptedToday = tail !== null && tail.date === today
  const missedCount = Number(tail?.coverage?.missed?.length) || 0
  const coverageKnown = tail?.coverage !== null && tail?.coverage !== undefined
  const verdictKnown = tail?.verdict?.provenance === 'verdict'
  return attemptedToday && tail.counts !== null && coverageKnown && verdictKnown
    && missedCount === 0 && tail.verdict.open.length === 0
}
const today = '2026-11-14'
// 标记里的 verdict 由 normalizeCheckinVerdict 补上 provenance，测试同样带上
const allDone = { provenance: 'verdict', open: [], settled: { trae: { text: 'ok', accounts: 3 } } }
assert.equal(
  tailState({ date: today, counts: { failed: 0, inactive: 0 }, coverage: { expected: 10, asked: 10, missed: [] }, verdict: allDone }, today),
  true, '问全了且逐渠道都收工 → 认可「今日已完成」，不再重复打渠道')
assert.equal(
  tailState({ date: today, counts: { failed: 0, inactive: 0 } }, today),
  false, '老标记没有 coverage → 不认，补跑一趟拿真覆盖度（否则修复当天照旧不补）')
assert.equal(
  tailState({ date: today, counts: { failed: 1, inactive: 0 }, coverage: { expected: 10, asked: 10, missed: [] } }, today),
  false, '老标记没有逐渠道 verdict → 不认（不能据此猜它问全了）')
assert.equal(
  tailState({ date: today, counts: { failed: 1, inactive: 0 }, coverage: { expected: 10, asked: 10, missed: [] }, verdict: { provenance: 'verdict', open: ['lobsterai'], settled: {} } }, today),
  false, '还有渠道待重打 → 未收工，下一趟继续（只重打它，不再全量）')
assert.equal(
  tailState({ date: today, counts: { failed: 0, inactive: 0 }, coverage: { expected: 10, asked: 3, missed: ['trae'] }, verdict: allDone }, today),
  false, '有漏问渠道 → 不认')
assert.equal(
  tailState({ date: '2026-11-13', counts: { failed: 0, inactive: 0 }, coverage: { expected: 10, asked: 10, missed: [] }, verdict: allDone }, today),
  false, '昨天的标记不算今天（跨午夜要重跑）')
console.log('✓ 每日标记：老标记无覆盖度不认 / 无逐渠道判定不认 / 待重打不认 / 漏问不认 / 跨日重跑')

/* ── 动态：apply() 全链路 ─────────────────────────────────────────── */

apply(ctx, {})
assert.equal(registered.length, 1, 'apply 应注册一次适配器')
assert.deepEqual(registered[0].providers, ['free-model-local'])
assert.equal(registered[0].adapter.providerRetryPolicy().initialDelayMs, 700, '退避字段必须扁平置顶')
console.log('✓ registerAdapter 契约（providers / 扁平 retry policy）')

// 定时器清理必须打包成「返回的 disposer」。旧写法把 stopped = true 写在 ctx.effect 回调本体里，
// 注册那一刻就执行了 → 插件一启动 stopped 就是 true → every() 不再排下一轮、开机签到直接跳过。
// 这里直接盯这个契约：该 disposer 必须存在且可调用。
const timerDisposer = disposers.find(entry => entry.tag === 'free-model-local timers')
assert.ok(timerDisposer, '必须注册 free-model-local timers 的清理器')
assert.equal(typeof timerDisposer.dispose, 'function',
  'timers 清理器必须是 ctx.effect 回调**返回**的函数（写在回调本体里会在启动时把 stopped 置真，周期任务全废）')
assert.ok(!logs.some(line => line.includes('签到漏问 0 个渠道')), '签到日志不出现空泛的零漏问提示')

const adapter = registered[0].adapter
const dataDir = adapter.dataDir
// settings.json 由服务启动时生成：全新克隆的仓库没有 data/，这里要等它，而不是假设文件已在。
const settingsDeadline = Date.now() + 30_000
while (!fs.existsSync(path.join(dataDir, 'settings.json')) && Date.now() < settingsDeadline) {
  await new Promise(resolve => setTimeout(resolve, 250))
}
const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
assert.ok(typeof settings.forwardKey === 'string' && settings.forwardKey.length >= 8, 'settings.forwardKey 必须存在')

// 等进程内服务拉起 + 首次目录刷新
const deadline = Date.now() + 30_000
while (adapter.curatedById.size === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250))
assert.ok(adapter.curatedById.size > 0, `30 秒内目录仍为空。日志：\n${logs.join('\n')}`)
console.log(`✓ 进程内服务已拉起，目录刷新：原始 ${adapter.rawById.size} / 整理 ${adapter.curatedById.size}`)

/* ── 设置页数据面：6 个 remote 方法必须同时 provide 与 typert 注册 ─────────── */
const REMOTE_METHODS = ['status', 'catalog', 'accounts', 'refreshCatalog', 'testModel', 'previewChain']
assert.ok(provided.freeModelLocal !== undefined, 'apply 必须 provide freeModelLocal 数据面')
for (const method of REMOTE_METHODS) {
  assert.equal(typeof provided.freeModelLocal[method], 'function', `数据面缺方法 ${method}`)
}
assert.deepEqual(registeredInvocations.map(item => item.method).sort(), [...REMOTE_METHODS].sort(), 'typert 必须注册全部 6 个方法')
const liveStatus = await provided.freeModelLocal.status()
assert.equal(liveStatus.product, 'free-model-local')
assert.ok(liveStatus.counts.raw > 0 && liveStatus.counts.chain > 0, 'status 必须给出真实目录与链规模')
assert.ok(Array.isArray(liveStatus.chain.links) && liveStatus.chain.links.length > 0, 'status.chain.links 不能为空')
assert.ok(typeof liveStatus.managementUrl === 'string' && liveStatus.managementUrl.startsWith('http'), 'status 必须给出管理控制台地址')
const liveCatalog = await provided.freeModelLocal.catalog()
assert.equal(liveCatalog.rows.length, liveStatus.counts.raw, 'catalog 行数应与原始目录一致')
assert.ok(liveCatalog.rows.some(row => row.inChain), 'catalog 必须标记在链上的候选')
const liveAccounts = await provided.freeModelLocal.accounts()
assert.ok(liveAccounts.totals.providers > 0, 'accounts 必须返回供应商接入状态')
console.log(`✓ 设置页数据面：status/catalog/accounts 实取通过（链 ${liveStatus.chain.links.length} · 目录 ${liveCatalog.rows.length} · 账号 ${liveAccounts.totals.accounts}）`)
/* ── 同源数据路由：设置页实际走这条通道，必须真的能分发 ───────────────── */
const route = routes.find(item => item.path === '/api/free-model-local')
assert.ok(route, 'apply 必须注册 /api/free-model-local 同源路由')
assert.equal(route.kind, 'exact', '数据路由必须是 exact 匹配')
const callRoute = async (method, args, options = {}) => {
  const body = JSON.stringify({ method, args })
  const req = {
    method: options.httpMethod ?? 'POST',
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    on() {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(body) },
  }
  let captured = null
  const res = {
    status: 0,
    writeHead(status) { this.status = status },
    end(text) { captured = { status: this.status, body: JSON.parse(text) } },
  }
  await route.handler(req, res)
  return captured
}
const viaStatus = await callRoute('status')
assert.equal(viaStatus.status, 200)
assert.equal(viaStatus.body.ok, true)
assert.equal(viaStatus.body.value.product, 'free-model-local', '路由 status 必须返回本产品状态')
const viaAccounts = await callRoute('accounts')
assert.equal(viaAccounts.body.ok, true)
assert.ok(viaAccounts.body.value.totals.providers > 0, '路由 accounts 必须返回供应商接入状态')
const viaCheckin = await callRoute('checkin.get')
assert.equal(viaCheckin.body.ok, true, `checkin.get 失败：${JSON.stringify(viaCheckin.body)}`)
assert.equal(typeof viaCheckin.body.value.enabled, 'boolean', '签到状态必须带 enabled')
assert.equal(typeof viaCheckin.body.value.ranToday, 'boolean', '签到状态必须带 ranToday')
const viaCheckinSet = await callRoute('checkin.set', { enabled: viaCheckin.body.value.enabled })
assert.equal(viaCheckinSet.body.ok, true, `checkin.set 失败：${JSON.stringify(viaCheckinSet.body)}`)
// checkin.run 会真的去打上游 claimAll（10 个渠道，几十秒），默认不跑；
// 需要验「签到到底有没有真加分」时用 FML_SMOKE_LIVE_CLAIM=1 打开。
if (process.env.FML_SMOKE_LIVE_CLAIM === '1') {
  const viaCheckinRun = await callRoute('checkin.run', { enabled: true })
  assert.equal(viaCheckinRun.body.ok, true, `checkin.run 失败：${JSON.stringify(viaCheckinRun.body).slice(0, 200)}`)
  const runValue = viaCheckinRun.body.value
  assert.equal(typeof runValue.counts, 'object', 'checkin.run 必须回报逐类计数')
  assert.ok(Array.isArray(runValue.accounts), 'checkin.run 必须回报逐账号结果')
  assert.ok(Array.isArray(runValue.channels), 'checkin.run 必须回报逐渠道结果')
  assert.equal(typeof runValue.balanceProof?.ok, 'boolean', 'checkin.run 必须回报余额核对结果（claimAll 的返回值是幂等的，不能当积分）')
  if (runValue.balanceProof.ok) {
    assert.ok(Array.isArray(runValue.balanceProof.deltas), '余额核对成功时必须给出逐账号增量')
    console.log(`✓ 真实签到：${runValue.text}（余额核对 ${runValue.balanceProof.gained > 0 ? `+${runValue.balanceProof.gained} 积分` : '本次无新增'}）`)
  } else {
    console.log(`✓ 真实签到：${runValue.text}（余额核对不可用：${runValue.balanceProof.reason}）`)
  }
  // 登录即签到：只打刚接入的那一个渠道，并把账号顺位与签到封锁一起处理（真打上游，同受开关保护）
  const liveProviders = Array.isArray(viaAccounts.body.value?.providers) ? viaAccounts.body.value.providers : []
  const liveProvider = liveProviders.find(item => (item?.accounts ?? []).some(acc => acc?.enabled !== false))
  if (liveProvider) {
    const after = await callRoute('checkin.afterLogin', { provider: liveProvider.id })
    assert.equal(after.body.ok, true, `checkin.afterLogin 失败：${JSON.stringify(after.body).slice(0, 200)}`)
    const value = after.body.value
    assert.equal(value.afterLogin, true, 'checkin.afterLogin 必须标明这是登录后的补签')
    assert.equal(value.provider, liveProvider.id, 'checkin.afterLogin 必须原样回报渠道')
    assert.equal(typeof value.counts, 'object', '登录后签到必须回报逐类计数')
    assert.ok(Array.isArray(value.channels), '登录后签到必须回报逐渠道结果')
    assert.ok('revived' in value, '登录后签到必须给出「有没有解封额度」的结论（null 也算结论）')
    assert.ok('balanced' in value, '登录后签到必须给出账号顺位核对结果')
    console.log(`✓ 登录即签到：${liveProvider.id} → ${value.text ?? ''}（解封 ${value.revived?.cleared ?? 0} 条额度封印）`)
  }
}
const viaCredits = await callRoute('credits')
assert.equal(viaCredits.body.ok, true, `credits 失败：${JSON.stringify(viaCredits.body).slice(0, 200)}`)
assert.equal(typeof viaCredits.body.value.totals, 'object', 'credits 必须返回 totals')
assert.ok(Array.isArray(viaCredits.body.value.providers), 'credits 必须返回 providers 数组')
// 余额字段形状：部分渠道（如 lobsterai）把 total/packages 放在顶层而不是 balance 里，
// 只认 balance.total 会把整页积分显示成 0 —— 这里断言能读到正数，防止静默回归。
{
  const providers = viaCredits.body.value.providers
  const withCredit = providers.filter(provider => provider.accounts.some(account => Number(account.total) > 0))
  assert.ok(withCredit.length > 0, `积分读取：${providers.length} 个供应商里没有一个读到正数余额，疑似字段形状不匹配`)
  console.log(`✓ 余额读取：${withCredit.length}/${providers.length} 个供应商读到真实正数余额（balance 与顶层两种字段形状都认）`)
  // 明细截断口径：上游按到期升序下发，直接 slice(0,4) 取到的是最早过期、早已用光的包，
  // 徽标却写着有余额 —— 用户看到的就是「积分根本没领到」。这里锁住排序与计数口径。
  let checkedAccounts = 0
  for (const provider of providers) {
    for (const account of provider.accounts) {
      const packages = Array.isArray(account.packages) ? account.packages : []
      assert.ok(packages.length <= 4, `${provider.id}/${account.id} 下发的明细不该超过 4 条（截断在宿主做）`)
      assert.ok(Number(account.packagesTotal) >= packages.length, `${provider.id}/${account.id} packagesTotal 必须是不小于明细条数的真实总数`)
      const firstEmpty = packages.findIndex(item => (Number(item.remaining) || 0) <= 0)
      const lastAlive = packages.map(item => (Number(item.remaining) || 0) > 0).lastIndexOf(true)
      assert.ok(firstEmpty < 0 || lastAlive < firstEmpty, `${provider.id}/${account.id} 明细必须「有余额的排前」，不许让 0/100 占满四行`)
      // 只有「上游确实下发了积分包」时才要求明细能解释徽标余额；
      // 有些渠道（minimax）只报总额、不给包明细，那时徽标就是唯一真相，不能算作自相矛盾。
      if (Number(account.total) > 0 && Number(account.packagesTotal) > 0) {
        const shownAlive = packages.some(item => (Number(item.remaining) || 0) > 0)
        assert.ok(shownAlive || Number(account.packagesRestRemaining) > 0,
          `${provider.id}/${account.id} 余额 ${account.total} > 0 且有 ${account.packagesTotal} 个包，但明细与未展开余额都没有钱——用户会以为积分没到账`)
      }
      for (const item of packages) assert.ok(Number(item.expiresAt) >= 0, `${provider.id}/${account.id} 明细要带到期时间`)
      checkedAccounts += 1
    }
  }
  console.log(`✓ 积分明细口径：${checkedAccounts} 个账号的明细均为「有余额优先」排序，且 packagesTotal/packagesRestRemaining 能解释徽标余额`)
}
const viaUnknown = await callRoute('nope')
assert.equal(viaUnknown.body.ok, false)
assert.match(viaUnknown.body.error.message, /未知数据方法/)
const viaGet = await callRoute('status', undefined, { httpMethod: 'GET' })
assert.equal(viaGet.status, 405, '数据路由只接受 POST')
const viaRemote = await callRoute('status', undefined, { remoteAddress: '10.1.2.3' })
assert.equal(viaRemote.status, 403, '非本机来源必须拒绝')

// 全局刷新：宿主交接给 hmr 排队重组（只重启真的变了的条目），客户端 bundle 逐个重算
const viaReloadOff = await callRoute('plugins.reload')
assert.equal(viaReloadOff.body.ok, true, '没有 hmr 时也不该报错，只是宿主侧需要重启')
assert.equal(viaReloadOff.body.value.scheduled, false)
assert.match(viaReloadOff.body.value.note, /重启 DSH/)
const originalGet = ctx.get
const hmrCalls = []
const rebuiltIds = []
// 真实语义：rebuilt(id) 只有在磁盘指纹变了才换 rev。这里让 rev 逐轮递增，
// 才能区分「调用过」与「真的重新加载过」—— 这正是这个按钮以前骗人的地方。
const revisions = new Map([['free-model-local-client', 'r1'], ['dsh-client-hmr', 'r1']])
let revCounter = 1
let mutateOnRebuild = true
const fakeModules = {
  graph: () => ({ entries: [...revisions].map(([id, rev]) => ({ id, rev })) }),
  rebuilt(id) {
    rebuiltIds.push(id)
    const current = revisions.get(id) ?? ''
    if (mutateOnRebuild) {
      revCounter += 1
      revisions.set(id, 'r' + revCounter)
    }
    return revisions.get(id) ?? current
  },
}
ctx.get = name => {
  if (name === 'hmr') {
    return {
      runExclusive(fn) { hmrCalls.push('exclusive'); return Promise.resolve(fn()) },
      reconcileProfile(list) {
        hmrCalls.push(['profile', list])
        return Promise.resolve({
          pending: [{ url: 'file:///repo/packages/dsh-free-model-local/index.js', reason: 'module-comparison' }],
          warnings: [],
          restartReason: 'module-comparison',
        })
      },
    }
  }
  if (name === 'clientModules') return fakeModules
  if (name === 'loader') {
    return {
      entries: () => [
        { options: { id: 'free-model-local' }, fiber: { state: 2 } },
        { options: { id: 'other-running' }, fiber: { state: 2 } },
        { options: { id: 'stopped-one' }, fiber: { state: 3 } },
      ],
    }
  }
  return originalGet(name)
}
const viaReload = await callRoute('plugins.reload')
assert.equal(viaReload.body.ok, true, `plugins.reload 失败：${JSON.stringify(viaReload.body)}`)
assert.equal(viaReload.body.value.scheduled, true)
assert.equal(viaReload.body.value.running, 1, '只保留自身之外的运行中条目')
assert.deepEqual(viaReload.body.value.clientRebuilt, ['free-model-local-client', 'dsh-client-hmr'], 'rev 真变了的 bundle 才算重载')
assert.equal(viaReload.body.value.clientChecked, 2, '要回报一共检查了几个 bundle')
assert.equal(typeof viaReload.body.value.build?.stale, 'boolean', '要回报本插件宿主代码的新旧指纹')
await new Promise(resolve => setTimeout(resolve, 500))
assert.equal(hmrCalls[0], 'exclusive', '必须经 runExclusive 排队')
assert.deepEqual(hmrCalls[1], ['profile', []], `reconcileProfile 的参数是 requiredIds（必须为空），不是运行中清单：${JSON.stringify(hmrCalls[1])}`)
// 自证：轮询 reloadStatus 能读到 hmr 的真实返回（pending/restartReason）
const reloadStatus = await callRoute('plugins.reloadStatus')
assert.equal(reloadStatus.body.ok, true, 'plugins.reloadStatus 必须可用')
assert.equal(reloadStatus.body.value.scheduled, true)
assert.equal(reloadStatus.body.value.reconcile?.restartReason, 'module-comparison', 'restartReason 必须回传')
assert.deepEqual(reloadStatus.body.value.reconcile?.pending.map(u => u.split('/').pop()), ['index.js'], '宿主已计划替换的模块要回传')
// 反证：磁盘没变时不得再报「重载了」
mutateOnRebuild = false
const viaRefresh = await callRoute('refresh')
assert.equal(viaRefresh.body.ok, true, 'refresh 别名必须可用')
assert.deepEqual(viaRefresh.body.value.clientRebuilt, [], 'rev 没变时必须如实报「没有 bundle 被重载」')
assert.equal(viaRefresh.body.value.clientChecked, 2)
assert.ok(viaRefresh.body.value.note.includes('0/2 个客户端 bundle'), `note 应如实报 0/2：${viaRefresh.body.value.note}`)

// 自证必须跨得过「重载会把本插件自己重启」：内存里的记录会被清空，只有磁盘能回答
// 「上一次重载到底把新代码装上了没有」。这里验证记录确实落盘、且 reloStatus 会把
// 磁盘记录与本进程实际加载的构建指纹对上，给出 installed / ghost 两种诚实结论。
const reloadRecordPath = path.join(dataDir, 'reload-status.json')
assert.ok(fs.existsSync(reloadRecordPath), '重载记录必须落盘 reload-status.json')
const reloadRecord = JSON.parse(fs.readFileSync(reloadRecordPath, 'utf8'))
assert.equal(typeof reloadRecord.buildLoaded, 'string', '记录要写下发起重载时运行的构建指纹')
assert.equal(typeof reloadRecord.buildDisk, 'string', '记录要写下磁盘当时那份构建指纹')
const persistedStatus = await callRoute('plugins.reloadStatus')
assert.equal(persistedStatus.body.ok, true)
assert.equal(typeof persistedStatus.body.value.loadedAt, 'number', '要回报当前实例的载入时刻')
const prev = persistedStatus.body.value.previous
assert.ok(prev !== null && typeof prev === 'object', 'reloadStatus 必须读回磁盘上的上一次记录')
assert.equal(typeof prev.installed, 'boolean')
assert.equal(typeof prev.ghost, 'boolean')
assert.equal(prev.installed && prev.ghost, false, 'installed 与 ghost 不能同时为真')
// 造历史记录，验证结论会随之翻转（不依赖本机真实文件状态）。
// 关键：重载会重启本插件，旧实例写不完 —— 只有「新实例启动时把 bootedBuild 写回磁盘」才算装上。
// 所以 writeRecord 必须能表达 bootedAt/bootedBuild，否则测不出 installed 与 ghost 的差别。
const writeRecord = (loaded, disk, bootedBuild = '', bootedAt = 0) => fs.writeFileSync(reloadRecordPath, JSON.stringify({
  at: Date.now(), scheduled: true, running: 3, clientChanged: ['a'], clientChecked: 2,
  reconcile: { pending: [], warnings: [], restartReason: '' }, error: '', buildLoaded: loaded, buildDisk: disk,
  bootedBuild, bootedAt, bootId: bootedAt > 0 ? 'boot-test' : '',
}), 'utf8')
// ① 要换新构建、也没有新实例写回 → ghost
writeRecord('index.js:old:1', 'index.js:new:2')
const ghost = (await callRoute('plugins.reloadStatus')).body.value
assert.equal(ghost.previous.ghost, true, '要求换新构建、没有任何新实例自证 → 必须报 ghost')
assert.equal(ghost.previous.installed, false)
assert.equal(ghost.previous.rebooted, false, '没写回 bootedAt 时不得声称重启过')
// ② 新实例以旧构建起来了（bootedBuild 与要装的目标不符）→ 仍是 ghost
writeRecord('index.js:old:1', 'index.js:new:2', 'index.js:old:1', Date.now() + 5_000)
const ghostStale = (await callRoute('plugins.reloadStatus')).body.value
assert.equal(ghostStale.previous.rebooted, true, '新实例写回了 bootedBuild 就要认账')
assert.equal(ghostStale.previous.ghost, true, '新实例跑的还是旧构建 → 必须报 ghost')
assert.equal(ghostStale.previous.installed, false)
// ③ 新实例正是以磁盘那份构建起来 → installed
writeRecord('index.js:old:1', ghost.build.loaded, ghost.build.loaded, Date.now() + 5_000)
const installed = (await callRoute('plugins.reloadStatus')).body.value
assert.equal(installed.previous.ghost, false, '要求换新构建、新实例跑的正是那份 → 不得报 ghost')
assert.equal(installed.previous.installed, true, '要求换新构建、新实例跑的正是那份 → 必须报 installed')
assert.equal(installed.boot.build, ghost.build.loaded, 'reloadStatus 要回传本进程以哪个构建起来')
// ④ 前后指纹相同 → 没有重启可谈
writeRecord(ghost.build.loaded, ghost.build.loaded, ghost.build.loaded, Date.now() + 5_000)
const noop = (await callRoute('plugins.reloadStatus')).body.value
assert.equal(noop.previous.asked, false, '前后指纹相同 → 本轮只热替换客户端，不该谎称重启')
assert.equal(noop.previous.installed, false)
assert.equal(noop.previous.ghost, false)
/*
 * ⑤ 收尾写入不许把「更新的启动自证」盖回去。
 * 现场故障：旧实例的收尾（then/catch）与发起方、新实例写同一份记录，它带着**自己的**旧
 * 启动指纹落盘，于是 bootedBuild 停在上一轮构建上 → rebooted 恒假 → 界面永远 ghost，
 * 而 status.build.stale 其实是 false（新代码就在跑）。判据只能是「谁的 bootedAt 更晚」。
 */
const newerBoot = 'index.js:smoke-newer:9'
fs.writeFileSync(reloadRecordPath, JSON.stringify({
  at: Date.now() - 5_000, scheduled: true, running: 0, clientChanged: [], clientChecked: 0,
  reconcile: null, error: '', buildLoaded: 'index.js:old:1', buildDisk: newerBoot,
  bootedAt: Date.now() + 60_000, bootedBuild: newerBoot, bootId: 'boot-newer',
}), 'utf8')
await callRoute('plugins.reload')
await new Promise(resolve => setTimeout(resolve, 600))
const merged = JSON.parse(fs.readFileSync(reloadRecordPath, 'utf8'))
assert.equal(merged.bootedBuild, newerBoot, '收尾写入必须保留 bootedAt 更晚的那份启动自证，否则界面永远显示 ghost')
assert.equal(merged.bootId, 'boot-newer', '启动自证的 bootId 也要保留')
// 反向：磁盘上那份自证更旧时，本次写入必须把它换成自己的（不能被旧值钉住）
fs.writeFileSync(reloadRecordPath, JSON.stringify({
  at: Date.now() - 5_000, scheduled: true, running: 0, clientChanged: [], clientChecked: 0,
  reconcile: null, error: '', buildLoaded: 'index.js:old:1', buildDisk: 'index.js:old:1',
  bootedAt: 1, bootedBuild: 'index.js:ancient:0', bootId: 'boot-ancient',
}), 'utf8')
await callRoute('plugins.reload')
await new Promise(resolve => setTimeout(resolve, 600))
const replaced = JSON.parse(fs.readFileSync(reloadRecordPath, 'utf8'))
assert.notEqual(replaced.bootedBuild, 'index.js:ancient:0', '更旧的启动自证必须被本次实例覆盖，否则记录永远停在远古构建')
fs.rmSync(reloadRecordPath, { force: true })
console.log('✓ 重载自证：记录落盘 reload-status.json，installed / ghost / asked=false 三种结论随真实指纹翻转，且 installed 必须有新实例 bootedBuild 自证')
ctx.get = originalGet
console.log('✓ 全局刷新：rev 前后比对（变了才算重载，没变如实报 0）+ hmr 只重组运行中且非自身的条目 + reloadStatus 回传 pending/restartReason')
console.log(`✓ 同源数据路由：status/accounts/credits/checkin 分发、405 与 403 守卫通过（签到 ${viaCheckin.body.value.enabled ? '开' : '关'} · 今日${viaCheckin.body.value.ranToday ? '已' : '未'}签到 · 积分供应商 ${viaCredits.body.value.providers.length}）`)

assert.ok(events.some(event => event.topic === 'llm/adapters-updated'), '刷新后应 emitAdaptersUpdated')
assert.ok(curatedIds(adapter).every(id => !/^trae\.|^codebuddy\./.test(id)), '上榜只出整理项')

// 总代理：默认 proxyOnly → 选择器只出 free-proxy 一个条目。
// 端口可能被外部实例共联、目录里可能没有渠道前缀模型 —— 此时用合成行保证逻辑断言确定性。
const hasChannelRows = [...adapter.rawById.keys()].some(id => adapter.channels.some(c => id.startsWith(`${c}/`)))
if (!hasChannelRows) {
  adapter.rawById.set('trae/glm-4.6-free', { id: 'trae/glm-4.6-free', name: 'GLM-4.6', vision: false, contextWindow: 200000, maxOutput: 4096 })
  adapter.rawById.set('minimax/MiniMax-M2', { id: 'minimax/MiniMax-M2', name: 'MiniMax M2', vision: false, contextWindow: 200000, maxOutput: 8192 })
  console.log('  （当前假接口目录无渠道模型 —— 共联模式或未登录；注入合成行继续逻辑断言）')
}
adapter.installProxyRow()
const pickerDefault = await adapter.listModels('free-model-local')
assert.deepEqual(pickerDefault.map(row => row.id), ['free-proxy'], '默认（proxyOnly）选择器只出总代理一个条目')
assert.equal(pickerDefault[0].name, '本地免费总代理')
const proxyRow = adapter.curatedById.get('free-proxy')
assert.ok(Array.isArray(proxyRow.links) && proxyRow.links.length > 0, '总代理应自动生成候选链')
assert.deepEqual(chainFor('free-proxy', adapter.curatedById, new Map(), adapter.channels), proxyRow.links, '总代理默认链 = chainInfo.links')
const hasKiloRows = [...adapter.rawById.keys()].some(id => id === 'kilo-auto/free' || id.startsWith('nvidia/'))
if (hasKiloRows) assert.ok(proxyRow.links.some(id => id === 'kilo-auto/free' || id.startsWith('nvidia/') || !adapter.channels.some(c => id.startsWith(`${c}/`))), '自动链必须覆盖渠道账号以外的 Kilo/匿名候选')
const chainAccountCount = proxyRow.links.filter(id => adapter.channels.some(c => id.startsWith(`${c}/`))).length
assert.ok(proxyRow.links.length >= chainAccountCount, '自动链条数不得少于渠道账号候选数')
console.log(`✓ 总代理默认候选：链 ${proxyRow.links.length} 条（渠道账号 ${chainAccountCount} + 公共车道 ${proxyRow.links.length - chainAccountCount}）`)

// 设置页预览：tokens 解析结果与运行期 installProxyRow 同源
const preview = adapter.previewChain(['channel:kilo', 'no-such-model'])
assert.ok(preview.sources.some(source => source.token === 'no-such-model' && source.error), '预览必须回显无效 token')
assert.ok(preview.links.every(id => adapter.rawById.has(id)), '预览链只能包含真实存在的模型')

// 配置链路：设置页 links 覆盖自动聚合，且尊重给定顺序
const configured = [...proxyRow.links].reverse().slice(0, 3)
adapter.proxy = { proxyOnly: true, chainPolicy: 'auto', maxChain: 12, links: [...configured], showLanes: false }
adapter.installProxyRow()
assert.deepEqual(chainFor('free-proxy', adapter.curatedById, new Map(), adapter.channels), configured, '配置 links 后总代理应尊重给定顺序')
// showLanes：公共车道按需上榜
const laneId = curatedIds(adapter).find(id => adapter.curatedById.get(id)?.chain === undefined && adapter.curatedById.get(id)?.manual !== true)
adapter.proxy.showLanes = true
const withLanes = await adapter.listModels('free-model-local')
if (laneId !== undefined) assert.ok(withLanes.some(row => row.id === laneId), 'showLanes=true 时公共车道应上榜')
else console.log('  （本服务无公共车道行，跳过 showLanes 断言）')
adapter.proxy = { proxyOnly: true, chainPolicy: 'auto', maxChain: 12, links: [], showLanes: false }
adapter.installProxyRow()
console.log(`✓ 设置页链路配置：links 覆盖自动链并尊重顺序；无效 token 回显；showLanes 控制公共车道`)

// client bundle：语法编译检查（浏览器代码，不执行）
const vm = await import('node:vm')
new vm.Script(fs.readFileSync(path.join(PRODUCT_ROOT, 'packages/dsh-free-model-local/client/index.js'), 'utf8'), { filename: 'client/index.js' })
console.log('✓ client bundle 语法检查通过')

/** 上榜 id 列表。 */
function curatedIds(a) { return [...a.curatedById.values()].map(row => row.id) }

/** 逐深度检查：任何字段都不得是 undefined（DSH 无损 JSON 会拒绝这种帧）。 */
function assertNoUndefined(value, trail = '$') {
  if (value === undefined) throw new Error(`scan undefined at ${trail}`)
  if (value === null || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) assertNoUndefined(item, `${trail}.${key}`)
}

/** 消费整条流（带 optionsreport 形状的核心字段），做契约断言；返回帧列表。 */
async function collectFrames(model, extra = {}) {
  const call = await adapter.prepareCall('free-model-local', model)
  assert.ok(call.model.context?.contextWindow > 0, 'resolveModel 必须给 contextWindow')
  const frames = []
  for await (const chunk of call.stream({
    model, messages: [{ role: 'user', content: [{ type: 'text', text: '回复一个字：好' }] }],
    maxTokens: 64, ...extra,
  })) {
    assertNoUndefined(chunk)
    frames.push(chunk)
  }
  assert.equal(frames.at(-1)?.type, 'finish', '流必须以 finish 帧收尾')
  if (frames.at(-1)?.reason?.kind !== undefined && frames.at(-1)?.reason?.kind !== 'stop') {
    console.log('  finish 详情:', JSON.stringify(frames.at(-1).reason))
  }
  assert.ok(frames.some(frame => frame.type === 'usage'), `应有 usage 帧（实际帧型：${frames.map(frame => frame.type).join(' → ')}）`)
  return frames
}

// 网络往返断言依赖公共车道 kilo-auto/free 存在（无需自有账号）；共联到无车道的实例时跳过
if (adapter.rawById.has('kilo-auto/free')) {
  // 单车道直连（kilo-auto/free 是公共池，无需自有账号）
  const plain = await collectFrames('kilo-auto/free')
  assert.ok(plain.some(frame => frame.type === 'text-delta'), '应产出 text-delta')
  assert.ok(plain.some(frame => frame.type === 'block-end' && frame.block?.type === 'text'), '应收流出 text block-end')
  console.log('✓ 单模型直连：text-delta → block-end → usage → finish')

  // 链式降级：人工塞一个「坏链接在前」的组合条目，验证静默越链后仍能产出答案
  const workingId = 'kilo-auto/free' // 刚在单车道直连中验证可用
  const combo = {
    id: 'pool:smoke-fallback', name: '冒烟降链', manual: true,
    links: ['kilo-auto/not-exist-model', workingId],
  }
  adapter.curatedById.set(combo.id, combo)
  const chained = await collectFrames(combo.id)
  assert.ok(chained.some(frame => frame.type === 'text-delta'), '坏链接在前时应静默越链、后续链接提交答案')
  console.log(`✓ 链式降级：坏链接被冷却跳过，最终由 ${workingId} 提交（共 ${chained.length} 帧）`)
} else {
  console.log('  （假接口无 kilo-auto/free 公共车道 —— 跳过网络往返断言，逻辑已由合成行覆盖）')
}

/* ── 断流续写：提交后配额耗尽 / 上游截断必须无缝换路，而不是整轮失败 ─────── */

{
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-continue'
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟续写', manual: true, links: ['fake:a-model', 'fake:b-model'] })
  const seen = []
  adapter.translateOnce = async function* (model, options, warnings, prefill = {}) {
    seen.push({ model, prefill: prefill.text ?? '' })
    const base = prefill.blockBase ?? 0
    if (model === 'fake:a-model') {
      yield { type: 'text-delta', index: base, text: '前半段' }
      throw new Error('upstream stream ended before a completion event')
    }
    assert.equal(prefill.text, '前半段', '续写必须把已输出的正文作为尾部引用交给下一条')
    yield { type: 'text-delta', index: base, text: '后半段' }
    yield { type: 'block-end', index: base, block: { type: 'text', text: '后半段' } }
    yield { type: 'usage', inputTokens: 1, outputTokens: 1, totalTokens: 2 }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const frames = []
  const activeSeen = []
  const originalOnActive = adapter.onActive
  adapter.onActive = link => { activeSeen.push(link); originalOnActive?.(link) }
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) frames.push(chunk)
  } finally {
    adapter.translateOnce = original
    adapter.onActive = originalOnActive
  }
  const texts = frames.filter(frame => frame.type === 'text-delta').map(frame => frame.text).join('')
  assert.ok(texts.includes('前半段') && texts.includes('后半段'), `断流后应无缝续写完整答案（实际：${texts}）`)
  assert.ok(frames.some(frame => frame.type === 'text-delta' && frame.text.includes('续写')), '换路时应插入一行小字说明')
  assert.equal(frames.at(-1)?.type, 'finish', '续写成功也必须以 finish 帧收尾')
  assert.equal(frames.at(-1)?.reason?.kind, 'stop', `续写后应以 stop 收尾（实际 ${JSON.stringify(frames.at(-1)?.reason)}）`)
  assert.deepEqual(seen.map(entry => entry.model), ['fake:a-model', 'fake:b-model'], '应按链序尝试')
  assert.deepEqual(activeSeen, ['fake:a-model', 'fake:b-model'], '每真正发起一次调用都要记录活跃渠道+模型')
  const activeView = (await callRoute('activeModel.get')).body.value
  assert.ok(Array.isArray(activeView?.history), 'activeModel.get 应带最近切换历史')
  assert.equal(activeView.id, 'fake:b-model', `activeModel 应是最后一次真实调用（实际 ${activeView?.id}）`)
  console.log(`✓ 断流续写：${seen.map(entry => entry.model).join(' → ')}（带尾部引用续写 + 换路小字 + 活跃模型 ${activeSeen.join(' → ')}）`)
}

/* ── 压缩调用：失败必须抛错，绝不能用「说明文本」冒充摘要 ───────────────
 * 宿主 dsh-compaction-basic 只在 finish 为 error/aborted/max-tokens 时才回滚压缩事务；
 * 适配器若像普通对话那样 yield 一段中文说明 + finish stop，宿主会把这段说明当成
 * 摘要落地，用几百字替换掉几万 token 的真实历史（实测本机 30 次压缩里 28 次如此）。
 * 所以 purpose === 'compaction' 时：任何失败都要 throw，且不得产出任何 text-delta。
 */
{
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-compaction'
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟压缩', manual: true, links: ['fake:cmp-a', 'fake:cmp-b'] })

  const runCompaction = async model => {
    const frames = []
    let thrown = null
    try {
      for await (const chunk of adapter.stream({
        model, messages: [{ role: 'user', content: [{ type: 'text', text: '压缩上面这段' }] }], purpose: 'compaction',
      })) frames.push(chunk)
    } catch (error) { thrown = error }
    return { frames, thrown }
  }

  try {
    // ① 全部候选都被 ACP 归属拒绝：必须抛错，且一个字都不能吐
    adapter.translateOnce = async function* () {
      throw new Error('HTTP 422 dsh native compaction call refused by billion-context: bili owns compression on this lane (#1729)')
    }
    const refused = await runCompaction(comboId)
    assert.ok(refused.thrown !== null, '压缩调用全链被拒时必须抛错（不能以 finish stop 收尾）')
    assert.match(String(refused.thrown?.message), /compaction/i, '抛错文案应点名 compaction')
    assert.equal(refused.frames.filter(frame => frame.type === 'text-delta').length, 0,
      `压缩调用失败时不得产出 text-delta（实际：${JSON.stringify(refused.frames)}`)

    // ② 只吐出半截摘要后断流：同样必须抛错（宿主只把 max-tokens 当失败，半截会静默落地）
    adapter.translateOnce = async function* (model, options, warnings, prefill = {}) {
      yield { type: 'text-delta', index: prefill.blockBase ?? 0, text: '半截摘要' }
      throw new Error('upstream stream ended before a completion event')
    }
    const partial = await runCompaction(comboId)
    assert.ok(partial.thrown !== null, '压缩只产出半截摘要后断流时必须抛错，不能让半截 checkpoint 落地')
    assert.equal(partial.frames.filter(frame => frame.type === 'finish').length, 0, '压缩失败不得自行发出 finish 帧')

    // ③ 普通对话走同样的失败路径时，仍必须正常收尾（不能把「抛错」扩大化）
    adapter.translateOnce = async function* () {
      throw new Error('HTTP 422 dsh native compaction call refused by billion-context: bili owns compression on this lane (#1729)')
    }
    const chat = []
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) chat.push(chunk)
    assert.equal(chat.at(-1)?.type, 'finish', '普通对话全链失败仍必须以 finish 帧收尾')
    assert.equal(chat.at(-1)?.reason?.kind, 'stop', '普通对话全链失败仍应是 stop（下一轮自动重试）')
    assert.ok(chat.some(frame => frame.type === 'text-delta' && frame.text.includes('原生压缩调用')), '普通对话应保留「ACP 接管压缩」的可读说明')
    console.log('✓ 压缩调用：全链被拒/半截摘要都抛错回滚，普通对话仍正常收尾')
  } finally {
    adapter.translateOnce = original
    adapter.curatedById.delete(comboId)
  }
}

/* ── 续写指令与工具调用缓冲：不重写前文、不暴露参数残缺的工具调用 ─ */

{
  // 尾部引用指令：带尾部 600 字、不再把整段正文当 assistant 前缀重发
  const long = 'x'.repeat(1200) + '尾巴'
  const msg = continuationMessage(long)
  assert.ok(msg.startsWith('【断流续写】'), '续写指令要有明确前缀')
  assert.ok(msg.includes('尾巴'), '续写指令必须带上已写内容的尾部')
  assert.ok(msg.length < 700, `续写指令只该带尾部 600 字，实际 ${msg.length}`)
  assert.equal(continuationMessage(''), '', '没有已写内容时不该插续写指令')

  // 工具调用帧：收流成功才整体交出（不会在半个 JSON 处把残缺块交给会话）
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-tools'
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟工具', manual: true, links: ['fake:tools-a'] })
  adapter.translateOnce = async function* (model, options, warnings, prefill = {}) {
    const base = prefill.blockBase ?? 0
    yield { type: 'tool-call-delta', index: base, id: 'call-1', name: 'read', argumentsDelta: '{"pa' }
    yield { type: 'tool-call-delta', index: base, id: 'call-1', name: 'read', argumentsDelta: 'th":"a"}' }
    yield { type: 'block-end', index: base, block: { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a"}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const frames = []
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) frames.push(chunk)
  } finally {
    adapter.translateOnce = original
    adapter.curatedById.delete(comboId)
  }
  assert.equal(frames.at(-1)?.reason?.kind, 'tool-calls', '工具调用对话应以 tool-calls 收尾')
  const joined = frames.filter(frame => frame.type === 'tool-call-delta').map(frame => frame.argumentsDelta).join('')
  assert.equal(joined, '{"path":"a"}', `工具调用参数必须完整（实际 ${joined}）`)
  console.log('✓ 续写与工具调用：引用式续写指令只带尾部；工具调用收流成功才整体交出')
}


/* ── 候选轮替：链首固定会被用到见底，同档候选要能轮流起手 ───────────────── */

{
  const saved = { cooldowns: adapter.cooldowns, accountLimits: adapter.accountLimits, channelHealth: adapter.channelHealth }
  adapter.cooldowns = new Map()
  adapter.accountLimits = new Map()
  adapter.channelHealth = new Map()
  const five = ['trae/a', 'trae/b', 'lobsterai/c', 'trae/d', 'raccoon/e']
  adapter.turnCount = 0
  assert.equal(adapter.rotateCleanHead(five)[0], 'trae/a', '第一轮应从链首起手')
  adapter.turnCount = 1
  const t1 = adapter.rotateCleanHead(five)
  assert.notEqual(t1[0], 'trae/a', `第二轮应换一条起手（实际 ${t1[0]}）`)
  assert.deepEqual([...t1].sort(), [...five].sort(), '车轮替不能丢失候选')
  adapter.turnCount = 4 // 轮替窗口默认 4 条，轮满 4 条回到链首
  assert.equal(adapter.rotateCleanHead(five)[0], 'trae/a', '轮一圈应回到链首')

  adapter.turnCount = 2
  adapter.cooldowns.set('trae/b', Date.now() + 60_000)
  assert.equal(adapter.rotateCleanHead(five)[0], 'trae/a', '第二条冷却中时窗口收缩为 1，不应轮替')
  adapter.cooldowns = new Map()
  adapter.accountLimits.set('trae/b', Date.now() + 60_000)
  assert.equal(adapter.rotateCleanHead(five)[0], 'trae/a', '第二条账号限流中时窗口收缩为 1')
  adapter.accountLimits = new Map()
  adapter.channelHealth.set('trae', 0)
  adapter.channelHealth.set('lobsterai', 1)
  assert.equal(adapter.rotateCleanHead(five)[0], 'trae/a', '健康度不同档的候选不得混入轮替窗口')
  adapter.cooldowns = saved.cooldowns
  adapter.accountLimits = saved.accountLimits
  adapter.channelHealth = saved.channelHealth
  console.log('✓ 候选轮替：同档前几条轮流起手，有证据（冷却/限流/健康度）时窗口自动收缩')
}

/* ── 粘性领路：上一轮成功的候选要钉住首位，否则每轮换上游都丢前缀缓存 ─────── */

{
  const saved = {
    cooldowns: adapter.cooldowns, accountLimits: adapter.accountLimits, channelHealth: adapter.channelHealth,
    leadLink: adapter.leadLink, leadFailures: adapter.leadFailures, strikes: adapter.strikes, proxy: adapter.proxy,
  }
  adapter.cooldowns = new Map()
  adapter.accountLimits = new Map()
  adapter.channelHealth = new Map()
  adapter.strikes = new Map()
  // 本节验证「粘性领路」这半边逻辑，先关掉严格优先级（它是下一节的主题）
  adapter.proxy = { ...(adapter.proxy ?? {}), rotateCandidates: true, smartScheduling: true, strictPriority: false }
  const chain = ['trae/a', 'trae/b', 'lobsterai/c', 'trae/d']

  // 没有领路记录：退回轮流起手（让每个候选都有机会证明自己）
  adapter.leadLink = ''
  adapter.leadFailures = 0
  adapter.turnCount = 0
  assert.equal(adapter.pinLead(chain)[0], 'trae/a', '没有领路记录时退回车轮替')
  adapter.turnCount = 1
  assert.equal(adapter.pinLead(chain)[0], 'trae/b', '没有领路记录时第二轮换一条')

  // 有一条成功过：无论轮到第几轮，它都钉在首位（缓存保持热）
  adapter.noteSuccess('lobsterai/c')
  for (const turn of [0, 1, 2, 3, 7]) {
    adapter.turnCount = turn
    const pinned = adapter.pinLead(chain)
    assert.equal(pinned[0], 'lobsterai/c', `领路候选必须钉在首位（第 ${turn} 轮实际 ${pinned[0]}）`)
    assert.deepEqual([...pinned].sort(), [...chain].sort(), '固定领路不能丢失其它候选')
  }
  const pinned = adapter.pinLead(chain)
  assert.deepEqual(pinned, ['lobsterai/c', 'trae/a', 'trae/b', 'trae/d'], '领路之后其余候选保持配置顺序')

  // 领路冷却了：立刻换到同档下一条并重新记领路
  adapter.cooldowns.set('lobsterai/c', Date.now() + 60_000)
  assert.notEqual(adapter.pinLead(chain)[0], 'lobsterai/c', '领路冷却后必须让位')
  adapter.cooldowns = new Map()

  // 领路渠道余额为 0：也要让位（别拿一条注定失败的当领路）
  adapter.channelHealth.set('lobsterai', 1)
  assert.notEqual(adapter.pinLead(chain)[0], 'lobsterai/c', '领路渠道余额为 0 后必须让位')
  adapter.channelHealth = new Map()

  // 领路连续失败到阈值：换掉
  adapter.noteSuccess('lobsterai/c')
  adapter.noteStrike('lobsterai/c', '上游秒回空流')
  adapter.noteStrike('lobsterai/c', '上游秒回空流')
  assert.notEqual(adapter.pinLead(chain)[0], 'lobsterai/c', '领路连续失败到上限后必须换掉')
  assert.ok((adapter.cooldowns.get('lobsterai/c') ?? 0) - Date.now() > 5 * 60 * 60_000, '连续失败 2 次要按模型不可用压 6 小时')

  // 单条链 / 关闭开关：一律原样返回
  assert.deepEqual(adapter.pinLead(['trae/only']), ['trae/only'], '单候选没有可固定的余地')
  adapter.proxy = { ...(adapter.proxy ?? {}), rotateCandidates: false }
  adapter.cooldowns = new Map()
  assert.deepEqual(adapter.pinLead(chain), chain, '关闭轮替开关后必须原样返回配置顺序')

  adapter.cooldowns = saved.cooldowns
  adapter.accountLimits = saved.accountLimits
  adapter.channelHealth = saved.channelHealth
  adapter.leadLink = saved.leadLink
  adapter.leadFailures = saved.leadFailures
  adapter.strikes = saved.strikes
  adapter.proxy = saved.proxy
  console.log('✓ 粘性领路：成功的候选钉住首位（缓存保持热），冷却/余额为 0/连续失败才让位')
}

/* ── 严格优先级：前面的候选恢复可用后必须回到前面（用户：排到后面就回不到前面） ───────────────── */

{
  const saved = {
    cooldowns: adapter.cooldowns, accountLimits: adapter.accountLimits, channelHealth: adapter.channelHealth,
    channelQuotaGates: adapter.channelQuotaGates, leadLink: adapter.leadLink, leadFailures: adapter.leadFailures,
    strikes: adapter.strikes, proxy: adapter.proxy, turnCount: adapter.turnCount,
  }
  adapter.cooldowns = new Map()
  adapter.accountLimits = new Map()
  adapter.channelHealth = new Map()
  adapter.channelQuotaGates = new Map()
  adapter.strikes = new Map()
  adapter.leadLink = ''
  adapter.leadFailures = 0
  adapter.turnCount = 0
  adapter.proxy = { ...(adapter.proxy ?? {}), rotateCandidates: true, smartScheduling: true, strictPriority: true }
  const chain = ['trae/a', 'trae/b', 'trae/c', 'trae/d']

  // ① 链首健康：无论轮次，链首就是它（不因轮替而漂走）
  for (const turn of [0, 1, 2, 5, 9]) {
    adapter.turnCount = turn
    assert.equal(adapter.pinLead(chain)[0], 'trae/a', '严格优先级下链首健康就永远用它（第 ' + turn + ' 轮）')
  }

  // ② 链首冷却 → 让位给链中第二条，且保持配置顺序
  adapter.cooldowns.set('trae/a', Date.now() + 60_000)
  assert.deepEqual(adapter.pinLead(chain), ['trae/b', 'trae/a', 'trae/c', 'trae/d'], '链首冷却时取最靠前的干净候选')

  // ③ 关键：链首冷却**结束**后必须立刻回到链首（旧实现里它会被永久压在链尾）
  adapter.cooldowns.set('trae/a', Date.now() - 1_000)
  assert.equal(adapter.pinLead(chain)[0], 'trae/a', '链首冷却结束后必须回位')

  // ④ 曾经跑通过后面那条也不影响回位（领路不再凌驾于配置顺序之上）
  adapter.noteSuccess('trae/c')
  assert.equal(adapter.pinLead(chain)[0], 'trae/a', '有领路记录时仍以配置顺序为准')

  // ⑤ 前两条都不可用 → 取第三条；只让不可用的挪到后面，其余保持配置顺序
  adapter.cooldowns.set('trae/a', Date.now() + 60_000)
  adapter.cooldowns.set('trae/b', Date.now() + 60_000)
  assert.deepEqual(adapter.pinLead(chain), ['trae/c', 'trae/a', 'trae/b', 'trae/d'], '前两条都不可用时取第三条')

  // ⑥ 整条链都不干净：退回领路兜底，不交空链、不丢候选
  for (const link of chain) adapter.cooldowns.set(link, Date.now() + 60_000)
  const fallback = adapter.pinLead(chain)
  assert.equal(fallback.length, chain.length, '全链不可用时也不能丢候选')
  assert.deepEqual([...fallback].sort(), [...chain].sort(), '全链不可用时集合必须不变')

  // ⑦ 关闭严格优先级：退回纯粘性领路（上一轮成功者优先，前排恢复后不回位）
  adapter.cooldowns = new Map()
  adapter.proxy = { ...adapter.proxy, strictPriority: false }
  adapter.leadLink = ''
  adapter.leadFailures = 0
  adapter.noteSuccess('trae/c')
  assert.equal(adapter.pinLead(chain)[0], 'trae/c', '关闭严格优先级后由领路决定链首')

  adapter.cooldowns = saved.cooldowns
  adapter.accountLimits = saved.accountLimits
  adapter.channelHealth = saved.channelHealth
  adapter.channelQuotaGates = saved.channelQuotaGates
  adapter.leadLink = saved.leadLink
  adapter.leadFailures = saved.leadFailures
  adapter.strikes = saved.strikes
  adapter.proxy = saved.proxy
  adapter.turnCount = saved.turnCount
  console.log('✓ 严格优先级：链首恢复可用后立刻回位，不让「曾经让位」变成永久降级')
}

/* ── 惩罚项必须按「还剩多久」比较：过期时间戳不能把候选永久压在链尾 ─────────────── */

{
  const now = Date.now()
  const curated = new Map([['free-proxy', { id: 'free-proxy', proxy: true, links: ['trae/a', 'trae/b', 'trae/c'] }]])
  const expired = new Map([['trae/a', now - 3_600_000]])
  assert.deepEqual(
    chainFor('free-proxy', curated, expired, ['trae'], { penalties: expired, health: () => 0 }),
    ['trae/a', 'trae/b', 'trae/c'],
    '冷却已过期的候选必须回到配置顺序（不能因为时间戳是大正数就被永久压到链尾）',
  )
  const live = new Map([['trae/a', now + 60_000]])
  assert.deepEqual(
    chainFor('free-proxy', curated, live, ['trae'], { penalties: live, health: () => 0 }),
    ['trae/b', 'trae/c', 'trae/a'],
    '真正还在冷却的候选才排到最后',
  )
  console.log('✓ 惩罚排序：过期冷却归零回位，仍在冷却的才沉底')
}

/* ── 积分不足就别试：余额为 0 的渠道直接跳过，不发那几万 token 的上下文 ────── */

{
  const saved = {
    cooldowns: adapter.cooldowns, accountLimits: adapter.accountLimits, channelHealth: adapter.channelHealth,
    accountLimitsAt: adapter.accountLimitsAt, proxy: adapter.proxy, strikes: adapter.strikes,
  }
  adapter.cooldowns = new Map()
  adapter.accountLimits = new Map()
  adapter.channelHealth = new Map()
  adapter.strikes = new Map()
  adapter.proxy = { ...(adapter.proxy ?? {}), smartScheduling: true }
  adapter.accountLimitsAt = Date.now()

  adapter.channelHealth.set('trae', 0)
  adapter.channelHealth.set('lobsterai', 1)
  adapter.channelHealth.set('qoder', 2)
  assert.equal(adapter.skipReason('trae/deepseek-v4.1-flash'), '', '余额正常的渠道不该跳过')
  assert.equal(adapter.skipReason('lobsterai/deepseek-v4-flash'), '渠道余额为 0', '余额为 0 的渠道必须跳过（不再白发上下文）')
  assert.equal(adapter.skipReason('qoder/big-pickle'), '渠道没有启用账号', '没有启用账号的渠道必须跳过')
  assert.equal(adapter.skipReason('unknown/x'), '', '未知渠道不惩罚（宁可试，也别因为没查到就不用）')

  // 情报过期后不再据此跳过：额度会补回来，别拿半小时前的 0 当永久事实
  adapter.accountLimitsAt = Date.now() - 60 * 60_000
  assert.equal(adapter.skipReason('lobsterai/deepseek-v4-flash'), '', '余额情报过期后不再据此跳过')

  adapter.accountLimitsAt = Date.now()
  adapter.accountLimits.set('trae/x', Date.now() + 60_000)
  assert.equal(adapter.skipReason('trae/x'), '账号额度窗口未解禁', '账号额度窗口未解禁时两遍都要跳过')

  adapter.proxy = { ...(adapter.proxy ?? {}), smartScheduling: false }
  assert.equal(adapter.skipReason('lobsterai/deepseek-v4-flash'), '', '关闭智能调度后回到旧行为，只认冷却与限流')

  adapter.cooldowns = saved.cooldowns
  adapter.accountLimits = saved.accountLimits
  adapter.channelHealth = saved.channelHealth
  adapter.accountLimitsAt = saved.accountLimitsAt
  adapter.proxy = saved.proxy
  adapter.strikes = saved.strikes
  console.log('✓ 积分预判：余额为 0 / 无账号的渠道直接跳过，情报过期则不惩罚')
}

/* ── 额度封印分两层：额度用尽封「模型」，余额不足封「渠道」 ────────────────── */

{
  const saved = {
    cooldowns: adapter.cooldowns, accountLimits: adapter.accountLimits, channelHealth: adapter.channelHealth,
    accountLimitsAt: adapter.accountLimitsAt, channelQuotaGates: adapter.channelQuotaGates,
    modelQuotaGates: adapter.modelQuotaGates,
  }
  adapter.cooldowns = new Map()
  adapter.accountLimits = new Map()
  adapter.channelHealth = new Map()
  adapter.channelQuotaGates = new Map()
  adapter.modelQuotaGates = new Map()
  adapter.accountLimitsAt = Date.now()
  adapter.proxy = { ...(adapter.proxy ?? {}), smartScheduling: true }

  // 一条候选撞额度 → 烧干的是这个「模型」的配额，不是整条渠道 → 按模型封印
  adapter.noteFailure('lobsterai/deepseek-v4-flash', 'exceeded your current quota')
  assert.equal(adapter.modelQuotaGates.has('deepseek-v4-flash'), true, '额度失败必须把整个模型押进封印')
  assert.equal(adapter.channelQuotaGates.has('lobsterai'), false, '额度用尽是模型级问题，不该把整条渠道封死')
  // 同一个模型换到别的渠道也一样撞墙 → 直接跳过（省一次上下文重编码）
  assert.equal(adapter.skipReason('other/deepseek-v4-flash'), '模型额度已用尽', '同模型换渠道也是死路，必须直接跳过')
  assert.equal(adapter.skipReason('lobsterai/deepseek-v4-flash'), '模型额度已用尽', '撞额度的候选本身也要跳过')
  // 别的模型不受牵连：同渠道的另一条候选照旧可试
  assert.equal(adapter.skipReason('lobsterai/MiniMax-M3'), '', '额度封印只作用于该模型，同渠道别的模型不受影响')
  assert.equal(adapter.skipReason('trae/deepseek-v4.1-flash'), '', '不同模型的候选不受影响')
  // 领路候选在封印里也必须让位（否则下轮又拿同一模型重新编码一遍）
  assert.equal(adapter.isClean('lobsterai/deepseek-v4-flash'), false, '封印里的候选不干净，领路必须让位')
  assert.equal(adapter.isClean('lobsterai/MiniMax-M3'), true, '没被封印的同渠道候选仍应可用')
  // 余额 / 积分不足 = 渠道账号本身没钱了 → 整条渠道封印，这条渠道剩下的候选都别试
  adapter.noteFailure('trae/glm-4.6-free', '账户余额不足，请充值')
  assert.equal(adapter.channelQuotaGates.has('trae'), true, '余额不足必须把整条渠道押进封印')
  assert.equal(adapter.skipReason('trae/other-model'), '渠道额度已用尽', '余额不足时同渠道的候选直接跳过')
  // 封印清掉：跳过原因随之消失
  adapter.channelQuotaGates = new Map()
  adapter.modelQuotaGates = new Map()
  adapter.cooldowns = new Map()
  assert.equal(adapter.skipReason('lobsterai/MiniMax-M3'), '', '封印清除后同渠道候选恢复可试')

  adapter.cooldowns = saved.cooldowns
  adapter.accountLimits = saved.accountLimits
  adapter.channelHealth = saved.channelHealth
  adapter.accountLimitsAt = saved.accountLimitsAt
  adapter.channelQuotaGates = saved.channelQuotaGates
  adapter.modelQuotaGates = saved.modelQuotaGates
  console.log('✓ 额度封印分层：额度用尽封模型（换渠道同样跳过）、余额不足封渠道')
}

/* ── 本机门拒绝不得污染渠道健康：同一条本地 422 不能把 4 条候选全罚下 ──────── */

{
  const saved = {
    cooldowns: adapter.cooldowns, strikes: adapter.strikes, channelQuotaGates: adapter.channelQuotaGates,
    modelQuotaGates: adapter.modelQuotaGates, failureNotes: adapter.failureNotes, channelHealth: adapter.channelHealth,
    accountLimits: adapter.accountLimits, accountLimitsAt: adapter.accountLimitsAt,
  }
  adapter.cooldowns = new Map()
  adapter.strikes = new Map()
  adapter.channelQuotaGates = new Map()
  adapter.modelQuotaGates = new Map()
  adapter.failureNotes = new Map()
  // 这条判据只看「本机门拒绝有没有污染候选状态」，必须与渠道余额/账号额度情报无关：
  // 真实 data/ 里 trae 可能余额为 0（health=0），那会让 isClean 判 false，把本条判据带偏。
  adapter.channelHealth = new Map()
  adapter.channelHealth.set('trae', 0)
  adapter.accountLimits = new Map()
  adapter.accountLimitsAt = Date.now()
  const gateMsg = 'HTTP 422（billion-context refused this request locally: the bili proxy did not come up (spawn failed or is still starting past the wait budget)）'
  const verdict = adapter.noteFailure('trae/deepseek-v4.1-flash', gateMsg)
  assert.equal(verdict.kind, 'local-gate')
  assert.equal(adapter.cooldowns.has('trae/deepseek-v4.1-flash'), false, '本机门拒绝不得冷却候选')
  assert.equal(adapter.channelQuotaGates.size, 0, '本机门拒绝不得封印渠道（它不是额度问题）')
  assert.equal(adapter.modelQuotaGates.size, 0, '本机门拒绝不得封印模型（它不是额度问题）')
  assert.equal(adapter.isClean('trae/deepseek-v4.1-flash'), true, '被本机门拒绝的候选仍应保持可用')
  const strikeBefore = adapter.strikes.get('trae/deepseek-v4.1-flash') ?? 0
  adapter.noteStrike('trae/deepseek-v4.1-flash', gateMsg)
  adapter.noteStrike('trae/deepseek-v4.1-flash', gateMsg)
  assert.equal(adapter.strikes.get('trae/deepseek-v4.1-flash') ?? 0, strikeBefore, '本机门拒绝不计连续失败')
  assert.equal(adapter.cooldowns.has('trae/deepseek-v4.1-flash'), false, '连续两次本机门拒绝也不得升级成 6 小时冷却')
  // 真正的上游额度失败仍然要惩罚（别把门类豁免写成万能豁免）
  adapter.noteFailure('lobsterai/deepseek-v4-flash', 'exceeded your current quota')
  assert.equal(adapter.cooldowns.has('lobsterai/deepseek-v4-flash'), true, '真额度失败仍必须冷却')
  assert.equal(adapter.modelQuotaGates.has('deepseek-v4-flash'), true, '真额度失败仍必须按模型封印')
  adapter.cooldowns = saved.cooldowns
  adapter.strikes = saved.strikes
  adapter.channelQuotaGates = saved.channelQuotaGates
  adapter.modelQuotaGates = saved.modelQuotaGates
  adapter.failureNotes = saved.failureNotes
  adapter.channelHealth = saved.channelHealth
  adapter.accountLimits = saved.accountLimits
  adapter.accountLimitsAt = saved.accountLimitsAt
  console.log('✓ 本机门豁免：local-gate/oversize 不冷却、不封印、不计 strike；真额度失败照罚')
}

/* ── 尝试预算：秒退的空尝试不能把真正能用的候选挡在门外 ───────────────── */

{
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-budget'
  const dead = ['fake:dead-x1', 'fake:dead-x2', 'fake:dead-x3', 'fake:dead-x4']
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟预算', manual: true, links: [...dead, 'fake:alive-x'] })
  const seen = []
  adapter.translateOnce = async function* (model) {
    seen.push(model)
    if (dead.includes(model)) return // 模型不存在：上游秒回空流，一字未出
    yield { type: 'text-delta', index: 0, text: '好' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const frames = []
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) frames.push(chunk)
  } finally {
    adapter.translateOnce = original
    adapter.curatedById.delete(comboId)
  }
  assert.ok(seen.includes('fake:alive-x'), `四条死 id 打头时，第五条好候选也必须被尝试（实际尝试：${seen.join(' → ')}）`)
  assert.equal(frames.at(-1)?.reason?.kind, 'stop', '最后应正常收尾')
  const texts = frames.filter(frame => frame.type === 'text-delta').map(frame => frame.text).join('')
  assert.ok(texts.includes('好'), '真正可用的候选必须能提交答案')
  console.log(`✓ 尝试预算：${dead.length} 条秒退空尝试后仍试到第 5 条（${seen.at(-1)}）`)
}

/* ── 思考流：边到边发，且换路时把思考块收干净 ─────────────────────────── */

{
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-reasoning'
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟思考', manual: true, links: ['fake:thinker', 'fake:writer'] })
  const seen = []
  adapter.translateOnce = async function* (model) {
    seen.push(model)
    if (model === 'fake:thinker') {
      yield { type: 'reasoning-delta', index: 0, text: '先想一下' }
      yield { type: 'reasoning-delta', index: 0, text: '…再想一下' }
      return // 只出思考、正文一个字没有就收流
    }
    yield { type: 'reasoning-delta', index: 0, text: '我也在想' }
    // 真实的 translateOnce 会在收流时补思考块的结束帧，这里照做
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '我也在想' } }
    yield { type: 'text-delta', index: 1, text: '答案在这' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: '答案在这' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const frames = []
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) frames.push(chunk)
  } finally {
    adapter.translateOnce = original
    adapter.curatedById.delete(comboId)
  }
  assert.ok(seen.includes('fake:writer'), '只出思考的候选要让位，换下一条继续')
  const reasoning = frames.filter(frame => frame.type === 'reasoning-delta').map(frame => frame.text).join('')
  assert.ok(reasoning.includes('先想一下'), '思考帧要实时发给会话，不能憋到正文才吐')
  const closed = frames.filter(frame => frame.type === 'block-end' && frame.block?.type === 'reasoning')
  assert.equal(closed.length, 2, '每个候选的思考块都要收干净（放弃的那条 + 换了条继续想的那条）')
  assert.ok(frames.some(frame => frame.type === 'text-delta' && frame.text.includes('答案在这')), '换路后仍要拿到正文')
  const indexes = frames.filter(frame => typeof frame.index === 'number').map(frame => frame.index)
  assert.equal(new Set(indexes).size, indexes.at(-1) + 1, '块序号必须连续，换路后不能复用上一条的序号')
  console.log('✓ 思考流：思考帧实时下发，换路时思考块收干净、块序号不复用')
}
/* ── 全链失败：一条都接不上时也不能把整轮打成「运行失败」 ───────────────── */

{
  const original = adapter.translateOnce
  const comboId = 'pool:smoke-exhausted'
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟耗尽', manual: true, links: ['fake:dead-a', 'fake:dead-b'] })
  const seen = []
  adapter.translateOnce = async function* (model) {
    seen.push(model)
    yield { type: 'text-delta', index: 0, text: '' }
    throw Object.assign(new Error('all upstreams are down'), { code: 'SERVER' })
  }
  const frames = []
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages: [] })) frames.push(chunk)
  } finally {
    adapter.translateOnce = original
  }
  const last = frames.at(-1)
  assert.equal(last?.type, 'finish', '全链失败也要以 finish 收尾')
  assert.equal(last?.reason?.kind, 'stop', `全链失败不能报运行失败（实际 ${JSON.stringify(last?.reason)}）`)
  assert.ok(seen.length >= 2, `应至少尝试完整条链（实际 ${seen.length} 次）`)
  const texts = frames.filter(frame => frame.type === 'text-delta').map(frame => frame.text).join('')
  assert.ok(texts.includes('免费渠道'), `应给出一句可读说明（实际：${texts}）`)
  console.log(`✓ 全链失败兜底：尝试 ${seen.length} 次后正常收尾（不再抛出候选链耗尽）`)
}

/* ── 本地门自愈：同一条本地 422 不许变成「请重发」，必须自己折叠后重试一轮 ──── */

{
  const http = await import('node:http')
  const saved = {
    endpoint: adapter.endpoint, apiKey: adapter.apiKey, proxy: adapter.proxy,
    lastFold: adapter.lastFold, foldCache: adapter.foldCache,
  }
  const streamBodies = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let payload = {}
      try { payload = JSON.parse(raw) } catch { /* 体不是 JSON 时按流式处理 */ }
      if (payload.stream !== true) {
        // 摘要请求：返回一份普通 completion
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: '摘要：早前讨论过渠道调度与折叠。' } }] }))
        return
      }
      streamBodies.push(raw)
      if (streamBodies.length === 1) {
        // 第一次：模拟 ACP 本机门拒绝（请求根本没离开本机）
        res.writeHead(422, { 'content-type': 'application/json', 'x-bili-gate': 'oversize-refusal-unattributed' })
        res.end(JSON.stringify({ error: { message: 'billion-context refused this request locally: oversized request refused locally instead of direct send — core text est ~4,195,100 tok exceeds the 1,000,000 tok window' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '好' } }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 1 } }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const comboId = 'pool:smoke-local-gate'
  adapter.endpoint = 'http://127.0.0.1:' + String(port)
  adapter.apiKey = 'smoke-key'
  adapter.proxy = { ...(adapter.proxy ?? {}), contextFold: true, autoCompact: true }
  adapter.foldCache = new Map()
  adapter.lastFold = null
  adapter.curatedById.set(comboId, { id: comboId, name: '冒烟本地门', manual: true, links: ['gate/a-model', 'gate/b-model'], contextWindow: 4000 })
  // 折叠预算按候选上报窗口算：给两条候选一个小窗口，5000 token 级的历史才会被判超窗
  adapter.curatedById.set('gate/a-model', { id: 'gate/a-model', name: 'A', contextWindow: 4000, maxOutput: 4096 })
  adapter.curatedById.set('gate/b-model', { id: 'gate/b-model', name: 'B', contextWindow: 4000, maxOutput: 4096 })
  const big = 'X'.repeat(20_000)
  const messages = [{ role: 'system', content: '你是助手' }]
  for (let i = 0; i < 8; i += 1) messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: big + ' #' + String(i) })
  messages.push({ role: 'user', content: '最新问题：继续' })
  const frames = []
  try {
    for await (const chunk of adapter.stream({ model: comboId, messages })) frames.push(chunk)
  } finally {
    server.close()
    adapter.endpoint = saved.endpoint
    adapter.apiKey = saved.apiKey
    adapter.proxy = saved.proxy
    adapter.lastFold = saved.lastFold
    adapter.foldCache = saved.foldCache
    adapter.curatedById.delete(comboId)
    adapter.curatedById.delete('gate/a-model')
    adapter.curatedById.delete('gate/b-model')
  }
  const texts = frames.filter(frame => frame.type === 'text-delta').map(frame => frame.text).join('')
  assert.ok(streamBodies.length >= 2, `本地门拒绝后必须自己重试（实际只有 ${streamBodies.length} 次真实请求）`)
  assert.ok(texts.includes('好'), `折叠后重试必须拿到正文（实际：${texts.slice(0, 80)}）`)
  assert.equal(frames.at(-1)?.reason?.kind, 'stop', '自愈后要正常收尾')
  assert.ok(!texts.includes('重发'), '绝不能要求用户重发')
  assert.ok(!texts.includes('没有接上'), '没有一条渠道真的被拒，不该报「渠道都没接上」')
  assert.ok(streamBodies[0].includes('【自动上下文折叠】'), '发送前就要把超窗历史折叠掉（不是撞墙后才折）')
  assert.ok(streamBodies.at(-1).length <= streamBodies[0].length, '重试前的二次折叠不能把请求反而撑大')
  assert.ok(streamBodies.every(raw => raw.includes('【自动上下文折叠】')), '每一次真实请求都必须带着折叠说明，而不是静默丢历史')
  console.log(`✓ 本地门自愈：422 本地拒绝 → 折叠 ${streamBodies.length} 次请求内自动重试成功，不要求用户重发`)
}

/* ── 目录塌陷：代理行丢失时不能把 free-proxy 自己当候选递归发回去 ───────── */

{
  const original = adapter.translateOnce
  const savedCurated = adapter.curatedById
  const savedLinks = adapter.lastProxyLinks
  const seen = []
  adapter.curatedById = new Map()
  adapter.lastProxyLinks = ['fake:known-a', 'fake:known-b']
  adapter.translateOnce = async function* (model, options, warnings, prefill = {}) {
    seen.push(model)
    const base = prefill.blockBase ?? 0
    yield { type: 'text-delta', index: base, text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  try {
    for await (const chunk of adapter.stream({ model: 'free-proxy', messages: [] })) void chunk
  } finally {
    adapter.curatedById = savedCurated
    adapter.lastProxyLinks = savedLinks
    adapter.translateOnce = original
  }
  assert.equal(seen[0], 'fake:known-a', `目录塌陷时应回退到最近已知代理链（实际 ${seen[0]}）`)
  assert.ok(!seen.includes('free-proxy'), '代理自身绝不能作为候选，否则会把模型名再发回服务端递归')
  console.log(`✓ 目录塌陷兜底：代理自身被剔除，回退到最近已知链 ${seen[0]}`)
}

// 控制面：模型清单必须只含整理项（这是「不罗列各工具内部选项」的关键断言）
const picker = await adapter.listModels('free-model-local')
assert.ok(picker.length > 0, '上榜不应为空')
for (const row of picker) {
  assert.ok(typeof row.id === 'string' && row.id !== '' && typeof row.name === 'string', 'picker 行必须带 id/name')
  assert.ok(Array.isArray(row.inputModalities), 'picker 行必须带 inputModalities')
}

/* ── 空链：目录还没同步好时不能把前台打成「运行失败」 ─────────────────── */

{
  const savedCurated = adapter.curatedById
  const savedLinks = adapter.lastProxyLinks
  const savedRefresh = adapter.refresh
  const frames = []
  adapter.curatedById = new Map()
  adapter.lastProxyLinks = []
  adapter.refresh = async () => {}
  try {
    for await (const chunk of adapter.stream({ model: 'free-proxy', messages: [] })) frames.push(chunk)
  } finally {
    adapter.curatedById = savedCurated
    adapter.lastProxyLinks = savedLinks
    adapter.refresh = savedRefresh
  }
  const text = frames.filter(f => f?.type === 'text-delta').map(f => f.text).join('')
  const finish = frames.find(f => f?.type === 'finish')
  assert.ok(text.includes('还在同步渠道目录'), `空链应给可读说明，实际：${text.slice(0, 80)}`)
  assert.equal(finish?.reason?.kind, 'stop', '空链也必须正常收尾，不能是 error')
  console.log('✓ 空链兜底：先现场补目录，仍为空时给可读说明并正常收尾')
}
console.log(`✓ 控制面清单：${picker.length} 条整理项，均为可上榜形态`)

/* ── 调度记忆投影：领路候选与连续失败计数要能从 status 读到 ─────────── */

{
  const statusValue = (await callRoute('status')).body.value
  assert.ok('lead' in (statusValue.scheduler ?? {}), 'status.scheduler 要暴露领路候选')
  assert.ok('strikes' in (statusValue.scheduler ?? {}), 'status.scheduler 要暴露连续失败计数')
  console.log(`✓ 调度记忆投影：领路 ${statusValue.scheduler.lead ?? '（无）'}、连续失败 ${statusValue.scheduler.strikes}`)
}

/* ── G1：上报窗口必须跟「运行时真实候选序」走，status 如实说 ───────────────── */

{
  const local = new FreeModelLocalAdapter({ logger: { warn() {}, info() {}, debug() {} }, channels: {} })
  // 两条候选窗口大小不同：用来证明上报的是「运行时排第一条的那条」而不是配置序第一条
  local.rawById.set('fake:big', { id: 'fake:big', contextWindow: 1_000_000, maxOutput: 4096 })
  local.rawById.set('fake:small', { id: 'fake:small', contextWindow: 65_536, maxOutput: 4096 })
  local.proxy = { contextWindowMode: 'head', compactHeadCandidates: 1, maxChain: 12 }
  local.curatedById.set('free-proxy', {
    id: 'free-proxy',
    name: '总代理',
    contextWindow: 131_072,
    links: ['fake:big', 'fake:small'],
    chain: [{ channel: '总代理', models: ['fake:big', 'fake:small'] }],
    proxy: true,
  })
  local.lastProxyLinks = ['fake:big', 'fake:small']

  // ① 配置序（大窗口在前）→ head 只看链首 1 条 → 1M
  local.updateProxyWindow(['fake:big', 'fake:small'], { source: 'init' })
  assert.equal(local.curatedById.get('free-proxy').contextWindow, 1_000_000, '配置序链首的窗口就是上报窗口')
  assert.deepEqual(local.curatedById.get('free-proxy').links, ['fake:big', 'fake:small'], '重算窗口不得改写配置序 links')

  // ② 运行时这一轮实际先试 small（big 被限流挤下去）→ 上报窗口必须跟着变小
  local.updateProxyWindow(['fake:small', 'fake:big'], { source: 'run' })
  assert.equal(local.curatedById.get('free-proxy').contextWindow, 65_536, '上报窗口必须跟运行时候选序走（换了模型就得换分母）')
  assert.deepEqual(local.curatedById.get('free-proxy').links, ['fake:big', 'fake:small'], '重算窗口不得改写 links（links 是链解析的来源）')

  // ③ 还没有运行时序 → 不能用 fallback 覆盖已有的窗口
  local.updateProxyWindow(undefined, { source: 'none' })
  assert.equal(local.curatedById.get('free-proxy').contextWindow, 65_536, '没有运行时序时不得把窗口重算成 fallback')
  console.log('✓ G1 窗口真值：上报窗口跟运行时候选序走，配置序 links 不被改写')
}

/* ── G2：折叠水位必须与上报窗口同口径（lead 档不许再按「链首几条最小值」压 7 倍） ── */

{
  const local = new FreeModelLocalAdapter({ logger: { warn() {}, info() {}, debug() {} }, channels: {} })
  local.rawById.set('fake:big', { id: 'fake:big', contextWindow: 1_000_000, maxOutput: 4096 })
  local.rawById.set('fake:small', { id: 'fake:small', contextWindow: 131_072, maxOutput: 4096 })
  local.rawById.set('fake:mid', { id: 'fake:mid', contextWindow: 200_000, maxOutput: 4096 })
  local.curatedById.set('free-proxy', { id: 'free-proxy', name: '总代理', contextWindow: 131_072, links: ['fake:big'], proxy: true })
  const chain = ['fake:big', 'fake:small', 'fake:mid']

  // ① head 档：与旧实现完全一致 —— 只认链首几条里最小的那个（big 1M、small 131k → 131k）
  local.proxy = { contextWindowMode: 'head', compactHeadCandidates: 2, maxChain: 12 }
  const head = local.contextFoldBudget(chain)
  assert.equal(head.window, 131_072, 'head 档仍取链首 headCandidates 条里最小的窗口')
  assert.equal(head.wall, 131_072, 'head 档的硬墙跟着窗口走')
  assert.equal(head.budget, Math.floor(131_072 * 0.9), 'head 档常规预算 = 硬墙 × 0.9')

  // ② lead 档：分母必须换成领路候选的窗口（1M），而不是被链上 131k 的候选拖下去
  local.proxy = { contextWindowMode: 'lead', maxChain: 12 }
  local.leadLink = 'fake:big'
  const lead = local.contextFoldBudget(chain)
  assert.equal(lead.window, 1_000_000, 'lead 档的折叠分母必须是领路候选的窗口')
  assert.equal(lead.wall, 900_000, 'lead 档仍受本机门硬墙（900k）约束')
  assert.equal(lead.budget, Math.floor(900_000 * 0.9), 'lead 档常规预算 = min(窗口, 硬墙) × 0.9')
  assert.equal(lead.mode, 'lead', '折叠预算要如实回报自己用的档位')

  // ③ 领路落在小窗口候选上 → 分母跟着变小（不能拿 1M 假装装得下）
  local.leadLink = 'fake:small'
  assert.equal(local.contextFoldBudget(chain).window, 131_072, '领路换到小窗口候选，折叠分母必须跟着换')

  // ④ 恢复轮 / 手动压缩的激进比例仍然生效，且被夹在 0.1–0.9
  local.leadLink = 'fake:big'
  assert.equal(local.contextFoldBudget(chain, { aggressive: true }).budget, Math.floor(900_000 * 0.45), '恢复轮默认压到硬墙的 45%')
  assert.equal(local.contextFoldBudget(chain, { aggressive: true, ratio: 0.2 }).budget, Math.floor(900_000 * 0.2), '手动压缩要尊重指定比例')
  assert.equal(local.contextFoldBudget(chain, { aggressive: true, ratio: 5 }).budget, Math.floor(900_000 * 0.9), '比例上限夹在 0.9')
  assert.equal(local.contextFoldBudget(chain, { aggressive: true, ratio: 0.001 }).budget, Math.floor(900_000 * 0.1), '比例下限夹在 0.1')
  // 地板只有在小窗口下才真的咬住：131k 窗口 × 10% = 13.1k < 24k → 抬到 24k
  local.leadLink = 'fake:small'
  assert.equal(local.contextFoldBudget(chain, { aggressive: true, ratio: 0.1 }).budget, 24_000, '预算有 24k 地板，不会把请求压成空壳')
  local.leadLink = 'fake:big'

  // ⑤ 整条链都没声明窗口 → 用当前上报窗口兜底，绝不给 0（0 会让水位永远算 0%）
  local.rawById.clear()
  assert.equal(local.contextFoldBudget(chain).window, 131_072, '链上窗口全未知时用上报窗口兜底')
  console.log('✓ G2 折叠水位：head 档不变、lead 档跟领路、激进比例仍夹 0.1–0.9 且有 24k 地板')
}

{
  const statusValue = (await callRoute('status')).body.value
  const compact = statusValue.compact ?? {}
  assert.equal(typeof compact.reportedWindowStale, 'boolean', 'status.compact 要如实标出上报窗口是否过期')
  assert.ok(Number(compact.reportedWindowAt) > 0, 'status.compact 要回报上报窗口的最后重算时刻')
  assert.ok('activeCandidateId' in compact, 'status.compact 要暴露本轮实际用的候选')
  assert.ok('activeWindow' in compact, 'status.compact 要暴露本轮实际窗口')
  const candidates = compact.candidates ?? {}
  assert.equal(typeof candidates.total, 'number', '候选表要给总数')
  assert.ok(Array.isArray(candidates.rows), '候选表要给行')
  assert.ok(candidates.source === 'runtime' || candidates.source === 'configured', '候选表要说清摆的是运行时序还是配置序')
  assert.equal(typeof candidates.promptKnown, 'boolean', '候选表要标出本轮 prompt 是否已知')
  for (const row of candidates.rows) {
    assert.equal(typeof row.order, 'number', '候选行要有运行时序 order')
    assert.equal(typeof row.windowKnown, 'boolean', '候选行要标出窗口是否已知')
    assert.equal(typeof row.fitsKnown, 'boolean', '候选行要标出能不能比')
    if (row.fitsKnown === false) {
      assert.equal(row.fits, null, '比不了的时候 fits 必须是 null，不能拿 false 冒充「装不下」')
    } else {
      assert.equal(typeof row.fits, 'boolean', '比得了的时候 fits 必须是布尔')
    }
  }
  console.log(`✓ G1 status 投影：候选 ${candidates.total} 条、本轮 ${compact.activeCandidateId || '（无）'}、窗口 ${compact.activeWindow ?? '（未知）'}、过期标记 ${compact.reportedWindowStale}`)
}
/* ── 调度记忆落盘：冷却 / 连续失败 / 领路要能跨重启 ─────────────────── */

{
  const memoryPath = path.join(dataDir, 'scheduler-memory.json')
  const probeId = 'smoke/memory-probe'
  adapter.cooldowns.set(probeId, Date.now() + 30 * 60_000)
  adapter.failureNotes.set(probeId, { kind: 'quota', label: '额度用尽', message: 'probe', at: Date.now(), cooldownMs: 30 * 60_000 })
  adapter.strikes.set(probeId, 2)
  adapter.channelQuotaGates.set('smokegate', Date.now() + 40 * 60_000)
  adapter.modelQuotaGates.set('smoke-model', Date.now() + 40 * 60_000)
  adapter.leadLink = 'smoke/memory-lead'
  adapter.leadFailures = 1
  // 先删掉旧文件：落盘有 1.5 秒防抖，直接读会读到上一轮留下的内容
  try { fs.unlinkSync(memoryPath) } catch { /* 首次运行本来就没有 */ }
  adapter.touch()
  const memoryDeadline = Date.now() + 6000
  while (!fs.existsSync(memoryPath) && Date.now() < memoryDeadline) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(fs.existsSync(memoryPath), '调度记忆必须落盘到 data/scheduler-memory.json')
  const memory = JSON.parse(fs.readFileSync(memoryPath, 'utf8'))
  assert.ok(Number(memory.cooldowns?.[probeId]) > Date.now(), '未过期的冷却要写进记忆')
  assert.equal(memory.strikes?.[probeId], 2, '连续失败计分要写进记忆')
  assert.equal(memory.leadLink, 'smoke/memory-lead', '领路候选要写进记忆')
  assert.equal(memory.failureNotes?.[probeId]?.label, '额度用尽', '失败原因要写进记忆')
  assert.ok(Number(memory.channelQuotaGates?.smokegate) > Date.now(), '渠道级额度封印也要写进记忆（重启后不该再去撞同一渠道）')
  assert.ok(Number(memory.modelQuotaGates?.['smoke-model']) > Date.now(), '模型级额度封印也要写进记忆（重启后不该再去撞同一个模型）')
  // 折叠账本 / 最近一次手动压缩记的是「已经发生过的事实」：全局刷新会重启本插件，
  // 不落盘就等于把刚做完的证据清零，用户会以为「立即压缩」根本没生效。
  adapter.foldStats = { folds: 7, forced: 5, opportunistic: 2, savedTokens: 123456, lastLevel: 'ok', lastRatio: 0.31, lastReason: 'below-watermark' }
  adapter.manualFold = { at: 1794467398740, before: 2284334, after: 98195, note: '已折叠 2679 条历史：2284334 → 98195 token（摘要），下一轮请求生效' }
  adapter.touch()
  const ledgerDeadline = Date.now() + 6000
  while (Date.now() < ledgerDeadline) {
    const probe = JSON.parse(fs.readFileSync(memoryPath, 'utf8'))
    if (Number(probe.foldStats?.folds) === 7) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const ledgerMemory = JSON.parse(fs.readFileSync(memoryPath, 'utf8'))
  assert.equal(ledgerMemory.foldStats?.folds, 7, '折叠账本要落盘（否则一次全局刷新就把证据清零）')
  assert.equal(ledgerMemory.foldStats?.savedTokens, 123456, '省下的 token 总数也要落盘')
  assert.equal(ledgerMemory.manualFold?.after, 98195, '最近一次手动压缩的账目要落盘')
  assert.ok(ledgerMemory.manualFold?.note.includes('2284334'), '手动压缩的说明要原样落盘')
  // 读回路径：新实例 restore 时应把这些事实装回去（这里直接验证投影，不必真重启）
  const ledgerStatus = (await callRoute('status')).body.value
  assert.equal(ledgerStatus.compact.manual.after, 98195, 'status.compact.manual 要如实投影落盘的账目')
  assert.equal(ledgerStatus.compact.folds.savedTokens, 123456, 'status.compact.folds 要如实投影落盘的账本')

  // 重启等价物：把磁盘那份额度读回去，已知坏掉的候选仍应处于冷却
  const restored = new Map()
  for (const [link, until] of Object.entries(memory.cooldowns ?? {})) {
    if (Number(until) > Date.now()) restored.set(link, Number(until))
  }
  assert.ok(restored.has(probeId), '重启后已知坏掉的候选仍要按记忆冷却')

  // 清空本地冷却：内存与落盘一起清，避免重启后又被旧记忆压住
  await callRoute('scheduling.clearCooldowns')
  await new Promise(resolve => setTimeout(resolve, 1800))
  const afterClear = JSON.parse(fs.readFileSync(memoryPath, 'utf8'))
  assert.equal(Object.keys(afterClear.cooldowns ?? {}).length, 0, '清空冷却后记忆里不该再有未过期冷却')
  assert.equal(afterClear.leadLink, '', '清空冷却时领路也要一起清')
  assert.equal(Object.keys(afterClear.channelQuotaGates ?? {}).length, 0, '清空冷却时渠道额度封印也要一起清')
  assert.equal(Object.keys(afterClear.modelQuotaGates ?? {}).length, 0, '清空冷却时模型额度封印也要一起清')
  console.log('✓ 调度记忆：冷却 / 连续失败 / 领路落盘到 scheduler-memory.json，清空冷却时同步清盘')
}
/* ── 提前压缩：agent/pre-step 钩子真的会去压（stub 掉 meter / compaction） ─── */

{
  assert.equal(typeof listeners.get('agent/pre-step'), 'function', 'apply 必须挂上 agent/pre-step 钩子')

  // 伪造一个「走本适配器、上下文已到水位」的会话：surface 4 条节点、70 万 token
  const fakeSeqs = [101, 102, 103, 104]
  const fakeSession = {
    requestHeader() { return { config: { provider: 'free-model-local', model: 'free-proxy' } } },
    surface: { nodes: fakeSeqs, replaceGeneration: 1 },
    eventAt(seq) { return { seq, type: 'user/message', data: {} } },
  }
  const fakeAgent = { id: 'smoke-agent', session: fakeSession }
  let measured = 0
  const compactCalls = []
  services.set('tokenMeter', {
    measure() {
      measured += 1
      return {
        totalTokens: 700_000,
        surfaceTokens: 700_000,
        nodes: fakeSeqs.map((seq, index) => ({ seq, tokens: index === 0 ? 400_000 : 100_000 })),
      }
    },
  })
  services.set('compaction', {
    async compactRegion(start, end) { compactCalls.push({ start, end }) },
  })

  // 让总代理上报窗口足够小，水位才容易到（真实场景里由 resolveProxyWindow 决定）
  const before = adapter.curatedById.get('free-proxy')
  adapter.curatedById.set('free-proxy', { ...(before ?? {}), id: 'free-proxy', contextWindow: 1_000_000 })

  const step = listeners.get('agent/pre-step')

  // ① 压缩自身抛错：只记日志、不抛出、也不占用冷却额度
  services.set('compaction', { async compactRegion() { throw new Error('summarize failed') } })
  await step({ agent: fakeAgent, signal: new AbortController().signal }, () => undefined)
  assert.ok(logs.some(line => line.includes('提前压缩失败')), '压缩失败必须只记日志、不抛出')
  assert.equal(measured, 1, '到水位应测量一次上下文')

  // ② 正常压缩：真的调用 compactRegion，区间从首条开始、尾部之前结束
  services.set('compaction', { async compactRegion(start, end) { compactCalls.push({ start, end }) } })
  await step({ agent: fakeAgent, signal: new AbortController().signal }, () => undefined)
  assert.equal(compactCalls.length, 1, '到水位应真的调用一次 compactRegion')
  assert.ok(compactCalls[0].start === 101 && compactCalls[0].end < 104, '压缩区间必须从首条开始、且在尾部之前结束')

  // ③ 紧接着再来一步：90 秒冷却期内不该重复压（同一段历史不重复摘要）
  await step({ agent: fakeAgent, signal: new AbortController().signal }, () => undefined)
  assert.equal(compactCalls.length, 1, '冷却期内不得重复压缩')

  // ④ 别的 provider 的会话完全不碰
  const foreign = { id: 'x', session: { requestHeader: () => ({ config: { provider: 'deepseek-account' } }), surface: { nodes: [] }, eventAt: () => undefined } }
  const measuredBefore = measured
  await step({ agent: foreign, signal: new AbortController().signal }, () => undefined)
  assert.equal(measured, measuredBefore, '非本适配器的会话不测量、不压缩')

  // ⑤ 窗口报得很大、水位以下的场景不压
  adapter.curatedById.set('free-proxy', { ...(adapter.curatedById.get('free-proxy') ?? {}), contextWindow: 4_000_000 })
  await step({ agent: fakeAgent, signal: new AbortController().signal }, () => undefined)
  assert.equal(compactCalls.length, 1, '水位以下不得压缩')

  // ⑥ ACP（billion-context）接管压缩时，本插件必须让路：一次都不许压；
  //    但**必须仍然量体** —— ACP 只在自己 llm/stream 归属成功时压，归属失败时请求走
  //    DIRECT、无人压缩，上下文就会涨到 ACP 自己的 1M 本地门（4.19M 会话的成因）。
  adapter.curatedById.set('free-proxy', { ...(adapter.curatedById.get('free-proxy') ?? {}), contextWindow: 700_000 })
  services.set('biliBasicCompactionPolicy', Object.freeze({ owner: 'billion-context' }))
  const measuredWithAcp = measured
  await step({ agent: fakeAgent, signal: new AbortController().signal }, () => undefined)
  assert.equal(compactCalls.length, 1, 'ACP 接管时本插件不得再压一次（两套压缩会互相拆台）')
  assert.ok(measured > measuredWithAcp, 'ACP 在场时仍要量体，否则代理掉线/超窗时没人预警')
  const withAcp = (await callRoute('status')).body.value
  assert.equal(withAcp.compact?.services?.route, 'acp', 'ACP 在场时要如实回报压缩归属 acp')
  assert.equal(withAcp.compact?.owner, 'billion-context')
  assert.equal(withAcp.compact?.services?.gate, true, 'biliBasicCompactionPolicy 在场要标记 gate')
  assert.equal(withAcp.compact?.lastReason, 'acp-gate-90', '70 万 / 70 万硬墙 = 100% 水位，必须记 acp-gate-90')
  assert.equal(withAcp.compact?.policy?.level, 'forced', 'ACP 在场时也要按 90% 水位报 forced')
  assert.ok(withAcp.compact?.policy?.ratio >= 0.9, 'policy.ratio 要报出真实水位')
  services.delete('biliBasicCompactionPolicy')
  // 还原现场，别影响后面的用例
  if (before === undefined) adapter.curatedById.delete('free-proxy')
  else adapter.curatedById.set('free-proxy', before)
  services.delete('tokenMeter')
  services.delete('compaction')
  console.log('✓ 提前压缩：到水位真的压、冷却期不重复、非本适配器不碰、失败不打断、ACP 接管时让路')
}


/* ── 主动压缩：手动折叠绕过水位 + /compact 命令 + compact.now 数据面 ────────── */

{
  // ① 手动折叠必须绕过 70%/90% 水位：用户在设置页点「立即压缩」时，历史往往还没到水位，
  //    但免费池里下一轮可能落到 32k 的候选上，所以要能立刻压。
  const local = new FreeModelLocalAdapter({ logger: { warn() {}, info() {}, debug() {} }, channels: {} })
  local.curatedById.set('free-proxy', { id: 'free-proxy', contextWindow: 200_000 })
  let summaries = 0
  local.foldSummary = async () => { summaries += 1; return '手动摘要：' + summaries }
  // 4 万字符 ≈ 1.14 万 token：6 段 ≈ 8 万 token，对 20 万窗口是 40%（远低于 70% 水位），
  // 但已经超过手动目标的 45%（9 万）—— 正好是「自动不动、手动该压」的场景。
  const body = (tag) => ({ role: 'user', content: tag + '：' + 'y'.repeat(40_000) })
  const history = [
    { role: 'system', content: '你是助手' },
    body('a1'), { role: 'assistant', content: 'r1' },
    body('a2'), { role: 'assistant', content: 'r2' },
    body('a3'), { role: 'assistant', content: 'r3' },
    body('a4'), { role: 'assistant', content: 'r4' },
    body('a5'), { role: 'assistant', content: 'r5' },
    { role: 'user', content: '最新问题' },
  ]
  const dry = await local.prepareRequest({ model: 'free-proxy', messages: history }, ['free-proxy'])
  assert.equal(dry.fold.triggered, false, '水位以下自动折叠不动历史')
  const manual = await local.prepareRequest({ model: 'free-proxy', messages: history }, ['free-proxy'], { manual: true, ratio: 0.45 })
  assert.equal(manual.fold.triggered, true, '手动折叠必须绕过水位')
  assert.equal(manual.fold.level, 'forced', '手动折叠按 forced 记账')
  assert.equal(manual.fold.policyReason, 'manual', '手动折叠要有独立的 reason，不能冒充水位触发')
  assert.ok(manual.fold.after < manual.fold.before, '手动折叠后必须真的变小')
  assert.equal(summaries, 1, '手动折叠要真的调用一次摘要')
  assert.ok(String(local.manualFold.note).includes('已折叠'), '手动折叠成功后要记账，供设置页回显')
  assert.equal(local.foldStats.forced, 1, '手动折叠要进账本')

  // ② 手动折叠失败必须如实说，不许虚报「已压」
  local.foldSummary = async () => ''
  const short = [{ role: 'system', content: 's' }, body('b1'), body('b2')]
  const tooShort = await local.prepareRequest({ model: 'free-proxy', messages: short }, ['free-proxy'], { manual: true, ratio: 0.45 })
  assert.equal(tooShort.fold.triggered, false)
  assert.ok(String(local.manualFold.note).includes('没有可折叠的中段'), '消息太少时要说清原因，不能假装压过')
  console.log('✓ 手动折叠：绕过水位真压、失败如实回显、记账进 foldStats')
}

/* 造一个假的会话：surface 连续、工具对平衡、体量远超目标 —— 用来验证"当场压"真的写 log。
   真实 session.append 会做 surfaceOp 校验并原子发布，这里只需记录调用顺序与参数。 */
const makeFakeSession = ({ nodes = 20, tokensPerNode = 10_000, systemHead = false } = {}) => {
  const log = []
  const events = new Map()
  const surfaceNodes = []
  for (let index = 0; index < nodes; index += 1) {
    const seq = index
    surfaceNodes.push(seq)
    const type = systemHead && index === 0 ? 'system/message' : (index % 2 === 0 ? 'user/message' : 'assistant/message')
    const message = { id: 'm' + index, role: index % 2 === 0 ? 'user' : 'assistant', source: { kind: index % 2 === 0 ? 'cli' : 'model', provider: 'x', model: 'y' }, content: [{ type: 'text', text: 'n' + index }] }
    // 与真实事件同形：user/message 的 data 就是 message，其余包在 data.message 里
    events.set(seq, { type, seq, data: type === 'user/message' ? message : { message } })
  }
  const session = {
    get seq() { return surfaceNodes.length + log.length },
    surface: { nodes: surfaceNodes, replaceGeneration: 0 },
    eventAt: seq => events.get(seq),
    // 内核 deriveEventMessage：user/message 的 data 本身就是 message，其余取 data.message
    deriveEventMessage: event => event?.type === 'user/message' ? (event.data ?? null) : (event?.data?.message ?? null),
    requestHeader: () => ({ config: { provider: 'free-model-local', model: 'free-proxy' } }),
    append(type, data, opts) {
      // 复刻内核在 append 上的两条硬校验，免得假会话比真会话宽容：
      // ① user/message 的 data 必须是带 id/role/source/content 的完整 message（session lib:1195）
      // ② 非 surface 事件（compaction/*）不许带 surfaceOp / sourceEventSeqs（session lib:298）
      if (type === 'user/message') {
        if (typeof data?.id !== 'string' || data.id === '') throw new Error('session event "user/message" lacks an identified message')
        if (data?.role !== 'user') throw new Error('session event "user/message" message must have role "user"')
        if (typeof data?.source?.kind !== 'string' || data.source.kind === '') throw new Error('session event "user/message" message has invalid source')
        if (!Array.isArray(data?.content)) throw new Error('session event "user/message" message has invalid content')
      }
      if (type !== 'user/message' && (opts?.surfaceOp !== undefined || opts?.sourceEventSeqs !== undefined)) {
        throw new Error('session event "' + type + '" is not surface-eligible and cannot carry surfaceOp')
      }
      const event = { type, seq: this.seq, data, opts }
      log.push(event)
      return event
    },
    log,
  }
  return { session, nodeTokens: surfaceNodes.map(() => tokensPerNode) }
}

{
  // ③ /compact 命令：ACP 把这个 profile 的官方命令整行禁用了，改由本插件提供同名命令。
  //    拿到 agent 时必须**当场**压（不再排队）；拿不到会话（例如宿主没传 agent）才退回排队。
  assert.equal(commandRegistrations.length, 1, 'apply 必须注册且只注册一个命令')
  assert.equal(commandRegistrations[0].name, 'compact', '命令名必须是 compact')
  const handler = commandRegistrations[0].handler
  adapter.forceFoldOnce = null

  const originalFoldSummary = adapter.foldSummary
  const { session: fakeSession, nodeTokens } = makeFakeSession({ nodes: 20, tokensPerNode: 10_000 })
  const fakeAgent = { session: fakeSession }
  services.set('agents', { currentInitiator: () => fakeAgent })
  services.set('tokenMeter', { measure: () => ({ totalTokens: 200_000, nodes: nodeTokens.map((tokens, index) => ({ seq: index, tokens })) }) })
  adapter.foldSummary = async () => '当场摘要：任务目标与结论'
  try {
    const foldsBefore = adapter.foldStats.folds
    const live = await handler({ rawInput: '', agent: fakeAgent, signal: new AbortController().signal })
    assert.equal(live.kind, 'success', '/compact 拿到 agent 时必须成功')
    assert.ok(live.text.includes('已当场压缩'), '/compact 必须明说这是当场压，不是排队：' + live.text)
    assert.ok(!live.text.includes('下一次请求发出前'), '/compact 不能再说"等下一次请求"：' + live.text)
    assert.equal(adapter.forceFoldOnce, null, '当场压成功后不得再留排队标记（否则下一轮会重复压）')
    assert.equal(adapter.foldStats.folds, foldsBefore + 1, '当场压必须真的进账本')
    // 落盘顺序必须是原生压缩事务的四连，且 replace 覆盖选中范围
    assert.deepEqual(fakeSession.log.map(entry => entry.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'], '必须按原生事务四连写 log')
    const checkpoint = fakeSession.log[2]
    assert.equal(checkpoint.opts?.surfaceOp?.op, 'replace', 'checkpoint 必须是 surface replace')
    assert.equal(typeof checkpoint.opts.surfaceOp.startSeq, 'number')
    // 内核会拒绝没有身份的 message；checkpoint 必须自带 id 与 compact-checkpoint 来源
    assert.equal(typeof checkpoint.data?.id, 'string', 'checkpoint 必须带 message id')
    assert.ok(checkpoint.data.id.length > 0, 'checkpoint id 不能是空串')
    assert.equal(checkpoint.data?.source?.kind, 'compact-checkpoint', 'checkpoint 来源必须是内核同款 compact-checkpoint 标记')
    assert.ok(Array.isArray(checkpoint.opts.sourceEventSeqs) && checkpoint.opts.sourceEventSeqs.length > 2, '替换必须声明覆盖的全部 shadowed seq')
    // user/message 的 data 本身即一条完整 message：内核 assertMessageEventShape（session lib:1195）
    // 要求非空 id + role + source.kind，缺了它 append 当场抛错、resume 时整条会话都载不进来。
    assert.equal(typeof checkpoint.data.id, 'string')
    assert.ok(checkpoint.data.id.length > 0, 'checkpoint 必须带非空消息 id')
    assert.equal(checkpoint.data.role, 'user')
    assert.equal(checkpoint.data.source?.kind, 'compact-checkpoint', 'source 必须是内核同款 compact-checkpoint（ACP 靠它识别检查点）')
    assert.ok(String(checkpoint.data.source?.compactionId ?? '').length > 0, 'source 要带 compactionId 与事务关联')
    assert.ok(Array.isArray(checkpoint.data.content), 'content 必须是数组')
    assert.ok(String(checkpoint.data.content[0].text).includes('<compacted-summary>'), 'checkpoint 必须带 ACP 认得的标签')
    assert.ok(String(checkpoint.data.content[0].text).startsWith('This is an automatically generated checkpoint'), '必须逐字复用内核 PREAMBLE')
    assert.ok(String(adapter.manualFold?.note ?? '').includes('已当场折叠'), '设置页回显要有真实账目')

    // 拿不到会话时退回排队：这是内核语义（open turn 不能往 log 插替换），必须如实说，不假装压过
    adapter.forceFoldOnce = null
    const fallback = await handler({ rawInput: '', signal: new AbortController().signal })
    assert.equal(fallback.kind, 'success')
    assert.ok(fallback.text.includes('下一次请求发出前'), '拿不到会话时要明说改排队：' + fallback.text)
    assert.equal(adapter.forceFoldOnce?.ratio, 0.45, '默认压到 45%')
    await handler({ rawInput: '30', signal: new AbortController().signal })
    assert.equal(adapter.forceFoldOnce?.ratio, 0.3, '允许按百分比指定')
    await handler({ rawInput: '0.6', signal: new AbortController().signal })
    assert.equal(adapter.forceFoldOnce?.ratio, 0.6, '允许按小数指定')
    await handler({ rawInput: '99', signal: new AbortController().signal })
    assert.equal(adapter.forceFoldOnce?.ratio, 0.9, '目标必须夹在 0.9 以内，不能压过硬墙')
    await handler({ rawInput: '0', signal: new AbortController().signal })
    assert.equal(adapter.forceFoldOnce?.ratio, 0.1, '写成 0 也要夹到最狠的 0.1，不能当成“没写目标”')
    assert.equal(adapter.forceFoldOnce?.source, 'command', '要能区分命令与按钮的来源')
  } finally {
    adapter.foldSummary = originalFoldSummary
    adapter.forceFoldOnce = null
    services.delete('agents')
    services.delete('tokenMeter')
  }
  console.log('✓ /compact 命令：拿到会话当场压（写原生事务四连、留账本）、拿不到会话如实排队、目标夹在 0.1–0.9')
}

{
  // ④ 数据面 compact.now：设置页按钮走这条。有当前会话 ⇒ 当场压并回账目；没有会话 ⇒ 如实排队。
  const before = adapter.curatedById.get('free-proxy')
  adapter.curatedById.set('free-proxy', { id: 'free-proxy', contextWindow: 200_000 })
  const originalFoldSummary = adapter.foldSummary
  const { session: fakeSession, nodeTokens } = makeFakeSession({ nodes: 20, tokensPerNode: 10_000 })
  const fakeAgent = { session: fakeSession }
  services.set('agents', { currentInitiator: () => fakeAgent })
  services.set('tokenMeter', { measure: () => ({ totalTokens: 200_000, nodes: nodeTokens.map((tokens, index) => ({ seq: index, tokens })) }) })
  adapter.foldSummary = async () => '数据面摘要'
  try {
    adapter.forceFoldOnce = null
    const now = await callRoute('compact.now', { ratio: 5, source: 'settings' })
    assert.equal(now.status, 200, 'compact.now 必须 200')
    assert.equal(now.body.ok, true, `compact.now 失败：${JSON.stringify(now.body)}`)
    assert.equal(now.body.value.executed, true, '有会话时必须当场执行：' + JSON.stringify(now.body.value).slice(0, 300))
    assert.equal(now.body.value.queued, false, '当场执行过就不能再报排队')
    assert.equal(now.body.value.ratio, 0.9, '超范围目标要夹到 0.9')
    assert.equal(now.body.value.owner, 'dsh', '没有 ACP 时归属 dsh')
    assert.ok(Number(now.body.value.droppedTokens) > 0, '当场压必须回报真实省下的 token')
    assert.ok(String(now.body.value.note).includes('已当场压缩'), 'note 要明说已当场压：' + now.body.value.note)
    assert.equal(adapter.forceFoldOnce, null, '当场压成功后不得留排队标记')
    assert.equal(fakeSession.log.length, 4, '当场压必须真的写满事务四连')

    // 设置页数据面没有 initiator 边界（真实情况：currentInitiator() 返回 undefined）。
    // 必须靠最近一次真实请求的 sessionId 反查活着的 agent —— 否则按钮永远只会「排队」。
    services.set('agents', {
      currentInitiator: () => undefined,
      get: id => (id === 'sess-live' ? fakeAgent : undefined),
      list: () => [fakeAgent],
    })
    adapter.lastSessionId = 'sess-live'
    const { session: secondSession, nodeTokens: secondTokens } = makeFakeSession({ nodes: 20, tokensPerNode: 10_000 })
    fakeAgent.session = secondSession
    services.set('tokenMeter', { measure: () => ({ totalTokens: 200_000, nodes: secondTokens.map((tokens, index) => ({ seq: index, tokens })) }) })
    adapter.forceFoldOnce = null
    const viaSession = await callRoute('compact.now', { ratio: 0.45, source: 'settings' })
    assert.equal(viaSession.body.value.executed, true, '没有 initiator 时必须按 sessionId 反查到会话并当场压：' + JSON.stringify(viaSession.body.value).slice(0, 300))
    assert.equal(viaSession.body.value.queued, false, '反查到会话就不该再排队')
    assert.equal(secondSession.log.length, 4, '反查路径同样要写满事务四连')
    assert.equal(adapter.forceFoldOnce, null, '反查路径成功后不得留排队标记')
    adapter.lastSessionId = ''
    fakeAgent.session = fakeSession

    // 拿不到会话（宿主既没有 initiator，也没有可反查的 sessionId）：退回排队，但归属与说明仍要如实
    services.delete('agents')
    const noAgent = await callRoute('compact.now', { ratio: 0.45, source: 'settings' })
    assert.equal(noAgent.body.value.executed, false)
    assert.equal(noAgent.body.value.queued, true, '拿不到会话要退回排队：' + JSON.stringify(noAgent.body.value).slice(0, 300))
    assert.equal(adapter.forceFoldOnce?.source, 'settings', '数据面排队要标记来源')
    assert.equal(adapter.forceFoldOnce?.ratio, 0.45)

    services.set('biliBasicCompactionPolicy', Object.freeze({ owner: 'billion-context' }))
    const underAcp = await callRoute('compact.now', { ratio: 0.3 })
    assert.equal(underAcp.body.value.owner, 'billion-context', 'ACP 在场时要如实回报归属')
    assert.ok(underAcp.body.value.note.includes('ACP'), 'ACP 在场时要说明这是插件能压的那一层')
    services.delete('biliBasicCompactionPolicy')
  } finally {
    adapter.foldSummary = originalFoldSummary
    adapter.forceFoldOnce = null
    adapter.lastSessionId = ''
    services.delete('agents')
    services.delete('tokenMeter')
    if (before === undefined) adapter.curatedById.delete('free-proxy')
    else adapter.curatedById.set('free-proxy', before)
  }
  console.log('✓ compact.now 数据面：有会话当场压（回真实账目）、无会话如实排队、夹取目标、归属如实')
}

/* ── 卸载：disposers 必须回收服务（本地模式应关掉 HTTP 假接口） ─────── */

for (const { dispose } of [...disposers].reverse()) await Promise.resolve(dispose?.())
await new Promise(resolve => setTimeout(resolve, 600))
let port
try { ({ standalonePort: port } = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))) } catch { port = 18900 }
let closed = false
try { await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }) } catch { closed = true }
console.log(closed ? '✓ 卸载回收：本地模式服务已随 host 关闭' : '⚠ 卸载后 /health 仍可达（可能是 remote 模式共联，属预期）')

console.log('\n全部通过 ✅')
