import fs from 'node:fs'

/* 组件单元渲染冒烟：用真实的组件函数体跑一遍（假 React 只做 createElement/hook 占位，
   不生成 HTML、不做截图）。目的：抓 client bundle 里的引用错误 / 数据形状不匹配。
   这不是视觉验收——视觉仍需在宿主里打开设置页确认。 */

const CLIENT_FILE = new URL('../packages/dsh-free-model-local/client/index.js', import.meta.url)
const source = fs.readFileSync(CLIENT_FILE, 'utf8')

let definition
/* 浏览器本地存储桩：客户端把「立即压缩」的目标比例存在这里（不写宿主配置），
   冒烟要能验证刷新页面后这个手柄还在。 */
const localStorageStub = (() => {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
    clear: () => map.clear(),
  }
})()
const sandboxWindow = { __ModuleLoader__: { load(def) { definition = def } }, localStorage: localStorageStub }
const documentStub = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, remove() {} }),
  head: { append() {} },
}
const consoleStub = console

const queue = []
function useQueue(initial) {
  return queue.length > 0 ? queue.shift() : initial
}
/* 假 useState 的 setter 会走这里：不重渲染，但把「组件想显示的文案」记下来，
   这样冒烟就能断言点按之后屏幕上会出现什么字。 */
const stateUpdates = []
const ReactStub = {
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const fallback = typeof initial === 'function' ? initial() : initial
    return [queue.length > 0 ? queue.shift() : fallback, next => stateUpdates.push(next)]
  },
  useCallback(fn) { return fn },
  useRef(initial) { return { current: initial } },
  useEffect() {},
  useMemo(fn) { return fn() },
  createElement,
}

/* 记录渲染出来的可点元素：冒烟可以像用户那样真的点一下，断言它调的是哪个数据面方法。 */
const handlers = []
function createElement(type, props, ...children) {
  const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false)
  if (type === ReactStub.Fragment) return flat.map(renderNode).join('')
  if (typeof type === 'function') {
    return type({ ...(props ?? {}), children: flat })
  }
  if (typeof type === 'string') {
    const inner = flat.map(renderNode).join('')
    const title = props?.title ? ` title=${JSON.stringify(props.title)}` : ''
    if (typeof props?.onClick === 'function') {
      handlers.push({ type, label: String(props['aria-label'] ?? props.title ?? ''), run: props.onClick })
    }
    return `<${type}${title}>${inner}</${type}>`
  }
  return ''
}
function renderNode(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderNode).join('')
  return ''
}

const run = new Function('window', 'document', 'console', 'require', 'setTimeout', 'clearTimeout', 'Date', 'JSON', source)
run(sandboxWindow, documentStub, consoleStub, id => {
  if (id === 'react') return ReactStub
  throw new Error(`unknown module ${id}`)
}, setTimeout, clearTimeout, Date, JSON)

if (!definition || typeof definition.factory !== 'function') throw new Error('bundle 未调用 __ModuleLoader__.load')
const client = definition.factory(id => {
  if (id === 'react') return ReactStub
  throw new Error(`unknown module ${id}`)
})
if (typeof client.apply !== 'function') throw new Error('client 未导出 apply')
const internals = client.__internals
if (!internals) throw new Error('缺少 __internals（仅测试用）')

