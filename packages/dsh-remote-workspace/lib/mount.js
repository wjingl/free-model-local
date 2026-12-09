// WSL / sshfs plumbing for 远程配置.
//
// Why this file exists: on this machine there is no SSHFS-Win and no WinFsp
// (`C:\Program Files\SSHFS-Win` absent, WinFsp absent), so a remote SSH tree
// cannot be mounted natively onto a Windows drive letter. What DOES work, and
// was measured on this machine, is the reverse: sshfs inside WSL2, mounted at
// /mnt/remote/<id>, which Windows exposes at
// \\wsl.localhost\<distro>\mnt\remote\<id> — a real path that
// `fs.readdir`, `process.chdir`, a child process `cwd` and file writes all
// accept (all four were verified before this file was written).
//
// Every WSL call pipes its script on stdin (`wsl.exe -- bash -s`). That avoids
// the Windows-to-WSL argument quoting problem entirely: no path is ever
// re-parsed by the Windows command line, so a password or a path containing a
// space cannot be mangled or leak into a process list as an argument.

import { spawn } from 'node:child_process'

/** The distro list, decoded from the UTF-16LE that `wsl.exe -l -q` emits. */
export function listDistros() {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('wsl.exe', ['-l', '-q'], { windowsHide: true })
    } catch {
      // spawn can throw synchronously (EPERM under a sandbox that forbids piped
      // stdio, or a missing wsl.exe). This list is advisory — the panel must still
      // render its saved targets instead of failing with "spawn EPERM".
      resolve([])
      return
    }
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('error', () => resolve([]))
    child.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf16le').replace(/\u0000/g, '')
      const names = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      resolve(names)
    })
  })
}

/**
 * Run a bash script INSIDE the distro with the given user and return its output.
 * `root` is the default because mounting sshfs needs FUSE plus a real /dev/fuse,
 * and the distro's default user cannot mount for another owner without it.
 * @param {string} script - bash source; it is delivered on stdin, never as argv.
 * @param {{ distro?: string, root?: boolean, timeoutMs?: number, env?: Record<string, string> }} [options]
 *   `env` is passed as the child's environment, so a secret it carries reaches the
 *   script through an environment variable instead of a command-line argument —
 *   arguments of a `wsl.exe` child are visible in the Windows process list.
 */
export function runWslScript(script, options = {}) {
  const distro = options.distro
  const asRoot = options.root !== false
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60_000
  const env = options.env && typeof options.env === 'object'
    ? { ...process.env, ...options.env }
    : process.env
  if (options.env && typeof options.env === 'object') {
    // WSL does NOT forward a Windows environment variable into the Linux process on
    // its own: only names listed in WSLENV are shared (verified on this machine —
    // without it the script printed `unset`, with `WSLENV=DSH_REMOTE_PASSWORD` it
    // printed the value). Without this the sshfs step would read an empty password
    // and fail with a misleading "permission denied".
    const names = Object.keys(options.env).filter((name) => name !== '')
    if (names.length > 0) {
      const existing = typeof process.env.WSLENV === 'string' && process.env.WSLENV !== ''
        ? process.env.WSLENV.split(':')
        : []
      env.WSLENV = [...new Set([...existing, ...names])].join(':')
    }
  }
  const args = []
  if (distro !== undefined && distro !== '') args.push('-d', distro)
  if (asRoot) args.push('-u', 'root')
  args.push('--', 'bash', '-s')
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawn('wsl.exe', args, { windowsHide: true, env })
    } catch (error) {
      done({ code: -1, stdout: '', stderr: String(error && error.message ? error.message : error) })
      return
    }
    const out = []
    const err = []
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      done({ code: -2, stdout: Buffer.concat(out).toString('utf8'), stderr: `超时（${timeoutMs} ms）` })
    }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', (chunk) => out.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => err.push(Buffer.from(chunk)))
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ code: -1, stdout: '', stderr: String(error && error.message ? error.message : error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({
        code: code === null ? -1 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
    child.stdin.on('error', () => { /* the script may exit before reading all of stdin */ })
    child.stdin.end(script, 'utf8')
  })
}

/** Single-quote one value for bash. */
export function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** The mount directory inside the distro for one target. */
export function mountDirFor(target) {
  return `/mnt/remote/remote-workspace/${target.id}`
}

/** Parent directory of every mount point; created before the first mount. */
export const MOUNT_ROOT = '/mnt/remote/remote-workspace'

