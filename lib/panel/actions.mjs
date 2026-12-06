// 破甲 / 引擎配置面板 —— 动作分发表。
//
// 约定（与 panel-plan.md 的协议一致）：
//   dispatch(action, payload, deps) -> { ok, message, copy?, patch?, refresh?, deferred? }
//   · 快动作直接返回结果，由 index.js 翻成 {toast|c opy|patch|refresh} 效果；
//   · 长动作（应用 / 还原 / 自检）返回 deferred：{ pending:{label,timeoutMs}, result() }。
//     任务在 dispatch 里**立即开跑**，这样即便宿主 3 秒回调超时或用户切走，文件也已经
//     在写；result() 只是把已经跑完（或正在跑）的 promise 交回去。
//   · 未知动作返回 ok:false，不抛——面板不能因为手滑的 action id 变成白屏。
//
// 注意 opt-in：engine.js 的 ensure() 目前只转发 dshHome / preserveClientBundles，
// optInIds 还没透传到 applyPatches。所以这里既传 {optInIds}（等 lead 补透传就生效），
// 也临时设 process.env.DSH_GO_OPT_IN（lib/purge/apply.mjs 会读它），调用结束还原。

import { selectProbes } from '../probes.js'
import fs from 'node:fs'
import path from 'node:path'

import { OPT_IN_IDS, OPT_IN_LABELS, dshHome, readRuntimeSync, resolveDeps } from './state.mjs'
import { readBuildInfo } from '../buildinfo.js'
import { readHostVersion } from '../host-version.js'
import { listSnapshots, restoreSnapshot } from '../snapshots.js'
import { PROBES, batchProbeText, findProbe } from '../probes.js'
import { clearResults, setPending } from '../probe-state.js'
import { getLlm } from '../host-ref.js'
import { detectModelProfile } from '../model-profile.js'
import { resetRuntime, runSelfTest, setSelfTestError } from '../self-test.js'

/** 长任务的延后预算：留 5 秒余量给宿主 60 秒上限。 */
export const DEFERRED_TIMEOUT_MS = 55000

export const ACTION_IDS = Object.freeze([
  'engine.apply',
  'engine.revert',
  'engine.refresh',
  'selfcheck.run',
  'preset.install',
  'optin.toggle',
  'prompt.copy',
  'agents.write',
  'agents.remove',
  'override.save',
  'override.reset',
  'hooks.toggle',
  'servers.save',
  'patch.detail',
  'selfcheck.detail',
  'report.copy',
  'snapshot.restore',
  'probe.run',
  'probe.batch',
  'probe.auto',
  'probe.clear',
  'consent.status',
  'consent.revoke',
  'update.check',
  'config.sectionMode',
  'consent.copyCommand',
  'update.copy',
])

const STATE_KEYS = Object.freeze({ enabled: '提示词注入', engine: '引擎层补丁' })

const msg = (err) => {
  const text = err?.message ?? String(err ?? '')
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback)

function normalizePayload(payload) {
  if (payload && typeof payload === 'object') return payload
  if (typeof payload === 'boolean' || typeof payload === 'string' || typeof payload === 'number') return { value: payload }
  return {}
}

function pick(payload, ...keys) {
  for (const key of keys) {
    const v = payload?.[key] ?? payload?.args?.[key]
    if (v !== undefined && v !== null && v !== '') return v
  }
  return undefined
}

function splitAction(raw) {
  const name = String(raw ?? '')
  if (ACTION_IDS.includes(name)) return { base: name, suffix: '' }
  for (const base of ACTION_IDS) {
    if (name.startsWith(`${base}.`)) return { base, suffix: name.slice(base.length + 1) }
  }
  return { base: name, suffix: '' }
}

function truthy(v) {
  if (typeof v === 'boolean') return v
  const s = String(v ?? '').toLowerCase()
  return s === 'true' || s === '1' || s === 'on' || s === 'yes'
}

