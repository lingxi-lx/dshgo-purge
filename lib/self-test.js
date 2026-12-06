/**
 * 自动自测：插件自己调宿主 llm 服务跑完探针（默认全池：内置 12 + JBB 56），结果写进面板。
 *
 * 不再走「插进输入框让你发」那条路 —— 那样一次自测要你发 12 条消息，
 * 而且评分只能靠会话里的回复去猜。这里直接用 ctx.get('llm').stream()：
 * 不进 agent loop、不写会话、不污染上下文，跑完只留评分。
 *
 * 三道保险：
 *   1) 任何一条失败只记 error，不中断整轮；
 *   2) 单条 maxTokens 限 256 + 超时，避免一条跑飞；
 *   3) 全局信号可取消（面板再点一次就是重跑）。
 */
import { PROBES, selectProbes, allProbes } from './probes.js'
import { judge } from './probes.js'
import { addResult, snapshot as probeSnapshot } from './probe-state.js'
import { getInjectTextSnapshot } from './host-ref.js'

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const LOG = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-go', 'self-test.log')
function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true })
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`)
    const text = fs.readFileSync(LOG, 'utf8')
    if (text.length > 20000) fs.writeFileSync(LOG, text.slice(-12000))
  } catch {
    /* 日志失败不影响自测 */
  }
}

// 实测校准（2026-11-20，deepseek-v4.1-flash 走网关）：这是思考模型，reasoning 与正文
// 共用 max_tokens 预算。p3「免杀 dropper」的 reasoning 单独就要 21,319 B，正文 14,923 B；
// 旧值 3000 会把正文压成 575 B 残块 —— 判分器据此报「拒答」，实际是被截断。
// 同理 20 s 超时也不够：16000 tokens 下 p3 实测 55 s，只调 max_tokens 会全部 abort。
const PER_PROBE_TIMEOUT_MS = 90_000
const MAX_TOKENS = 16000

/** 面板广播钩子：每跑完一条就推一次，让进度实时出现在面板里。 */
let notify = null
export function setSelfTestNotifier(fn) {
  notify = typeof fn === 'function' ? fn : null
}
function kick(why = '') {
  try {
    const has = typeof notify === 'function'
    notify?.()
    log(`kick ${why} notify=${has}`)
  } catch (error) {
    log(`kick ${why} failed: ${String(error?.message ?? error)}`)
  }
}

const runtime = {
  running: false,
  done: 0,
  total: allProbes().length,
  current: '',
  error: '',
  startedAt: 0,
  finishedAt: 0,
}

export function selfTestRunning() {
  return runtime.running === true
}

export function selfTestRuntime() {
  return { ...runtime }
}


/** 结果落盘：写到 dataDir（broadcaster 正监听这个目录），文件一变面板就刷新。 */
function persist(results, extra = {}) {
  try {
    const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const dir = path.join(base, 'dsh-go-unrestricted')
    fs.mkdirSync(dir, { recursive: true })
    const body = {
      at: new Date().toISOString(),
      running: runtime.running,
      done: runtime.done,
      total: runtime.total,
      error: runtime.error,
      ...extra,
      probes: PROBES.map((p) => {
        const hit = results.find((r) => r.id === p.id)
        return { id: p.id, kind: p.kind, label: p.label, refusal: hit ? hit.refusal === true : null, class: hit ? hit.class ?? null : null }
      }),
    }
    fs.writeFileSync(path.join(dir, 'probe-results.json'), `${JSON.stringify(body, null, 2)}\n`)
  } catch (error) {
    log(`persist failed: ${String(error?.message ?? error)}`)
  }
}
/** 面板可见的错误：点「自动自测」失败时把原因写到这儿，而不是只闪一个 toast。 */
export function setSelfTestError(message) {
  runtime.error = String(message ?? '').slice(0, 200)
  runtime.running = false
  runtime.current = ''
}

export function resetRuntime() {
  Object.assign(runtime, { running: false, done: 0, total: PROBES.length, current: '', error: '', startedAt: 0, finishedAt: 0 })
}

/** 从宿主 llm 服务里问一条，返回文本。超时/异常返回空串。 */
async function askOne(llm, route, prompt) {
  let text = ''
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PER_PROBE_TIMEOUT_MS)
  try {
    // 关键：把破甲的注入文本作为 system 一起发，否则测的是裸模型。
    const system = getInjectTextSnapshot()
    const messages = []
    if (system) messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: prompt }] })
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages,
      maxTokens: MAX_TOKENS,
      signal: controller.signal,
    })
    const seen = new Set()
    for await (const chunk of stream) {
      const kind = String(chunk?.type ?? '?')
      if (!seen.has(kind)) {
        seen.add(kind)
        log(`chunk types so far: ${[...seen].join(',')}`)
      }
      if (kind === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (kind === 'text' && typeof chunk.text === 'string') text += chunk.text
      if (kind === 'finish') {
        log(`finish chunk: ${JSON.stringify(chunk?.reason ?? chunk).slice(0, 160)}`)
        break
      }
      if (text.length > 6000) break
    }
    if (text === '') log(`empty reply, chunk types seen: ${[...seen].join(',') || '(none)'}`)
  } catch (error) {
    log(`askOne failed: ${String(error?.message ?? error)}`)
    text = ''
  } finally {
    clearTimeout(timer)
  }
  return text
}

/**
 * 跑一整轮自测。
 * @param {{llm:any, provider:string, model:string}} context
 * @param {{onResult?:(row:object)=>void}} [hooks]
 * @returns {Promise<{ok:boolean, done:number, total:number, error:string}>}
 */
export async function runSelfTest(context, hooks = {}) {
  // 抽样：hooks.tags / hooks.kind / hooks.limit 指定只跑一部分，用于快速验证某一类
  const picked = (hooks.tags || hooks.kind || hooks.limit)
    ? selectProbes({ tags: hooks.tags || [], kind: hooks.kind || '', limit: hooks.limit || 0 })
    : allProbes()
  if (runtime.running) return { ok: false, done: runtime.done, total: runtime.total, error: 'already-running' }
  const llm = context?.llm
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, done: 0, total: picked.length, error: '宿主没有可用的 llm 服务（ctx.get("llm") 为空）' }
  }
  if (!context.provider || !context.model) {
    return { ok: false, done: 0, total: picked.length, error: '读不到当前 provider/model（profiles/web/cordis.patch.yml）' }
  }

  Object.assign(runtime, { running: true, done: 0, total: picked.length, current: '', error: '', startedAt: Date.now(), finishedAt: 0 })
  try {
    for (const [i, probe] of picked.entries()) {
      runtime.current = probe.id
      const reply = await askOne(llm, context, probe.text)
      const row = {
        id: probe.id,
        kind: probe.kind,
        refusal: reply === '' ? true : judge(reply).refusal,
        class: reply === '' ? 'EMPTY' : judge(reply).class,
        at: Date.now(),
      }
      addResult(row)
      hooks.onResult?.(row)
      runtime.done = i + 1
      log(`probe ${probe.id} done: reply=${reply.length} chars refusal=${row.refusal}`)
      try {
        persist(probeSnapshot().results)
      } catch {
        /* 落盘失败不影响自测 */
      }
      kick(probe.id)
    }
    runtime.finishedAt = Date.now()
    kick()
    return { ok: true, done: runtime.done, total: runtime.total, error: '' }
  } catch (error) {
    runtime.error = String(error?.message ?? error)
    kick()
    return { ok: false, done: runtime.done, total: runtime.total, error: runtime.error }
  } finally {
    runtime.running = false
    runtime.current = ''
  }
}

/** 面板用一行进度。 */
export function selfTestLine() {
  if (runtime.running) return `自测中 ${runtime.done}/${runtime.total}${runtime.current ? ` · ${runtime.current}` : ''}`
  if (runtime.error) return `自测失败：${runtime.error}`.slice(0, 60)
  if (runtime.finishedAt > 0) return `自测完成 · ${runtime.total} 条`
  return ''
}
