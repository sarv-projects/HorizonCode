/**
 * yield-queue.ts — bounded async yield queue and ordered user follow-up prompt
 * queue for active agent turns (Pass 40).
 */

export class YieldQueue<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;
  private readonly maxBuffer: number;

  constructor(maxBuffer = 1024) {
    this.maxBuffer = Math.max(1, Math.floor(maxBuffer));
  }

  push(item: T): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return true;
    }
    if (this.buffer.length >= this.maxBuffer) return false;
    this.buffer.push(item);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  size(): number {
    return this.buffer.length;
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.buffer.length > 0) {
      return { value: this.buffer.shift()!, done: false };
    }
    if (this.closed) {
      return { value: undefined as unknown as T, done: true };
    }
    return new Promise<IteratorResult<T>>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() };
  }
}

export interface QueuedFollowUp {
  id: string;
  text: string;
  queuedAt: number;
}

/**
 * Ordered follow-up prompt queue so user messages typed mid-turn are drained
 * cleanly at turn boundaries without dropping or reordering.
 */
export class PromptFollowUpQueue {
  private readonly items: QueuedFollowUp[] = [];
  private readonly maxItems: number;
  private seq = 0;

  constructor(maxItems = 32) {
    this.maxItems = Math.max(1, Math.floor(maxItems));
  }

  enqueue(text: string): QueuedFollowUp | null {
    const trimmed = text.trim();
    if (!trimmed || this.items.length >= this.maxItems) return null;
    const entry: QueuedFollowUp = {
      id: `fu-${++this.seq}`,
      text: trimmed,
      queuedAt: Date.now(),
    };
    this.items.push(entry);
    return entry;
  }

  drainNext(): QueuedFollowUp | undefined {
    return this.items.shift();
  }

  drainAll(): QueuedFollowUp[] {
    return this.items.splice(0, this.items.length);
  }

  length(): number {
    return this.items.length;
  }
}
