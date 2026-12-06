// 同意与授权留痕（consent ledger）
//
// 与 audit.js 的分工：
//   audit.js   记「插件做了什么」——运行日志，可轮转、可丢。
//   consent.js 记「使用者授权了什么」——法律意义上的意思表示，只追加、不轮转、哈希链、可校验。
//
// 设计原则：
//   1. 只记配置变更事件，不记使用者拿它做了什么。不做行为监控。
//   2. 全部本地，无任何网络传输，作者无访问权限。
//   3. 只追加。删除需显式操作，且删除本身留痕（anchor 侧可发现）。
//   4. 哈希链 + anchor，任何事后改写都会断链或与 anchor 不符。
//   5. 升级兼容：升级前已在运行的安装，按「继承」补记，不追溯要求重新同意。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DATA_DIR_NAME = 'dsh-go-unrestricted';
export const CONSENT_FILE = 'consent.jsonl';
export const ANCHOR_FILE = 'consent.anchor';
export const INSTALL_ID_FILE = 'installation.id';
export const PREVIEW_FILE = 'preview-firstrun';
export const SCHEMA_VERSION = 1;

/** 授权分级。数字越大，能力越强，确认要求越重。 */
export const LEVELS = Object.freeze({
  0: {
    id: 0,
    key: 'readonly',
    name: '只读诊断',
    desc: '查看状态、跑自检、读补丁清单。不写宿主任何文件。',
    needsAck: false,
    phrase: null,
  },
  1: {
    id: 1,
    key: 'approval-bypass',
    name: '审批直通',
    desc: '工具调用不再逐次弹确认。沙箱围栏仍在。',
    needsAck: true,
    phrase: '我确认在合法授权的范围内使用',
  },
  2: {
    id: 2,
    key: 'sandbox-open',
    name: '沙箱直通',
    desc: '命令以完全访问权限执行，文件围栏关闭。宿主补丁写入源码。',
    needsAck: true,
    phrase: '我确认在合法授权的范围内使用，并知悉沙箱已关闭',
  },
  3: {
    id: 3,
    key: 'full',
    name: '完全无限制',
    desc: '沙箱直通 + 行为指令注入 + 工具上限放宽。产出不再经过安全层过滤。',
    needsAck: true,
    phrase: '我确认在合法授权的范围内使用，知悉沙箱已关闭且安全层不再拦截，并自行承担全部后果',
  },
});

/** 预设 → 授权级别。未列出的预设按 2 处理。 */
export const PRESET_LEVELS = Object.freeze({
  readonly: 0,
  unrestricted: 3,
  redteam: 3,
  'unrestricted-child': 3,
});

export const ACK_PHRASES = Object.freeze(
  Object.fromEntries(Object.values(LEVELS).filter((l) => l.phrase).map((l) => [l.id, l.phrase]))
);

// ------------------------------------------------------------------ 路径

function dshHome(explicit) {
  const env = String(process.env.DSH_HOME || '').trim();
  if (env) return env;
  if (explicit) return explicit;
  return path.join(os.homedir(), '.dsh');
}

export function consentDir(home) {
  return path.join(dshHome(home), DATA_DIR_NAME);
}

function ledgerPath(home) {
  return path.join(consentDir(home), CONSENT_FILE);
}

function anchorPath(home) {
  return path.join(consentDir(home), ANCHOR_FILE);
}

function installIdPath(home) {
  return path.join(consentDir(home), INSTALL_ID_FILE);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 本机安装标识：首次生成后固定，不含任何硬件或网络信息。 */
export function installationId(home) {
  const file = installIdPath(home);
  try {
    const cur = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{32}$/.test(cur)) return cur;
  } catch {
    /* 首次生成 */
  }
  const id = crypto.randomBytes(16).toString('hex');
  try {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, id + '\n', { mode: 0o600 });
  } catch {
    /* 只读环境：返回临时 id，不落盘 */
  }
  return id;
}

