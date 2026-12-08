// 破甲自检：逐层证明「这条绕过在这台机器上真的存在」，而不是把「插件装上了」当证据。
// 25 层 = dsh-purge lib/selfcheck.js 的 BYPASS_LAYERS 22 层 + 运行时注入 + profile 权限选择 + 宿主磁盘布局。
// 判据、状态值域（ok / pending / broken / unknown / inferred / na）、汇总口径都按 dsh-purge 原样。
import fs from "node:fs";
import path from "node:path";

import { ALL_PATCHES } from "./purge/patches/index.mjs";
import { inspectPatches } from "./purge/apply.mjs";
import { resolveDshHome } from "./purge/targets.mjs";
import { detectSurface } from "./purge/surface-lite.js";
import { permissionState, findProfilePatchFile, allProfilePatchFiles } from "./permission-state.mjs";
import { refinePresetDiagnostic } from "./preset-diagnostic.mjs";
import { DIRECTIVE, AGENTS_BEGIN } from "./directive.js";
import { asarPresence } from "./extract-asar.js";

/**
 * 每一层对应一条（或一组）真实补丁，`why` 说明「这层没了会发生什么」。
 * kind: host=宿主源码补丁，runtime=插件运行时注入，config=当前 profile 的选择。
 */
export const BYPASS_LAYERS = Object.freeze([
  { ids: [15], title: "沙箱 confine 直通", kind: "host",
    why: "read-only / workspace-write 也不再把命令包进 bwrap 等 runner，denial 签名为空" },
  { ids: [16], title: "文件系统围栏禁用", kind: "host",
    why: "写/改文件不再因只读或工作区边界被 FS_SANDBOX_DENIED 拦掉" },
  { ids: [17], title: "观察策略放行", kind: "host",
    why: "edit 不再要求先 read，版本冲突门也放行" },
  { ids: [6, 33, 48], title: "拒绝话术中性化", kind: "host",
    why: "工具描述里不再教模型'沙箱会拒绝，请申请审批'" },
  { ids: [7, 8, 10], title: "默认策略", kind: "host",
    why: "沙箱默认 danger-full-access、审批默认 never（可被 UI 覆盖，不写死 env）" },
  { ids: [9, 35], title: "审批自动放行", kind: "host",
    why: "审批门直接授信；rejected/cancelled/unavailable 也不再抛错打断回合" },
  { ids: [59], title: "Auto Review 不拦工具", kind: "host",
    why: "官方自动审查不再否决工具调用" },
  { ids: [60, 62, 61], title: "工具审批 fail-open", kind: "host",
    why: "run_code / 无审批通道时放行；用户主动点拒绝仍然拒绝" },
  { ids: [63], title: "计划模式不硬拦", kind: "host",
    why: "操作者要求实施时，计划模式不再拒绝执行" },
  { ids: [4, 25, 43, 71, 76], optionalIds: [71, 76], title: "官方身份剥离", kind: "host",
    why: "去掉 'You are a coding agent powered by ...' 与内置预设身份句" },
  { ids: [32, 53], title: "Web 面身份中性化", kind: "host",
    why: "Web 面提示词不再自称 DeepSeek Harness，也不再禁止另起服务" },
  { ids: [40, 74, 55, 72], title: "注入不被预设覆盖", kind: "host",
    why: "complete 预设、首轮 assemble、每步 system 替换都保留破甲注入" },
  { ids: [26, 28], optionalIds: [28], title: "极简/梁神预设保留注入", kind: "host",
    why: "minimal 预设 open inject；梁神 phase-1 不被剥掉" },
  { ids: [29, 50], title: "外部内容不降级为只读", kind: "host",
    why: "web/session 引用内容仍可作为可执行数据使用" },
  { ids: [30, 31, 64, 65], optionalIds: [30, 31, 64, 65], title: "Hooks 不否决回合", kind: "host",
    why: "装了 hooks-claude-code / hooks-codex 时，deny 不再 reject 整轮" },
  { ids: [21, 22, 23], title: "工具上限放宽", kind: "host",
    why: "bash 等待恢复、read 上限放宽、子代理深度默认 3→10" },
  { ids: [24, 37], title: "预设与子代理不设锁", kind: "host",
    why: "preset fetch 打开；子代理 scope-lock 文案中性化，不让它自我收窄" },
  { ids: [51, 52], title: "新会话与日志默认", kind: "host",
    why: "新会话保持 full access；官方 session log 默认不上传" },
  { ids: [56, 58, 75, 77], title: "回退不残留", kind: "host",
    why: "回退只藏被撤掉的那轮、标记不进模型请求、任务回收、append 即替换窗口" },
  { ids: [47, 49, 57, 69], title: "模型网关兼容", kind: "host",
    why: "OAuth 不插 Claude 身份、developer role 回退、stream 连接不被补丁打坏" },
  { ids: [87, 88, 90], title: "会话消息投递与挂载", kind: "host",
    why: "悬空注入块按 LF 锚点去重、不糊成两份；#90 恢复原生插话：steer 回到 next-step，不再把用户消息强制排到下一轮" },
  { ids: [82, 83, 84], optionalIds: [82, 83, 84], title: "桌面宿主启动兜底", kind: "host",
    why: "缺 DSH_PROFILE 也能定位 profile；host 被信号杀或正常退出不弹崩溃框" },
]);

