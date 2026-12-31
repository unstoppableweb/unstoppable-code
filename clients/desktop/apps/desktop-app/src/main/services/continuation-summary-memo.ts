import { createHash } from 'node:crypto';

const CONTINUATION_SUMMARY_TTL_MS = 10 * 60_000;

interface ContinuationSummary {
  readonly generation: number;
  readonly inputFingerprint: string;
  readonly summary: string;
  readonly expiresAt: number;
  holder?: string;
  used?: boolean;
}

function fingerprint(conversationText: string): string {
  return createHash('sha256').update(conversationText).digest('hex');
}

export class ContinuationSummaryMemo {
  private readonly summaries = new Map<string, ContinuationSummary>();
  private latestGeneration = 0;

  begin(now: number): number {
    this.latestGeneration = Math.max(now, this.latestGeneration + 1);
    return this.latestGeneration;
  }

  remember(
    chatKey: string,
    generation: number,
    conversationText: string,
    summary: string,
    now: number,
  ): void {
    for (const [key, entry] of this.summaries)
      if (entry.expiresAt <= now) this.summaries.delete(key);
    const current = this.summaries.get(chatKey);
    if (
      generation <= now - CONTINUATION_SUMMARY_TTL_MS ||
      (current && current.generation > generation)
    )
      return;
    this.summaries.set(chatKey, {
      generation,
      inputFingerprint: fingerprint(conversationText),
      summary,
      expiresAt: now + CONTINUATION_SUMMARY_TTL_MS,
    });
  }

  private available(
    chatKey: string,
    now: number,
    holder: string,
  ): ContinuationSummary | undefined {
    const entry = this.summaries.get(chatKey);
    return entry &&
      entry.used !== true &&
      entry.expiresAt > now &&
      (entry.holder === undefined || entry.holder === holder)
      ? entry
      : undefined;
  }

  hold(
    chatKey: string,
    now: number,
    holder: string,
  ): ContinuationSummary | undefined {
    const entry = this.available(chatKey, now, holder);
    if (entry) entry.holder = holder;
    return entry;
  }

  consume(chatKey: string, entry: ContinuationSummary): void {
    if (this.summaries.get(chatKey) === entry) entry.used = true;
  }

  release(entry: ContinuationSummary, holder: string): void {
    if (entry.holder === holder) delete entry.holder;
  }
}
