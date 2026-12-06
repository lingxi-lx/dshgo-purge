// dsh-go-unrestricted —— 「演练台」面板（红队资产库的手机原生面）
//
// 替代原来的 purge-rt 槽位（宿主每个插件最多 4 个面板）。数据全部来自
// lib/redteam/store-core.js 的 RedteamStore：同一份 SQLite（$DSH_HOME/redteam），
// 与 56 个 redteam_* 工具、tools/export-report.mjs 共用，不另造真相。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_ROOT = join(HERE, '..', '..')

function dataRoot() {
  if (process.env.REDTEAM_HOME) return process.env.REDTEAM_HOME
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'redteam')
}

let storePromise = null
async function store() {
  if (!storePromise) {
    storePromise = (async () => {
      const { RedteamStore } = await import('../redteam/store-core.js')
      return new RedteamStore(dataRoot())
    })()
  }
  return storePromise
}

function arr(v) {
  if (Array.isArray(v)) return v
  if (v && Array.isArray(v.items)) return v.items
  return []
}

/** 读一次演练台数据（内部用，view 与 data 共用）。 */
async function snapshot() {
  const s = await store()
  const id = s.activeEngagementId()
  if (!id) {
    return { ok: true, hasTarget: false, root: dataRoot(), engagements: arr(s.listEngagements()).length }
  }
  const out = { ok: true, hasTarget: true, id }
  try { out.meta = s.openEngagement && s.__meta ? null : null } catch { /* ignore */ }
  try {
    const list = arr(s.listEngagements())
    out.meta = list.find((x) => x && x.id === id) || null
  } catch { /* ignore */ }
  try { out.stats = s.stats(id) || null } catch { out.stats = null }
  try {
    const sp = s.listScorePoints(id, {})
    out.score = sp && sp.summary ? sp.summary : null
    out.ruleGroups = sp && Array.isArray(sp.ruleGroups) ? sp.ruleGroups.length : 0
  } catch { out.score = null }
  try { out.timeline = arr(s.discoveryTimeline(id, { limit: 5 })) } catch { out.timeline = [] }
  return out
}

function text(t) { return { type: 'text', text: String(t) } }
function metric(label, value, caption, tone) {
  return { type: 'metric', label, value: String(value), ...(caption ? { caption } : {}), ...(tone ? { tone } : {}) }
}
function callout(t, tone) { return { type: 'callout', text: String(t), ...(tone ? { tone } : {}) } }

/**
 * 面板视图 —— 与破甲主面板同一套设计语言：
 *
 *   ① 顶栏：判定句（现在在干什么 / 该干什么），一句话
 *   ② 三个指标 + 进度条（资产 / 发现 / 得分）
 *   ③ 折叠段：明细（最近发现、靶标信息）与动作
 *
 * 原来是一列平铺（callout → row → list → actions → 路径），
 * 和破甲面板的「状态卡 + 3 段」不是一套东西。同一个入口点进来像两个插件。
 */

/** 段：把 children 折进 accordion，标题直接带状态（折叠态也能读） */
function fold(label, children) {
  return { type: 'accordion', items: [{ label, children: children.filter(Boolean) }] }
}

function progress(label, value, max, tone) {
  const v = Number(value)
  const m = Number(max)
  if (!Number.isFinite(v) || !Number.isFinite(m) || m <= 0) return null
  return { type: 'progress', label, value: Math.max(0, Math.round(v)), max: Math.round(m), ...(tone ? { tone } : {}) }
}

/** 顶栏判定：打开演练台的人只想知道「打完了没 / 还差什么」。 */
function verdict(snap) {
  const st = snap.stats || {}
  const sc = snap.score || {}
  const findings = Number(st.findings ?? st.findingCount ?? 0)
  const assets = Number(st.assets ?? st.assetCount ?? 0)
  const points = Number(sc.points ?? sc.total ?? 0)

  if (!assets) {
    return { text: '**靶标已建，还没资产** —— 让智能体先跑信息收集，或手动录入资产。', tone: 'warn' }
  }
  if (!findings) {
    return { text: `**${assets} 个资产，还没有发现** —— 下一步扫漏洞面。`, tone: 'warn' }
  }
  return { text: `在打 **${snap.id}** · ${assets} 资产 · ${findings} 发现${points ? ` · ${points} 分` : ''}`, tone: 'good' }
}

