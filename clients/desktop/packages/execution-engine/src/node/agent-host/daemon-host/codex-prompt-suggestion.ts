export const CODEX_PROMPT_SUGGESTION_WAIT_MS = 10_000;

export interface CodexPromptSuggestionChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface CodexPromptSuggestion extends CodexPromptSuggestionChat {
  readonly turnUserMessageId: string;
  readonly text: string;
}

export interface CodexPromptSuggestionPorts {
  wanted(turnRunId: string): boolean;
  offer(suggestion: CodexPromptSuggestion): void;
  readonly limitMs?: number;
}

export interface CodexFinishedTurn {
  readonly wanted: boolean;
  readonly taken: boolean;
  readonly status: 'completed' | 'interrupted' | 'failed';
  readonly startedTurnId: string | undefined;
  readonly outcomeTurnId: string | undefined;
  readonly signal: AbortSignal;
}

export function codexSuggestionTurn(turn: CodexFinishedTurn): string | null {
  const id = turn.outcomeTurnId ?? turn.startedTurnId;
  if (
    !turn.wanted ||
    !turn.taken ||
    turn.status !== 'completed' ||
    turn.signal.aborted ||
    id === undefined ||
    id.length === 0 ||
    (turn.startedTurnId !== undefined && turn.startedTurnId !== id)
  )
    return null;
  return id;
}

export interface CodexSuggestionFollow {
  readonly threadId: string;
  readonly chat: CodexPromptSuggestionChat;
  readonly turnId: string;
  readonly turnUserMessageId: string;
  readonly sample: (
    turnId: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly offer: (suggestion: CodexPromptSuggestion) => void;
  readonly release: () => Promise<void>;
  readonly signal: AbortSignal;
  readonly limitMs?: number;
}

interface Follow {
  readonly chatKey: string;
  readonly cut: () => void;
  readonly settled: Promise<void>;
}

const chatKeyOf = (chat: CodexPromptSuggestionChat): string =>
  JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);

export function createCodexPromptSuggestionFollows(): {
  follow(input: CodexSuggestionFollow): Promise<void>;
  end(target: {
    readonly threadId?: string | null;
    readonly chat?: CodexPromptSuggestionChat;
  }): Promise<void>;
  endAll(): Promise<void>;
  readonly size: () => number;
} {
  const follows = new Map<string, Follow>();
  const end = (follow: Follow | undefined): Promise<void> => {
    if (!follow) return Promise.resolve();
    follow.cut();
    return follow.settled;
  };
  return {
    follow(input) {
      const cutter = new AbortController();
      const cut = (): void => cutter.abort();
      const limit = setTimeout(
        cut,
        input.limitMs ?? CODEX_PROMPT_SUGGESTION_WAIT_MS,
      );
      limit.unref?.();
      if (input.signal.aborted) cut();
      else input.signal.addEventListener('abort', cut, { once: true });
      const over = new Promise<null>((resolve) => {
        if (cutter.signal.aborted) resolve(null);
        else
          cutter.signal.addEventListener('abort', () => resolve(null), {
            once: true,
          });
      });
      const asked = async (): Promise<void> => {
        if (cutter.signal.aborted) return;
        const sampled = input.sample(input.turnId, cutter.signal);
        void sampled.catch(() => undefined);
        const text = await Promise.race([sampled, over]);
        if (text === null || cutter.signal.aborted) return;
        input.offer({
          ...input.chat,
          turnUserMessageId: input.turnUserMessageId,
          text,
        });
      };
      const previous = follows.get(input.threadId);
      const settled: Promise<void> = asked()
        .catch(() => undefined)
        .then(async () => {
          clearTimeout(limit);
          input.signal.removeEventListener('abort', cut);
          await input.release();
        })
        .catch(() => undefined)
        .finally(() => {
          if (follows.get(input.threadId) === follow)
            follows.delete(input.threadId);
        });
      const follow: Follow = { chatKey: chatKeyOf(input.chat), cut, settled };
      void end(previous);
      follows.set(input.threadId, follow);
      return settled;
    },
    end({ threadId, chat }) {
      const key = chat && chatKeyOf(chat);
      return Promise.all(
        [...follows.entries()]
          .filter(
            ([thread, follow]) =>
              (threadId !== undefined &&
                threadId !== null &&
                thread === threadId) ||
              (key !== undefined && follow.chatKey === key),
          )
          .map(([, follow]) => end(follow)),
      ).then(() => undefined);
    },
    endAll() {
      return Promise.all([...follows.values()].map(end)).then(() => undefined);
    },
    size: () => follows.size,
  };
}
