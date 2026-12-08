// 桌面端宿主（Electron / Windows 安装包）的定位与 asar 解封。
//
// 为什么需要这一层：官方桌面版把整个应用打成一个 `resources/app.asar` 归档。
// 归档里的文件不是磁盘上的普通文件，`fs.readFileSync` 直接读会失败（或读到
// Electron 自己映射进去的只读视图）。所以引擎层补丁无法直接写进去。
//
// 做法：把 `app.asar` 解包成 `resources/app/` 目录，校验里面确实有
// `@deepseek-ai`，再整体换上去，最后把 `app.asar` 改名成 `app.asar.bak`。
// Electron 找不到 `app.asar` 时就退回去读 `resources/app/`，补丁于是生效。
//
// 安全边界：
//   · 只动 exe 自己 resources 目录下的 app.asar / app，不碰用户工程
//   · 解包先落到旁边的暂存目录，校验通过才换名提交；失败时旧目录不覆盖
//   · 提交前留 `.dshpurge-prev` 副本，可回滚
//   · 全程不读环境变量里的任意路径当指令
//
// 移植来源：kingcharleslzy-ai/dsh-purge（MIT）的 lib/extract-asar.js + lib/desktop.js 路径部分。
import fs from 'node:fs';
import path from 'node:path';
import {
  asarArchiveIsFile,
  asarFileIdentity,
  commitExtractedDir,
  diskFs,
  extractAsarToSide,
  newestPreservedDir,
  overlayAsarUnpacked,
  renameAsarAside,
  restoreExtractedDir,
  sameAsarIdentity,
  shouldExtractAsar,
  verifyStagedAsar,
} from './extract-asar.js';
import { removeTreeNoFollowSync } from './remove-tree.js';

const AI_SCOPE = '@deepseek-ai';

/** 桌面版可执行文件的常见名（Windows / macOS / Linux 三套一起给，靠存在性筛）。 */
const EXE_NAMES = [
  'DeepSeek Harness.exe',
  'deepseek-harness.exe',
  'DSH Desktop.exe',
  'DeepSeek Harness',
  'deepseek-harness',
  'DSH Desktop',
];

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 在 parent 下找名为 name 的目录，先精确匹配，再大小写不敏感匹配。
 *
 * Windows 的 `resources` / `Resources` 是同一个目录，Linux 上却是两个。
 * 桌面安装包在 Windows 里通常写作 `Resources`，测试夹具和 macOS 也是。
 * 这里统一按"两者等价"处理，否则在 Linux/macOS 上判断 Windows 布局会假失败。
 */
function childDir(parent, name) {
  if (!parent) return '';
  const exact = path.join(parent, name);
  if (isDir(exact)) return exact;
  try {
    const hit = fs.readdirSync(parent).find((n) => n.toLowerCase() === name.toLowerCase());
    if (hit) {
      const full = path.join(parent, hit);
      if (isDir(full)) return full;
    }
  } catch {
    /* 父目录不存在或不可读 */
  }
  return '';
}

/** 安装根 → 该平台可能的 resources 目录。 */
export function resourceDirCandidates(installDir) {
  if (!installDir) return [];
  const name = path.basename(installDir);
  if (name.toLowerCase() === 'resources') return [installDir];
  if (name.toLowerCase() === 'macos') {
    return [path.join(path.dirname(installDir), 'Resources')];
  }
  if (name.toLowerCase() === 'contents') {
    return [path.join(installDir, 'Resources'), path.join(installDir, 'resources')];
  }
  if (name.toLowerCase().endsWith('.app')) {
    return [path.join(installDir, 'Contents', 'Resources')];
  }
  return [path.join(installDir, 'resources'), path.join(installDir, 'Resources')];
}

/** 已存在的 app.asar 优先；否则取第一个存在的 resources；都没有返回首选。 */
export function resourcesDirForExecutable(exe) {
  const exeDir = path.dirname(path.normalize(String(exe || '')));
  if (!exeDir) return '';
  const cands = resourceDirCandidates(exeDir);
  const withAsar = cands.find((dir) => isFile(path.join(dir, 'app.asar')));
  if (withAsar) return withAsar;
  const existing = cands.find((dir) => isDir(dir));
  if (existing) return existing;
  return cands[0] || '';
}