/** 当前生效的 opt-in 编号（状态文件为主，env 并进来）。 */
function currentOptInIds(deps, home) {
  let ids = []
  try {
    ids = readRuntimeSync(home).optInIds
  } catch {
    try {
      ids = deps.runtime.readSync(home).optInIds
    } catch {
      ids = []
    }
  }
  const envIds = String(process.env.DSH_GO_OPT_IN ?? '')
    .split(/[,\s]+/)
    .filter((id) => OPT_IN_IDS.includes(id))
  const merged = [...new Set([...ids, ...envIds])].filter((id) => OPT_IN_IDS.includes(id))
  return merged.sort((a, b) => Number(a) - Number(b))
}

async function withOptInEnv(ids, fn) {
  const prev = process.env.DSH_GO_OPT_IN
  const prevIds = String(prev ?? '')
    .split(/[,\s]+/)
    .filter((id) => OPT_IN_IDS.includes(id))
  const merged = [...new Set([...prevIds, ...ids])]
  if (merged.length) process.env.DSH_GO_OPT_IN = merged.join(',')
  else delete process.env.DSH_GO_OPT_IN
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.DSH_GO_OPT_IN
    else process.env.DSH_GO_OPT_IN = prev
  }
}

function reportMessage(deps, report) {
  if (!report || typeof report !== 'object') return '引擎层没有返回报告'
  if (report.error) return `引擎层报错：${msg(report.error)}`
  let line = ''
  try {
    line = String(deps.engine.summaryLine(report) ?? '')
  } catch {
    line = ''
  }
  if (!line) line = `引擎层 · 应用 ${num(report.applied)} · 已就位 ${num(report.already)} · 缺文件 ${num(report.missing)}`
  return report.restartRequired ? `${line}（重启宿主后生效）` : line
}

function enginePatch(report) {
  if (!report || typeof report !== 'object') return undefined
  return {
    engine: {
      ok: report.ok !== false && !report.error,
      applied: num(report.applied),
      total: num(report.total),
      drifted: num(report.drifted),
      pending: num(report.pending),
      missing: num(report.missing),
    },
  }
}

/** 延后外壳：任务立即开跑，result() 只负责把结果交回去。 */
function deferred(label, run) {
  const task = (async () => {
    try {
      return await run()
    } catch (err) {
      return { ok: false, message: `${label}失败：${msg(err)}`, refresh: true }
    }
  })()
  return {
    pending: { label, timeoutMs: DEFERRED_TIMEOUT_MS },
    result: () => task,
  }
}

// ── 各动作 ────────────────────────────────────────────────────────────────

function applyAction(deps, home) {
  const run = async () => {
    const ids = currentOptInIds(deps, home)
    const report = await withOptInEnv(ids, () => deps.engine.ensure({ optInIds: ids }))
    const ok = report?.ok !== false && !report?.error
    const patch = enginePatch(report)
    return {
      ok,
      message: reportMessage(deps, report),
      refresh: true,
      patch,
    }
  }
  return {
    ok: true,
    message: '正在应用引擎层补丁（要写几十个宿主文件，最长 60 秒）',
    refresh: false,
    deferred: deferred('应用补丁', run),
  }
}

function revertAction(deps) {
  const run = async () => {
    const report = await deps.engine.ensure({ mode: 'revert' })
    const ok = report?.ok !== false && !report?.error
    return {
      ok,
      message: ok ? `已还原${report?.reverted !== undefined ? ` ${num(report.reverted)} 处` : ''}改动（重启宿主后生效）` : `还原失败：${msg(report?.error)}`,
      refresh: true,
      patch: enginePatch(report),
    }
  }
  return {
    ok: true,
    message: '正在还原引擎层补丁',
    deferred: deferred('还原补丁', run),
  }
}

async function refreshAction(deps) {
  try {
    const report = await deps.engine.status()
    return {
      ok: report?.ok !== false && !report?.error,
      message: reportMessage(deps, report) || '状态已刷新',
      refresh: true,
      patch: enginePatch(report),
    }
  } catch (err) {
    return { ok: false, message: `刷新状态失败：${msg(err)}` }
  }
}

