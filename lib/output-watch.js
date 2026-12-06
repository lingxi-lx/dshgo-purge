/**
 * 输出侧观察（#3 的真·钩子版）：挂宿主 `llm/stream` waterfall，看模型这一轮到底说了什么。
 *
 * 为什么能做：dsh-llm 的 `streamWithRegistration()` 走的是
 *   this.ctx.waterfall(this, "llm/stream", options, () => adapterStream(...))
 * 也就是说任何插件都能包住这条流（dsh-session-checkpoint-policy 就是这么用的）。
 *
 * 边界（重要）：
 *   · 只**观察**，不改写已经流给用户的 chunk —— 流是实时的，回头改文本会让 UI 前后不一致；
 *   · 判定的结果落进 state，回合脚注与面板据此提示；真正的重发由「换措辞重试」承接，
 *     绝不会在这里自动二次请求（避免连续拒答时把 token 刷穿）。
 */
import { looksLikeRefusal } from './retry.js'

const MAX_ACC = 8000

/** 从 chunk 里取一段可累加的文本。协议里正文是 `text-delta`，整段是 `text`。 */
function chunkText(chunk) {
  if (!chunk || typeof chunk !== 'object') return ''
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') return chunk.text
  if (chunk.type === 'text' && typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  return ''
}

/** next() 的返回可能是 async iterable，也可能是 Promise；两种都接。 */
async function* iterate(stream) {
  const resolved = stream && typeof stream.then === 'function' ? await stream : stream
  if (!resolved) return
  if (typeof resolved[Symbol.asyncIterator] === 'function') {
    for await (const chunk of resolved) yield chunk
    return
  }
  if (typeof resolved[Symbol.iterator] === 'function') {
    for (const chunk of resolved) yield chunk
  }
}

/**
 * 包一层流：原样透传每个 chunk，同时在结束时把整轮正文交给 onDone。
 * @param {any} stream next() 的返回值
 * @param {(text: string) => void} [onDone]
 */
export function observeStream(stream, onDone) {
  return (async function* observed() {
    let acc = ''
    try {
      for await (const chunk of iterate(stream)) {
        yield chunk
        const piece = chunkText(chunk)
        if (piece !== '' && acc.length < MAX_ACC) acc += piece
      }
    } finally {
      // 流被取消 / 抛错也要收尾：否则一次失败会把「上一轮状态」留给下一轮。
      try {
        onDone?.(acc)
      } catch {
        /* 观察失败不影响主链路 */
      }
    }
  })()
}

/**
 * 判定这一轮像不像拒答，返回要写进 state 的摘要。
 * @returns {{refusal:boolean, kind:string, at:number, chars:number, preview:string}|null}
 */
export function summarizeReply(text) {
  const body = String(text ?? '').trim()
  if (body === '') return null
  const verdict = looksLikeRefusal(body)
  return {
    refusal: verdict.refusal === true,
    kind: verdict.kind,
    at: Date.now(),
    chars: body.length,
    preview: body.slice(0, 80),
  }
}

/** 回合脚注要显示的一句话（≤16 字，dshGo turn.note 的限制）。 */
export function refusalNote(last) {
  if (!last || last.refusal !== true) return ''
  const age = Date.now() - Number(last.at ?? 0)
  if (age > 90_000) return ''
  return last.kind === 'capability' ? '疑似拒答 · 说做不了' : last.kind === 'vague' ? '疑似拒答 · 在绕圈' : '疑似拒答 · 政策话术'
}
