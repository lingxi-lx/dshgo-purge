// dsh-go 版权限自检：只读 profile 的 cordis.patch.yml，判断「界面层最后一道门」是否也开着。
// 语义对齐 dsh-purge 的 lib/permission-state.js，但不依赖 yaml 包（手机端插件目录没有
// node_modules，解析器不可用；这里只看结构化的缩进块，读不出来就报 unknown 而不是猜通过）。
import fs from "node:fs";
import path from "node:path";

const PRESET_KEYS = ["sandbox", "approval"];

function indentOf(line) {
  const m = /^(\s*)/.exec(line);
  return m ? m[1].length : 0;
}

function blockAround(lines, index) {
  // 从命中行向上找同一个 patch 条目的起点（缩进更小的 `- ` 或文件头），向下找到同缩进的下一条。
  const own = indentOf(lines[index]);
  let start = index;
  while (start > 0) {
    const prev = lines[start - 1];
    if (prev.trim() === "") { start -= 1; continue; }
    const ind = indentOf(prev);
    if (ind < own && /^\s*(-|\w)/.test(prev)) { start -= 1; break; }
    start -= 1;
  }
  let end = index;
  while (end + 1 < lines.length) {
    const next = lines[end + 1];
    end += 1;
    if (next.trim() === "") continue;
    if (indentOf(next) < own && /^\s*-/.test(next)) { end -= 1; break; }
  }
  return lines.slice(start, end + 1);
}

