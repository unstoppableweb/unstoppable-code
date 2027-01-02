import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { ActiveTurnDelta } from '../storage/chat-delta-journal/active-turn';

export interface ActiveTurnTextState {
  committedFingerprint: string;
  transcriptRevision: number;
}

interface CachedChat extends ActiveTurnTextState {
  order: string[];
  texts: Map<string, string>;
}

const DEFAULT_CACHED_CHATS = 32;

export class ActiveTurnSearchText {
  private readonly chats = new Map<string, CachedChat>();

  public constructor(
    private readonly extract: (
      message: PersistedChatMessage,
      key: string,
    ) => string,
    private readonly limit = DEFAULT_CACHED_CHATS,
  ) {}

  public state(key: string): ActiveTurnTextState | undefined {
    const chat = this.chats.get(key);
    return chat
      ? {
          committedFingerprint: chat.committedFingerprint,
          transcriptRevision: chat.transcriptRevision,
        }
      : undefined;
  }

  private remember(key: string, chat: CachedChat): void {
    this.chats.delete(key);
    this.chats.set(key, chat);
    while (this.chats.size > this.limit) {
      const oldest = this.chats.keys().next();
      if (oldest.done) break;
      this.chats.delete(oldest.value);
    }
  }

  private static body(chat: CachedChat): string {
    const text: string[] = [];
    for (const id of chat.order) {
      const value = chat.texts.get(id);
      if (value) text.push(value);
    }
    return text.join('\n\n');
  }

  public reset(
    key: string,
    state: ActiveTurnTextState,
    rows: ReadonlyArray<{ id: string; text: string }>,
  ): string {
    const chat: CachedChat = {
      ...state,
      order: rows.map((row) => row.id),
      texts: new Map(rows.map((row) => [row.id, row.text])),
    };
    this.remember(key, chat);
    return ActiveTurnSearchText.body(chat);
  }

  public apply(
    key: string,
    committedFingerprint: string,
    since: number,
    delta: ActiveTurnDelta,
  ): string | undefined {
    const chat = this.chats.get(key);
    if (
      !chat ||
      chat.committedFingerprint !== committedFingerprint ||
      chat.transcriptRevision !== since
    ) {
      this.chats.delete(key);
      return undefined;
    }
    const texts = new Map<string, string>();
    for (const message of delta.changed)
      texts.set(message.id, this.extract(message, key));
    for (const id of delta.order) {
      if (texts.has(id)) continue;
      const cached = chat.texts.get(id);
      if (cached === undefined) {
        this.chats.delete(key);
        return undefined;
      }
      texts.set(id, cached);
    }
    const next: CachedChat = {
      committedFingerprint,
      transcriptRevision: delta.transcriptRevision,
      order: [...delta.order],
      texts,
    };
    this.remember(key, next);
    return ActiveTurnSearchText.body(next);
  }

  public delete(key: string): void {
    this.chats.delete(key);
  }

  public deletePrefix(prefix: string): void {
    for (const key of Array.from(this.chats.keys()))
      if (key.startsWith(prefix)) this.chats.delete(key);
  }
}
