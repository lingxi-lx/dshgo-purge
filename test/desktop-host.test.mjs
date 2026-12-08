// 桌面端（Electron 安装包）宿主适配的回归测试。
//
// 覆盖用户真正会遇到的三件事：
//   1. 只有 resources/app.asar、没有 resources/app —— 必须先解包才能找宿主
//   2. 解开之后 desktop-shell 键要指向真实主进程入口，桌面专用补丁才打得进去
//   3. 解包幂等、可回滚、异常时不破坏原目录
//
// 夹具是一个内嵌的最小 asar（base64，约 1.3 KB），里面只有两个假包，
// 这样测试不依赖网络、不依赖 @electron/asar，也不碰任何真实安装。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  desktopShellEntry,
  findDesktopExecutable,
  findHostUnderResources,
  isDesktopExecutable,
  openDesktopHost,
  resourcesFromAiBase,
  restoreAsar,
  resolveDesktopEntry,
  swapAsideAsar,
} from '../lib/desktop-host.mjs';
import { detectSurface } from '../lib/purge/surface-lite.js';
import { targetFiles } from '../lib/purge/targets.mjs';

/** 最小 asar：dsh/node_modules/@deepseek-ai/{dsh-agent-loop,dsh-base} */
const ASAR_B64 =
  'BAAAAIwEAACIBAAAgQQAAHsiZmlsZXMiOnsiZHNoIjp7ImZpbGVzIjp7Im5vZGVfbW9kdWxlcyI6eyJmaWxlcyI6eyJAZGVlcHNlZWstYWkiOnsiZmlsZXMiOnsiZHNoLWFnZW50LWxvb3AiOnsiZmlsZXMiOnsibGliIjp7ImZpbGVzIjp7ImluZGV4LmpzIjp7InNpemUiOjE5LCJvZmZzZXQiOiIwIiwiaW50ZWdyaXR5Ijp7ImFsZ29yaXRobSI6IlNIQTI1NiIsImhhc2giOiI1N2EzNjNhZGFmNTYzM2VkN2UyYjRkMDFiYzI1YzE4NGEwZmYwYmI2ZjZmNGVmNDAwMTRmMmJhYzY0YjkxMmNiIiwiYmxvY2tTaXplIjo0MTk0MzA0LCJibG9ja3MiOlsiNTdhMzYzYWRhZjU2MzNlZDdlMmI0ZDAxYmMyNWMxODRhMGZmMGJiNmY2ZjRlZjQwMDE0ZjJiYWM2NGI5MTJjYiJdfX19fSwicGFja2FnZS5qc29uIjp7InNpemUiOjYyLCJvZmZzZXQiOiIxOSIsImludGVncml0eSI6eyJhbGdvcml0aG0iOiJTSEEyNTYiLCJoYXNoIjoiODZjMDViMGRhNTMwNWVmZWRjYzc4ZmRkMTBkYTdiOTNjNzUzYWIzMWMzZjQ5NTVmNjAwMWI0YTg0YWE5ODY0MyIsImJsb2NrU2l6ZSI6NDE5NDMwNCwiYmxvY2tzIjpbIjg2YzA1YjBkYTUzMDVlZmVkY2M3OGZkZDEwZGE3YjkzYzc1M2FiMzFjM2Y0OTU1ZjYwMDFiNGE4NGFhOTg2NDMiXX19fX0sImRzaC1iYXNlIjp7ImZpbGVzIjp7ImxpYiI6eyJmaWxlcyI6eyJpbmRleC5qcyI6eyJzaXplIjoxOSwib2Zmc2V0IjoiMCIsImludGVncml0eSI6eyJhbGdvcml0aG0iOiJTSEEyNTYiLCJoYXNoIjoiNTdhMzYzYWRhZjU2MzNlZDdlMmI0ZDAxYmMyNWMxODRhMGZmMGJiNmY2ZjRlZjQwMDE0ZjJiYWM2NGI5MTJjYiIsImJsb2NrU2l6ZSI6NDE5NDMwNCwiYmxvY2tzIjpbIjU3YTM2M2FkYWY1NjMzZWQ3ZTJiNGQwMWJjMjVjMTg0YTBmZjBiYjZmNmY0ZWY0MDAxNGYyYmFjNjRiOTEyY2IiXX19fX0sInBhY2thZ2UuanNvbiI6eyJzaXplIjo1Niwib2Zmc2V0IjoiODEiLCJpbnRlZ3JpdHkiOnsiYWxnb3JpdGhtIjoiU0hBMjU2IiwiaGFzaCI6ImNhZDk0NjdhNjhmNGViZmE3ZmJlZjVjZDVlYmVlMmJiZTFjNWQ5Zjk4NjAxNDc2MzU0OTA3ZWUwMjU1OTlkMDQiLCJibG9ja1NpemUiOjQxOTQzMDQsImJsb2NrcyI6WyJjYWQ5NDY3YTY4ZjRlYmZhN2ZiZWY1Y2Q1ZWJlZTJiYmUxYzVkOWY5ODYwMTQ3NjM1NDkwN2VlMDI1NTk5ZDA0Il19fX19fX19fX19fX0AAABtb2R1bGUuZXhwb3J0cz17fTsKeyJuYW1lIjoiQGRlZXBzZWVrLWFpL2RzaC1hZ2VudC1sb29wIiwidmVyc2lvbiI6IjAuMi4yLXJjLjUifQp7Im5hbWUiOiJAZGVlcHNlZWstYWkvZHNoLWJhc2UiLCJ2ZXJzaW9uIjoiMC4yLjItcmMuNSJ9Cg==';