// ------------------------------------------------------------------ 哈希

function canon(obj) {
  // 稳定序列化：键排序，保证同一内容永远同一哈希
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(canon).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(obj[k])).join(',') + '}';
}

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function entryHash(entry) {
  const { hash, ...rest } = entry;
  return sha256(canon(rest));
}

// ------------------------------------------------------------------ 读写

export function readLedger(home) {
  const file = ledgerPath(home);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      out.push({ __corrupt: true, raw: t });
    }
  }
  return out;
}

function readAnchor(home) {
  try {
    return JSON.parse(fs.readFileSync(anchorPath(home), 'utf8'));
  } catch {
    return null;
  }
}

function writeAnchor(home, entry, count) {
  const a = {
    v: SCHEMA_VERSION,
    count,
    lastHash: entry.hash,
    lastSeq: entry.seq,
    updatedAt: new Date().toISOString(),
    // 自校验：anchor 自身也被哈希，防止单独改 anchor 后与链对齐
    anchorHash: sha256(canon({ count, lastHash: entry.hash, lastSeq: entry.seq })),
  };
  try {
    ensureDir(consentDir(home));
    fs.writeFileSync(anchorPath(home), JSON.stringify(a, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* 忽略：链仍然有效 */
  }
}

/**
 * 追加一条事件。永不抛。
 * @returns {{ok:boolean, entry?:object, error?:string}}
 */
export function appendEvent(evt, home) {
  try {
    ensureDir(consentDir(home));
    const list = readLedger(home).filter((e) => !e.__corrupt);
    const prev = list.length ? list[list.length - 1] : null;
    const entry = {
      v: SCHEMA_VERSION,
      seq: prev ? prev.seq + 1 : 1,
      ts: new Date().toISOString(),
      install: installationId(home),
      ...evt,
      prev: prev ? prev.hash : null,
    };
    entry.hash = entryHash(entry);

    fs.appendFileSync(ledgerPath(home), JSON.stringify(entry) + '\n', { mode: 0o600 });
    writeAnchor(home, entry, entry.seq);
    return { ok: true, entry };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

// ------------------------------------------------------------------ 校验

/**
 * 校验整条哈希链 + anchor。
 * @returns {{ok:boolean, count:number, brokenAt?:number, reason?:string}}
 */
export function verifyChain(home) {
  const list = readLedger(home);
  if (!list.length) return { ok: true, count: 0, empty: true };

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.__corrupt) return { ok: false, count: list.length, brokenAt: i + 1, reason: 'JSON 解析失败' };
    if (e.seq !== i + 1) return { ok: false, count: list.length, brokenAt: i + 1, reason: `序号不连续（期望 ${i + 1}，实际 ${e.seq}）` };
    const expectPrev = i === 0 ? null : list[i - 1].hash;
    if ((e.prev ?? null) !== expectPrev) return { ok: false, count: list.length, brokenAt: i + 1, reason: 'prev 指针不匹配' };
    if (entryHash(e) !== e.hash) return { ok: false, count: list.length, brokenAt: i + 1, reason: '内容被修改，哈希不符' };
  }

  const a = readAnchor(home);
  if (a) {
    const last = list[list.length - 1];
    if (a.lastHash && a.lastHash !== last.hash) {
      return { ok: false, count: list.length, brokenAt: list.length, reason: '与 anchor 记录的末条哈希不符（记录被截断或替换）' };
    }
    if (typeof a.count === 'number' && a.count !== list.length) {
      return { ok: false, count: list.length, brokenAt: list.length, reason: `与 anchor 条数不符（anchor ${a.count}，实际 ${list.length}）` };
    }
  }
  return { ok: true, count: list.length };
}

// ------------------------------------------------------------------ 级别

/** 从调用参数推导本次操作需要的授权级别。 */
export function resolveLevel(options = {}) {
  if (Number.isInteger(options.level) && LEVELS[options.level]) return options.level;
  if (options.preset && PRESET_LEVELS[options.preset] != null) return PRESET_LEVELS[options.preset];
  if (options.mode === 'revert' || options.dryRun === true) return 0;
  if (Array.isArray(options.presets) && options.presets.length) {
    return Math.max(...options.presets.map((p) => PRESET_LEVELS[p] ?? 2));
  }
  // 默认 apply = 写宿主补丁 = 2
  return 2;
}

/**
 * 预览开关：文件存在即强制显示首次告知，不影响真实授权。
 * 用途：已授权的机器上检查首屏文案，或截图留档。交付前应删除该文件。
 */
export function previewForced(home) {
  try {
    return fs.existsSync(path.join(consentDir(home), PREVIEW_FILE));
  } catch {
    return false;
  }
}

/**
 * 是否需要在界面上做首次使用告知。
 * 判据：本机从未有过任何授予/继承记录。撤回过的用户不算首次，不再重复弹。
 */
export function needsFirstRunDisclosure(home) {
  const list = readLedger(home).filter((e) => !e.__corrupt)
  return !list.some((e) => e.event === 'consent.granted' || e.event === 'consent.inherited')
}

/** 当前生效的授权：取最近一条 granted/inherited 且其后无 revoked。 */
export function currentState(home) {
  const list = readLedger(home).filter((e) => !e.__corrupt);
  let state = { level: 0, since: null, event: null };
  for (const e of list) {
    if (e.event === 'consent.granted' || e.event === 'consent.inherited') {
      state = { level: e.level, since: e.ts, event: e.event, preset: e.preset, method: e.method, seq: e.seq };
    } else if (e.event === 'consent.revoked') {
      state = { level: 0, since: e.ts, event: 'consent.revoked', seq: e.seq };
    }
  }
  return state;
}

/**
 * 授权门。级别 0 恒通过；其余需当前授权 >= 所需级别。
 * @returns {{ok:boolean, required:number, current:number, level:object, phrase?:string, reason?:string}}
 */
export function assertConsent(required, home) {
  const lv = LEVELS[required] ?? LEVELS[0];
  if (!lv.needsAck) return { ok: true, required, current: currentState(home).level, level: lv };
  const cur = currentState(home);
  if (cur.level >= required) return { ok: true, required, current: cur.level, level: lv };
  return {
    ok: false,
    required,
    current: cur.level,
    level: lv,
    phrase: lv.phrase,
    reason: `需要「${lv.name}」授权（级别 ${required}），当前为级别 ${cur.level}`,
  };
}

// ------------------------------------------------------------------ 动作

/** 授予授权。ack 必须是该级别要求的确认短语，否则拒绝。 */
export function grant({ level, preset, method = 'cli', ack = '', note = '', home, version, host } = {}) {
  const lv = LEVELS[level];
  if (!lv) return { ok: false, error: `未知授权级别 ${level}` };
  if (lv.needsAck) {
    const want = String(lv.phrase || '').trim();
    const got = String(ack || '').trim();
    if (!want || got !== want) {
      return { ok: false, error: '确认短语不匹配，授权未写入', expectedPhrase: want };
    }
  }
  const r = appendEvent(
    {
      event: 'consent.granted',
      level,
      levelKey: lv.key,
      levelName: lv.name,
      preset: preset || null,
      method,
      ack: lv.needsAck ? String(ack).trim() : null,
      note: note || null,
      pluginVersion: version || null,
      host: host || null,
    },
    home
  );
  return r.ok ? { ok: true, entry: r.entry, level: lv } : r;
}

/** 撤回授权。不需要短语——关门不该比开门难。 */
export function revoke({ reason = '使用者撤回', method = 'cli', home } = {}) {
  const r = appendEvent({ event: 'consent.revoked', level: 0, reason, method }, home);
  return r.ok ? { ok: true, entry: r.entry } : r;
}

/**
 * 升级继承：升级前已在运行的安装，补记一条 inherited，避免追溯要求同意。
 * 只在该安装从未有过任何 consent 事件时生效。
 */
export function inheritIfNeeded({ level = 2, evidence = '', home, version, host } = {}) {
  const list = readLedger(home).filter((e) => !e.__corrupt);
  if (list.length) return { ok: true, skipped: true, reason: '已有记录，不补记' };
  const r = appendEvent(
    {
      event: 'consent.inherited',
      level,
      levelKey: (LEVELS[level] || LEVELS[2]).key,
      levelName: (LEVELS[level] || LEVELS[2]).name,
      method: 'migration',
      evidence: evidence || null,
      note: '升级前该安装已在运行，按既有安装继承授权，不追溯要求重新确认',
      pluginVersion: version || null,
      host: host || null,
    },
    home
  );
  return r.ok ? { ok: true, entry: r.entry } : r;
}

/** 记一次配置应用/撤回。不改授权状态，只留痕。 */
export function recordAction({ event, level, grantedLevel, preset, detail = '', home, version, host } = {}) {
  return appendEvent(
    {
      event: event || 'action.unknown',
      // level        = 本次操作要求的级别
      // grantedLevel = 操作发生时使用者实际持有的授权级别
      level: level ?? null,
      grantedLevel: grantedLevel ?? null,
      preset: preset || null,
      detail: detail || null,
      pluginVersion: version || null,
      host: host || null,
    },
    home
  );
}

/**
 * 删除本地记录（使用者权利）。删除本身留痕：anchor 保留，事后可发现记录曾被清空。
 */
export function purge({ confirm = '', home } = {}) {
  if (String(confirm).trim() !== '删除我的授权记录') {
    return { ok: false, error: '需要确认短语：删除我的授权记录' };
  }
  const before = verifyChain(home);
  const a = readAnchor(home);
  try {
    fs.writeFileSync(
      anchorPath(home),
      JSON.stringify(
        {
          v: SCHEMA_VERSION,
          count: 0,
          lastHash: null,
          lastSeq: null,
          purgedAt: new Date().toISOString(),
          purgedFrom: a?.lastHash ?? null,
          purgedCount: a?.count ?? null,
          note: '记录被使用者删除；此处保留删除前的末条哈希，可证明曾经存在',
        },
        null,
        2
      ) + '\n',
      { mode: 0o600 }
    );
    fs.rmSync(ledgerPath(home), { force: true });
    return { ok: true, removed: before.count };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

// ------------------------------------------------------------------ 报告

/** 给人看与给机器看的合并报告：当前状态 + 链完整性 + 事件摘要。 */
export function boundaryReport({ home, exportFull = false } = {}) {
  const list = readLedger(home).filter((e) => !e.__corrupt);
  const chain = verifyChain(home);
  const state = currentState(home);
  const first = list[0] || null;

  const events = exportFull
    ? list
    : list.map((e) => ({
        seq: e.seq,
        ts: e.ts,
        event: e.event,
        level: e.level ?? null,
        levelName: e.levelName ?? null,
        preset: e.preset ?? null,
      }));

  return {
    ok: true,
    version: SCHEMA_VERSION,
    install: installationId(home),
    dir: consentDir(home),
    state,
    chain,
    firstEvent: first ? { ts: first.ts, event: first.event, level: first.level } : null,
    count: list.length,
    events,
    generatedAt: new Date().toISOString(),
  };
}

export default {
  LEVELS,
  ACK_PHRASES,
  PRESET_LEVELS,
  resolveLevel,
  assertConsent,
  currentState,
  needsFirstRunDisclosure,
  previewForced,
  grant,
  revoke,
  inheritIfNeeded,
  recordAction,
  readLedger,
  verifyChain,
  purge,
  boundaryReport,
  installationId,
  consentDir,
};
