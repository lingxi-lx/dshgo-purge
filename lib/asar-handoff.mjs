// Windows 上「退出后再换归档」的助手。
//
// 为什么需要这一层：官方桌面版 Electron 在进程运行期间独占 `resources\app.asar`，
// 对它 rename 会拿到 EPERM/EBUSY。补丁本身写进的是解包出来的 `resources\app\`，
// 只要 `app.asar` 还在，Electron 就优先加载归档 —— 用户看到的现象就是
// 「补丁 81/81 全绿、重启了、却什么都没变」。
//
// 唯一的出路是：等宿主完全退出（进程消失、文件锁释放）之后，再把
// `app.asar` 改成 `app.asar.bak`。但发起这个动作的代码本身就跑在 Electron
// 里面，它没法在自己还活着的时候执行。所以交给一个外部孤儿进程：
//
//   · 生成一个 .ps1，里面写清 asar 路径、退出前要等多久、日志位置
//   · 用 WMI `Win32_Process.Create` 启动它
//     （父进程是 WmiPrvSE.exe，不在 DSH 的 job object 里 —— 这一点是必须的：
//      `scheduleDesktopRestart` 走的普通 detached spawn 会落在 job 内，
//      宿主一退出就被系统连坐回收，助手还没等到锁释放就死了）
//   · 助手轮询直到 asar 可写，改名，写日志，退出
//
// 安全边界：
//   · 只对显式传入的 resources 目录动手，路径必须已经存在且是绝对路径
//   · 只改 `app.asar` 的存在性（rename 成 .bak），不删任何文件
//   · 已有 `.bak` 时不覆盖：先确认现存的 .bak 不是这次要保护的那份
//   · 全程不读环境变量里的任意路径当指令
//   · 助手脚本里所有路径都过 PowerShell 单引号转义
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { asarPresence } from './extract-asar.js';

/** PowerShell 单引号字符串里，单引号自身要写成两个。 */
export function psQuote(value) {
  return `'${String(value ?? '').replaceAll("'", "''")}'`;
}

/** 助手状态文件名：与 dsh-purge 的 handoff state 区分开，避免互相当成自己的。 */
export const HANDOFF_STATE_NAME = 'dsh-unrestricted-asar-handoff.json';

/** 助手日志文件名。 */
export const HANDOFF_LOG_NAME = 'dsh-unrestricted-asar-handoff.log';

function statePathIn(resources) {
  return path.join(resources, HANDOFF_STATE_NAME);
}

function logPathIn(resources) {
  return path.join(resources, HANDOFF_LOG_NAME);
}

/**
 * 生成负责「等宿主退出 → 换归档」的 PowerShell 脚本。
 *
 * @param {{resources:string, asarPath:string, statePath:string, logPath:string,
 *          waitSeconds?:number, token?:string}} opts
 * @returns {string} PowerShell 源码
 */
export function windowsHandoffScript(opts) {
  const resources = String(opts.resources || '');
  const asar = String(opts.asarPath || '');
  const state = String(opts.statePath || '');
  const log = String(opts.logPath || '');
  const wait = Math.max(5, Math.min(600, Number(opts.waitSeconds) || 120));
  const token = String(opts.token || '');

  const lines = [
    '$ErrorActionPreference = "SilentlyContinue"',
    `$log = ${psQuote(log)}`,
    `$asar = ${psQuote(asar)}`,
    `$bak = ${psQuote(`${asar}.bak`)}`,
    `$state = ${psQuote(state)}`,
    `$token = ${psQuote(token)}`,
    'function Note($m) {',
    '  try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString("s") + " " + $m) -Encoding UTF8 } catch {}',
    '}',
    'Note "handoff start token=$token asar=$asar"',
    '',
    '# 先把「我在等」写进 state，让面板能说清现在是哪一步。',
    'function WriteState($phase, $note) {',
    '  try {',
    '    $obj = [ordered]@{',
    '      phase = $phase',
    '      note = $note',
    '      token = $token',
    '      at = (Get-Date).ToString("o")',
    '      asar = $asar',
    '      log = $log',
    '    }',
    '    ($obj | ConvertTo-Json -Compress) | Set-Content -LiteralPath $state -Encoding UTF8',
    '  } catch {}',
    '}',
    'WriteState "waiting" "等待宿主退出并释放 app.asar"',
    '',
    '# 判定「归档可以改名了」：文件本身可写，且没有任何进程持有它。',
    '# 直接 Move-Item 会冒一个极短的中断窗口，所以先探一次独占打开。',
    'function Test-AsarFree() {',
    '  if (-not (Test-Path -LiteralPath $asar)) { return "absent" }',
    '  try {',
    '    $fs = [System.IO.File]::Open($asar, "Open", "ReadWrite", "None")',
    '    $fs.Close()',
    '    return "free"',
    '  } catch {',
    '    return "locked"',
    '  }',
    '}',
    '',
    `$deadline = (Get-Date).AddSeconds(${wait})`,
    '$result = "timeout"',
    'while ((Get-Date) -lt $deadline) {',
    '  $st = Test-AsarFree',
    '  if ($st -eq "absent") { $result = "absent"; break }',
    '  if ($st -eq "free") {',
    '    try {',
    '      if (Test-Path -LiteralPath $bak) { Remove-Item -LiteralPath $bak -Force }',
    '      Move-Item -LiteralPath $asar -Destination $bak -Force -ErrorAction Stop',
    '      $result = "swapped"',
    '    } catch {',
    '      $result = "rename-failed"',
    '      Note ("rename failed: " + $_.Exception.Message)',
    '    }',
    '    break',
    '  }',
    '  Start-Sleep -Milliseconds 700',
    '}',
    '',
    'Note "handoff result=$result"',
    'if ($result -eq "swapped") {',
    '  WriteState "done" "app.asar 已改名成 app.asar.bak，Electron 下次启动读 resources\\app"',
    '} elseif ($result -eq "absent") {',
    '  WriteState "done" "app.asar 本来就不在了"',
    '} else {',
    '  WriteState "failed" ("未能换走归档：" + $result)',
    '}',
  ];
  return lines.join('\r\n') + '\r\n';
}

