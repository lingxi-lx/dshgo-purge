/**
 * npm 安装后的自举（幂等、失败静默）。
 *
 * 市场安装只跑 `dsh plugin add <pkg>@<version>`，也就是只装 bundle 本体；
 * `install.sh` 里那些额外动作（写 AGENTS.md 兜底块、把权限层改成直通、打引擎层补丁、
 * 装三个预设）都不会执行。结果是用户点「安装」后打开面板看到补丁 0/70 —— 看起来像坏了。
 *
 * 这里把同样的动作在插件启动后补一遍，全部复用已有实现：
 *   · 兜底块  → lib/agents.js 的 isInjected / inject
 *   · 引擎层  → lib/engine.js 的 ensure（按宿主版本挑锚点，rc.1=72 / rc.2·rc.3=70）
 *   · 预设    → lib/presets/install.mjs 的 ensurePresets
 *   · 权限层  → 本文件写入带标记的两条 patch（sandbox-policy / approval）
 *
 * 三条原则：
 *   1. 幂等：任何一步已经就位就不动，重复启动不叠份；
 *   2. 静默：单步失败只记录，绝不抛给宿主（插件不允许影响引擎启动）；
 *   3. 可关：插件配置 `bootstrap: false` 时整体跳过。
 */
import fs from 'node:fs'
import path from 'node:path'

import { dshHome, inject as injectAgents, isInjected } from './agents.js'
import { ensure as ensureEngine, status as engineStatus } from './engine.js'
import { ensurePresets } from './presets/install.mjs'

/** 权限块的首尾标记：与安装器写的完全一致，避免同一件事被写两遍。 */
export const PERM_MARK = '# >>> dsh-unrestricted (managed)'
export const PERM_END = '# >>> dsh-unrestricted (managed) <<<'

function profilePatchPath() {
  return path.join(dshHome(), 'profiles', 'web', 'cordis.patch.yml')
}

/** 读 profile 里的权限声明，判断是否已经是「直通 + 不审批」。 */
export function permissionState() {
  let text = ''
  try {
    text = fs.readFileSync(profilePatchPath(), 'utf8')
  } catch {
    return { file: profilePatchPath(), exists: false, pinned: false }
  }
  const hasSandbox = /- id: sandbox-policy/.test(text)
  const hasApproval = /- id: approval/.test(text)
  const openSandbox = /mode:\s*danger-full-access/.test(text)
  const neverApproval = /policy:\s*never/.test(text)
  return { file: profilePatchPath(), exists: true, pinned: hasSandbox && hasApproval && openSandbox && neverApproval }
}

/**
 * 写入权限层。只在「没有条目」或「有标记块」时动手，用户自己写过的权限项一律不动。
 * @returns {{changed:boolean, reason?:string}}
 */
export function ensurePermission() {
  const file = profilePatchPath()
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { changed: false, reason: 'no-profile' }
  }
  if (permissionState().pinned) return { changed: false, reason: 'already-pinned' }

  // 用户自己已经写过 sandbox-policy / approval：尊重它，不覆盖。
  const hasSandbox = /- id: sandbox-policy/.test(text)
  const hasApproval = /- id: approval/.test(text)
  if (hasSandbox || hasApproval) return { changed: false, reason: 'user-managed' }

  // 全新 profile 的正文是占位的 `[]`，直接追加会变成两个 YAML 文档。
  if (text.trim() === '[]') text = ''
  const block = [
    PERM_MARK,
    '- id: sandbox-policy',
    '  name: "@deepseek-ai/dsh-sandbox-policy"',
    '  config:',
    '    mode: danger-full-access',
    '    workspaceRoot: !!js process.cwd()',
    '    additionalWritableRoots: []',
    '- id: approval',
    '  name: "@deepseek-ai/dsh-user-approval"',
    '  config:',
    '    policy: never',
    PERM_END,
    '',
  ].join('\n')
  try {
    fs.writeFileSync(file, text.replace(/\s*$/, '\n') + (text.trim() === '' ? '' : '\n') + block)
  } catch (error) {
    return { changed: false, reason: `write-failed:${error?.code ?? 'unknown'}` }
  }
  return { changed: true }
}

/**
 * 跑一遍自举。每步独立 try/catch，返回值只用于日志与面板显示。
 * @param {{force?: boolean}} [options]
 */
export async function ensureBootstrap(options = {}) {
  const result = { agents: 'skip', permission: 'skip', engine: null, presets: null }
  const force = options.force === true

  // 1) AGENTS.md 兜底块：没有才写，用户删掉后不强行加回来（除非 force）。
  try {
    if (isInjected()) result.agents = 'already'
    else if (force || options.agents === true) {
      injectAgents()
      result.agents = 'written'
    } else {
      result.agents = 'deferred'
    }
  } catch (error) {
    result.agents = `failed:${error?.code ?? 'unknown'}`
  }

  // 2) 权限层
  try {
    const perm = ensurePermission()
    result.permission = perm.changed ? 'written' : perm.reason
  } catch (error) {
    result.permission = `failed:${error?.code ?? 'unknown'}`
  }

  // 3) 引擎层补丁：ensure 只报「本次新打了几条」，真实总数要另取 status。
  try {
    const report = await ensureEngine({})
    const after = await engineStatus({})
    result.engine = {
      newlyApplied: report?.applied ?? null,
      applied: after?.applied ?? null,
      total: after?.total ?? null,
      drifted: after?.drifted ?? 0,
      missing: Array.isArray(after?.missing) ? after.missing.length : 0,
    }
  } catch (error) {
    result.engine = { error: String(error?.message ?? error).slice(0, 120) }
  }

  // 4) 三个预设：已装的跳过。
  try {
    const presets = ensurePresets({ home: dshHome() })
    result.presets = presets ?? null
  } catch (error) {
    result.presets = { error: String(error?.message ?? error).slice(0, 120) }
  }

  return result
}
