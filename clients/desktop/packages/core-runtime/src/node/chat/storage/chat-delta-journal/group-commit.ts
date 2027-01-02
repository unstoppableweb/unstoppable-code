export const GROUP_COMMIT_MAX_RECORDS = 256;
export const GROUP_COMMIT_MAX_BYTES = 1024 * 1024;

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PendingBatch {
  start: number;
  bytes: number;
  frames: Buffer[];
  waiters: Waiter[];
}

export interface GroupCommitBatch {
  start: number;
  frames: readonly Buffer[];
  bytes: number;
}

export interface GroupCommitLimits {
  maxRecords: number;
  maxBytes: number;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class GroupCommitQueue {
  private readonly batches: PendingBatch[] = [];
  private flushing: Promise<void> | undefined;
  private failure: Error | undefined;
  private lastDurable: Promise<void> | undefined;

  public constructor(
    private readonly writeBatch: (batch: GroupCommitBatch) => Promise<void>,
    private readonly onFailure: (error: Error) => void,
    private readonly limits: GroupCommitLimits = {
      maxRecords: GROUP_COMMIT_MAX_RECORDS,
      maxBytes: GROUP_COMMIT_MAX_BYTES,
    },
  ) {}

  public get active(): boolean {
    return this.flushing !== undefined;
  }

  public settled(): Promise<void> {
    return this.flushing
      ? (this.lastDurable ?? Promise.resolve())
      : Promise.resolve();
  }

  public joinableStart(): number | undefined {
    const tail = this.batches[this.batches.length - 1];
    return tail && tail.frames.length < this.limits.maxRecords
      ? tail.start
      : undefined;
  }

  public fits(frameBytes: number): boolean {
    const tail = this.batches[this.batches.length - 1];
    return (
      tail !== undefined &&
      tail.frames.length < this.limits.maxRecords &&
      tail.bytes + frameBytes <= this.limits.maxBytes
    );
  }

  public add(
    offset: number,
    frame: Buffer,
    joinStart: number | undefined,
  ): Promise<void> {
    if (this.failure)
      throw Object.assign(new Error('Delta journal batch queue has failed'), {
        cause: this.failure,
      });
    const tail = this.batches[this.batches.length - 1];
    if (tail && tail.start + tail.bytes !== offset)
      throw new Error('Delta journal batches are not contiguous');
    let batch: PendingBatch;
    if (joinStart === undefined) {
      batch = { start: offset, bytes: 0, frames: [], waiters: [] };
      this.batches.push(batch);
    } else {
      if (!tail || tail.start !== joinStart || !this.fits(frame.length))
        throw new Error('Delta journal record cannot join its batch');
      batch = tail;
    }
    batch.frames.push(frame);
    batch.bytes += frame.length;
    const durable = new Promise<void>((resolve, reject) => {
      batch.waiters.push({ resolve, reject });
    });
    durable.catch(() => undefined);
    this.lastDurable = durable;
    if (!this.flushing) {
      const flushing = this.flush();
      this.flushing = flushing;
      flushing.catch(() => undefined);
    }
    return durable;
  }

  private async flush(): Promise<void> {
    try {
      for (;;) {
        const batch = this.batches.shift();
        if (!batch) return;
        try {
          await this.writeBatch({
            start: batch.start,
            frames: batch.frames,
            bytes: batch.bytes,
          });
        } catch (error) {
          const failure = toError(error);
          this.failure = failure;
          this.onFailure(failure);
          const rejected = [batch, ...this.batches.splice(0)];
          for (const failed of rejected)
            for (const waiter of failed.waiters) waiter.reject(failure);
          throw failure;
        }
        for (const waiter of batch.waiters) waiter.resolve();
      }
    } finally {
      this.flushing = undefined;
    }
  }
}
