#!/usr/bin/env node
// 把本仓库里的一个本地半身插件装进本机 DSH profile —— 免 pnpm 版本：
//   node tools/install-dsh.mjs                  # 缺省装 dsh-free-model-local（旧用法不变）
//   node tools/install-dsh.mjs dsh-prompt-history
//   node tools/install-dsh.mjs packages/dsh-prompt-history   # 也接受目录
// 做的事：
//   1) 备份 profile 的 package.json；
//   2) dependencies 里写 "<包名>": "link:<本包路径>"；
//   3) dsh.profile.bundles 数组加裸包名；
//   4) node_modules 里建目录联接（junction）→ 本包（不动 DSH 自装的 .pnpm 布局）；
//   5) 包内写 data-dir.txt（数据目录就近推断），并提示手动补 cordis.patch.yml 条目。
// 装完需完全退出并重启 DSH 生效。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PKG = 'dsh-free-model-local'

/** 解析包目录：裸包名 → packages/<name>；也接受相对/绝对目录。 */
function resolveBundleDir(arg) {
  const raw = (arg ?? '').trim() === '' ? DEFAULT_PKG : arg.trim()
  const looksLikePath = raw.includes('/') || raw.includes('\\') || raw.startsWith('.')
  if (!looksLikePath) return { name: raw, dir: path.resolve(REPO_ROOT, 'packages', raw) }
  const dir = path.resolve(REPO_ROOT, raw)
  return { name: path.basename(dir), dir }
}

const { name: BUNDLE_NAME, dir: BUNDLE_DIR } = resolveBundleDir(process.argv[2])
const manifestPath = path.join(BUNDLE_DIR, 'package.json')
if (!fs.existsSync(manifestPath)) {
  console.error(`没找到包：${BUNDLE_DIR}（缺 package.json）`)
  process.exit(1)
}
let manifest = {}
try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) {
  console.error(`读不了 ${manifestPath}：${error?.message ?? error}`)
  process.exit(1)
}
if (typeof manifest.name === 'string' && manifest.name !== '' && manifest.name !== BUNDLE_NAME) {
  console.log(`注意：目录名 ${BUNDLE_NAME} 与包名 ${manifest.name} 不一致，按包名 ${manifest.name} 安装。`)
}

function profileDir() {
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') return path.resolve(process.env.DSH_HOME, 'profiles', 'desktop')
  return path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
}

const dir = profileDir()
const pkgPath = path.join(dir, 'package.json')
if (!fs.existsSync(pkgPath)) {
  console.error(`没找到 DSH profile：${dir}`)
  process.exit(1)
}
fs.copyFileSync(pkgPath, path.join(dir, `package.json.bak-${Date.now()}`))

// 2 + 3) package.json 两处字段
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[BUNDLE_NAME] = `link:${BUNDLE_DIR}`
pkg.dsh = pkg.dsh ?? {}
pkg.dsh.profile = pkg.dsh.profile ?? {}
const bundles = pkg.dsh.profile.bundles
if (!Array.isArray(bundles)) pkg.dsh.profile.bundles = [BUNDLE_NAME]
else if (!bundles.includes(BUNDLE_NAME)) bundles.push(BUNDLE_NAME)
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)

// 4) node_modules junction
const modulesDir = path.join(dir, 'node_modules')
fs.mkdirSync(modulesDir, { recursive: true })
const linkPath = path.join(modulesDir, BUNDLE_NAME)
if (!fs.existsSync(linkPath)) {
  fs.symlinkSync(BUNDLE_DIR, linkPath, 'junction')
  console.log(`已创建目录联接 ${linkPath} → ${BUNDLE_DIR}`)
} else {
  console.log(`已存在 ${linkPath}（未改动）`)
}

// 5) 数据目录就近推断：包目录上两级的 data；若那儿没有 settings.json，而 LOCALAPPDATA/free-model-local 有则用之。
const sharedData = path.resolve(BUNDLE_DIR, '..', '..', 'data')
let dataDirHint = sharedData
if (!fs.existsSync(path.join(dataDirHint, 'settings.json'))) {
  const alt = path.join(process.env.LOCALAPPDATA ?? '', 'free-model-local', 'data')
  if (fs.existsSync(path.join(alt, 'settings.json'))) dataDirHint = alt
}
fs.writeFileSync(path.join(BUNDLE_DIR, 'data-dir.txt'), dataDirHint)

console.log(`已更新 ${pkgPath}（dependencies[${BUNDLE_NAME}] + dsh.profile.bundles）`)
console.log(`服务数据目录标记：${dataDirHint}`)
if (manifest?.dsh?.bundle?.patch) {
  console.log(`还需要在 ${path.join(dir, 'cordis.patch.yml')} 里补一条该包的 insert（参考同文件里已有条目），否则宿主不会 apply 它。`)
}
console.log('请完全退出并重启 DSH 生效。')
