// dsh-remote-workspace 冒烟测试：不开 DSH、零依赖、可重复。
//
// 覆盖三层：
//   1. 包形态与 manifest 锁步（version / dsh.bundle.patch / dsh.client）；
//   2. 宿主半体：store 校验与落盘、路径解析、路由回环/方法/错误外壳、工作区创建、
//      密码托管（有/无凭据服务两条路径）、工具定义、sshfs 失败提示；
//   3. 浏览器半体：用 DSH `SlotCore` 的**真实规则**仿真 `single` 槽——这是本轮修掉的
//      那个 bug 的回归护栏（priority 数值最低者渲染、同值抛错）。
//
// 运行：node tools/smoke-remote-workspace.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

const MOUNT_LIB = path.join(import.meta.dirname, '..', 'packages', 'dsh-remote-workspace', 'lib', 'mount.js')
const PACKAGE_DIR = path.join(import.meta.dirname, '..', 'packages', 'dsh-remote-workspace')
const PACKAGE_JSON = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'))
const CLIENT_PATH = path.join(PACKAGE_DIR, 'lib', 'client.js')

// 保存 SSH/WSL 目标时插件会用 `wsl -l -q` 校验发行版；Linux/macOS 上没有 wsl.exe，
// 这一步必然失败。这不是缺陷（那两个平台本来就没有 WSL），所以下面把依赖发行版
// 的断言整段跳过，并在输出里说明跳过了什么 —— 让 `npm run smoke` 在任何平台都能跑通。
const { listDistros } = await import(pathToFileURL(MOUNT_LIB).href)
const WSL_DISTROS = await listDistros().catch(() => [])
const HAS_WSL = WSL_DISTROS.length > 0
const wslSkip = (what) => console.log(`  ⚠ 跳过（本机没有 WSL 发行版）：${what}`)

const cleanups = []
process.on('exit', () => {
  for (const dir of cleanups) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响结论 */ }
  }
})

/** 一个独立的 $DSH_HOME，store 每次调用都读这个环境变量。 */
function tempDshHome(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-smoke-${label}-`))
  cleanups.push(dir)
  process.env.DSH_HOME = dir
  return dir
}

function tempWorkspace(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rw-ws-${label}-`))
  cleanups.push(dir)
  return dir
}

// --------------------------------------------------------------------- 1. 包形态

console.log('▶ 包形态')
assert.equal(PACKAGE_JSON.name, 'dsh-remote-workspace')
for (const file of ['index.js', 'lib/client.js', 'lib/mount.js', 'lib/store.js', 'lib/secret.js', 'cordis.patch.yml', 'catalog/dsh-plugin.json', 'README.md']) {
  assert.ok(fs.existsSync(path.join(PACKAGE_DIR, file)), `缺少 ${file}`)
}
assert.equal(PACKAGE_JSON.dsh?.bundle?.patch, './cordis.patch.yml', 'bundle 补丁必须声明，否则 profile 不会插入本插件')
assert.equal(PACKAGE_JSON.dsh?.client?.platform, 'web', '浏览器半体必须声明 web 平台')
assert.deepEqual(PACKAGE_JSON.dsh?.client?.inject, ['@deepseek-ai/dsh-client-ui-primitives'], 'inject 必须与 client.js 的 require 对齐')
const catalog = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'catalog', 'dsh-plugin.json'), 'utf8'))
assert.equal(catalog.version, PACKAGE_JSON.version, 'catalog 与 package.json 版本必须锁步')
console.log('✓ 文件齐全、manifest 自洽、版本锁步')

// ------------------------------------------------------------------ 2. 宿主半体

const loadModule = (relative) => import(pathToFileURL(path.join(PACKAGE_DIR, relative)).href)

const plugin = await loadModule('index.js')
const storeLib = await loadModule('lib/store.js')
const mountLib = await loadModule('lib/mount.js')
const secretLib = await loadModule('lib/secret.js')

