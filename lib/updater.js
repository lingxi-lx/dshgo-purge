#!/usr/bin/env node
/**
 * update-apply —— 破甲的更新执行器（只下载 + 校验，不替用户跑安装）。
 *
 * 为什么不在后台直接升级自己：安装器会就地替换正在运行的那棵树，
 * 中途失败就是「装一半」（这周已经踩过两次）。所以这里的边界是：
 *   下载到 $DSH_HOME/dsh-go/updates/install-<ver>.sh → 校验 sha256 → 打印一条命令。
 * 用户自己执行那条命令，失败可回滚（versions/ 里还有旧版）。
 *
 * 用法：
 *   node lib/updater.js --check      # 只看有没有新版本
 *   node lib/updater.js --download   # 下载 + 校验，给出执行命令
 *   node lib/updater.js --download --force   # 有更新也重新下
 *
 * 镜像顺序：github → ghproxy → ghfast；任一成功即停，全部失败给出 Release 页。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkOnlineVersion } from './panel/update-check.js'
import { ROOT, currentVersion } from './buildinfo.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = 'lingsmallcode/dshgo-purge'
const MIRRORS = [
  `https://github.com/${REPO}/releases/download`,
  `https://ghproxy.net/https://github.com/${REPO}/releases/download`,
  `https://ghfast.top/https://github.com/${REPO}/releases/download`,
]
const TIMEOUT_MS = 120_000

function localVersion() {
  try {
    return currentVersion() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function outDir() {
  const home = process.env.DSH_HOME || join(process.env.HOME || '/root', '.dsh')
  return join(home, 'dsh-go', 'updates')
}

async function fetchText(url) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** 下载 install.sh：返回 { path, sha256, mirror } 或抛出最后一处错误。 */
export async function downloadInstaller(version) {
  const dir = outDir()
  mkdirSync(dir, { recursive: true })
  const dest = join(dir, `install-${version}.sh`)

  let sums = ''
  let lastErr = null
  for (const m of MIRRORS) {
    try {
      sums = await fetchText(`${m}/v${version}/SHA256SUMS`)
      if (sums.includes('install.sh')) break
    } catch (err) {
      lastErr = err
    }
  }
  const want = /^([0-9a-f]{64})\s+install\.sh/m.exec(sums)?.[1] || ''

  for (const m of MIRRORS) {
    try {
      const body = await fetchText(`${m}/v${version}/install.sh`)
      if (!body.startsWith('#!')) throw new Error('镜像返回的不是脚本（可能是 HTML 错误页）')
      const got = createHash('sha256').update(body).digest('hex')
      if (want && got !== want) throw new Error(`sha256 不匹配（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
      writeFileSync(dest, body, { mode: 0o755 })
      return { path: dest, sha256: got, mirror: m, verified: Boolean(want) }
    } catch (err) {
      lastErr = err
    }
  }
  const e = new Error(`所有镜像都失败：${lastErr?.message || 'unknown'}`)
  e.releasePage = `https://github.com/${REPO}/releases/latest`
  throw e
}

async function main() {
  const argv = process.argv.slice(2)
  const wantDownload = argv.includes('--download')
  const cur = localVersion()

  const online = await checkOnlineVersion({ force: true })
  if (!online?.ok) {
    console.log(`检查失败：${online?.error || 'unknown'}`)
    console.log(`可手动打开：https://github.com/${REPO}/releases/latest`)
    return 2
  }
  console.log(`本地 ${cur} · 线上 ${online.remote}`)

  const newer = online.remote && online.remote !== cur
  if (!wantDownload) {
    if (!newer) console.log('已是最新，无需更新')
    else console.log(`有新版本：node lib/updater.js --download`)
    return 0
  }
  if (!newer && !argv.includes('--force')) {
    console.log('已是最新；要用线上同版覆盖本机加 --force')
    return 0
  }

  try {
    const r = await downloadInstaller(online.remote || cur)
    console.log(`已下载：${r.path}`)
    console.log(`sha256：${r.sha256}${r.verified ? '（与 SHA256SUMS 一致）' : '（线上未提供 SHA256SUMS，仅本地计算）'}`)
    console.log('')
    console.log('下一步（在终端里跑）：')
    console.log(`  bash ${r.path}`)
    console.log('装完完全退出 dsh-go 再打开。回滚：bash install.sh --rollback <旧版本>')
    return 0
  } catch (err) {
    console.log(`下载失败：${err.message}`)
    if (err.releasePage) console.log(`手动地址：${err.releasePage}`)
    return 2
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('update-apply.js')) {
  main().then((code) => process.exit(code ?? 0)).catch((err) => {
    console.error(err?.message || err)
    process.exit(1)
  })
}
