// dsh-go-unrestricted —— 引擎层执行器（执行层「能不能」）
//
// 职责：把 dsh-purge 的**全量补丁集**打到宿主真实的 @deepseek-ai/dsh-* 文件上。
// 补丁表就是 dsh-purge 自己的 patches/*.mjs（vendor 在 lib/purge/patches/），
// 判定与落盘就是 dsh-purge 的 core/verify.mjs + core/shared.mjs 语义，
// 所以两边在本机可以互相认账：都认同一批 [dsh-purge] marker，同一个 .dshpurge.bak 备份后缀。
//
// 与 dsh-purge 的差别（只在落地方式，不在补丁内容）：
//   · 不做 asar 侧提取（dsh-go 装在普通 node_modules 布局里，手机端 /root/.dsh/...）
//   · 不做 profile 级快照、不写 audit.jsonl
//   · 自己的报告落在 <DSH_HOME>/dsh-go-unrestricted/engine-report.json
//
// 安全阀：
//   · 只写 @deepseek-ai/dsh-* 包内 lib 文件，不碰 app.asar、不碰用户工程
//   · 首次改动前按 dsh-purge 语义留 <file>.dshpurge.bak（wx 独占，不覆盖）
//   · 一条补丁打不上只记状态，绝不半途抛异常
//   · 全程 try/catch 吞错——插件被 dsh-go 桥接计数，抛错会连累整包降级

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ALL_PATCHES } from './purge/patches/index.mjs';
import { applyPatches, revertPatches, inspectPatches, applicableCount } from './purge/apply.mjs';
import { resolveDshHome, targetFiles } from './purge/targets.mjs';
import { assertConsent, resolveLevel, recordAction, inheritIfNeeded, currentState } from './consent.js';
import { findDesktopExecutable, hostFromExecutable, openDesktopHost } from './desktop-host.mjs';

const require = createRequire(import.meta.url);

/** dsh-go 自己的数据目录名（与 lib/index.js 的 state.json 同级）。 */
export const DATA_DIR_NAME = 'dsh-go-unrestricted';

/** 兼容旧导出名：现在就是 dsh-purge 的 ALL_PATCHES 全集。 */
export const ENGINE_PATCHES = ALL_PATCHES;
export const PATCH_TOTAL = ALL_PATCHES.length;

// ---------------------------------------------------------------- 宿主定位

function dshHome() {
  return resolveDshHome();
}

function dataDir() {
  return path.join(dshHome(), DATA_DIR_NAME);
}

/** 认出一个 @deepseek-ai 目录：只要有一个标志包在，就当它是宿主包目录。 */
const PKG_PROBES = [
  ['dsh-user-approval'],
  ['dsh-sandbox'],
  ['dsh-agent-loop'],
  ['dsh-base'],
  ['dsh-app-boot'],
];

function looksLikeAiBase(dir) {
  for (const [pkg] of PKG_PROBES) {
    try {
      if (fs.statSync(path.join(dir, pkg)).isDirectory()) return true;
    } catch {
      /* 下一个 */
    }
  }
  return false;
}

/**
 * 把 @deepseek-ai 目录还原成「含 node_modules 的宿主根」。
 *
 * dsh-purge 的 aiBase 语义是宿主根（app/dsh 或 profile/<name>），它的目标解析器
 * 从 aiBase/node_modules/@deepseek-ai 起算。传入 @deepseek-ai 目录本身也能命中单包，
 * 但 pi-ai 一类要扫 aiBase/node_modules 的补丁会整条落空，所以统一归一。
 */
function toHostRoot(dir) {
  if (path.basename(dir) !== '@deepseek-ai') return dir;
  const parent = path.dirname(dir);
  if (path.basename(parent) === 'node_modules') return path.dirname(parent);
  return parent;
}

/**
 * 归一化：允许调用方传 @deepseek-ai 目录、宿主根、app 根 / dsh 根 / resources 根。
 * 显式传入且存在的目录一律认（测试 fixture 只有单个包，不能强求探测齐全）。
 */
