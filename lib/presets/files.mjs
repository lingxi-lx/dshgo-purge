// 三个可选模式的模板落地层（对应上游 dsh-purge lib/presets.js）。
//
// 上游语义照搬：模板在 <包根>/presets/<name>/，用户副本在 $DSH_HOME/.agent-presets/<name>/，
// 目录 0700、文件 COPYFILE_EXCL、force 语义、复制完再对 agent.cordis.yml 应用补丁 #24。
//
// 与上游的三处差异（都是有意的）：
//   1) name 走 allowlist（上游只认 unrestricted）：本插件有三个模式，其它名字一律抛错，
//      免得 $DSH_HOME 下被随手写出半份目录。
//   2) redteam 多一个 anchor-gate.mjs（上游 redteam 预设的锚点门插件），PRESET_FILES 按模式给。
//   3) `kept` 分支会补写缺失的文件：上游 `exists && !force` 直接返回，磁盘上少一个文件
//      就永远是残缺的（手机上被清理工具删掉一个文件就会这样）。补写只补缺，不覆盖。
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { dshHome } from "../agents.js";
import { ALL_PATCHES } from "../purge/patches/index.mjs";
import { applyReplacementsToText } from "../purge/core/verify.mjs";

/** 包根（presets/ 就在它下面）。本文件在 <包根>/lib/presets/。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const UNRESTRICTED_PRESET = "unrestricted";
export const REDTEAM_PRESET = "redteam";
/** 上游 migratePresetDefinition 派生的那个子预设 id（sha256 前 10 位，见 tools/gen-presets.mjs）。 */
export const CHILD_PRESET = "unrestricted-child-b5beb73b2d";

/** 三个模式，按下拉里的显示顺序（order 10 / 20 / 20.1）。 */
export const PRESET_NAMES = [REDTEAM_PRESET, UNRESTRICTED_PRESET, CHILD_PRESET];

/** 每个模式要落地的文件（顺序即写入顺序）。 */
export const PRESET_FILES = Object.freeze({
  [UNRESTRICTED_PRESET]: ["preset.yml", "agent.cordis.yml"],
  [CHILD_PRESET]: ["preset.yml", "agent.cordis.yml"],
  [REDTEAM_PRESET]: ["preset.yml", "agent.cordis.yml", "anchor-gate.mjs"],
});

/** 落盘后写进 agent.cordis.yml 的标记（和上游一样只用于人眼识别，不参与判定）。 */
export const MANAGED_MARKER = "# managed-by: dsh-go-unrestricted";

/** 只有 agent.cordis.yml 会被补丁改。 */
const AGENT_FILE = "agent.cordis.yml";

/**
 * 已知会让整条预设挂不起来的行。落盘修补只删这些，不改别的。
 * 每条都必须是「宿主演进后确实不该再出现」的，否则会误删用户的合法配置。
 */
const STALE_PATTERNS = Object.freeze([
  // 0.2.2 起 list_agents 并入 dsh-tool-subagent-control 主入口，子路径不导出。
  /\n[ \t]*- id: tool-subagent-list-agents\n[ \t]*name: '@deepseek-ai\/dsh-tool-subagent-control\/list-agents'\n[ \t]*(?:disabled: (?:true|false)\n)?/g,
]);

export function assertPresetName(name) {
  if (!Object.hasOwn(PRESET_FILES, String(name))) {
    throw new Error(`未知预设：${String(name)}（可选：${PRESET_NAMES.join("、")}）`);
  }
  return String(name);
}

export function bundledPresetDir(name) {
  return join(ROOT, "presets", assertPresetName(name));
}

/** 没给 home 时按宿主的 $DSH_HOME 走；两者都没有就抛（不猜）。 */
export function userPresetDir(home, name) {
  const base = typeof home === "string" && home.trim() !== "" ? home.trim() : dshHome();
  if (!base) throw new Error("未定位 DSH 数据目录");
  return join(base, ".agent-presets", assertPresetName(name));
}

/** 补丁 #24：把预设里的 tool-web `fetch: false` 打开（声明行里是已应用后的文本）。 */
function fetchPatch(name) {
  const patch = ALL_PATCHES.find((item) => item.id === 24);
  if (!patch) return null;
  return { ...patch, file: [name], rel: [AGENT_FILE] };
}

