// dsh-purge 的 applyPatches / revertAll 语义移植（原 lib/core.js:3444 与 2745）。
// 差别只在落地方式：dsh-go 直接对普通 node_modules 目录原子写入，没有 asar 侧提取、
// 没有 profile 快照、没有 audit 日志链。判定、命中数契约、YAML 清洗、备份后缀全部一致，
// 所以同一个宿主上 dsh-purge 与 dsh-go 可以互相认账（都看 [dsh-purge] marker 与 .dshpurge.bak）。
import { acquireMaintenanceLock } from '../maintenance-lock.js';
import { runParallel } from '../parallel.js';
import { logAudit } from '../audit.js';
import fs from "node:fs";
import { ALL_PATCHES } from "./patches/index.mjs";
import { applyReplacementsToText, rollupPatchStatus, patchAppliesHere } from "./core/verify.mjs";
import {
  asLf,
  fileKeysOf,
  pathsOf,
  patchHasRemainingWork,
  isLayoutSoftPatch,
  isYamlPath,
  patchApplied,
} from "./core/shared.mjs";
import { atomicWriteFile, atomicCopyFile } from "./atomic-files.js";
import { sanitizeYamlPersonaScalars } from "./yaml-clean.mjs";
import { targetFiles, resolveDshHome } from "./targets.mjs";
import { detectSurface } from "./surface-lite.js";

export const BAK_SUFFIX = ".dshpurge.bak";
const STATE_PATCH_IDS = [17, 61, 93];

/**
 * 可选项补丁（dsh-purge 的 opt-in 表）：#18 重复调用守卫、#19 工具结果修剪。
 * 这两条关掉的是「上下文保护」而不是权限闸门，dsh-purge 默认不打，
 * 必须由用户点名开启（DSH_GO_OPT_IN=18,19 或 options.optInIds）。
 */
export function isOptInPatch(patch) {
  return patch?.optIn === true || patch?.disabledByDefault === true;
}

function optInIds(options) {
  if (Array.isArray(options.optInIds)) return new Set(options.optInIds.map(Number));
  const raw = options.optInIds ?? process.env.DSH_GO_OPT_IN ?? "";
  return new Set(
    String(raw)
      .split(/[,;\s]+/)
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isFinite(n)),
  );
}

function patchEnabled(patch, optIn) {
  if (!isOptInPatch(patch)) return true;
  return optIn.has(Number(patch.id));
}

function isFile(fp) {
  try {
    return fs.statSync(fp).isFile();
  } catch {
    return false;
  }
}

export function isWatchedClientBundle(fp) {
  const norm = String(fp || "").replace(/\\/g, "/");
  return /\/node_modules\/@[^/]+\/[^/]+\/lib\/client\.js$/.test(norm);
}

export function isUserProfilePatchFile(fp) {
  const n = String(fp || "").replace(/\\/g, "/").toLowerCase();
  return /\/profiles\/[^/]+\/cordis\.patch\.yml$/i.test(n);
}

function filePatchSettled(text, patch, fp = "") {
  if (patchApplied(text, patch)) return true;
  if (isLayoutSoftPatch(patch)) return !patchHasRemainingWork(text, patch, fp);
  return false;
}

async function loadText(fp) {
  return fs.promises.readFile(fp, "utf8");
}

async function saveText(fp, text) {
  const next = Buffer.from(text, "utf8");
  try {
    const current = await fs.promises.readFile(fp);
    if (current.equals(next)) return false;
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw e;
  }
  await atomicWriteFile(fp, next);
  return true;
}