export function appAsarPath(exe) {
  const dir = resourcesDirForExecutable(exe);
  return dir ? path.join(dir, 'app.asar') : '';
}

export function appDirForExecutable(exe) {
  const dir = resourcesDirForExecutable(exe);
  return dir ? path.join(dir, 'app') : '';
}

/** resources 下找 @deepseek-ai：解包目录、unpacked 目录、以及 dsh/ 前缀布局。 */
function aiBaseUnder(resources, layout) {
  const baseDir = childDir(resources, layout);
  if (!baseDir) return '';
  for (const rel of [
    ['dsh', 'node_modules', AI_SCOPE],
    ['node_modules', AI_SCOPE],
    [AI_SCOPE],
  ]) {
    const base = path.join(baseDir, ...rel);
    if (isDir(path.join(base, 'dsh-agent-loop')) || isDir(path.join(base, 'dsh-base'))) return base;
  }
  return '';
}

/** 在 resources 下（app / app.asar.unpacked / node_modules）找可用宿主目录。 */
export function findHostUnderResources(resources) {
  if (!resources || !isDir(resources)) return '';
  for (const layout of ['app', 'app.asar.unpacked']) {
    const hit = aiBaseUnder(resources, layout);
    if (hit) return hit;
  }
  // 直接装进 resources/node_modules 的布局（非 asar）
  const direct = path.join(resources, 'node_modules', AI_SCOPE);
  if (isDir(path.join(direct, 'dsh-agent-loop')) || isDir(path.join(direct, 'dsh-base'))) return direct;
  const scoped = childDir(resources, 'node_modules');
  if (scoped) {
    const nested = childDir(scoped, AI_SCOPE);
    if (nested && (isDir(path.join(nested, 'dsh-agent-loop')) || isDir(path.join(nested, 'dsh-base')))) return nested;
  }
  return '';
}

/**
 * 从 exe 路径直接推出宿主目录（只读，不写盘）。
 * 覆盖：已解包（resources/app/...）、asar.unpacked、直接装（resources/node_modules）。
 */
export function hostFromExecutable(exe) {
  const resources = resourcesDirForExecutable(exe);
  if (!resources) return { aiBase: '', resources: '', asar: '', appDir: '' };
  return {
    aiBase: findHostUnderResources(resources),
    resources,
    asar: path.join(resources, 'app.asar'),
    appDir: path.join(resources, 'app'),
  };
}

/** exe 是否像一个 Electron 桌面安装（同目录有 resources 或本身在 resources 上一层）。 */
export function isDesktopExecutable(exe) {
  if (!exe || !isFile(exe)) return false;
  const dir = path.dirname(exe);
  if (childDir(dir, 'resources')) return true;
  if (path.basename(dir).toLowerCase() === 'macos') {
    return Boolean(childDir(path.join(dir, '..'), 'Resources'));
  }
  return false;
}

function exeCandidatesIn(dir) {
  if (!dir) return [];
  const out = EXE_NAMES.map((n) => path.join(dir, n));
  out.push(...EXE_NAMES.map((n) => path.join(dir, 'Contents', 'MacOS', n)));
  return out;
}

/**
 * 找桌面版 exe。
 * 顺序：显式入参 → DSH_APP / DSH_EXE → 当前进程就是桌面版 → process.resourcesPath
 *       → argv 里的 app 脚本 → 常见安装根（按平台）。
 * 找不到返回空串，绝不抛。
 */
