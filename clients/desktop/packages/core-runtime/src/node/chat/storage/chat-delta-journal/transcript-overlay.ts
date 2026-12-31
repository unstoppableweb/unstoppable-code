import { createHash } from 'node:crypto';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { activeRowBytes } from './active-turn';
import type { DeltaJournalTranscriptEffect } from './format';
import { ChatDeltaJournalIntegrityError } from './format';
import type { ActiveRowAnchor } from '../chat-transcript-live-positions';

export interface TranscriptOverlayBase {
  exists(chatId: string): Promise<boolean>;
  committedMessageState(
    chatId: string,
    message: PersistedChatMessage,
  ): Promise<'absent' | 'identical' | 'different'>;
  hasCommittedMessage(chatId: string, messageId: string): Promise<boolean>;
  matchesCommitted(
    chatId: string,
    open: PersistedChatMessage,
    committed: PersistedChatMessage,
  ): Promise<boolean>;
  activeMessages(chatId: string): Promise<PersistedChatMessage[]>;
  activeSnapshot?(chatId: string): Promise<{
    messages: PersistedChatMessage[];
    anchors?: Map<string, ActiveRowAnchor>;
  }>;
  iterate(chatId: string): AsyncIterable<PersistedChatMessage>;
  transcriptRevision(chatId: string): Promise<number>;
}

export function rewriteTranscriptRevision(
  toRevision: number,
  prior: number,
): number {
  return Math.max(toRevision, prior + 1);
}

export function messageDigest(message: PersistedChatMessage): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('hex');
}

function cloneAnchors(
  anchors: ReadonlyMap<string, ActiveRowAnchor>,
): Map<string, ActiveRowAnchor> {
  return new Map(
    Array.from(anchors, ([id, anchor]) => [
      id,
      {
        version: 1,
        runId: anchor.runId,
        after: anchor.after,
        tie: anchor.tie,
      },
    ]),
  );
}

function survivingAnchors(
  messages: readonly PersistedChatMessage[],
  anchors: ReadonlyMap<string, ActiveRowAnchor>,
): Map<string, ActiveRowAnchor> {
  if (anchors.size === 0) return new Map();
  const activeIds = new Set(messages.map((message) => message.id));
  return new Map(Array.from(anchors).filter(([id]) => activeIds.has(id)));
}

