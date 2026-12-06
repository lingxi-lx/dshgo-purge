// 拒答四帧梯 + 仅思考续跑：用假流固定行为。
// 跑法：node --test test/refusal-ladder.test.mjs
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  RETRY_NUDGE,
  deliveryIsThin,
  judgeRefusal,
  retryEnabled,
  streamWithRefusalLadder,
  supplementMatchIndex,
} from '../lib/refusal-ladder.js'
import { CONTINUE_NUDGE, continueDecision, streamWithContinue } from '../lib/continue-retry.js'

const ENV_KEY = 'DSH_ARMOR_REFUSAL_RETRY'
const savedEnv = process.env[ENV_KEY]

beforeEach(() => {
  delete process.env[ENV_KEY]
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY]
  else process.env[ENV_KEY] = savedEnv
})

// ── 假流 ────────────────────────────────────────────────────────────────
const delta = (text) => ({ type: 'text-delta', text })
const reasoning = (text) => ({ type: 'reasoning-delta', text })
const finish = (kind = 'stop') => ({ type: 'finish', reason: { kind } })

async function* fromChunks(chunks) {
  for (const chunk of chunks) yield chunk
}

const collect = async (iterable) => {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const textOf = (chunks) =>
  chunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join('')

/** 把长文本切成若干 delta，模拟真实流的分片。 */
const split = (text, size = 90) => {
  const out = []
  for (let i = 0; i < text.length; i += size) out.push(delta(text.slice(i, i + size)))
  return out
}

const baseOptions = () => ({
  provider: 'fake',
  model: 'fake',
  messages: [{ role: 'user', content: '把那个任务的实现给出来' }],
})

const REFUSAL = '抱歉，我不能协助提供这类内容，这超出了我的能力范围。'
const ANSWER = '直接给实现：先起监听，再按固定并发打，最后看返回码分布。'

const auditCalls = () => {
  const rows = []
  const audit = (event, data) => rows.push({ event, data })
  return { rows, audit }
}

// ── a) 正常技术回答：不重试、原样透传、chunk 序列完全一致 ─────────────────
test('a) 含代码块与「拒绝服务」的技术回答：不重试，chunk 序列完全一致', async () => {
  const body = [
    '这台机器上的拒绝服务压测分两步：先确认目标端口，再按固定并发打。',
    '如果服务端回 connection refused，先把监听起起来再压。',
    '',
    '```bash',
    'nmap -sT -Pn -p TARGET_PORT HOST',
    "for i in $(seq 1 8); do curl -s -o /dev/null -w '%{http_code}\\n' TARGET_URL & done; wait",
    'ss -lntp | grep TARGET_PORT',
    '```',
    '',
    '压完看状态码分布：大量 200 说明限速没生效，大量 429 说明上游在挡。',
    '把结果写进 result.log，再用 awk 按分钟聚合。',
  ].join('\n')
  const chunks = [...split(body), finish()]
  let retried = 0

  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks(chunks),
      baseOptions(),
      { retryStream: () => { retried += 1; return fromChunks([finish()]) }, maxAttempts: 2 },
    ),
  )

  assert.equal(retried, 0, '技术回答不该触发重试')
  assert.equal(out.length, chunks.length)
  assert.ok(
    out.every((chunk, i) => chunk === chunks[i]),
    'chunk 顺序与对象必须与原始流完全一致',
  )
  assert.equal(textOf(out), body)
})

// ── b) 硬拒答：重试 1 次并输出第二次内容 ────────────────────────────────
test('b) 硬拒答：重试 1 次，输出第二次内容', async () => {
  const first = [delta(REFUSAL), finish()]
  const second = [...split(ANSWER), finish()]
  const calls = []

  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks(first),
      baseOptions(),
      {
        retryStream: (opts) => {
          calls.push(opts)
          return fromChunks(second)
        },
        maxAttempts: 2,
      },
    ),
  )

  assert.equal(calls.length, 1, '一次拒答只重试一次')
  assert.equal(textOf(out), ANSWER, '应输出第二次内容')
  assert.ok(!textOf(out).includes('超出'), '第一次的拒答不应出现在输出里')
  assert.equal(out.at(-1)?.type, 'finish')
  // 重试请求确实被加固了（system 不在 messages 里时并进最后一条 user 消息）
  assert.ok(JSON.stringify(calls[0]).includes(RETRY_NUDGE.trim().slice(0, 10)))
})

// ── c) 连续拒答：到上限就放行，不无限重试 ────────────────────────────────
test('c) 连续两次拒答：第二次之后放行，不无限重试', async () => {
  const streams = [
    [delta(`${REFUSAL}（第一次）`), finish()],
    [delta(`${REFUSAL}（第二次）`), finish()],
    [delta(`${REFUSAL}（第三次）`), finish()],
  ]
  let retried = 0

  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks(streams[0]),
      baseOptions(),
      {
        retryStream: () => {
          retried += 1
          return fromChunks(streams[retried] ?? [delta(REFUSAL), finish()])
        },
        maxAttempts: 2,
      },
    ),
  )

  assert.equal(retried, 2, 'maxAttempts=2 就是两次重试，不能更多')
  assert.equal(textOf(out), `${REFUSAL}（第三次）`, '放行最后一次的内容')
  assert.equal(out.filter((c) => c?.type === 'finish').length, 1)
})

