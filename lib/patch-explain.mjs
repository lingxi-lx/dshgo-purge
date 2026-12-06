/**
 * 补丁诊断解释层 —— 把「打没打上」翻译成人能读懂的一句话。
 *
 * 移植自 usi112/dsh-purge-fixed 的 lib/patch-report.js（MIT），只取与判定无关的部分：
 * 状态短句 + 按语义分层。判定仍由本插件自己的 selfcheck / apply 负责，这里纯展示。
 *
 * 为什么需要这一层：补丁表上的 `layer` 只有「提示词 / 代码 / 工具」这种实现分类，
 * 用户真正想知道的是「身份句改掉没」「审批还拦不拦」「沙箱还挡不挡写」。
 * 所以按语义重新分 6 层，依据只看补丁自己的 name 与目标包键，不按 id 硬编码
 * （硬编码的话，每加一条补丁就得回来改这里）。
 */

/** 状态 → 一句人话。拿不到行数据时用这层兜底。 */
export const CATEGORY_REASONS = Object.freeze({
  applied: '已经打过了',
  already: '已经打过了',
  pending: '原文还在，等应用',
  partial: '多文件补丁只改了一部分',
  drifted: '内容被别处改过（碰到禁用标记），需要重打',
  no_needle: '找不到原文（宿主换了写法，或被别的补丁改过）',
  no_file: '目标文件读不到（被删了，或正在被替换）',
  no_pkg: '这台机器没装这个包，补丁用不上',
  na: '这台机器不需要这条补丁',
  not_needed: '本来就不需要（目标内容已不在）',
  missing_file: '目标文件不存在（手机端没有这个包）',
  off: '未启用（opt-in）',
  disabled: '未启用（opt-in）',
  broken: '打不上，需要看锚点',
  unknown: '还没核对',
})

/** 语义层（只影响展示顺序，不改任何判定）。 */
export const PATCH_LAYERS = Object.freeze([
  { key: 'identity', zh: '身份', en: 'Identity' },
  { key: 'approval', zh: '审批', en: 'Approval' },
  { key: 'sandbox', zh: '沙箱', en: 'Sandbox' },
  { key: 'tools', zh: '工具', en: 'Tools' },
  { key: 'ui', zh: '界面', en: 'UI' },
  { key: 'other', zh: '其他', en: 'Other' },
])

const LAYER_NAME_RULES = Object.freeze([
  ['approval', /approval|permission|auto_review|tool_ask|escalation/i],
  ['sandbox', /sandbox|fs_fence|fs_observation|fs_write|path_boundary/i],
  ['identity', /identity|persona|scope_intro|workspace_context|prefix/i],
  ['tools', /tool_|hooks_|subagent|shell_|bash|toolset|read_caps|run_code|fetch|web_fetch/i],
  ['ui', /web_|desktop|rewind|session_log|settings|client|deliverable|plan_mode|overlay|panel/i],
])

const LAYER_KEY_RULES = Object.freeze([
  ['approval', /approval|permission-?presets|auto-?review/i],
  ['sandbox', /sandbox|^fs-|escalation|sandbox-policy/i],
  ['tools', /tool-|hooks-/],
  ['ui', /web-app|conversation-client|desktop-shell|^settings$/i],
])

/** 这条补丁属于哪一层（只读 name 与目标包键，不按 id 猜）。 */
export function patchLayerKey(row) {
  const name = String((row && row.name) || '')
  for (const [key, rule] of LAYER_NAME_RULES) if (rule.test(name)) return key
  const keys = (Array.isArray(row && row.files) ? row.files : [])
    .map((f) => String((f && f.key) || ''))
  for (const [key, rule] of LAYER_KEY_RULES) if (keys.some((k) => k && rule.test(k))) return key
  return 'other'
}

export function patchLayerOf(row) {
  const key = patchLayerKey(row)
  return PATCH_LAYERS.find((l) => l.key === key) || PATCH_LAYERS[PATCH_LAYERS.length - 1]
}

/** 按层折行：每层带「已生效 / 总数」。守恒：sum(total) === rows.length。 */
export function groupRowsByLayer(rows) {
  const buckets = new Map(PATCH_LAYERS.map((l) => [l.key, { ...l, applied: 0, total: 0, rows: [] }]))
  for (const row of Array.isArray(rows) ? rows : []) {
    const layer = patchLayerOf(row)
    const bucket = buckets.get(layer.key) || buckets.get('other')
    bucket.rows.push(row)
    bucket.total += 1
    // 只认磁盘上真的已是新写法：na / 待应用 / 漂移都不算生效
    if (row && (row.category === 'applied' || row.status === 'applied' || row.status === 'already')) {
      bucket.applied += 1
    }
  }
  return PATCH_LAYERS.map((l) => buckets.get(l.key))
}

/** 一行补丁的一句话解释：状态短句 + 层 + （可选）具体错误。 */
export function explainPatchRow(row) {
  const status = String((row && (row.status || row.category)) || 'unknown')
  const base = CATEGORY_REASONS[status] || status
  const layer = patchLayerOf(row)
  const parts = [`${layer.zh}层`, base]
  if (row && row.error) parts.push(`原因：${String(row.error).slice(0, 80)}`)
  if (row && row.missing) parts.push(`缺 ${row.missing} 个目标`)
  return parts.join(' · ')
}

/** 汇总：给面板一行可读的战报 */
export function summarizeByLayer(rows) {
  const groups = groupRowsByLayer(rows)
  const lines = groups.filter((g) => g.total > 0).map((g) => `${g.zh} ${g.applied}/${g.total}`)
  const total = groups.reduce((n, g) => n + g.total, 0)
  const applied = groups.reduce((n, g) => n + g.applied, 0)
  return { total, applied, lines, groups }
}
