#!/usr/bin/env node
// 授权账本命令行：查看、授予、撤回、校验、导出、删除。
//
//   node lib/consent-cli.mjs status
//   node lib/consent-cli.mjs levels
//   node lib/consent-cli.mjs grant --level 2            # 交互式确认
//   node lib/consent-cli.mjs grant --level 3 --ack "…"  # 非交互（脚本/CI）
//   node lib/consent-cli.mjs revoke --reason "…"
//   node lib/consent-cli.mjs verify
//   node lib/consent-cli.mjs export --out consent.json
//   node lib/consent-cli.mjs purge --confirm "删除我的授权记录"
import fs from 'node:fs';
import c from './consent.js';

const argv = process.argv.slice(2);
const cmd = (argv[0] || 'status').toLowerCase();

function flag(name, dflt = '') {
  const i = argv.indexOf('--' + name);
  if (i === -1) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : 'true';
}

function has(name) {
  return argv.includes('--' + name);
}

const line = (s = '') => console.log(s);

function printStatus() {
  const rep = c.boundaryReport();
  const st = rep.state;
  const lv = c.LEVELS[st.level] || c.LEVELS[0];

  line('');
  line('  授权状态  ' + lv.name + '（级别 ' + st.level + '）');
  if (st.since) line('  生效自    ' + st.since + (st.method ? '  方式 ' + st.method : ''));
  line('  安装标识  ' + rep.install);
  line('  记录条数  ' + rep.count);
  line('  链完整性  ' + (rep.chain.ok ? '完好' : '异常 — ' + rep.chain.reason + '（第 ' + rep.chain.brokenAt + ' 条）'));
  if (rep.firstEvent) line('  首次记录  ' + rep.firstEvent.ts + '  ' + rep.firstEvent.event);
  line('  存储位置  ' + rep.dir);
  line('');

  if (rep.events.length) {
    line('  最近事件');
    for (const e of rep.events.slice(-8)) {
      line('    #' + e.seq + '  ' + e.ts.slice(0, 19).replace('T', ' ') + '  ' + e.event + (e.levelName ? '  ' + e.levelName : '') + (e.preset ? '  ' + e.preset : ''));
    }
    line('');
  }
}

function printLevels() {
  line('');
  for (const k of Object.keys(c.LEVELS)) {
    const l = c.LEVELS[k];
    line('  ' + l.id + '  ' + l.name.padEnd(6, '　') + '  ' + l.desc);
    if (l.phrase) line('       确认短语：' + l.phrase);
  }
  line('');
}

async function interactiveAck(lv) {
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    line('');
    line('  ── ' + lv.name + '（级别 ' + lv.id + '）──');
    line('  ' + lv.desc);
    line('');
    line('  这会改变本机行为。请确认你已阅读 DISCLAIMER.md，');
    line('  并且只对你有合法权限的对象与环境使用。');
    line('');
    line('  请输入确认短语：');
    line('  ' + lv.phrase);
    line('');
    const ans = await rl.question('  > ');
    return ans;
  } finally {
    rl.close();
  }
}

const main = async () => {
  switch (cmd) {
    case 'status':
      printStatus();
      return 0;

    case 'levels':
      printLevels();
      return 0;

    case 'grant': {
      const level = Number(flag('level', '2'));
      const lv = c.LEVELS[level];
      if (!lv) {
        console.error('未知级别：' + level + '（可用 0-3）');
        return 2;
      }
      let ack = flag('ack', '');
      if (lv.needsAck && !ack) {
        if (!process.stdin.isTTY) {
          console.error('非交互环境必须用 --ack 提供确认短语。');
          console.error('短语：' + lv.phrase);
          return 2;
        }
        ack = await interactiveAck(lv);
      }
      const r = c.grant({
        level,
        ack,
        preset: flag('preset', '') || null,
        method: flag('method', 'cli'),
        note: flag('note', '') || null,
        version: (() => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return null; } })(),
      });
      if (!r.ok) {
        console.error('授权失败：' + r.error);
        if (r.expectedPhrase) console.error('需要短语：' + r.expectedPhrase);
        return 1;
      }
      line('已记录授权：' + lv.name + '（级别 ' + level + '），事件 #' + r.entry.seq);
      return 0;
    }

    case 'revoke': {
      const r = c.revoke({ reason: flag('reason', '使用者撤回'), method: 'cli' });
      if (!r.ok) {
        console.error('撤回失败：' + r.error);
        return 1;
      }
      line('已撤回。当前级别 0。事件 #' + r.entry.seq);
      return 0;
    }

    case 'verify': {
      const v = c.verifyChain();
      if (v.ok) {
        line('链完好，共 ' + v.count + ' 条记录。');
        return 0;
      }
      line('链异常：' + v.reason);
      line('断点：第 ' + v.brokenAt + ' 条');
      return 1;
    }

    case 'export': {
      const rep = c.boundaryReport({ exportFull: true });
      const out = flag('out', '');
      const text = JSON.stringify(rep, null, 2);
      if (out) {
        fs.writeFileSync(out, text + '\n');
        line('已导出 ' + rep.count + ' 条记录到 ' + out);
      } else {
        console.log(text);
      }
      return 0;
    }

    case 'purge': {
      const r = c.purge({ confirm: flag('confirm', '') });
      if (!r.ok) {
        console.error(r.error);
        return 1;
      }
      line('已删除 ' + r.removed + ' 条本地记录。anchor 保留删除前的末条哈希。');
      return 0;
    }

    default:
      console.error('用法：status | levels | grant | revoke | verify | export | purge');
      return 2;
  }
};

process.exitCode = await main();
