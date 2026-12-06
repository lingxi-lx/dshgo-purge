// 把三个模式的模板一次性落到 $DSH_HOME/.agent-presets/ —— 插件加载时调用。
//
// 为什么要落盘：模式下拉里的三条声明来自 cordis.patch.yml（内联 plugins），这一步与落盘无关；
// 落盘是给补丁 #24（tool-web fetch）与 #76（persona 去身份残留）用的，也给
// lib/preset-diagnostic.mjs 读那份文件判断 #76 要不要跑。所以：
//   · 任何一步失败都不抛，只记进返回值的 failed 里 —— 预设注册是声明式的，磁盘副本坏了
//     也不该把整个插件拖死（手机端 DSH_HOME 只读、磁盘满、权限怪都会踩）。
import { installPreset, PRESET_NAMES, presetStatus, userPresetDir } from "./files.mjs";

/**
 * @returns {{ok:boolean, home:string, presets:Array<{name:string, action:string, dir:string, files:string[], error?:string}>, installed:string[], kept:string[], updated:string[], failed:string[]}}
 */
export function ensurePresets({ home, force = false } = {}) {
  const presets = [];
  for (const name of PRESET_NAMES) {
    try {
      const result = installPreset({ name, force, home });
      presets.push({ name, action: result.action, dir: result.dir, files: result.files.map((row) => row.file) });
    } catch (error) {
      presets.push({ name, action: "failed", dir: "", files: [], error: error instanceof Error ? error.message : String(error) });
    }
  }
  const pick = (action) => presets.filter((row) => row.action === action).map((row) => row.name);
  let base = "";
  try {
    base = userPresetDir(home, PRESET_NAMES[0]).replace(/[\\/]\.agent-presets[\\/][^\\/]+$/, "");
  } catch {
    // 定位不到数据目录：presets[].error 里已经有原因了。
  }
  return {
    ok: presets.every((row) => row.action !== "failed"),
    home: base,
    presets,
    installed: pick("installed"),
    kept: pick("kept"),
    updated: [...pick("updated"), ...pick("repaired")],
    failed: pick("failed"),
  };
}

/** Git Bash 风格的一行汇总，给 selfcheck / CLI 用。 */
export function ensurePresetsLine(report) {
  if (!report) return "";
  const parts = [];
  for (const row of report.presets) {
    parts.push(row.action === "failed" ? `${row.name}: 失败（${row.error}）` : `${row.name}: ${row.action}`);
  }
  return `预设模板 ${report.ok ? "OK" : "部分失败"} — ${parts.join("，")}`;
}

/** 只读汇总，不写盘。 */
export function presetsStatus(home) {
  return PRESET_NAMES.map((name) => presetStatus(home, name));
}