/** The Windows path that reaches the same directory. */
export function windowsPathFor(target, dir) {
  const distro = target.distro && target.distro !== '' ? target.distro : 'Ubuntu'
  return `\\\\wsl.localhost\\${distro}${dir.replace(/\//g, '\\')}`
}

/**
 * What the mounting distro needs: an sshfs binary and a usable /dev/fuse.
 * The panel shows the result so a missing package is a readable line instead of
 * a mount failure after the user typed a password.
 * @param {string} [distro]
 * @returns {Promise<{ sshfs: boolean, fuse: boolean }>}
 */
export async function preflight(distro) {
  const script = [
    'set -u',
    'command -v sshfs >/dev/null 2>&1 && echo "SSHFS yes" || echo "SSHFS no"',
    '[ -e /dev/fuse ] && echo "FUSE yes" || echo "FUSE no"',
  ].join('\n')
  const result = await runWslScript(script, { distro, root: false, timeoutMs: 20_000 })
  const text = result.stdout
  return {
    sshfs: /SSHFS yes/.test(text),
    fuse: /FUSE yes/.test(text),
  }
}

/**
 * Copy one Windows private key into root's `~/.ssh` and return its Linux path.
 *
 * `IdentityFile` cannot point straight at `/mnt/c/...`: ssh refuses a key whose
 * mode it cannot trust (NTFS maps to something like 0777), and root's access to
 * the user's profile is an ACL question rather than a mode question. One 0600
 * copy inside the distro removes both problems.
 * @param {object} target - an SSH target with `authKind === 'key'`.
 * @returns {Promise<string>} the key path inside the distro.
 */
export async function stageKey(target) {
  const source = await windowsPathToWsl(target.keyPath, target.distro)
  const destination = `/root/.ssh/dsh-remote-${target.id}`
  const script = [
    'set -u',
    'mkdir -p /root/.ssh && chmod 700 /root/.ssh',
    `SRC=${shq(source)}`,
    `DST=${shq(destination)}`,
    '[ -f "$SRC" ] || { echo "KEY_MISSING $SRC" >&2; exit 30; }',
    'cat "$SRC" > "$DST" || exit 31',
    'chmod 600 "$DST" || exit 32',
    'echo "KEY_OK $DST"',
  ].join('\n')
  const result = await runWslScript(script, { distro: target.distro, timeoutMs: 30_000 })
  if (!/KEY_OK/.test(result.stdout)) {
    const detail = (result.stderr || result.stdout || `exit ${result.code}`).trim()
    if (/KEY_MISSING/.test(detail)) {
      throw new Error(`私钥在 WSL 里读不到：${source}（检查路径是否写错，或该文件是否允许当前用户读取）`)
    }
    throw new Error(`无法准备私钥：${detail.split('\n').slice(-2).join(' ')}`)
  }
  return destination
}

/** Whether one directory is currently a mount point inside the distro. */
export async function isMounted(target) {
  const dir = mountDirFor(target)
  const result = await runWslScript(`mount | grep -F ${shq(` on ${dir} `)} >/dev/null 2>&1 && echo YES || echo NO`,
    { distro: target.distro })
  return result.stdout.trim() === 'YES'
}

/**
 * Mount the target's remote root with sshfs and return the Windows path that
 * reaches it. Idempotent: an existing mount of the same remote is reused.
 *
 * Options that are not optional in practice on this machine:
 *   - `-p <port>`: the panel has always offered a port; without this it was
 *     silently ignored and every mount went to 22.
 *   - `IdentityFile` + `IdentitiesOnly` + `BatchMode` for key auth, pointing at
 *     the copy `stageKey` made inside the distro (see its comment).
 *   - `password_stdin` fed by a here-string for password auth, so the secret
 *     never becomes a `wsl.exe` argument visible in the Windows process list.
 *   - `UserKnownHostsFile=/dev/null` because root in the distro has no trust
 *     entry for the host; `allow_other` so the distro's default user (not just
 *     root) can traverse the mount, which is what makes the WSL-side path
 *     readable to the Windows host over `\\wsl.localhost`.
 *
 * @param {object} target - the stored SSH target.
 * @param {{ password?: string }} [options] - the resolved secret (lib/secret.js).
 */