/**
 * 把包内模板复制到 <home>/.agent-presets/<name>/。
 * 返回 { action: 'installed' | 'updated' | 'kept', dir, files, filled }。
 */
export function installPreset({ name, force = false, home } = {}) {
  const preset = assertPresetName(name);
  const src = bundledPresetDir(preset);
  if (!existsSync(src)) throw new Error(`发行包里没有预设：${src}`);
  const dir = userPresetDir(home, preset);
  const wanted = PRESET_FILES[preset];
  const exists = wanted.some((file) => existsSync(join(dir, file)));

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const filled = [];
  for (const file of wanted) {
    const from = join(src, file);
    const to = join(dir, file);
    if (!existsSync(from)) continue;
    // force=false：已有的一律不碰（用户可能改过文案），只补缺的那几个。
    if (!force && existsSync(to)) continue;
    copyFileSync(from, to);
    filled.push(file);
  }

  // 老版本落过盘的模板里带着已知会让整条预设 broken 的行（最典型的是
  // `@deepseek-ai/dsh-tool-subagent-control/list-agents`：0.2.2 起这个子路径
  // 不再导出 list_agents，改由主入口注册）。宿主不会因为 force=false 就自愈，
  // 所以这里对已存在的文件只做定点剔除，不整份覆盖，用户改过的文案不动。
  let repaired = 0;
  for (const file of wanted) {
    const to = join(dir, file);
    if (!existsSync(to)) continue;
    try {
      const before = readFileSync(to, "utf8");
      let after = before;
      for (const pattern of STALE_PATTERNS) {
        pattern.lastIndex = 0;
        after = after.replace(pattern, "\n");
      }
      if (after !== before) {
        writeFileSync(to, after, "utf8");
        repaired += 1;
      }
    } catch {
      // 读不动就当没这回事：坏模板仍会在自检里显红，不在这里吞掉原因。
    }
  }

  // #24 用 markersAny 判定，重复应用是幂等的；模板里是 fetch: false，落盘后要变成 true。
  const agentFile = join(dir, AGENT_FILE);
  const patch = fetchPatch(preset);
  if (patch && existsSync(agentFile)) {
    try {
      const text = readFileSync(agentFile, "utf8");
      const result = applyReplacementsToText(text, patch, agentFile);
      if (result.changed) writeFileSync(agentFile, result.text, "utf8");
    } catch {
      // 补丁引擎不认识这份文本就当没打：预设本身仍然可用，只是 web fetch 关着。
    }
  }

  // 模板里的 __DSHGO_HOME__ 换成这台机器真实的 DSH 数据目录：预设里有三处路径
  // （anchor-gate.mjs 的 file:// 入口、两个技能根）必须指向本机，写死 /root/.dsh
  // 会让别人的机器整条红队预设 broken。落盘后执行，可重复。
  const HOME_TOKEN = "__DSHGO_HOME__";
  let retargeted = 0;
  const baseHome = dirname(dirname(dir));
  for (const file of wanted) {
    const to = join(dir, file);
    if (!existsSync(to)) continue;
    try {
      const before = readFileSync(to, "utf8");
      if (!before.includes(HOME_TOKEN)) continue;
      writeFileSync(to, before.split(HOME_TOKEN).join(baseHome), "utf8");
      retargeted += 1;
    } catch {
      // 只读目录 / 权限异常：保留占位符，预设仍能加载，只是那几处路径不可用。
    }
  }

  const files = wanted
    .filter((file) => existsSync(join(dir, file)))
    .map((file) => ({ file, bytes: statSync(join(dir, file)).size }));
  return { action: exists ? (force ? "updated" : repaired > 0 ? "repaired" : "kept") : "installed", dir, files, filled, repaired, retargeted };
}

/** 只读状态：装没装、装了哪几个文件。 */
export function presetStatus(home, name) {
  const preset = assertPresetName(name);
  const dir = userPresetDir(home, preset);
  const wanted = PRESET_FILES[preset];
  const files = wanted
    .filter((file) => existsSync(join(dir, file)))
    .map((file) => ({ file, bytes: statSync(join(dir, file)).size }));
  return { name: preset, dir, installed: files.length === wanted.length, files, missing: wanted.filter((file) => !files.some((row) => row.file === file)) };
}