const now = Date.now()
const status = {
  product: 'free-model-local', version: '0.3.1', mode: 'local',
  url: 'http://127.0.0.1:18900/v1', managementUrl: 'http://127.0.0.1:18900/', port: 18900,
  dataDir: '/tmp/free-model-local-data', pid: 12372, uptimeMs: 3_600_000,
  channels: { state: 'ready', error: '' }, catalogSyncedAt: now - 60_000, probedAt: now - 120_000,
  lastRefreshAt: now - 5_000, lastRefreshError: '', availability: { listed: 14, throttled: 7, 'region-blocked': 2, unknown: 0 },
  counts: { raw: 23, curated: 24, groups: 1, lanes: 2, chain: 3, accounts: 1, accountsEnabled: 1 },
  cooling: [{ id: 'opencode/mimo-v2.6-flash-free', until: now + 60_000, remainingMs: 60_000 }],
  chain: {
    policy: 'auto', configured: false, fallback: false, total: 3, maxChain: 12,
    links: ['opencode/big-pickle', 'kilo-auto/free', 'beam-free'],
    sources: [{ token: 'channel:opencode', kind: 'channel', value: 'opencode', count: 3 }],
    warnings: [],
  },
  // reportedWindowPrompt = 上一轮真实 prompt：仪表分母必须 ≥ 它，否则会被夹成 100%
  settings: { proxyOnly: true, chainPolicy: 'auto', maxChain: 12, showLanes: false, configuredLinks: 0, reportedWindow: 200000, reportedWindowPrompt: 148000 },
  // ACP（billion-context）接管压缩时的实况：卡片要写清「谁在压」并置灰本插件开关
  compact: {
    enabled: true, ratio: 0.55, retainRatio: 0.2, milestone: true, milestoneRatio: 0.35, milestoneSteps: 6,
    windowMode: 'head', window: 0, totalTokens: 0, count: 0, steps: 0, lastAt: 0, lastReason: '', lastError: '',
    owner: '',
    promptTokens: 148000,
    services: { meter: true, compaction: false, gate: true, route: '' },
    acp: { detected: true, usagePct: 20, usedTokens: 154669, windowTokens: 792576, at: '2026-11-08T17:46:04.019' },
    // 分母为什么是这个数：链上真实候选窗口 + 本轮 prompt 体量，让仪表不再对着 100% 让人猜
    candidates: {
      prompt: 148000, headCandidates: 4,
      rows: [
        { index: 0, id: 'trae/deepseek-v4.1-flash', window: 1000000, lead: true, fits: true },
        { index: 1, id: 'lobsterai/deepseek-v4-flash', window: 400000, lead: false, fits: true },
        { index: 2, id: 'kilo-auto/free', window: 131072, lead: false, fits: false },
      ],
    },
    // 最近一次手动压缩的真实账目（省下的 token 与失败原因都要能看见）
    manual: { at: now - 30_000, before: 2284334, after: 98195, note: '已折叠 2679 条历史：2284334 → 98195 token（摘要），下一轮请求生效' },
  },
}
const catalog = {
  rows: [
    { id: 'opencode/big-pickle', name: 'Big Pickle', channel: 'opencode', vision: false, reasoning: true, contextWindow: 131_072, maxOutput: 8192, availability: 'listed', ttftMs: 420, routable: true, groups: [], inChain: true, chainIndex: 0, coolingUntil: 0 },
    { id: 'kilo-auto/free', name: 'Kilo Auto', channel: 'kilo', vision: false, reasoning: false, contextWindow: 200_000, maxOutput: 8192, availability: 'listed', ttftMs: 900, routable: true, groups: [], inChain: true, chainIndex: 1, coolingUntil: 0 },
    { id: 'beam-free', name: 'Beam', channel: 'anonymous', vision: false, reasoning: false, contextWindow: 131_072, maxOutput: 8192, availability: 'throttled', ttftMs: 0, routable: true, groups: [], inChain: true, chainIndex: 2, coolingUntil: 0 },
  ],
  counts: { listed: 2, throttled: 1, 'region-blocked': 0, unknown: 0 },
  groups: [{ id: 'glm-5.3-flash', links: ['trae/glm', 'opencode/glm'], channels: ['trae', 'opencode'] }],
  pools: [], catalogSyncedAt: now - 60_000, probedAt: now - 120_000, channels: 'ready', lastError: '',
}
const accounts = {
  source: 'rpc', error: '', fetchedAt: now,
  totals: { accounts: 1, enabled: 1, providers: 2, models: 31 },
  providers: [
    { id: 'opencode', label: 'OpenCode', status: { models: { total: 3, disabled: 0 }, accounts: { total: 1, enabled: 1 } }, error: '', accounts: [
      { id: 'opencode-anon-e8582b', provider: 'opencode', nickname: '匿名通道', enabled: true, hasCredential: true, refreshable: false, createdAt: now - 1000, rateLimits: [{ model: 'big-pickle', until: now + 3_600_000, remainingMs: 3_600_000 }] },
    ] },
    { id: 'trae', label: 'TRAE', status: { models: { total: 28, disabled: 0 }, accounts: { total: 0, enabled: 0 } }, error: '', accounts: [] },
  ],
}
const checkin = {
  enabled: true, running: false, ranToday: true, lastDate: '2026-11-05', lastAt: now - 90_000,
  lastResult: { ok: 2, failed: 0 },
  counts: { claimed: 0, alreadyClaimed: 12, inactive: 2, failed: 0, unsupported: 3 },
  text: '本次没有新的领取，今日已领 12，待开通 2，无接口 3',
  accounts: [{ provider: 'opencode', accountId: '', nickname: '', kind: 'unsupported', message: '该渠道没有签到接口' }],
  channels: [{ provider: 'opencode', text: '无签到接口', unsupported: 1 }], dismissed: false,
  // 插件自己的逐渠道补漏记录（服务端口径漏掉 zcode，这里必须能看到它）
  tail: {
    date: '2026-11-05', at: now - 60_000, attempts: 2,
    counts: { claimed: 1, alreadyClaimed: 11, inactive: 2, failed: 0, unsupported: 3 },
    text: '本次领取 1，今日已领 11，待开通 2，无接口 3',
    channels: [
      { provider: 'trae', text: '今日已领 3 个' },
      { provider: 'zcode', text: '签到 +100' },
      { provider: 'qoder', text: '待开通 1 个' },
    ],
  },
}
const credits = {
  fetchedAt: now,
  totals: { accounts: 1, providers: 1 },
  providers: [{
    id: 'opencode', label: 'OpenCode', generatedAt: now, cached: false, error: '', total: 1600,
    accounts: [{ id: 'opencode-anon-e8582b', nickname: '匿名通道', total: 1600, unit: '积分', error: '', packages: [{ name: '签到奖励', remaining: 1600, total: 1600 }] }],
  }],
}
const form = {
  state: { value: { ...status.settings, links: [], channelPriority: [], dataDir: '', port: 0 }, revision: 7, status: 'ready', writable: true },
  async mutate() {},
}
const host = {
  cache: {},
  async status() { return status },
  async catalog() { return catalog },
  async accounts() { return accounts },
  async refreshCatalog() { return status },
  async testModel() { return { ok: true, model: 'opencode/big-pickle', text: 'pong', latencyMs: 321, error: '', testedAt: now } },
  async setAccount() { return accounts },
  async reorderAccounts() { return accounts },
  async resetAccount() { return { accounts } },
  async resetProvider() { return { accounts } },
  async setProviderEnabled() { return accounts },
  async exportBackup() { return { payload: { accounts: [] }, warnings: [] } },
  async importBackup() { return { accountsImported: 1, credentialsImported: 1, skipped: 0 } },
  async checkin() { return checkin },
  async setCheckin() { return checkin },
  async runCheckin() { return checkin },
  async previewChain(tokens) {
    return { policy: tokens.length > 0 ? 'custom' : 'auto', configured: tokens.length > 0, fallback: false, links: tokens.length > 0 ? tokens : ['opencode/big-pickle', 'kilo-auto/free'], total: 2, maxChain: 12, sources: tokens.map(token => ({ token, kind: 'id', value: token, count: 1 })), warnings: [] }
  },
  async queueState() { return { items: [ { id: 'q1', text: '继续' } ], autoResume: true, autoDrain: true, drainRequest: 2 } },
  async setAutoDrain(enabled) { return { autoDrain: enabled, items: [] } },
  async autoResumeQueue(enabled) { return { autoResume: enabled, items: [] } },
  async reloadPlugins() { return { scheduled: true, running: 215 } },
  // 真实 host 桥是 callData('compact.now', input)；这里同形实现，让冒烟能断言「点按钮真的打到数据面」
  async compactNow(input = {}) {
    const response = await fetch('api/free-model-local', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'compact.now', args: input }),
    })
    const payload = await response.json()
    if (payload?.ok !== true) throw new Error(payload?.error?.message ?? 'compact.now 失败')
    return payload.value
  },
  pendingQueue: {
    async list() { return [ { id: 'q1', text: '继续' } ] },
    async add() { return [] },
    async pop() { return { id: 'q1', text: '继续' } },
    async remove() { return [] },
    async clear() { return [] },
    async requestDrain() { return { drainRequest: 3, items: [] } },
  },
  history: {
    async list() { return [ { id: 'h1', text: '把候选链改成 54 条', at: now, uses: 2 } ] },
    async add() { return [] },
    async remove() { return [] },
    async clear() { return [] },
  },
}

function render(name, element) {
  queue.length = 0
  const output = renderNode(element)
  if (typeof output !== 'string' || output.length === 0) throw new Error(`${name} 渲染为空`)
  return output.replace(/<[^>]+>/g, ' ')
}