export async function ensureMount(target, options = {}) {
  if (target.kind !== 'ssh') throw new Error('只有 SSH 目标需要挂载')
  const password = typeof options.password === 'string' ? options.password : ''
  const dir = mountDirFor(target)
  const port = Number.isInteger(target.port) && target.port > 0 ? target.port : 22
  const remote = `${target.user}@${target.host}:${target.remoteRoot}`
  // Only a newline can break the password path: it is delivered as an
  // environment value and printed with `printf '%s'`, so quotes, `$`, backticks
  // and backslashes all arrive byte-for-byte and are NOT shell-parsed.
  if (password.includes('\n') || password.includes('\r')) {
    throw new Error('密码包含换行符，无法传给 sshfs')
  }
  const usingKey = target.authKind === 'key'
  const keyInWsl = usingKey ? await stageKey(target) : ''

  const common = [
    `-p ${port}`,
    '-o StrictHostKeyChecking=no',
    '-o UserKnownHostsFile=/dev/null',
    '-o allow_other',
    '-o reconnect',
    '-o ServerAliveInterval=15',
    '-o ServerAliveCountMax=3',
    '-o idmap=user',
    '-o ConnectTimeout=15',
  ].join(' ')

  const script = [
    'set -u',
    `MNT=${shq(dir)}`,
    `REMOTE=${shq(remote)}`,
    // Preflight first: "sshfs: command not found" as a mount failure looks like
    // a credentials problem and sends people down the wrong path.
    'command -v sshfs >/dev/null 2>&1 || { echo "NO_SSHFS" >&2; exit 20; }',
    '[ -e /dev/fuse ] || { echo "NO_FUSE" >&2; exit 21; }',
    `mkdir -p ${shq(MOUNT_ROOT)}`,
    // allow_other is refused unless fuse.conf opts in. Writing it is idempotent
    // and scoped to the mounting distro only.
    'if [ ! -f /etc/fuse.conf ] || ! grep -qE "^[[:space:]]*user_allow_other" /etc/fuse.conf; then',
    '  echo "user_allow_other" >> /etc/fuse.conf 2>/dev/null || true',
    'fi',
    'mkdir -p "$MNT"',
    // Already mounted on the same remote: nothing to do, and unmount/remount would
    // drop every open handle the editor holds.
    `if mount | grep -F " on $MNT " | grep -q -F "$REMOTE"; then echo "ALREADY $MNT"; exit 0; fi`,
    // A stale mount (server gone, fuse still busy) points at the same directory but a
    // dead remote; clear it or the new mount lands on top and reads fail.
    'if mount | grep -F " on $MNT " >/dev/null 2>&1; then fusermount -u "$MNT" 2>/dev/null || umount -l "$MNT" 2>/dev/null || true; fi',
    'mkdir -p /root/.ssh && chmod 700 /root/.ssh',
    usingKey
      ? `sshfs -o IdentityFile=${shq(keyInWsl)} -o IdentitiesOnly=yes -o PreferredAuthentications=publickey -o BatchMode=yes ${common} "$REMOTE" "$MNT"`
      : `printf '%s\\n' "$DSH_REMOTE_PASSWORD" | sshfs -o password_stdin ${common} "$REMOTE" "$MNT"`,
    'STATUS=$?',
    'if [ $STATUS -ne 0 ]; then echo "SSHFS_FAILED $STATUS" >&2; exit $STATUS; fi',
    'sleep 1',
    'if ! mount | grep -F " on $MNT " >/dev/null 2>&1; then echo "MOUNT_MISSING" >&2; exit 9; fi',
    'if ! ls "$MNT" >/dev/null 2>&1; then',
    '  echo "MOUNT_EMPTY" >&2; fusermount -u "$MNT" 2>/dev/null || true; exit 10',
    'fi',
    'echo "MOUNTED $MNT"',
  ].join('\n')

  const result = await runWslScript(script, {
    distro: target.distro,
    timeoutMs: 90_000,
    env: { DSH_REMOTE_PASSWORD: usingKey ? '' : password },
  })
  const out = result.stdout.trim()
  if (result.code !== 0 || !/^MOUNTED |^ALREADY /.test(out)) {
    const detail = (result.stderr || out || `exit ${result.code}`).trim()
    throw new Error(describeMountFailure(detail, target))
  }
  return { dir, windowsPath: windowsPathFor(target, dir), mounted: true }
}

/**
 * Turn the script's sentinel output into something a user can act on.
 * Exported because it is pure: the smoke test asserts the hints without needing
 * a real sshfs mount.
 * @param {string} detail - stderr (or stdout) from the mount script.
 * @param {object} target - for the distro name in hints.
 * @returns {string}
 */
