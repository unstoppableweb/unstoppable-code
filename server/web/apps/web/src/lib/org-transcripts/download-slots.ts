import { OrgTranscriptError } from './errors';

/**
 * In-process download slots, per web replica (docs/organization-transcripts.md
 * "Known limits"). A caller takes a slot and must release it in a `finally`
 * and on client abort.
 */
export class DownloadSlots {
  private readonly held = new Map<string, number>();

  constructor(
    private readonly capacity: number,
    private readonly retryAfterSeconds: number,
  ) {}

  /** Takes a slot for `key` or refuses with `busy`. The release is idempotent. */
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

/** Single-session downloads: 2 at a time per replica. */
export const sessionDownloadSlots = new DownloadSlots(2, 5);
/** Export downloads: 2 at a time per organization per replica. */
export const exportDownloadSlots = new DownloadSlots(2, 30);