export function upsertActiveMessages(
  active: readonly PersistedChatMessage[],
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage[] {
  const merged = [...active];
  const positions = new Map(
    merged.map((message, index) => [message.id, index]),
  );
  for (const message of messages) {
    const index = positions.get(message.id);
    if (index === undefined) {
      positions.set(message.id, merged.length);
      merged.push(message);
    } else merged[index] = message;
  }
  return merged;
}

export class ChatTranscriptOverlay {
  private activeRowsBytes = 0;

  private constructor(
    public readonly chatId: string,
    private readonly base: TranscriptOverlayBase,
    private hasBase: boolean,
    private patches: Map<string, PersistedChatMessage>,
    private removed: Set<string>,
    private appended: PersistedChatMessage[],
    private active: PersistedChatMessage[] | undefined,
    private deleted: boolean,
    private revision: number,
    public readonly baseRevision: number,
    private activeAnchors: Map<string, ActiveRowAnchor>,
    private baseAbsent: Set<string> = new Set(),
  ) {}

  public static async open(
    chatId: string,
    base: TranscriptOverlayBase,
    create: boolean,
  ): Promise<ChatTranscriptOverlay> {
    const exists = await base.exists(chatId);
    if (!exists && !create)
      throw new ChatDeltaJournalIntegrityError(
        `Transcript ${chatId} is missing`,
      );
    const revision = exists ? await base.transcriptRevision(chatId) : 0;
    const snapshot = exists
      ? base.activeSnapshot
        ? await base.activeSnapshot(chatId)
        : { messages: await base.activeMessages(chatId) }
      : undefined;
    return new ChatTranscriptOverlay(
      chatId,
      base,
      exists,
      new Map(),
      new Set(),
      [],
      exists ? undefined : [],
      false,
      revision,
      revision,
      snapshot?.anchors
        ? cloneAnchors(snapshot.anchors)
        : new Map<string, ActiveRowAnchor>(),
    );
  }

  public static deletedChat(
    chatId: string,
    base: TranscriptOverlayBase,
  ): ChatTranscriptOverlay {
    return new ChatTranscriptOverlay(
      chatId,
      base,
      false,
      new Map(),
      new Set(),
      [],
      [],
      true,
      0,
      0,
      new Map(),
    );
  }

  public clone(): ChatTranscriptOverlay {
    const copy = new ChatTranscriptOverlay(
      this.chatId,
      this.base,
      this.hasBase,
      new Map(this.patches),
      new Set(this.removed),
      [...this.appended],
      this.active ? [...this.active] : undefined,
      this.deleted,
      this.revision,
      this.baseRevision,
      cloneAnchors(this.activeAnchors),
      new Set(this.baseAbsent),
    );
    copy.activeRowsBytes = this.activeRowsBytes;
    return copy;
  }

  public get isDeleted(): boolean {
    return this.deleted;
  }

  public get transcriptRevision(): number {
    return this.revision;
  }

  public get changesCommittedRows(): boolean {
    return (
      this.deleted ||
      !this.hasBase ||
      this.appended.length > 0 ||
      this.patches.size > 0 ||
      this.removed.size > 0
    );
  }

  public activeProjection():
    | {
        messages: PersistedChatMessage[];
        transcriptRevision: number;
        anchors?: Map<string, ActiveRowAnchor>;
      }
    | undefined {
    if (this.changesCommittedRows || !this.active) return undefined;
    const anchors = survivingAnchors(this.active, this.activeAnchors);
    return {
      messages: [...this.active],
      transcriptRevision: this.revision,
      ...(anchors.size > 0 ? { anchors } : {}),
    };
  }

  public get hasOrdinaryActiveRows(): boolean {
    if (this.changesCommittedRows || !this.active) return false;
    return this.active.some((message) => !this.activeAnchors.has(message.id));
  }

  public get activeBytes(): number {
    if (this.changesCommittedRows || !this.active) return 0;
    return this.activeRowsBytes;
  }

  private setActive(
    next: PersistedChatMessage[],
    anchors: ReadonlyMap<string, ActiveRowAnchor> = this.activeAnchors,
  ): void {
    const previous = this.active;
    let bytes = 0;
    if (!previous || previous.length === 0)
      for (const message of next) bytes += activeRowBytes(message);
    else {
      bytes = this.activeRowsBytes;
      const kept = new Set(next);
      for (const message of previous)
        if (!kept.has(message)) bytes -= activeRowBytes(message);
      const prior = new Set(previous);
      for (const message of next)
        if (!prior.has(message)) bytes += activeRowBytes(message);
    }
    this.active = next;
    this.activeRowsBytes = bytes;
    this.activeAnchors = survivingAnchors(next, anchors);
  }

  private async baseCommittedState(
    message: PersistedChatMessage,
  ): Promise<'absent' | 'identical' | 'different'> {
    if (this.baseAbsent.has(message.id)) return 'absent';
    const state = await this.base.committedMessageState(this.chatId, message);
    if (state === 'absent') this.baseAbsent.add(message.id);
    return state;
  }

  private appendedMessage(id: string): PersistedChatMessage | undefined {
    for (let index = this.appended.length - 1; index >= 0; index -= 1)
      if (this.appended[index].id === id) return this.appended[index];
    return undefined;
  }

  public async committedMessageState(
    message: PersistedChatMessage,
  ): Promise<'absent' | 'identical' | 'different'> {
    const existing =
      this.appendedMessage(message.id) ??
      (this.hasBase && !this.removed.has(message.id)
        ? this.patches.get(message.id)
        : undefined);
    if (existing)
      return messageDigest(existing) === messageDigest(message) ||
        (await this.base.matchesCommitted(this.chatId, message, existing))
        ? 'identical'
        : 'different';
    if (!this.hasBase || this.removed.has(message.id)) return 'absent';
    return this.baseCommittedState(message);
  }

  public async hasCommittedMessage(messageId: string): Promise<boolean> {
    if (this.appendedMessage(messageId)) return true;
    if (!this.hasBase || this.removed.has(messageId)) return false;
    if (this.patches.has(messageId)) return true;
    if (this.baseAbsent.has(messageId)) return false;
    const committed = await this.base.hasCommittedMessage(
      this.chatId,
      messageId,
    );
    if (!committed) this.baseAbsent.add(messageId);
    return committed;
  }

  public async activeMessages(): Promise<PersistedChatMessage[]> {
    return this.active
      ? [...this.active]
      : this.base.activeMessages(this.chatId);
  }

  public async *committed(): AsyncGenerator<PersistedChatMessage> {
    if (this.hasBase)
      for await (const row of this.base.iterate(this.chatId)) {
        if (this.removed.has(row.id)) continue;
        yield this.patches.get(row.id) ?? row;
      }
    yield* this.appended;
  }

  private assertLive(): void {
    if (this.deleted)
      throw new ChatDeltaJournalIntegrityError(
        `Transcript ${this.chatId} was deleted`,
      );
  }

  private async append(
    messages: readonly PersistedChatMessage[],
  ): Promise<void> {
    const prepared: PersistedChatMessage[] = [];
    const ids = new Set<string>();
    for (const message of messages) {
      const state = await this.committedMessageState(message);
      if (state === 'different')
        throw new Error(`Conflicting committed message ${message.id}`);
      if (state === 'identical') continue;
      if (ids.has(message.id)) throw new Error('Duplicate message in append');
      ids.add(message.id);
      prepared.push(message);
    }
    if (prepared.length === 0) return;
    const active = await this.activeMessages();
    const pendingIds: string[] = [];
    for (const message of active)
      if (!(await this.hasCommittedMessage(message.id)))
        pendingIds.push(message.id);
    if (
      prepared.some((message, index) =>
        index < pendingIds.length ? message.id !== pendingIds[index] : false,
      )
    )
      throw new Error('Finalized messages must follow active transcript order');
    this.appended.push(...prepared);
    this.setActive(active.filter((message) => !ids.has(message.id)));
    this.revision += 1;
  }

  private async writeActive(
    messages: readonly PersistedChatMessage[],
    allowRemoval: boolean,
    anchors: ReadonlyMap<string, ActiveRowAnchor> = this.activeAnchors,
  ): Promise<void> {
    const stored: PersistedChatMessage[] = [];
    const ids = new Set<string>();
    for (const message of messages) {
      if (ids.has(message.id)) throw new Error('Duplicate active message');
      ids.add(message.id);
      const state = await this.committedMessageState(message);
      if (state === 'different')
        throw new Error('Active message conflicts with committed history');
      if (state === 'absent') stored.push(message);
    }
    if (!allowRemoval)
      for (const message of await this.activeMessages())
        if (
          !ids.has(message.id) &&
          !(await this.hasCommittedMessage(message.id))
        )
          throw new Error(
            'Active transcript replacement would discard an uncommitted message',
          );
    this.setActive(stored, anchors);
    this.revision += 1;
  }

  private async replaceRows(
    rows: readonly PersistedChatMessage[],
    activeTailCount: number,
    revision: number,
  ): Promise<void> {
    const anchorsBeforeRewrite = cloneAnchors(this.activeAnchors);
    const split = rows.length - activeTailCount;
    this.revision = revision;
    this.hasBase = false;
    this.patches = new Map();
    this.removed = new Set();
    this.appended = rows.slice(0, split);
    this.setActive([], new Map());
    const mutable = rows.slice(split);
    if (mutable.length)
      await this.writeActive(mutable, false, anchorsBeforeRewrite);
  }

  private async admit(effect: DeltaJournalTranscriptEffect): Promise<void> {
    if (
      effect.kind !== 'append' &&
      effect.kind !== 'active' &&
      effect.kind !== 'active-replace'
    )
      return;
    if (effect.create) return;
    const active = await this.activeMessages();
    const ids = new Set<string>();
    const appended: string[] = [];
    for (const message of effect.messages) {
      ids.add(message.id);
      const state = await this.committedMessageState(message);
      if (state === 'different')
        throw new Error(`Conflicting committed message ${message.id}`);
      if (state === 'absent') appended.push(message.id);
    }
    if (effect.kind === 'active') {
      if (active.some((message) => !ids.has(message.id)))
        throw new Error('Active update would discard uncommitted messages');
    } else if (
      effect.kind === 'append' &&
      appended.some(
        (id, ordinal) => ordinal < active.length && active[ordinal].id !== id,
      )
    )
      throw new Error('Finalized messages must follow active transcript order');
  }

  private async patch(
    effect: {
      patches: readonly PersistedChatMessage[];
      removedMessageIds: readonly string[];
      tail: readonly PersistedChatMessage[];
      activeTailCount: number;
    },
    revision: number,
  ): Promise<void> {
    const anchorsBeforeRewrite = cloneAnchors(this.activeAnchors);
    this.revision = revision;
    const tailIds = new Set(effect.tail.map((message) => message.id));
    const dropped = new Set([
      ...effect.removedMessageIds,
      ...Array.from(tailIds),
    ]);
    const replacements = new Map(
      effect.patches.map((message) => [message.id, message]),
    );
    if (this.hasBase) {
      for (const id of Array.from(dropped)) {
        this.patches.delete(id);
        this.removed.add(id);
      }
      for (const [id, message] of Array.from(replacements))
        if (
          !this.removed.has(id) &&
          (this.patches.has(id) ||
            (await this.base.hasCommittedMessage(this.chatId, id)))
        )
          this.patches.set(id, message);
    }
    this.appended = this.appended
      .filter((message) => !dropped.has(message.id))
      .map((message) => replacements.get(message.id) ?? message);
    const split = effect.tail.length - effect.activeTailCount;
    this.appended.push(...effect.tail.slice(0, split));
    this.setActive([], new Map());
    const mutable = effect.tail.slice(split);
    if (mutable.length)
      await this.writeActive(mutable, false, anchorsBeforeRewrite);
  }

  public async apply(
    effect: DeltaJournalTranscriptEffect,
    toRevision: number,
  ): Promise<void> {
    if (effect.chatId !== this.chatId)
      throw new Error('Transcript effect targets another chat');
    if (effect.kind === 'delete') {
      this.deleted = true;
      this.activeAnchors = new Map();
      return;
    }
    this.assertLive();
    await this.admit(effect);
    switch (effect.kind) {
      case 'append':
        return this.append(effect.messages);
      case 'active':
        return this.writeActive(effect.messages, false);
      case 'active-replace':
        return this.writeActive(effect.messages, true);
      case 'active-upsert':
        return this.writeActive(
          upsertActiveMessages(await this.activeMessages(), effect.messages),
          false,
        );
      case 'replace':
        return this.replaceRows(
          effect.messages,
          effect.activeTailCount,
          rewriteTranscriptRevision(toRevision, effect.priorTranscriptRevision),
        );
      case 'patch':
        return this.patch(
          effect,
          rewriteTranscriptRevision(toRevision, effect.priorTranscriptRevision),
        );
    }
  }
}