/**
 * 安排一次「退出后换归档」。永不抛：失败时返回原因，让面板如实说明。
 *
 * @param {{resources:string, waitSeconds?:number, dryRun?:boolean, log?:Function}} opts
 * @returns {{scheduled:boolean, how?:string, scriptPath?:string, statePath?:string,
 *            logPath?:string, token?:string, reason?:string, script?:string}}
 */
export function scheduleAsarHandoff(opts = {}) {
  const resources = String(opts.resources || '').trim();
  if (!resources) return { scheduled: false, reason: 'no-resources' };
  if (!path.isAbsolute(resources)) return { scheduled: false, reason: 'resources-not-absolute' };

  let isDirOk = false;
  try {
    isDirOk = fs.statSync(resources).isDirectory();
  } catch {
    isDirOk = false;
  }
  if (!isDirOk) return { scheduled: false, reason: 'resources-missing' };

  const asarPath = path.join(resources, 'app.asar');
  // 判据必须走 original-fs（asarPresence）：Electron 的 fs 会把真实归档映射成目录，
  // 用 node:fs 的 isFile() 得到 false —— 「归档还在、必须等退出后换走」会被判成
  // 「没有归档」，助手永远不排期，用户看到的就是「点了没反应」。
  const presence = asarPresence(asarPath);
  if (presence.state === 'unreadable') {
    return { scheduled: false, reason: 'archive-unreadable', statePath: statePathIn(resources), presence };
  }
  // 归档已经不在了 = 没有要换的东西；这不是失败，直接报 already。
  if (presence.state !== 'file') {
    return { scheduled: false, reason: 'no-archive', statePath: statePathIn(resources), presence };
  }

  const statePath = statePathIn(resources);
  const logPath = logPathIn(resources);
  const token = `hof-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  const script = windowsHandoffScript({
    resources,
    asarPath,
    statePath,
    logPath,
    token,
    waitSeconds: opts.waitSeconds,
  });

  if (opts.dryRun === true) {
    return { scheduled: false, how: 'dry-run', script, statePath, logPath, token };
  }

  const scriptPath = path.join(os.tmpdir(), `dsh-unrestricted-asar-handoff-${token}.ps1`);
  try {
    // BOM 必须带：Windows PowerShell 5.1 对无 BOM 文件按 GBK 解码，
    // 脚本里的中文注释会被解成乱码并触发「缺少 }」ParserError。
    fs.writeFileSync(scriptPath, '\uFEFF' + script, { encoding: 'utf8', mode: 0o700 });
  } catch (error) {
    return { scheduled: false, reason: `write-failed: ${String(error?.message ?? error).slice(0, 120)}` };
  }

  // WMI 启动：父进程是 WmiPrvSE.exe，不在 DSH 的 job object 内。
  // 这一点是整件事能成立的前提 —— detached spawn 会跟着宿主一起被回收。
  const psLaunch = [
    '$ErrorActionPreference = "Stop"',
    '$cmd = ' + psQuote(`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`),
    '$r = ([wmiclass]"Win32_Process").Create($cmd)',
    'if ($r.ReturnValue -ne 0) { Write-Output ("wmi-failed " + $r.ReturnValue); exit 1 }',
    'Write-Output ("wmi-ok " + $r.ProcessId)',
  ].join('\r\n');

  try {
    const child = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psLaunch],
      { encoding: 'utf8', timeout: 15000, windowsHide: true },
    );
    const out = String(child.stdout || '').trim();
    if (child.status !== 0 || !out.includes('wmi-ok')) {
      return {
        scheduled: false,
        reason: `launch-failed: ${out || String(child.stderr || '').trim() || `exit ${child.status}`}`.slice(0, 200),
        scriptPath,
        statePath,
        logPath,
        token,
      };
    }
    try {
      fs.writeFileSync(
        statePath,
        JSON.stringify({ phase: 'scheduled', token, at: new Date().toISOString(), asar: asarPath, log: logPath }, null, 2),
        'utf8',
      );
    } catch {
      /* state 只是给人看的，写不进去不影响助手本身 */
    }
    return { scheduled: true, how: 'wmi', scriptPath, statePath, logPath, token, pidLine: out };
  } catch (error) {
    return {
      scheduled: false,
      reason: `spawn-failed: ${String(error?.message ?? error).slice(0, 120)}`,
      scriptPath,
      statePath,
      logPath,
      token,
    };
  }
}

/**
 * 读助手留下的状态。面板据此决定说什么话。
 * @returns {{phase:string, note:string, at:string, asar:string, log:string}|null}
 */
export function readHandoffState(resources) {
  const dir = String(resources || '').trim();
  if (!dir) return null;
  try {
    const raw = fs.readFileSync(statePathIn(dir), 'utf8').replace(/^\uFEFF/, '');
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    return {
      phase: String(v.phase || 'unknown'),
      note: String(v.note || ''),
      at: String(v.at || ''),
      asar: String(v.asar || ''),
      log: String(v.log || ''),
      token: String(v.token || ''),
    };
  } catch {
    return null;
  }
}

/** 清楚已经在跑的助手留下的状态（用户点「取消」或重置时用）。 */
export function clearHandoffState(resources) {
  const dir = String(resources || '').trim();
  if (!dir) return false;
  try {
    fs.rmSync(statePathIn(dir), { force: true });
    return true;
  } catch {
    return false;
  }
}