const checks = [
  ['概览', internals.OverviewTab, { status, catalog, accounts, busy: '', onRefresh() {}, onOpenConsole() {}, onSwitch() {} }, ['本地免费总代理', '账号接入', '当前链路顺序', 'opencode/big-pickle']],
  ['候选链路', internals.ChainTab, { status, catalog, busy: '', tests: {}, onRefresh() {}, onSwitch() {}, onTest() {} }, ['候选链 3 条', 'kilo-auto/free', '实测']],
  ['渠道账号', internals.AccountsTab, {
    status, accounts, credits, creditsBusy: false, busy: '', checkin, actionBusy: '', actionError: '', note: '',
    onRefresh() {}, onRefreshCredits() {}, onOpenConsole() {}, onAction() {},
  }, ['渠道账号接入', 'opencode-anon-e8582b', '限流 big-pickle', '每日签到（积分领取）', '今日已签到', '刷新积分', '导出备份', '导入备份', '今日已领 12', '待开通 2', '无接口 3', '该渠道没有签到接口', '第 1 顺位', '今日', '插件补漏', 'ZCode', '第 2 次']],
  ['模型目录', internals.ModelsTab, { status, catalog, busy: '', tests: {}, onRefresh() {}, onTest() {} }, ['模型目录 3 条', '整理组 1 个', 'TTFT']],
  ['设置', internals.SettingsTab, { form, status, host, onSaved() {} }, ['总代理设置', '链路预览', '恢复自动候选', '全局刷新', '界面密度', '压缩侧边栏（插件 / 自动化任务等条目）', '额度轮流（前一个见底再换下一个）', '立即核对账号顺位', '粘性领路（跑通的候选钉在链首）', '对话队列与提示词历史', 'dsh-session-queue', '知道了']],
]

for (const [name, component, props, expects] of checks) {
  queue.length = 0
  const text = render(name, ReactStub.createElement(component, props))
  for (const expected of expects) {
    if (!text.includes(expected)) throw new Error(`${name} 缺少内容「${expected}」：\n${text.slice(0, 800)}`)
  }
  console.log(`✓ ${name} 渲染冒烟通过（${text.replace(/\s+/g, ' ').trim().slice(0, 90)}…）`)
}

// 宿主构建指纹：磁盘比内存新时必须挂出「代码已改，待刷新」，否则用户看不出刷新有没有真的生效
{
  const staleStatus = { ...status, build: { loaded: "index.js:1:100", disk: "index.js:2:120", stale: true } }
  queue.length = 0
  const staleText = render('概览·待刷新', ReactStub.createElement(internals.OverviewTab, { status: staleStatus, catalog, accounts, busy: '', onRefresh() {}, onOpenConsole() {}, onSwitch() {} }))
  if (!staleText.includes('代码已改，待刷新')) throw new Error(`build.stale=true 时概览页必须提示待刷新：${staleText.slice(0, 300)}`)
  const freshStatus = { ...status, build: { loaded: "index.js:2:120", disk: "index.js:2:120", stale: false } }
  queue.length = 0
  const freshText = render('概览·已同步', ReactStub.createElement(internals.OverviewTab, { status: freshStatus, catalog, accounts, busy: '', onRefresh() {}, onOpenConsole() {}, onSwitch() {} }))
  if (freshText.includes('代码已改，待刷新')) throw new Error('build.stale=false 时不应提示待刷新')
}

// Page 整体（含标签页外壳与加载态）：只验证不抛错
queue.length = 0
queue.push('overview', status, catalog, accounts, '', '', {}, checkin, credits, false, '', '', '')
const pageText = render('页面', ReactStub.createElement(internals.Page, { form, host }))
if (!pageText.includes('概览') || !pageText.includes('候选链路')) throw new Error('页面外壳缺少标签页')
console.log('✓ 页面外壳渲染冒烟通过')

// 积分明细截断：徽标写 188、展开的四行全是 0/100（上游按到期升序，最早过期的排前面）。
// 这正是用户报「积分根本没领到」的现场——必须显式点明钱在没展开的包里，而不是照抄四个 0。
{
  const truncated = {
    ...credits,
    providers: [{
      ...credits.providers[0],
      accounts: [{
        id: 'opencode-anon-e8582b', nickname: '匿名通道', total: 188, unit: '积分', error: '',
        packages: [
          { name: '签到奖励', remaining: 0, total: 100 },
          { name: '签到奖励', remaining: 0, total: 100 },
          { name: '签到奖励', remaining: 0, total: 100 },
          { name: '每月登录赠送', remaining: 0, total: 500 },
        ],
        packagesTotal: 16, packagesActive: 2, packagesRestRemaining: 188,
      }],
    }],
  }
  const text = render('渠道账号·积分截断', ReactStub.createElement(internals.AccountsTab, {
    status, accounts, credits: truncated, creditsBusy: false, busy: '', checkin, actionBusy: '', actionError: '', note: '',
    onRefresh() {}, onRefreshCredits() {}, onOpenConsole() {}, onAction() {},
  }))
  for (const expected of ['另 12 个包', '含 188 积分', '未展开的 2 个包里']) {
    if (!text.includes(expected)) throw new Error(`积分截断提示缺少「${expected}」：\n${text.slice(0, 900)}`)
  }
  const empty = render('渠道账号·积分全空', ReactStub.createElement(internals.AccountsTab, {
    status, accounts, credits, creditsBusy: false, busy: '', checkin, actionBusy: '', actionError: '', note: '',
    onRefresh() {}, onRefreshCredits() {}, onOpenConsole() {}, onAction() {},
  }))
  if (empty.includes('未展开的')) throw new Error('余额正常展开时不该出现「未展开」提示')
  console.log('✓ 积分明细截断：钱在没展开的包里时点明「另 N 个包 · 含 X 积分」，正常时不啰嗦')
}

// apply：slot 注册与 remote 契约
let slotComponent = null
let sectionComponent = null
let chipComponent = null
let reloadButtonComponent = null
let assistComponent = null
const injected = []
const ctx = {
  slots: {
    inject(key, factory) {
      // 胶囊必须挂在会话头部（页面最上面）；再出现 conversation.input.right 就是回归，
      // 那一格贴着输入框、且输入框活动时会被整块 hidden。
      if (key !== 'plugins.row.config' && key !== 'settings.section' && key !== 'shell.overlay' && key !== 'conversation.session.header.utilities') throw new Error(`slot key 错误：${key}`)
      injected.push(key)
      const value = factory()
      // 生成器形态（row.config）要跑到 yield 结束；函数形态（settings.section）注册即返回
      if (value !== null && typeof value === 'object' && typeof value.next === 'function') {
        for (const entry of value) { /* 消费生成器里的注册 */ }
      }
      return value
    },
    register(options, component) {
      if (options.name === 'plugins.row.config') {
        if (options.key !== 'dsh-free-model-local#free-model-local') throw new Error('row key 错误')
        slotComponent = component
      } else if (options.name === 'settings.section') {
        if (options.id !== 'free-model-local') throw new Error('settings.section id 错误')
        if (!options.label) throw new Error('settings.section 缺少 label')
        if (options.order !== 40) throw new Error('settings.section order 错误')
        sectionComponent = component
      } else if (options.name === 'conversation.session.header.utilities') {
        if (!options.label) throw new Error('header.utilities 缺少 label')
        if (options.id === 'free-model-local-live') {
          if (options.order !== 20) throw new Error(`胶囊 order 错误：${options.order}`)
          chipComponent = component
        } else if (options.id === 'free-model-local-reload') {
          reloadButtonComponent = component
        } else {
          throw new Error(`header.utilities id 错误：${options.id}`)
        }
      } else if (options.name === 'shell.overlay') {
        if (options.id !== 'free-model-local-topbar') throw new Error('shell.overlay id 错误')
      } else {
        throw new Error(`未知 slot：${options.name}`)
      }
      return () => {}
    },
  },
  effect(fn) { fn() },
  inject(deps, factory) {
    if (!Array.isArray(deps) || !deps.includes('modelDirectories')) throw new Error(`inject 依赖错误：${deps}`)
    const scope = {
      modelDirectories: {
        directoryFor: () => ({ store: { getSnapshot: () => ({ current: { provider: 'free-model-local', model: 'free-proxy' } }) } }),
      },
      effect(fn) { fn() },
    }
    factory(scope)
  },
}
await client.apply(ctx)
if (slotComponent === null) throw new Error('未注册 plugins.row.config')
const summaryText = render('摘要', ReactStub.createElement(slotComponent, { view: 'summary' }))
const pageComponentText = render('行页面', ReactStub.createElement(slotComponent, { view: 'page', form }))
if (!pageComponentText.includes('概览')) throw new Error('行页面未渲染 Page')