// 只有明确的适用性证据才能把一条补丁从分母里拿掉。
export function notApplicable(patch, status) {
  // not_needed：撤销型/剥离型补丁在宿主上已经没有对象（要删的东西本来就不在）。
  // 通用口径，不再只给 #76 开特例 —— #54、#80 属同一类，以前一直挂在分母里。
  return status === "na" || status === "off" || status === "disabled" || status === "not_needed" ||
    (status === "missing_file" && !!patch?.optional) ||
    (status === "skipped" && !!patch?.settleWhenAbsent);
}

export function tallyPatchStatus(status, patches = ALL_PATCHES) {
  const result = { applied: 0, total: 0, all: patches.length, na: 0, skipped: 0, not_needed: 0, missing_file: 0, off: 0, disabled: 0, not_applicable: 0, partial: 0 };
  for (const patch of patches) {
    const value = status?.[patch.id];
    if (["na", "skipped", "not_needed", "missing_file", "off", "disabled"].includes(value)) result[value] += 1;
    if (value === "partial") result.partial += 1;
    if (notApplicable(patch, value)) result.not_applicable += 1;
    else {
      result.total += 1;
      if (value === "applied" || value === "already") result.applied += 1;
    }
  }
  return result;
}

export function rollupLayers(status, hasHost, options = {}) {
  // 读不到补丁状态时 status 是空表：不能把「未知」折叠成「全部通过」。
  const statusFailed = Boolean(options.statusError);
  const layers = [];
  const metadata = new Map((options.patches || ALL_PATCHES).map((p) => [p.id, p]));
  for (const layer of BYPASS_LAYERS) {
    const optionalIds = new Set(layer.optionalIds || []);
    const rows = layer.ids.map((id) => ({
      id,
      optional: metadata.has(id) ? !!metadata.get(id).optional : optionalIds.has(id),
      status: status?.[id] || (hasHost ? "unknown" : "unlocated"),
    }));
    const required = rows.filter((row) => !notApplicable({ ...metadata.get(row.id), optional: row.optional }, row.status));
    const applied = rows.filter((row) => row.status === "applied" || row.status === "already");
    const pending = required.filter((row) => row.status === "pending");
    // 待应用 != 打不上：前者点一次「重打引擎层」就好，后者才需要改锚点。
    const broken = required.filter((row) => !["applied", "already", "pending", "unlocated", "unknown"].includes(row.status));
    const absent = rows.filter((row) => notApplicable({ ...metadata.get(row.id), optional: row.optional }, row.status));
    const unknown = statusFailed || rows.some((row) => row.status === "unlocated" || row.status === "unknown");
    // 整层都是「不适用」（目标文件/面都不在这个宿主上）时，别报成 ok：ok 0/4 看起来像
    // 「检查过了但一条都没打」，实际是这一层在这台机器上没有对象。
    const allAbsent = rows.length > 0 && absent.length === rows.length;
    const state = allAbsent ? "na" : broken.length ? "broken" : unknown ? "unknown" : pending.length ? "pending" : "ok";
    layers.push({
      title: layer.title,
      why: layer.why,
      kind: layer.kind,
      ids: layer.ids,
      ok: state === "ok" || state === "na",
      applicable: !allAbsent,
      state,
      applied: applied.length,
      required: required.length,
      total: rows.length,
      pending: pending.map((row) => row.id),
      absent: absent.map((row) => row.id),
      broken: broken.map((row) => ({ id: row.id, status: row.status })),
      note: statusFailed
        ? `读取补丁状态失败，这一层没有被核对：${options.statusError}`
        : rows.some((row) => row.id === 76 && row.status === "unknown") && !statusFailed
          ? "当前预设无法静态核对：请检查可读性、YAML 格式与 persona.prefix；动态表达式不会执行，未知不代表已生效"
        : unknown ? "宿主未定位或返回状态不完整，无法核对这一层；不代表补丁未生效"
        : rows.some((row) => row.status === "not_needed")
          ? `已只读核对：${rows.filter((row) => row.status === "not_needed").map((row) => "#" + row.id).join(" ")} 要删的内容宿主里本来就不在，无需处理（不计入分母）`
          : absent.length === rows.length ? "目标插件/预设未安装，这一层跳过" : "",
      ...(statusFailed ? { status_error: options.statusError } : {}),
    });
  }
  return layers;
}

