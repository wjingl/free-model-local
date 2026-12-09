// Target store for the 远程配置 plugin.
//
// One JSON file under $DSH_HOME holds every configured target: a local folder, a
// folder inside a WSL distribution, or a folder on an SSH host reached through an
// sshfs mount inside WSL (the only mechanism found on this machine that yields a
// REAL Windows path for a remote tree — see lib/mount.js).
//
// The file is written atomically (tmp + rename) so a crash never leaves a
// half-written store, and it is read on every operation instead of being cached:
// targets are edited from the panel, and a stale in-memory copy would silently
// undo the user's edit.

import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** `$DSH_HOME` wins, else `~/.dsh` — the same resolution the rest of the profile uses. */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(homedir(), '.dsh')
}

export function storePath() {
  return path.join(dshHome(), 'dsh-remote.json')
}

const EMPTY = { version: 1, targets: [] }

/** Read the store, tolerating a missing file (first run) and reporting corrupt JSON. */
export async function readStore() {
  const file = storePath()
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ...EMPTY, targets: [] }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error && error.message ? error.message : String(error)}`)
  }
  const targets = Array.isArray(parsed && parsed.targets) ? parsed.targets.filter(isTargetLike) : []
  return { version: 1, targets: targets.map(normalizeTarget) }
}

/**
 * Write the store atomically, at 0600.
 *
 * The file can hold an SSH password when no credential provider is mounted
 * (lib/secret.js explains when), so it is created owner-read/write only. The
 * chmod after the rename covers platforms where the rename keeps the temp
 * file's mode but umask made it wider than requested.
 */
export async function writeStore(next) {
  const file = storePath()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify({ version: 1, targets: next.targets ?? [] }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  await fsp.chmod(tmp, 0o600).catch(() => { /* Windows: ACLs already scope the file to the user */ })
  await fsp.rename(tmp, file)
}

function isTargetLike(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.id === 'string' && value.id !== ''
}

/** New ids are stable enough to survive a reload and short enough to read in a mount path. */
export function newTargetId() {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Coerce one stored target into the exact shape the rest of the plugin expects.
 * Unknown kinds collapse to 'local' so a hand-edited file never crashes the panel.
 */
export function normalizeTarget(raw) {
  const kind = raw.kind === 'ssh' || raw.kind === 'wsl' ? raw.kind : 'local'
  const label = typeof raw.label === 'string' && raw.label.trim() !== '' ? raw.label.trim() : raw.id
  const base = { id: raw.id, kind, label }
  if (kind === 'local') {
    return { ...base, root: typeof raw.root === 'string' ? raw.root : '' }
  }
  if (kind === 'wsl') {
    return {
      ...base,
      distro: typeof raw.distro === 'string' && raw.distro !== '' ? raw.distro : 'Ubuntu',
      root: typeof raw.root === 'string' && raw.root !== '' ? raw.root : '/',
    }
  }
  return {
    ...base,
    host: typeof raw.host === 'string' ? raw.host : '',
    port: Number.isInteger(raw.port) && raw.port > 0 ? raw.port : 22,
    user: typeof raw.user === 'string' ? raw.user : '',
    authKind: raw.authKind === 'key' ? 'key' : 'password',
    password: typeof raw.password === 'string' ? raw.password : '',
    // 'credentials' | 'file' | '' — where the password (if any) actually lives;
    // see lib/secret.js. Kept in the record so the panel can describe custody
    // without ever receiving the secret.
    secret: typeof raw.secret === 'string' ? raw.secret : (typeof raw.password === 'string' && raw.password !== '' ? 'file' : ''),
    keyPath: typeof raw.keyPath === 'string' ? raw.keyPath : '',
    remoteRoot: typeof raw.remoteRoot === 'string' && raw.remoteRoot !== '' ? raw.remoteRoot : '/home',
    distro: typeof raw.distro === 'string' && raw.distro !== '' ? raw.distro : 'Ubuntu',
  }
}

/**
 * Validate a target payload coming from the panel. Every failure names the field,
 * because the panel shows the message verbatim under the form.
 *
 * @param {object} raw - the panel's payload.
 * @param {{ hasPassword?: boolean }} [options] - `hasPassword` lets an edit leave
 *   the password field blank: the panel never receives the stored secret, so a
 *   blank field means "keep the one you already have", not "no password".
 */
export function validateTarget(raw, options = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('目标必须是对象')
  const kind = raw.kind
  if (kind !== 'local' && kind !== 'wsl' && kind !== 'ssh') {
    throw new Error(`kind 必须是 local、wsl 或 ssh（收到 ${JSON.stringify(kind)}）`)
  }
  const label = typeof raw.label === 'string' ? raw.label.trim() : ''
  if (label === '') throw new Error('名称不能为空')
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : newTargetId()
  if (kind === 'local') {
    const root = typeof raw.root === 'string' ? raw.root.trim() : ''
    if (root === '') throw new Error('本地目录不能为空')
    return normalizeTarget({ id, kind, label, root })
  }
  if (kind === 'wsl') {
    const root = typeof raw.root === 'string' && raw.root.trim() !== '' ? raw.root.trim() : '/'
    if (!root.startsWith('/')) throw new Error('WSL 目录必须是绝对 Linux 路径（以 / 开头）')
    const distro = typeof raw.distro === 'string' ? raw.distro.trim() : ''
    if (distro === '') throw new Error('请填写 WSL 发行版')
    return normalizeTarget({ id, kind, label, distro, root })
  }
  const host = typeof raw.host === 'string' ? raw.host.trim() : ''
  if (host === '') throw new Error('主机地址不能为空')
  const user = typeof raw.user === 'string' ? raw.user.trim() : ''
  if (user === '') throw new Error('用户名不能为空')
  const port = raw.port === undefined || raw.port === '' ? 22 : Number(raw.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('端口必须是 1-65535 的整数')
  const authKind = raw.authKind === 'key' ? 'key' : 'password'
  const typedPassword = typeof raw.password === 'string' ? raw.password : ''
  if (authKind === 'password' && typedPassword === '' && options.hasPassword !== true) {
    throw new Error('密码认证需要填写密码')
  }
  if (authKind === 'key' && (typeof raw.keyPath !== 'string' || raw.keyPath.trim() === '')) {
    throw new Error('密钥认证需要填写私钥路径')
  }
  const remoteRoot = typeof raw.remoteRoot === 'string' && raw.remoteRoot.trim() !== ''
    ? raw.remoteRoot.trim()
    : '/home'
  if (!remoteRoot.startsWith('/')) throw new Error('远端目录必须是绝对 Linux 路径（以 / 开头）')
  const distro = typeof raw.distro === 'string' ? raw.distro.trim() : ''
  if (distro === '') throw new Error('请填写挂载用的 WSL 发行版')
  return normalizeTarget({
    id, kind, label, host, port, user, authKind,
    password: typedPassword, keyPath: raw.keyPath, remoteRoot,
    distro,
  })
}

/** Insert or replace one target, preserving order. */
export function upsertTarget(store, target) {
  const targets = store.targets.slice()
  const at = targets.findIndex((entry) => entry.id === target.id)
  if (at >= 0) targets[at] = target
  else targets.push(target)
  return { version: 1, targets }
}

export function removeTarget(store, id) {
  return { version: 1, targets: store.targets.filter((entry) => entry.id !== id) }
}

export function findTarget(store, id) {
  return store.targets.find((entry) => entry.id === id)
}

/**
 * A storable copy for the browser: the password never leaves the Host.
 * The panel shows a "已保存" placeholder instead, and `hasPassword` says whether
 * one exists at all — including the case where a credential provider holds it
 * and this record carries no local copy.
 */
export function publicTarget(target) {
  if (target.kind !== 'ssh') return target
  const { password, ...rest } = target
  return {
    ...rest,
    hasPassword: typeof password === 'string' && password !== '' ? true : rest.secret === 'credentials',
  }
}
