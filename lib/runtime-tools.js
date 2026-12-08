// 运行时工具的落地（runtime tools sync）。
//
// 为什么需要它：cordis.patch.yml 里 mcp-rea / mcp-craft 两个 stdio 代理的路径写的是
// `$DSH_HOME/dsh-go/plugins/dsh-go-unrestricted/tools/*-mcp-proxy.mjs` —— 那是手机版的
// 既有约定（安卓侧安装器把 tools/ 铺到那儿）。桌面版的包却装在
// `profiles/<profile>/node_modules/dsh-unrestricted-desktop`，那个路径下一个代理文件都没有，
// 于是 dsh-mcp-client spawn 一个不存在的脚本，`failOnStartupError: false` 又把失败吞掉，
// 用户看到的现象就是「REA / Craft 工具一个都没有，日志里也没有痕迹」。
//
// 两种解法：改 patch 指向包内绝对路径（要猜 profile 名），或把包内 tools 铺到 patch 已经在找的位置。
// 选后者：patch 与手机版保持同一份路径，桌面版只在启动时把文件铺过去，两边不会分叉。
//
// 幂等、失败静默 —— 工具落地失败绝不允许影响引擎与面板启动。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { dshHome } from './agents.js'

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC_DIR = join(PKG_ROOT, 'tools')

/** 与 cordis.patch.yml 里 args 的表达式逐字对应（改一处必须改另一处）。 */
const DEST_REL = join('dsh-go', 'plugins', 'dsh-go-unrestricted', 'tools')

/** 需要铺到 DSH 数据目录的代理文件清单。 */
export const RUNTIME_TOOLS = ['rea-mcp-proxy.mjs', 'craft-mcp-proxy.mjs']

/** 代理的目标目录。 */
export function runtimeToolsDir(home = dshHome()) {
  return join(home, DEST_REL)
}

/**
 * 把包内 tools/*-mcp-proxy.mjs 铺到 `$DSH_HOME/dsh-go/plugins/dsh-go-unrestricted/tools/`。
 *
 * 覆盖策略：目标目录是插件自己生成的代理副本，不是用户内容，所以内容不一致就覆盖 ——
 * 否则「patch 升级了、代理还是旧的」会让工具行为与文档对不上，且没人能发现。
 *
 * @param {{home?:string}} [options]
 * @returns {{ok:boolean, dest:string, copied:string[], unchanged:string[], missing:string[], error?:string}}
 */
export function syncRuntimeTools(options = {}) {
  const home = options.home || dshHome()
  const dest = runtimeToolsDir(home)
  const result = { ok: false, dest, copied: [], unchanged: [], missing: [] }
  try {
    mkdirSync(dest, { recursive: true })
    for (const name of RUNTIME_TOOLS) {
      let body
      try {
        body = readFileSync(join(SRC_DIR, name))
      } catch {
        // 包里没带这个代理（例如精简安装），跳过而不是报错。
        result.missing.push(name)
        continue
      }
      const target = join(dest, name)
      let same = false
      try {
        same = readFileSync(target).equals(body)
      } catch {
        same = false
      }
      if (same) {
        result.unchanged.push(name)
        continue
      }
      writeFileSync(target, body)
      result.copied.push(name)
    }
    result.ok = true
  } catch (err) {
    result.error = String(err?.message ?? err)
  }
  return result
}