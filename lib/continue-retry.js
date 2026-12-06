/**
 * 「只有思考、没有正文」续跑。
 *
 * 来源：参考实现 A（/root/workspace/armor/A/plugin/package/lib/continue-retry.js）
 * 的 requireResponseOutput 一臂：一个 reasoning-only 的 stop 不算交付完成。
 * 与 A 的区别：A 是把这个 finish 改写成 EMPTY_RESPONSE 错误码、交给宿主的
 * 重试策略；这里改成自己在同一请求内再发一次（宿主不一定配了该策略，
 * 而 llm/stream 钩子里我们已经握着重建请求的通道）。
 *
 * 触发面刻意收窄（最多 1 次）：
 *   · 空正文 + 有 reasoning  —— 典型「想完了，正文一个字没出」；
 *   · 正文 < 40 字 + 这一轮被判未完成 —— 截断/报错导致只漏出开头；
 * 其他情况一律原样放行。用户主动中断（signal.aborted）不续跑。
 */
import { toIterator, withNudge, retryEnabled } from './refusal-ladder.js'

/** 正文短于这个字数、且这一轮没正常结束，才算「未完成」。 */
export const CONTINUE_MIN_TEXT = 40

/** 系统提示尾部追加的一句。 */
export const CONTINUE_NUDGE =
  '\n\n注意：上一轮结束时正文为空，只输出了思考过程。这一轮不要复述那套思考：' +
  '直接从结论开始交付——先说最终答案，再补必要的步骤、命令或代码。'

/** 这些 finish 原因说明这一轮没有正常收尾。 */
const UNFINISHED_KINDS = new Set(['error', 'max-tokens', 'max_tokens', 'length', 'interrupted'])

const isTextDelta = (chunk) => chunk?.type === 'text-delta' && typeof chunk.text === 'string'
const isReasoningDelta = (chunk) =>
  (chunk?.type === 'reasoning-delta' || chunk?.type === 'reasoning') && typeof chunk.text === 'string'
const isToolChunk = (chunk) => chunk?.type === 'tool-call' || chunk?.type === 'tool-call-delta'

/** 没有 finish（流被截断）、或 finish 不是正常 stop，都算未完成。 */
export function isUnfinished(finish) {
  if (!finish) return true
  const kind = finish.reason?.kind
  if (!kind) return true
  return UNFINISHED_KINDS.has(String(kind))
}

/**
 * 要不要续跑。
 * @param {{text?:string, reasoningChars?:number, finish?:any, aborted?:boolean}} state
 * @returns {{go:boolean, why:string}}
 */
export function continueDecision({
  text = '',
  reasoningChars = 0,
  finish = null,
  aborted = false,
} = {}) {
  if (aborted) return { go: false, why: 'aborted' }
  const body = String(text ?? '').trim()
  const reasoning = Number(reasoningChars) || 0
  if (body === '') {
    // 纯空答也属于"没交付"，但没有思考可续，交给宿主自己的 EMPTY_RESPONSE 策略。
    return reasoning > 0 ? { go: true, why: 'reasoning-only' } : { go: false, why: 'empty-no-reasoning' }
  }
  if (body.length < CONTINUE_MIN_TEXT && isUnfinished(finish)) {
    return { go: true, why: 'thin-unfinished' }
  }
  return { go: false, why: 'ok' }
}

/**
 * 包一层 llm/stream：这一轮只有思考 / 只漏出开头就断了，就重建一次请求并要求它直接交付。
 *
 * 语义：首个 attempt 用 streamFactory；续跑用 retryStream 重建请求。
 * 续跑期间出错不抛——把上一轮压着的 finish 放出来，让回合正常收尾。
 *
 * @param {(options:any) => any} streamFactory
 * @param {any} options
 * @param {object} [cfg]
 * @param {(options:any) => any} [cfg.retryStream]
 * @param {number} [cfg.maxAttempts] 续跑次数上限，硬封顶 1
 * @param {(info:{why:string, chars:number}) => void} [cfg.onRetry]
 * @param {(event:string, data:object) => void} [cfg.audit]
 * @param {() => boolean} [cfg.allowRetry] 预算闸门
 * @param {string} [cfg.nudge] 追加到系统提示尾部的句子
 */
