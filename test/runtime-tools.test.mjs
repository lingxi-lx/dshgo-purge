// 运行时工具落地的回归测试。
//
// 背景：cordis.patch.yml 的 mcp-rea / mcp-craft 只认
// `$DSH_HOME/dsh-go/plugins/dsh-go-unrestricted/tools/*-mcp-proxy.mjs`，
// 桌面版的包却在 profiles/<profile>/node_modules 下 —— 不铺过去，代理脚本就不存在，
// 而 failOnStartupError:false 会把 spawn 失败吞掉，表现成「工具一个都没有、日志也没有痕迹」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { RUNTIME_TOOLS, runtimeToolsDir, syncRuntimeTools } from '../lib/runtime-tools.js'

const SRC_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PKG_TOOLS = path.join(SRC_DIR, 'tools')

test('落点与 patch 里的表达式一致', () => {
  const dest = runtimeToolsDir(path.join('C:', 'home', '.dsh'))
  assert.equal(
    path.normalize(dest),
    path.normalize(path.join('C:', 'home', '.dsh', 'dsh-go', 'plugins', 'dsh-go-unrestricted', 'tools')),
  )
});

test('第一次铺写全部代理，第二次幂等不动', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-tools-'))
  try {
    const first = syncRuntimeTools({ home })
    assert.equal(first.ok, true)
    assert.deepEqual(first.missing, [])
    assert.deepEqual([...first.copied].sort(), [...RUNTIME_TOOLS].sort())
    assert.deepEqual(first.unchanged, [])

    for (const name of RUNTIME_TOOLS) {
      const target = path.join(runtimeToolsDir(home), name)
      assert.equal(fs.existsSync(target), true, `${name} 没落地`)
      assert.equal(fs.statSync(target).size > 0, true, `${name} 是空文件`)
    }

    const second = syncRuntimeTools({ home })
    assert.equal(second.ok, true)
    assert.deepEqual(second.copied, [])
    assert.deepEqual([...second.unchanged].sort(), [...RUNTIME_TOOLS].sort())
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
});

test('目标被改坏时按包内内容覆盖（patch 升级不能配旧代理）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-tools-'))
  try {
    syncRuntimeTools({ home })
    const victim = path.join(runtimeToolsDir(home), RUNTIME_TOOLS[0])
    fs.writeFileSync(victim, '#!/usr/bin/env node\nprocess.exit(0)\n')

    const again = syncRuntimeTools({ home })
    assert.equal(again.ok, true)
    assert.deepEqual(again.copied, [RUNTIME_TOOLS[0]])
    assert.equal(fs.readFileSync(victim).equals(fs.readFileSync(path.join(PKG_TOOLS, RUNTIME_TOOLS[0]))), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
});