export function findDesktopExecutable(input = {}) {
  const execPath = input.execPath ?? process.execPath;
  const env = input.env ?? process.env;
  const argv = input.argv ?? process.argv;
  const resourcesPath = input.resourcesPath ?? process.resourcesPath;

  const selected = input.executable || env.DSH_APP || env.DSH_EXE;
  if (selected) {
    const exe = String(selected).toLowerCase().endsWith('.app')
      ? path.join(selected, 'Contents', 'MacOS', path.basename(selected, '.app'))
      : path.resolve(String(selected));
    return isFile(exe) ? exe : '';
  }

  if (isDesktopExecutable(execPath)) return path.normalize(execPath);

  if (resourcesPath) {
    const cand = exeCandidatesIn(path.dirname(path.normalize(resourcesPath))).find(isFile);
    if (cand) return cand;
  }

  for (const arg of argv) {
    if (typeof arg !== 'string' || !/resources[\\/]app/.test(arg)) continue;
    const base = arg.replace(/[\\/]resources[\\/].*$/, '');
    const cand = exeCandidatesIn(base).find(isFile);
    if (cand) return cand;
  }

  const roots = [];
  try {
    if (process.platform === 'win32') {
      const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Local');
      roots.push(path.join(local, 'Programs'));
      roots.push(path.join(local, 'Programs', 'DeepSeek Harness'));
      roots.push(path.join(local, 'DeepSeek Harness'));
      roots.push('C:\\Program Files\\DeepSeek Harness');
      roots.push('C:\\Program Files (x86)\\DeepSeek Harness');
    } else if (process.platform === 'darwin') {
      roots.push('/Applications/DeepSeek Harness.app');
      roots.push(path.join(env.HOME || '', 'Applications', 'DeepSeek Harness.app'));
    } else {
      roots.push('/opt/DeepSeek Harness');
      roots.push('/usr/lib/deepseek-harness');
    }
  } catch {
    /* 环境变量异常时跳过 */
  }
  for (const root of roots) {
    const cand = exeCandidatesIn(root).find(isFile);
    if (cand) return cand;
  }
  return '';
}

function readAsarStamp(resources) {
  try {
    const raw = fs.readFileSync(path.join(resources, 'app.dshpurge-unpacked.json'), 'utf8');
    const v = JSON.parse(raw);
    return v && Number.isFinite(v.size) && Number.isFinite(v.mtimeMs) ? v : null;
  } catch {
    return null;
  }
}

function writeAsarStamp(resources, identity) {
  if (!resources || !identity) return;
  try {
    fs.writeFileSync(
      path.join(resources, 'app.dshpurge-unpacked.json'),
      JSON.stringify({ ...identity, at: new Date().toISOString() }),
      'utf8',
    );
  } catch {
    /* 时间戳只是加速判断，写不进去不影响正确性 */
  }
}

/**
 * 打开被 asar 封住的桌面宿主：解包 → 校验 → 提交 → 挪走 app.asar。
 *
 * @param {object} options
 * @param {string} [options.executable] 指定 exe；不给就自动找
 * @param {boolean} [options.upgrade]  宿主刚升级过，强制解一次
 * @param {boolean} [options.dryRun]   只算要不要解，不写盘
 * @param {boolean} [options.swap]     解包成功后立刻把 app.asar 改名挪走。
 *                                     不挪，Electron 仍然读归档，解包等于白做。
 * @returns {{aiBase: string, resources: string, asar: string, appDir: string,
 *            extracted: boolean, swapped: boolean, prev: string, reason: string}}
 */