assert.equal(plugin.name, 'remote-workspace')
assert.ok(Array.isArray(plugin.inject) && plugin.inject.includes('tools'), '宿主半体需要 tools 服务')
assert.equal(typeof plugin.apply, 'function')

function makeCtx() {
  const routes = []
  const tools = []
  const logs = []
  const services = new Map()
  const logger = ['info', 'warn', 'error', 'debug'].reduce((acc, level) => {
    acc[level] = (...args) => { logs.push(`[${level}] ${args.join(' ')}`) }
    return acc
  }, {})
  const ctx = {
    logger,
    get(name) { return services.get(name) },
    // 真实宿主只在依赖就绪时回调；这里同步回调，并把服务放在 scope 上，
    // 与 dsh-free-model-local 的 smoke 用法一致。
    inject(_deps, body) {
      body({
        credentials: services.get('credentials'),
        webServer: ctx.webServer,
        effect: ctx.effect,
        get: ctx.get,
      })
    },
    webServer: {
      register(route) { routes.push(route); return () => {} },
    },
    tools: {
      register(definition) { tools.push(definition); return () => {} },
    },
    effect(fn) { fn() },
  }
  return { ctx, routes, tools, logs, services }
}

function callRoute(routes, routePath, options = {}) {
  const route = routes.find((entry) => entry.path === routePath)
  assert.ok(route !== undefined, `路由 ${routePath} 没有注册`)
  assert.equal(route.kind, 'exact')
  const text = options.body === undefined ? '' : JSON.stringify(options.body)
  const req = {
    method: options.method ?? 'POST',
    url: options.url ?? routePath,
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    headers: { host: options.host ?? '127.0.0.1:56908', ...(options.headers ?? {}) },
    on() {},
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text)
    },
  }
  let captured
  const res = {
    status: 0,
    writeHead(status) { this.status = status },
    end(payload) { captured = { status: this.status, body: payload === undefined ? undefined : JSON.parse(payload) } },
  }
  return route.handler(req, res).then(() => captured)
}

// ------------------------------------------------------- 2a. store 校验 + 落盘

console.log('\n▶ store：校验、原子写、损坏文件')
tempDshHome('store')
{
  const local = storeLib.validateTarget({ kind: 'local', label: ' 项目 ', root: 'C:\\work' })
  assert.equal(local.kind, 'local')
  assert.equal(local.label, '项目')
  assert.match(local.id, /^t[0-9a-z]+$/, '新目标 id 必须短且稳定')

  assert.throws(() => storeLib.validateTarget({ kind: 'wsl', label: 'x', root: 'relative', distro: 'Ubuntu' }), /绝对 Linux 路径/)
  assert.throws(() => storeLib.validateTarget({ kind: 'wsl', label: 'x', root: '/home', distro: '' }), /发行版/)
  assert.throws(() => storeLib.validateTarget({ kind: 'ssh', label: 'x', host: 'h', user: 'u', authKind: 'password', distro: 'Ubuntu' }), /密码认证需要填写密码/)
  const kept = storeLib.validateTarget(
    { kind: 'ssh', label: 'x', host: 'h', user: 'u', authKind: 'password', distro: 'Ubuntu', remoteRoot: '/srv' },
    { hasPassword: true },
  )
  assert.equal(kept.host, 'h', '编辑时留空密码应当被接受（沿用已存的密码）')
  assert.equal(kept.port, 22)
  assert.equal(kept.remoteRoot, '/srv')

  assert.equal(storeLib.normalizeTarget({ id: 'x', kind: 'weird' }).kind, 'local', '手改文件里的未知 kind 不能崩面板')

  await storeLib.writeStore(storeLib.upsertTarget({ version: 1, targets: [] }, local))
  const reread = await storeLib.readStore()
  assert.equal(reread.targets.length, 1)
  assert.equal(reread.targets[0].root, 'C:\\work')

  const storeFile = storeLib.storePath()
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(storeFile).mode & 0o777, 0o600, '存储文件里有密码时必须 0600')
  }

  fs.writeFileSync(storeFile, '{ not json', 'utf8')
  await assert.rejects(() => storeLib.readStore(), /not valid JSON/)

  fs.rmSync(storeFile, { force: true })
  assert.deepEqual((await storeLib.readStore()).targets, [], '首次运行（无文件）应返回空列表')
}
console.log('✓ 校验报错定位到字段、原子写、0600、损坏 JSON 可读报错')