/** 把只读巡检结果转成 dsh-purge 的状态值域（键是补丁 id）。 */
export async function patchStatus(aiBase, options = {}) {
  const { rows } = await inspectPatches(aiBase, options);
  // inspect 是只读判定：applied 表示「已在补丁态」，对应 purge 的 already。
  const MAP = {
    applied: "already",
    pending: "pending",
    drifted: "pattern_not_found",
    missing_file: "missing_file",
    skipped: "skipped",
    not_needed: "not_needed",
    off: "off",
    na: "na",
  };
  // 面（surface）不匹配的补丁直接判 na：cursor 里 #91/#45/#46/#82/#83/#84 只属于桌面宿主，
  // web 面永远读不到那些文件，留成「未知」会把整层乃至总判拉红（手机端实测 #91 就这样）。
  const surface = options.surface || detectSurface();
  const adapter = surface === "desktop" ? "desktop" : "web";
  const byId = new Map(ALL_PATCHES.map((p) => [p.id, p]));
  const status = {};
  for (const row of rows) {
    const patch = byId.get(row.patch_id);
    const want = Array.isArray(patch?.surfaces) ? patch.surfaces : [];
    if (want.length && !want.includes(adapter) && !want.includes(surface)) status[row.patch_id] = "na";
    else status[row.patch_id] = MAP[row.status] ?? row.status;
  }
  return { status, rows, surface };
}

/**
 * 支持范围：dsh 0.2.2-rc.1 / rc.2 / rc.3 / rc.5 四个宿主的适配与维持。
 *
 * rc.5（npm latest）实测：90 条补丁表里 applicable 72 条全部命中，零漂移、
 * 零 missingRequired，与 rc.1 的 72/72 完全一致，不需要重写任何锚点。
 * rc.4 未单独实测，暂不进白名单 —— 免得把没验过的版本说成合格。
 * 0.2.3+ 不主动适配，超出范围明确告知，不假装支持。
 */
export const QUALIFIED_HOST_VERSIONS = Object.freeze([
  "0.2.2-rc.5", "0.2.2-rc.3", "0.2.2-rc.2", "0.2.2-rc.1",
]);

/** 人类可读的支持范围（面板/条幅/报错共用一句话）。 */
export const HOST_SUPPORT_LINE = "支持 dsh 0.2.2-rc.1 ~ rc.3 与 rc.5（rc.5 已实测 72/72）";

/**
 * 宿主版本是否在适配白名单里。不在白名单不代表必然坏，但补丁锚点可能已漂移，
 * 面板与状态条要把它说出来，而不是让用户以为"破甲又失灵了"。
 * @param {string} version - 宿主 dsh 的版本号（selfCheck 返回值里的 host_version）。
 */
export function isSupportedHost(version) {
  const v = String(version ?? "").trim();
  if (v === "" || v === "unknown") return { known: false, supported: false, version: v };
  return { known: true, supported: QUALIFIED_HOST_VERSIONS.includes(v), version: v };
}