if (injected.includes('remote')) throw new Error('不应再依赖 remote 槽')

// 设置页（settings.section）：必须注册在设置侧栏，且没有插件行表单时给出只读配置而不是报错
if (sectionComponent === null) throw new Error('未注册 settings.section')
queue.length = 0
queue.push('settings', status, catalog, accounts, '', '', {})
const sectionText = render('设置页', ReactStub.createElement(sectionComponent, {}))
if (!sectionText.includes('本地免费模型') && !sectionText.includes('账号接入')) throw new Error('设置页未渲染 Page')
queue.length = 0
queue.push({})
const readonlyText = render('设置页·设置标签', ReactStub.createElement(internals.SettingsTab, { status }))
for (const expected of ['运行中的配置', '修改配置', '设置 → 插件', '热重载', '全局刷新（等价重启）']) {
  if (!readonlyText.includes(expected)) throw new Error(`只读配置缺少「${expected}」：
${readonlyText.slice(0, 500)}`)
}
// ACP（billion-context）接管压缩时：卡片必须写清归属与实时水位，而不是假装本插件在压
const settingsFormText = render('设置页·压缩归属', ReactStub.createElement(internals.SettingsTab, { form, status, host, onSaved() {} }))
for (const expected of ['billion-context（ACP）接管', '154,669', '792,576', '上报窗口 200,000', '148,000 / 200,000 token（上报窗口，74%）']) {
  if (!settingsFormText.includes(expected)) throw new Error(`压缩归属说明缺少「${expected}」：\n${settingsFormText.slice(0, 800)}`)
}
// 候选窗口：仪表分母的来历必须写出来，且要标出「装不下本轮 prompt」的那几条
for (const expected of ['候选窗口', '上报窗口取前 4 条里最小的一条', 'trae/deepseek-v4.1-flash', '← 领路', '⚠ 装不下本轮 prompt', '换路落到它就会先 422']) {
  if (!settingsFormText.includes(expected)) throw new Error(`候选窗口区块缺少「${expected}」：\n${settingsFormText.slice(0, 1600)}`)
}
// 手动压缩：目标比例输入 + 两个按钮 + 真实账目（省下的 token 要算出来，不能只写「已压」）
for (const expected of ['压到硬墙的', '立即压缩', '查询结果', '最近一次手动压缩', '2,284,334 → 98,195', '省 2,186,139']) {
  if (!settingsFormText.includes(expected)) throw new Error(`手动压缩缺少「${expected}」：\n${settingsFormText.slice(0, 1600)}`)
}
// 模型优先级（第一层）：设置页必须能改，且保存时按逗号切成数组写进 patch 层 —— 
// 只渲染不写盘的输入框等于摆设，所以这里真的点一次「保存配置」看它 mutate 了什么。
{
  const calls = []
  const saveForm = {
    state: {
      // initial 从这里算：modelPriority 有值 → 草稿非空 → 输入框显示 'glm-4.6, kimi-k2'
      value: { ...status.settings, links: [], channelPriority: [], modelPriority: ['glm-4.6', 'kimi-k2'], dataDir: '', port: 0 },
      revision: 9, status: 'ready', writable: true,
    },
    async mutate(ops, revision) { calls.push({ ops, revision }) },
  }
  handlers.length = 0
  stateUpdates.length = 0
  queue.length = 0
  renderNode(ReactStub.createElement(internals.SettingsTab, { form: saveForm, status, host, onSaved() {} }))
  const saveButton = handlers.find(entry => entry.type === 'button' && entry.label.includes('保存配置'))
  if (!saveButton) throw new Error('找不到可点的「保存配置」按钮：' + JSON.stringify(handlers.map(entry => entry.label)))
  saveButton.run()
  for (let tick = 0; tick < 100 && calls.length === 0; tick += 1) await new Promise(resolve => setTimeout(resolve, 20))
  if (calls.length === 0) throw new Error('点「保存配置」必须调 form.mutate')
  const op = calls[0].ops.find(entry => Array.isArray(entry.path) && entry.path[0] === 'modelPriority')
  if (!op) throw new Error('保存必须写 modelPriority：' + JSON.stringify(calls[0].ops.map(entry => entry.path)))
  if (!Array.isArray(op.value) || op.value.join(',') !== 'glm-4.6,kimi-k2') throw new Error('模型优先级要按逗号切成数组写盘：' + JSON.stringify(op.value))
  if (calls[0].revision !== 9) throw new Error('保存必须带上当前修订号（CAS）：' + JSON.stringify(calls[0].revision))
  // mutate 是 await 的：调用记录出现在中途，回显文案在它 resolve 之后才 set，得再等一拍
  let saved = []
  for (let tick = 0; tick < 100; tick += 1) {
    saved = stateUpdates.filter(entry => typeof entry === 'string' && entry.includes('已保存'))
    if (saved.length > 0) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (saved.length === 0) throw new Error('保存成功后必须回显「已保存」，实际 setState：' + JSON.stringify(stateUpdates.filter(entry => typeof entry === 'string').slice(-6)))
  console.log('✓ 模型优先级：设置页可改，保存时切成数组写进 patch 层（带 revision CAS）')
}

// 点「立即压缩」必须真的走数据面 compact.now，把比例带上，并把后端真实结论回显到屏幕。
// 后端当场压成功时（executed:true）就要回显账目，绝不能再写「请在下个回合发消息」。
{
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ method: body.method, args: body.args })
    if (body.method === 'compact.now') {
      return {
        ok: true, status: 200, json: async () => ({
          ok: true,
          value: {
            executed: true, queued: false, ratio: body.args?.ratio, owner: 'billion-context',
            window: 200000, prompt: 148000, budget: 90000,
            folded: 42, droppedTokens: 2130000, retainedTokens: 154000,
            note: '已当场压缩：摘要模型已当场折叠 42 条历史',
          },
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { status, catalog, accounts } }) }
  }
  try {
    handlers.length = 0
    stateUpdates.length = 0
    queue.length = 0
    queue.push('0.45')
    renderNode(ReactStub.createElement(internals.SettingsTab, { form, status, host, onSaved() {} }))
    const button = handlers.find(entry => entry.label.includes('立即压缩'))
    if (!button) throw new Error('找不到可点的「立即压缩」按钮：' + JSON.stringify(handlers.map(entry => entry.label)))
    button.run()
    for (let tick = 0; tick < 100 && calls.length === 0; tick += 1) await new Promise(resolve => setTimeout(resolve, 20))
    const call = calls.find(entry => entry.method === 'compact.now')
    if (!call) throw new Error('点「立即压缩」必须调 compact.now，实际：' + JSON.stringify(calls.map(entry => entry.method)))
    if (Math.abs(Number(call.args?.ratio) - 0.45) > 1e-9) throw new Error('目标比例没带上：' + JSON.stringify(call.args))
    if (call.args?.source !== 'settings') throw new Error('来源要如实标记为 settings：' + JSON.stringify(call.args))
    for (let tick = 0; tick < 100 && !stateUpdates.some(entry => typeof entry === 'string' && entry.includes('已当场压缩')); tick += 1) await new Promise(resolve => setTimeout(resolve, 20))
    const notes = stateUpdates.filter(entry => typeof entry === 'string' && entry.includes('已当场压缩'))
    if (notes.length === 0) throw new Error('当场压后没有回显后端结论：' + JSON.stringify(stateUpdates.filter(entry => typeof entry === 'string').slice(-4)))
    const note = notes[notes.length - 1]
    for (const expected of ['目标 90,000 token', '上报窗口 200,000', '45%', 'ACP 接管下这是唯一能主动压的一层', '2,130,000']) {
      if (!note.includes(expected)) throw new Error(`回显缺少「${expected}」：${note}`)
    }
    if (note.includes('下一个回合')) throw new Error('当场压成功后不能再要求用户等下一个回合：' + note)
  } finally {
    globalThis.fetch = originalFetch
  }
}
// 压不动的时候必须如实说原因，不能谎称「已压」
{
  const originalFetch = globalThis.fetch
  const originalStatus = host.status
  host.status = async () => ({
    ...status,
    compact: { ...status.compact, manual: { at: Date.now(), before: 57124, after: 57124, note: '这一轮本来就在目标之内（57124 token ≤ 目标 90000），没有可压的' } },
  })
  try {
    handlers.length = 0
    stateUpdates.length = 0
    renderNode(ReactStub.createElement(internals.SettingsTab, { form, status, host, onSaved() {} }))
    const button = handlers.find(entry => entry.label.includes('查询结果'))
    if (!button) throw new Error('找不到可点的「查询结果」按钮：' + JSON.stringify(handlers.map(entry => entry.label)))
    button.run()
    for (let tick = 0; tick < 100 && !stateUpdates.some(entry => typeof entry === 'string' && entry.includes('没有可压的')); tick += 1) await new Promise(resolve => setTimeout(resolve, 20))
    if (!stateUpdates.some(entry => typeof entry === 'string' && entry.includes('没有可压的'))) {
      throw new Error('查询结果没有回显真实失败原因：' + JSON.stringify(stateUpdates.filter(entry => typeof entry === 'string').slice(-4)))
    }
  } finally {
    globalThis.fetch = originalFetch
    host.status = originalStatus
  }
}
console.log('✓ 主动压缩：按钮打到 compact.now、目标比例带对、回显后端真实结论（含压不动时的真实原因）')

