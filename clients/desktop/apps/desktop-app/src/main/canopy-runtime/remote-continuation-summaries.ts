import type {
  GenerateHandoffSummaryRequest,
  HandoffSummaryKind,
} from '@canopy/desktop-shared/types';
import { ContinuationSummaryMemo } from '../services/continuation-summary-memo';
import { peekDesktopCanopyRuntime } from './desktop-runtime-access';

const summaries = new ContinuationSummaryMemo();

interface ChatRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const chatKey = ({ projectId, worktreeId, chatId }: ChatRef): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function continuationSummaryRecorder(
  { projectId, worktreeId, chatId }: GenerateHandoffSummaryRequest,
  kind: HandoffSummaryKind | undefined,
): ((conversationText: string, summary: string) => void) | undefined {
  if (
    !peekDesktopCanopyRuntime()?.daemonChatStatePort ||
    kind !== 'continue-on-other-harness' ||
    chatId === undefined
  )
    return undefined;
  const generation = summaries.begin(Date.now());
  return (conversationText, summary) =>
    summaries.remember(
      chatKey({ projectId, worktreeId, chatId }),
      generation,
      conversationText,
      summary,
      Date.now(),
    );
}

export interface HeldContinuationSummary {
  readonly text: string;
  readonly conversationSha256: string;
  readonly expiresAt: number;
  consume(): void;
  release(): void;
}

export function holdContinuationSummary(
  chat: ChatRef,
  holder: string,
): HeldContinuationSummary | undefined {
  const key = chatKey(chat);
  const entry = summaries.hold(key, Date.now(), holder);
  return (
    entry && {
      text: entry.summary,
      conversationSha256: entry.inputFingerprint,
      expiresAt: entry.expiresAt,
      consume: () => summaries.consume(key, entry),
      release: () => summaries.release(entry, holder),
    }
  );
}