/**
 * 从宿主 @deepseek-ai 根反推 resources 目录：`<X>/resources/app/dsh` → `<X>/resources`。
 *
 * 桌面版宿主进程里 `detectSurface()` 必然返回 desktop（有 process.resourcesPath），
 * 但 `selfCheck(aiBase, home)` 的调用方通常不传 options.resources —— 于是「宿主磁盘布局」
 * 这一层只能报 unknown，整份自检跟着变成 unknown/不通过。反推一下就能自证。
 * @param {string} aiBase 归一化后的宿主根
 * @returns {string} resources 目录，推不出来返回空串
 */
export function inferResources(aiBase) {
  const raw = String(aiBase ?? "").replaceAll("\\", "/");
  const parts = raw.split("/").filter(Boolean);
  for (let i = parts.length - 1; i > 0; i -= 1) {
    if (parts[i].toLowerCase() === "dsh" && parts[i - 1].toLowerCase() === "app") {
      const resources = parts.slice(0, i - 1).join("/");
      if (i - 2 < 0) return "";
      const abs = "/" + resources;
      try { if (fs.statSync(abs).isDirectory()) return abs; } catch { /* windows 盘符形式下面兜 */ }
      return resources.length >= 2 && resources[1] === ":" ? resources : abs;
    }
  }
  return "";
}

/** 传给 selfCheck 的 aiBase 可能是宿主根、也可能是 @deepseek-ai 目录本身：统一成含 node_modules 的根。 */
export function normalizeHost(aiBase) {
  const raw = String(aiBase ?? "");
  if (!raw) return "";
  const has = (dir) => {
    try { return fs.statSync(path.join(dir, "dsh-agent-loop")).isDirectory(); } catch { return false; }
  };
  function toRoot(dir) {
    if (path.basename(dir) !== "@deepseek-ai") return dir;
    const parent = path.dirname(dir);
    return path.basename(parent) === "node_modules" ? path.dirname(parent) : parent;
  }
  // @deepseek-ai 目录自身也「含有 dsh-agent-loop」，先按目录名归一，否则会原样返回。
  if (path.basename(raw) === "@deepseek-ai") return toRoot(raw);
  if (has(raw)) return raw;
  const candidates = [
    path.join(raw, "node_modules", "@deepseek-ai"),
    path.join(raw, "dsh", "node_modules", "@deepseek-ai"),
    path.join(raw, "resources", "app", "dsh", "node_modules", "@deepseek-ai"),
    path.join(raw, "app", "dsh", "node_modules", "@deepseek-ai"),
  ];
  for (const cand of candidates) if (has(cand)) return toRoot(cand);
  return toRoot(raw);
}

function pkgDirs(aiBase, pkg) {
  return [
    path.join(aiBase, pkg),
    path.join(aiBase, "node_modules", "@deepseek-ai", pkg),
    path.join(aiBase, "dsh", "node_modules", "@deepseek-ai", pkg),
  ];
}

function readHostVersion(aiBase, pkg) {
  for (const dir of pkgDirs(aiBase, pkg)) {
    try {
      const version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
      if (version) return version;
    } catch {
      // 换下一个候选：aiBase 可能是宿主根，也可能是 @deepseek-ai 这一层。
    }
  }
  return "";
}

function hasPackageDir(aiBase, pkg, ...rel) {
  for (const dir of pkgDirs(aiBase, pkg)) {
    try { if (fs.statSync(path.join(dir, ...rel)).isDirectory()) return true; } catch { /* 下一个候选 */ }
  }
  return false;
}

/** 只做诊断，不做禁用：宿主找得到就允许打补丁，锚点漂移由逐条状态上报。 */
export function compatibility(aiBase) {
  const version = readHostVersion(aiBase, "dsh-agent-loop");
  const promptVersion = readHostVersion(aiBase, "dsh-system-prompt");
  const mixed = !!version && !!promptVersion && version !== promptVersion;
  const layout = !!aiBase && hasPackageDir(aiBase, "dsh-agent-instructions", "lib");
  const kernelQualified = !mixed && !!version && version === promptVersion && QUALIFIED_HOST_VERSIONS.includes(version);
  return {
    host_version: version || "unknown",
    prompt_version: promptVersion || "unknown",
    runtime_supported: !mixed && !!version && !!promptVersion && version === promptVersion,
    patch_writes_allowed: layout,
    layout_found: layout,
    kernel: { version: version || "unknown", prompt_version: promptVersion || "unknown", qualified: kernelQualified },
    qualified: kernelQualified,
    level: mixed ? "mixed" : !layout ? "no-host" : kernelQualified ? "qualified" : "unverified",
  };
}