// ------------------------------------------------------------ 2b. 路径解析

console.log('\n▶ 路径解析（工作区最终拿到的路径）')
{
  const { resolveRootPath } = plugin.internals
  const local = { kind: 'local', root: 'C:\\work' }
  assert.equal(resolveRootPath(local, ''), 'C:\\work')
  assert.equal(resolveRootPath(local, 'sub/dir'), path.join('C:\\work', 'sub', 'dir'))
  assert.equal(resolveRootPath(local, 'D:\\elsewhere'), 'D:\\elsewhere', '绝对路径不能被重新拼到 root 下面')

  const wsl = { kind: 'wsl', distro: 'Ubuntu', root: '/home/me' }
  assert.equal(resolveRootPath(wsl, ''), '\\\\wsl.localhost\\Ubuntu\\home\\me')
  assert.equal(resolveRootPath(wsl, 'proj'), '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj')
  assert.equal(resolveRootPath(wsl, '/opt/x'), '\\\\wsl.localhost\\Ubuntu\\opt\\x')
  assert.equal(resolveRootPath(wsl, '\\\\wsl.localhost\\Ubuntu\\srv'), '\\\\wsl.localhost\\Ubuntu\\srv', 'UNC 原样透传')

  const ssh = { kind: 'ssh', id: 't1', distro: 'Ubuntu' }
  assert.equal(resolveRootPath(ssh, ''), '\\\\wsl.localhost\\Ubuntu\\mnt\\remote\\remote-workspace\\t1')
  assert.equal(resolveRootPath(ssh, 'sub'), '\\\\wsl.localhost\\Ubuntu\\mnt\\remote\\remote-workspace\\t1\\sub')
  assert.equal(
    resolveRootPath(ssh, '\\\\wsl.localhost\\Ubuntu\\mnt\\remote\\remote-workspace\\t1\\deep'),
    '\\\\wsl.localhost\\Ubuntu\\mnt\\remote\\remote-workspace\\t1\\deep',
    'SSH 的 UNC 子目录必须落到挂载点里，而不是重新拼 root',
  )
}
console.log('✓ local 绝对/相对、WSL 绝对/相对/UNC、SSH 挂载根与子目录都正确')

// ------------------------------------------------------------ 2c. 失败提示

console.log('\n▶ sshfs 失败提示可执行')
{
  const { describeMountFailure } = mountLib
  const target = { distro: 'Ubuntu', host: '10.0.0.2', port: 2222 }
  assert.match(describeMountFailure('NO_SSHFS', target), /apt-get install -y sshfs/)
  assert.match(describeMountFailure('NO_FUSE', target), /fuse3/)
  assert.match(describeMountFailure('MOUNT_EMPTY', target), /密码|远端目录/)
  assert.match(describeMountFailure('Permission denied (publickey,password).', target), /认证失败/)
  assert.match(describeMountFailure('ssh: connect to host 10.0.0.2 port 2222: Connection refused', target), /连不上 10\.0\.0\.2:2222/)
}
console.log('✓ 缺 sshfs / 缺 fuse / 认证失败 / 连不上，各有自己的下一步')

// ------------------------------------------------------ 2d. 回环闸门（纯函数）

