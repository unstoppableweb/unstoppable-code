import type {
  TelemetryAttentionReason,
  TelemetryAttentionState,
} from '@canopy/protocol/telemetry';
import { getTelemetrySyncService } from './telemetry-sync-service';

export const ATTENTION_GRACE_MS = 15_000;

export type BlockingAttentionState = Extract<
  TelemetryAttentionState,
  'needs_input' | 'blocked'
>;

export interface AttentionSignal {
  projectId: string;
  worktreeId: string;
  chatId: string;
  state: BlockingAttentionState;
  reason: TelemetryAttentionReason;
  sourceId?: string;
  detail?: string;
}

interface TrackedSource {
  signal: AttentionSignal;
  since: string;
  timer: NodeJS.Timeout | null;
  order: number;
}

interface TrackedAttention {
  sources: Map<string, TrackedSource>;
  effectiveSourceId: string;
  published: Pick<AttentionSignal, 'state' | 'reason'> | null;
}

function trackKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}::${worktreeId}::${chatId}`;
}

export class AttentionTracker {
  private readonly tracked = new Map<string, TrackedAttention>();
  private readonly pendingOperations = new Set<Promise<void>>();
  private readonly operationChains = new Map<string, Promise<void>>();
  private nextOrder = 0;
  private disposed = false;

  mark(signal: AttentionSignal): void {
    if (this.disposed) {
      return;
    }
    if (
      signal.projectId.length === 0 ||
      signal.worktreeId.length === 0 ||
      signal.chatId.length === 0
    ) {
      return;
    }
    const key = trackKey(signal.projectId, signal.worktreeId, signal.chatId);
    const sourceId = signal.sourceId ?? `reason:${signal.reason}`;
    const chat = this.tracked.get(key);
    const existing = chat?.sources.get(sourceId);
    if (
      existing &&
      existing.signal.state === signal.state &&
      existing.signal.reason === signal.reason
    ) {
      existing.signal = signal;
      return;
    }
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    const source: TrackedSource = {
      signal,
      since: new Date().toISOString(),
      timer: null,
      order: ++this.nextOrder,
    };
    const next =
      chat ??
      ({
        sources: new Map<string, TrackedSource>(),
        effectiveSourceId: sourceId,
        published: null,
      } satisfies TrackedAttention);
    next.sources.set(sourceId, source);
    next.effectiveSourceId = sourceId;
    this.tracked.set(key, next);
    this.schedulePublish(key, next, sourceId, source);
  }

  clear(
    projectId: string,
    worktreeId: string,
    chatId: string,
    sourceId?: string,
  ): void {
    if (this.disposed) {
      return;
    }
    const key = trackKey(projectId, worktreeId, chatId);
    const chat = this.tracked.get(key);
    if (!chat) {
      return;
    }
    if (sourceId === undefined) {
      this.clearChat(key, chat, projectId, worktreeId, chatId);
      return;
    }
    const source = chat.sources.get(sourceId);
    if (!source) {
      return;
    }
    if (source.timer) clearTimeout(source.timer);
    chat.sources.delete(sourceId);
    if (chat.sources.size === 0) {
      this.clearChat(key, chat, projectId, worktreeId, chatId);
      return;
    }
    if (chat.effectiveSourceId !== sourceId) return;

    const remaining = Array.from(chat.sources.entries()).sort(
      ([, left], [, right]) => right.order - left.order,
    )[0];
    if (!remaining) return;
    chat.effectiveSourceId = remaining[0];
    this.schedulePublish(key, chat, remaining[0], remaining[1]);
  }

  dispose(): void {
    this.disposed = true;
    for (const chat of Array.from(this.tracked.values())) {
      for (const source of Array.from(chat.sources.values())) {
        if (source.timer) clearTimeout(source.timer);
      }
    }
    this.tracked.clear();
  }

  async drain(): Promise<void> {
    while (this.pendingOperations.size > 0) {
      await Promise.allSettled(Array.from(this.pendingOperations));
    }
  }

  private schedulePublish(
    key: string,
    chat: TrackedAttention,
    sourceId: string,
    source: TrackedSource,
  ): void {
    if (
      chat.published?.state === source.signal.state &&
      chat.published.reason === source.signal.reason
    ) {
      return;
    }
    const elapsed = Math.max(0, Date.now() - Date.parse(source.since));
    source.timer = setTimeout(
      () => {
        source.timer = null;
        this.trackOperation(key, () =>
          this.publish(key, chat, sourceId, source),
        );
      },
      Math.max(0, ATTENTION_GRACE_MS - elapsed),
    );
    source.timer.unref?.();
  }

  private clearChat(
    key: string,
    chat: TrackedAttention,
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): void {
    for (const source of Array.from(chat.sources.values())) {
      if (source.timer) clearTimeout(source.timer);
    }
    this.tracked.delete(key);
    if (!chat.published) return;
    const publishedReason = chat.published.reason;
    this.trackOperation(key, () =>
      this.publishClear(projectId, worktreeId, chatId, publishedReason),
    );
  }

  private trackOperation(key: string, operation: () => Promise<void>): void {
    const predecessor = this.operationChains.get(key);
    const run = predecessor
      ? predecessor.then(operation, operation)
      : operation();
    this.operationChains.set(key, run);
    const finish = (): void => {
      this.pendingOperations.delete(run);
      if (this.operationChains.get(key) === run) {
        this.operationChains.delete(key);
      }
    };
    this.pendingOperations.add(run);
    void run.then(finish, finish);
  }

  private async publishClear(
    projectId: string,
    worktreeId: string,
    chatId: string,
    reason: TelemetryAttentionReason,
  ): Promise<void> {
    const service = getTelemetrySyncService();
    try {
      await service.recordAttention(
        projectId,
        worktreeId,
        chatId,
        'clear',
        reason,
        { since: new Date().toISOString() },
      );
      await service.flushWorktreeNow(projectId, worktreeId);
    } catch {}
  }

  private async publish(
    key: string,
    chat: TrackedAttention,
    sourceId: string,
    source: TrackedSource,
  ): Promise<void> {
    if (
      this.disposed ||
      this.tracked.get(key) !== chat ||
      chat.effectiveSourceId !== sourceId ||
      chat.sources.get(sourceId) !== source
    ) {
      return;
    }
    const { projectId, worktreeId, chatId, state, reason, detail } =
      source.signal;
    const service = getTelemetrySyncService();
    try {
      await service.recordAttention(
        projectId,
        worktreeId,
        chatId,
        state,
        reason,
        {
          since: source.since,
          ...(detail !== undefined ? { detail } : {}),
        },
      );
      if (
        this.disposed ||
        this.tracked.get(key) !== chat ||
        chat.effectiveSourceId !== sourceId ||
        chat.sources.get(sourceId) !== source
      ) {
        const currentChat = this.tracked.get(key);
        const currentSourceId = currentChat?.effectiveSourceId;
        const currentSource = currentSourceId
          ? currentChat.sources.get(currentSourceId)
          : undefined;
        if (currentChat && currentSourceId && currentSource?.timer === null) {
          await this.publish(key, currentChat, currentSourceId, currentSource);
          return;
        }
        await this.publishClear(projectId, worktreeId, chatId, reason);
        return;
      }
      chat.published = { state, reason };
      await service.flushWorktreeNow(projectId, worktreeId);
    } catch {}
  }
}

let tracker: AttentionTracker | null = null;

export function getAttentionTracker(): AttentionTracker {
  if (!tracker) {
    tracker = new AttentionTracker();
  }
  return tracker;
}
