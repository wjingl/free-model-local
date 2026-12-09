// 远程配置 — the Host half.
//
// One plugin replaces two: @linxin666/dsh-ssh (SSH hosts + an ssh2 engine) and
// dsh-wsl-tool (WSL shell/file tools). What is left is the part that actually
// buys something on this machine: ONE place that knows how to reach a folder on
// a local disk, inside a WSL distribution, or on an SSH server, and that can
// turn any of the three into a real DSH workspace whose cwd is that folder.
//
// The mechanism for an SSH target is NOT ssh2 + SFTP (the removed plugin's
// approach — it can run commands but cannot give the Host a directory, so the
// platform's own file tools, the editor and git cannot work there). It is sshfs
// inside WSL2, mounted under /mnt/remote/remote-workspace/<id>, which Windows
// exposes as \\wsl.localhost\<distro>\mnt\remote\remote-workspace\<id>. That is a
// path `fs.realpath` accepts — which is what `workspace.create` requires — and
// it supports readdir, child-process cwd and writes alike (measured).

import { promises as fsp } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'

import {
  ensureMount,
  isMounted,
  listDistros,
  listInsideWsl,
  mountDirFor,
  preflight,
  runWslScript,
  shq,
  unmount,
  windowsPathFor,
} from './lib/mount.js'
import {
  findTarget,
  normalizeTarget,
  publicTarget,
  readStore,
  removeTarget,
  storePath,
  upsertTarget,
  validateTarget,
  writeStore,
} from './lib/store.js'
import {
  forgetPassword,
  resolvePassword,
  secretScopeOf,
  storePassword,
} from './lib/secret.js'

/** Route prefix. Namespaced so it cannot collide with a shipped route family. */
const API = '/dsh-remote'

/**
 * Loopback trust fence, copied in substance from the removed SSH plugin
 * (`shared/host/loopback.ts`): these routes mount filesystems and execute
 * commands, so a LAN-exposed `dsh web` must not serve them.
 * @param {import('node:http').IncomingMessage} request
 */
function isLoopbackRequest(request) {
  const socketAddress = request.socket && request.socket.remoteAddress
  if (typeof socketAddress !== 'string' || socketAddress === '') return false
  const normalized = socketAddress.toLowerCase()
  const v4Loopback = (v4) => {
    const parts = v4.split('.')
    return parts.length === 4 && parts[0] === '127'
      && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  }
  const addressOk = normalized === '::1'
    || (normalized.startsWith('::ffff:') ? v4Loopback(normalized.slice('::ffff:'.length)) : v4Loopback(normalized))
  if (!addressOk) return false
  // A forwarding header means a proxy stood in between: both halves of the fence
  // would then describe the proxy, not the caller.
  if (request.headers['cf-connecting-ip'] !== undefined) return false
  if (request.headers['x-forwarded-for'] !== undefined) return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  const hostname = hostUrl.hostname
  const hostOk = hostname === 'localhost' || hostname === '[::1]' || v4Loopback(hostname)
  if (!hostOk) return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function answerJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  response.end(body)
}

async function readJson(request, maxBytes = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`请求体不是合法 JSON：${error && error.message ? error.message : String(error)}`)
  }
}

/**
 * Resolve one target by id and fail with a message the panel can show.
 * @param {string} id
 */
async function requireTarget(id) {
  if (typeof id !== 'string' || id === '') throw new Error('缺少目标 id')
  const store = await readStore()
  const target = findTarget(store, id)
  if (target === undefined) throw new Error(`目标不存在：${id}`)
  return target
}

/**
 * Refuse a distro name this machine does not have, before the row is persisted.
 * A typo otherwise surfaces only at mount time, far away from the form that
 * caused it.
 * @param {string} distro
 */
async function assertDistro(distro) {
  const distros = await listDistros()
  if (distros.length === 0) {
    throw new Error('这台机器上没有可用的 WSL 发行版（用 wsl -l -v 检查 WSL 是否装好）')
  }
  if (!distros.includes(distro)) {
    throw new Error(`没有名为「${distro}」的 WSL 发行版；可用：${distros.join('、')}`)
  }
}

/** 形如 `D:\x` / `D:/x` 的 Windows 盘符绝对路径。 */
const WIN_ABS = /^[A-Za-z]:[\\/]/;

