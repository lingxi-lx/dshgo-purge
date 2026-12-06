/**
 * 并行调度器 —— 限并发、失败隔离、可选全局截止。
 *
 * 以"任务数组"为单位，控制同时在跑的个数，任何一个失败都不影响其他，
 * 结果按原始顺序返回，方便和补丁列表、目标列表一一对应。
 *
 *   const results = await runParallel(targets.map(t => () => scan(t)), {
 *     concurrency: 4,
 *     deadline: createDeadline({ ms: 120_000 }),
 *   });
 *   // results[i] = { ok: true, value } | { ok: false, error }
 */
import { DeadlineExceeded } from './deadline.js';

export async function runParallel(tasks, options = {}) {
  const {
    concurrency = 4,
    deadline = null,
    stopOnError = false,
    onSettled = null,
    label = '',
  } = options;

  const list = Array.from(tasks || []);
  const n = list.length;
  const results = new Array(n);
  if (n === 0) return results;

  let cursor = 0;
  let stopped = false;
  let firstError = null;

  const take = () => {
    if (stopped) return -1;
    if (cursor >= n) return -1;
    const i = cursor;
    cursor += 1;
    return i;
  };

  async function worker(workerId) {
    for (;;) {
      const i = take();
      if (i < 0) return;
      if (deadline) {
        try { deadline.check(); }
        catch (error) {
          results[i] = { ok: false, error, workerId, skipped: true };
          stopped = true;
          return;
        }
      }
      try {
        const value = await list[i]();
        results[i] = { ok: true, value, workerId };
      } catch (error) {
        results[i] = { ok: false, error, workerId };
        if (!firstError) firstError = error;
        if (stopOnError) stopped = true;
        if (error instanceof DeadlineExceeded) stopped = true;
      } finally {
        if (onSettled) {
          try { await onSettled(results[i], i); } catch { /* 回调失败不影响主流程 */ }
        }
      }
    }
  }

  const width = Math.max(1, Math.min(concurrency, n));
  await Promise.all(Array.from({ length: width }, (_, k) => worker(k)));

  // 未执行到的任务补一个明确结果，避免调用方拿到 undefined
  for (let i = 0; i < n; i++) {
    if (!results[i]) {
      results[i] = {
        ok: false,
        skipped: true,
        error: Object.assign(new Error(`未执行（${label || 'parallel'} 被提前中止）`), { code: 'SKIPPED' }),
      };
    }
  }
  return results;
}

/** 只取成功的值，失败的保留索引，方便重跑 */
export function partitionResults(results) {
  const ok = [];
  const failed = [];
  (results || []).forEach((r, i) => {
    if (r && r.ok) ok.push({ index: i, value: r.value });
    else failed.push({ index: i, error: r?.error, skipped: !!r?.skipped });
  });
  return { ok, failed };
}

export function summarizeResults(results) {
  const total = results.length;
  const okCount = results.filter((r) => r?.ok).length;
  const skipped = results.filter((r) => r?.skipped).length;
  const failed = total - okCount;
  return { total, ok: okCount, failed, skipped, allOk: failed === 0 };
}