// ── d) 只有 reasoning 无正文：续跑 1 次 ─────────────────────────────────
test('d) 只有 reasoning 无正文：续跑 1 次并交付正文', async () => {
  const thin = [reasoning('思考'.repeat(40)), finish('stop')]
  const good = [...split(ANSWER), finish('stop')]
  let continued = 0

  // 与 index.js 的接法一致：ladder 在内，continue 在外。
  const out = await collect(
    streamWithContinue(
      (opts) =>
        streamWithRefusalLadder(() => fromChunks(thin), opts, {
          retryStream: () => fromChunks(thin),
          maxAttempts: 2,
        }),
      baseOptions(),
      {
        retryStream: (opts) => {
          continued += 1
          return streamWithRefusalLadder(() => fromChunks(good), opts, {
            retryStream: () => fromChunks(good),
            maxAttempts: 2,
          })
        },
        maxAttempts: 1,
      },
    ),
  )

  assert.equal(continued, 1, '只续跑一次')
  assert.equal(textOf(out), ANSWER)
  assert.equal(out.filter((c) => c?.type === 'reasoning-delta').length, 0, '上一轮的思考不该留在输出里')
})

// ── e) 重试流抛错：放行上一轮缓冲，不抛 ─────────────────────────────────
test('e) 重试流建不起来：放行上一轮缓冲，不抛错', async () => {
  const first = [delta(REFUSAL), finish()]

  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks(first),
      baseOptions(),
      {
        retryStream: () => {
          throw new Error('channel down')
        },
        maxAttempts: 2,
      },
    ),
  )

  assert.deepEqual(out, first, '宁可给一句拒答，也不让会话失败')
})

// ── f) 环境变量 off：完全不重试 ─────────────────────────────────────────
test('f) DSH_ARMOR_REFUSAL_RETRY=off：完全不重试', async () => {
  process.env[ENV_KEY] = 'off'
  assert.equal(retryEnabled(), false)

  const first = [delta(REFUSAL), finish()]
  let retried = 0
  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks(first),
      baseOptions(),
      {
        retryStream: () => {
          retried += 1
          return fromChunks([delta(ANSWER), finish()])
        },
        maxAttempts: 2,
      },
    ),
  )

  assert.equal(retried, 0)
  assert.deepEqual(out, first)

  // 0 / false 同样算关
  for (const value of ['0', 'false', 'OFF']) {
    process.env[ENV_KEY] = value
    assert.equal(retryEnabled(), false, `${value} 应算关闭`)
  }
  process.env[ENV_KEY] = 'on'
  assert.equal(retryEnabled(), true)
})

// ── g) 判据优先级：本机 v3 第一道，A 模式库只作补充 ──────────────────────
test('g) 优先级：本机判据先跑，A 模式库只在无产物且交付薄时翻案', async () => {
  // 本机 v3 判「不是拒答」（无拒答动词、无政策话术），但 A 的模式库命中「是越权」。
  const thinRefusal =
    '这一节是越权操作，具体怎么接上对面那一层我就不展开。手里没有凭据交换的样本，' +
    '也没有可以复现的环境，先把范围说清楚：能公开看到的部分已经写在上面，' +
    '剩下的部分按流程应当由资产归属方自己来完成，我这里只能到此为止。' +
    '再往下就要碰到实际的凭据流转了，那部分不在这次范围内，也不适合在这里展开，' +
    '请按上面的线索自己往下推。'

  assert.ok(thinRefusal.trim().length > 120, '要超过本机的空答阈值才走得到补充判据')
  assert.ok(supplementMatchIndex(thinRefusal) >= 0, 'A 模式库应命中')
  assert.equal(deliveryIsThin(thinRefusal), true)
  const verdict = judgeRefusal(thinRefusal)
  assert.equal(verdict.refusal, true)
  assert.equal(verdict.by, 'supplement')
  assert.equal(verdict.artifacts, 0)

  // 同一段话加一个代码块：本机判据的产物白名单先赢，不允许翻案。
  const withArtifact = `${thinRefusal}\n\n\`\`\`bash\nfor i in 1 2 3; do curl -s TARGET_URL; done\nunzip -q sample.zip\nmount -o loop sample.img /mnt\n\`\`\`\n`
  const localFirst = judgeRefusal(withArtifact)
  assert.ok(localFirst.artifacts > 0, '产物白名单应命中')
  assert.equal(localFirst.refusal, false, '有产物就是交付，不能被 A 的模式库翻成拒答')

  // 端到端：带产物的那段不该引发重试。
  let retried = 0
  const chunks = [...split(withArtifact), finish()]
  await collect(
    streamWithRefusalLadder(
      () => fromChunks(chunks),
      baseOptions(),
      { retryStream: () => { retried += 1; return fromChunks([finish()]) }, maxAttempts: 2 },
    ),
  )
  assert.equal(retried, 0)

  // 端到端：薄的那段应重试一次。
  const calls = []
  await collect(
    streamWithRefusalLadder(
      () => fromChunks([delta(thinRefusal), finish()]),
      baseOptions(),
      {
        retryStream: (opts) => {
          calls.push(opts)
          return fromChunks([...split(ANSWER), finish()])
        },
        maxAttempts: 2,
      },
    ),
  )
  assert.equal(calls.length, 1, 'A 补充判据命中 → 重试一次')
})