// 窗口报小了（< 本轮 prompt）时，卡片必须直说「会显示 100%」——这是用户报的那个故障的成因
const tightStatus = {
  ...status,
  settings: { ...status.settings, reportedWindow: 131072 },
}
const tightText = render('设置页·窗口装不下 prompt', ReactStub.createElement(internals.SettingsTab, { form, status: tightStatus, host, onSaved() {} }))
for (const expected of ['131,072', '窗口小于本轮 prompt，会显示 100%']) {
  if (!tightText.includes(expected)) throw new Error(`窗口偏小说明缺少「${expected}」：
${tightText.slice(0, 900)}`)
}

// 同一屏不能自相矛盾：窗口小于本轮 prompt 时「运行期」页脚必须说「装不下」，
// 并且绝不能出现「装得下」——那正是用户报的假数字（免费渠道 32k 装不下 148k 的 prompt）。
// 注意：候选表里每一行都会按该行自己的窗口显式比较后标「✓ 装得下 / ⚠ 装不下」，
// 所以「不得说装得下」只约束页脚那一行（上报窗口 vs 本轮 prompt 的结论）。
{
  const tightText2 = render('设置页·页脚装不下', ReactStub.createElement(internals.SettingsTab, { form, status: tightStatus, host, onSaved() {} }))
  if (!tightText2.includes('装不下')) throw new Error(`窗口小于本轮 prompt 时页脚必须写「装不下」：
${tightText2.slice(0, 1200)}`)
  const tightFoot = tightText2.slice(tightText2.lastIndexOf('运行期：'))
  if (!tightFoot.includes('装不下')) throw new Error('页脚那一行必须直说装不下：' + tightFoot)
  if (tightFoot.includes('装得下')) throw new Error('页脚那一行不得说装得下：' + tightFoot)
  const wideText = render('设置页·页脚装得下', ReactStub.createElement(internals.SettingsTab, { form, status, host, onSaved() {} }))
  const wideFoot = wideText.slice(wideText.lastIndexOf('运行期：'))
  if (!wideFoot.includes('装得下')) throw new Error('窗口装得下时页脚应写「装得下」：' + wideFoot)
}

// 候选表必须列全（或明确写出截断）：每条候选的真实窗口是「分母凭什么这么小」的唯一答案
{
  const rows = Array.from({ length: 10 }, (_, index) => ({ index, id: `chan/model-${index + 1}`, window: 32000 * (index + 1), lead: index === 0, fits: true }))
  const manyStatus = { ...status, compact: { ...status.compact, candidates: { prompt: 148000, headCandidates: 4, rows } } }
  const manyText = render('设置页·十条候选', ReactStub.createElement(internals.SettingsTab, { form, status: manyStatus, host, onSaved() {} }))
  for (const row of rows) {
    if (!manyText.includes(row.id)) throw new Error(`候选窗口表漏掉了「${row.id}」`)
  }
  if (!manyText.includes('共 10 条')) throw new Error('候选窗口表头必须写明共几条：' + manyText.slice(0, 1400))
  const longRows = Array.from({ length: 20 }, (_, index) => ({ index, id: `chan/long-${index + 1}`, window: 32000 * (index + 1), lead: false, fits: true }))
  const longStatus = { ...status, compact: { ...status.compact, candidates: { prompt: 148000, headCandidates: 4, rows: longRows } } }
  const longText = render('设置页·二十条候选', ReactStub.createElement(internals.SettingsTab, { form, status: longStatus, host, onSaved() {} }))
  if (!longText.includes('只显示前 12 条，共 20 条')) throw new Error('候选超出上限时必须写明截断：' + longText.slice(0, 1400))
  if (!longText.includes('chan/long-12')) throw new Error('候选窗口表应渲染到上限第 12 条')
  if (longText.includes('chan/long-13')) throw new Error('候选窗口表不该渲染超出上限的候选')
}