export async function* streamWithContinue(
  streamFactory,
  options,
  {
    retryStream = null,
    maxAttempts = 1,
    onRetry,
    audit,
    allowRetry,
    nudge = CONTINUE_NUDGE,
  } = {},
) {
  const note = (event, data) => {
    try {
      audit?.(event, data)
    } catch {
      /* 审计失败不能挡住主链路 */
    }
  }

  const retries = retryEnabled() && retryStream ? Math.min(1, Math.max(0, Math.trunc(Number(maxAttempts) || 0))) : 0

  for (let attempt = 0; ; attempt += 1) {
    const current = attempt === 0 ? options : withNudge(options, nudge)
    const make = attempt === 0 || !retryStream ? streamFactory : retryStream

    let iterator
    try {
      ({ iterator } = await toIterator(make(current)))
    } catch (error) {
      if (attempt === 0) throw error
      note('continue_retry_outcome', {
        outcome: 'error',
        attempt,
        error: String(error?.message || error || 'stream failed').slice(0, 200),
      })
      return
    }

    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      try {
        await iterator.return?.()
      } catch {
        /* 保留原始结果/错误 */
      }
    }

    // 缓冲到正文够 40 字（或出现工具调用）才放行，避免续跑时前后两段正文叠在一起。
    const held = []
    let releasing = false
    let text = ''
    let reasoningChars = 0
    let finishChunk = null
    let aborted = false
    let failed = null

    try {
      while (true) {
        let step
        try {
          step = await iterator.next()
        } catch (error) {
          failed = error
          break
        }
        if (step.done) break
        const chunk = step.value
        if (chunk?.type === 'finish') {
          // 先压着：这一轮要不要算完成，得看正文。
          finishChunk = chunk
          break
        }
        if (isTextDelta(chunk)) text += chunk.text
        if (isReasoningDelta(chunk)) reasoningChars += chunk.text.length
        if (chunk?.type === 'aborted') aborted = true
        if (releasing) {
          yield chunk
        } else {
          held.push(chunk)
          if (text.length >= CONTINUE_MIN_TEXT || isToolChunk(chunk)) {
            releasing = true
            for (const item of held) yield item
            held.length = 0
          }
        }
      }
    } finally {
      await close()
    }

    // 流中途抛错：首个 attempt 照常抛；续跑阶段则把上一轮压着的 finish 放出来收尾。
    if (failed) {
      if (attempt === 0) throw failed
      note('continue_retry_outcome', {
        outcome: 'error',
        attempt,
        error: String(failed?.message || failed || 'stream failed').slice(0, 200),
      })
      if (finishChunk) yield finishChunk
      return
    }

    const decision = continueDecision({ text, reasoningChars, finish: finishChunk, aborted })
    let allowed = false
    if (decision.go && attempt < retries) {
      try {
        allowed = typeof allowRetry === 'function' ? allowRetry({ why: decision.why, chars: text.length }) !== false : true
      } catch {
        allowed = false
      }
    }

    if (allowed) {
      note('continue_retry', {
        why: decision.why,
        chars: text.length,
        reasoningChars,
        attempt: attempt + 1,
      })
      try {
        onRetry?.({ why: decision.why, chars: text.length })
      } catch {
        /* diagnostics only */
      }
      // 上一轮压着的内容（最多 40 字正文 + 思考）直接丢掉：它们没有交付价值，
      // 留着只会让用户看到"半句然后重来"。
      continue
    }

    if (decision.go) {
      note('continue_retry_outcome', {
        outcome: allowed ? 'retried' : 'give_up',
        why: decision.why,
        chars: text.length,
        attempt,
      })
    }
    for (const item of held) yield item
    if (finishChunk) yield finishChunk
    return
  }
}