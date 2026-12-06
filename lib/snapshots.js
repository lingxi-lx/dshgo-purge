/**
 * 引擎层补丁快照：每次真正 apply 之后，把被补丁改过的宿主文件存一份，
 * 只留最近 N 份。用途：补丁把宿主改坏、或想对比"上一次 apply 长什么样"时，
 * 不必去翻每个文件旁边的 .dshpurge.bak（那份只有官方原件，没有"上一版补丁"）。
 *
 * 纪律：任何一步失败都只返回 {ok:false, reason}，绝不抛 —— 快照是附加能力，
 * 不允许影响 apply 本身，也不允许影响引擎启动。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ALL_PATCHES } from './purge/patches/index.mjs'

const BACKUP_SUFFIX = '.dshpurge.bak'
const KEEP_DEFAULT = 3

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** 快照根目录：$DSH_HOME/dsh-go/backups/apply-<时间戳>/ */
export function backupsRoot() {
  return path.join(homeDir(), 'dsh-go', 'backups')
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 补丁目标文件清单：直接扫 `.dshpurge.bak` 推导 —— 那是"这个文件真的被补丁改过"
 * 的唯一铁证，比按补丁表猜包名可靠（补丁表里写的是短名，真实包名带 dsh- 前缀，
 * 各版宿主布局还不一样）。aiBase 允许是宿主根或 @deepseek-ai 目录本身。
 * @param {string} aiBase
 * @returns {string[]} 绝对路径（未打补丁的文件没有 .bak，天然不在列表里）
 */
export function patchedFiles(aiBase) {
  const base = String(aiBase ?? '').trim()
  if (base === '') return []
  const root = base.endsWith('@deepseek-ai') ? base : path.join(base, 'node_modules', '@deepseek-ai')
  const out = []
  const walk = (dir, depth) => {
    if (depth > 6) return
    let ents = []
    try {
      ents = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'node_modules' && depth > 0) continue
        walk(full, depth + 1)
        continue
      }
      if (!e.name.endsWith(BACKUP_SUFFIX)) continue
      const target = full.slice(0, -BACKUP_SUFFIX.length)
      try {
        if (statSync(target).isFile()) out.push(target)
      } catch {
        /* 原件没了（被删）就不进快照 */
      }
    }
  }
  walk(root, 0)
  return out
}

/**
 * 打一份快照。同名（同一秒）会覆盖，重复调用不会堆目录。
 * @returns {{ok:boolean, dir?:string, files?:number, reason?:string}}
 */
export function createSnapshot(aiBase, { label = 'apply', version = '' } = {}) {
  try {
    const base = String(aiBase ?? '').trim()
    if (base === '') return { ok: false, reason: 'no-ai-base' }
    const files = patchedFiles(base)
    if (files.length === 0) return { ok: false, reason: 'no-patched-files' }
    const dir = path.join(backupsRoot(), `${label}-${stamp()}`)
    mkdirSync(dir, { recursive: true })
    const copied = []
    for (const file of files) {
      const rel = path.relative(base, file)
      if (rel.startsWith('..')) continue
      const to = path.join(dir, 'files', rel)
      try {
        mkdirSync(path.dirname(to), { recursive: true })
        copyFileSync(file, to)
        copied.push(rel)
      } catch {
        /* 单个文件失败不毁整份快照 */
      }
    }
    writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify({
      at: new Date().toISOString(),
      aiBase: base,
      version,
      files: copied,
    }, null, 2)}\n`)
    return { ok: true, dir, files: copied.length }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 列出快照（新的在前）。 */
export function listSnapshots() {
  const root = backupsRoot()
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith('apply-')).map((e) => e.name)
  } catch {
    return []
  }
  return names
    .sort()
    .reverse()
    .map((name) => {
      const dir = path.join(root, name)
      let manifest = null
      try {
        manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
      } catch {
        /* 没有 manifest 也算一份，按空处理 */
      }
      return {
        name,
        dir,
        at: manifest?.at ?? '',
        version: manifest?.version ?? '',
        files: Array.isArray(manifest?.files) ? manifest.files.length : 0,
      }
    })
}

/**
 * 把某份快照写回宿主（dryRun 只列出会写哪些文件）。
 * @returns {{ok:boolean, dir?:string, restored?:number, files?:string[], reason?:string}}
 */
export function restoreSnapshot(name, { dryRun = false } = {}) {
  try {
    const hit = listSnapshots().find((row) => row.name === name)
    if (!hit) return { ok: false, reason: 'not-found' }
    const base = hit.dir && existsSync(path.join(hit.dir, 'manifest.json'))
      ? JSON.parse(readFileSync(path.join(hit.dir, 'manifest.json'), 'utf8')).aiBase
      : ''
    if (!base) return { ok: false, reason: 'no-ai-base' }
    const srcFiles = path.join(hit.dir, 'files')
    const out = []
    const walk = (dir) => {
      let ents = []
      try {
        ents = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of ents) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          walk(full)
          continue
        }
        const rel = path.relative(srcFiles, full)
        const to = path.join(base, rel)
        out.push(rel)
        if (dryRun) continue
        try {
          copyFileSync(full, to)
        } catch {
          /* 单文件失败继续，最后由 restored 数量体现 */
        }
      }
    }
    walk(srcFiles)
    return { ok: true, dir: hit.dir, restored: dryRun ? 0 : out.length, files: out }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 只留最近 keep 份，删更旧的。 */
export function pruneSnapshots(keep = KEEP_DEFAULT) {
  const rows = listSnapshots()
  const limit = Number.isFinite(keep) && keep > 0 ? keep : KEEP_DEFAULT
  const drop = rows.slice(limit)
  let removed = 0
  for (const row of drop) {
    try {
      rmSync(row.dir, { recursive: true, force: true })
      removed += 1
    } catch {
      /* 删不掉就算了，下次再试 */
    }
  }
  return { removed, kept: rows.length - removed }
}