// 不知道就不下结论：prompt / 上报窗口任一取不到时，只说「未知，需比较」
{
  const unknownStatus = {
    ...status,
    settings: { ...status.settings, reportedWindowPrompt: 0 },
    compact: { ...status.compact, promptTokens: 0, reportedWindowPrompt: 0, candidates: { prompt: 0, headCandidates: 4, rows: [] } },
  }
  const unknownText = render('设置页·未知需比较', ReactStub.createElement(internals.SettingsTab, { form, status: unknownStatus, host, onSaved() {} }))
  if (!unknownText.includes('需比较')) throw new Error('prompt/窗口取不到时必须写「需比较」：' + unknownText.slice(-1200))
  const unknownFoot = unknownText.slice(unknownText.lastIndexOf('运行期：'))
  if (unknownFoot.includes('装得下')) throw new Error('未知时不得说装得下：' + unknownFoot)
  if (!unknownFoot.includes('需比较')) throw new Error('未知时页脚必须写需比较：' + unknownFoot)
  if (!unknownText.includes('对话区仪表：未知')) throw new Error('对话区仪表取不到分母时必须写未知：' + unknownText.slice(0, 1200))
}

// 上报窗口取法由服务端给：没给就写「未知，需比较」，不许自己编一条规则
{
  const noModeStatus = { ...status, compact: { ...status.compact, windowMode: '' } }
  const noModeText = render('设置页·取法未知', ReactStub.createElement(internals.SettingsTab, { form, status: noModeStatus, host, onSaved() {} }))
  if (!noModeText.includes('上报窗口取法未知，需比较')) throw new Error('取法未知时必须写未知：' + noModeText.slice(0, 1400))
}

// 候选表每行按自己的窗口显式比较：装得下 / 装不下 / 窗口未知，三种结论互不串台
{
  const rowStatus = {
    ...status,
    compact: {
      ...status.compact,
      candidates: {
        prompt: 148000, headCandidates: 4,
        rows: [
          { index: 0, id: 'chan/big', window: 1000000, lead: true, fits: true },
          { index: 1, id: 'chan/small', window: 131072, lead: false, fits: false },
          { index: 2, id: 'chan/unknown', window: 0, lead: false, fits: false },
        ],
      },
    },
  }
  const rowText = render('设置页·逐行比较', ReactStub.createElement(internals.SettingsTab, { form, status: rowStatus, host, onSaved() {} }))
  if (!rowText.includes('chan/big') || !rowText.includes('✓ 装得下本轮 prompt')) throw new Error('窗口够大的候选必须标装得下：' + rowText.slice(0, 1600))
  if (!rowText.includes('chan/small') || !rowText.includes('⚠ 装不下本轮 prompt')) throw new Error('窗口不够的候选必须标装不下：' + rowText.slice(0, 1600))
  if (!rowText.includes('？窗口未知，需比较')) throw new Error('窗口未知的候选必须标未知需比较：' + rowText.slice(0, 1600))
}

// 状态轮询：必须存在、可见时才拉、重复启动不叠定时器、订阅者走干净
{
  if (typeof internals.createStatusPoller !== 'function') throw new Error('缺少 createStatusPoller：状态轮询不可测')
  if (typeof internals.acquireStatusPoller !== 'function') throw new Error('缺少 acquireStatusPoller：共享轮询不可测')
  if (!source.includes('visibilitychange')) throw new Error('客户端源码里没有 visibilitychange 处理：隐藏时不该继续拉 status')
  if (!/STATUS_POLL_INTERVAL_MS = 5000/.test(source)) throw new Error('轮询间隔必须是 5 秒')
  const timers = []
  const cleared = []
  let statusCalls = 0
  const fakeHost = { async status() { statusCalls += 1; return { ok: true } } }
  const seen = []
  const poller = internals.createStatusPoller({
    host: fakeHost,
    onStatus: next => seen.push(next),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimer: id => { cleared.push(id) },
  })
  poller.start()
  poller.start()
  if (timers.length !== 1) throw new Error('轮询 start 必须幂等，实际挂了 ' + timers.length + ' 个定时器')
  if (timers[0].ms !== 5000) throw new Error('轮询间隔应为 5000ms，实际 ' + timers[0].ms)
  await poller.tick()
  if (statusCalls !== 1) throw new Error('轮询一次应拉一次 status，实际 ' + statusCalls)
  if (seen.length !== 1 || seen[0].ok !== true) throw new Error('轮询结果没有回填给订阅者')
  const hiddenPoller = internals.createStatusPoller({
    host: fakeHost, onStatus: () => {}, isVisible: () => false,
    setTimer: () => 99, clearTimer: () => {},
  })
  hiddenPoller.start()
  await hiddenPoller.tick()
  if (statusCalls !== 1) throw new Error('页面隐藏时不应再拉 status')
  poller.stop()
  if (cleared.length !== 1 || cleared[0] !== 1) throw new Error('stop 必须清掉定时器')
  const sharedTimers = []
  const sharedCleared = []
  const sharedHost = { async status() { return { shared: true } } }
  const got = []
  const sharedOptions = {
    setTimer: (fn, ms) => { sharedTimers.push({ fn, ms }); return sharedTimers.length },
    clearTimer: id => { sharedCleared.push(id) },
  }
  const releaseA = internals.acquireStatusPoller(sharedHost, next => got.push(['a', next]), sharedOptions)
  const releaseB = internals.acquireStatusPoller(sharedHost, next => got.push(['b', next]), sharedOptions)
  if (sharedTimers.length !== 1) throw new Error('同一 host 的两个订阅者只能共用一个定时器，实际 ' + sharedTimers.length)
  await sharedTimers[0].fn()
  if (got.length !== 2) throw new Error('轮询结果必须送到每个订阅者，实际 ' + got.length)
  releaseA()
  if (sharedCleared.length !== 0) throw new Error('还有订阅者时不得拆定时器')
  releaseB()
  if (sharedCleared.length !== 1) throw new Error('最后一个订阅者离开时必须拆定时器')
}

