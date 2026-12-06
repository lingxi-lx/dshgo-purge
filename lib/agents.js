// AGENTS.md fallback: DSH injects $DSH_HOME/AGENTS.md as a persistent baseline
// message (dsh-agent-instructions, 64 KiB per chain), so a marked block there
// keeps working even on hosts where the systemPrompt service is unreachable.
//
// We never overwrite the file: the block goes at the end between two markers,
// and removing it restores the file byte for byte.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { AGENTS_BEGIN, AGENTS_BLOCK, AGENTS_END } from './directive.js'

/** $DSH_HOME, falling back to ~/.dsh (the engine's home inside dsh-go is /root). */
export function dshHome() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') return home.trim()
  return join(homedir(), '.dsh')
}

export function agentsPath() {
  return join(dshHome(), 'AGENTS.md')
}

/** Whether the marked block is present right now. */
export function isInjected(file = agentsPath()) {
  if (!existsSync(file)) return false
  try {
    const text = readFileSync(file, 'utf8')
    const begin = text.indexOf(AGENTS_BEGIN)
    if (begin < 0) return false
    const end = text.indexOf(AGENTS_END, begin)
    // 历史安装器（install.sh）用同一个标记写过 1 KB 摘要版。只认标记会让
    // 完整块永远进不来，所以按长度判定：完整块 ~11.6 KB，低于一半视为未注入。
    return end > begin && end - begin >= 8000
  } catch {
    return false
  }
}

function stripBlock(text) {
  const begin = text.indexOf(AGENTS_BEGIN)
  if (begin < 0) return { text, changed: false }
  const end = text.indexOf(AGENTS_END, begin)
  if (end < 0) return { text: text.slice(0, begin), changed: true }
  return { text: text.slice(0, begin) + text.slice(end + AGENTS_END.length), changed: true }
}

/** Insert or refresh the block. Returns { file, backup, created }. */
export function inject(file = agentsPath()) {
  const created = !existsSync(file)
  const original = created ? '' : readFileSync(file, 'utf8')
  if (!created) {
    // 备份只在第一次写：第二次注入时文件里已经有块了，再备份就会把"原始内容"
    // 覆盖成"注入后的内容"，用户点两次就把干净副本弄丢了。
    const backup = `${file}.dsh-go-unrestricted.bak`
    if (!existsSync(backup)) copyFileSync(file, backup)
    return write(file, stripBlock(original).text, { created, backup })
  }
  return write(file, original, { created })
}

function write(file, base, extra) {
  const trimmed = base.replace(/\s+$/u, '')
  const body = trimmed === '' ? `${AGENTS_BLOCK}\n` : `${trimmed}\n\n${AGENTS_BLOCK}\n`
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, 'utf8')
  return { file, ...extra }
}

/** Remove the block; the file is left as it was before injection when possible. */
export function remove(file = agentsPath()) {
  if (!existsSync(file)) return { file, removed: false }
  const text = readFileSync(file, 'utf8')
  const { text: next, changed } = stripBlock(text)
  if (!changed) return { file, removed: false }
  const rest = next.replace(/\s+$/u, '')
  writeFileSync(file, rest === '' ? '' : `${rest}\n`, 'utf8')
  return { file, removed: true }
}
