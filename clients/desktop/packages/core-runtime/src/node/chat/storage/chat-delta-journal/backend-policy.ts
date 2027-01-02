import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { MAX_RECORD_PAYLOAD_BYTES } from './format';
import { upsertActiveMessages } from './transcript-overlay';
import type { ChatTranscriptWrite } from '../chat-storage-transactions';
import type { DeltaJournalWrite } from './writer';

export interface JournalWriteForms {
  patches: Map<
    string,
    {
      patches: PersistedChatMessage[];
      removedMessageIds: string[];
      tail: PersistedChatMessage[];
      activeTailCount: number;
    }
  >;
  active: Map<string, ActiveWriteForm>;
}

export interface ActiveWriteForm {
  previous: readonly PersistedChatMessage[];
  next: PersistedChatMessage[];
  changed: Set<string>;
}

export const LARGE_JOURNAL_RECORD_BYTES = Math.floor(
  MAX_RECORD_PAYLOAD_BYTES * 0.75,
);

const WRITE_OVERHEAD_BYTES = 256;
const RECORD_OVERHEAD_BYTES = 1024;

export function activeUpserts(
  form: ActiveWriteForm,
): PersistedChatMessage[] | undefined {
  const upserts = form.next.filter((message) => form.changed.has(message.id));
  const merged = upsertActiveMessages(form.previous, upserts);
  if (
    merged.length !== form.next.length ||
    merged.some((message, index) => message.id !== form.next[index].id)
  )
    return undefined;
  return upserts;
}

export function journalWritesFor(
  writes: readonly ChatTranscriptWrite[],
  forms: JournalWriteForms,
): DeltaJournalWrite[] {
  return writes.map((write): DeltaJournalWrite => {
    const patch = forms.patches.get(write.chatId);
    if (patch) return { chatId: write.chatId, kind: 'patch', ...patch };
    const active = forms.active.get(write.chatId);
    if (write.kind === 'active' && active) {
      const upserts = activeUpserts(active);
      if (upserts)
        return {
          chatId: write.chatId,
          kind: 'active-upsert',
          messages: upserts,
        };
    }
    return write;
  });
}

export function estimateJournalBytes(
  writes: readonly DeltaJournalWrite[],
): number {
  let bytes = RECORD_OVERHEAD_BYTES;
  for (const write of writes) {
    bytes += WRITE_OVERHEAD_BYTES;
    const rows =
      write.kind === 'patch'
        ? [...write.patches, ...write.tail]
        : Array.isArray(write.messages)
          ? write.messages
          : [];
    for (const row of rows)
      bytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
  }
  return bytes;
}

export interface PromotionRetryOptions {
  delayMs?: number;
  limit?: number;
}

const MAX_PROMOTION_RETRY_DELAY_MS = 30 * 60 * 1000;

export class PromotionRetry {
  private failures = 0;
  private notBefore = 0;
  private active = false;

  public constructor(private readonly options: PromotionRetryOptions = {}) {}

  public failed(now: number = Date.now()): void {
    this.failures += 1;
    this.active = false;
    const delay = (this.options.delayMs ?? 30_000) * 2 ** (this.failures - 1);
    this.notBefore = now + Math.min(delay, MAX_PROMOTION_RETRY_DELAY_MS);
  }

  public reset(): void {
    this.failures = 0;
    this.active = false;
  }

  public activity(): void {
    if (this.failures > 0) this.active = true;
  }

  public canAttempt(now: number = Date.now()): boolean {
    return this.failures === 0 || this.due(now);
  }

  public failureCount(): number {
    return this.failures;
  }

  public exhausted(): boolean {
    return this.failures > (this.options.limit ?? 5);
  }

  public due(now: number = Date.now()): boolean {
    return (
      this.failures > 0 &&
      this.active &&
      this.failures <= (this.options.limit ?? 5) &&
      now >= this.notBefore
    );
  }
}
