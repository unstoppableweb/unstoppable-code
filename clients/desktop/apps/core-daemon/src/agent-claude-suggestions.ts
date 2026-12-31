import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import { registerDaemonAgentSessionEnder } from './agent-worktree-closing';

export const DAEMON_PROMPT_SUGGESTION_WAIT_MS = 10_000;
export const DAEMON_PROMPT_SUGGESTION_CHECK_MS = 1_000;

export interface DaemonPromptSuggestionChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonPromptSuggestion extends DaemonPromptSuggestionChat {
  readonly turnUserMessageId: string;
  readonly text: string;
}

export interface DaemonPromptSuggestionHost {
  wanted(turnRunId: string): boolean;
  offer(suggestion: DaemonPromptSuggestion): void;
}

let host: DaemonPromptSuggestionHost | undefined;

export function registerDaemonPromptSuggestionHost(
  next: DaemonPromptSuggestionHost,
): () => void {
  host = next;
  return () => {
    if (host === next) host = undefined;
  };
}

export function daemonPromptSuggestionsWanted(turnRunId: string): boolean {
  return host?.wanted(turnRunId) === true;
}

interface Wait {
  readonly chat: DaemonPromptSuggestionChat;
  readonly turnUserMessageId: string;
  end(): Promise<void>;
}

const waits = new Map<string, Wait>();

const keyOf = (chat: DaemonPromptSuggestionChat): string =>
  JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);

export function awaitDaemonPromptSuggestion(
  chat: DaemonPromptSuggestionChat,
  options: {
    readonly turnUserMessageId: string;
    readonly destroy: () => unknown;
    readonly account?: () => string | null | undefined;
    readonly limitMs?: number;
    readonly checkMs?: number;
  },
): Promise<void> {
  const key = keyOf(chat);
  const account = options.account?.();
  let cut: () => void = () => undefined;
  const over = new Promise<void>((resolve) => {
    cut = resolve;
  });
  const limit = setTimeout(
    cut,
    options.limitMs ?? DAEMON_PROMPT_SUGGESTION_WAIT_MS,
  );
  limit.unref?.();
  const check = setInterval(() => {
    const now = options.account?.();
    if (now !== undefined && account !== undefined && now !== account) cut();
  }, options.checkMs ?? DAEMON_PROMPT_SUGGESTION_CHECK_MS);
  check.unref?.();
  const gone = over
    .then(async () => {
      clearTimeout(limit);
      clearInterval(check);
      await options.destroy();
    })
    .catch(() => undefined)
    .finally(() => {
      if (waits.get(key) === wait) waits.delete(key);
    });
  const wait: Wait = {
    chat,
    turnUserMessageId: options.turnUserMessageId,
    end: () => {
      cut();
      return gone;
    },
  };
  void waits.get(key)?.end();
  waits.set(key, wait);
  return gone;
}

export function endDaemonPromptSuggestionWait(
  chat: DaemonPromptSuggestionChat,
): Promise<void> {
  return waits.get(keyOf(chat))?.end() ?? Promise.resolve();
}

export async function endDaemonPromptSuggestionWaits(): Promise<void> {
  await Promise.all([...waits.values()].map((wait) => wait.end()));
}

registerDaemonAgentSessionEnder((ends) =>
  Promise.all(
    [...waits.values()]
      .filter((wait) => ends(wait.chat, false))
      .map((wait) => wait.end()),
  ),
);

export function offerDaemonPromptSuggestion(
  suggestion: DaemonPromptSuggestion,
  hide: DaemonSecretHiding,
): void {
  const text = hide(suggestion.text)?.value;
  if (typeof text === 'string') host?.offer({ ...suggestion, text });
  const wait = waits.get(keyOf(suggestion));
  if (wait?.turnUserMessageId === suggestion.turnUserMessageId) void wait.end();
}
