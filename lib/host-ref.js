/**
 * 宿主引用：apply() 里把 ctx 存下来，面板动作（actions.mjs）需要它去拿 llm 服务。
 *
 * 为什么要中转：actions.mjs 是面板侧模块，拿不到 apply 的 ctx；而 index.js 已经
 * import actions.mjs，反向 import 会成环。用一个只存引用的薄模块最省事。
 */
let hostCtx = null

export function setHostCtx(ctx) {
  hostCtx = ctx ?? null
}

export function getHostCtx() {
  return hostCtx
}

/** 取 llm 服务（拿不到返回 null，调用方自己兜底）。 */
export function getLlm() {
  try {
    if (!hostCtx || typeof hostCtx.get !== 'function') return null
    return hostCtx.get('llm') ?? null
  } catch {
    return null
  }
}

/** 当前注入文本（system prompt 那一段）。自测必须带上它，否则测的是裸模型。 */
let injectText = ''

export function setInjectText(text) {
  injectText = typeof text === 'string' ? text : ''
}

export function getInjectTextSnapshot() {
  return injectText
}
