/**
 * 退避重试 —— 指数退避 + 抖动 + 可选截止时间 + 可判定的"该不该重试"。
 *
 * 固定次数重试在真实网络下几乎没用：第一次失败往往是对端限流，
 * 立刻重试只会继续被打回。这里按 base * 2^n 递增，加抖动避免多任务共振，
 * 并且尊重 deadline（剩余时间不够就直接放弃，不再空等）。
 *
 *   await withBackoff(() => fetch(url), {
 *     retries: 4, base: 200, max: 5000,
 *     deadline: createDeadline({ ms: 30_000 }),
 *     shouldRetry: (e) => isTransient(e),
 *   });
 */
import { setTimeout as delay } from 'node:timers/promises';
import { DeadlineExceeded } from './deadline.js';

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN',
  'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET',
]);
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isTransient(error) {
  if (!error) return false;
  if (error.code && TRANSIENT_CODES.has(error.code)) return true;
  const status = error.status ?? error.statusCode ?? error.response?.status;
  if (status && TRANSIENT_STATUS.has(status)) return true;
  return false;
}

export function backoffDelay(attempt, { base = 200, max = 5000, jitter = 0.25, factor = 2 } = {}) {
  const raw = Math.min(max, base * Math.pow(factor, attempt));
  if (jitter <= 0) return Math.round(raw);
  const spread = raw * jitter;
  return Math.round(raw - spread + Math.random() * spread * 2);
}

export async function withBackoff(fn, options = {}) {
  const {
    retries = 3,
    base = 200,
    max = 5000,
    jitter = 0.25,
    factor = 2,
    deadline = null,
    shouldRetry = isTransient,
    onRetry = null,
    label = '',
  } = options;

  let attempt = 0;
  let lastError;
  for (;;) {
    if (deadline) deadline.check();
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (error instanceof DeadlineExceeded) throw error;
      const canRetry = attempt < retries && shouldRetry(error, attempt);
      if (!canRetry) throw error;

      const wait = backoffDelay(attempt, { base, max, jitter, factor });
      if (deadline) {
        if (deadline.remaining() <= wait) {
          // 剩余时间不够等下一次，直接放弃并带上原因
          error.retryAbandoned = { reason: 'deadline_before_next_attempt', wait, remaining: deadline.remaining() };
          throw error;
        }
      }
      if (onRetry) {
        try { await onRetry({ attempt, error, wait, label }); } catch { /* 回调失败忽略 */ }
      }
      await delay(wait, undefined, deadline ? { signal: deadline.signal } : undefined).catch((e) => {
        if (deadline && deadline.signal.aborted) throw new DeadlineExceeded(deadline.label, deadline.at);
        throw e;
      });
      attempt += 1;
    }
  }
}

/** 常用封装：对一组任务各自退避重试，再并行跑 */
export async function runWithBackoff(tasks, parallelize, options = {}) {
  const { runParallel } = await import('./parallel.js');
  const wrapped = tasks.map((task, i) => () => withBackoff(task, { ...options, label: `${options.label || 'task'}#${i}` }));
  return runParallel(wrapped, {
    concurrency: options.concurrency ?? 4,
    deadline: options.deadline ?? null,
  });
}