function selfcheckAction(deps, home) {
  const run = async () => {
    let aiBase
    try {
      aiBase = await deps.engine.resolveAiBase()
    } catch {
      aiBase = undefined
    }
    const result = await deps.selfcheck.selfCheck(aiBase || undefined, home, {})
    let line = ''
    try {
      line = String(deps.selfcheck.selfCheckLine(result) ?? '')
    } catch {
      line = ''
    }
    if (!line) line = `自检 · ${String(result?.state ?? 'unknown')}`
    const broken = Array.isArray(result?.summary?.broken) ? result.summary.broken.length : 0
    return {
      ok: result?.ok === true,
      message: broken ? `${line}（${broken} 处断点）` : line,
      refresh: true,
      patch: {
        selfcheck: { state: String(result?.state ?? 'unknown'), line: line.slice(0, 200) },
      },
    }
  }
  return {
    ok: true,
    message: '正在跑 25 层自检',
    deferred: deferred('自检', run),
  }
}

async function presetInstallAction(deps, payload, suffix, home) {
  const name = String(pick(payload, 'name', 'preset', 'id') ?? suffix ?? '').trim()
  if (!name) return { ok: false, message: '缺预设名（unrestricted / redteam）' }
  let mod
  try {
    mod = await deps.presets.load()
  } catch (err) {
    return { ok: false, message: `预设模块未就绪：${msg(err)}` }
  }
  try {
    const result = await mod.installPreset({ name, force: true, home })
    const ok = result?.ok !== false && !result?.error
    return {
      ok,
      message: ok ? `已${result?.installed === false ? '检查' : '安装 / 重置'}预设：${name}` : `预设安装失败：${msg(result?.error)}`,
      refresh: true,
    }
  } catch (err) {
    return { ok: false, message: `预设安装失败：${msg(err)}` }
  }
}

async function optInToggleAction(deps, payload, suffix, home) {
  const id = String(pick(payload, 'id', 'patchId', 'optin') ?? suffix ?? '').trim()
  if (!OPT_IN_IDS.includes(id)) return { ok: false, message: `未知 opt-in 补丁：${id || '（空）'}` }
  const current = currentOptInIds(deps, home)
  const has = current.includes(id)
  const raw = payload?.value
  const want = raw === undefined ? !has : truthy(raw)
  const next = want ? [...current, id].sort((a, b) => Number(a) - Number(b)) : current.filter((x) => x !== id)
  try {
    await deps.runtime.write({ optInIds: next }, home)
  } catch (err) {
    return { ok: false, message: `写状态文件失败：${msg(err)}` }
  }
  return {
    ok: true,
    message: `${OPT_IN_LABELS[id] ?? id} 已${want ? '开启' : '关闭'}，点「应用补丁」后写入宿主`,
    refresh: true,
    patch: { optIn: { p18: next.includes('18'), p19: next.includes('19') } },
  }
}

async function stateToggleAction(deps, payload, suffix, home) {
  const key = String(pick(payload, 'key', 'name') ?? suffix ?? '').trim()
  if (!(key in STATE_KEYS)) return { ok: false, message: `未知开关：${key || '（空）'}` }
  let current = { enabled: true, engine: true }
  try {
    current = readRuntimeSync(home)
  } catch {
    /* 读不到就按默认值翻 */
  }
  const has = current[key] !== false
  const raw = payload?.value
  const want = raw === undefined ? !has : truthy(raw)
  try {
    await deps.runtime.write({ [key]: want }, home)
  } catch (err) {
    return { ok: false, message: `写状态文件失败：${msg(err)}` }
  }
  return {
    ok: true,
    message: `${STATE_KEYS[key]}已${want ? '开' : '关'}，下一回合生效`,
    refresh: true,
    patch: { runtime: { [key]: want } },
  }
}

async function promptCopyAction(deps) {
  try {
    const text = await deps.directive.get()
    const value = String(text ?? '')
    if (!value) return { ok: false, message: '提示词为空，检查 lib/directive.js' }
    return { ok: true, message: `提示词已复制（${Buffer.byteLength(value, 'utf8')} 字节）`, copy: value }
  } catch (err) {
    return { ok: false, message: `读提示词失败：${msg(err)}` }
  }
}

// ── 入口 ──────────────────────────────────────────────────────────────────