console.log('\n▶ 回环闸门')
{
  const { isLoopbackRequest } = plugin.internals
  const base = () => ({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:56908' } })
  assert.equal(isLoopbackRequest(base()), true)
  assert.equal(isLoopbackRequest({ ...base(), socket: { remoteAddress: '::1' } }), true)
  assert.equal(isLoopbackRequest({ ...base(), socket: { remoteAddress: '10.1.2.3' } }), false)
  assert.equal(isLoopbackRequest({ ...base(), headers: { host: '127.0.0.1:56908', 'x-forwarded-for': '1.2.3.4' } }), false, '有转发头说明前面有代理')
  assert.equal(isLoopbackRequest({ ...base(), headers: { host: 'evil.example' } }), false)
}
console.log('✓ 非回环、代理转发、Host 不符都被拒绝')

// ------------------------------------------------- 2e. 路由（有凭据服务）

console.log('\n▶ 路由：状态 / 保存 / 浏览 / 工作区 / 删除（凭据服务在位）')
{
  tempDshHome('routes')
  const workspaceRoot = tempWorkspace('routes')
  const { ctx, routes, tools, services } = makeCtx()

  const credentialOps = []
  services.set('credentials', {
    async resolve(ref) {
      const hit = [...credentialOps].reverse().find((op) => op.ref === ref && op.kind === 'set')
      return hit === undefined ? undefined : { value: hit.value, source: 'file' }
    },
    async set(ref, value) { credentialOps.push({ kind: 'set', ref, value }) },
    async unset(ref) { credentialOps.push({ kind: 'unset', ref }) },
  })
  const workspaceCalls = []
  ctx.workspaceController = {
    async create({ path: targetPath }) {
      workspaceCalls.push(targetPath)
      return { workspace: { workspaceId: 'ws-1', path: targetPath, title: path.basename(targetPath) }, created: true }
    },
    async rename({ workspaceId, title }) {
      return { workspace: { workspaceId, path: workspaceCalls.at(-1), title } }
    },
  }

  plugin.apply(ctx)
  assert.equal(routes.length, 8, '必须发布 8 条路由')
  assert.equal(tools.length, 3, '必须注册 3 个工具')

  const state0 = await callRoute(routes, '/dsh-remote/state', { method: 'GET' })
  assert.equal(state0.status, 200)
  assert.deepEqual(state0.body.targets, [], `state 必须带 targets 数组，实际：${JSON.stringify(state0.body).slice(0, 300)}`)
  assert.equal(state0.body.secretStorage, 'credentials')
  assert.equal(state0.body.capabilities, null, '没有 SSH 目标时不做 WSL 预检')

  // 403 / 405 外壳
  const forbidden = await callRoute(routes, '/dsh-remote/state', { method: 'GET', remoteAddress: '192.168.1.20' })
  assert.equal(forbidden.status, 403)
  const wrongMethod = await callRoute(routes, '/dsh-remote/targets', { method: 'GET' })
  assert.equal(wrongMethod.status, 405)

  // 保存本地目标
  const saved = await callRoute(routes, '/dsh-remote/targets', {
    body: { kind: 'local', label: '工作区根', root: workspaceRoot },
  })
  assert.equal(saved.body.target.kind, 'local')
  const localId = saved.body.target.id

  const state1 = await callRoute(routes, '/dsh-remote/state', { method: 'GET' })
  assert.equal(state1.body.targets.length, 1)
  assert.equal(state1.body.targets[0].path, workspaceRoot)
  assert.equal(state1.body.targets[0].mounted, true)

  // 浏览（本地目标直接读盘）
  const browsed = await callRoute(routes, '/dsh-remote/browse', {
    method: 'GET',
    url: `/dsh-remote/browse?target=${encodeURIComponent(localId)}`,
  })
  // Windows 的临时目录常带 8.3 短名（RUNNER~1），而 realpath 返回长名，两边写法不同却
  // 指向同一个目录；用 realpathSync.native 归一后再比，免得断言卡在写法差异上。
  const canon = (p) => {
    try { return fs.realpathSync.native(p).toLowerCase() } catch { return fs.realpathSync(p).toLowerCase() }
  }
  assert.equal(canon(browsed.body.path), canon(workspaceRoot))
  assert.ok(Array.isArray(browsed.body.entries))

  // 创建工作区（stub controller）
  const created = await callRoute(routes, '/dsh-remote/workspace', { body: { id: localId, title: '演示' } })
  assert.equal(created.body.created, true)
  assert.equal(created.body.workspaceId, 'ws-1')
  assert.equal(created.body.title, '演示')
  assert.equal(workspaceCalls.length, 1)

  // SSH / WSL 目标的保存要用 `wsl -l -q` 校验发行版；没有 WSL 的宿主上这一步必然失败，
  // 那是平台事实而不是缺陷，所以整段按需跳过（Linux CI 只跑不依赖 WSL 的部分）。
  if (HAS_WSL) {
    // SSH 目标：密码必须交给凭据服务，不进目标文件
    const sshSaved = await callRoute(routes, '/dsh-remote/targets', {
      body: {
        kind: 'ssh',
        label: 'EDA',
        host: '10.0.0.9',
        port: 2222,
        user: 'root',
        authKind: 'password',
        password: 'p@ss w0rd$`\'"',
        remoteRoot: '/home/autumn',
        distro: 'Ubuntu',
      },
    })
    const sshId = sshSaved.body.target.id
    assert.equal(sshSaved.body.target.hasPassword, true)
    assert.equal(sshSaved.body.target.password, undefined, '密码绝不能回传给面板')
    assert.equal(sshSaved.body.target.secret, 'credentials')
    const ref = secretLib.passwordRefFor(sshId)
    assert.ok(credentialOps.some((op) => op.kind === 'set' && op.ref === ref && op.value === 'p@ss w0rd$`\'"'), '密码原样交给凭据服务')
    const rawStore = fs.readFileSync(storeLib.storePath(), 'utf8')
    assert.ok(!rawStore.includes('p@ss'), '目标文件里不能出现密码明文')

    // 编辑时留空密码：沿用已存的那一份
    const edited = await callRoute(routes, '/dsh-remote/targets', {
      body: { id: sshId, kind: 'ssh', label: 'EDA 2', host: '10.0.0.9', port: 2222, user: 'root', authKind: 'password', remoteRoot: '/home/autumn', distro: 'Ubuntu' },
    })
    assert.equal(edited.body.target.label, 'EDA 2')
    assert.equal(edited.body.target.hasPassword, true, '留空不等于清空密码')

    // 无效发行版：保存阶段就报错，并给出可用列表
    const badDistro = await callRoute(routes, '/dsh-remote/targets', {
      body: { kind: 'wsl', label: 'bad', root: '/home', distro: 'NoSuchDistro-X' },
    })
    assert.match(badDistro.body.error, /发行版/, '发行版错误必须在保存时就报出来')

    // 未知目标：错误是可读文本而不是断连
    const missing = await callRoute(routes, '/dsh-remote/targets/delete', { body: { id: 'nope' } })
    assert.match(missing.body.error, /目标不存在/)

    // 删除 SSH 目标：先卸载（这里没有真挂载，容错），再清凭据
    const deleted = await callRoute(routes, '/dsh-remote/targets/delete', { body: { id: sshId } })
    assert.equal(deleted.body.deleted, true)
    assert.ok(credentialOps.some((op) => op.kind === 'unset' && op.ref === ref), '删除目标必须清掉它自己的凭据')
  } else {
    wslSkip('SSH 目标的密码托管、留空沿用、发行版前置校验、删除时清凭据')
  }
}
console.log('✓ 8 条路由、403/405 外壳、工作区创建、密码只进凭据服务、发行版前置校验')

// ------------------------------------------------- 2f. 路由（无凭据服务）

console.log('\n▶ 路由：没有凭据服务时密码回落（0600 文件）')
if (HAS_WSL) {
  tempDshHome('nosecret')
  const { ctx, routes } = makeCtx()
  plugin.apply(ctx)
  const saved = await callRoute(routes, '/dsh-remote/targets', {
    body: { kind: 'ssh', label: 'legacy', host: '10.0.0.10', user: 'me', authKind: 'password', password: 'plain', remoteRoot: '/home', distro: 'Ubuntu' },
  })
  assert.equal(saved.body.target.secret, 'file')
  assert.equal(saved.body.target.hasPassword, true)
  const raw = JSON.parse(fs.readFileSync(storeLib.storePath(), 'utf8'))
  assert.equal(raw.targets[0].password, 'plain', '没有凭据服务时只能存在插件自己的文件里')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(storeLib.storePath()).mode & 0o777, 0o600)
  }
} else {
  wslSkip('没有凭据服务时的密码回落与 0600 权限')
}
console.log('✓ 回落路径明确标记为 file，且文件权限收紧')