/**
 * The directory a target's workspace should open: the mount point for SSH, the
 * configured root for WSL, the configured folder for local.
 * @param {object} target
 * @param {string} [subpath] - a path relative to that root, chosen in the browser.
 */
function resolveRootPath(target, subpath) {
  const raw = typeof subpath === 'string' ? subpath.trim() : ''
  // An ABSOLUTE path in the target's own namespace is taken as it stands. The
  // folder browser hands back whole paths, and re-joining such a path under the
  // target root would silently open the root instead of the folder that was
  // picked — the exact class of bug that is invisible until the user notices the
  // wrong directory in their new workspace.
  if (raw !== '') {
    // Windows 绝对路径（D:\... 或 D:/...）：在任何宿主上都认出来，
    // 否则 Linux CI 上 path.isAbsolute 判 false，会被重拼到 root 下面。
    if (WIN_ABS.test(raw)) return raw
    if (target.kind === 'local' && path.isAbsolute(raw)) return raw
    if (target.kind === 'wsl') {
      const distro = target.distro && target.distro !== '' ? target.distro : 'Ubuntu'
      if (raw.startsWith('\\\\wsl.localhost\\') || raw.startsWith('\\\\wsl$\\')) return raw
      if (raw.startsWith('/')) return `\\\\wsl.localhost\\${distro}${raw.replace(/\//g, '\\')}`
    }
    if (target.kind === 'ssh' && (raw.startsWith('\\\\') || raw.startsWith('//'))) {
      const normalized = raw.replace(/\\/g, '/')
      const marker = '/mnt/remote/remote-workspace/'
      const at = normalized.indexOf(marker)
      if (at >= 0) {
        const rest = normalized.slice(at + marker.length)
        const slash = rest.indexOf('/')
        const within = slash >= 0 ? rest.slice(slash) : ''
        return windowsPathFor(target, mountDirFor(target)) + within.replace(/\//g, '\\')
      }
    }
  }
  const relative = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  if (target.kind === 'local') {
    return relative === '' ? target.root : path.join(target.root, relative)
  }
  if (target.kind === 'wsl') {
    // A WSL target needs no mount: the distribution's own filesystem is already
    // exposed to Windows under \\wsl.localhost\<distro>\.
    const base = target.root === '/' ? '' : target.root.replace(/\/+$/, '')
    const distro = target.distro && target.distro !== '' ? target.distro : 'Ubuntu'
    const linux = relative === '' ? (base === '' ? '/' : base) : `${base}/${relative}`
    return `\\\\wsl.localhost\\${distro}${linux.replace(/\//g, '\\')}`
  }
  const mounted = windowsPathFor(target, mountDirFor(target))
  const sep = '\\'
  return relative === '' ? mounted : mounted + sep + relative.replace(/\//g, sep)
}

/**
 * List one directory for the panel's folder browser, in the target's own terms.
 * @param {object} target
 * @param {string} [requested] - absolute path in that target's namespace.
 * @param {(target: object) => Promise<object>} mount - mount-on-demand for SSH targets.
 */
async function browseTarget(target, requested, mount) {
  if (target.kind === 'local') {
    const start = requested && requested !== '' ? requested : target.root
    let resolved
    try {
      resolved = await fsp.realpath(start)
    } catch {
      throw new Error(`目录不存在：${start}`)
    }
    const info = await stat(resolved)
    if (!info.isDirectory()) throw new Error(`不是目录：${resolved}`)
    const names = (await readdir(resolved, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right))
      .slice(0, 400)
    const parent = path.dirname(resolved) === resolved ? null : path.dirname(resolved)
    return {
      path: resolved,
      parent,
      entries: names.map((name) => ({ name, path: path.join(resolved, name) })),
    }
  }
  if (target.kind === 'wsl') {
    const start = requested && requested !== '' ? requested : target.root
    return listInsideWsl(target.distro, start)
  }
  // SSH: browse the MOUNTED tree, so the answer is exactly what the workspace
  // would see; a target that is not mounted yet is mounted on demand, because a
  // folder browser that cannot look is useless.
  if (!(await isMounted(target))) await mount(target)
  const mountedRoot = mountDirFor(target)
  let relative = ''
  if (typeof requested === 'string' && requested !== '') {
    // The panel may hand back either the mount path or the UNC path it was given.
    // Compare on normalized slashes instead of a regex: the UNC prefix is two
    // literal backslashes and a regex for it is one escaping mistake away from
    // silently never matching (which made every subfolder open the mount root).
    const normalized = requested.replace(/\\/g, '/')
    if (normalized.startsWith(mountedRoot)) {
      relative = normalized.slice(mountedRoot.length)
    } else if (normalized.startsWith('//wsl.localhost/') || normalized.startsWith('//wsl$/')) {
      const marker = '/mnt/remote/remote-workspace/'
      const at = normalized.indexOf(marker)
      if (at >= 0) {
        const rest = normalized.slice(at + marker.length)
        const slash = rest.indexOf('/')
        relative = slash >= 0 ? rest.slice(slash) : ''
      }
    }
  }
  // A Linux path that ends up outside the mount point cannot be reached: say so
  // instead of silently answering with the mount root, which made "go up" a
  // no-op loop the user could not escape.
  const outside = relative.split('/').reduce((depth, part) => {
    if (part === '' || part === '.') return depth
    return part === '..' ? depth - 1 : depth + 1
  }, 0) < 0
  if (outside) throw new Error('已经到挂载根目录了，不能再往上')
  const listing = await listInsideWsl(target.distro, mountedRoot + relative)
  // Report paths in Windows terms, because that is what the workspace will store.
  // A path that falls OUTSIDE the mount point has no Windows spelling here, and
  // reporting the mount root for it would make "go up" a no-op loop.
  const windowsRoot = windowsPathFor(target, mountedRoot)
  const toWindows = (linuxPath) => (linuxPath === mountedRoot || linuxPath.startsWith(`${mountedRoot}/`)
    ? windowsRoot + linuxPath.slice(mountedRoot.length).replace(/\//g, '\\')
    : null)
  return {
    path: toWindows(listing.path),
    parent: listing.parent === null ? null : toWindows(listing.parent),
    entries: listing.entries.map((entry) => ({ name: entry.name, path: toWindows(entry.path) })),
  }
}

/**
 * Mount (SSH only) and register a workspace over the target's folder.
 * @param {object} ctx - host context carrying `workspaceController`.
 * @param {object} target
 * @param {string} [subpath]
 * @param {string} [title]
 * @param {(target: object) => Promise<object>} mount - mount-on-demand for SSH targets.
 */
async function createWorkspaceOn(ctx, target, subpath, title, mount) {
  if (target.kind === 'ssh') await mount(target)
  const workspacePath = resolveRootPath(target, subpath)
  // `realpath` is what the workspace identity uses, so a path that does not
  // resolve must fail HERE with a readable reason rather than inside the
  // controller as a bare ENOENT.
  try {
    await fsp.realpath(workspacePath)
  } catch {
    throw new Error(`路径无法访问：${workspacePath}${target.kind === 'ssh' ? '（先挂载目标）' : ''}`)
  }
  const controller = ctx.workspaceController
  if (controller === undefined || controller === null) {
    throw new Error('这个 Host 没有 workspaceController，无法创建工作区')
  }
  const created = await controller.create({ path: workspacePath })
  const workspace = created.workspace
  const wanted = typeof title === 'string' ? title.trim() : ''
  if (wanted !== '' && wanted !== workspace.title) {
    try {
      const renamed = await controller.rename({ workspaceId: workspace.workspaceId, title: wanted })
      return { workspace: renamed.workspace, created: created.created }
    } catch (error) {
      // A rename collision must not lose the workspace that was just created.
      return { workspace, created: created.created, warning: `工作区已创建，但改名失败：${error && error.message ? error.message : String(error)}` }
    }
  }
  return { workspace, created: created.created }
}

// --------------------------------------------------------------------- tools

/**
 * The tools are deliberately few: every one of them is something the panel
 * cannot do for a conversation, and each takes a target id it can look up.
 */

function textCard(title) {
  return { card: 'generic', title }
}

function createListTool() {
  return {
    name: 'remote_list',
    description:
      'List the 远程配置 targets (local folders, WSL distributions, SSH servers) with their mount state '
      + 'and the Windows path each one exposes. Use it before opening a workspace on a remote folder.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                kind: { type: 'string' },
                path: { type: 'string' },
                mounted: { type: 'boolean' },
              },
              required: ['id', 'label', 'kind', 'path'],
            },
          },
        },
        required: ['targets'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.targets.length === 0
          ? '还没有配置任何目标。在侧边栏的「远程配置」面板里添加一个。'
          : value.targets.map((entry) => `${entry.label}（${entry.kind}）→ ${entry.path}${entry.mounted ? ' [已挂载]' : ''}`).join('\n'),
      }],
    },
    async execute() {
      const store = await readStore()
      const targets = []
      for (const target of store.targets) {
        targets.push({
          id: target.id,
          label: target.label,
          kind: target.kind,
          path: resolveRootPath(target, ''),
          mounted: target.kind === 'ssh' ? await isMounted(target) : true,
        })
      }
      return { targets }
    },
    presentCall: (args) => textCard('列出远程目标'),
  }
}