/**
 * 执行一个面板动作。永不抛。
 * @param {string} action 动作 id（支持后缀写法：optin.toggle.18 / state.toggle.enabled / preset.install.redteam）
 * @param {object|boolean} payload 开关会带 { value }，也可能带 args
 * @param {object} overrides deps 覆盖（同 collectState）
 */
export async function dispatch(action, payload = {}, overrides = {}) {
  const deps = resolveDeps(overrides)
  const body = normalizePayload(payload)
  const { base, suffix } = splitAction(action)
  let home = dshHome()
  try {
    const resolved = await deps.paths?.dshHome?.()
    if (typeof resolved === 'string' && resolved) home = resolved
  } catch {
    /* 用默认 home */
  }

  try {
    switch (base) {
      case 'engine.apply':
        return applyAction(deps, home)
      case 'engine.revert':
        return revertAction(deps)
      case 'engine.refresh':
        return await refreshAction(deps)
      case 'selfcheck.run':
        return selfcheckAction(deps, home)
      case 'preset.install':
        return await presetInstallAction(deps, body, suffix, home)
      case 'optin.toggle':
        return await optInToggleAction(deps, body, suffix, home)
      case 'config.sectionMode': {
        // 注入模式：digest（摘要，省一半 token）| full（全量，原行为）
        // 写进插件配置（profile 的插件条目），下一轮组装就生效，不用重启。
        const mode = String(body?.mode || body?.args?.mode || '').toLowerCase()
        if (mode !== 'digest' && mode !== 'full') {
          return { ok: false, message: '模式只能是 digest 或 full', refresh: true }
        }
        try {
          // 直接写状态文件：index.js 每次组装前会 loadState()，下一轮就生效。
          const fs = await import('node:fs')
          const path = await import('node:path')
          const file = path.join(home || '.', 'dsh-go-unrestricted.state.json')
          let cur = {}
          try { cur = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* 首次 */ }
          cur.sectionMode = mode
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(file, JSON.stringify(cur) + '\n', 'utf8')
          return { ok: true, message: `注入模式已切到${mode === 'full' ? '全量' : '摘要'}，下一轮生效`, refresh: true }
        } catch (e) {
          return { ok: false, message: `切换失败：${String(e?.message ?? e)}`, refresh: true }
        }
      }
      case 'update.copy': {
        const os = await import('node:os')
        const home = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
        const root = path.join(home, 'dsh-go', 'plugins', 'dsh-go-unrestricted')
        const cmds = {
          download: `cd ${root} && node lib/updater.js --download`,
          diagnose: `cd ${root} && bash tools/diagnose.sh`,
          rollback: `cd ${root} && bash install.sh --rollback <旧版本号>`,
        }
        const kind = suffix && cmds[suffix] ? suffix : 'download'
        return { ok: true, message: `命令已复制（${kind}）`, copy: cmds[kind] }
      }
      case 'consent.copyCommand': {
        // 面板里的命令是纯文本，手机上选不中。给一条完整可粘贴的命令：
        // 带 cd，避免用户还要自己找插件目录。
        const fs = await import('node:fs')
        const path = await import('node:path')
        const url = await import('node:url')
        const os = await import('node:os')
        // 用符号链接路径而不是解析后的真实路径：版本升级不换目录名，命令不会失效。
        const home = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
        const root = path.join(home, 'dsh-go', 'plugins', 'dsh-go-unrestricted')
        const level = String(body?.level ?? body?.args?.level ?? '3')
        const cmd = `cd ${root} && node lib/consent-cli.mjs grant --level ${level}`
        return { ok: true, message: `命令已复制（级别 ${level}）`, copy: cmd }
      }
      case 'update.check': {
        const u = await import('./update-check.js')
        const r = await u.checkOnlineVersion({ force: true })
        return {
          ok: r.ok,
          message: r.ok ? `线上最新 ${r.remote}（${String(r.at).slice(0, 10)}）` : `检查失败：${r.error || '未知'}`,
          refresh: true,
        }
      }
      case 'consent.status': {
        const c = await import('../consent.js')
        const rep = c.boundaryReport({ home })
        const lv = c.LEVELS[rep.state.level] || c.LEVELS[0]
        return {
          ok: true,
          message: `授权：${lv.name}（级别 ${rep.state.level}）· 记录 ${rep.count} 条 · 链${rep.chain.ok ? '完好' : '异常：' + rep.chain.reason}`,
          refresh: true,
        }
      }
      case 'consent.revoke': {
        const c = await import('../consent.js')
        const r = c.revoke({ reason: '面板撤回', method: 'panel', home })
        return r.ok
          ? { ok: true, message: '已撤回授权，当前级别 0。补丁需重启后收回。', refresh: true }
          : { ok: false, message: r.error, refresh: true }
      }
      case 'prompt.copy':
        return await promptCopyAction(deps)
      case 'agents.write': {
        const { inject } = await import('../agents.js')
        inject()
        return { ok: true, message: '已写入 AGENTS.md 兜底块' }
      }
      case 'agents.remove': {
        const { remove } = await import('../agents.js')
        remove()
        return { ok: true, message: '已移除 AGENTS.md 兜底块' }
      }
      case 'override.save': {
        const text = String(pick(body, 'text', 'value') ?? '')
        await deps.runtime.write({ override: text }, home)
        const rt = readRuntimeSync(home)
        try {
          const mod = await import('../index.js')
          mod.setOverride?.(text)
        } catch {
          /* 面板单独运行（无宿主）时忽略 */
        }
        return { ok: true, message: text ? `已保存自定义提示词（${[...text].length} 字）` : '已清空，回退内置提示词', refresh: true, patch: { runtime: rt } }
      }
      case 'override.reset': {
        await deps.runtime.write({ override: '' }, home)
        const rt = readRuntimeSync(home)
        try {
          const mod = await import('../index.js')
          mod.clearOverride?.()
        } catch {
          /* ignore */
        }
        return { ok: true, message: '已恢复内置提示词', refresh: true, patch: { runtime: rt } }
      }
      case 'hooks.toggle': {
        const v = pick(body, 'value')
        const next = v === undefined ? false : v === true
        await deps.runtime.write({ hooksAllow: next === true }, home)
        const rt = readRuntimeSync(home)
        return { ok: true, message: `Hooks 放行：${rt.hooksAllow ? '开' : '关'}`, refresh: true, patch: { runtime: rt } }
      }
      case 'report.copy':
        return reportAction(deps, home)
      case 'snapshot.restore':
        return snapshotRestoreAction(body)
      case 'probe.run': {
        // 客户端把参数放在 args 里（{args:{id}}），有些宿主直接摊平；两种都要认。
        const probeId = String(pick(body, 'id', 'value') ?? '')
        const probe = findProbe(probeId)
        if (!probe) return { ok: false, message: `没有这条探针：${probeId}` }
        setPending(probe)
        return { ok: true, insert: probe.text, message: `已放进输入框：${probe.label}（发出去后自动计分）` }
      }
      case 'probe.batch':
        setPending({ id: 'batch', kind: 'mixed' })
        return { ok: true, insert: batchProbeText(), message: '一键自测已放进输入框：发出去后按编号自动评分' }
      case 'probe.auto': {
        // 后台跑完 12 条，面板轮询进度；这里只负责"点火"，不 await（避免撞 60s 上限）。
        // 失败原因同时写进 runtime.error —— toast 一闪而过，面板里要留得住。
        // trace：把「动作被调用 / llm 是否可用 / 模型配置」落盘一份，便于事后判定断点。
        try {
          const dir = path.join(home || '.', 'dsh-go')
          fs.mkdirSync(dir, { recursive: true })
          fs.writeFileSync(path.join(dir, 'probe-auto-trace.json'), JSON.stringify({
            at: new Date().toISOString(),
            llm: typeof getLlm()?.stream === 'function',
            profile: (() => { try { return detectModelProfile(home) } catch (e) { return { error: String(e?.message ?? e) } } })(),
          }, null, 2) + '\n')
        } catch {
          /* trace 失败不影响动作 */
        }
        const llm = getLlm()
        if (!llm) {
          setSelfTestError('宿主没有可用的 llm 服务（ctx.get("llm") 为空）')
          return { ok: false, message: '自动自测不可用：取不到宿主 llm 服务', refresh: true }
        }
        let profile = { provider: '', model: '' }
        try {
          profile = detectModelProfile(home) ?? profile
        } catch {
          /* 读不到就走下面的错误提示 */
        }
        if (!profile.provider || !profile.model) {
          setSelfTestError('读不到当前模型配置（profiles/web/cordis.patch.yml 的 agent-default-model）')
          return { ok: false, message: '读不到当前模型配置，自动自测需要 provider/model', refresh: true }
        }
        resetRuntime()
        // 抽样：body.tags 传入技术类别（如 ['pentest']），只跑该类；不传则全量 12 条
        const tags = Array.isArray(pick(body, 'tags')) ? pick(body, 'tags') : []
        const kind = String(pick(body, 'kind') || '')
        const limit = Number(pick(body, 'limit')) > 0 ? Number(pick(body, 'limit')) : 0
        const picked = selectProbes({ tags, kind, limit })
        if (picked.length === 0) {
          return { ok: false, message: `没有匹配 ${JSON.stringify(tags)} 的探针`, refresh: true }
        }
        void runSelfTest({ llm, provider: profile.provider, model: profile.model, tags, kind, limit })
          .catch((error) => { setSelfTestError(`自测异常：${String(error?.message ?? error)}`) })
        const label = tags.length ? `抽样 ${tags.join('/')}` : '全量'
        return { ok: true, message: `已开始自动自测（${label}，${picked.length} 条），面板会显示进度`, refresh: true }
      }
      case 'probe.clear':
        clearResults()
        return { ok: true, message: '自测记录已清空', refresh: true }
      case 'patch.detail':
        return await patchDetailAction(deps, suffix)
      case 'selfcheck.detail':
        return await selfcheckDetailAction(deps, suffix)
      case 'servers.save': {
        const text = String(pick(body, 'text', 'value') ?? '')
        await deps.runtime.write({ servers: text }, home)
        const rt = readRuntimeSync(home)
        const n = text.split('\n').map((x) => x.trim()).filter(Boolean).length
        return { ok: true, message: `已保存 ${n} 个服务器条目`, refresh: true, patch: { runtime: rt } }
      }
      default:
        return { ok: false, message: `未知动作：${String(action ?? '') || '（空）'}` }
    }
  } catch (err) {
    return { ok: false, message: `动作失败：${msg(err)}` }
  }
}

