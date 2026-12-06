// consent 账本自测：授权、校验、篡改检测、撤回、删除留痕。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-test-'));
process.env.DSH_HOME = HOME;

const c = await import('../lib/consent.js');

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  ok  ' + name); };

console.log('DSH_HOME =', HOME);

ok('初始状态为级别 0', () => {
  assert.equal(c.currentState().level, 0);
  assert.equal(c.readLedger().length, 0);
});

ok('未授权时 L2 被拒', () => {
  const g = c.assertConsent(2);
  assert.equal(g.ok, false);
  assert.equal(g.required, 2);
  assert.ok(g.phrase);
});

ok('短语不匹配时授权不写入', () => {
  const r = c.grant({ level: 2, ack: '随便写写' });
  assert.equal(r.ok, false);
  assert.equal(c.readLedger().length, 0);
});

ok('短语正确时授权成功', () => {
  const r = c.grant({ level: 2, ack: c.ACK_PHRASES[2], method: 'panel', version: '1.7.77' });
  assert.equal(r.ok, true);
  assert.equal(r.entry.seq, 1);
  assert.equal(c.currentState().level, 2);
});

ok('L2 已授权，L3 仍被拒', () => {
  assert.equal(c.assertConsent(2).ok, true);
  assert.equal(c.assertConsent(3).ok, false);
});

ok('升级到 L3 后通过', () => {
  c.grant({ level: 3, ack: c.ACK_PHRASES[3], preset: 'redteam' });
  assert.equal(c.assertConsent(3).ok, true);
  assert.equal(c.currentState().level, 3);
});

ok('链完整', () => {
  const v = c.verifyChain();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.count, 2);
});

ok('篡改内容后断链', () => {
  const f = path.join(c.consentDir(), c.CONSENT_FILE);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  const e = JSON.parse(lines[0]);
  e.level = 0;                       // 把「已授权 L2」改成 0
  lines[0] = JSON.stringify(e);
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const v = c.verifyChain();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 1);
  console.log('     断链原因:', v.reason);
});

ok('删除中间一条后断链', () => {
  const f = path.join(c.consentDir(), c.CONSENT_FILE);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  fs.writeFileSync(f, lines[lines.length - 1] + '\n');
  const v = c.verifyChain();
  assert.equal(v.ok, false);
  console.log('     断链原因:', v.reason);
});

ok('撤回后回到级别 0', () => {
  c.revoke({ reason: '测试撤回' });
  assert.equal(c.currentState().level, 0);
});

ok('删除需确认短语', () => {
  const bad = c.purge({ confirm: '删' });
  assert.equal(bad.ok, false);
  const good = c.purge({ confirm: '删除我的授权记录' });
  assert.equal(good.ok, true);
  assert.equal(c.readLedger().length, 0);
});

ok('删除后 anchor 仍留痕，可发现曾存在', () => {
  const a = JSON.parse(fs.readFileSync(path.join(c.consentDir(), c.ANCHOR_FILE), 'utf8'));
  assert.ok(a.purgedFrom, 'anchor 应保留删除前的末条哈希');
  assert.equal(a.count, 0);
});

ok('删除后重新授权，链从头开始', () => {
  c.grant({ level: 2, ack: c.ACK_PHRASES[2] });
  const v = c.verifyChain();
  assert.equal(v.ok, true);
  assert.equal(v.count, 1);
});

ok('继承只在无记录时生效', () => {
  const r = c.inheritIfNeeded({ level: 2, evidence: '补丁已应用' });
  assert.equal(r.skipped, true);
});

ok('报告结构完整', () => {
  const rep = c.boundaryReport();
  assert.equal(rep.ok, true);
  assert.ok(rep.install);
  assert.equal(rep.chain.ok, true);
  assert.ok(Array.isArray(rep.events));
});

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${pass} 项全部通过`);