function createOpenWorkspaceTool(ctx, mount) {
  return {
    name: 'remote_open_workspace',
    description:
      'Mount a 远程配置 target if needed and register a DSH workspace whose cwd is that folder. '
      + 'The target id comes from remote_list; `subpath` is a folder inside the target root.',
    parameters: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '目标 id（来自 remote_list）' },
        subpath: { type: 'string', description: '目标根目录下的子目录（可选）' },
        title: { type: 'string', description: '工作区标题（可选，默认用目录名）' },
      },
      required: ['targetId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workspaceId: { type: 'string' },
          path: { type: 'string' },
          title: { type: 'string' },
          created: { type: 'boolean' },
        },
        required: ['workspaceId', 'path', 'title', 'created'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.created ? '已创建' : '已存在'}工作区「${value.title}」→ ${value.path}`,
      }],
    },
    async execute(args) {
      if (typeof args.targetId !== 'string' || args.targetId === '') {
        throw new Error('remote_open_workspace: targetId 必须是非空字符串')
      }
      const target = await requireTarget(args.targetId)
      const result = await createWorkspaceOn(ctx, target, args.subpath, args.title, mount)
      return {
        workspaceId: String(result.workspace.workspaceId),
        path: result.workspace.path,
        title: result.workspace.title,
        created: result.created === true,
      }
    },
    presentCall: (args) => textCard(`打开工作区 ${args.targetId}`),
  }
}

function createExecTool(mount) {
  return {
    name: 'remote_exec',
    description:
      'Run one bash command inside a 远程配置 target: in its WSL distribution (WSL targets), or in the mounted '
      + 'tree of an SSH target. Local targets are refused — use the normal shell tool for this machine.',
    parameters: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '目标 id（来自 remote_list）' },
        command: { type: 'string', description: '要执行的 bash 命令' },
        cwd: { type: 'string', description: '在该目标内的工作目录（可选，默认目标根目录）' },
      },
      required: ['targetId', 'command'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'number' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
        },
        required: ['code'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.stdout ? value.stdout : ''}${value.stderr ? `\n[stderr] ${value.stderr}` : ''}\n(exit ${value.code})`,
      }],
    },
    async execute(args) {
      if (typeof args.command !== 'string' || args.command.trim() === '') {
        throw new Error('remote_exec: command 必须是非空字符串')
      }
      const target = await requireTarget(args.targetId)
      if (target.kind === 'local') {
        throw new Error('remote_exec 不支持本地目标：本地命令请用普通的 shell 工具')
      }
      if (target.kind === 'ssh' && !(await isMounted(target))) await mount(target)
      const dir = typeof args.cwd === 'string' && args.cwd !== ''
        ? args.cwd
        : (target.kind === 'ssh' ? mountDirFor(target) : target.root)
      const script = `cd ${shq(dir)} || { echo "no such directory: ${dir}" >&2; exit 2; }\n${args.command}\n`
      const result = await runWslScript(script, { distro: target.distro, root: false, timeoutMs: 120_000 })
      return {
        code: typeof result.code === 'number' ? result.code : -1,
        stdout: result.stdout.slice(0, 40_000),
        stderr: result.stderr.slice(0, 8_000),
      }
    },
    presentCall: (args) => textCard(`在 ${args.targetId} 执行命令`),
  }
}