// ---------------------------------------------------------------- 2g. 工具定义

console.log('\n▶ 代理工具')
{
  tempDshHome('tools')
  const { ctx, tools } = makeCtx()
  plugin.apply(ctx)
  const names = tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, ['remote_exec', 'remote_list', 'remote_open_workspace'])
  for (const tool of tools) {
    assert.equal(tool.parameters?.type, 'object', `${tool.name} 需要 object 参数`)
    assert.equal(typeof tool.output?.render, 'function', `${tool.name} 需要 output.render（宿主强制）`)
    assert.equal(tool.output.schema?.type, 'object')
    assert.equal(typeof tool.execute, 'function')
  }
  const listed = await tools.find((tool) => tool.name === 'remote_list').execute({})
  assert.deepEqual(listed.targets, [], '没有目标时返回空列表而不是报错')
  const execLocal = await tools.find((tool) => tool.name === 'remote_exec').execute({ targetId: 'x', command: 'ls' }).then(
    () => { throw new Error('本地目标应当被拒绝') },
    (error) => error,
  )
  assert.match(execLocal.message, /目标不存在/)
}
console.log('✓ 3 个工具的参数/输出契约、空列表、错误路径')

// ------------------------------------------------- 3. 浏览器半体 + 槽语义

console.log('\n▶ 浏览器半体：single 槽优先级（本轮 bug 的回归护栏）')