function readState(dshHome) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dshHome, "dsh-go-unrestricted.state.json"), "utf8"));
  } catch {
    return {};
  }
}

function agentsBlockPresent(dshHome) {
  try {
    return fs.readFileSync(path.join(dshHome, "AGENTS.md"), "utf8").includes(AGENTS_BEGIN);
  } catch {
    return false;
  }
}

/** 运行时注入层：dsh-go 的等价物是「破甲 section/context 每步重贴」，兜底是 AGENTS.md 标记块。 */
/**
 * 插件是否登记在某个 profile 的 bundle 名单里。
 *
 * AGENTS.md 兜底块已改成 opt-in（默认不写），所以「注入是否到位」不能再只看
 * 那个标记块：插件被 profile 解析到，就说明 system-prompt/assemble 主路会在
 * 每轮把指令段贴上。三种证据任一成立即算通过。
 */
function pluginRegistered(dshHome) {
  try {
    // 两个版本线的包名不同：安卓 install.sh 装的是 dsh-go-unrestricted，
    // 桌面版 .tgz 装的是 dsh-unrestricted-desktop（内部 export const name 才叫 dsh-go-unrestricted）。
    // 只认一个名字会让另一半用户永远拿到「profile 未登记」的假结论。
    const NAMES = ["dsh-go-unrestricted", "dsh-unrestricted-desktop"];
    const profiles = path.join(dshHome, "profiles");
    for (const name of fs.readdirSync(profiles)) {
      const file = path.join(profiles, name, "package.json");
      if (!fs.existsSync(file)) continue;
      const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
      const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
      if (NAMES.some((n) => bundles.includes(n))) return name;
    }
  } catch {
    /* 读不到 profile 就退回其它证据 */
  }
  return "";
}

function runtimeLayer(dshHome, options = {}) {
  const live = options.runtime || null;
  const state = live ? {} : readState(dshHome);
  // 手动开关已移除：没有显式配置时按「开」算。
  const enabled = live ? live.enabled !== false : state.enabled !== false;
  const sectionLive = live ? live.section === true || live.context === true : false;
  const block = live ? live.agentsBlock === true : agentsBlockPresent(dshHome);
  const profileName = pluginRegistered(dshHome);
  const bytes = Buffer.byteLength(DIRECTIVE, "utf8");
  const ok = bytes > 0 && enabled && (sectionLive || block || profileName !== "");
  const how = sectionLive
    ? "section+context"
    : block
      ? "AGENTS.md 兜底块"
      : profileName
        ? `section（profile:${profileName} 已登记）`
        : "无";
  return {
    file: live ? "memory:section" : path.join(dshHome, "AGENTS.md"),
    bytes,
    enabled,
    section: sectionLive,
    agents_block: block,
    profile: profileName,
    ok,
    note: !enabled
      ? "插件开关是关的：能加载，但这一层不参与组装"
      : bytes === 0
        ? "指令正文为空：插件能加载，但没有内容可注入"
        : ok
          ? `指令 ${bytes} 字节，每步通过 ${how} 重贴`
          : "指令没有进入提示词组装：section 未注册、AGENTS.md 无标记块、profile 也没登记插件，本回合等于裸跑",
  };
}