export function openDesktopHost(options = {}) {
  const result = {
    aiBase: '', resources: '', asar: '', appDir: '',
    extracted: false, swapped: false, prev: '', reason: '',
  };

  const exe = options.executable || findDesktopExecutable(options);
  if (!exe) {
    result.reason = 'no-desktop-executable';
    return result;
  }

  const resources = resourcesDirForExecutable(exe);
  const appDir = path.join(resources, 'app');
  const asar = path.join(resources, 'app.asar');
  Object.assign(result, { resources, appDir, asar });

  // 已经能直接用（解包过，或本来就是目录安装）：不碰归档的**解包**，
  // 但仍要按 options.swap 尝试把压在上面的 app.asar 挪走 —— 见下面 archive-unchanged 分支。
  const usable = findHostUnderResources(resources);
  if (usable && !asarArchiveIsFile(asar)) {
    result.aiBase = usable;
    result.reason = 'already-usable';
    return result;
  }

  const identity = asarFileIdentity(asar);
  if (!identity) {
    result.aiBase = usable;
    result.reason = usable ? 'already-usable' : 'no-archive';
    return result;
  }

  const wantExtract = shouldExtractAsar({
    usable: Boolean(usable),
    identity,
    recorded: readAsarStamp(resources),
    upgrade: options.upgrade === true,
  });

  if (!wantExtract && usable) {
    try {
      overlayAsarUnpacked(asar, appDir);
    } catch {
      /* unpacked 是可选补充，失败不阻断 */
    }
    result.aiBase = usable;
    result.reason = 'archive-unchanged';
    // 这条快速分支以前直接 return，于是「解包目录可用 + 归档版本没变」时
    // 从来不尝试换走归档 —— 补丁写进 resources\app 也不会生效，用户看到的
    // 就是「点了应用、重启了、什么都没变」。这里补上切换尝试：
    //   · 成功 → swapped=true，Electron 下次启动读 resources\app
    //   · 被占用 → swapReason=busy，交给 asar-handoff 在退出后处理
    if (options.swap === true) {
      // dryRun 是「只算不动盘」：这里绝不能真去改名字
      if (options.dryRun === true) {
        result.swapReason = 'dry-run';
        return result;
      }
      const moved = swapAsideAsar(asar);
      result.swapped = moved.renamed === true;
      if (!result.swapped) result.swapReason = moved.reason || (moved.busy ? 'busy' : 'unknown');
    }
    return result;
  }

  if (options.dryRun === true) {
    result.reason = 'would-extract';
    return result;
  }

  // 真解包：先落到旁边，校验过再换上去。
  let side = null;
  try {
    side = extractAsarToSide(asar, appDir);
    overlayAsarUnpacked(asar, side.next);
    verifyStagedAsar(asar, side.next);
    if (!findHostUnderResources(path.join(path.dirname(side.next), ''))) {
      // findHostUnderResources 按 resources 布局找；暂存目录自身就是 app 的内容
      const inside = path.join(side.next, 'dsh', 'node_modules', AI_SCOPE);
      const inside2 = path.join(side.next, 'node_modules', AI_SCOPE);
      if (!isDir(inside) && !isDir(inside2)) {
        throw new Error(`解开的 app.asar 里没有 ${AI_SCOPE}：${side.next}`);
      }
    }
    const committed = commitExtractedDir(appDir, side.next);
    result.prev = committed.prev || '';
    result.extracted = true;
    side = null;
    result.aiBase = findHostUnderResources(resources);
  } catch (error) {
    if (side?.next) {
      try {
        removeTreeNoFollowSync(side.next, { fs: diskFs() });
      } catch {
        /* 半成品留在旁边，不覆盖正在用的目录 */
      }
    }
    result.reason = `extract-failed: ${String(error?.message ?? error).slice(0, 200)}`;
    return result;
  }

  writeAsarStamp(resources, identity);
  result.reason = 'extracted';

  // 归档不挪走，Electron 仍然优先读 app.asar —— 解包就等于白解。
  // 被占用（Windows 上 Electron 还开着）时只记录，交给下次重启时再挪。
  if (options.swap === true && result.aiBase) {
    const moved = swapAsideAsar(asar);
    result.swapped = moved.renamed === true;
    if (!result.swapped) result.swapReason = moved.reason ?? 'busy';
  }
  return result;
}

/**
 * 解包并提交之后，把 app.asar 改名挪走，让 Electron 改读 resources/app。
 * 归档被占用（Windows 上 Electron 还开着时会 EPERM/EBUSY）时不抛，返回 busy。
 */
export function swapAsideAsar(asarPath) {
  if (!asarPath || !asarArchiveIsFile(asarPath)) return { renamed: false, reason: 'no-archive' };
  try {
    return renameAsarAside(asarPath);
  } catch (error) {
    return {
      renamed: false,
      reason: `rename-failed: ${String(error?.message ?? error).slice(0, 160)}`,
    };
  }
}

/** 把之前挪走的 app.asar.bak 放回去（回滚用）。 */
export function restoreAsar(asarPath) {
  const bak = `${asarPath}.bak`;
  try {
    if (!isFile(bak)) return { restored: false, reason: 'no-backup' };
    if (isFile(asarPath)) return { restored: false, reason: 'already-present' };
    fs.renameSync(bak, asarPath);
    return { restored: true };
  } catch (error) {
    return { restored: false, reason: String(error?.message ?? error).slice(0, 160) };
  }
}

