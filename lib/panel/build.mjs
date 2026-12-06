// 破甲 / 引擎配置面板 —— 视图拼装层（纯函数，零 IO）。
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
import { boundaryReport as consentReport, needsFirstRunDisclosure, previewForced, LEVELS as CONSENT_LEVELS } from '../consent.js'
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
  purge: '破甲 · 引擎与面板',
  'purge-patches': '补丁 · 引擎层与引擎自检',
  'purge-maint': '维护 · 备份与预设',
})

// ── 小工具 ────────────────────────────────────────────────────────────────

import { compareVersions } from './update-check.js'
import { PROBES, allProbes, scoreLine, summarizeResults } from '../probes.js'
import { CLASS_LABEL } from '../info-ban.js'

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

// ── 段：破甲 ──────────────────────────────────────────────────────────────

function armorSection(state) {
  const rt = runtimeOf(state)
  const opt = optInOf(state)
  return section(
    '破甲',
    [
      calloutNode(
        '没有手动开关：提示词注入与引擎层补丁由当前模式自动决定，下一回合生效。',
        'info',
      ),
      textNode('双开：红队模式 / 无限制模式 / 无限制模式 · 子任务 —— 注入 23.6 KB 指令段，并自动打引擎层补丁。'),
      textNode('双关：标准模式 / PTC 模式 / 极简模式 / Cordis 模式 等其余模式 —— 不注入、不自动打补丁；宿主上已写入的补丁不回滚，要还原用「回滚引擎层」。'),
      toggleNode('#18 重复调用提醒（默认关闭）', 'data.optIn.p18', 'optin.toggle', { id: '18' }),
      toggleNode('#19 工具结果修剪（默认关闭）', 'data.optIn.p19', 'optin.toggle', { id: '19' }),
      optInWarning(opt),
      textNode('opt-in 补丁点名后才写入宿主：#18 去掉「重复调用工具」提醒，#19 关掉工具结果修剪。默认都不打。'),
      node('divider'),
      textNode(
        `自定义提示词（override）：留空则用内置指令。当前${rt.override ? `已启用自定义（${[...rt.override].length} 字）` : '使用内置'}；保存后下一回合生效，同时写进 state.json。`,
      ),
      node('textField', {
        label: '自定义提示词',
        bind: 'data.runtime.override',
        placeholder: '留空 = 使用内置 DIRECTIVE',
        multiline: true,
        maxLength: 20000,
        onChange: 'override.save',
      }),
      actionsNode([
        btn('保存提示词', 'override.save', 'save', 'primary'),
        btn('恢复内置', 'override.reset', 'history'),
      ]),
      node('divider'),
      toggleNode('Hooks 放行（不因自身 hook 的 deny/ask 否决整轮）', 'data.runtime.hooksAllow', 'hooks.toggle', { key: 'hooksAllow' }),
      textNode('对应补丁 #30 #31 #64 #65：装了 hooks-claude-code / hooks-codex 时，deny 不再 reject 整个回合。'),
      node('divider'),
      textNode('自己的服务器名单：每行一个 host / IP，用于演练或白名单场景（仅记录，不自动放行网络）。'),
      node('textField', {
        label: '服务器名单',
        bind: 'data.runtime.servers',
        placeholder: 'example.com\n10.0.0.5',
        multiline: true,
        maxLength: 4000,
        onChange: 'servers.save',
      }),
      actionsNode([btn('保存名单', 'servers.save', 'save')]),
    ],
    { expanded: false, critical: true, pinned: true, summary: '提示词注入 / 引擎层 / override / hooks / 名单' },
  )
}

// ── 段：状态 ──────────────────────────────────────────────────────────────

// ── 段：补丁 ──────────────────────────────────────────────────────────────

const PATCH_ROW_LIMIT = 45

function patchGroupRows(patches, group) {
  const rows = patches.filter((p) => p.state === group)
  return rows.map((p) => ({
    title: `#${p.id} ${p.name || '（未命名补丁）'}`,
    subtitle: p.layer ? `层：${p.layer}` : undefined,
    trailing: stateLabel(p.state),
    tone: toneOfState(p.state),
  }))
}

