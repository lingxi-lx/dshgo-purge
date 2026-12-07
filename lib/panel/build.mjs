// YG助手 / 引擎配置面板 —— 视图拼装层（纯函数，零 IO）。
//
// 三条硬上限是这里真正的信息架构约束：
//   · 视图 JSON ≤ 32 KiB
//   · 组件节点 ≤ 120
//   · 输入控件（toggle 等）每视图 ≤ 32，且 bind 必须唯一
// 所以主面板只放会改状态的开关，明细一律降级成 list 行（1 行 1 节点），超预算时把
// 非关键段折成一行提示，而不是让整块面板变成「插件界面有误」。
//
// 这里不 import '@dsh-go/plugin-kit'：插件目录没有 node_modules，宿主注入的也不一定
// 带它，静态 import 失败会连累整个插件加载。adaptView 因此按 SDK 语义在本地实现
// （对照 dshgo-doc/sdk/plugin-kit/lib/caps.js）。

// 补丁语义分层：把「身份/审批/沙箱/工具/界面」这些人在乎的问题分开算，
// 而不是按实现手段（提示词/代码）分。纯函数，不碰宿主文件。
import fs from 'node:fs'
import { groupRowsByLayer, CATEGORY_REASONS } from '../patch-explain.mjs'
import { configGuardOf } from './state.mjs'

/** 面板预算。数字与 panel-plan.md 记录的上限一一对应。 */
export const PANEL_LIMITS = Object.freeze({
  nodes: 120,
  inputs: 32,
  bytes: 32768,
  depth: 8,
  children: 32,
})

/** 视图 v2 全量组件；caps 未声明 components 时只认 v1 子集。 */
const V1_COMPONENTS = Object.freeze([
  'stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm',
  'list', 'keyValue', 'progress', 'table', 'actions', 'image',
])

const V2_COMPONENTS = Object.freeze([
  ...V1_COMPONENTS,
  'textField', 'number', 'stepper', 'toggle', 'slider', 'select', 'segmented', 'chips', 'date', 'time',
  'rating', 'form', 'tabs', 'collapsible', 'accordion', 'carousel', 'timeline', 'grid', 'badge', 'tag',
  'avatar', 'codeBlock', 'divider', 'spacer', 'emptyState', 'gallery',
])

/** 输入控件类型：计入「每视图 ≤ 32 个输入」的预算。 */
const INPUT_TYPES = new Set([
  'textField', 'number', 'stepper', 'toggle', 'slider', 'select', 'segmented', 'chips',
  'date', 'time', 'rating',
])

/** 降级时被直接丢弃的组件（无法用文本表达）。 */
const DROPPED = new Set(['actions', 'image', 'avatar', 'divider', 'spacer'])

// 三个 id 各自有独立的标题与 headline（补丁 / 备份摘要）；redteam 走 panel/redteam.mjs。
// 这里不再把旧 id 夹回 purge，否则三个入口打开的是同一张总览。
export const PANEL_IDS = Object.freeze(['purge', 'redteam'])

const PANEL_TITLES = Object.freeze({
  purge: 'YG助手',
})

// ── 小工具 ────────────────────────────────────────────────────────────────

import { compareVersions } from './update-check.js'

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

function str(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return ''
  }
}

/** 标签 ≤200 字符、正文 ≤2000 字符；超了截断加省略号，别让宿主整块拒收。 */
function clip(v, n = 200) {
  const t = str(v)
  if (t.length <= n) return t
  return `${t.slice(0, Math.max(1, n - 1))}…`
}

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function pct(part, total) {
  const t = num(total)
  if (t <= 0) return 0
  return Math.round((num(part) / t) * 100)
}

function node(type, props = {}) {
  const out = { type }
  for (const [k, v] of Object.entries(props)) if (v !== undefined) out[k] = v
  return out
}

const textNode = (text, props = {}) => node('text', { text: clip(text, 2000), ...props })
const calloutNode = (text, tone = 'info') => node('callout', { tone, text: clip(text, 2000) })
const metricNode = (label, value, caption, tone) =>
  node('metric', { label: clip(label, 200), value: clip(value, 64), caption: caption ? clip(caption, 200) : undefined, tone })
const kvNode = (items) => node('keyValue', { items: items.slice(0, 24).map(([k, v]) => [clip(k, 200), clip(v, 500)]) })
const listNode = (items) => node('list', { items: items.slice(0, 50) })
const actionsNode = (items) => node('actions', { items: items.slice(0, 4) })

/** 进度条：一条比例用图形说，比「72/90」这种纯文本一眼能看出缺口。 */
const progressNode = (label, value, max, tone) =>
  node('progress', {
    label: clip(label, 200),
    value: Math.max(0, Math.round(num(value))),
    max: Math.max(1, Math.round(num(max, 100))),
    tone,
  })

/** actions 里的按钮是行数据，不是组件节点（没有 type 字段）。 */
function row(props) {
  const out = {}
  for (const [k, v] of Object.entries(props)) if (v !== undefined) out[k] = v
  return out
}

const btn = (label, action, icon, style) => row({ label: clip(label, 200), action, icon, style })

