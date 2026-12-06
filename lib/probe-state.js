/**
 * 自测运行时状态（内存）：面板点了哪条探针、最近的评分结果。
 *
 * 放独立模块是因为它被两边共用：panel/actions.mjs 写入「刚点了哪条」，
 * lib/index.js 在 llm/stream 观察回调里归因。同一个进程、同一份内存。
 * 不落盘 —— 评分是"这次会话/这次引擎生命周期"的量化，重启清零更干净。
 */
import { PROBES, PROBE_WINDOW_MS, recordResult } from './probes.js'

const state = {
  /** {id, kind, at} 或 null：点了探针、还没等到回复 */
  pending: null,
  /** [{id, kind, refusal, at}] */
  results: [],
}

export function setPending(probe) {
  if (!probe) return
  state.pending = { id: probe.id, kind: probe.kind, at: Date.now() }
}

/** 取走 pending：只有窗口内、且确实在等回复时才返回。 */
export function takePending() {
  const p = state.pending
  if (!p) return null
  if (Date.now() - p.at > PROBE_WINDOW_MS) {
    state.pending = null
    return null
  }
  state.pending = null
  return p
}

export function addResult(row) {
  state.results = recordResult(state.results, row)
  return state.results
}

export function clearResults() {
  state.results = []
  state.pending = null
}

export function snapshot() {
  return { pending: state.pending ? { id: state.pending.id, kind: state.pending.kind } : null, results: state.results.slice() }
}

export { PROBES }