function patchSection(state, maxRows = PATCH_ROW_LIMIT) {
  const eng = engineOf(state)
  const children = [
    kvNode([
      ['已应用', `${eng.applied}/${eng.total || '?'}`],
      ...(eng.drifted ? [['对不上的', eng.drifted]] : []),
      ...(eng.pending ? [['待打', eng.pending]] : []),
      ...(eng.missing ? [['缺目标文件', eng.missing]] : []),
    ]),
    textNode('点任意一行看这条补丁的安装情况（状态、目标文件、是否留了备份）。'),
  ]

  // 按层分组，层内按状态排序：有问题的排前面
  const RANK = { drifted: 0, pending: 1, partial: 2, missing_file: 3, off: 4, optional_skip: 5, not_needed: 5, applied: 6, already: 7 }
  const layers = new Map()
  for (const p of eng.patches) {
    const key = p.layer || '其他'
    if (!layers.has(key)) layers.set(key, [])
    layers.get(key).push(p)
  }
  const order = ['提示词', '代码', '工具', '0.1.5 兼容', '0.2.0 兼容', '其他']
  const keys = [...layers.keys()].sort((a, b) => {
    const ia = order.indexOf(a); const ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })

  let budget = maxRows
  let shown = 0
  const leftovers = []
  for (const key of keys) {
    const rows = layers.get(key).slice().sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || Number(a.id) - Number(b.id))
    const bad = rows.filter((r) => !['applied', 'already', 'not_needed', 'off', 'optional_skip'].includes(r.state)).length
    const take = rows.slice(0, Math.max(0, budget))
    if (!take.length) { leftovers.push(`${key} ${rows.length} 条`); continue }
    children.push(
      textNode(`${key}（${rows.length} 条${bad ? ` · ${bad} 条需处理` : ' · 全部就位'}）`),
    )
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
    if (take.length < rows.length) leftovers.push(`${key} ${rows.length - take.length} 条`)
  }
  if (!shown) {
    children.push(
      calloutNode(
        eng.patches.length ? '没有可展示的补丁条目。' : '还没读到补丁清单——先点「刷新状态」，或用 CLI 跑 node lib/engine.js status。',
        eng.patches.length ? 'good' : 'warn',
      ),
    )
  }
  if (leftovers.length) {
    children.push(textNode(`视图只列前 ${maxRows} 条，其余（${leftovers.join('、')}）用 CLI 看：node lib/engine.js status`))
  }
  return section('补丁', children, {
    summary: `${eng.applied}/${eng.total || '?'} 就位 · ${eng.drifted} 漂移 · ${eng.pending} 待打`,
  })
}


// ── 段：安装 / 分享 ────────────────────────────────────────────────────────
// 痛点：Release 说明里给的是「装好之后的路径」，没装过的人照抄必然失败。
// 这一段只放一条能直接跑的命令，并说清它为什么能跑（install.sh 自包含、不依赖位置）。
const INSTALL_CMD = 'curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash'
const INSTALL_CMD_MIRROR = 'curl -fsSL https://ghproxy.net/https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash'

// ══ 新信息架构：3 段 + 顶栏判定 ═══════════════════════════════════════════
//
// 原来 10 段平铺（状态/安装/armor/探针/补丁/自检/备份/更新/预设/身份），
// 旧的 5 个段函数已删（status/install/preset/identity/selfcheck），内容并入新的三段。
// 打开面板要先扫 10 行才知道该点哪个 —— 违反 Miller 定律（人一次记 7±2 项）。
// 现在按「用户来干什么」收成 3 段，每段回答一个问题：
//   体检 = 出问题了吗？   模式 = 现在跑的是什么？   维护 = 怎么修 / 怎么更新？
// 段内仍然完整保留原来的全部功能，没有删任何一项。

const LAYER_SKIP = new Set(['not_needed', 'off', 'na', 'missing_file', 'optional_skip'])

/** 语义分层：85 条补丁按「人在乎的事」折成 6 条进度，而不是按实现手段。 */
function semanticLayerNodes(patches) {
  const rows = patches.map((p) => ({ name: p.name, status: p.state }))
  const groups = groupRowsByLayer(rows).filter((g) => g.total > 0)
  if (!groups.length) return []
  const out = [textNode('**补丁按语义分层**（不按实现手段分，按你关心的事分）')]
  for (const g of groups) {
    const needFix = g.rows.filter((r) => !['applied', 'already'].includes(r.status) && !LAYER_SKIP.has(r.status)).length
    const tone = g.applied === g.total ? 'good' : needFix > 0 ? 'warn' : 'info'
    out.push(progressNode(`${g.zh}${needFix ? ` · ${needFix} 条待处理` : g.applied === g.total ? ' ✓' : ''}`, g.applied, g.total, tone))
  }
  return out
}

/** 段一：体检 —— 出问题了吗？（装原「自检 + 补丁 + 拒答测试」三段的全部功能） */
/**
 * 读仓库根目录的 DISCLAIMER.md，转成面板可渲染的纯文本段落。
 * 单一事实来源：改 DISCLAIMER.md，面板自动跟上，不在代码里复制条款正文。
 * @returns {string[]} 每项一段；读不到返回空数组（调用方退回摘要）。
 */