/**
 * DSH `SlotCore` 的最小忠实副本，规则逐条抄自 app.asar 里的实现：
 *   - 每次 register 后按 priority 升序重排（list 另按 order）；
 *   - single 槽同 priority 再注册直接抛错（"… lowest renders"）；
 *   - entriesOfSlot 对 single 取第一个存活的（即 priority 最小的）。
 * 这里只实现本插件用到的 single / keyed / list。
 */
class MiniSlotCore {
  constructor() {
    this.records = new Map()
  }
  declare(name, kind) {
    this.records.set(name, { kind, entries: [] })
  }
  register(options, component) {
    const record = this.records.get(options.name)
    if (record === undefined) throw new Error(`slot "${options.name}" is not declared`)
    const priority = options.priority ?? 0
    const kind = record.kind
    const clash = (predicate) => record.entries.some((entry) => predicate(entry) && (entry.options.priority ?? 0) === priority)
    if (kind === 'keyed' && options.key === undefined) throw new Error(`keyed slot "${options.name}" requires options.key`)
    if (kind === 'list' && options.id === undefined) throw new Error(`list slot "${options.name}" requires options.id`)
    const duplicate = kind === 'single'
      ? clash(() => true)
      : kind === 'keyed'
        ? clash((entry) => entry.options.key === options.key)
        : clash((entry) => entry.options.id === options.id)
    if (duplicate) {
      throw new Error(`slot "${options.name}" already has a registration at priority ${priority} — register at a different priority to shadow it (lowest renders)`)
    }
    const entry = { options: { ...options, priority }, component }
    record.entries.push(entry)
    record.entries.sort((left, right) => (left.options.priority ?? 0) - (right.options.priority ?? 0))
    return () => {
      record.entries = record.entries.filter((item) => item !== entry)
    }
  }
  entriesOfSlot(name) {
    const record = this.records.get(name)
    if (record === undefined) return []
    if (record.kind === 'chain') return record.entries
    const seen = new Set()
    const out = []
    for (const entry of record.entries) {
      const cell = record.kind === 'keyed' ? entry.options.key : record.kind === 'list' ? entry.options.id : undefined
      if (seen.has(cell)) continue
      seen.add(cell)
      out.push(entry)
    }
    return out
  }
}

