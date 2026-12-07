import { createHash } from 'node:crypto';

/** How long a continuation summary waits for its fork (CAN-9101). */
const CONTINUATION_SUMMARY_TTL_MS = 10 * 60_000;

/** A remembered summary; the fork that uses it consumes this entry. */
export interface ContinuationSummary {
  readonly generation: number;
  readonly inputFingerprint: string;
  readonly summary: string;
  readonly expiresAt: number;
  /** The fork that matched it and hasn't published yet. */
  holder?: string;
  /** Used by a fork; kept until it expires so its generation still counts. */
  used?: boolean;
}

function fingerprint(conversationText: string): string {
  return createHash('sha256').update(conversationText).digest('hex');
}

/** Summaries built from this computer's own transcripts: one per chat, used once (CAN-9101). */
export class ContinuationSummaryMemo {
  private readonly summaries = new Map<string, ContinuationSummary>();
  private latestGeneration = 0;

  /**
   * Order a summary request when it reads its transcript. The generation is
   * its start time (kept increasing), so `remember` can tell its age.
   */
  begin(now: number): number {
    this.latestGeneration = Math.max(now, this.latestGeneration + 1);
    return this.latestGeneration;
  }

  /**
   * An older request's late result never replaces a newer summary, nor
   * revives the chat's summary after a fork used it: a used entry blocks it
   * until the entry expires, and by then the late request started more than
   * the TTL ago, which `remember` drops too.
   */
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

  /**
   * The chat's live, unused summary of exactly this input, reserved for
   * `holder` until it consumes or releases it; another fork can't match it
   * meanwhile.
   */
  match(
    chatKey: string,
    conversationText: string,
    now: number,
    holder: string,
  ): ContinuationSummary | undefined {
    const entry = this.summaries.get(chatKey);
    if (
      !entry ||
      entry.used === true ||
      entry.expiresAt <= now ||
      (entry.holder !== undefined && entry.holder !== holder) ||
      entry.inputFingerprint !== fingerprint(conversationText)
    )
      return undefined;
    entry.holder = holder;
    return entry;
  }

  /** Use the entry once its fork applied; a summary that replaced it stays. */
  consume(chatKey: string, entry: ContinuationSummary): void {
    if (this.summaries.get(chatKey) === entry) entry.used = true;
  }

  /** The fork didn't apply: the summary is free for the retry. */
  release(entry: ContinuationSummary, holder: string): void {
    if (entry.holder === holder) delete entry.holder;
  }
}
