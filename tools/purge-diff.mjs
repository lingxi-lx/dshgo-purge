#!/usr/bin/env node
/**
 * purge-diff —— 上游 dsh-purge 与本地 vendor 的差集报表。
 *
 * 为什么需要：本地补丁表是「vendor 自上游 + 少量本机修复」。本机修复只写在注释里，
 * 上游一升级，两件事会静默发生：
 *   1) 本机修复被覆盖（A 包的 LOCAL-FIXES.md 自己踩过：#76 浅布局、#91 surface 判错）；
 *   2) 上游新增的补丁/识别形态（如 #90 认 dsh-go 的 assertAdmit 闸门行）没进来，
 *      而 strictFiles 会把它报成"未命中"，看上去像宿主坏了。
 * 手工 diff 能找到，但不可复现。这个脚本把它变成一条命令。
 *
 * 用法：
 *   node tools/purge-diff.mjs <上游插件目录>            # 报表
 *   node tools/purge-diff.mjs <上游插件目录> --json     # 机器可读
 *   node tools/purge-diff.mjs <上游目录> --markers      # 只列本机私改文件
 *
 * 上游目录怎么来：解开 dsh-purge-portable 的 payload/*.tgz，或用
 *   dsh plugin --profile <p> add file:dsh-purge-community-x.y.z.tgz 后的 node_modules 目录。
 *
 * 判读：
 *   SAME          逐字节一致
 *   LOCAL-EDIT    本地有改动（必须人工确认是不是有意的本机修复）
 *   UPSTREAM-NEW  上游更新（本地落后，看是否要吸收）
 *   MISSING-*     一侧没有这个文件
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOCAL = path.resolve(HERE, '..', 'lib', 'purge')

const args = process.argv.slice(2)
const upstreamArg = args.find((a) => !a.startsWith('--'))
const asJson = args.includes('--json')
const onlyMarkers = args.includes('--markers')
const showAll = args.includes('--all')

if (!upstreamArg) {
  console.error('用法: node tools/purge-diff.mjs <上游插件目录> [--json] [--markers]')
  process.exit(2)
}
const upstream = path.resolve(upstreamArg)
if (!fs.existsSync(upstream)) {
  console.error(`找不到上游目录: ${upstream}`)
  process.exit(2)
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const readSafe = (p) => {
  try {
    return fs.readFileSync(p)
  } catch {
    return null
  }
}

/** 递归列出目录下的文件（相对路径，正斜杠）。 */
function walk(root, base = root, out = []) {
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const abs = path.join(root, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      walk(abs, base, out)
    } else if (e.isFile()) {
      // 备份/临时件不算差异源
      if (/\.bak(-|$)|-bak-|\.before$|\.orig$|\.prev$/.test(e.name)) continue
      out.push(path.relative(base, abs).split(path.sep).join('/'))
    }
  }
  return out
}

/** 本机私有改动的标记：补丁表里统一用注释，steering/core 里用 marker 常量。 */
const LOCAL_MARK = /dsh-purge-local|local patch:/

function patchIdsOf(dir) {
  // 只从 patches/*.mjs 里抓 id（其它文件里的 id 是业务字段，混进来会误报）
  const ids = new Set()
  const pdir = path.join(dir, 'patches')
  for (const rel of walk(pdir)) {
    if (!rel.endsWith('.mjs')) continue
    const text = fs.readFileSync(path.join(pdir, rel), 'utf8')
    for (const m of text.matchAll(/\bid:\s*(\d+)\s*,/g)) ids.add(Number(m[1]))
  }
  return ids
}

const localFiles = new Set(walk(LOCAL))
const upFiles = new Set(walk(upstream).filter((r) => r.endsWith('.js') || r.endsWith('.mjs') || r.endsWith('.json')))
const all = [...new Set([...localFiles, ...upFiles])].sort()

const rows = []
for (const rel of all) {
  const lp = path.join(LOCAL, rel)
  const up = path.join(upstream, rel)
  const lb = fs.existsSync(lp) && fs.statSync(lp).isFile() ? readSafe(lp) : null
  const ub = fs.existsSync(up) && fs.statSync(up).isFile() ? readSafe(up) : null
  let state
  if (lb && ub) state = sha(lb) === sha(ub) ? 'SAME' : 'LOCAL-EDIT'
  else if (lb) state = 'MISSING-UPSTREAM'
  else state = 'MISSING-LOCAL'
  if (state === 'SAME') continue
  const text = (lb || ub).toString('utf8')
  rows.push({
    file: rel,
    state,
    localMarkers: LOCAL_MARK.test(text),
    localBytes: lb ? lb.length : 0,
    upstreamBytes: ub ? ub.length : 0,
  })
}

