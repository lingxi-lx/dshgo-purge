import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-home-'));
const AI = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ai-'));
process.env.DSH_HOME = HOME;

const engine = await import('../lib/engine.js');
const c = await import('../lib/consent.js');

let pass = 0;
const ok = async (n, fn) => { await fn(); pass++; console.log('  ok  ' + n); };

console.log('HOME =', HOME);

await ok('无授权时 apply 被拦截', async () => {
  const r = await engine.ensure({ mode: 'apply', aiBase: AI });
  assert.equal(r.ok, false);
  assert.equal(r.consentRequired.level, 2);
  assert.ok(r.consentRequired.phrase);
  assert.ok(r.consentRequired.howTo.includes('grant --level 2'));
  console.log('     提示:', r.consentRequired.reason);
});

await ok('被拦截时不写宿主补丁', async () => {
  const r = await engine.ensure({ mode: 'apply', aiBase: AI });
  assert.equal(r.applied, 0);
  assert.equal(r.consentRequired.current, 0);
});

await ok('dryRun 不需要授权', async () => {
  const r = await engine.ensure({ mode: 'apply', aiBase: AI, dryRun: true });
  assert.notEqual(r.ok, false);
  assert.equal(r.consentRequired, undefined);
});

await ok('revert 不需要授权', async () => {
  const r = await engine.ensure({ mode: 'revert', aiBase: AI });
  assert.equal(r.ok, true);
  assert.equal(r.consentRequired, undefined);
});

await ok('授予 L2 后放行', async () => {
  const g = c.grant({ level: 2, ack: c.ACK_PHRASES[2], method: 'test' });
  assert.equal(g.ok, true);
  const r = await engine.ensure({ mode: 'apply', aiBase: AI });
  assert.equal(r.consentRequired, undefined, '不应再要求授权');
  assert.equal(r.ok, true);
});

await ok('L3 预设仍需 L3 授权', async () => {
  const r = await engine.ensure({ mode: 'apply', aiBase: AI, preset: 'redteam' });
  assert.equal(r.ok, false);
  assert.equal(r.consentRequired.level, 3);
});

await ok('授予 L3 后放行', async () => {
  c.grant({ level: 3, ack: c.ACK_PHRASES[3], preset: 'redteam', method: 'test' });
  const r = await engine.ensure({ mode: 'apply', aiBase: AI, preset: 'redteam' });
  assert.equal(r.consentRequired, undefined);
});

await ok('账本记录了 applied 事件', async () => {
  const evts = c.readLedger().map(e => e.event);
  assert.ok(evts.includes('patches.applied'), '应记录 patches.applied，实际: ' + evts.join(','));
});

await ok('链仍然完好', async () => {
  const v = c.verifyChain();
  assert.equal(v.ok, true, JSON.stringify(v));
  console.log('     记录条数:', v.count);
});

await ok('撤回后立即失效', async () => {
  c.revoke({ reason: 'test' });
  const r = await engine.ensure({ mode: 'apply', aiBase: AI });
  assert.equal(r.ok, false);
  assert.equal(r.consentRequired.level, 2);
});

await ok('继承逻辑：已有记录的安装不补记', async () => {
  const before = c.readLedger().length;
  c.inheritIfNeeded({ level: 2 });
  assert.equal(c.readLedger().length, before);
});

fs.rmSync(HOME, { recursive: true, force: true });
fs.rmSync(AI, { recursive: true, force: true });
console.log(`\n${pass} 项全部通过`);