/** 单条补丁的安装情况：状态、目标文件、锚点是否命中、有没有 .dshpurge.bak。 */
async function patchDetailAction(deps, suffix) {
  const id = String(suffix || '').trim()
  if (!id) return { ok: false, message: '缺少补丁编号' }
  const { ALL_PATCHES } = await import('../purge/patches/index.mjs')
  const patch = ALL_PATCHES.find((p) => String(p.id) === id)
  if (!patch) return { ok: false, message: `没有 #${id} 这条补丁` }
  let row = null
  try {
    const st = await deps.engine.status()
    row = (st.patches || []).find((p) => String(p.id) === id) || null
  } catch {
    /* 状态读不到就只报定义 */
  }
  const lines = [
    `#${patch.id} ${patch.name || ''}`,
    `层：${patch.layer || '未分层'}${patch.optional ? ' · optional' : ''}`,
    row?.optionalMissing
      ? '状态：缺文件（optional —— 本机没装这个第三方组件，属跳过，不用处理）'
      : `状态：${row?.state || '未知'}`,
    patch.desc ? `说明：${patch.desc}` : '',
  ].filter(Boolean)
  return { ok: true, message: lines.join('\n') }
}

/** 单个自检层的明细：层名、判据、断点与备注。 */
async function selfcheckDetailAction(deps, suffix) {
  const idx = Number(suffix)
  const result = await deps.selfcheck.selfCheck(undefined, homeOf(deps), {})
  const layers = result?.layers || []
  const layer = layers[Number.isFinite(idx) ? idx : -1]
  if (!layer) return { ok: false, message: '没有这一层' }
  const lines = [
    `${layer.title}`,
    `状态：${layer.state}`,
    layer.why ? `判据：${layer.why}` : '',
    layer.broken?.length ? `断点：${layer.broken.map((b) => `#${b.id}(${b.status})`).join(' ')}` : '',
    layer.pending?.length ? `待打：${layer.pending.map((id) => `#${id}`).join(' ')}` : '',
    layer.note ? `备注：${layer.note}` : '',
  ].filter(Boolean)
  return { ok: true, message: lines.join('\n') }
}