// ---------------------------------------------------------------------- apply

export const name = 'remote-workspace'
export const inject = ['tools']

/**
 * Test-only surface (tools/smoke-remote-workspace.mjs): the pure helpers the
 * routes are built from. Not part of the plugin contract — nothing outside the
 * smoke test should import this.
 */
export const internals = {
  isLoopbackRequest,
  resolveRootPath,
  browseTarget,
  createWorkspaceOn,
}

/**
 * 远程配置: one panel's worth of Host functionality.
 * @param {object} ctx - the plugin context.
 */
export function apply(ctx) {
  // -------------------------------------------------- optional secret custody
  //
  // `ctx.inject(deps, cb)` only runs cb when the dependency is actually mounted,
  // which is exactly the semantics wanted here: a host with a credential
  // provider stores SSHPasswords there, a bare host keeps them in the 0600
  // target store. Accessing `ctx.credentials` directly would throw on a host
  // without the service (cordis refuses service reads outside `inject`).
  let credentials
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['credentials'], (scope) => {
        credentials = scope.credentials
      })
    } catch (error) {
      console.warn('dsh-remote-workspace: 凭据服务不可用，密码会退回插件自己的存储', error)
    }
  }

  /** Mount (SSH only) with the password resolved from wherever it is kept. */
  const mountTarget = async (target) => {
    if (target.kind !== 'ssh') return undefined
    const password = await resolvePassword(credentials, target)
    return ensureMount(target, { password })
  }

  // ------------------------------------------------------------------ tools
  const tools = [
    () => createListTool(),
    () => createOpenWorkspaceTool(ctx, mountTarget),
    () => createExecTool(mountTarget),
  ]
  if (ctx.tools !== undefined && ctx.tools !== null && typeof ctx.tools.register === 'function') {
    for (const factory of tools) {
      try {
        const disposer = ctx.tools.register(factory())
        if (typeof ctx.effect === 'function') ctx.effect(() => disposer, 'remote-workspace: tool')
      } catch (error) {
        console.error('dsh-remote-workspace: 注册工具失败', error)
      }
    }
  }

  // ----------------------------------------------------------------- routes
  //
  // Published lazily: a Host without `webServer` (a headless run) must still mount
  // the tools above.
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['webServer'], (inner) => {
      const webServer = inner.webServer
      if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return
      const publish = (routePath, handler, label) => {
        try {
          const disposer = webServer.register({ kind: 'exact', path: routePath, handler })
          if (typeof inner.effect === 'function') inner.effect(() => disposer, label)
        } catch (error) {
          console.error(`dsh-remote-workspace: 注册路由 ${routePath} 失败`, error)
        }
      }

      // One envelope: the fence, the method check, and the error-to-JSON shape are
      // identical for every route, so a throw in a handler becomes a readable
      // `{ error }` the panel shows instead of a dead connection.
      const route = (method, handler) => async (request, response) => {
        if (!isLoopbackRequest(request)) {
          answerJson(response, 403, { error: 'forbidden: 仅限本机访问' })
          return
        }
        if (request.method !== method) {
          answerJson(response, 405, { error: `method not allowed: ${request.method}` })
          return
        }
        try {
          const payload = await handler(request, response)
          if (payload !== undefined) answerJson(response, 200, payload)
        } catch (error) {
          const message = error && error.message ? error.message : String(error)
          answerJson(response, 200, { error: message })
        }
      }

      // State the panel renders on open: every target (secrets removed), the WSL
      // distributions to choose from, and where the store lives. When an SSH
      // target exists, the mounting distro's capability report rides along so a
      // missing sshfs is visible before anyone types a password.
      publish(`${API}/state`, route('GET', async () => {
        const store = await readStore()
        const distros = await listDistros()
        const targetStates = []
        let capabilityDistro
        for (const target of store.targets) {
          if (target.kind === 'ssh' && capabilityDistro === undefined) capabilityDistro = target.distro
          targetStates.push({
            ...publicTarget(target),
            mounted: target.kind === 'ssh' ? await isMounted(target) : true,
            path: resolveRootPath(target, ''),
            mountPoint: target.kind === 'ssh' ? mountDirFor(target) : null,
          })
        }
        return {
          targets: targetStates,
          distros,
          store: storePath(),
          // Preflight only means something when WSL exists at all: without a
          // distro the panel should say "install WSL", not "install sshfs".
          capabilities: capabilityDistro === undefined || distros.length === 0
            ? null
            : await preflight(capabilityDistro),
          secretStorage: credentials === undefined || credentials === null ? 'file' : 'credentials',
        }
      }), 'remote-workspace: 状态')

      // Create or update one target. A blank `id` means "new".
      publish(`${API}/targets`, route('POST', async (request) => {
        const body = await readJson(request)
        const raw = body && body.target ? body.target : body
        const store = await readStore()
        const existing = raw && typeof raw.id === 'string' && raw.id !== ''
          ? findTarget(store, raw.id)
          : undefined
        // The panel never receives the stored password, so a blank field on an
        // edit means "keep the one you already have". Without this, renaming a
        // target would demand the user retype the password — and validateTarget
        // (rightly) refuses an empty one for password auth.
        const keptPassword = existing !== undefined && existing.kind === 'ssh'
          ? await resolvePassword(credentials, existing)
          : ''
        const target = validateTarget(raw, { hasPassword: keptPassword !== '' })
        if (target.kind === 'wsl' || target.kind === 'ssh') await assertDistro(target.distro)
        if (target.kind === 'ssh') {
          const typed = typeof raw.password === 'string' ? raw.password : ''
          if (typed !== '') {
            // New secret: the provider keeps it if one is mounted, otherwise the
            // 0600 target store does.
            const stored = await storePassword(credentials, target.id, typed)
            target.password = stored.password
            target.secret = stored.scope
          } else if (existing !== undefined && existing.kind === 'ssh') {
            // No new secret: preserve both the custody and the local copy.
            target.password = typeof existing.password === 'string' ? existing.password : ''
            target.secret = secretScopeOf(existing)
          }
          // Switching to key auth retires the password: keeping a secret no code
          // path will read is a liability, not a convenience.
          if (target.authKind === 'key' && (target.password !== '' || target.secret !== '')) {
            await forgetPassword(credentials, target.id)
            target.password = ''
            target.secret = ''
          }
        }
        await writeStore(upsertTarget(store, target))
        return { target: publicTarget(target) }
      }), 'remote-workspace: 保存目标')

      publish(`${API}/targets/delete`, route('POST', async (request) => {
        const body = await readJson(request)
        const target = await requireTarget(body.id)
        // Unmount before forgetting the target: an orphaned sshfs mount would keep
        // the connection alive with no UI left to release it.
        if (target.kind === 'ssh') {
          try { await unmount(target) } catch { /* the mount may already be gone */ }
          await forgetPassword(credentials, target.id)
        }
        const store = await readStore()
        await writeStore(removeTarget(store, target.id))
        return { deleted: true }
      }), 'remote-workspace: 删除目标')

      publish(`${API}/mount`, route('POST', async (request) => {
        const body = await readJson(request)
        const target = await requireTarget(body.id)
        if (target.kind !== 'ssh') return { mounted: true, path: resolveRootPath(target, ''), mountPoint: null }
        const mounted = await mountTarget(target)
        return { mounted: true, path: mounted.windowsPath, mountPoint: mounted.dir }
      }), 'remote-workspace: 挂载')

      publish(`${API}/unmount`, route('POST', async (request) => {
        const body = await readJson(request)
        const target = await requireTarget(body.id)
        if (target.kind !== 'ssh') return { mounted: false, mountPoint: null }
        await unmount(target)
        return { mounted: false, mountPoint: null }
      }), 'remote-workspace: 卸载')

      publish(`${API}/browse`, route('GET', async (request) => {
        const url = new URL(String(request.url ?? '/'), 'http://localhost')
        const target = await requireTarget(url.searchParams.get('target') ?? '')
        const requested = url.searchParams.get('path') ?? ''
        return browseTarget(target, requested, mountTarget)
      }), 'remote-workspace: 浏览目录')

      // Create the workspace. This is the whole point of the plugin: the Host
      // registers a workspace over a path that lives on another machine.
      publish(`${API}/workspace`, route('POST', async (request) => {
        const body = await readJson(request)
        const target = await requireTarget(body.id)
        const result = await createWorkspaceOn(ctx, target, body.subpath, body.title, mountTarget)
        return {
          workspaceId: String(result.workspace.workspaceId),
          path: result.workspace.path,
          title: result.workspace.title,
          created: result.created === true,
          warning: result.warning ?? null,
        }
      }), 'remote-workspace: 创建工作区')

      // Facts for the panel's「复制信息」: versions and the resolved store path. No
      // host names, no credentials.
      publish(`${API}/info`, route('GET', async () => ({
        name: 'dsh-remote-workspace',
        platform: process.platform,
        store: storePath(),
        targets: (await readStore()).targets.length,
      })), 'remote-workspace: 自身信息')
    })
  } catch (error) {
    console.warn('dsh-remote-workspace: 无法发布路由（缺少 webServer）', error)
  }
}