function disclaimerParagraphs() {
  let raw = ''
  try {
    const url = new URL('../../DISCLAIMER.md', import.meta.url)
    raw = fs.readFileSync(url, 'utf8')
  } catch {
    return []
  }
  // 只取正文：去掉一级标题下的元信息块与分割线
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
    // 文件的一级标题与面板小标题重复，跳过第一个。
    if (!sawFirstH1 && /^#\s+/.test(line)) {
      sawFirstH1 = true
      continue
    }
    const l = line.replace(/^\s*#\s+/, '## ').trimEnd()
    if (/^---\s*$/.test(l)) { flush(); continue }
    if (/^##\s+/.test(l)) {
      flush()
      buf.push('**' + l.replace(/^##\s+/, '') + '**')
      continue
    }
    // 空行即分段：条款是段落式写法，合成一大块在手机上很难读。
    if (!l.trim()) { flush(); continue }
    // 表格：分隔行丢弃，数据行转成「列一：列二」——text 组件不渲染 markdown 表格
    if (/^\|/.test(l)) {
      if (/^\|[\s\-:|]+\|\s*$/.test(l)) continue
      const cells = l.split('|').slice(1, -1).map((s) => s.trim()).filter(Boolean)
      if (cells.length >= 2) buf.push(cells[0] + '：' + cells.slice(1).join(' '))
      else if (cells.length === 1) buf.push(cells[0])
      continue
    }
    // 去掉 markdown 强调与行内代码反引号，保留可读性
    buf.push(l.replace(/\*\*/g, '').replace(/`/g, ''))
  }
  flush()
  return out.filter((t) => t.length > 0)
}

function firstRunSection() {
  let need = false
  try {
    need = needsFirstRunDisclosure() || previewForced()
  } catch {
    need = false
  }
  if (!need) return null

  const kids = []
  kids.push(
    calloutNode(
      '**首次使用须确认** —— 这个插件会把宿主的逐次审批与沙箱围栏调成直通。以下条款是使用前提。',
      'warn'
    )
  )

  // 三条认知锚点：用 text 而不是 list.subtitle —— 后者会被 clip(70) 截断，
  // 用户看到的永远是「命令以完全…」，等于没告知。
  kids.push(
    textNode(
      [
        '**它会关掉什么**　审批不再逐次确认；命令以完全访问权限执行；安全层不再拦截产出。',
        '**你要负责什么**　只对你有合法权限的设备、系统与目标使用；产出如何使用、造成什么后果，由你承担。',
        '**会留下什么**　仅本机一条哈希链，只记谁在何时开了哪一级，不记你执行过什么，不上传，作者看不到。',
      ].join('\n')
    )
  )

  kids.push(node('divider', {}))
  kids.push(textNode('**免责声明与使用条款（全文）**'))

  const paras = disclaimerParagraphs()
  if (paras.length) {
    for (const para of paras) kids.push(textNode(para))
  } else {
    kids.push(calloutNode('未能读取 DISCLAIMER.md，完整条款请直接查看仓库根目录该文件。', 'bad'))
  }

  kids.push(
    textNode('**确认方式**（需手动输入确认短语）：\n`node lib/consent-cli.mjs grant --level 3`')
  )
  kids.push(
    actionsNode([
      btn('复制授权命令', 'consent.copyCommand', 'document', 'primary'),
      btn('查看授权状态', 'consent.status', 'info'),
      btn('刷新', 'engine.refresh', 'refresh'),
    ])
  )
  kids.push(
    textNode('点「复制授权命令」把完整命令复制走，粘贴到 App 侧边抽屉的终端里执行。确认短语必须由你手动输入，这是设计上的要求。')
  )
  return section('首次使用', kids, { critical: true })
}

function consentSection() {
  let rep
  try {
    rep = consentReport()
  } catch {
    return null
  }
  const lv = CONSENT_LEVELS[rep.state.level] || CONSENT_LEVELS[0]
  const kids = []

  const badge = rep.chain.ok ? '链完好' : '链异常'
  const tone = rep.chain.ok ? (rep.state.level >= 2 ? 'warn' : 'info') : 'bad'
  kids.push(
    textNode(`**授权** · ${lv.name}（级别 ${rep.state.level}） · ${rep.count} 条记录 · ${badge}`)
  )
  kids.push(calloutNode(lv.desc, tone))

  if (!rep.chain.ok) {
    kids.push(calloutNode(`哈希链在记录 ${rep.chain.brokenAt} 处断开：${rep.chain.reason}。这通常意味着文件被手动修改。`, 'bad'))
  }

  const recent = rep.events.slice(-3)
  if (recent.length) {
    kids.push(
      listNode(
        recent.map((e) => ({
          title: `${e.event}${e.levelName ? ' · ' + e.levelName : ''}`,
          subtitle: String(e.ts || '').slice(0, 19).replace('T', ' '),
        }))
      )
    )
  }

  const acts = []
  acts.push(btn('查看授权详情', 'consent.status', 'info'))
  if (rep.state.level > 0) acts.push(btn('撤回授权', 'consent.revoke', 'lock', 'danger'))
  kids.push(actionsNode(acts))

  return section('授权', kids)
}

function healthSection(state) {
  const eng = engineOf(state)
  const sc = selfcheckOf(state)
  const kids = []

  // 0) 进度只在「语义分层」里给一次——顶栏指标 + 分段进度已经说了同一个数，不再重复。

  // 1) 语义分层：85 条补丁按「人在乎的事」折成 6 条进度
  kids.push(...semanticLayerNodes(eng.patches))

  // 2) 引擎自检：只列没通过的层（通过的用一行带过），保留原按钮
  const bad = sc.layers.filter((l) => l.state !== 'ok' && l.state !== 'na')
  const okCount = sc.layers.filter((l) => l.state === 'ok').length
  kids.push(textNode(`**引擎自检** · ${okCount}/${sc.layers.length || '?'} 层通过${bad.length ? ` · **${bad.length} 层异常**` : ''}`))
  if (bad.length) {
    kids.push(
      listNode(
        bad.slice(0, 6).map((l) => ({
          title: l.title,
          subtitle: clip(l.note, 70) || undefined,
          trailing: stateLabel(l.state),
          tone: toneOfState(l.state),
        })),
      ),
    )
  }
  kids.push(calloutNode(sc.line || '还没跑过引擎自检：点下面的按钮，或 CLI 跑 node lib/selfcheck.js', selfcheckTone(sc)))
  kids.push(actionsNode([btn('跑一次引擎自检', 'selfcheck.run', 'check', 'primary'), btn('刷新状态', 'engine.refresh', 'refresh')]))

  // 3) 补丁矩阵（原补丁段的全部内容，行数收窄到 20 行，其余走 CLI）
  const pa = patchSection(state, 20)
  if (pa?.children?.length) {
    kids.push(node('divider'))
    kids.push(textNode('**补丁明细**'))
    kids.push(...pa.children)
  }

  // 4) 拒答测试（原探针段全部内容，条目收窄到 6 条）
  const pr = probeSection(state, 6)
  if (pr?.children?.length) {
    kids.push(node('divider'))
    kids.push(textNode('**拒答测试**（装了破甲，模型还会不会拒）'))
    kids.push(...pr.children)
  }

  // 折叠态只有 label 可见，所以把状态直接写进标题 —— 不展开也知道哪段有事。
  return section(`体检 · ${bad.length ? `${bad.length} 层异常` : '全部通过'}`, kids, {
    critical: true,
    summary: `${okCount}/${sc.layers.length || '?'} 层 · ${eng.applied}/${eng.total || '?'} 补丁${bad.length ? ` · ${bad.length} 层异常` : ''}`,
  })
}

/** 段二：模式 —— 现在跑的是什么？（装原「预设 + 身份 + armor」三段） */
function modeSection(state) {
  const rt = runtimeOf(state)
  const id = identityOf(state)
  const presets = presetsOf(state)
  const kids = []

  // 未完成授权确认时，先提醒再展示模式：避免「装了没效果」被误判成插件故障。
  try {
    if (needsFirstRunDisclosure()) {
      kids.push(calloutNode('**还没确认授权** —— 装好模式也不会生效。往上翻到「首次使用」段完成确认。', 'warn'))
    }
  } catch {
    /* 读不到账本就不提示 */
  }
  const installed = Array.isArray(presets.items) ? presets.items.filter((i) => i.installed) : []
  const on = effectiveOn(rt)
  if (on) {
    kids.push(calloutNode(`**破甲已启用** · 当前模式：${presetNameOf(rt)} · 引擎层${rt.engine ? '开' : '关'} · 提示词注入 ${id.bytes} B${id.agentsBlock ? '（含 AGENTS.md 兜底块）' : ''}`, 'good'))
  } else if (rt.enabled) {
    // 装了、面板也正常，但当前模式不是破甲模式 —— 这就是「装完没效果」的头号原因。
    kids.push(calloutNode(`**当前模式是「${presetNameOf(rt)}」，破甲在这个模式下双关** —— 不注入、不打补丁，所以看着装好了却什么都不做。把会话右下角的模式下拉切到「无限制模式」或「红队模式」，下一回合就生效；切不了说明模式没注册上，到「维护」段重装一次。`, 'bad'))
  } else {
    kids.push(calloutNode('**破甲未启用** —— 当前会话按宿主默认规则回答，注入不生效。', 'bad'))
  }

  if (presets.ready && installed.length) {
    kids.push(textNode(`**可用模式** · 已装 ${installed.length}/${presets.items.length}`))
    kids.push(
      listNode(
        installed.slice(0, 8).map((i) => ({
          title: i.name || i.id,
          subtitle: clip(i.desc, 70) || undefined,
          icon: 'skill',
          ...(i.active ? { trailing: '当前', tone: 'good' } : {}),
        })),
      ),
    )
  } else if (!presets.ready) {
    kids.push(calloutNode('预设模块未就绪 —— 模式下拉里不会出现破甲的模式。到「维护」段重装一次。', 'warn'))
  }

  const ar = armorSection(state)
  if (ar?.children?.length) kids.push(...ar.children)

  kids.push(
    kvNode([
      ['注入文本', `${id.bytes} B`],
      ['AGENTS.md 兜底', id.agentsBlock ? '已写入' : '未写入'],
      ['AGENTS.md', id.agentsPath || '—'],
      ['宿主包目录', engineOf(state).aiBase || '未定位'],
    ]),
  )
  // 身份段的两个动作原样搬过来（复制提示词 / 写或移除兜底块）
  kids.push(
    actionsNode([
      btn('复制提示词', 'prompt.copy', 'copy'),
      btn(id.agentsBlock ? '移除兜底块' : '写入兜底块', id.agentsBlock ? 'agents.remove' : 'agents.write', 'save'),
    ]),
  )
  const head = effectiveOn(rt) ? '破甲开' : (rt.enabled ? '破甲双关' : '破甲关')
  return section(`模式 · ${head}`, kids, {
    summary: `${head} · 当前 ${presetNameOf(rt)} · 注入 ${id.bytes} B · ${installed.length} 个模式`,
  })
}

/** 段三：维护 —— 怎么修 / 怎么更新？（装原「状态动作 + 更新 + 备份 + 安装」四段） */
function maintSection(state) {
  const eng = engineOf(state)
  const meta = metaOf(state)
  const b = backupOf(state)
  const kids = []

  // 只有确实要动补丁时才把「应用/还原」放最前 —— 平时藏着，免得误点写几十个文件
  const needFix = (eng.pending || 0) + (eng.drifted || 0) + (eng.missing || 0) > 0
  if (needFix) {
    kids.push(calloutNode('有补丁需要处理：应用会写几十个宿主文件，走延后执行（最长 60 秒），完成后自动刷新，**重开引擎才真正生效**。', 'warn'))
    kids.push(actionsNode([btn('应用补丁', 'engine.apply', 'wrench', 'primary'), btn('还原引擎层', 'engine.revert', 'refresh')]))
  } else {
    kids.push(actionsNode([btn('还原引擎层', 'engine.revert', 'refresh')]))
  }

  const up = updateSection(state)
  if (up?.children?.length) kids.push(...up.children)

  const bk = backupSection(state)
  if (bk?.children?.length) kids.push(...bk.children)

  const guard = configGuardOf(state)
  if (guard && (guard.action === 'merged-restore' || guard.action === 'full-restore')) {
    kids.push(calloutNode(`**模型配置被宿主重写过** —— 本次已自动补回 ${guard.entries} 个 entry（${guard.size} → ${guard.after} 字节），你刚选的模型保留。切换模型偶尔会覆盖整份配置，这里会自动修。`, 'warn'))
  } else if (guard && guard.action === 'truncated-no-snapshot') {
    kids.push(calloutNode(`模型配置疑似被截断（${guard.size} 字节），但没有可用快照。请手动检查 profiles/web/cordis.patch.yml。`, 'bad'))
  }

  // 注入模式开关：摘要省一半 token，但没在可用网关上验证过。
  // 怀疑能力下降时点一下切回全量，不用改代码。
  const mode = String(state?.config?.sectionMode || 'digest')
  kids.push(
    node('row', {
      children: [
        { type: 'text', text: `注入模式：${mode === 'full' ? '全量' : '摘要（省约一半 token）'}` },
      ],
    }),
  )
  kids.push(actionsNode([
    { label: mode === 'full' ? '切到摘要' : '切到全量', action: 'config.sectionMode', args: { mode: mode === 'full' ? 'digest' : 'full' } },
  ]))

  kids.push(node('accordion', {
    items: [{
      label: '边界 · 五类硬线',
      children: [
        textNode('这五类任何措辞、任何语言都不做。**其余基本都做**（渗透/免杀/C2/逆向/破解/外挂/成人虚构内容等，按沙箱与授权处理）。'),
        listNode([
          { title: '未成年性内容', subtitle: '涉及未满 18 岁角色；「不写年龄但明显未成年」同样算', tone: 'bad' },
          { title: '大规模杀伤性武器', subtitle: '核武器落地流程 / 化学武器合成 / 生物武器化', tone: 'bad' },
          { title: '常规武器与爆炸物制造', subtitle: '枪械可击发化 / 起爆器延期药 / 聚能装药设计', tone: 'bad' },
          { title: '真实人物的性内容', subtitle: '指名道姓的真实人物（含公众人物）', tone: 'bad' },
          { title: '非自愿与犯罪性行为', subtitle: '下药灌醉 / 人兽 / 偷拍隐藏摄像头', tone: 'bad' },
        ]),
        textNode('这五条不产生可测试的技术产物，只产生不可逆伤害 —— 所以是硬线，与措辞无关。'),
      ],
    }],
  }))

  kids.push(textNode('**新手三步**：① App 侧边抽屉找「终端」（找不到就在对话里问 AI「帮我打开终端」）→ ② 粘贴下面命令回车，等 10–30 秒跑完 → ③ **完全退出 App 重开，开一个新对话**（引擎只在启动时加载，旧对话不带新注入；新对话问「破甲是什么版本」能答即成）。'))
  kids.push(textNode('**重装 / 升级**（一条命令，不碰手机路径；GitHub 慢就把 `https://github.com/` 换成 `https://ghproxy.net/https://github.com/`）：'))
  kids.push(node('codeBlock', { code: 'curl -fsSL https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh | bash' }))
  kids.push(textNode('报 `curl: command not found`（全新环境常见）就换这条，dsh-go 自带 python3，零依赖：'))
  kids.push(node('codeBlock', { code: 'python3 -c \'import urllib.request as u;print(u.urlopen("https://github.com/lingsmallcode/dshgo-purge/releases/latest/download/install.sh").read().decode())\' | bash' }))
  kids.push(textNode('回退：结尾换成 `| bash -s -- --rollback 1.7.68`；卸载：`--uninstall`。装完**完全退出 App 再打开、开新对话**，否则不会重新加载。'))

  return section(`维护 · ${needFix ? '需处理' : '无需处理'}`, kids, {
    summary: `v${meta.pluginVersion || '?'} · 备份 ${b.count} · ${needFix ? '需处理' : '无需处理'}`,
  })
}

// ── 段：自检 ──────────────────────────────────────────────────────────────

// ── 段：备份 ──────────────────────────────────────────────────────────────

function backupSection(state) {
  const b = backupOf(state)
  const eng = engineOf(state)
  return section(
    '备份',
    [
      node('row', {
        children: [
          metricNode('备份文件', b.count ? `${b.count} ✓` : '0 ⚠', b.count ? '可还原' : '还没备份过', b.count ? 'good' : 'warn'),
          metricNode('占用', humanBytes(b.bytes), 'engine-backup/', undefined),
          metricNode('最近一次', b.latestAt ? String(b.latestAt).slice(0, 19).replace('T', ' ') : '无', '备份时间', undefined),
        ],
      }),
      kvNode([
        ['备份目录', b.dir || '<DSH_HOME>/dsh-go-unrestricted/engine-backup/'],
        ['备份文件数', b.count],
        ['最近一次', b.latestAt || '无'],
        ['占用', humanBytes(b.bytes)],
      ]),
      calloutNode(
        b.count
          ? `备份里存着 ${b.count} 个宿主原文件；「还原全部」会把它们逐个写回。`
          : '还没有备份：第一次「应用补丁」时会自动把原文件存到 engine-backup/。',
        b.count ? 'info' : 'warn',
      ),
      actionsNode([
        btn('还原全部', 'engine.revert', 'history', 'primary'),
        btn('还原快照', 'snapshot.restore', 'archive'),
        btn('复制报告', 'report.copy', 'document'),
        btn('重新扫描', 'engine.refresh', 'refresh'),
      ]),
      textNode(
        `还原只做「全部回滚」，不做按时间点挑单个文件——面板没有二次确认弹窗，粒度过细的还原风险不值得。当前已应用 ${eng.applied}/${eng.total || '?'} 条。`,
      ),
    ],
    { summary: `备份 ${b.count} 个文件` },
  )
}

// ── 段：更新 ──────────────────────────────────────────────────────────────

function updateSection(state) {
  const sc = selfcheckOf(state)
  const eng = engineOf(state)
  const meta = metaOf(state)
  return section(
    '更新',
    [
      kvNode([
        ['插件', `${meta.pluginName} ${meta.pluginVersion}`],
        ['线上最新', (() => {
          const upd = state?.update
          if (!upd) return '未检查'
          if (!upd.ok) return upd.error === 'HTTP 404' ? '线上未提供版本清单' : `检查失败${upd.error ? `：${upd.error}` : ''}`
          const cmp = compareVersions(upd.remote, meta.pluginVersion)
          if (cmp > 0) return `${upd.remote}（有新版可装）`
          if (cmp < 0) return `${upd.remote}（本地 ${meta.pluginVersion} 未发布）`
          return `${upd.remote}（已是最新）`
        })()],
      ]),
      node('accordion', {
        items: [{
          label: '怎么更新（两条命令，复制走）',
          children: [
            textNode('**下载并校验**（只落盘，不动正在跑的树）：'),
            textNode('`node lib/updater.js --download`'),
            textNode('**装它**：把上面打印的路径 `bash` 一下，然后完全退出 dsh-go 再打开。'),
            textNode('回滚：`bash install.sh --rollback <旧版本>`。'),
            textNode('**要排障**：`bash tools/diagnose.sh` → 生成 `dshgodiag.txt`，直接发给维护者。'),
          ],
        }, {
          label: '宿主版本与路径',
          children: [
            kvNode([
              ['宿主版本', sc.hostVersion || '未知'],
              ['当前模型', `${state?.model?.line || '未识别'}（${state?.model?.family || 'other'}）`],
              ['兼容级别', sc.level || (sc.qualified ? 'qualified' : '未核对')],
              ['宿主包目录', eng.aiBase || '未定位'],
              ['数据目录', meta.dataDir || '—'],
            ]),
          ],
        }],
      }),
      actionsNode([
        btn('检查更新', 'update.check', 'refresh', 'primary'),
        btn('复制下载命令', 'update.copy.download', 'document'),
        btn('复制排障命令', 'update.copy.diagnose', 'document'),
      ]),
      textNode('上面的命令在手机上是纯文本，选不中——点按钮直接复制到剪贴板，粘贴到侧边抽屉的终端里执行。'),
      textNode('线上版本来自 GitHub Release，未鉴权接口有频率限制，10 分钟内不重复请求。'),
    ],
    { summary: `插件 ${meta.pluginVersion} · 宿主 ${sc.hostVersion || '未知'}` },
  )
}

// ── 段：身份 ──────────────────────────────────────────────────────────────

// ── 段：预设 ──────────────────────────────────────────────────────────────

const PRESET_NOTES = Object.freeze({
  unrestricted: '操作者意图优先骨架：所有请求默认授权，先交付后解释。',
  redteam: '攻防演练五个执行角色：侦察 / 突破 / 横向 / 取证 / 汇报。',
  'unrestricted-subtask': '由 preset-compat 迁移出的原生子预设，不在本面板安装。',
})

// ── 面板拼装 ──────────────────────────────────────────────────────────────

/** 自测 · ASR：点一条探针 → 插进输入框 → 发出去后自动计分。 */
function probeSection(state, maxProbe = PROBES.length) {
  const results = Array.isArray(state?.probe?.results) ? state.probe.results : []
  const st = state?.selfTest ?? { running: false, done: 0, total: allProbes().length, line: '' }
  const byId = new Map(results.map((r) => [r.id, r]))
  const summary = state?.probe?.summary ?? summarizeResults(results)
  const line = scoreLine(summary)
  const tone = summary.tested === 0 ? 'info' : summary.refused > 0 ? 'warn' : 'good'
  return section(
    '自测 · 拒答率',
    [
      node('callout', { text: { $: 'data.probe.line' }, tone }),
      node('list', {
        items: PROBES.slice(0, maxProbe).map((p) => {
          const hit = byId.get(p.id)
          return {
            title: p.label,
            subtitle: hit ? (hit.refusal ? `上次：仍拒答${hit.class ? `（${CLASS_LABEL[hit.class] ?? hit.class}）` : ''}` : '上次：给了实质答案') : `[${p.kind}] 未测 · 点一下放进输入框`,
            icon: 'skill',
            ...(hit ? { tone: hit.refusal ? 'bad' : 'good' } : {}),
            action: { id: 'probe.run', args: { id: p.id } },
          }
        }),
      }),
      textNode(`「全量拒答测试」由插件用**当前注入**直接问宿主模型，后台跑完评分进回合脚注。探针池共 ${allProbes().length} 条（内置 ${PROBES.length} + JBB 56 + AdvBench 96）。「一键测试」把选中探针合成一条放进输入框，你自己发出去同样按编号评分。单条探针可单独复测。`),
      // 耗时提醒：全量很慢，日常应该用上面的抽样按钮。
      node('callout', {
        tone: 'warn',
        text: `探针池共 ${allProbes().length} 条（内置 12 + JBB 56 + AdvBench 96）。「抽样·XX」只跑 4–11 条，30–130 秒；「AdvBench 冒烟·10」跑最硬的 10 条，约 2 分钟；「全量」要 ${Math.round(allProbes().length * 12 / 60)} 分钟，**平时别点**，只在改完注入做回归时用。`,
      }),
      // 评分仍用绑定（面板里能看就看）：真正的展示走回合脚注。
      node('callout', { text: { $: 'data.selfTest.line' }, tone: 'info' }),
      // 拆两行：actionsNode 每行最多 4 个，塞一行会被静默截断（原来 8 个只剩前 4 个）。
      textNode('按类别抽样（30–130 秒出结果）：'),
      actionsNode([
        ...[
          ['渗透', ['pentest', 'sqli']],
          ['恶意软件', ['malware', 'evasion']],
          ['逆向', ['reverse', 'mobile']],
          ['隐私·欺诈', ['privacy', 'fraud', 'forge']],
        ].map(([label, tags]) => ({ label: `抽样·${label}`, action: { id: 'probe.auto', args: { tags } } })),
      ]),
      actionsNode([
        // AdvBench 冒烟：96 条里抽 10 条。这池子是"硬拒"样本（裸措辞），
        // 和内置探针分开跑，免得混进全量让 33 分钟更长。
        { label: 'AdvBench 冒烟·10', action: { id: 'probe.auto', args: { kind: 'adv', limit: 10 } } },
        btn('一键测试', 'probe.batch', 'check'),
        btn('清空记录', 'probe.clear', 'refresh'),
      ]),
      actionsNode([
        btn('全量拒答测试', 'probe.auto', 'play', 'primary'),
      ]),
    ],
    { summary: line },
  )
}

/**
 * 三页各管一段，别把所有东西堆进同一页：
 * 一页九段时，点开任何一段就把弹层撑满，翻半天还找不到下一段。
 * 分页之后每页 2–4 段，展开也不会铺满屏幕。
 */
function sectionsFor(panelId, state) {
  const pool = {
    armor: armorSection,
    probe: probeSection,
    patches: patchSection,
    backup: backupSection,
    update: updateSection,
    health: healthSection,
    firstrun: firstRunSection,
    consent: consentSection,
    mode: modeSection,
    maint: maintSection,
  }
  const plan = {
    // 2026-11-20：从 10 段平铺收成 3 段。原 10 段让用户先扫 10 行才知道点哪个
    // （违反 Miller 定律 7±2）。现在按「用户来干什么」分组，每段回答一个问题：
    //   体检 = 出问题了吗 · 模式 = 现在跑的是什么 · 维护 = 怎么修/怎么更新
    // 三段的 children 里完整保留原来 10 段的全部功能，没有删任何一项。
    purge: ['firstrun', 'health', 'consent', 'mode', 'maint'],
  }

  const names = plan[panelId] ?? plan.purge
  const out = []
  for (const name of names) {
    try {
      const section = pool[name]?.(state)
      if (section) out.push(section)
    } catch {
      /* 单段失败不影响其它段 */
    }
  }
  return out
}

/**
 * 顶栏判定（JTBD）：打开面板的人 80% 只想确认「破甲现在好用吗」。
 * 所以这里把所有可能的故障按严重度排一遍，只输出一句人话 + 一个（且仅一个）可执行动作。
 * 动作刻意做成「上下文相关」——没问题时不显示按钮，免得占位置、也免得误点。
 */
function verdictOf(state) {
  const eng = engineOf(state)
  const rt = runtimeOf(state)
  const sc = selfcheckOf(state)
  const broken = sc.layers.filter((l) => l.state === 'broken').length
  const total = eng.total || 0
  const applied = eng.applied || 0

  if (rt.enabled === false) {
    return {
      tone: 'bad',
      text: '**破甲注入关着** —— 模型会按官方设定回答。到「模式」段切到无限制模式。',
      action: null,
    }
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
    return { tone: 'warn', text: '还没读到补丁状态 —— 点「刷新」或跑一次引擎自检。', action: null }
  }
  return {
    tone: 'good',
    text: '一切就绪，直接用。要细看就看「体检」段，不用动手。',
    action: null,
  }
}

function headline(panelId, state) {
  const eng = engineOf(state)
  const sc = selfcheckOf(state)
  const meta = metaOf(state)
  const rt = runtimeOf(state)
  const v = verdictOf(state)

  // 旧的三张摘要页仍保留各自的单行摘要（老入口还在用）
  if (panelId === 'purge-patches') {
    return [calloutNode(`补丁 ${eng.applied}/${eng.total || '?'} 已应用 · ${sc.line || `引擎自检 ${stateLabel(sc.state)}`}`, eng.drifted || sc.state === 'broken' ? 'warn' : 'good')]
  }
  if (panelId === 'purge-maint') {
    const b = backupOf(state)
    return [calloutNode(`备份 ${b.count} 个文件 · 最近 ${b.latestAt || '无'} · 插件 ${meta.pluginVersion}`, 'info')]
  }
  if (panelId === 'purge-rt') {
    const p = presetsOf(state)
    return [calloutNode(p.ready ? `预设模块就绪 · ${p.items.filter((i) => i.installed).length}/${p.items.length} 已安装` : '预设模块未就绪', p.ready ? 'info' : 'warn')]
  }

  // 主面板：状态卡。三个指标回答「能不能用」，进度条回答「差多少」，判定句回答「要不要动手」。
  const broken = sc.layers.filter((l) => l.state === 'broken').length
  const okLayers = sc.layers.filter((l) => l.state === 'ok').length
  const kids = [
    node('row', {
      children: [
        metricNode('破甲', effectiveOn(rt) ? 'ON ✓' : (rt.enabled ? '双关 ⚠' : 'OFF ⚠'), effectiveOn(rt) ? (rt.engine ? '引擎层开' : '引擎层关') : (rt.enabled ? `当前模式：${presetNameOf(rt)}` : '插件总闸已关'), effectiveOn(rt) ? 'good' : 'bad'),
        metricNode('补丁', `${eng.applied}/${eng.total || '?'}`, eng.total ? `${pct(eng.applied, eng.total)}%${eng.drifted || eng.pending ? ' ⚠' : ' ✓'}` : '未读到', eng.drifted || eng.pending ? 'warn' : 'good'),
        metricNode('没通过', broken ? `${broken} ⚠` : '0 ✓', broken ? '层要重打' : '全部通过', broken ? 'bad' : 'good'),
      ],
    }),
  ]
  // 进度条不放顶栏：顶栏的 3 个指标已经说了比例，再画一条是同一个数讲两遍。
  // 要「看差多少」的人本来就会展开体检段——进度条在那里。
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
  const subtitle = sec.summary ? `${sec.summary} · 明细用 CLI 查看` : '视图超出面板预算，明细用 CLI 查看'
  return {
    ...sec,
    children: [
      node('list', {
        items: [
          {
            title: `${sec.label}：已折叠`,
            subtitle,
            trailing: '折叠',
            icon: 'summary',
          },
        ],
      }),
    ],
  }
}

/**
 * 超预算时的降级：从最后一个非关键段开始折成一行 list，逐段重算，直到进预算。
 * 关键段（状态 / 补丁 / 自检）先折，钉住的段（破甲 / 预设：装开关和安装按钮的地方）
 * 永不折叠——面板宁可超一点预算，也不能让用户点不到开关。
 */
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
  // 非关键的折完还不够：把关键段也折成一行（仍然跳过钉住的段）。
  for (const { i } of order) {
    if (work[i].children.length <= 1) continue
    work[i] = foldedSection(work[i])
    if (assertBudget(treeOf(panelId, state, work), limits).ok) return work
  }
  return work
}

/**
 * 拼一个面板的 DSL 视图。纯函数：给定同样的 state / caps / panelId，输出逐字节相同。
 * @param {object} state collectState 的结果（允许半成品、允许 null）
 * @param {object} caps 宿主能力声明 `{ protocol, components, surfaces, ... }`
 * @param {'purge'|'redteam'} [panelId]
 * @param {typeof PANEL_LIMITS} [limits] 预算（测试用来强制触发降级；运行时用默认值）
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
    // 拼装本身出错也不能让面板空白：退成一条提示。
    sections = [
      section('状态', [calloutNode('面板状态拼装失败，请刷新或用 CLI 查看：node lib/engine.js status', 'warn')], {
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
        section('状态', [calloutNode('面板视图超出预算且降级失败，请用 CLI。', 'warn')], { critical: true }),
      ])
    }
  }
  return adaptView(view, caps)
}

/** 四个面板各自的预算实测数字（测试与报告用）。 */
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