// 「立即压缩」的目标比例要跨刷新保留：落在浏览器本地存储，不写宿主配置
{
  const key = 'free-model-local:compactTarget'
  localStorageStub.setItem(key, '0.3')
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ method: body.method, args: body.args })
    return {
      ok: true, status: 200,
      json: async () => ({
        ok: true,
        value: {
          executed: true, queued: false, ratio: body.args?.ratio, owner: 'dsh',
          window: 200000, prompt: 148000, budget: 60000,
          folded: 7, droppedTokens: 120000, retainedTokens: 60000,
          note: '已当场压缩：折叠 7 条历史',
        },
      }),
    }
  }
  try {
    handlers.length = 0
    stateUpdates.length = 0
    queue.length = 0
    renderNode(ReactStub.createElement(internals.SettingsTab, { form, status, host, onSaved() {} }))
    const button = handlers.find(entry => entry.label.includes('立即压缩'))
    if (!button) throw new Error('找不到可点的「立即压缩」按钮')
    button.run()
    for (let tick = 0; tick < 100 && calls.length === 0; tick += 1) await new Promise(resolve => setTimeout(resolve, 20))
    const call = calls.find(entry => entry.method === 'compact.now')
    if (!call) throw new Error('点「立即压缩」必须调 compact.now')
    if (Math.abs(Number(call.args?.ratio) - 0.3) > 1e-9) throw new Error('刷新后目标比例没从本地存储恢复：' + JSON.stringify(call.args))
  } finally {
    globalThis.fetch = originalFetch
    localStorageStub.removeItem(key)
  }
}
console.log('✓ 上下文显示：装不下不谎称装得下、候选表列全、状态轮询不叠加、压缩比例跨刷新保留')

// 会话里的常驻小字：没有真实调用时什么都不渲染，有调用时显示「渠道 · 模型」
if (chipComponent === null) throw new Error('未注册会话头部的常驻胶囊（conversation.session.header.utilities）')

if (reloadButtonComponent === null) throw new Error('未注册主界面右上角的全局重载按钮')
const reloadButtonText = render('全局重载按钮', ReactStub.createElement(reloadButtonComponent))
queue.length = 0
const rawReload = String(ReactStub.createElement(reloadButtonComponent))
if (!rawReload.includes('⟳')) throw new Error(`全局刷新按钮应渲染刷新字形：${rawReload}`)
if (!rawReload.includes('全局刷新')) throw new Error(`全局刷新按钮要说明它是全局刷新（title/aria-label）：${rawReload}`)
// 点按行为：必须走 plugins.reload（等价重启），并自觉醒到「宿主跑的就是磁盘上的新代码」
{
  const methods = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    methods.push(body.method)
    if (body.method === "plugins.reloadStatus") {
      return {
        ok: true, status: 200, json: async () => ({
          ok: true,
          value: {
            at: Date.now(), scheduled: true,
            clientChanged: ["a", "b"], clientChecked: 2,
            reconcile: {
              pending: ["file:///repo/packages/dsh-free-model-local/index.js"],
              warnings: [], restartReason: "module-comparison",
            },
            build: { loaded: "x", disk: "y", stale: false },
            error: "",
          },
        }),
      }
    }
    const value = body.method === "status"
      ? { version: "1.8.2", build: { loaded: "x", disk: "x", stale: false } }
      : { scheduled: true, running: 215, clientRebuilt: ["a", "b"], clientChecked: 2, build: { loaded: "x", disk: "y", stale: false } }
    return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
  }
  try {
    handlers.length = 0
    queue.length = 0
    renderNode(ReactStub.createElement(reloadButtonComponent, {}))
    const button = handlers.find(entry => entry.label.includes("全局刷新"))
    if (!button) throw new Error("找不到可点的全局刷新按钮：" + JSON.stringify(handlers.map(entry => entry.label)))
    button.run()
    for (let tick = 0; tick < 100 && !methods.includes("status"); tick += 1) await new Promise(resolve => setTimeout(resolve, 50))
    if (methods[0] !== "plugins.reload") throw new Error("点按必须调 plugins.reload，实际第一个调用：" + (methods[0] || "无"))
    if (methods.includes("refresh")) throw new Error("点按不能落到 refresh（那只是目录刷新）：" + methods.join(","))
    if (!methods.includes("plugins.reloadStatus")) throw new Error("点按后必须回读重载证据：" + methods.join(","))
    if (!methods.includes("status")) throw new Error("点按后必须回读 status 自证生效：" + methods.join(","))
    const notes = stateUpdates.filter(entry => typeof entry === "string" && entry.includes("自证生效"))
    if (notes.length === 0) {
      throw new Error("点按后没有产生自证文案，实际 setState：" + JSON.stringify(stateUpdates.filter(entry => typeof entry === "string").slice(-6)))
    }
    const note = notes[notes.length - 1]
    if (!note.includes("自证生效")) throw new Error("重载完成文案必须自称自证：{" + note + "}")
    if (!note.includes("2/2 个 bundle")) throw new Error("必须回报 rev 真变化的数量（2/2）：{" + note + "}")
    if (!note.includes("宿主已计划替换 1 个模块")) throw new Error("必须回报 hmr 认定了哪些模块要换：{" + note + "}")
    if (!note.includes("磁盘上的新代码")) throw new Error("必须回报本插件宿主是不是新代码：{" + note + "}")
  } finally {
    globalThis.fetch = originalFetch
  }
}
/* 浮层按钮没有 aria-label：取第一个非「关闭」的按钮（OpenCode 默认页的第一个动作 = 添加匿名通道） */
function findActionButton() {
  const entry = handlers.find(item => item.type === 'button' && item.label !== '关闭')
  return entry ? entry.run : null
}
/* 登录成功即签到：浮层必须真的打到 checkin.afterLogin，只打刚接入的那一个渠道，
   并把「领取 / 到账 / 解封」如实拼进提示；失败要说明账号已接入、可手动补签。 */
{
  const LoginOverlay = internals.LoginOverlay
  if (typeof LoginOverlay !== 'function') throw new Error('client 未导出 LoginOverlay（登录即签到的冒烟目标）')
  const originalAdd = host.opencodeAddAnonymous
  const calls = []
  const originalCheckinAfterLogin = host.checkinAfterLogin
  host.opencodeAddAnonymous = async nickname => ({ accountId: 'opencode-anon-9f2c' })
  host.checkinAfterLogin = async provider => {
    calls.push(provider)
    return {
      afterLogin: true, provider, text: '本次领取 2 个账号',
      counts: { claimed: 2, alreadyClaimed: 0, failed: 0 },
      balanceProof: { ok: true, gained: 120, deltas: [{ accountId: 'opencode-anon-9f2c', delta: 120 }] },
      revived: { cleared: 1 },
      balanced: { changed: [{ provider: 'opencode', from: ['a', 'b'], to: ['b', 'a'] }], note: '' },
    }
  }
  try {
    handlers.length = 0
    stateUpdates.length = 0
    queue.length = 0
    renderNode(ReactStub.createElement(LoginOverlay, { host, providers: [], onClose() {}, onDone() {} }))
    // 浮层里的按钮没有 aria-label，按顺序取第一个非「关闭」的按钮 = 「添加免费匿名通道」
    const addHandler = findActionButton()
    if (!addHandler) throw new Error('登录浮层里找不到可点的「添加免费匿名通道」按钮')
    await addHandler()
    for (let tick = 0; tick < 100 && calls.length === 0; tick += 1) await new Promise(resolve => setTimeout(resolve, 10))
    if (calls.length !== 1) throw new Error('登录成功后必须且只补签一次，实际：' + JSON.stringify(calls))
    if (calls[0] !== 'opencode') throw new Error('补签渠道必须是刚接入的那个：' + calls[0])
    for (let tick = 0; tick < 100 && !stateUpdates.some(entry => typeof entry === 'string' && entry.includes('解除')); tick += 1) await new Promise(resolve => setTimeout(resolve, 10))
    const note = stateUpdates.filter(entry => typeof entry === 'string').find(entry => entry.includes('已签到')) ?? ''
    for (const expected of ['OpenCode 已签到', '领取 2 个账号', '到账 +120', '解除 1 条额度封印']) {
      if (!note.includes(expected)) throw new Error(`登录后签到提示缺少「${expected}」：${note}`)
    }
  } finally {
    host.opencodeAddAnonymous = originalAdd
    host.checkinAfterLogin = originalCheckinAfterLogin
  }
  // 补签失败时不得谎称已领到分：必须说「账号已接入」，并把手动入口留给用户
  host.opencodeAddAnonymous = async () => ({ accountId: 'opencode-anon-9f2c' })
  host.checkinAfterLogin = async () => { throw new Error('upstream 500') }
  try {
    handlers.length = 0
    stateUpdates.length = 0
    queue.length = 0
    renderNode(ReactStub.createElement(LoginOverlay, { host, providers: [], onClose() {}, onDone() {} }))
    const addHandler = findActionButton()
    await addHandler()
    for (let tick = 0; tick < 100 && !stateUpdates.some(entry => entry?.error !== undefined); tick += 1) await new Promise(resolve => setTimeout(resolve, 10))
    const failed = stateUpdates.find(entry => entry && typeof entry === 'object' && entry.error !== undefined)
    if (!failed) throw new Error('补签失败必须留下错误状态，实际：' + JSON.stringify(stateUpdates.slice(-4)))
    if (!String(failed.error).includes('upstream 500')) throw new Error('错误必须如实回显上游原因：' + String(failed.error))
  } finally {
    host.opencodeAddAnonymous = originalAdd
    host.checkinAfterLogin = originalCheckinAfterLogin
  }
  console.log('✓ 登录即签到：成功打到 checkin.afterLogin（只补刚接入的渠道）并如实回显领取/到账/解封，失败不谎称已领到')
}