const localIds = patchIdsOf(path.join(LOCAL))
const upIds = patchIdsOf(upstream)
const idsOnlyLocal = [...localIds].filter((i) => !upIds.has(i)).sort((a, b) => a - b)
const idsOnlyUp = [...upIds].filter((i) => !localIds.has(i)).sort((a, b) => a - b)
const idsBoth = [...localIds].filter((i) => upIds.has(i)).sort((a, b) => a - b)

const report = {
  local: LOCAL,
  upstream,
  patches: { local: localIds.size, upstream: upIds.size, onlyLocal: idsOnlyLocal, onlyUpstream: idsOnlyUp },
  files: rows,
  summary: {
    same: all.length - rows.length,
    localEdit: rows.filter((r) => r.state === 'LOCAL-EDIT').length,
    missingLocal: rows.filter((r) => r.state === 'MISSING-LOCAL').length,
    missingUpstream: rows.filter((r) => r.state === 'MISSING-UPSTREAM').length,
    markedEdits: rows.filter((r) => r.localMarkers).length,
  },
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

const line = (s = '') => process.stdout.write(s + '\n')
line(`本地   ${LOCAL}`)
line(`上游   ${upstream}`)
line('')
line(`补丁 id：本地 ${localIds.size} / 上游 ${upIds.size} / 交集 ${idsBoth.length}`)
line(`  仅本地有：${idsOnlyLocal.length ? idsOnlyLocal.map((i) => '#' + i).join(' ') : '（无）'}`)
line(`  仅上游有：${idsOnlyUp.length ? idsOnlyUp.map((i) => '#' + i).join(' ') : '（无）'}`)
if (idsOnlyLocal.length) line('   ↑ 本地补丁表比这份上游新（多出来的通常是上游旧版还没有的补丁，不是私改）')
if (idsOnlyUp.length) line('   ↑ 这些补丁上游有、本地没有：要吸收的新能力，先看它认哪种宿主形态')
line('')
// 本地只 vendor 了补丁表 + 少数运行时模块，上游却有整套 100+ 文件。
// 把「本地根本没 vendor」的整目录缺失当成差异会淹没真信号，所以默认只看：
//   · patches/** 下的全部差异
//   · 两侧都存在的同名文件（LOCAL-EDIT）
// --all 才展开整目录缺失。
const isPatch = (rel) => rel.startsWith('patches/')
const core = (r) => isPatch(r.file) || r.state === 'LOCAL-EDIT' || r.localMarkers
const folded = rows.filter((r) => !core(r))
const list = onlyMarkers
  ? rows.filter((r) => r.localMarkers)
  : showAll
    ? rows
    : rows.filter(core)
if (!list.length) {
  line('没有差异。本机 vendor 与上游逐字节一致。')
} else {
  line('文件差异：')
  for (const r of list) {
    const delta = r.state === 'LOCAL-EDIT' ? `${r.localBytes - r.upstreamBytes >= 0 ? '+' : ''}${r.localBytes - r.upstreamBytes}B` : ''
    line(`  ${r.state.padEnd(17)} ${r.localMarkers ? '[本机标记] ' : ''}${r.file} ${delta}`)
  }
}
if (!showAll && folded.length) {
  const missLocal = folded.filter((r) => r.state === 'MISSING-LOCAL').length
  const missUp = folded.filter((r) => r.state === 'MISSING-UPSTREAM').length
  line(`（另有 ${folded.length} 条目录级差异未展开：上游有而本地未 vendor ${missLocal} 个、本地有而上游没有 ${missUp} 个；--all 看全量）`)
}
line('')
line(`合计：一致 ${report.summary.same} · 本地改 ${report.summary.localEdit}（其中带本机标记 ${report.summary.markedEdits}） · 本地缺 ${report.summary.missingLocal} · 上游缺 ${report.summary.missingUpstream}`)
line('')
line('下一步：LOCAL-EDIT 且带「[本机标记]」的条目 = 升级时必须重放的本机修复；')
line('        仅上游有的补丁 id = 值得评估吸收的新能力（先看它认哪种宿主形态）。')