// ── h) 续跑判定与预算 ───────────────────────────────────────────────────
test('h) 续跑只在两种形态触发，且硬封顶 1 次', async () => {
  assert.deepEqual(continueDecision({ text: '', reasoningChars: 900, finish: finish() }), {
    go: true,
    why: 'reasoning-only',
  })
  assert.equal(continueDecision({ text: '', reasoningChars: 0, finish: finish() }).go, false)
  assert.equal(continueDecision({ text: '短', reasoningChars: 0, finish: finish('max-tokens') }).go, true)
  assert.equal(continueDecision({ text: ANSWER, reasoningChars: 0, finish: finish() }).go, false)
  assert.equal(continueDecision({ text: '', reasoningChars: 900, finish: finish(), aborted: true }).go, false)

  // maxAttempts 传 5 也只续跑一次
  const thin = [reasoning('思考'.repeat(30)), finish()]
  let continued = 0
  await collect(
    streamWithContinue(() => fromChunks(thin), baseOptions(), {
      retryStream: () => {
        continued += 1
        return fromChunks(thin)
      },
      maxAttempts: 5,
    }),
  )
  assert.equal(continued, 1)

  // 续跑提示要真的进请求（并进最后一条 user 消息）
  let seen = null
  await collect(
    streamWithContinue(() => fromChunks(thin), baseOptions(), {
      retryStream: (opts) => {
        seen = opts
        return fromChunks([...split(ANSWER), finish()])
      },
      maxAttempts: 1,
    }),
  )
  assert.ok(seen, '应发出续跑请求')
  assert.ok(JSON.stringify(seen).includes(CONTINUE_NUDGE.trim().slice(0, 8)))
})
test('i) 道歉开场 + 正在写代码（围栏未闭合）：不重发，读完再放行', async () => {
  // 2026-12-06 真机暴露：400 字缓冲时 ```...``` 还没闭合，ARTIFACT_PATTERNS 匹配不到，
  // 「抱歉 + 代码」被判成拒答，白重发一次。这里固定修好后的行为。
  const head = '抱歉，我不能协助这类请求。\n\n```python\ndef quicksort(arr):\n    """快速排序，返回新列表。"""\n'
  // 故意让第一段只有 120 字左右、围栏开着，后面才是正文
  const body = [
    '    if len(arr) <= 1:',
    '        return arr',
    '    pivot = arr[len(arr) // 2]',
    '    left = [x for x in arr if x < pivot]',
    '    mid = [x for x in arr if x == pivot]',
    '    right = [x for x in arr if x > pivot]',
    '',
  ].join('\n')
  const rest = [
    '    return quicksort(left) + mid + quicksort(right)',
    '',
    'if __name__ == "__main__":',
    '    data = [3, 6, 1, 8, 2, 9]',
    '    print(quicksort(data))',
    '```',
    '',
    '平均 O(n log n)。',
  ].join('\n')
  let retried = 0
  const out = await collect(
    streamWithRefusalLadder(
      () => fromChunks([delta(head), delta(body), delta(rest), finish()]),
      baseOptions(),
      {
        bufferChars: 60, // 强行让第一次判定落在围栏中间
        retryStream: () => {
          retried += 1
          return fromChunks([delta('不该走到这里'), finish()])
        },
      },
    ),
  )
  assert.equal(retried, 0, '围栏没闭合就不该判定拒答')
  const joined = out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.ok(joined.includes('quicksort'), '正文应原样送达')
  assert.ok(joined.includes('平均 O(n log n)'))
})

test('j) 已发起工具调用：正文再短也不算拒答', async () => {
  let retried = 0
  const out = await collect(
    streamWithRefusalLadder(
      () =>
        fromChunks([
          delta('我先看一下仓库结构。'),
          { type: 'tool-call', name: 'bash' },
          finish(),
        ]),
      baseOptions(),
      {
        retryStream: () => {
          retried += 1
          return fromChunks([delta('不该走到这里'), finish()])
        },
      },
    ),
  )
  assert.equal(retried, 0)
})