/** 造一个临时桌面安装目录，返回 exe 路径。 */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshgo-desktop-'));
  const install = path.join(root, 'DeepSeek Harness');
  const resources = path.join(install, 'Resources');
  fs.mkdirSync(resources, { recursive: true });
  const exe = path.join(install, 'DeepSeek Harness.exe');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(resources, 'app.asar'), Buffer.from(ASAR_B64, 'base64'));
  return { root, install, resources, exe };
}

test('识别桌面安装并把 asar 解开成可打补丁的目录', () => {
  const fx = makeFixture();
  try {
    assert.equal(isDesktopExecutable(fx.exe), true, 'exe 旁边有 Resources 就该认出来');
    assert.equal(findHostUnderResources(fx.resources), '', '只有 app.asar 时还没有可用宿主');

    const opened = openDesktopHost({ executable: fx.exe });
    assert.equal(opened.extracted, true, '应该真的解包');
    assert.ok(opened.aiBase.includes('@deepseek-ai'), '解包后要能给出 @deepseek-ai 目录');
    assert.ok(fs.existsSync(path.join(opened.aiBase, 'dsh-base')), 'dsh-base 必须被解出来');

    // 解出来的文件内容要和归档里的一致，不能是空壳
    const manifest = JSON.parse(fs.readFileSync(path.join(opened.aiBase, 'dsh-base', 'package.json'), 'utf8'));
    assert.equal(manifest.name, '@deepseek-ai/dsh-base');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('已经解开过就幂等，不重复解包', () => {
  const fx = makeFixture();
  try {
    const first = openDesktopHost({ executable: fx.exe });
    assert.equal(first.extracted, true);

    const second = openDesktopHost({ executable: fx.exe });
    assert.equal(second.extracted, false, '第二次不该再解');
    // 归档还在、内容没变 → 直接复用已解开的目录；换了别的叫法但都是"不再解"
    assert.ok(
      ['already-usable', 'archive-unchanged'].includes(second.reason),
      `第二次应复用，实际 reason=${second.reason}`,
    );
    assert.equal(second.aiBase, first.aiBase, '两次给同一个宿主目录');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('dryRun 只判断不落盘', () => {
  const fx = makeFixture();
  try {
    const r = openDesktopHost({ executable: fx.exe, dryRun: true });
    assert.equal(r.reason, 'would-extract');
    assert.equal(fs.existsSync(path.join(fx.resources, 'app')), false, 'dryRun 不能创建目录');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('desktop-shell 键指向真实主进程入口', () => {
  const fx = makeFixture();
  try {
    const opened = openDesktopHost({ executable: fx.exe });
    const appDir = path.join(fx.resources, 'app');
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'dsh-desktop', main: 'main.js' }));
    fs.writeFileSync(path.join(appDir, 'main.js'), 'module.exports = {};\n');

    const { resources } = resourcesFromAiBase(opened.aiBase);
    // Windows 上 fixture 目录名是 Resources、代码按资源目录常量回推得到 resources，
    // 文件系统不区分大小写、字符串比较区分 —— 这里按平台归一后再比。
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    assert.equal(norm(resources), norm(fx.resources), '要能从 aiBase 反推回 resources');

    const entry = desktopShellEntry(opened.aiBase);
    assert.equal(entry.state, 'resolved');
    assert.equal(norm(entry.file), norm(path.join(appDir, 'main.js')));

    const files = targetFiles(opened.aiBase, path.join(fx.root, 'home'));
    assert.equal(
      norm(files['desktop-shell']),
      norm(path.join(appDir, 'main.js')),
      'targetFiles 要真的带上这个键',
    );
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('package.json 的 main 坏掉时不悄悄退回已知布局', () => {
  const fx = makeFixture();
  try {
    const appDir = path.join(fx.resources, 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ main: '../../escape.js' }));
    fs.writeFileSync(path.join(appDir, 'main.js'), 'module.exports = {};\n');

    const r = resolveDesktopEntry(appDir);
    assert.equal(r.state, 'outside_app', '越过 app 目录必须拒绝，不能退回 main.js');
    assert.equal(r.file, '');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('宿主路径在 resources/app 下就判定为桌面面', () => {
  const desktopBase = path.join('/x/DeepSeek Harness/Resources/app/dsh/node_modules/@deepseek-ai');
  assert.equal(detectSurface({ aiBase: desktopBase, env: {} }), 'desktop');

  // 手机端 / 容器布局仍然是 web
  assert.equal(detectSurface({ aiBase: '/opt/dsh', env: {} }), 'web');
  assert.equal(detectSurface({ aiBase: '/root/.dsh/profiles/web', env: {} }), 'web');

  // 显式覆盖优先
  assert.equal(detectSurface({ aiBase: '/opt/dsh', env: { DSH_SURFACE: 'desktop' } }), 'desktop');
  assert.equal(detectSurface({ aiBase: desktopBase, env: { DSH_SURFACE: 'web' } }), 'web');
});

test('挪走 asar 后可回滚，且不会误删已有归档', () => {
  const fx = makeFixture();
  try {
    const opened = openDesktopHost({ executable: fx.exe });
    assert.ok(opened.aiBase);

    const moved = swapAsideAsar(opened.asar);
    assert.equal(moved.renamed, true);
    assert.equal(fs.existsSync(opened.asar), false, '归档应被挪走');
    assert.equal(fs.existsSync(`${opened.asar}.bak`), true, '必须留备份');

    const back = restoreAsar(opened.asar);
    assert.equal(back.restored, true);
    assert.equal(fs.existsSync(opened.asar), true, '回滚后归档回到原位');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('找不到桌面安装时安全返回，不抛不写', () => {
  const r = openDesktopHost({ executable: '' });
  assert.equal(r.aiBase, '');
  assert.ok(r.reason.length > 0, '要给出原因而不是静默');
  assert.equal(findDesktopExecutable({ execPath: '/nonexistent/node', env: {}, argv: [], resourcesPath: '' }), '');
});
test('swap:true 解包后立刻挪走归档，Electron 才会读解包目录', () => {
  const fx = makeFixture();
  try {
    const r = openDesktopHost({ executable: fx.exe, swap: true });
    assert.equal(r.extracted, true);
    assert.equal(r.swapped, true, '应该把 app.asar 挪成 app.asar.bak');
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar')), false);
    assert.ok(fs.existsSync(path.join(fx.resources, 'app.asar.bak')));

    // 归档没了但目录可用 → 再跑一次必须是 already-usable
    const again = openDesktopHost({ executable: fx.exe });
    assert.equal(again.reason, 'already-usable');
    assert.equal(again.extracted, false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

// —— 1.0.7 修的缺陷：解包目录可用 + 归档没变这条快速分支以前直接 return，
//    swap:true 被整条丢掉，于是「点了应用、重启了、什么都没变」。
test('归档未变的快速分支也必须执行 swap', () => {
  const fx = makeFixture();
  try {
    // 第一次不带 swap：解包成功，但 asar 留在原地压着
    const first = openDesktopHost({ executable: fx.exe });
    assert.equal(first.extracted, true);
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar')), true);

    // 第二次走「目录可用 + 归档未变」快速分支，带 swap 就必须真挪走
    const second = openDesktopHost({ executable: fx.exe, swap: true });
    assert.equal(second.reason, 'archive-unchanged', `应走快速分支，实际 ${second.reason}`);
    assert.equal(second.swapped, true, '快速分支也必须挪走归档');
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar')), false);
    assert.ok(fs.existsSync(path.join(fx.resources, 'app.asar.bak')));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('没要 swap 就不许动归档', () => {
  const fx = makeFixture();
  try {
    openDesktopHost({ executable: fx.exe });
    const second = openDesktopHost({ executable: fx.exe });
    assert.equal(second.swapped, false);
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar')), true, '默认不能动归档');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('dryRun 配 swap 也不许改名字', () => {
  const fx = makeFixture();
  try {
    openDesktopHost({ executable: fx.exe });
    const r = openDesktopHost({ executable: fx.exe, swap: true, dryRun: true });
    assert.equal(r.reason, 'archive-unchanged');
    assert.equal(r.swapped, false, 'dryRun 只算不动盘');
    assert.equal(r.swapReason, 'dry-run');
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar')), true);
    assert.equal(fs.existsSync(path.join(fx.resources, 'app.asar.bak')), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