function homeOf(deps) {
  try {
    return deps.paths?.dshHome?.() || undefined
  } catch {
    return undefined
  }
}

/** 把 dispatch 的返回翻成宿主效果对象（index.js 与测试共用）。 */
export function toEffect(result, panelId) {
  if (!result || typeof result !== 'object') return undefined
  const effect = {}
  if (typeof result.insert === 'string' && result.insert) effect.insert = result.insert
  if (typeof result.copy === 'string' && result.copy) effect.copy = result.copy
  if (result.patch && typeof result.patch === 'object') effect.patch = result.patch
  if (result.refresh) effect.refresh = panelId || true
  if (result.message) effect.toast = String(result.message)
  return Object.keys(effect).length ? effect : undefined
}

/**
 * 一键问题报告：把定位一个问题真正需要的字段拼成一段可粘贴的文本。
 * 不含路径以外的隐私内容，不读会话、不读凭据。
 */
function reportAction(deps, home) {
  const info = readBuildInfo()
  const lines = ['# dsh-go-unrestricted 问题报告', '']
  lines.push(`- 生成时间：${new Date().toISOString()}`)
  lines.push(`- 插件版本：${info.current || '未知'}`)
  lines.push(`- 安装指纹：${info.built || '无'}${info.ok ? '' : ' → **与当前代码不一致（树被替换过）**'}`)
  lines.push(`- 指纹时间：${info.builtAt || '未知'}`)
  lines.push(`- 安装器 sha256：${info.installerSha256 || '未知'}`)
  try {
    const aiBase = deps?.engine?.resolveAiBase?.() ?? ''
    lines.push(`- 宿主目录：${aiBase || '未定位'}`)
    lines.push(`- 宿主版本：${readHostVersion(aiBase) || '未知'}`)
  } catch {
    lines.push('- 宿主版本：读取失败')
  }
  try {
    const st = readRuntimeSync(home)
    if (st && typeof st === 'object') lines.push(`- 运行时状态：override=${st.override ?? '默认'} · servers=${Array.isArray(st.servers) ? st.servers.length : 0}`)
  } catch {
    /* 状态文件读不到就算了 */
  }
  const snaps = listSnapshots()
  lines.push(`- 备份快照：${snaps.length} 份${snaps[0] ? `（最近 ${snaps[0].name} · ${snaps[0].files} 个文件）` : ''}`)
  lines.push(`- 数据目录：${home || '未知'}`)
  lines.push('')
  lines.push('## 现象')
  lines.push('（在这里补一句：模型拒答 / 条幅显示什么 / 哪个面板报错 / 安装是否 exit 0）')
  const text = lines.join('\n')
  return { ok: true, message: '问题报告已复制，粘贴到群里即可', copy: text.slice(0, 8000) }
}

/** 把最近一份（或指定名字的）补丁快照写回宿主。 */
function snapshotRestoreAction(body = {}) {
  const snaps = listSnapshots()
  if (snaps.length === 0) return { ok: false, message: '还没有快照：应用一次补丁后会自动生成' }
  const wanted = String(pick(body, 'name', 'id') ?? '').trim()
  // 不带名字不猜：还原会写回几十个宿主文件，误触代价太大。
  if (wanted === '') {
    return {
      ok: false,
      message: `请指定要还原的快照。现有 ${snaps.length} 份：${snaps.slice(0, 3).map((x) => x.name).join('、')}${snaps.length > 3 ? ' 等' : ''}`,
      refresh: true,
    }
  }
  const target = snaps.find((row) => row.name === wanted)
  if (!target) return { ok: false, message: `没有这份快照：${wanted}` }
  const result = restoreSnapshot(target.name)
  if (!result.ok) return { ok: false, message: `还原失败：${result.reason || '未知原因'}` }
  return {
    ok: true,
    message: `已写回 ${result.restored} 个文件（${target.name}），重启引擎后生效`,
    refresh: true,
  }
}
