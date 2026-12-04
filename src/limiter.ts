export type LimiterPriority = 'interactive' | 'background';

export class QueueTimeoutError extends Error {
  readonly code = 'queue_timeout';
  constructor(message: string) {
    super(message);
    this.name = 'QueueTimeoutError';
  }
}

export class QueueCancelledError extends Error {
  readonly code = 'queue_cancelled';
  constructor(message: string) {
    super(message);
    this.name = 'QueueCancelledError';
  }
}

interface QueuedEntry {
  priority: LimiterPriority;
  resolve: () => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  abortCleanup?: () => void;
  enqueuedAt: number;
  settled: boolean;
}

export interface RunOptions {
  priority?: LimiterPriority;
  queueTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface LimiterStats {
  active: number;
  activeInteractive: number;
  activeBackground: number;
  queuedInteractive: number;
  queuedBackground: number;
  totalAdmitted: number;
  totalQueueTimeouts: number;
  totalQueueWaitMs: number;
}

export class ConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private readonly maxBackground: number;
  private active = 0;
  private activeInteractive = 0;
  private activeBackground = 0;
  private readonly interactiveQueue: QueuedEntry[] = [];
  private readonly backgroundQueue: QueuedEntry[] = [];
  private totalAdmitted = 0;
  private totalQueueTimeouts = 0;
  private totalQueueWaitMs = 0;

  constructor(
    maxConcurrent: number,
    reservedInteractive?: number | { reservedInteractive?: number }
  ) {
    this.maxConcurrent = Math.max(1, Number.isFinite(maxConcurrent) ? Math.floor(maxConcurrent) : 1);
    const defaultReserved =
      this.maxConcurrent >= 4 ? Math.min(2, Math.floor(this.maxConcurrent / 4)) : 0;
    const rawReserved =
      typeof reservedInteractive === 'number'
        ? reservedInteractive
        : typeof reservedInteractive === 'object' && reservedInteractive !== null
          ? reservedInteractive.reservedInteractive
          : undefined;
    const resolvedReserved =
      typeof rawReserved === 'number' && Number.isFinite(rawReserved)
        ? Math.floor(rawReserved)
        : defaultReserved;
    const reserved = Math.max(0, Math.min(this.maxConcurrent - 1, resolvedReserved));
    this.maxBackground = Math.max(1, this.maxConcurrent - reserved);
  }

  async run<T>(fn: () => Promise<T>, options?: RunOptions): Promise<T> {
    const priority: LimiterPriority = options?.priority ?? 'background';
    await this.acquire(priority, options?.queueTimeoutMs, options?.signal);
    try {
      return await fn();
    } finally {
      this.release(priority);
    }
  }

  getActiveCount(): number {
    return this.active;
  }

  getPendingCount(): number {
    return this.interactiveQueue.length + this.backgroundQueue.length;
  }

  getStats(): LimiterStats {
    return {
      active: this.active,
      activeInteractive: this.activeInteractive,
      activeBackground: this.activeBackground,
      queuedInteractive: this.interactiveQueue.length,
      queuedBackground: this.backgroundQueue.length,
      totalAdmitted: this.totalAdmitted,
      totalQueueTimeouts: this.totalQueueTimeouts,
      totalQueueWaitMs: this.totalQueueWaitMs,
    };
  }

  cancelPending(reason = 'Limiter shutting down'): void {
    const drainQueue = (queue: QueuedEntry[]) => {
      while (queue.length > 0) {
        const entry = queue.shift()!;
        if (entry.settled) continue;
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        entry.abortCleanup?.();
        entry.reject(new QueueCancelledError(reason));
      }
    };
    drainQueue(this.interactiveQueue);
    drainQueue(this.backgroundQueue);
  }

  private canAdmit(priority: LimiterPriority): boolean {
    if (this.active >= this.maxConcurrent) return false;
    if (priority === 'background') {
      return this.activeBackground < this.maxBackground;
    }
    return true;
  }

  private admitNow(priority: LimiterPriority, waitMs = 0): void {
    this.active += 1;
    if (priority === 'interactive') {
      this.activeInteractive += 1;
    } else {
      this.activeBackground += 1;
    }
    this.totalAdmitted += 1;
    this.totalQueueWaitMs += waitMs;
  }

  private acquire(
    priority: LimiterPriority,
    queueTimeoutMs?: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new QueueCancelledError('Operation aborted before queue admission'));
    }

    // Immediate admission if capacity is available and no higher-priority entry is waiting ahead
    if (
      this.canAdmit(priority) &&
      (priority === 'interactive' || this.interactiveQueue.length === 0)
    ) {
      this.admitNow(priority, 0);
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const queue = priority === 'interactive' ? this.interactiveQueue : this.backgroundQueue;
      const entry: QueuedEntry = {
        priority,
        resolve,
        reject,
        enqueuedAt: Date.now(),
        settled: false,
      };

      const removeFromQueue = () => {
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
      };

      if (queueTimeoutMs && queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (entry.settled) return;
          entry.settled = true;
          entry.abortCleanup?.();
          removeFromQueue();
          this.totalQueueTimeouts += 1;
          reject(
            new QueueTimeoutError(
              `Timed out waiting ${queueTimeoutMs}ms for ${priority} execution slot`
            )
          );
        }, queueTimeoutMs);
        entry.timer.unref?.();
      }

      if (signal) {
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          if (entry.timer) clearTimeout(entry.timer);
          removeFromQueue();
          reject(new QueueCancelledError('Operation aborted while waiting for execution slot'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      queue.push(entry);
    });
  }

  private release(priority: LimiterPriority): void {
    this.active = Math.max(0, this.active - 1);
    if (priority === 'interactive') {
      this.activeInteractive = Math.max(0, this.activeInteractive - 1);
    } else {
      this.activeBackground = Math.max(0, this.activeBackground - 1);
    }

    // Always prefer waking interactive waiters first
    this.pumpQueue(this.interactiveQueue, 'interactive');
    this.pumpQueue(this.backgroundQueue, 'background');
  }

  private pumpQueue(queue: QueuedEntry[], priority: LimiterPriority): void {
    while (queue.length > 0 && this.canAdmit(priority)) {
      const next = queue.shift()!;
      if (next.settled) continue;
      next.settled = true;
      if (next.timer) clearTimeout(next.timer);
      next.abortCleanup?.();
      this.admitNow(priority, Math.max(0, Date.now() - next.enqueuedAt));
      next.resolve();
    }
  }
}

export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => fn());
    const tracked = next.finally(() => {
      if (this.tails.get(key) === tracked) {
        this.tails.delete(key);
      }
    });
    this.tails.set(key, tracked);
    return next;
  }
}

export const sharedProcessLimiter = new ConcurrencyLimiter(8);

