// app.asar 存在性判据的回归测试。
//
// 这两个回归对应真实环境里的两个静默故障：
//   ① selfcheck 把「本来没有 app.asar」报成「归档读不了」—— 一条永远消不掉的断点；
//   ② 退出后换归档的助手把「归档还在」判成「没有归档」—— 点了按钮没反应、也不排期。
// 两者的共同根因是拿 Electron 的 fs 去 stat `.asar`：缺失时抛不带 code 的
// `Invalid package`，在场时又可能把 isFile() 报成 false（映射成目录）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { asarPresence } from '../lib/extract-asar.js'
import { hostLayoutLayer } from '../lib/selfcheck.js'

/** 复刻 Electron asar 层对缺失归档的行为：抛不带 code 的 `Invalid package`。 */
function noCodeError(message = 'Invalid package') {
  const err = new Error(message)
  delete err.code
  return err
}

function throwingFs(makeError) {
  return {
    statSync: () => {
      throw makeError()
    },
  };
}

function statOf(kind, extra = {}) {
  return {
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    size: 4096,
    ...extra,
  };
}

test('asarPresence：Electron 的无 code Invalid package 必须算「没有归档」，不是「读不了」', () => {
  const got = asarPresence(path.join('C:', 'x', 'resources', 'app.asar'), {
    fs: throwingFs(() => noCodeError()),
  })
  assert.equal(got.state, 'absent')
  assert.equal(got.via, 'invalid-package')
});

test('asarPresence：ENOENT / ENOTDIR 算没有归档', () => {
  for (const code of ['ENOENT', 'ENOTDIR']) {
    const err = new Error(`spawn ${code}`);
    err.code = code
    const got = asarPresence('C:/x/resources/app.asar', { fs: throwingFs(() => err) })
    assert.equal(got.state, 'absent', code)
    assert.equal(got.code, code)
  }
});

test('asarPresence：权限类错误才算读不了', () => {
  const err = new Error('permission denied');
  err.code = 'EACCES'
  const got = asarPresence('C:/x/resources/app.asar', { fs: throwingFs(() => err) })
  assert.equal(got.state, 'unreadable')
  assert.equal(got.code, 'EACCES')
  assert.match(got.error, /permission/)
});

test('asarPresence：真实归档文件算在场', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asar-presence-'))
  try {
    const asar = path.join(dir, 'app.asar')
    fs.writeFileSync(asar, Buffer.alloc(64, 1))
    const got = asarPresence(asar, { fs })
    assert.equal(got.state, 'file')
    assert.equal(got.size, 64)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
});

test('asarPresence：Electron 把归档映射成目录时仍算在场（换归档助手不能因此不排期）', () => {
  const got = asarPresence('C:/x/resources/app.asar', { fs: { statSync: () => statOf('dir') } })
  assert.equal(got.state, 'file')
  assert.equal(got.via, 'asar-mapped-dir')
});

test('asarPresence：同名但不是 .asar 的目录不算归档', () => {
  const got = asarPresence('C:/x/resources/notanarchive', { fs: { statSync: () => statOf('dir') } })
  assert.equal(got.state, 'absent')
  assert.equal(got.via, 'directory')
});

test('hostLayoutLayer：没有归档时不能报断点（这次误报的原始症状）', () => {
  const layer = hostLayoutLayer(
    { surface: 'desktop', resources: 'C:/x/resources' },
    { surface: 'desktop', archiveProbe: () => ({ state: 'absent', via: 'invalid-package' }) },
  )
  assert.equal(layer.ok, true)
  assert.equal(layer.state, 'ok')
  assert.equal(layer.applied, 1)
  assert.deepEqual(layer.broken, [])
  assert.equal(layer.detail.asar_still_sealed, false)
});

test('hostLayoutLayer：归档读不了才是断点', () => {
  const layer = hostLayoutLayer(
    { surface: 'desktop', resources: 'C:/x/resources' },
    { surface: 'desktop', archiveProbe: () => ({ state: 'unreadable', code: 'EACCES', error: 'denied' }) },
  )
  assert.equal(layer.ok, false)
  assert.equal(layer.state, 'broken')
  assert.deepEqual(layer.broken, [{ id: 'asar', status: 'unreadable' }])
  assert.equal(layer.detail.error, 'denied')
});

test('hostLayoutLayer：归档还在就是断点（说明补丁还没生效）', () => {
  const layer = hostLayoutLayer(
    { surface: 'desktop', resources: 'C:/x/resources' },
    { surface: 'desktop', archiveProbe: () => ({ state: 'file', size: 42 }) },
  )
  assert.equal(layer.ok, false)
  assert.equal(layer.state, 'broken')
  assert.deepEqual(layer.broken, [{ id: 'asar', status: 'sealed' }])
  assert.equal(layer.detail.asar_still_sealed, true)
});

test('hostLayoutLayer：非桌面宿主整层跳过', () => {
  const layer = hostLayoutLayer({ surface: 'web', resources: '' }, { surface: 'web' })
  assert.equal(layer.applicable, false)
  assert.equal(layer.state, 'na')
  assert.equal(layer.ok, true)
});