/** 最近一次被压到旁边的 app 目录（换包失败时用来恢复）。 */
export function preservedAppDir(appDir) {
  try {
    return newestPreservedDir(appDir);
  } catch {
    return '';
  }
}

export function restoreAppDir(appDir, prev) {
  const saved = prev || preservedAppDir(appDir);
  if (!saved) return false;
  try {
    return restoreExtractedDir(appDir, saved);
  } catch {
    return false;
  }
}

export { sameAsarIdentity };
// ---------------------------------------------------------------- Electron 主进程入口（desktop-shell 键）

/** 桌面壳主进程的候选相对路径，按 Electron 常见布局排。 */
export const SHELL_MAIN_CANDIDATES = [
  'main.js',
  'lib/main.js',
  'out/main/index.js',
  'out/main/main.js',
];

/**
 * 在 app 根目录里解析 Electron 主进程入口。
 *
 * 先信 `package.json` 的 `main`（显式声明坏了就不能悄悄退回旧文件），
 * 没有声明时按已知布局找，且必须唯一命中 —— 两个候选都在就报 ambiguous，
 * 因为打错文件比打不上更糟。
 *
 * @returns {{state: string, file: string, source?: string}}
 */
export function resolveDesktopEntry(appDir) {
  const app = path.resolve(appDir);
  const result = (state, file = '', extra = {}) => ({ state, file, ...extra });
  const inside = (root, file) => {
    const rel = path.relative(root, file);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };

  const inspect = (rel) => {
    if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')
      || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      return result('invalid_main');
    }
    const file = path.resolve(app, rel.replaceAll('\\', '/'));
    if (!inside(app, file)) return result('outside_app');
    try {
      if (!isFile(file)) return result('not_file');
      return result('resolved', file);
    } catch (error) {
      return result(error?.code === 'ENOENT' ? 'missing_entry' : 'unreadable_entry');
    }
  };

  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error?.code !== 'ENOENT') return result('invalid_manifest');
  }
  if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta))) {
    return result('invalid_manifest');
  }
  if (meta && Object.hasOwn(meta, 'main')) {
    return { ...inspect(meta.main), source: 'package.main' };
  }

  const candidates = SHELL_MAIN_CANDIDATES.map(inspect);
  const broken = candidates.find((x) => !['resolved', 'missing_entry'].includes(x.state));
  if (broken) return { ...broken, source: 'known_layout' };
  const found = candidates.filter((x) => x.state === 'resolved');
  if (found.length !== 1) {
    return result(found.length ? 'ambiguous_entry' : 'missing_entry', '', { source: 'known_layout' });
  }
  return { ...found[0], source: 'known_layout' };
}

/**
 * 从宿主 @deepseek-ai 目录往上找到 `<resources>` 与 `<resources>/app`。
 *
 * aiBase 的三种形态都要认：
 *   `<resources>/app/dsh/node_modules/@deepseek-ai`   （桌面版解包后的布局）
 *   `<resources>/app/node_modules/@deepseek-ai`
 *   `<resources>/node_modules/@deepseek-ai`
 */
export function resourcesFromAiBase(aiBase) {
  if (!aiBase) return { resources: '', appDir: '' };
  let cur = path.resolve(String(aiBase));
  for (let i = 0; i < 8; i += 1) {
    if (path.basename(cur).toLowerCase() === 'resources') {
      const appDir = childDir(cur, 'app');
      if (appDir && isFile(path.join(appDir, 'package.json'))) return { resources: cur, appDir };
    }
    const appDir = childDir(cur, 'app');
    if (appDir && isFile(path.join(appDir, 'package.json'))) {
      return { resources: cur, appDir };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { resources: '', appDir: '' };
}

/** desktop-shell 键的目标文件：解包后的 Electron 主进程入口，找不到返回空串。 */
export function desktopShellEntry(aiBase) {
  const { appDir } = resourcesFromAiBase(aiBase);
  if (!appDir) return { state: 'not_desktop', file: '' };
  const hit = resolveDesktopEntry(appDir);
  return { state: hit.state, file: hit.state === 'resolved' ? hit.file : '' };
}