/** 开关：必须带 bind，否则宿主渲染成不可点。 */
const toggleNode = (label, bind, action, args) =>
  node('toggle', {
    label: clip(label, 200),
    bind,
    onChange: args === undefined ? action : { id: action, args },
  })

const section = (label, children, opts = {}) => ({
  label,
  children: children.filter(Boolean),
  critical: opts.critical === true,
  /** 钉住的段即便超预算也不折叠：里面有开关/按钮，折掉面板就等于废了。 */
  pinned: opts.pinned === true,
  expanded: opts.expanded === true,
  summary: clip(opts.summary ?? '', 200),
})

// ── 预算计量 ──────────────────────────────────────────────────────────────

function eachNode(view, visit) {
  if (Array.isArray(view)) {
    for (const item of view) eachNode(item, visit)
    return
  }
  if (!isObj(view) || typeof view.type !== 'string') return
  visit(view)
  if (Array.isArray(view.children)) eachNode(view.children, visit)
  if (Array.isArray(view.items)) {
    for (const item of view.items) if (isObj(item) && Array.isArray(item.children)) eachNode(item.children, visit)
  }
}

/** 组件节点计数（与宿主 walkView 的遍历口径一致）。 */
export function countNodes(view) {
  let n = 0
  eachNode(view, () => {
    n += 1
  })
  return n
}

/** 输入控件计数。 */
export function countInputs(view) {
  let n = 0
  eachNode(view, (n2) => {
    if (INPUT_TYPES.has(n2.type)) n += 1
  })
  return n
}

/** 组件嵌套深度（根 stack 记 1）。 */
export function viewDepth(view) {
  let max = 0
  const walk = (n, d) => {
    if (Array.isArray(n)) {
      for (const item of n) walk(item, d)
      return
    }
    if (!isObj(n) || typeof n.type !== 'string') return
    if (d > max) max = d
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, d + 1)
    if (Array.isArray(n.items)) {
      for (const item of n.items) if (isObj(item) && Array.isArray(item.children)) walk(item.children, d + 1)
    }
  }
  walk(view, 1)
  return max
}