/** 纯渲染：给定 snapshot 出视图。导出以便用假数据测两个分支（空态 / 有靶标）。 */
export function renderView(snap) {
  // 空态：给下一步，而不是只报状态
  if (!snap.hasTarget) {
    return {
      type: 'stack',
      title: '演练台',
      children: [
        callout('**还没有靶标** —— 在红队模式里说一句「开一个靶标 <名称/IP>」，或让智能体调用 redteam_engagement_open。', 'info'),
        fold('资产库 · 起步信息', [
          { type: 'keyValue', items: [['资产库', snap.root], ['历史靶标', String(snap.engagements)]], },
          text('每个靶标独立存一份资产与战果；切换靶标用 redteam_engagement_switch。'),
        ]),
        {
          type: 'actions',
          items: [
            { label: '刷新', action: 'redteam.refresh', icon: 'refresh' },
            { label: '导出报告', action: 'redteam.export', icon: 'document' },
          ],
        },
      ],
    }
  }

  const st = snap.stats || {}
  const sc = snap.score || {}
  const v = verdict(snap)
  const assets = Number(st.assets ?? st.assetCount ?? 0)
  const findings = Number(st.findings ?? st.findingCount ?? 0)
  const verified = Number(st.verified ?? st.verifiedFindings ?? NaN)
  const points = Number(sc.points ?? sc.total ?? 0)
  const name = snap.meta?.name && snap.meta.name !== snap.id ? `（${snap.meta.name}）` : ''

  const kids = [
    // ① 判定 + 三个指标
    callout(v.text, v.tone),
    {
      type: 'row',
      children: [
        metric('资产', assets || '—', '域名/IP/服务'),
        metric('发现', findings || '—', Number.isFinite(verified) ? `已验证 ${verified}` : '含未验证', findings ? (Number.isFinite(verified) && verified === findings ? 'good' : 'warn') : undefined),
        metric('得分', points, snap.ruleGroups ? `${snap.ruleGroups} 组规则` : '', points ? 'good' : undefined),
      ],
    },
  ]

  // ② 进度：只有拿得到分母时才画（不编数）
  const p1 = progress('发现验证率', verified, findings)
  if (p1) kids.push(p1)

  // ③ 折叠段
  const timeline = Array.isArray(snap.timeline) ? snap.timeline : []
  kids.push(
    fold(`最近发现 · ${timeline.length ? timeline.length + ' 条' : '暂无'}`, [
      timeline.length
        ? {
            type: 'list',
            items: timeline.slice(0, 8).map((x) => ({
              title: String(x?.title || x?.summary || x?.kind || '发现'),
              subtitle: String(x?.at || x?.created_at || x?.asset || '').slice(0, 60),
              ...(x?.severity ? { trailing: String(x.severity) } : {}),
            })),
          }
        : text('还没有发现记录。跑完一轮扫描后会出现在这里。'),
    ]),
  )

  kids.push(
    fold(`靶标 · ${snap.id}${name}`, [
      {
        type: 'keyValue',
        items: [
          ['靶标 ID', String(snap.id)],
          ...(snap.meta?.name ? [['名称', String(snap.meta.name)]] : []),
          ['资产库', String(snap.root)],
        ],
      },
      text('导出报告会把这个靶标的资产、发现与得分打成一页，用于留档或交付。'),
    ]),
  )

  // ④ 动作放最后：这是"下一步"，不是"现在状态"
  kids.push({
    type: 'actions',
    items: [
      { label: '导出报告', action: 'redteam.export', icon: 'document', style: 'primary' },
      { label: '刷新', action: 'redteam.refresh', icon: 'refresh' },
    ],
  })

  return { type: 'stack', title: '演练台', children: kids }
}

export async function view() {
  let snap
  try { snap = await snapshot() } catch (e) {
    return { type: 'stack', title: '演练台', children: [callout(`资产库读不了：${e?.message ?? e}`, 'warn')] }
  }
  return renderView(snap)
}

/** 数据推送：让 App 能收到变化（这里只推摘要，视图仍是 view 现拼）。 */
export function data(_scope, emit) {
  let alive = true
  const push = async () => {
    if (!alive) return
    try {
      const snap = await snapshot()
      emit({
        hasTarget: snap.hasTarget === true,
        id: snap.hasTarget ? snap.id : '',
        assets: snap.stats?.assets ?? 0,
        points: snap.score?.points ?? 0,
      })
    } catch { /* 读失败就保持上一份 */ }
  }
  push()
  const timer = setInterval(push, 15_000)
  return () => { alive = false; clearInterval(timer) }
}

/** 动作：导出报告 / 刷新视图。 */
export const actions = {
  'redteam.export': async () => {
    const script = join(PLUGIN_ROOT, 'tools', 'export-report.mjs')
    if (!existsSync(script)) return { toast: '找不到导出脚本' }
    return await new Promise((resolve) => {
      execFile(process.execPath, [script, '--out', '/sdcard/Download/DSH-Go/红队报告'], { timeout: 60_000 }, (err, stdout) => {
        if (err) return resolve({ toast: `导出失败：${String(err.message).slice(0, 40)}` })
        const line = String(stdout).split('\n')[0] || '已导出'
        resolve({ toast: line.slice(0, 40), refresh: true })
      })
    })
  },
  'redteam.refresh': async () => ({ refresh: true }),
}
