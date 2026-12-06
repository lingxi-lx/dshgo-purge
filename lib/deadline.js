/**
 * 绝对截止时间（deadline）—— 区别于 timeout 的"等多久"，这是"到几点必须结束"。
 *
 * 用途：长任务跑分片、多目标扫描、批量渲染时，需要一个总的墙钟上限，
 * 而不是每个子任务各等各的。子任务把 signal 传下去即可被统一叫停。
 *
 *   const d = createDeadline({ms: 5 * 60_000, label: 'apply-all'});
 *   await doWork({signal: d.signal});
 *   d.check();                     // 超时就抛
 *   console.log(d.remaining());    // 剩余毫秒
 *   d.clear();                     // 正常结束要清掉定时器
 */
import { setTimeout as delay } from 'node:timers/promises';

export class DeadlineExceeded extends Error {
  constructor(label, at) {
    super(`deadline exceeded${label ? `: ${label}` : ''}（截止 ${new Date(at).toISOString()}）`);
    this.name = 'DeadlineExceeded';
    this.code = 'DEADLINE_EXCEEDED';
    this.at = at;
  }
}

export function createDeadline({ ms, at, label = '' } = {}) {
  const start = Date.now();
  let atMs;
  if (at != null) atMs = typeof at === 'number' ? at : new Date(at).getTime();
  else atMs = start + (ms ?? 60_000);
  if (!Number.isFinite(atMs)) throw new TypeError('deadline: ms/at 无效');

  const controller = new AbortController();
  const fire = () => {
    if (!controller.signal.aborted) controller.abort(new DeadlineExceeded(label, atMs));
  };
  const timer = setTimeout(fire, Math.max(0, atMs - Date.now()));
  timer.unref?.();

  const deadline = {
    signal: controller.signal,
    at: atMs,
    startedAt: start,
    label,
    remaining: () => Math.max(0, atMs - Date.now()),
    elapsed: () => Date.now() - start,
    expired: () => Date.now() >= atMs,
    check() {
      if (Date.now() >= atMs) throw new DeadlineExceeded(label, atMs);
    },
    /** 睡到 min(ms, 剩余时间)；剩余为 0 时抛 DeadlineExceeded */
    async sleep(ms) {
      deadline.check();
      const wait = Math.min(ms, deadline.remaining());
      await delay(wait, undefined, { signal: controller.signal }).catch((e) => {
        if (controller.signal.aborted) throw new DeadlineExceeded(label, atMs);
        throw e;
      });
      deadline.check();
    },
    /** 把外部 AbortSignal 与 deadline 合并成一个 */
    link(signal) {
      if (!signal) return controller.signal;
      const merged = new AbortController();
      const onAbort = (s) => () => { if (!merged.signal.aborted) merged.abort(s.reason); };
      if (signal.aborted) merged.abort(signal.reason);
      else signal.addEventListener('abort', onAbort(signal), { once: true });
      controller.signal.addEventListener('abort', onAbort(controller.signal), { once: true });
      return merged.signal;
    },
    clear() { clearTimeout(timer); },
  };
  return deadline;
}

/** 给已有 promise 套一层截止：到点 reject，原 promise 继续跑但结果被丢弃 */
export function raceDeadline(promise, deadline) {
  if (!deadline) return promise;
  if (deadline.expired()) return Promise.reject(new DeadlineExceeded(deadline.label, deadline.at));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DeadlineExceeded(deadline.label, deadline.at));
    deadline.signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { deadline.signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { deadline.signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