/** 首次改动前留一份原样备份（wx 独占创建：已有备份就不覆盖，和 dsh-purge 一致）。 */
async function backupOnce(fp) {
  if (isUserProfilePatchFile(fp)) return false;
  const bak = fp + BAK_SUFFIX;
  let fd;
  try {
    fd = fs.openSync(bak, "wx");
  } catch (e) {
    if (e && e.code === "EEXIST") return false;
    throw e;
  }
  try {
    fs.closeSync(fd);
  } catch {
    /* ignore */
  }
  try {
    await atomicCopyFile(fp, bak);
    return true;
  } catch (e) {
    try {
      fs.unlinkSync(bak);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function flattenReport(report) {
  const out = { applied: 0, already: 0, failed: [], disabled: 0, na: 0, missing: 0, notNeeded: 0, total: report.length };
  for (const row of report) {
    if (row.status === "applied") out.applied += 1;
    else if (row.status === "already") out.already += 1;
    else if (row.status === "missing_file") out.missing += 1;
    else if (row.status === "not_needed") out.notNeeded += 1;
    else if (row.status === "na") out.na += 1;
    else if (row.status === "disabled" || row.status === "off") out.disabled += 1;
    else out.failed.push(row);
  }
  return out;
}

/** 从报告行算出「应打分母」：只在宿主/面/前置条件都成立的补丁里数。 */
export function applicableCount(rows, patches = ALL_PATCHES) {
  const byId = new Map(patches.map((p) => [p.id, p]));
  return (rows || []).filter((r) => isPatchApplicable(byId.get(r.patch_id), r.status)).length;
}

export async function applyPatches(aiBase, options = {}) {
  // 维护锁：防止两个进程（如 App 与手动 CLI、或两个会话）同时改同一棵树。
  // 从 dsh-purge-community 1.7.20 的 maintenance-lock.js 移植而来。
  let _lock = null;
  if (options.lock !== false) {
    try {
      _lock = acquireMaintenanceLock(aiBase);
    } catch (error) {
      if (error?.code === 'MAINTENANCE_BUSY') return { ok: false, reason: 'busy', message: error.message, reports: [] };
      throw error;
    }
  }
  try {
    return await _applyPatchesInner(aiBase, options);
  } finally {
    try { _lock?.release?.(); } catch {}
  }
}

async function _applyPatchesInner(aiBase, options = {}) {
  const patches = options.patches ?? ALL_PATCHES;
  const dshHome = options.dshHome ?? resolveDshHome();
  const surface = options.surface ?? detectSurface({ aiBase });
  const preserveClientBundles = options.preserveClientBundles === true;
  const files = targetFiles(aiBase, dshHome);
  const report = [];
  const optIn = optInIds(options);

  // 同一文件被多个补丁改时必须串行；不同文件之间可以并行。
  // 锁按文件路径排队，保证「读-改-写」整段独占。
  const fileLocks = new Map();
  async function withFileLock(key, fn) {
    const prev = fileLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    fileLocks.set(key, prev.then(() => gate));
    await prev;
    try { return await fn(); } finally { release(); }
  }

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 16));
  const tasks = patches.map((patch) => async () => {
    if (!patchAppliesHere(patch, surface)) {
      report.push({ patch_id: patch.id, name: patch.name, status: "na" });
      return;
    }
    if (!patchEnabled(patch, optIn)) {
      report.push({ patch_id: patch.id, name: patch.name, status: "off" });
      return;
    }
    if (options.onlyIds && !options.onlyIds.includes(patch.id)) return;
    let applied = 0;
    let already = 0;
    let missing = 0;
    let notFound = 0;
    let lastError = "";
    const keys = fileKeysOf(patch);
    const keyCount = keys.length;

    for (const key of keys) {
      const paths = pathsOf(files, key);
      if (paths.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of paths) {
        await withFileLock(fp, async () => {
        let text;
        try {
          text = await loadText(fp);
        } catch (e) {
          lastError = `read_error:${e.message}`;
          return;
        }
        if (preserveClientBundles && isWatchedClientBundle(fp)) {
          if (filePatchSettled(text, patch, fp)) already += 1;
          return;
        }
        const result = applyReplacementsToText(text, patch, fp);
        if (result.hitMismatch) {
          const m = result.hitMismatch;
          notFound += 1;
          lastError = `hit_mismatch:${m.expected}!=${m.actual}`;
          return;
        }
        let next = result.text;
        if (next !== text && isYamlPath(fp)) next = sanitizeYamlPersonaScalars(next);
        const changed = next !== text;

        if (changed && STATE_PATCH_IDS.includes(patch.id) && !filePatchSettled(next, patch, fp)) {
          notFound += 1;
          lastError = patch.id === 17 ? "incomplete_observation_policy" : "incomplete_sandbox_policy";
          return;
        }
        if (changed) {
          try {
            await backupOnce(fp);
            const wrote = await saveText(fp, next);
            if (wrote) applied += 1;
            else already += 1;
          } catch (e) {
            lastError = `write_error:${e.message}`;
          }
          return;
        }
        if (filePatchSettled(text, patch, fp)) {
          already += 1;
          return;
        }
        if (STATE_PATCH_IDS.includes(patch.id) || patchHasRemainingWork(text, patch, fp) || patch.strictFiles) {
          notFound += 1;
        }
        });
      }
    }

    const rawStatus = rollupPatchStatus({
      applied,
      already,
      missing,
      notFound,
      lastError,
      keyCount,
      layoutSoft: isLayoutSoftPatch(patch),
      strictFiles: !!patch.strictFiles,
    });
    // 撤销型/剥离型补丁：目标文件在、要删的内容早就不在，rollup 只给出 skipped。
    // 这是「无需处理」而不是「未命中」，单独成 not_needed，免得每次 apply 都报「3 未命中」。
    const status = rawStatus === "skipped" && (patch.silentWhenMissing || patch.settleWhenAbsent) ? "not_needed" : rawStatus;
    report.push({
      patch_id: patch.id,
      name: patch.name,
      layer: patch.layer,
      status,
      optionalMissing: status === "missing_file" && !!patch.optional,
      applied,
      already,
      missing,
      keys: keys.filter((k) => (pathsOf(files, k) || []).length > 0),
      error: lastError || undefined,
    });
  });

  await runParallel(tasks, { concurrency, deadline: options.deadline ?? null, label: 'apply' });

  report.sort((a, b) => (a.patch_id ?? 0) - (b.patch_id ?? 0));
  const summary = flattenReport(report);
  // 审计留痕：谁在什么时候对哪棵树做了什么（失败不影响 apply 本身）
  try {
    logAudit({
      action: 'apply', aiBase,
      applied: summary.applied, already: summary.already,
      failed: (summary.failed || []).length, na: summary.na,
      concurrency: concurrency,
    });
  } catch { /* 审计失败不阻断 */ }
  return { aiBase, files: Object.keys(files), report, summary };
}

/** 逐文件从 .dshpurge.bak 还原；没有备份的文件一律不动（#41）。 */
export function revertPatches(aiBase, options = {}) {
  const dshHome = options.dshHome ?? resolveDshHome();
  const files = targetFiles(aiBase, dshHome);
  const reverted = [];
  const skipped = [];
  const errors = [];
  const seen = new Set();
  for (const fp of Object.values(files).flat()) {
    if (seen.has(fp) || isUserProfilePatchFile(fp)) continue;
    seen.add(fp);
    const bak = fp + BAK_SUFFIX;
    if (!isFile(bak)) {
      if (isFile(fp)) skipped.push(fp);
      continue;
    }
    try {
      const current = fs.readFileSync(fp);
      const backup = fs.readFileSync(bak);
      if (current.equals(backup)) {
        fs.unlinkSync(bak);
        skipped.push(fp);
        continue;
      }
      fs.copyFileSync(bak, fp);
      fs.unlinkSync(bak);
      reverted.push(fp);
    } catch (e) {
      errors.push([fp, String(e)]);
    }
  }
  return { reverted, skipped, errors };
}

/** 只读状态：不写盘，用于面板与 CLI status。 */
/** 状态 → 这条补丁在这台宿主上是否算进「应打分母」。 */
export function isPatchApplicable(patch, status) {
  if (!status) return false;
  if (["na", "off", "disabled", "not_needed", "skipped"].includes(status)) return false;
  if (status === "missing_file") return !patch?.optional;
  return true;
}

export async function inspectPatches(aiBase, options = {}) {
  const patches = options.patches ?? ALL_PATCHES;
  const dshHome = options.dshHome ?? resolveDshHome();
  const surface = options.surface ?? detectSurface({ aiBase });
  const files = targetFiles(aiBase, dshHome);
  const rows = [];
  const optIn = optInIds(options);
  const done = new Map(); // patch_id → status，供 chainedAfter 判断前置是否真的落地
  for (const patch of patches) {
    // 面不匹配也要留一行：直接 continue 会让上层状态表缺这个 id，
    // 自检那边就把它当成「未知」，一个纯粹不适用于本面的补丁能把整层拉成 unknown。
    if (!patchAppliesHere(patch, surface)) {
      rows.push({ patch_id: patch.id, name: patch.name, layer: patch.layer, status: "na", applied: 0, pending: 0, missing: 0, drifted: 0 });
      continue;
    }
    if (!patchEnabled(patch, optIn)) {
      rows.push({ patch_id: patch.id, name: patch.name, layer: patch.layer, status: "off", applied: 0, pending: 0, missing: 0, drifted: 0 });
      continue;
    }
    // 级联补丁：锚点是前置补丁打完之后才存在的产物。前置没落地时它「无对象」，
    // 不是锚点漂移（宿主换版本后最容易被误报成断点）。
    if (patch.chainedAfter) {
      const dep = done.get(patch.chainedAfter);
      if (!["applied", "already"].includes(dep)) {
        rows.push({
          patch_id: patch.id, name: patch.name, layer: patch.layer,
          status: "not_needed", applicable: false, chainedAfter: patch.chainedAfter, depStatus: dep || "unknown",
          applied: 0, pending: 0, missing: 0, drifted: 0,
        });
        done.set(patch.id, "not_needed");
        continue;
      }
    }
    let applied = 0;
    let pending = 0;
    let missing = 0;
    let drifted = 0;
    let settled = 0;
    for (const key of fileKeysOf(patch)) {
      const paths = pathsOf(files, key);
      if (paths.length === 0) {
        missing += 1;
        continue;
      }
      for (const fp of paths) {
        let text;
        try {
          text = await loadText(fp);
        } catch {
          continue;
        }
        if (filePatchSettled(text, patch, fp)) applied += 1;
        else if (patchHasRemainingWork(text, patch, fp)) pending += 1;
        // 撤销型 / 剥离型补丁（silentWhenMissing、settleWhenAbsent）：目标文件在，但
        // 它要删掉或改写的东西宿主里本来就没有 —— 目的已经达成，属「无需处理」，
        // 不是锚点漂移。以前记成 skipped，会被 dsh-purge 的旧词表当成「跳过了但没做完」，
        // 在自检分母里长期挂着；现在单独给 not_needed。
        else if (patch.silentWhenMissing || patch.settleWhenAbsent) settled += 1;
        else drifted += 1;
      }
    }
    const status = applied > 0 && pending === 0 ? "applied"
      : pending > 0 ? "pending"
        : drifted > 0 ? "drifted"
          : settled > 0 ? "not_needed"
            : "missing_file";
    // applicable：这台宿主/这个面上真该打、且真能打的补丁。总表 88 条里有一批是
    // 「宿主没装那个插件」「桌面面专用」「opt-in 关着」「要删的内容本来就不在」，
    // 拿 88 当分母等于把不存在的对象算成漏做 —— 分母只数 applicable。
    done.set(patch.id, status);
    rows.push({
      patch_id: patch.id,
      name: patch.name,
      layer: patch.layer,
      status,
      applicable: isPatchApplicable(patch, status),
      optionalMissing: status === "missing_file" && !!patch?.optional,
      applied,
      pending,
      missing,
      drifted,
    });
  }
  return {
    aiBase,
    files: Object.keys(files),
    rows,
    counts: {
      applied: rows.filter((r) => r.status === "applied").length,
      pending: rows.filter((r) => r.status === "pending").length,
      drifted: rows.filter((r) => r.status === "drifted").length,
      // 缺文件分两类：本机该有的（必需目标缺失 = 真断点）和本来就没有的（可选目标）。
      // 对外只报前者，后者与 not_needed / na 一样属「这台机器上没有对象」，不再进汇总行。
      missingRequired: rows.filter((r) => r.status === "missing_file" && r.applicable !== false && !r.optionalMissing).length,
      missingOptional: rows.filter((r) => r.status === "missing_file" && r.optionalMissing).length,
      missing: rows.filter((r) => r.status === "missing_file").length,
      notNeeded: rows.filter((r) => r.status === "not_needed").length,
      off: rows.filter((r) => r.status === "off").length,
      // 应打分母（= applied + pending + drifted + 非 optional 的缺文件）
      applicable: rows.filter((r) => r.applicable).length,
      // 全表条数：宿主/面/前置条件把它排除掉的，单独记账
      totalAll: rows.length,
      total: rows.length,
    },
  };
}

export { ALL_PATCHES, targetFiles, asLf };