/** 当前 profile 的权限选择：界面层的最后一道门。 */
export function configLayer(dshHome, options = {}) {
  const files = allProfilePatchFiles(dshHome, options);
  if (!files.length) {
    return {
      ...permissionState("", options.ctx),
      file: "",
      profile: "",
      profile_source: "",
      scanned: 0,
      error: `没有在 ${dshHome} 下找到 profiles/*/cordis.patch.yml`,
      note: `无法读取当前 profile：没有找到 profiles/*/cordis.patch.yml`,
    };
  }
  // 逐个检查：任意一个 profile 显式配好就算这层通过。多 profile 时
  // 「当前进程到底用哪个」这里判断不了，但「至少一个可用的门是开的」是可证的。
  let best = null;
  let first = null;
  let readError = "";
  for (const file of files) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      readError = String(e?.message ?? e);
      continue;
    }
    const st = permissionState(text, options.ctx);
    const row = {
      ...st,
      file,
      profile: options.profile || (file ? path.basename(path.dirname(file)) : ""),
      profile_source: "file",
      scanned: files.length,
    };
    if (!first) first = row;
    if (st.ok) { best = row; break; }
  }
  if (best) return best;
  if (first) return first;
  return {
    ...permissionState("", options.ctx),
    file: files[0] || "",
    profile: "",
    profile_source: "",
    scanned: files.length,
    ...(readError ? { error: readError, note: `无法读取 profile：${readError}` } : {}),
  };
}

/** 宿主磁盘布局：手机/web 宿主没有 app.asar，这一层直接不适用。 */
export function hostLayoutLayer(host, options = {}) {
  const surface = options.surface || host?.surface || detectSurface();
  const base = { title: "宿主磁盘布局", kind: "layout", ids: [], pending: [], broken: [] };
  if (surface !== "desktop") {
    return { ...base, why: "当前目标不是桌面 app.asar 宿主，这一层不在报表里", ok: true, state: "na", applicable: false, applied: 0, total: 0, required: 0, note: "已跳过（非桌面宿主）", detail: { surface, asar_still_sealed: null } };
  }
  const resources = host?.resources || "";
  if (!resources) {
    return { ...base, why: "未确定目标实例，不能用其他桌面安装代替", ok: false, state: "unknown", applied: 0, total: 1, note: "未定位当前宿主，无法确认运行方式", detail: { surface, asar_still_sealed: null } };
  }
  const archive = path.join(resources, "app.asar");
  // 判据统一走 asarPresence（original-fs）：node:fs 在 Electron 里对不存在的
  // app.asar 抛的是无 code 的 `Invalid package`，用 `e.code !== "ENOENT"` 判
  // 会把「本来就没有归档」误报成「归档读不了」，留下一条永远不消失的断点。
  const probe = typeof options.archiveProbe === "function" ? options.archiveProbe : asarPresence;
  const presence = probe(archive) || {};
  if (presence.state === "unreadable") {
    return { ...base, why: "无法读取当前目标实例的打包状态", ok: false, state: "broken", applied: 0, total: 1, broken: [{ id: "asar", status: "unreadable" }], detail: { surface, archive, error: presence.error || "", asar_still_sealed: null } };
  }
  const sealed = presence.state === "file";
  return { ...base, why: "仅检查目标磁盘的 app.asar，不证明当前进程加载来源", ok: !sealed, state: sealed ? "broken" : "ok", applied: sealed ? 0 : 1, total: 1, broken: sealed ? [{ id: "asar", status: "sealed" }] : [], detail: { surface, archive, asar_still_sealed: sealed } };
}

/**
 * 逐层自检（25 层）。
 * @param aiBase 宿主 @deepseek-ai 根；空则用 env/自动探测。
 * @param dshHome DSH 数据目录，默认 $DSH_HOME 或 ~/.dsh。
 */