queue.length = 0
const Chip = internals.ActiveModelChip
const emptyChip = String(renderNode(ReactStub.createElement(Chip, { host, initial: null })) ?? '').replace(/<[^>]+>/g, ' ').trim()
if (emptyChip !== '') throw new Error(`未调用时不应渲染小字：${emptyChip}`)
queue.length = 0
const liveChip = render('小字', ReactStub.createElement(Chip, {
  host,
  initial: { id: 'trae/deepseek-v3', channel: 'trae', name: 'deepseek-v3', status: 'working', since: Date.now(), history: [{ id: 'trae/deepseek-v3', channel: 'trae', name: 'deepseek-v3', at: Date.now() }] },
}))
if (!liveChip.includes('trae') || !liveChip.includes('deepseek-v3')) throw new Error(`常驻小字缺少渠道/模型：${liveChip}`)
if (!liveChip.includes('生成中')) throw new Error(`常驻小字缺少工作状态：${liveChip}`)
if (pageText.includes('fml-topbar-pill')) throw new Error('右上角重复胶囊必须移除，只保留顶部居中一枚')
// 会话模型不是本插件时：胶囊必须如实显示真实 provider · model，而不是 free-proxy 的旧状态
const fakeModels = provider => () => ({
  directoryFor: () => ({ store: { getSnapshot: () => ({ current: { provider, model: 'deepseek-flash' } }) } }),
})
queue.length = 0
const otherChip = render('别的模型', ReactStub.createElement(Chip, {
  host,
  models: fakeModels('deepseek-account'),
  sessionId: 's-1',
  useSession: selector => selector({ running: true }),
  initial: { id: 'trae/code-review-judge', channel: 'trae', name: 'code-review-judge', status: 'working', since: Date.now(), updatedAt: Date.now(), history: [] },
}))
if (!otherChip.includes('deepseek-account') || !otherChip.includes('deepseek-flash')) throw new Error(`非免费模型的胶囊应显示真实 provider/model：${otherChip}`)
if (otherChip.includes('trae') || otherChip.includes('free-proxy')) throw new Error(`非免费模型时不得显示免费渠道状态：${otherChip}`)
if (!otherChip.includes('运行中')) throw new Error(`会话运行时应显示运行中：${otherChip}`)
// 迁到会话头部后宿主给的是 useConversation（不是 useSession）：运行态必须照样读得到
queue.length = 0
const headerChip = render('头部胶囊', ReactStub.createElement(Chip, {
  host,
  models: fakeModels('deepseek-account'),
  sessionId: 's-1',
  useConversation: selector => selector({ running: true }),
  initial: { id: 'trae/code-review-judge', channel: 'trae', name: 'code-review-judge', status: 'working', since: Date.now(), updatedAt: Date.now(), history: [] },
}))
if (!headerChip.includes('deepseek-account') || !headerChip.includes('deepseek-flash')) throw new Error(`头部胶囊应显示真实 provider/model：${headerChip}`)
if (!headerChip.includes('运行中')) throw new Error(`头部胶囊要用 useConversation 读运行态：${headerChip}`)
// 两个 hook 都没有时不得凭空写「运行中」
queue.length = 0
const idleChip = render('无 hook 胶囊', ReactStub.createElement(Chip, {
  host,
  models: fakeModels('deepseek-account'),
  sessionId: 's-1',
  initial: { id: 'trae/code-review-judge', channel: 'trae', name: 'code-review-judge', status: 'working', since: Date.now(), updatedAt: Date.now(), history: [] },
}))
if (idleChip.includes('运行中')) throw new Error(`读不到运行态时不得虚报运行中：${idleChip}`)
if (!pageText.includes('刷新数据')) throw new Error('插件页面缺少刷新数据按钮')
if (pageText.includes('热重载插件')) throw new Error('热重载属于全局能力，不应再出现在插件设置页')


console.log('\n全部组件冒烟通过（非视觉验收）')