const ReactStub = {
  Fragment: Symbol('Fragment'),
  // Function components are invoked eagerly so the walk below sees real
  // elements. This only works for components without hooks — TargetForm and its
  // children qualify; the panel (which uses useState) is never rendered here.
  createElement: (type, props, ...children) => (typeof type === 'function'
    ? type({ ...(props ?? {}), children: children.length > 1 ? children : children[0] })
    : { type, props, children }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
}
const primitivesStub = { Modal: 'Modal' }

function loadClientBundle(consoleStub = console) {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8')
  let captured
  const sandbox = {
    window: { __ModuleLoader__: { load: (module) => { captured = module } } },
    console: consoleStub,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'dsh-remote-workspace/lib/client.js' })
  assert.ok(captured !== undefined, '客户端必须以 window.__ModuleLoader__.load 注册')
  assert.equal(captured.id, 'dsh-remote-workspace')
  const module = captured.factory((id) => {
    if (id === 'react') return ReactStub
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    throw new Error(`未知 require：${id}`)
  })
  return module
}

{
  const errors = []
  const quietConsole = {
    log: () => {},
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (...args) => { errors.push(args.map(String).join(' ')) },
  }
  const client = loadClientBundle(quietConsole)
  // vm 沙箱里的数组来自另一个 realm，直接 deepEqual 会因原型不同而失败。
  assert.deepEqual(Array.from(client.inject), ['slots', 'uiWorkspace'], '本地设备要靠 uiWorkspace 的系统目录选择器')
  assert.equal(typeof client.apply, 'function')

  const core = new MiniSlotCore()
  core.declare('main', 'keyed')
  core.declare('sidebar.panellist', 'list')
  core.declare('sidebar.workspaces.directoryFlow', 'single')
  core.declare('conversation.hero.workspace.directoryFlow', 'single')

  // DSH 自带的系统目录选择器：默认 priority 0。
  const shippedDialog = function ShippedDirectoryBrowser() { return null }
  core.register({ name: 'sidebar.workspaces.directoryFlow' }, shippedDialog)
  core.register({ name: 'conversation.hero.workspace.directoryFlow' }, shippedDialog)

  const slots = {
    inject(_key, callback) { return callback() },
    register(options, component) { return core.register(options, component) },
  }
  client.apply({ slots })
  client.apply({ slots: undefined })
  assert.match(errors.at(-1) ?? '', /no slots service/, '没有 slots 服务时必须安静退场并留下日志，而不是抛错')

  for (const slot of ['sidebar.workspaces.directoryFlow', 'conversation.hero.workspace.directoryFlow']) {
    const winner = core.entriesOfSlot(slot)[0]
    assert.ok(winner !== undefined, `${slot} 必须有一个占位者`)
    assert.equal(winner.options.priority, -100, `${slot} 必须用负 priority 才能压过默认 0 的系统选择器`)
    assert.notEqual(winner.component, shippedDialog, `${slot} 的赢家必须是我们自己的目录流程`)
    // 我们的占位者仍然可以别的 priority 共存；同 priority 再注册必须抛错（宿主规则）。
    assert.throws(
      () => core.register({ name: slot, priority: -100 }, () => null),
      /already has a registration at priority -100/,
      '同 priority 冲突必须能被发现，而不是静默覆盖',
    )
    // 系统选择器仍在 entries 里（被遮蔽而不是被删除），DSH 才能在自己渲染失败时回退。
    assert.ok(core.entriesOfSlot(slot).length === 1, 'single 槽只渲染一条')
    assert.ok(core.records.get(slot).entries.length === 2, '被遮蔽的条目仍然保留在原始 entries 中')
  }

  const main = core.entriesOfSlot('main')[0]
  assert.equal(main.options.key, 'remote-workspace', '侧栏按钮与主面板靠同一个 key 配对')
  const rail = core.entriesOfSlot('sidebar.panellist')[0]
  assert.equal(rail.options.id, 'remote-workspace')
  assert.equal(rail.options.order, 55)
  assert.equal(rail.options.label(), '远程配置', 'label 是惰性函数，由 resolveSlotLabel 调用')
  assert.equal(core.records.get('sidebar.panellist').entries.length, 1, '侧边栏只出现一个入口')

  // 设备列：本地必须永远在第一位、默认选中，且不需要任何配置。
  const flowEntry = core.entriesOfSlot('sidebar.workspaces.directoryFlow')[0]
  assert.equal(typeof flowEntry.options.inject, 'function', '本地设备需要注入系统目录选择器')
  const pickProps = flowEntry.options.inject()
  assert.equal(typeof pickProps.pick, 'function', 'pick 必须注入到流程占位者')
  await assert.rejects(() => pickProps.pick(), /没有系统目录选择器/, '宿主没有选择器时要给出可读错误而不是静默')

  const devices = client.__internals.buildDevices({
    targets: [
      { id: 't1', kind: 'wsl', label: 'Ubuntu 家目录' },
      { id: 't2', kind: 'ssh', label: 'EDA' },
    ],
  })
  assert.equal(devices[0].kind, 'local', '设备列第一位必须是本地')
  assert.equal(devices[0].auto, true, '本地是自动设备，不需要用户配置')
  assert.equal(devices[0].id, client.__internals.LOCAL_DEVICE_ID)
  assert.deepEqual([...devices].slice(1).map((item) => item.label), ['Ubuntu 家目录', 'EDA'], '已配置的远程设备跟在本地后面')
  assert.equal(client.__internals.buildDevices(undefined).length, 1, '一个目标都没配时，设备列仍有本地')

  // 用 stub React 渲染 SSH 表单：认证方式那一行必须是「密码 / 密钥」。
  // 第一版复用了设备类型选择器，把「本地 / WSL / SSH」渲染到了认证方式上，
  // 导致密钥登录根本点不到；语法检查对这类错误完全无感。
  const draft = {
    id: '', kind: 'ssh', label: 'EDA', host: 'h', port: '2222', user: 'root',
    authKind: 'password', password: '', keyPath: '', remoteRoot: '/home', distro: 'Ubuntu',
  }
  const tree = client.__internals.TargetForm({
    draft,
    busy: false,
    error: undefined,
    onCancel: () => {},
    onChange: () => {},
    onKindChange: () => {},
    onSave: () => {},
  })
  const groups = []
  const collectText = (node, out) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return }
    if (Array.isArray(node)) { for (const item of node) collectText(item, out); return }
    if (typeof node !== 'object') return
    for (const child of node.children ?? []) collectText(child, out)
  }
  const walk = (node) => {
    if (node === null || node === undefined) return
    // `.map()` children arrive as nested arrays, exactly as React accepts them.
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (typeof node !== 'object') return
    if (node.props !== undefined && node.props !== null && node.props.role === 'radiogroup') {
      const labels = []
      collectText(node, labels)
      groups.push(labels)
    }
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  const authGroup = groups.find((labels) => labels.includes('密码'))
  assert.ok(authGroup !== undefined, '必须有一个认证方式单选组')
  assert.deepEqual(authGroup, ['密码', '密钥'], '认证方式只能渲染 密码/密钥')
  const kindGroup = groups.find((labels) => labels.includes('WSL'))
  assert.deepEqual(kindGroup, ['本地', 'WSL', 'SSH'], '设备类型仍是三选一')
}
console.log('✓ 目录流程 -100 压过系统选择器、同值冲突会抛、侧栏只有一条入口、main 用 key 配对')

console.log('\n全部通过 ✅')
