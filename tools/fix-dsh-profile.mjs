#!/usr/bin/env node
// 修本机 DSH profile：安装 dsh-prompt-history、修好 dsh-session-queue 的坏 link、
// 补 cordis.patch.yml 条目、建 node_modules 目录联接。幂等，可重复跑。
//   node tools/fix-dsh-profile.mjs            # 默认 ~/.dsh/profiles/desktop（或 $DSH_HOME）
//   node tools/fix-dsh-profile.mjs D:\\other\\profile
// 注意：profile 通常在 DSH 沙箱工作区之外，这个脚本要在普通终端（非沙箱）里跑。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKGS = ['dsh-session-queue', 'dsh-prompt-history']
const LINK_BASE = path.join(REPO_ROOT, 'packages')

function profileDir() {
  const arg = (process.argv[2] ?? '').trim()
  if (arg !== '') return path.resolve(arg)
  const home = (process.env.DSH_HOME ?? '').trim()
  if (home !== '') return path.resolve(home, 'profiles', 'desktop')
  return path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
}

const dir = profileDir()
const pkgPath = path.join(dir, 'package.json')
const patchPath = path.join(dir, 'cordis.patch.yml')
const log = []

if (!fs.existsSync(pkgPath)) { console.error(`没找到 DSH profile：${dir}`); process.exit(1) }
if (!fs.existsSync(patchPath)) { console.error(`没找到 ${patchPath}`); process.exit(1) }
fs.copyFileSync(pkgPath, `${pkgPath}.bak-${Date.now()}`)
fs.copyFileSync(patchPath, `${patchPath}.bak-${Date.now()}`)

// 1) package.json：dependencies 绝对 link 路径 + bundles
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
for (const name of PKGS) {
  const want = `link:${path.join(LINK_BASE, name)}`
  const before = pkg.dependencies[name]
  if (before !== want) { pkg.dependencies[name] = want; log.push(`dependencies[${name}]: ${JSON.stringify(before)} → ${JSON.stringify(want)}`) }
}
pkg.dsh = pkg.dsh ?? {}
pkg.dsh.profile = pkg.dsh.profile ?? {}
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
for (const name of PKGS) if (!bundles.includes(name)) { bundles.push(name); log.push(`bundles += ${name}`) }
pkg.dsh.profile.bundles = bundles
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

// 2) cordis.patch.yml：缺则追加顶层条目（风格与同文件已有条目一致）
let patch = fs.readFileSync(patchPath, 'utf8')
if (!/^-\s*id:\s*prompt-history\s*$/m.test(patch)) {
  const block = !patch.endsWith('\n') ? '\n' : ''
  patch += `${block}- id: prompt-history\n  name: dsh-prompt-history\n  config: {}\n`
  fs.writeFileSync(patchPath, patch)
  log.push('cordis.patch.yml += prompt-history 条目')
}

// 3) node_modules 目录联接
const modulesDir = path.join(dir, 'node_modules')
fs.mkdirSync(modulesDir, { recursive: true })
for (const name of PKGS) {
  const target = path.join(REPO_ROOT, 'packages', name)
  const link = path.join(modulesDir, name)
  if (fs.existsSync(link)) continue
  fs.symlinkSync(target, link, 'junction')
  log.push(`junction ${link} → ${target}`)
}

// 4) 自检
const check = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
const badLink = ['dsh-session-queue', 'dsh-prompt-history'].filter(name => {
  const value = check.dependencies?.[name]
  return typeof value !== 'string' || !value.startsWith('link:') || value.includes('\u0000')
})
console.log(log.length === 0 ? '无需改动' : log.map(line => `- ${line}`).join('\n'))
console.log(`profile: ${dir}`)
console.log(badLink.length === 0 ? '自检通过：两条 link 都正常' : `自检失败：${badLink.join(', ')}`)
process.exit(badLink.length === 0 ? 0 : 1)