export function describeMountFailure(detail, target) {
  const distro = target.distro || 'Ubuntu'
  if (/NO_SSHFS/.test(detail)) {
    return `WSL 发行版 ${distro} 里没有 sshfs。先在 Windows 终端执行：wsl -d ${distro} -u root -- apt-get update && wsl -d ${distro} -u root -- apt-get install -y sshfs`
  }
  if (/NO_FUSE/.test(detail)) {
    return `${distro} 里没有 /dev/fuse（FUSE 不可用）。确认这是 WSL2（wsl -l -v）并安装 fuse3：wsl -d ${distro} -u root -- apt-get install -y fuse3`
  }
  if (/MOUNT_EMPTY/.test(detail)) {
    return '挂载点建好了但读不到内容：通常是密码错误、私钥不对，或远端目录不存在'
  }
  if (/MOUNT_MISSING/.test(detail)) {
    return 'sshfs 退出码是 0 但挂载点不存在：检查远端目录权限与 sshfs 版本'
  }
  if (/Permission denied|publickey,password|no mutual signature/i.test(detail)) {
    return `认证失败：${detail.split('\n').slice(-2).join(' ')}`
  }
  if (/onnection refused|onnection timed out|o route to host|Name or service not known/i.test(detail)) {
    return `连不上 ${target.host}:${target.port}：${detail.split('\n').slice(-2).join(' ')}`
  }
  return `sshfs 挂载失败：${detail.split('\n').slice(-3).join(' ')}`
}

/** Unmount one target, tolerating a mount that is already gone. */
export async function unmount(target) {
  const dir = mountDirFor(target)
  const result = await runWslScript([
    'set -u',
    `MNT=${shq(dir)}`,
    'if mount | grep -F " on $MNT " >/dev/null 2>&1; then',
    '  fusermount -u "$MNT" 2>/dev/null || fusermount3 -u "$MNT" 2>/dev/null || umount -l "$MNT" 2>/dev/null || true',
    'fi',
    'if mount | grep -F " on $MNT " >/dev/null 2>&1; then echo "STILL_MOUNTED"; exit 3; fi',
    'rmdir "$MNT" 2>/dev/null || true',
    // The staged private key is one target's copy; it should not outlive the
    // target's mount. (A password never lands in the distro at all.)
    `rm -f ${shq(`/root/.ssh/dsh-remote-${target.id}`)} 2>/dev/null || true`,
    'echo "UNMOUNTED"',
  ].join('\n'), { distro: target.distro, timeoutMs: 30_000 })
  if (!/UNMOUNTED/.test(result.stdout)) {
    throw new Error(`卸载失败：${(result.stderr || result.stdout).trim()}`)
  }
  return { dir, mounted: false }
}

/** Translate one Windows path to its WSL path with wslpath. */
export async function windowsPathToWsl(path, distro) {
  const result = await runWslScript(`wslpath -a -u ${shq(path)}`, { distro, root: false, timeoutMs: 20_000 })
  const converted = result.stdout.trim()
  if (result.code !== 0 || converted === '') {
    throw new Error(`wslpath 无法转换 ${path}：${(result.stderr || '').trim()}`)
  }
  return converted
}

/**
 * List one directory inside the distro (no mount needed: this is plain WSL).
 * Used for WSL targets and for SSH targets only AFTER a successful mount, where
 * the same listing runs against the mounted tree.
 */
export async function listInsideWsl(distro, dir) {
  const script = [
    'set -u',
    `P=${shq(dir)}`,
    'case "$P" in "~") P="$HOME" ;; "~/"*) P="$HOME/${P:2}" ;; esac',
    '[ -n "$P" ] || P=/',
    'if [ ! -d "$P" ]; then echo "NODIR"; exit 3; fi',
    'cd "$P" || exit 4',
    'pwd -P',
    'find . -mindepth 1 -maxdepth 1 -type d -printf "%f\\n" 2>/dev/null | LC_ALL=C sort | head -n 400',
  ].join('\n')
  const result = await runWslScript(script, { distro, root: false, timeoutMs: 30_000 })
  const lines = result.stdout.split(/\r?\n/)
  if (lines[0] === 'NODIR' || result.code !== 0) {
    throw new Error(lines[0] === 'NODIR' ? '目录不存在' : (result.stderr.trim() || '读取目录失败'))
  }
  const resolved = lines.shift()
  const entries = lines.filter((name) => name !== '' && name !== '.' && name !== '..').slice(0, 400)
  const parent = resolved === '/' ? null : (resolved.slice(0, resolved.lastIndexOf('/')) || '/')
  return {
    path: resolved,
    parent,
    entries: entries.map((name) => ({ name, path: resolved === '/' ? `/${name}` : `${resolved}/${name}` })),
  }
}
