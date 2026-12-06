/**
 * 读宿主 dsh 的版本号（用来判断"这套补丁是不是给这个宿主写过"）。
 *
 * 宿主目录布局有三种（aiBase 可能是 <root>、<root>/node_modules 或 <root>/node_modules/@deepseek-ai），
 * 逐个试；读不到就返回空串，调用方按"未知"处理，绝不抛。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function tryRead(file) {
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'))
    return typeof pkg?.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
}

/**
 * @param {string} aiBase - 宿主根（resolveAiBase() 的结果）。
 * @returns {string} 版本号，或空串。
 */
export function readHostVersion(aiBase) {
  const base = String(aiBase ?? '').trim()
  if (base === '') return ''
  const candidates = [
    join(base, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(base, '@deepseek-ai', 'dsh', 'package.json'),
    join(base, 'dsh', 'package.json'),
    join(base, 'package.json'),
  ]
  for (const file of candidates) {
    const version = tryRead(file)
    if (version !== '') return version
  }
  return ''
}