function viewBytes(view) {
  try {
    return Buffer.byteLength(JSON.stringify(view), 'utf8')
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * 预算体检。测试里对四个面板都跑一遍；运行时 buildView 用它决定要不要降级。
 * @returns {{ok:boolean,nodes:number,inputs:number,bytes:number,depth:number,issues:string[]}}
 */
export function assertBudget(view, limits = PANEL_LIMITS) {
  const nodes = countNodes(view)
  const inputs = countInputs(view)
  const bytes = viewBytes(view)
  const depth = viewDepth(view)
  const issues = []
  if (nodes > limits.nodes) issues.push(`组件节点 ${nodes} 超过 ${limits.nodes}`)
  if (inputs > limits.inputs) issues.push(`输入控件 ${inputs} 超过 ${limits.inputs}`)
  if (bytes > limits.bytes) issues.push(`视图 ${bytes} 字节超过 ${limits.bytes}`)
  if (depth > limits.depth) issues.push(`嵌套深度 ${depth} 超过 ${limits.depth}`)
  const kids = Array.isArray(view?.children) ? view.children.length : 0
  if (kids > limits.children) issues.push(`根子组件 ${kids} 超过 ${limits.children}`)
  return { ok: issues.length === 0, nodes, inputs, bytes, depth, issues }
}

// ── 状态取值（全部防御式，state 可能是半成品） ─────────────────────────────

function engineOf(state) {
  const e = isObj(state?.engine) ? state.engine : {}
  const patches = Array.isArray(e.patches) ? e.patches : []
  return {
    ok: e.ok !== false && !e.error,
    error: str(e.error),
    aiBase: str(e.aiBase),
    total: num(e.total, patches.length),
    // totalAll 保留在数据模型里（网页端/CLI 需要时可用），但面板不再展示"总数上限"，
    // 因为它随宿主版本增删，和文档口径对不上。
    totalAll: num(e.totalAll, patches.length),
    notApplicable: num(e.notApplicable),
    applied: num(e.applied),
    pending: num(e.pending),
    drifted: num(e.drifted),
    missing: num(e.missing),
    already: num(e.already),
    na: num(e.na),
    line: str(e.line),
    patches: patches.slice(0, 200).map((p) => ({
      id: str(p?.id),
      name: str(p?.name),
      state: str(p?.state) || 'unknown',
      layer: str(p?.layer),
    })),
  }
}

function selfcheckOf(state) {
  const s = isObj(state?.selfcheck) ? state.selfcheck : {}
  const layers = Array.isArray(s.layers) ? s.layers : []
  const hints = Array.isArray(s.hints) ? s.hints : []
  const patch = isObj(s.patch) ? s.patch : {}
  return {
    ok: s.ok === true,
    state: str(s.state) || 'unknown',
    line: str(s.line),
    needsApply: s.needsApply === true,
    hostVersion: str(s.hostVersion ?? s.host_version),
    level: str(s.level),
    qualified: s.qualified === true,
    patch: { applied: num(patch.applied), total: num(patch.total) },
    // summary 透传：顶部「全部层」要显示 22 = 宿主 20 + 注入 1 + 权限 1 的拆解
    summary: {
      host: { total: num(s.summary?.host?.total), passed: num(s.summary?.host?.passed) },
      runtime: { total: num(s.summary?.runtime?.total), passed: num(s.summary?.runtime?.passed) },
      config: { total: num(s.summary?.config?.total), passed: num(s.summary?.config?.passed) },
    },
    layers: layers.slice(0, 40).map((l) => ({
      kind: str(l?.kind) || 'host',
      title: str(l?.title) || '（未命名层）',
      state: str(l?.state) || 'unknown',
      note: str(l?.note),
      broken: Array.isArray(l?.broken) ? l.broken.map((b) => ({ id: str(b?.id), status: str(b?.status) })) : [],
      pending: Array.isArray(l?.pending) ? l.pending.map(str) : [],
    })),
    hints: hints.slice(0, 6).map((h) => ({ title: str(h?.title), action: str(h?.action) })),
  }
}

function presetsOf(state) {
  const p = isObj(state?.presets) ? state.presets : {}
  const items = Array.isArray(p.items) ? p.items : []
  return {
    ready: p.ready === true,
    error: str(p.error),
    items: items.map((it) => ({
      name: str(it?.name),
      label: str(it?.label) || str(it?.name),
      installed: it?.installed === true,
      dir: str(it?.dir),
      describe: str(it?.describe),
      installable: it?.installable !== false,
    })),
  }
}

function identityOf(state) {
  const i = isObj(state?.identity) ? state.identity : {}
  return {
    bytes: num(i.bytes),
    agentsBlock: i.agentsBlock === true,
    agentsPath: str(i.agentsPath),
  }
}

function backupOf(state) {
  const b = isObj(state?.backup) ? state.backup : {}
  return {
    dir: str(b.dir),
    count: num(b.count),
    latestAt: str(b.latestAt),
    bytes: num(b.bytes),
  }
}

function optInOf(state) {
  const o = isObj(state?.optIn) ? state.optIn : {}
  return { p18: o.p18 === true, p19: o.p19 === true, ids: Array.isArray(o.ids) ? o.ids.map(str) : [] }
}

function runtimeOf(state) {
  const r = isObj(state?.runtime) ? state.runtime : {}
  return {
    enabled: r.enabled !== false,
    engine: r.engine !== false,
    hooksAllow: r.hooksAllow === true,
    servers: typeof r.servers === 'string' ? r.servers : '',
    override: typeof r.override === 'string' ? r.override : '',
    presetId: typeof r.presetId === 'string' ? r.presetId : '',
    presetActive: r.presetActive !== false,
    presetKnown: r.presetKnown === true,
  }
}

/**
 * 真正生效与否。
 * enabled 只是插件自己的总闸（默认开）；真正决定注入与补丁的是「当前会话模式」：
 * 红队 / 无限制 / 无限制·子任务 = 双开，其余模式一律双关。探测不到模式时按开处理。
 */
function effectiveOn(rt) {
  return rt.enabled && (rt.presetActive || !rt.presetKnown)
}

/** 面板上把模式 id 说成人话。 */
function presetNameOf(rt) {
  const map = {
    unrestricted: '无限制模式',
    'unrestricted-child-b5beb73b2d': '无限制模式 · 子任务',
    redteam: '红队模式',
  }
  if (!rt.presetKnown) return '未探测到'
  return map[rt.presetId] || rt.presetId || '默认模式'
}

function metaOf(state) {
  const m = isObj(state?.meta) ? state.meta : {}
  return {
    pluginVersion: str(m.pluginVersion) || '未知',
    pluginName: str(m.pluginName) || 'dsh-go-unrestricted',
    dataDir: str(m.dataDir),
    statePath: str(m.statePath),
    at: str(state?.at),
    errors: Array.isArray(state?.errors) ? state.errors : [],
  }
}

function humanBytes(n) {
  const v = num(n)
  if (v <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let i = 0
  let x = v
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024
    i += 1
  }
  return `${x >= 10 || i === 0 ? Math.round(x) : x.toFixed(1)} ${units[i]}`
}

function stateLabel(s) {
  switch (s) {
    case 'ok':
      return '正常'
    case 'broken':
      return '有层没通过'
    case 'pending':
      return '待重打'
    case 'na':
      return '跳过'
    case 'off':
      return '未开启'
    case 'applied':
      return '已应用'
    case 'already':
      return '已就位'
    case 'drifted':
      return '对不上'
    case 'not_needed':
      return '无需处理'
    case 'missing_file':
      return '缺文件'
    case 'optional_skip':
      return '未装·跳过'
    case 'mismatch':
      return '内容不符'
    default:
      return s || '未知'
  }
}

function toneOfState(s) {
  if (s === 'ok' || s === 'applied' || s === 'already' || s === 'not_needed' || s === 'optional_skip') return 'good'
  if (s === 'broken' || s === 'missing_file' || s === 'mismatch') return 'bad'
  if (s === 'pending' || s === 'drifted' || s === 'unknown') return 'warn'
  return undefined
}

function selfcheckTone(sc) {
  if (sc.state === 'ok') return 'good'
  if (sc.state === 'broken') return 'bad'
  if (sc.state === 'pending' || sc.state === 'inferred') return 'warn'
  return 'info'
}

// ── 通用片段 ──────────────────────────────────────────────────────────────

function errorCallout(meta) {
  if (!meta.errors.length) return null
  const first = meta.errors
    .slice(0, 3)
    .map((e) => `${str(e?.source) || '未知来源'}：${clip(e?.message ?? e, 120)}`)
    .join('；')
  return calloutNode(`有 ${meta.errors.length} 个数据源读取失败：${first}${meta.errors.length > 3 ? ' …' : ''}`, 'warn')
}

function engineHeadline(eng, rt) {
  const parts = [
    `引擎层 ${eng.applied}/${eng.total || '?'}`,
    eng.drifted ? `漂移 ${eng.drifted}` : '',
    eng.pending ? `待打 ${eng.pending}` : '',
    eng.missing ? `缺文件 ${eng.missing}` : '',
    rt.engine ? '' : '引擎层开关已关',
  ].filter(Boolean)
  return parts.join(' · ')
}

function optInWarning(opt) {
  if (!opt.p18 && !opt.p19) return null
  const on = [opt.p18 ? '#18' : '', opt.p19 ? '#19' : ''].filter(Boolean).join('、')
  return calloutNode(`${on} 已开启：这两条会取消上下文保护，只在明确需要时才留。`, 'warn')
}

// ══ YG助手 面板：4 段，按「打开面板想干什么」组织 ══════════════════════════
//   免责声明 = 用之前该知道的事
//   模式     = 现在跑的是什么、为什么不生效
//   引擎     = 出问题了吗、要重打哪些补丁
//   维护     = 怎么修、怎么更新、怎么还原
//
// 2026-12-07 整版重做：拒答测试、授权命令 / 授权状态、首次使用确认、自定义提示词、
// 服务器名单、Hooks 开关、#18/#19 opt-in、复制报告/复制下载命令/复制排障命令、
// 新手三步大段说明全部移除。留下的每一行都对应一个「现在要做的决定」。
// 数据层不动：探针、授权账本、opt-in 仍由 CLI / 注入本体使用，只是不再占面板。

/** 读仓库根目录 DISCLAIMER.md，转成面板可渲染的纯文本段落。 */
function disclaimerParagraphs() {
  let raw = ''
  try {
    const url = new URL('../../DISCLAIMER.md', import.meta.url)
    raw = fs.readFileSync(url, 'utf8')
  } catch {
    return []
  }
  const lines = raw.split('\n')
  const out = []
  let buf = []
  const flush = () => {
    const t = buf.join('\n').trim()
    if (t) out.push(t)
    buf = []
  }
  let sawFirstH1 = false
  for (const line of lines) {
    if (!sawFirstH1 && /^#\s+/.test(line)) {
      sawFirstH1 = true
      continue
    }
    const l = line.trimEnd()
    if (/^---\s*$/.test(l)) { flush(); continue }
    if (/^##\s+/.test(l)) {
      flush()
      buf.push(l.replace(/^##\s+/, ''))
      continue
    }
    if (!l.trim()) { flush(); continue }
    if (/^\|/.test(l.trim())) {
      if (/^\|[\s\-:|]+\|\s*$/.test(l.trim())) continue
      const cells = l.trim().split('|').slice(1, -1).map((s) => s.trim()).filter(Boolean)
      if (cells.length >= 2) buf.push(`${cells[0]}：${cells.slice(1).join(' ')}`)
      else if (cells.length === 1) buf.push(cells[0])
      continue
    }
    buf.push(l.replace(/\*\*/g, '').replace(/`/g, '').replace(/^-\s+/, '· '))
  }
  flush()
  return out.filter((t) => t.length > 0)
}

// ── 段：免责声明 ──────────────────────────────────────────────────────────

function noticeSection() {
  const paras = disclaimerParagraphs()
  const kids = [
    calloutNode('使用前读一遍。继续使用即表示你接受以下条款；全文在仓库根目录 DISCLAIMER.md。', 'info'),
  ]
  if (paras.length) {
    for (const para of paras.slice(0, 12)) kids.push(textNode(para))
  } else {
    kids.push(calloutNode('未能读取 DISCLAIMER.md。完整条款见仓库根目录同名文件。', 'warn'))
  }
  return section('免责声明', kids, { summary: '适用范围 · 功能边界 · 禁止用途 · 责任 · 记录' })
}

// ── 段：模式 ──────────────────────────────────────────────────────────────

function modeSection(state) {
  const rt = runtimeOf(state)
  const id = identityOf(state)
  const presets = presetsOf(state)
  const on = effectiveOn(rt)
  const installed = presets.items.filter((i) => i.installed)
  const kids = []

  if (on) {
    kids.push(calloutNode(`**运行中** · ${presetNameOf(rt)} · 引擎层${rt.engine ? '已开' : '关着'}`, 'good'))
  } else if (rt.enabled) {
    kids.push(
      calloutNode(
        `**当前模式是「${presetNameOf(rt)}」，YG助手 不生效** —— 不注入、不打补丁。把会话右下角的模式切到「无限制模式」或「红队模式」，下一回合生效。`,
        'bad',
      ),
    )
  } else {
    kids.push(calloutNode('**YG助手 未启用** —— 当前会话按宿主默认规则回答。', 'bad'))
  }

  kids.push(
    kvNode([
      ['当前模式', presetNameOf(rt)],
      ['注入文本', `${id.bytes} B`],
      ['AGENTS.md 兜底', id.agentsBlock ? '已写入' : '未写入'],
    ]),
  )

  if (installed.length) {
    kids.push(
      listNode(
        installed.slice(0, 8).map((i) => {
          const isCurrent = rt.presetId && String(i.name).includes(rt.presetId)
          return {
            title: i.label || i.name,
            subtitle: clip(i.describe, 60) || undefined,
            icon: 'skill',
            ...(isCurrent ? { trailing: '当前', tone: 'good' } : {}),
          }
        }),
      ),
    )
  } else if (presets.ready) {
    kids.push(calloutNode('还没有装模式预设 —— 用终端重跑一次安装脚本即可。', 'warn'))
  } else {
    kids.push(calloutNode('预设模块未就绪 —— 模式下拉里不会出现 YG助手 的模式。', 'warn'))
  }

  kids.push(actionsNode([btn('刷新状态', 'engine.refresh', 'refresh')]))
  return section(`模式 · ${on ? '运行中' : '未生效'}`, kids, {
    summary: `${presetNameOf(rt)} · 注入 ${id.bytes} B`,
  })
}

// ── 段：补丁明细（工具段用） ───────────────────────────────────────────────

const PATCH_ROW_LIMIT = 45

function patchSection(state, maxRows = PATCH_ROW_LIMIT) {
  const eng = engineOf(state)
  const children = []

  const RANK = { drifted: 0, pending: 1, partial: 2, missing_file: 3, off: 4, optional_skip: 5, not_needed: 5, applied: 6, already: 7 }
  const groups = new Map()
  for (const p of eng.patches) {
    const key = p.layer || '其他'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(p)
  }
  const order = ['提示词', '代码', '工具', '0.1.5 兼容', '0.2.0 兼容', '其他']
  const keys = [...groups.keys()].sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })

  let budget = maxRows
  let shown = 0
  for (const key of keys) {
    const rows = groups.get(key).slice().sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || Number(a.id) - Number(b.id))
    const bad = rows.filter((r) => !['applied', 'already', 'not_needed', 'off', 'optional_skip'].includes(r.state)).length
    const take = rows.slice(0, Math.max(0, budget))
    if (!take.length) continue
    children.push(textNode(`${key}（${rows.length} 条${bad ? ` · ${bad} 条需处理` : ' · 全部就位'}）`))
    children.push(
      listNode(
        take.map((p) => ({
          title: `#${p.id} ${p.name || '（未命名）'}`,
          subtitle: stateLabel(p.state),
          trailing: stateLabel(p.state),
          tone: toneOfState(p.state),
          icon: p.state === 'applied' || p.state === 'already' ? 'check' : 'info',
          action: `patch.detail.${p.id}`,
        })),
      ),
    )
    budget -= take.length
    shown += take.length
  }
  if (!shown) {
    children.push(
      calloutNode(
        eng.patches.length ? '没有可展示的补丁条目。' : '还没读到补丁清单 —— 点「刷新状态」，或终端跑 node lib/engine.js status。',
        eng.patches.length ? 'good' : 'warn',
      ),
    )
  }
  if (eng.patches.length > shown) {
    children.push(textNode(`列表只列前 ${shown} 条，其余用终端看：node lib/engine.js status`))
  }
  return section('补丁', children, {
    summary: `${eng.applied}/${eng.total || '?'} 就位 · ${eng.drifted} 漂移 · ${eng.pending} 待打`,
  })
}

const LAYER_SKIP = new Set(['not_needed', 'off', 'na', 'missing_file', 'optional_skip'])

/** 语义分层：把补丁按「人在乎的事」折成 6 条进度，而不是按实现手段。 */
function semanticLayerNodes(patches) {
  const rows = patches.map((p) => ({ name: p.name, status: p.state }))
  const groups = groupRowsByLayer(rows).filter((g) => g.total > 0)
  if (!groups.length) return []
  const out = []
  for (const g of groups) {
    const needFix = g.rows.filter((r) => !['applied', 'already'].includes(r.status) && !LAYER_SKIP.has(r.status)).length
    const tone = g.applied === g.total ? 'good' : needFix > 0 ? 'warn' : 'info'
    out.push(progressNode(`${g.zh}${needFix ? ` · ${needFix} 条待处理` : g.applied === g.total ? ' ✓' : ''}`, g.applied, g.total, tone))
  }
  return out
}

// ── 段：引擎 ──────────────────────────────────────────────────────────────

function engineSection(state) {
  const eng = engineOf(state)
  const sc = selfcheckOf(state)
  const bad = sc.layers.filter((l) => l.state !== 'ok' && l.state !== 'na')
  const okCount = sc.layers.filter((l) => l.state === 'ok').length
  const kids = []

  kids.push(textNode(`**引擎自检** · ${okCount}/${sc.layers.length || '?'} 层通过${bad.length ? ` · ${bad.length} 层异常` : ''}`))
  if (bad.length) {
    kids.push(
      listNode(
        bad.slice(0, 5).map((l) => ({
          title: l.title,
          subtitle: clip(l.note, 70) || undefined,
          trailing: stateLabel(l.state),
          tone: toneOfState(l.state),
        })),
      ),
    )
  }

  const layers = semanticLayerNodes(eng.patches)
  if (layers.length) {
    kids.push(node('divider'))
    kids.push(...layers)
  }

  const acts = [btn('跑一次引擎自检', 'selfcheck.run', 'check', 'primary')]
  if (eng.pending || eng.drifted || eng.missing) acts.push(btn('重打补丁', 'engine.apply', 'wrench'))
  kids.push(actionsNode(acts))

  const pa = patchSection(state, 16)
  kids.push(
    node('accordion', {
      items: [{ label: `补丁明细（${eng.applied}/${eng.total || '?'} 就位）`, children: pa.children }],
    }),
  )

  return section(`引擎 · ${bad.length ? `${bad.length} 层异常` : '全部通过'}`, kids, {
    critical: true,
    summary: `自检 ${okCount}/${sc.layers.length || '?'} · 补丁 ${eng.applied}/${eng.total || '?'}`,
  })
}

// ── 段：维护 ──────────────────────────────────────────────────────────────

function maintSection(state) {
  const eng = engineOf(state)
  const meta = metaOf(state)
  const sc = selfcheckOf(state)
  const b = backupOf(state)
  const needFix = (eng.pending || 0) + (eng.drifted || 0) + (eng.missing || 0) > 0
  const up = state?.update
  const latest = !up
    ? '未检查'
    : up.ok
      ? `${up.remote}（${compareVersions(up.remote, meta.pluginVersion) > 0 ? '有新版' : '已是最新'}）`
      : up.error === 'HTTP 404'
        ? '线上未提供清单'
        : `检查失败：${up.error || '未知'}`
  const guard = configGuardOf(state)
  const kids = []

  if (needFix) {
    kids.push(calloutNode('有补丁要处理：应用会写一批宿主文件，走延后执行；完成后**完全退出 App 再打开**才真正生效。', 'warn'))
  }
  kids.push(
    kvNode([
      ['插件', meta.pluginVersion || '未知'],
      ['宿主', sc.hostVersion || '未知'],
      ['线上', latest],
      ['备份', `${b.count} 个文件`],
    ]),
  )
  if (guard && (guard.action === 'merged-restore' || guard.action === 'full-restore')) {
    kids.push(calloutNode(`模型配置被宿主重写过，这次已自动补回 ${guard.entries} 个 entry（${guard.size} → ${guard.after} 字节），你刚选的模型保留。`, 'warn'))
  } else if (guard && guard.action === 'truncated-no-snapshot') {
    kids.push(calloutNode(`模型配置疑似被截断（${guard.size} 字节），但没有可用快照。手动检查 profiles/web/cordis.patch.yml。`, 'bad'))
  }

  const acts = []
  if (needFix) acts.push(btn('应用补丁', 'engine.apply', 'wrench', 'primary'))
  acts.push(btn('检查更新', 'update.check', 'refresh'))
  if (b.count) acts.push(btn('还原引擎层', 'engine.revert', 'history'))
  kids.push(actionsNode(acts))

  kids.push(textNode('更新：面板只查版本；升级在 App 侧边抽屉的终端里跑下面这条，装完完全退出 App 再打开。'))
  kids.push(node('codeBlock', { code: 'curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash' }))

  return section(`维护 · ${needFix ? '需处理' : '无需处理'}`, kids, {
    summary: `v${meta.pluginVersion || '?'} · 备份 ${b.count} · ${needFix ? '需处理' : '无需处理'}`,
  })
}

// ── 面板拼装 ──────────────────────────────────────────────────────────────

function sectionsFor(panelId, state) {
  const pool = {
    notice: noticeSection,
    mode: modeSection,
    engine: engineSection,
    maint: maintSection,
  }
  const plan = {
    purge: ['notice', 'mode', 'engine', 'maint'],
  }
  const names = plan[panelId] ?? plan.purge
  const out = []
  for (const name of names) {
    try {
      const s = pool[name]?.(state)
      if (s) out.push(s)
    } catch {
      /* 单段失败不影响其它段 */
    }
  }
  return out
}

/** 顶栏一句话：打开面板的人多半只想确认「现在能不能用」。 */
function verdictOf(state) {
  const eng = engineOf(state)
  const rt = runtimeOf(state)
  const sc = selfcheckOf(state)
  const broken = sc.layers.filter((l) => l.state === 'broken').length
  const total = eng.total || 0
  const applied = eng.applied || 0

  if (rt.enabled === false) {
    return { tone: 'bad', text: '**YG助手 关着** —— 模型会按宿主默认设定回答。', action: null }
  }
  if (broken > 0) {
    return {
      tone: 'bad',
      text: `**有 ${broken} 层没通过** —— 宿主里那几处文件被改回去了，重打一次补丁就能修好。`,
      action: btn('重打补丁', 'engine.apply', 'wrench', 'primary'),
    }
  }
  if (eng.drifted > 0) {
    return {
      tone: 'warn',
      text: `**${eng.drifted} 条对不上了** —— 补丁要找的那段原文被别的改动换掉了。`,
      action: btn('重打补丁', 'engine.apply', 'wrench', 'primary'),
    }
  }
  if (eng.pending > 0) {
    return {
      tone: 'warn',
      text: `**${eng.pending} 条待应用** —— 原文还在，点一下打上去。`,
      action: btn('应用补丁', 'engine.apply', 'wrench', 'primary'),
    }
  }
  if (!total) {
    return { tone: 'warn', text: '还没读到补丁状态 —— 点「刷新状态」或跑一次引擎自检。', action: btn('刷新状态', 'engine.refresh', 'refresh') }
  }
  if (!effectiveOn(rt)) {
    return {
      tone: 'warn',
      text: `**当前模式是「${presetNameOf(rt)}」** —— 补丁都在，但这个模式不注入。切到无限制模式或红队模式即可。`,
      action: null,
    }
  }
  return { tone: 'good', text: '一切就绪，直接用。', action: null }
}

function headline(panelId, state) {
  const eng = engineOf(state)
  const sc = selfcheckOf(state)
  const rt = runtimeOf(state)
  const v = verdictOf(state)
  const on = effectiveOn(rt)
  const broken = sc.layers.filter((l) => l.state === 'broken').length
  const okLayers = sc.layers.filter((l) => l.state === 'ok').length

  const kids = [
    node('row', {
      children: [
        metricNode('YG助手', on ? 'ON ✓' : (rt.enabled ? '未生效 ⚠' : 'OFF ⚠'), on ? (rt.engine ? '引擎层开' : '引擎层关') : (rt.enabled ? `当前：${presetNameOf(rt)}` : '总闸已关'), on ? 'good' : 'bad'),
        metricNode('补丁', `${eng.applied}/${eng.total || '?'}`, eng.total ? `${pct(eng.applied, eng.total)}%${eng.drifted || eng.pending ? ' ⚠' : ' ✓'}` : '未读到', eng.drifted || eng.pending ? 'warn' : 'good'),
        metricNode('自检', sc.layers.length ? `${okLayers}/${sc.layers.length}` : '未跑', broken ? `${broken} 层异常` : sc.layers.length ? '全部通过' : '到引擎段跑一次', broken ? 'bad' : sc.layers.length ? 'good' : 'warn'),
      ],
    }),
  ]
  kids.push(calloutNode(v.text, v.tone))
  if (v.action) kids.push(actionsNode([v.action]))
  return kids
}

function treeOf(panelId, state, sections) {
  const meta = metaOf(state)
  const head = headline(panelId, state)
  const kids = Array.isArray(head) ? [...head] : [head]
  const err = errorCallout(meta)
  if (err) kids.push(err)
  for (const sec of sections) {
    kids.push(
      node('accordion', {
        expanded: sec.expanded === true,
        items: [{ label: clip(sec.label, 200), children: sec.children }],
      }),
    )
  }
  return { v: 2, type: 'stack', title: PANEL_TITLES[panelId] || PANEL_TITLES.purge, children: kids }
}

/** 把一段折成一行：既省节点也省字节，且仍然可读（永远指一条 CLI 出路）。 */
function foldedSection(sec) {
  const subtitle = sec.summary ? `${sec.summary} · 明细用终端查看` : '视图超出面板预算，明细用终端查看'
  return {
    ...sec,
    children: [
      node('list', {
        items: [{ title: `${sec.label}：已折叠`, subtitle, trailing: '折叠', icon: 'summary' }],
      }),
    ],
  }
}

/** 超预算时的降级：从最后一个非关键段开始折成一行 list，逐段重算，直到进预算。 */
function degrade(panelId, state, sections, limits) {
  let work = sections.slice()
  const order = work
    .map((sec, i) => ({ i, sec }))
    .filter(({ sec }) => !sec.pinned)
    .sort((a, b) => Number(a.sec.critical) - Number(b.sec.critical) || b.i - a.i)
  for (const { i } of order) {
    work[i] = foldedSection(work[i])
    if (assertBudget(treeOf(panelId, state, work), limits).ok) return work
  }
  for (const { i } of order) {
    if (work[i].children.length <= 1) continue
    work[i] = foldedSection(work[i])
    if (assertBudget(treeOf(panelId, state, work), limits).ok) return work
  }
  return work
}

/**
 * 拼一个面板的 DSL 视图。纯函数：给定同样的 state / caps / panelId，输出逐字节相同。
 */
export function buildView(state, caps, panelId = 'purge', limits = PANEL_LIMITS) {
  const id = PANEL_IDS.includes(panelId) ? panelId : 'purge'
  const budgetLimits = { ...PANEL_LIMITS, ...(limits ?? {}) }
  let safe = state
  if (!isObj(safe)) safe = { engine: {}, selfcheck: {}, presets: {}, errors: [] }
  let sections
  try {
    sections = sectionsFor(id, safe)
  } catch {
    sections = [
      section('状态', [calloutNode('面板状态拼装失败，请刷新或用终端查看：node lib/engine.js status', 'warn')], {
        critical: true,
      }),
    ]
  }
  let view = treeOf(id, safe, sections)
  if (!assertBudget(view, budgetLimits).ok) {
    try {
      view = treeOf(id, safe, degrade(id, safe, sections, budgetLimits))
    } catch {
      view = treeOf(id, { engine: {}, selfcheck: {}, presets: {}, errors: [] }, [
        section('状态', [calloutNode('面板视图超出预算且降级失败，请用终端。', 'warn')], { critical: true }),
      ])
    }
  }
  return adaptView(view, caps)
}

/** 面板视图的预算实测数字（测试与报告用）。 */
export function budgetReport(state, caps) {
  return PANEL_IDS.map((id) => ({ panel: id, ...assertBudget(buildView(state, caps, id)) }))
}

// ── adaptView：宿主能力降级（语义对照 plugin-kit/lib/caps.js） ─────────────

function hasComponent(caps, type) {
  const list = Array.isArray(caps?.components) ? caps.components : null
  if (!list) return V1_COMPONENTS.includes(type)
  return list.includes(type)
}

function plainText(v) {
  if (v === undefined || v === null) return '—'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (isObj(v) && typeof v.$ === 'string') return '—'
  try {
    return JSON.stringify(v)
  } catch {
    return '—'
  }
}

function mapRows(rows) {
  return Array.isArray(rows) ? rows.map((r) => (Array.isArray(r) ? r.map(plainText) : r)) : []
}

/**
 * 按 caps 降级视图：老宿主（只有 v1 组件）看不到 toggle/accordion 等，一律换成文本，
 * 保证「面板能显示」而不是「面板报错」。
 */
export function adaptView(view, caps) {
  if (!isObj(view)) return { v: 1, type: 'stack', children: [] }
  const convert = (n) => {
    if (Array.isArray(n)) return n.map(convert).filter((x) => x !== null && x !== undefined)
    if (!isObj(n) || typeof n.type !== 'string') return null
    const t = n.type
    if (hasComponent(caps, t)) {
      const out = { ...n }
      if (Array.isArray(n.children)) out.children = convert(n.children)
      if (Array.isArray(n.items)) {
        out.items = n.items.map((item) => {
          if (!isObj(item)) return item
          const next = { ...item }
          if (Array.isArray(item.children)) next.children = convert(item.children)
          return next
        })
      }
      return out
    }
    if (INPUT_TYPES.has(t)) {
      return { type: 'text', text: `${plainText(n.label)}: —` }
    }
    if (DROPPED.has(t)) return null
    switch (t) {
      case 'list':
        return {
          type: 'text',
          text: mapRows(n.items)
            .map((row) => {
              if (!isObj(row)) return plainText(row)
              return [plainText(row.title), row.trailing ? plainText(row.trailing) : '', row.subtitle ? plainText(row.subtitle) : '']
                .filter(Boolean)
                .join(' · ')
            })
            .join('\n'),
        }
      case 'keyValue':
        return {
          type: 'text',
          text: mapRows(n.items)
            .map((row) => (Array.isArray(row) ? `${row[0]}: ${row[1]}` : plainText(row)))
            .join('\n'),
        }
      case 'table': {
        const head = Array.isArray(n.columns) ? n.columns.map((c) => plainText(c?.label ?? c)) : []
        const body = mapRows(n.rows).map((r) => (Array.isArray(r) ? r.join(' | ') : plainText(r)))
        return { type: 'text', text: [head.join(' | '), ...body].filter(Boolean).join('\n') }
      }
      case 'progress':
        return {
          type: 'metric',
          label: plainText(n.label),
          value: `${plainText(n.value)}${n.max !== undefined ? `/${plainText(n.max)}` : ''}`,
        }
      case 'codeBlock':
        return { type: 'text', text: plainText(n.code ?? n.text) }
      case 'accordion':
      case 'tabs':
      case 'carousel':
      case 'timeline':
      case 'collapsible': {
        const kids = Array.isArray(n.items)
          ? n.items.flatMap((item) => {
              if (!isObj(item)) return []
              const label = item.label ? [{ type: 'text', text: plainText(item.label) }] : []
              const body = Array.isArray(item.children) ? convert(item.children) : []
              return [...label, ...body]
            })
          : Array.isArray(n.children)
            ? convert(n.children)
            : []
        return { type: 'stack', children: kids }
      }
      default:
        // 认不出的组件：有文本就当文本，有子节点就摊平，什么都没有就丢掉。
        if (typeof n.text === 'string') return { type: 'text', text: n.text }
        if (Array.isArray(n.children)) return { type: 'stack', children: convert(n.children) }
        return null
    }
  }
  const out = convert(view)
  if (!isObj(out)) return { v: 1, type: 'stack', children: [] }
  if (out.v === 2 && !hasComponent(caps, 'textField')) out.v = 1
  return out
}
