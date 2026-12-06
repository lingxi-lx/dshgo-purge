/**
 * 技能库插件（local-skill-panel）的自愈挂载。
 *
 * 安装器已经把面板插件写到 `$DSH_HOME/dsh-go/plugins/local-skill-panel` 并尝试登记进
 * web profile；但首次安装可能发生在这种顺序：先跑 install.sh、App 还没建 profiles/web，
 * 或者 `dsh plugin add` 在离线机上失败。这里在引擎启动时补登记，保证「重启一次就生效」。
 *
 * 只补缺、不改已有条目；任何异常都吞掉，绝不因为一个界面插件影响引擎启动。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const PKG = 'local-skill-panel'
const REL_LINK = `../../dsh-go/plugins/${PKG}`

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/**
 * @returns {{ok: boolean, changed?: boolean, reason?: string}}
 *   changed=true 表示刚写进 profile，需要重启引擎才会加载。
 */
export function ensureSkillPanel() {
  const home = homeDir()
  const src = path.join(home, 'dsh-go', 'plugins', PKG)
  if (!fs.existsSync(path.join(src, 'package.json'))) return { ok: false, reason: 'panel-not-installed' }

  const profile = path.join(home, 'profiles', 'web')
  const pkgFile = path.join(profile, 'package.json')
  if (!fs.existsSync(pkgFile)) return { ok: false, reason: 'no-profile-yet' }

  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'))
  } catch {
    return { ok: false, reason: 'bad-profile-json' }
  }
  if (pkg === null || typeof pkg !== 'object') return { ok: false, reason: 'bad-profile-json' }

  let changed = false
  if (pkg.dependencies === null || typeof pkg.dependencies !== 'object') pkg.dependencies = {}
  if (pkg.dependencies[PKG] === void 0) {
    pkg.dependencies[PKG] = `link:${REL_LINK}`
    changed = true
  }

  const dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
  const profileCfg = dsh.profile && typeof dsh.profile === 'object' ? dsh.profile : {}
  const bundles = Array.isArray(profileCfg.bundles) ? profileCfg.bundles.slice() : []
  if (!bundles.includes(PKG)) {
    bundles.push(PKG)
    profileCfg.bundles = bundles
    dsh.profile = profileCfg
    pkg.dsh = dsh
    changed = true
  }

  if (changed) {
    try {
      fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`)
    } catch {
      return { ok: false, reason: 'profile-readonly' }
    }
  }

  // profile 侧的实体链接（dsh 只认 node_modules 下真实存在的目录，或由 pnpm 建立的链接）
  try {
    const modules = path.join(profile, 'node_modules')
    fs.mkdirSync(modules, { recursive: true })
    const link = path.join(modules, PKG)
    if (!fs.existsSync(link)) fs.symlinkSync(REL_LINK, link, 'dir')
  } catch {
    /* 没有写权限就交给 dsh plugin add */
  }

  return { ok: true, changed }
}

/**
 * 迁移：技能库面板已并入破甲本体（成为第三个面板），不再作为独立插件存在。
 *
 * 老用户的机器上还留着 `$DSH_HOME/dsh-go/plugins/local-skill-panel`，
 * 而且 profile 的 dependencies 里还挂着它。如果不管，会出现两个都注册 `skills`
 * 面板的情况（重复入口），或者插件管理器里永远多一条已失效的条目。
 *
 * 做法：从 profile 摘掉条目 → 目录挪到 `plugins/_migrated/`（不硬删，可回滚）
 *      → 记一份迁移标记，下次检查直接跳过。
 *
 * 全程吞异常：迁移失败最坏是「插件页多一条旧条目」，不影响破甲本身。
 *
 * @returns {{ok:boolean, changed?:boolean, reason?:string, moved?:string}}
 */
export function migrateLegacySkillPanel() {
  const home = homeDir()
  const legacy = path.join(home, 'dsh-go', 'plugins', PKG)
  const marker = path.join(home, 'dsh-go', 'plugins', '.migrated-skill-panel')
  try {
    if (fs.existsSync(marker)) return { ok: true, reason: 'already-migrated' }
    if (!fs.existsSync(legacy)) {
      // 干净安装：根本没装过独立版，写标记免得每次启动都查
      try { fs.writeFileSync(marker, new Date().toISOString() + '\n') } catch { /* ignore */ }
      return { ok: true, reason: 'absent' }
    }

    // 1) 从 profile 的 dependencies 里摘掉
    let dropped = false
    const pkgPath = path.join(home, 'profiles', 'web', 'package.json')
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        if (raw && raw.dependencies && Object.prototype.hasOwnProperty.call(raw.dependencies, PKG)) {
          delete raw.dependencies[PKG]
          fs.writeFileSync(pkgPath, JSON.stringify(raw, null, 2) + '\n')
          dropped = true
        }
      } catch { /* profile 坏了就不动它 */ }
    }

    // 2) 目录归档（不删，可能有人想手工回滚）
    const archDir = path.join(home, 'dsh-go', 'plugins', '_migrated')
    let moved = ''
    try {
      fs.mkdirSync(archDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const dest = path.join(archDir, `${PKG}-${stamp}`)
      fs.renameSync(legacy, dest)
      moved = dest
    } catch { /* 移动失败就留在原地，下次再试 */ }

    try { fs.writeFileSync(marker, new Date().toISOString() + '\n') } catch { /* ignore */ }
    return { ok: true, changed: dropped || Boolean(moved), dropped, moved, reason: 'migrated' }
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) }
  }
}

/**
 * 配置守护 + 合并修复。
 *
 * 背景（实测）：宿主在切换模型时，会把 profiles/web/cordis.patch.yml **整个重写**成
 * 只含 agent-default-model 的最小版本。19,580 字节 → 166 字节，其余 entry
 * （llm-pi-ai 的 providers / apiKeyEnv、sandbox-policy、approval、permission 等）
 * 全部消失。触发条件通常是千问 API 报错 → 重试 → 降级换模型。
 *
 * 所以这里做两件事：
 *   1) 内容变了就快照（留退路）
 *   2) 体积暴跌时**合并修复**：把新文件里的 agent-default-model 摘出来，
 *      盖到上次正常快照上，写回。这样既保留用户刚选的新模型，又补回被吃掉的配置。
 *
 * 对比纯恢复的优势：不会把用户刚切过去的模型又切回来。
 *
 * 全程吞异常，失败最多是「这次没修好」，绝不阻断引擎启动。
 *
 * @returns {{ok:boolean, action?:string, size?:number, lastGood?:number, entries?:number}}
 */
export function guardProfile() {
  const home = homeDir()
  const target = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
  try {
    if (!fs.existsSync(target)) return { ok: false, action: 'no-profile' }
    const size = fs.statSync(target).size
    const store = path.join(home, 'profiles', 'web', '.config-history')
    fs.mkdirSync(store, { recursive: true })

    const markPath = path.join(store, '.last-good')
    const lastGood = fs.existsSync(markPath) ? Number(fs.readFileSync(markPath, 'utf8').trim()) : 0

    // ── 情况 A：体积暴跌（宿主重写过）→ 合并修复 ──────────────────────
    if (lastGood > 0 && size < lastGood * 0.3) {
      const newest = listSnapshots(store)[0]
      if (!newest) {
        try { fs.copyFileSync(target, path.join(store, `suspect-${Date.now()}-${size}B.yml`)) } catch { /* ignore */ }
        return { ok: false, action: 'truncated-no-snapshot', size, lastGood }
      }
      try { fs.copyFileSync(target, path.join(store, `suspect-${Date.now()}-${size}B.yml`)) } catch { /* ignore */ }
      const small = fs.readFileSync(target, 'utf8')
      const good = fs.readFileSync(newest, 'utf8')
      const merged = mergeAgentDefault(small, good)
      if (merged && merged !== good) {
        fs.writeFileSync(target, merged)
        const after = Buffer.byteLength(merged, 'utf8')
        return { ok: true, action: 'merged-restore', size, lastGood, entries: countEntries(merged), after }
      }
      // 合并不出来就退回整份恢复
      fs.copyFileSync(newest, target)
      return { ok: true, action: 'full-restore', size, lastGood, entries: countEntries(good), after: Buffer.byteLength(good, 'utf8') }
    }

    // ── 情况 B：正常，看内容有没有变 ─────────────────────────────────
    const buf = fs.readFileSync(target)
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    const shaPath = path.join(store, '.last-sha')
    if (fs.existsSync(shaPath) && fs.readFileSync(shaPath, 'utf8').trim() === sha) {
      return { ok: true, action: 'unchanged', size }
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    fs.writeFileSync(path.join(store, `${stamp}-${size}B.yml`), buf)
    fs.writeFileSync(shaPath, sha + '\n')
    // 只有体积达到上次的 30% 以上才更新「正常基线」，避免把损坏版记成基线
    if (lastGood === 0 || size >= lastGood * 0.3) fs.writeFileSync(markPath, String(size) + '\n')
    pruneSnapshots(store)
    return { ok: true, action: 'snapshot', size }
  } catch (err) {
    return { ok: false, action: 'error', reason: String(err?.message ?? err) }
  }
}

/** 快照目录里的 .yml，按修改时间倒序。 */
function listSnapshots(store) {
  try {
    return fs.readdirSync(store)
      .filter((n) => n.endsWith('.yml') && !n.startsWith('suspect-'))
      .map((n) => path.join(store, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  } catch { return [] }
}

/** 只留最近 20 份。 */
function pruneSnapshots(store) {
  try {
    const all = fs.readdirSync(store).filter((n) => n.endsWith('.yml')).map((n) => path.join(store, n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const old of all.slice(20)) { try { fs.unlinkSync(old) } catch { /* ignore */ } }
  } catch { /* ignore */ }
}

function countEntries(text) {
  try { return (text.match(/^- id:/gm) || []).length } catch { return 0 }
}

/**
 * 把 small 里的 agent-default-model 段摘出来，替换 good 里的同名段。
 * 找不到就返回空串（调用方退回整份恢复）。
 */
function mergeAgentDefault(small, good) {
  const pick = (text) => {
    const lines = text.split('\n')
    const out = []
    let on = false
    for (const ln of lines) {
      if (/^- id:\s*agent-default-model\s*$/.test(ln)) { on = true; out.push(ln); continue }
      if (on) {
        if (/^- id:\s*/.test(ln)) break          // 下一个 entry 开始
        out.push(ln)
      }
    }
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    return out.join('\n')
  }
  const mine = pick(small)
  if (!mine) return ''
  const blocks = good.split(/^(?=- id:)/m)
  const idx = blocks.findIndex((b) => /^- id:\s*agent-default-model\s*$/m.test(b))
  if (idx < 0) return ''
  blocks[idx] = mine + '\n'
  let merged = blocks.join('')
  if (!merged.endsWith('\n')) merged += '\n'
  return merged
}