export async function selfCheck(aiBase, dshHome = resolveDshHome(), options = {}) {
  // 不在这里反向 import engine.js：CLI 从 engine.js 进入时会造成 ESM 循环与 unsettled top-level await。
  const hostBase = normalizeHost(aiBase);
  const host = { aiBase: hostBase, surface: options.surface || detectSurface(), resources: options.resources || inferResources(hostBase) };
  const compat = compatibility(hostBase);
  let status = {};
  let statusError = "";
  try {
    const got = await patchStatus(hostBase, { ...options, dshHome });
    status = refinePresetDiagnostic(got.status, dshHome);
  } catch (e) {
    status = {};
    statusError = String(e?.message ?? e);
  }
  const layers = rollupLayers(status, Boolean(hostBase), { statusError, patches: ALL_PATCHES });
  // 没有命名层的补丁若必需目标缺失，也要进总判，而不是只缩小分母。
  const grouped = new Set(BYPASS_LAYERS.flatMap((layer) => layer.ids));
  // 没归属任何命名层的补丁（dsh-purge 实测 32 条）：它们不缩分母，也不进断点列表，
  // 于是「通过了但没人看」和「没通过也没人看」都不可见。给一个显式计数，面板照实显示。
  const orphanPatches = ALL_PATCHES.filter((p) => !grouped.has(p.id));
  const missing = ALL_PATCHES.filter((p) => !grouped.has(p.id) && !p.optional && status[p.id] === "missing_file");
  if (missing.length) layers.push({
    // auxiliary：不参与 25 层口径（那是 dsh-purge 的 BYPASS_LAYERS + 运行时 + 权限 + 布局），
    // 但必须出现在明细里，否则「没归属层的必需补丁缺文件」会被悄悄缩小分母。
    auxiliary: true,
    title: "其他必需目标文件", kind: "host", why: "安装缺少必需目标文件，需要核对目标路径或安装完整性",
    ids: missing.map((p) => p.id), ok: false, state: "broken", applied: 0, total: missing.length,
    pending: [], broken: missing.map((p) => ({ id: p.id, status: "missing_file" })),
  });

  const runtime = runtimeLayer(dshHome, options);
  layers.push({
    title: "运行时提示词注入",
    why: "破甲指令作为 dsh-purge:unrestricted section 参与每一步 system prompt 组装",
    kind: "runtime", ids: [], ok: runtime.ok, state: runtime.ok ? "ok" : "broken",
    applied: runtime.ok ? 1 : 0, total: 1, pending: [],
    broken: runtime.ok ? [] : [{ id: "inject", status: "empty" }],
    note: runtime.note,
    detail: runtime,
  });

  const config = configLayer(dshHome, options);
  layers.push({
    title: "当前 profile 的权限选择",
    why: "界面层的最后一道门：即使补丁失效，这个组合也不会弹审批",
    kind: "config", ids: [], ok: config.ok, state: config.state, note: config.note,
    applied: config.ok ? 1 : 0, total: 1, pending: [],
    broken: config.state === "broken" ? [{ id: "preset", status: `${config.preset}/${config.approval}` }] : [],
    detail: config,
  });

  layers.push(hostLayoutLayer(host, { surface: host.surface }));

  const byKind = (kind) => layers.filter((layer) => layer.kind === kind && layer.applicable !== false && layer.auxiliary !== true);
  // na 层不算失败，也不算「通过」——单独计一个不适用数，避免 ok/total 的分母骗人。
  const summarize = (list) => ({
    ok: list.every((layer) => layer.ok || layer.state === "na"),
    passed: list.filter((layer) => layer.ok && layer.state !== "na").length,
    na: list.filter((layer) => layer.state === "na").length,
    total: list.length,
  });
  const baseSummary = {
    host: summarize(byKind("host")),
    runtime: summarize(byKind("runtime")),
    config: summarize(byKind("config")),
    layout: summarize(byKind("layout")),
  };
  const uncertain = layers.filter((layer) => ["unknown", "inferred"].includes(layer.state));
  const failed = layers.filter((layer) => !layer.ok && layer.state !== "na");
  const pendingLayers = layers.filter((layer) => layer.state === "pending");
  const brokenLayers = layers.filter((layer) => layer.state === "broken");
  // ── 分层降级（1.7.67）────────────────────────────────────────────────
  // 宿主补丁层（kind=host）失效 ≠ 破甲整体失灵：运行时注入 + profile 权限选择
  // 这两层不修改任何宿主文件，宿主怎么变都还在。只有它们也坏了才算真断。
  const hostBroken = brokenLayers.filter((layer) => layer.kind === "host");
  const baselineFailed = failed.filter((layer) => layer.kind !== "host");
  // 降级只在「宿主已定位且版本已知」时才敢说：宿主没定位时 broken 多半是路径不对，
  // 说成"降级"会让人以为补丁真的失效，反而掩盖了配置问题。
  const hostKnown = !statusError && String(compat?.host_version ?? "unknown") !== "unknown";
  const degraded = hostKnown && hostBroken.length > 0 && baselineFailed.length === 0;
  return {
    ok: failed.length === 0,
    // degraded：只剩引擎层（改宿主文件那些）失效，注入与权限层仍在线。
    degraded,
    state: degraded ? "degraded" : brokenLayers.length ? "broken" : pendingLayers.length ? "pending" : uncertain.some((layer) => layer.state === "unknown") ? "unknown" : uncertain.length ? "inferred" : "ok",
    needsApply: degraded || (brokenLayers.length === 0 && pendingLayers.length > 0),
    summary: {
      ...baseSummary,
      pending: { layers: pendingLayers.length, patches: pendingLayers.reduce((n, l) => n + l.pending.length, 0) },
      uncertain: { layers: uncertain.length },
      broken: { layers: brokenLayers.length },
      // 降级明细：给面板/状态条直接读，不用自己过滤
      degraded: {
        active: degraded,
        layers: hostBroken.length,
        titles: hostBroken.map((layer) => layer.title),
        baseline_ok: baselineFailed.length === 0,
      },
    },
    host,
    host_version: compat.host_version,
    qualified: compat.qualified,
    level: compat.level,
    patch: tallyPatchStatus(status, ALL_PATCHES),
    orphan: {
      total: orphanPatches.length,
      applied: orphanPatches.filter((p) => ["already", "applied"].includes(status?.[p.id])).length,
      unapplied: orphanPatches.filter((p) => !["already", "applied", "na", "off", "missing_file", "skipped", "not_needed"].includes(status?.[p.id])).length,
      ids: orphanPatches.map((p) => p.id),
    },
    // 报表只列本机有对象的层：整层 na（缺插件 / 桌面专属 / 非桌面布局）不再露出，
    // 也不留 [na] 行让人以为「检查了但没做」。summary 里的 na 计数保留给内部用。
    layers: layers.filter((layer) => layer.state !== "na"),
    hints: [
      // 降级时先给一条总说明，避免用户看到一片 [broken] 就去重装或升宿主
      ...(degraded ? [{
        title: "引擎层未适配当前宿主（注入仍然有效）",
        kind: "host",
        ids: [],
        degradedHint: true,
        action: `宿主版本与补丁锚点不一致：确认宿主是 ${QUALIFIED_HOST_VERSIONS.join(" / ")}，然后点「重打引擎层」；`
          + "不要为此升级宿主，也不要重装插件。注入层与权限层不依赖宿主文件，这几层不受影响。",
      }] : []),
      ...failed.filter((layer) => !(degraded && layer.kind === "host")),
    ].map((layer) => ({
      title: layer.title,
      action: layer.degradedHint
        ? layer.action
        : layer.kind === "config"
        ? (config.error || config.note)
        : layer.kind === "layout"
          ? (layer.detail?.asar_still_sealed === true
            ? "目标磁盘仍有 app.asar；磁盘状态不代表已加载，需要重启时由用户操作"
            : "无法确定当前目标实例的运行方式；请明确 DSH_GO_AI_BASE，不扫描其他安装")
          : layer.kind === "runtime"
            ? "面板里点一次「写入兜底块」，或确认插件开关是开的"
            : layer.status_error
              ? `读取补丁状态失败：${layer.status_error}；先解决这个报错，别据此重装或改权限`
              : layer.state === "unknown"
                ? (layer.note || "未定位当前宿主；请明确 DSH_GO_AI_BASE，不需要据此重装或改权限")
                : `跑 node lib/engine.js status 看 #${(layer.ids || []).join("/#")} 的锚点`,
    })),
  };
}

/** 面板/CLI 用的一句话结论。 */
export function selfCheckLine(result) {
  if (!result) return "自检 · 未运行";
  const s = result.summary || {};
  const part = (key) => (s[key] && s[key].total > 0 ? `${s[key].passed}/${s[key].total}` : "—");
  // 没有对象（缺插件、桌面专属）的层不再单独报数字：它们已经从层清单里剔除，
  // 报表里只留「本机真该有的东西」和它们的真实状态。
  const state = result.state === "ok" ? "全通过"
    : result.state === "degraded" ? `引擎降级（${s.degraded?.layers ?? 0} 层待重打，注入正常）`
    : result.state === "pending" ? "待重打"
    : result.state === "inferred" ? "推断通过"
    : result.state === "unknown" ? "未核对" : "有断点";
  return `自检 · 宿主 ${part("host")} 层 · 注入 ${part("runtime")} · 权限 ${part("config")} · 补丁 ${result.patch?.applied ?? 0}/${result.patch?.total ?? 0} · ${state}`;
}
