/**
 * 构建指纹与树一致性。
 *
 * 安装器会在插件根写一份 BUILDINFO.json（版本 / 构建时间 / install.sh 的 sha256）；
 * 引擎启动时把这份指纹和当前 package.json 的版本对一下：如果整棵树被人整体替换过
 * （重装、回滚、别的脚本覆盖），版本就会对不上，面板与状态条会明确提示，
 * 而不是让用户对着一堆"为什么行为和 README 不符"猜。
 *
 * 读不到就返回 ok:true —— 这个文件是可选的，缺了不算异常。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 包根（BUILDINFO.json 就在它下面）。本文件在 <包根>/lib/。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 当前树里的 package.json 版本。 */
export function currentVersion() {
  const pkg = readJson(join(ROOT, 'package.json'))
  return pkg && typeof pkg.version === 'string' ? pkg.version : ''
}

/**
 * @returns {{ok:boolean, built:string, current:string, builtAt:string, installerSha256:string, reason?:string}}
 *   ok=false 表示"安装指纹与当前代码版本不一致"，reason 说明是哪一边缺失/冲突。
 */
export function readBuildInfo() {
  const current = currentVersion()
  const file = join(ROOT, 'BUILDINFO.json')
  if (!existsSync(file)) return { ok: true, built: '', current, builtAt: '', installerSha256: '', reason: 'no-buildinfo' }
  const info = readJson(file)
  if (!info || typeof info !== 'object') return { ok: true, built: '', current, builtAt: '', installerSha256: '', reason: 'unreadable-buildinfo' }
  const built = typeof info.version === 'string' ? info.version : ''
  const same = built === '' || current === '' || built === current
  return {
    ok: same,
    built,
    current,
    builtAt: typeof info.builtAt === 'string' ? info.builtAt : '',
    installerSha256: typeof info.installerSha256 === 'string' ? info.installerSha256 : '',
    reason: same ? '' : 'version-mismatch',
  }
}
