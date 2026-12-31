import { OrgTranscriptError } from './errors';

export class DownloadSlots {
  private readonly held = new Map<string, number>();

  constructor(
    private readonly capacity: number,
    private readonly retryAfterSeconds: number,
  ) {}

  acquire(key: string): () => void {
    const current = this.held.get(key) ?? 0;
    if (current >= this.capacity) {
      throw new OrgTranscriptError('busy', 'Too many downloads in progress', {
        retryAfterSeconds: this.retryAfterSeconds,
      });
    }
    this.held.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.held.get(key) ?? 1) - 1;
      if (remaining <= 0) this.held.delete(key);
      else this.held.set(key, remaining);
    };
  }

  inUse(key: string): number {
    return this.held.get(key) ?? 0;
  }
}

export const sessionDownloadSlots = new DownloadSlots(2, 5);
export const exportDownloadSlots = new DownloadSlots(2, 30);