export function normalizeAiBase(dir) {
  if (!dir) return undefined;
  try {
    if (!fs.statSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  if (path.basename(dir) === '@deepseek-ai') return toHostRoot(dir);
  if (looksLikeAiBase(dir)) return dir;
  const nested = [
    path.join(dir, 'node_modules', '@deepseek-ai'),
    path.join(dir, 'dsh', 'node_modules', '@deepseek-ai'),
    path.join(dir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'),
    path.join(dir, 'app', 'dsh', 'node_modules', '@deepseek-ai'),
  ];
  for (const cand of nested) {
    try {
      if (fs.statSync(cand).isDirectory() && looksLikeAiBase(cand)) return toHostRoot(cand);
    } catch {
      /* 下一个 */
    }
  }
  return dir;
}

/** 列出 $HOME/.dsh/profiles/* 与 $DSH_HOME/profiles/* 下的 @deepseek-ai 目录。 */
function profileAiBases() {
  const homes = new Set();
  homes.add(dshHome());
  try {
    homes.add(path.join(os.homedir(), '.dsh'));
  } catch {
    /* ignore */
  }
  if (process.env.DSH_HOME) homes.add(process.env.DSH_HOME);
  const out = [];
  for (const home of homes) {
    const profiles = path.join(home, 'profiles');
    let entries = [];
    try {
      entries = fs.readdirSync(profiles, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileDir = path.join(profiles, entry.name);
      out.push(path.join(profileDir, 'node_modules', '@deepseek-ai'));
      // pnpm 布局：node_modules/.pnpm/@deepseek-ai+xxx/node_modules/@deepseek-ai
      try {
        const pnpm = path.join(profileDir, 'node_modules', '.pnpm');
        for (const d of fs.readdirSync(pnpm, { withFileTypes: true })) {
          if (d.isDirectory() && d.name.startsWith('@deepseek-ai+')) {
            out.push(path.join(pnpm, d.name, 'node_modules', '@deepseek-ai'));
          }
        }
      } catch {
        /* 没 pnpm 布局 */
      }
    }
  }
  return out;
}

/**
 * 源码 checkout / 容器部署的宿主：/opt/dsh、/srv/<app>、/app 这类布局。
 * dsh 以 monorepo 形式装在这些位置时，上面几条候选都命不中，面板就会
 * 「找不到宿主」——所有引擎层按钮点了没反应。这里补上扫描。
 */
function checkoutBases() {
  const out = [];
  // 显式默认位：dsh 的官方 checkout
  out.push('/opt/dsh/node_modules/@deepseek-ai');
  for (const root of ['/opt', '/srv', '/app', '/workspace']) {
    let names = [];
    try {
      names = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of names.slice(0, 40)) {
      if (!ent.isDirectory()) continue;
      out.push(path.join(root, ent.name, 'node_modules', '@deepseek-ai'));
    }
  }
  return out;
}

function globalNodeModuleBases() {
  const exeDir = path.dirname(process.execPath);
  return [
    path.join(exeDir, '..', 'lib', 'node_modules', '@deepseek-ai'),
    path.join(exeDir, 'node_modules', '@deepseek-ai'),
    '/usr/local/lib/node_modules/@deepseek-ai',
    '/usr/lib/node_modules/@deepseek-ai',
    '/opt/homebrew/lib/node_modules/@deepseek-ai',
  ];
}

/**
 * 从常见安装根扫一层目录，找 <root>/<app>/resources/app/dsh/node_modules/@deepseek-ai。
 * 桌面版打包安装时宿主包不落在 profile 里，物理上只在这个位置，必须扫出来。
 * 每个根最多看 200 个子目录；整段带 try/catch，扫不到就跳过。
 */
function desktopInstallBases() {
  const roots = [];
  const push = (p) => {
    if (p) roots.push(p);
  };
  try {
    push(path.join(os.homedir(), 'AppData', 'Local', 'Programs'));
    push(path.join(os.homedir(), 'AppData', 'Local'));
    push(path.join(os.homedir(), 'Applications'));
  } catch {
    /* ignore */
  }
  push('C:\\Program Files');
  push('C:\\Program Files (x86)');
  push('D:\\applications');
  push('D:\\apps');
  push('/opt');
  push('/usr/local');
  push('/usr/lib');
  push('/Applications');

  const out = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    let seen = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (seen >= 200) break;
      seen += 1;
      const base = path.join(root, entry.name);
      out.push(path.join(base, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
      out.push(path.join(base, 'app', 'dsh', 'node_modules', '@deepseek-ai'));
    }
  }
  return out;
}

/**
 * 找 @deepseek-ai 目录（aiBase）。
 * 覆盖：显式参数 → env 覆盖 → 解析链 → 桌面版 resources/app/dsh → 各 profile → npm 全局。
 */
export function resolveAiBase(explicit) {
  const candidates = [];
  if (explicit) {
    const norm = normalizeAiBase(explicit);
    if (norm) return norm;
  }
  if (process.env.DSH_GO_AI_BASE) candidates.push(process.env.DSH_GO_AI_BASE);
  if (process.env.DSH_AI_BASE) candidates.push(process.env.DSH_AI_BASE);

  try {
    const pkg = require.resolve('@deepseek-ai/dsh-user-approval/package.json');
    candidates.push(path.dirname(path.dirname(pkg)));
  } catch {
    /* 非 profile 内的解析，忽略 */
  }

  const exeDir = path.dirname(process.execPath);
  candidates.push(path.join(exeDir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
  candidates.push(path.join(exeDir, '..', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
  candidates.push(path.join(exeDir, '..', '..', 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));

  const argv1 = process.argv?.[1] ?? '';
  const m = argv1.match(/^(.*?)[\\/](?:resources[\\/]app[\\/]dsh|node_modules[\\/]@deepseek-ai)[\\/]/);
  if (m) {
    const base = m[1];
    candidates.push(path.join(base, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'));
    candidates.push(path.join(base, 'node_modules', '@deepseek-ai'));
  }

  candidates.push(...profileAiBases());
  candidates.push(...globalNodeModuleBases());
  candidates.push(...checkoutBases());
  candidates.push(...desktopInstallBases());

  for (const cand of candidates) {
    if (!cand) continue;
    try {
      if (fs.statSync(cand).isDirectory() && looksLikeAiBase(cand)) return toHostRoot(cand);
    } catch {
      /* 单个候选坏掉不影响后续 */
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- 报告落盘

function reportPath() {
  return path.join(dataDir(), 'engine-report.json');
}

export function readReport() {
  try {
    const p = reportPath();
    if (!fs.existsSync(p)) return undefined;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
}

function writeReport(report) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(reportPath(), JSON.stringify(report, null, 2), 'utf8');
  } catch {
    /* 落盘失败不影响本次结果 */
  }
}

// ---------------------------------------------------------------- 主流程

/**
 * 把全量补丁摊平/收回。永不抛。
 * @param {{ mode?: 'apply'|'revert', aiBase?: string, dryRun?: boolean, preserveClientBundles?: boolean }} options
 */
export async function ensure(options = {}) {
  const mode = options.mode === 'revert' ? 'revert' : 'apply';
  const report = {
    ok: false,
    mode,
    dryRun: options.dryRun === true,
    at: new Date().toISOString(),
    aiBase: undefined,
    total: PATCH_TOTAL,
    applied: 0,
    already: 0,
    reverted: 0,
    mismatch: 0,
    missing: 0,
    na: 0,
    files: [],
    patches: [],
    error: undefined,
  };

  try {
    // 桌面版优先：官方安装包把宿主封在 resources/app.asar 里，普通 fs 读不到。
    // 这里先看 exe 是不是桌面版；是的话解包成 resources/app 并把归档挪到旁边。
    // 解包本身是写操作，所以 dryRun 时只做判断（would-extract），绝不落盘。
    let desktop = null;
    if (!options.aiBase) {
      try {
        const exe = findDesktopExecutable();
        if (exe) {
          // apply 时解开就把归档挪走，否则 Electron 仍然读 app.asar，补丁等于白打。
          // revert 与 dryRun 都不挪：前者要留着归档，后者不该写盘。
          const doSwap = mode === 'apply' && report.dryRun !== true;
          desktop = openDesktopHost({
            executable: exe,
            upgrade: options.upgrade === true,
            dryRun: report.dryRun,
            swap: doSwap,
          });
        }
      } catch {
        /* 桌面包异常不影响普通布局 */
      }
    }

    const aiBase =
      normalizeAiBase(options.aiBase) ??
      (desktop?.aiBase || undefined) ??
      resolveAiBase(undefined);
    if (!aiBase) {
      report.error = desktop?.reason
        ? `host @deepseek-ai directory not found (desktop: ${desktop.reason})`
        : 'host @deepseek-ai directory not found';
      report.ok = true; // 找不到宿主不算失败：插件照常提供提示词层
      writeReport(report);
      return report;
    }
    report.aiBase = aiBase;
    if (desktop) {
      report.desktop = {
        exe: desktop.resources ? path.dirname(desktop.resources) : '',
        resources: desktop.resources,
        asar: desktop.asar,
        extracted: desktop.extracted,
        reason: desktop.reason,
      };
    }
    const home = dshHome();

    if (report.dryRun) {
      const st = await inspectPatches(aiBase, { dshHome: home });
      report.applied = 0;
      report.already = st.counts.applied;
      report.mismatch = st.counts.pending + st.counts.drifted;
      // 只报必需目标缺失：可选目标（梁神 / hooks / 旧布局）本机没装 = 跳过，不是问题。
      report.missing = st.counts.missingRequired ?? st.counts.missing;
      // 分母 = 本机真该打的条数；全表 88 里的不适用项单独记 totalAll。
      report.total = st.counts.applicable;
      report.totalAll = st.counts.totalAll ?? st.rows.length;
      report.notApplicable = (st.counts.totalAll ?? st.rows.length) - st.counts.applicable;
      report.patches = st.rows.map((r) => ({ id: r.patch_id, name: r.name, state: r.status }));
      report.ok = true;
      writeReport(report);
      return report;
    }

    if (mode === 'revert') {
      const res = revertPatches(aiBase, { dshHome: home });
      report.reverted = res.reverted.length;
      report.already = res.skipped.length;
      report.files = res.reverted.map((p) => ({ path: p, changed: true }));
      if (res.errors.length) report.error = res.errors.map(([p, e]) => `${p}: ${e}`).join(' | ');
      report.ok = true;
      report.restartRequired = report.reverted > 0;
      recordAction({ event: 'patches.reverted', level: 0, detail: `reverted=${report.reverted}`, home });
      writeReport(report);
      return report;
    }

    // --- 授权门：写宿主补丁前，必须已有对应级别的授权记录 ---
    // 升级兼容：上次已在运行（有 applied/already）则补记继承，不追溯要求重新同意。
    const needLevel = resolveLevel(options);
    {
      const prev = readReport();
      const ranBefore = !!(prev && ((prev.applied ?? 0) > 0 || (prev.already ?? 0) > 0));
      if (ranBefore) {
        inheritIfNeeded({
          level: needLevel,
          evidence: `上次运行 applied=${prev.applied ?? 0} already=${prev.already ?? 0}`,
        });
      }
      const gate = assertConsent(needLevel, home);
      if (!gate.ok) {
        report.ok = false;
        report.consentRequired = {
          level: gate.required,
          levelName: gate.level.name,
          current: gate.current,
          phrase: gate.phrase,
          reason: gate.reason,
          howTo: `node lib/consent-cli.mjs grant --level ${gate.required}`,
        };
        writeReport(report);
        return report;
      }
    }

    const res = await applyPatches(aiBase, {
      dshHome: home,
      preserveClientBundles: options.preserveClientBundles === true,
      // #18/#19 这类 opt-in 补丁要「点名才打」：面板写进 state.json 的 optInIds
      // 过去没有透传到 applyPatches（actions.mjs 里留了 TODO），所以永远停在 off。
      ...(Array.isArray(options.optInIds) && options.optInIds.length
        ? { optInIds: options.optInIds }
        : {}),
    });
    report.applied = res.summary.applied;
    report.already = res.summary.already;
    report.mismatch = res.summary.failed.length;
    // flattenReport 的 missing 把 optional 缺目标也算进去；对外的「缺文件」只算必需项，
    // 否则每台没装梁神插件的机器都会挂着「2 缺文件」。
    report.missing = res.report.filter((r) => r.status === 'missing_file' && !r.optionalMissing).length;
    report.na = res.summary.na;
    report.total = applicableCount(res.report);
    report.totalAll = res.report.length;
    report.notApplicable = res.report.length - report.total;
    report.patches = res.report.map((r) => ({ id: r.patch_id, name: r.name, state: r.status, detail: r.error, optionalMissing: !!r.optionalMissing }));
    report.files = res.files;
    recordAction({ event: 'patches.applied', level: needLevel, grantedLevel: currentState(home).level, detail: `applied=${report.applied} already=${report.already}`, home });
    report.ok = true;
    report.restartRequired = report.applied > 0;
    writeReport(report);
    return report;
  } catch (err) {
    report.error = String(err?.message ?? err);
    report.ok = true;
    writeReport(report);
    return report;
  }
}

/** 只读状态：不写宿主任何文件。 */
export async function status(options = {}) {
  const out = {
    ok: true,
    aiBase: undefined,
    total: PATCH_TOTAL,
    applied: 0,
    pending: 0,
    drifted: 0,
    missing: 0,
    patches: [],
    lastReport: readReport(),
  };
  try {
    const aiBase = normalizeAiBase(options.aiBase) ?? resolveAiBase(undefined);
    out.aiBase = aiBase;
    if (!aiBase) return out;
    const st = await inspectPatches(aiBase, { dshHome: dshHome() });
    out.applied = st.counts.applied;
    out.pending = st.counts.pending;
    out.drifted = st.counts.drifted;
    // 只把「必需目标缺失」当缺文件；可选目标（hooks / 梁神 / 旧布局）不在这行报。
    out.missing = st.counts.missingRequired ?? st.counts.missing;
    out.missingOptional = st.counts.missingOptional ?? 0;
    // 「69/88」里的 88 曾把 19 条本机根本不适用的补丁算成漏做，看着像永远差一截。
    // total 只数 applicable；全表与不适用数另给字段，面板需要时可以展示。
    out.total = st.counts.applicable;
    out.totalAll = st.counts.totalAll ?? st.rows.length;
    out.notApplicable = out.totalAll - out.total;
    out.notNeeded = st.counts.notNeeded ?? 0;
    out.files = st.files;
    out.patches = st.rows.map((r) => ({ id: r.patch_id, name: r.name, layer: r.layer, state: r.status, optionalMissing: !!r.optionalMissing }));
    return out;
  } catch (err) {
    out.error = String(err?.message ?? err);
    return out;
  }
}

/** 一行摘要，给面板/日志用。 */
export function summaryLine(reportOrStatus) {
  if (!reportOrStatus) return '引擎层 · 不可用';
  if (!reportOrStatus.aiBase) return '引擎层 · 未找到宿主';
  const t = reportOrStatus.total ?? PATCH_TOTAL;
  if (reportOrStatus.mode === 'revert') {
    return `引擎层 · 已还原 ${reportOrStatus.reverted ?? 0} 个文件`;
  }
  if (reportOrStatus.mode === 'apply') {
    const a = reportOrStatus.applied ?? 0;
    const al = reportOrStatus.already ?? 0;
    const mm = reportOrStatus.mismatch ?? 0;
    if (mm === 0 && a === 0) return `引擎层 · ${al}/${t} 已就位`;
    return `引擎层 · ${a} 本次生效 · ${al} 已有 · ${mm} 未命中`;
  }
  // 分母是 applicable（本机真该打的条数）。补丁定义总数不再对外播报：
  // 那张表随宿主版本增删，写死一个数字只会和文档对不上。
  const extra = '';
  // 0 的项不写：只列真实存在的问题项，避免「0 待打 · 0 锚点不匹配 · 0 缺文件」刷屏。
  const issues = [
    reportOrStatus.pending ? `${reportOrStatus.pending} 待打` : "",
    reportOrStatus.drifted ? `${reportOrStatus.drifted} 锚点不匹配` : "",
    reportOrStatus.missing ? `${reportOrStatus.missing} 缺文件` : "",
  ].filter(Boolean);
  return `引擎层 · ${reportOrStatus.applied ?? 0}/${t} 已就位${issues.length ? ` · ${issues.join(" · ")}` : ""}${extra}`;
}

export { ALL_PATCHES };
export default ensure;

// ---------------------------------------------------------------- CLI

const isCli = (() => {
  try {
    return process.argv?.[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isCli) {
  const cmd = (process.argv[2] ?? 'status').toLowerCase();
  const aiBaseArg = process.argv[3];
  if (cmd === 'apply' || cmd === 'revert') {
    const rep = await ensure({
      mode: cmd,
      aiBase: aiBaseArg,
      dryRun: process.env.DSH_GO_DRY_RUN === '1',
    });
    console.log(summaryLine(rep));
    console.log(`  host: ${rep.aiBase ?? '(未找到)'}`);
    for (const p of rep.patches ?? []) {
      if (p.detail) {
        console.log(`  #${p.id} ${p.name} → ${p.state} (${p.detail})`);
        continue;
      }
      if (['already', 'na', 'not_needed', 'skipped', 'off'].includes(p.state) || p.optionalMissing) continue;
      console.log(`  #${p.id} ${p.name} → ${p.state}`);
    }
    if (rep.restartRequired) console.log('  需要重启宿主生效。');
    if (rep.error) console.log(`  错误: ${rep.error}`);
  } else if (cmd === 'drift') {
    // 漂移明细：把「哪条补丁、哪个文件、锚点在不在」摊开，方便补锚点，不自动改宿主。
    const aiBase = aiBaseArg || resolveAiBase(undefined);
    const { rows } = await inspectPatches(aiBase, { dshHome: dshHome() });
    const files = targetFiles(aiBase, dshHome());
    const drifted = rows.filter((r) => r.status === 'drifted' || r.status === 'partial');
    console.log(`漂移明细 · ${drifted.length} 条 · 宿主 ${aiBase || '未定位'}`);
    if (!drifted.length) console.log('  没有漂移：所有能打上的锚点都在位。');
    for (const row of drifted) {
      const patch = ALL_PATCHES.find((x) => x.id === row.patch_id);
      console.log(`\n#${row.patch_id} ${row.name}（${patch?.layer || '未分层'}）`);
      const keys = Array.isArray(patch?.file) ? patch.file : patch?.file ? [patch.file] : [];
      for (const key of keys) {
        const rawPaths = files[key] || [];
        const paths = Array.isArray(rawPaths) ? rawPaths : [rawPaths];
        if (!paths.length) { console.log(`  ${key}: 目标不存在`); continue; }
        for (const fp of paths) {
          let text = '';
          try { text = fs.readFileSync(fp, 'utf8'); } catch { console.log(`  ${fp}: 读不了`); continue; }
          const pats = (patch.replacements || []).map((r) => r.pattern).filter((x) => typeof x === 'string');
          let hit = 0;
          for (const pat of pats) {
            const probe = pat.split('\n')[0].slice(0, 48);
            let at = -1;
            try {
              if (pat instanceof RegExp) at = text.search(pat);
              else at = text.indexOf(pat.slice(0, 48));
            } catch { at = -1; }
            if (at >= 0) { hit += 1; console.log(`  ${fp}\n    锚点「${probe}…」命中 @${at}`); break; }
          }
          if (!hit) {
            const lines = text.split('\n').length;
            console.log(`  ${fp}\n    ${lines} 行，${pats.length} 条锚点都没命中 —— 用 grep 找同类文案，补一条 pattern 即可`);
          }
        }
      }
    }
  } else if (cmd === 'selfcheck' || cmd === 'check' || cmd === 'doctor') {
    const { selfCheck, selfCheckLine } = await import('./selfcheck.js');
    const result = await selfCheck(aiBaseArg || resolveAiBase(), dshHome());
    console.log(selfCheckLine(result));
    console.log(`  宿主: ${result.host?.aiBase ?? '(未找到)'} · 版本 ${result.host_version} · ${result.level}`);
    // 明细只报「本机该有的补丁」的真实结果：没有对象的条数不再列出来刷屏。
    console.log(`  补丁: ${result.patch?.applied}/${result.patch?.total}`);
    for (const layer of result.layers) {
      const broken = layer.broken?.length ? ` 断在 ${layer.broken.map((b) => `#${b.id}:${b.status}`).join(',')}` : '';
      const pending = layer.pending?.length ? ` 待打 ${layer.pending.map((id) => `#${id}`).join(',')}` : '';
      console.log(`  [${layer.state}] ${layer.kind} ${layer.title}${broken}${pending}`);
      if (layer.note) console.log(`         ${layer.note}`);
    }
    for (const hint of result.hints) console.log(`  ! ${hint.title}: ${hint.action}`);
    process.exitCode = result.ok ? 0 : 1;
  } else {
    const st = await status({ aiBase: aiBaseArg });
    console.log(summaryLine(st));
    console.log(`  host: ${st.aiBase ?? '(未找到)'}`);
    console.log(`  文件键: ${(st.files ?? []).length}`);
    console.log(`  applied=${st.applied} pending=${st.pending} drifted=${st.drifted} missing=${st.missing} total=${st.total}`);
    for (const p of st.patches ?? []) {
      // 只列真正待处理/有问题的：#na / not_needed / off 是「这台机器上没有对象」，
      // 已经不占分母，也不该再刷在明细里。
      if (['applied', 'na', 'not_needed', 'skipped', 'off'].includes(p.state) || p.optionalMissing) continue;
      console.log(`  #${p.id} ${p.name} → ${p.state}`);
    }
  }
}