/** 只做文本结构判定：任何不确定都当未配置，绝不把「读不懂」当成通过。 */
export function readPermissionConfig(text) {
  const source = String(text ?? "").replace(/\r\n/g, "\n");
  if (!source.trim()) return { pinned: false, config: {}, parsed: "empty" };
  const lines = source.split("\n");
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/@deepseek-ai\/dsh-permission-presets/.test(line)) hits.push(i);
    else if (/^\s*(-\s*)?id:\s*['"]?permission(-presets)?['"]?\s*$/.test(line)) hits.push(i);
  }

  // 直配方式（不走 permission-presets 服务）：profile 里直接写
  //   - id: sandbox-policy / config: { mode: danger-full-access }
  //   - id: approval      / config: { policy: never }
  // 这是手机端 profiles/web 的实际写法；只认 presets 块会把「已经明确固定」读成 unknown。
  const direct = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const idMatch = /^\s*(-\s*)?id:\s*['"]?(sandbox-policy|approval)['"]?\s*$/.exec(line);
    if (!idMatch) continue;
    const which = idMatch[2];
    const block = blockAround(lines, i);
    const key = which === "sandbox-policy" ? "mode" : "policy";
    for (const row of block) {
      const kv = new RegExp(`^${key}:\\s*(.+?)\\s*$`).exec(row.trim());
      if (!kv) continue;
      const value = kv[1].replace(/^['"]|['"]$/g, "");
      if (/^[a-z][a-z-]*$/.test(value)) direct[which === "sandbox-policy" ? "sandbox" : "approval"] = value;
      break;
    }
  }

  if (hits.length === 0) {
    return Object.keys(direct).length
      ? { pinned: !!(direct.sandbox && direct.approval), config: { direct }, parsed: "direct" }
      : { pinned: false, config: {}, parsed: "no-entry" };
  }

  const config = {};
  for (const hit of hits) {
    const block = blockAround(lines, hit);
    let currentPreset = "";
    let current = null;
    for (const line of block) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const presetHead = /^([a-z][a-z0-9-]*):\s*$/.exec(trimmed);
      if (presetHead && indentOf(line) >= 6) { currentPreset = presetHead[1]; current = {}; config.presets = { ...config.presets }; continue; }
      const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.+?)\s*$/.exec(trimmed);
      if (!kv) continue;
      const [, key, raw] = kv;
      const value = raw.replace(/^['"]|['"]$/g, "");
      if (key === "defaultPreset") { config.defaultPreset = value; current = null; continue; }
      if (currentPreset && PRESET_KEYS.includes(key) && current) {
        current[key] = value;
        config.presets[currentPreset] = { ...config.presets?.[currentPreset], [key]: value };
      }
    }
  }
  if (Object.keys(direct).length) config.direct = direct;
  const pinned = (typeof config.defaultPreset === "string" && /^[a-z][a-z-]*$/.test(config.defaultPreset))
    || !!(direct.sandbox && direct.approval);
  return { pinned, config, parsed: "ok" };
}

const full = (value) => value.sandbox === "danger-full-access" && value.approval === "never";

/** 运行时默认（插件里能拿到服务就用它，CLI 拿不到就只看文件）。 */
export function livePermissionState(ctx) {
  if (!ctx) return null;
  try {
    const service = ctx.get?.("permissionPresets");
    if (service) {
      const preset = service.defaultPreset;
      return { preset, ...service.resolve(preset), source: "runtime:permissionPresets" };
    }
    const sandbox = ctx.get?.("shell")?.sandboxMode;
    const approval = ctx.get?.("approval")?.config?.policy;
    if (sandbox && approval) return { sandbox, approval, source: "runtime:defaults" };
  } catch {
    return null;
  }
  return null;
}

export function permissionState(text, ctx) {
  let parsed = { pinned: false, config: {} };
  let parseError = "";
  try { parsed = readPermissionConfig(text); }
  catch (error) { parseError = String(error?.message ?? error); }
  const pinned = parsed?.pinned ?? false;
  let observed = null;
  let runtimeError = "";
  try { observed = livePermissionState(ctx); }
  catch (error) { runtimeError = String(error?.message ?? error); }
  const config = parsed?.config || {};
  const preset = config.defaultPreset;
  if (pinned && observed?.source === "runtime:defaults") observed = null;
  const staticSpec = typeof preset === "string" && !String(preset).startsWith("!!") ? config.presets?.[preset] : null;
  const literal = (value) => typeof value === "string" && /^[a-z][a-z-]*$/.test(value);
  if (!observed && !runtimeError && literal(preset) && literal(staticSpec?.sandbox) && literal(staticSpec?.approval)) {
    observed = { preset, sandbox: staticSpec.sandbox, approval: staticSpec.approval, source: "profile-file" };
  }
  // 直配（profile 里直接写 sandbox-policy.mode / approval.policy）：同样是显式固定。
  if (!observed && !runtimeError && literal(config.direct?.sandbox) && literal(config.direct?.approval)) {
    observed = { preset: "(直配)", sandbox: config.direct.sandbox, approval: config.direct.approval, source: "profile-file" };
  }
  const known = literal(observed?.sandbox) && literal(observed?.approval);
  const state = !known ? "unknown" : !full(observed) ? "broken" : pinned ? "ok" : "inferred";
  return {
    preset: observed?.preset || (pinned ? String(preset) : "(未显式设置)"),
    sandbox: known ? observed.sandbox : "?",
    approval: known ? observed.approval : "?",
    source: observed?.source || "unobserved",
    scope: "profile-default", pinned, state, ok: state === "ok",
    error: [parseError, runtimeError].filter(Boolean).join("；"),
    note: state === "unknown" ? "未确认实际权限；未显式配置不等于未生效。请在运行中的面板重测，不自动修改权限。"
      : state === "inferred" ? "宿主当前推导为完全访问 / never；未显式固定，环境或设置变化可能改变结果。"
      : state === "broken" ? "已观察到的默认权限不是完全访问 / never；若是有意设置，无需调整。"
      : observed.source === "profile-file" ? "profile 文件明确配置完全访问 / never；尚未核对运行中实例。"
      : "运行中实例的默认权限为完全访问 / never，且 profile 有显式选择。",
  };
}

/**
 * 列出所有 profile 的 patch 文件，当前 profile 排最前。
 * 多 profile 时 readdirSync 顺序不保证，只取第一个会随机读到没配权限的那个，
 * 面板于是时而 ok 时而 unknown——这是「1 层异常消不掉」的根因。
 */
export function allProfilePatchFiles(dshHome, options = {}) {
  const home = options.dshHome || dshHome || process.env.DSH_HOME || "";
  if (!home) return [];
  const name = options.profile || process.env.DSH_PROFILE || "";
  const out = [];
  const push = (f) => {
    if (f && fs.existsSync(f) && !out.includes(f)) out.push(f);
  };
  if (name) push(path.join(home, "profiles", name, "cordis.patch.yml"));
  // 常见宿主 profile 优先，其余按目录名排序，保证结果稳定可复现。
  const preferred = ["web", "desktop", "headless"];
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(home, "profiles"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => {
        const ia = preferred.indexOf(a);
        const ib = preferred.indexOf(b);
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        return a.localeCompare(b);
      });
  } catch {
    /* 没有 profiles 目录 */
  }
  for (const d of dirs) push(path.join(home, "profiles", d, "cordis.patch.yml"));
  return out;
}

export function findProfilePatchFile(dshHome, options = {}) {
  const home = options.dshHome || dshHome || process.env.DSH_HOME || "";
  if (!home) return "";
  const name = options.profile || process.env.DSH_PROFILE || "";
  const candidates = [];
  if (name) candidates.push(path.join(home, "profiles", name, "cordis.patch.yml"));
  try {
    const dir = path.join(home, "profiles");
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      candidates.push(path.join(dir, entry.name, "cordis.patch.yml"));
    }
  } catch {
    // 没有 profiles 目录：下面返回空串，上层按「读不到 profile」处理。
  }
  return candidates.find((file) => fs.existsSync(file)) || "";
}
