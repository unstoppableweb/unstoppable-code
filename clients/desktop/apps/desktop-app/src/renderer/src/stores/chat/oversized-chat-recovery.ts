import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { HandoffModelUnavailableError } from '@/lib/handoff-model-repair';
import { chatBackendFor } from './backend';
import { sessionHandoffDraft } from './handoff-draft';
import { buildHandoffSummaryInput } from './messages';
import type { ChatState } from './state';
import { worktreeKey } from './utils';

export interface OversizedChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

type RecoveryStore = Pick<
  ChatState,
  'createTab' | 'saveTabDraft' | 'worktreeChats'
>;

/**
 * Whether this computer can start the new chat: it writes the summary and
 * owns the chats. Another computer's chat and a cloud chat refuse handoff
 * summaries, so their notice keeps only the copy.
 */
export function canStartChatFromSummary(target: {
  readonly projectId: string;
}): boolean {
  return (
    !isPairedComputerId(target.projectId) && !isWebCoreScope(target.projectId)
  );
}

/** A chat's summary request, as every mounted notice for it shows it. */
export interface StartChatFromSummaryState {
  readonly starting: boolean;
  readonly error: string | null;
}

const IDLE: StartChatFromSummaryState = { starting: false, error: null };

// Module-level so a notice that remounts mid-request still sees the request
// and its outcome.
const summaryStates = new Map<string, StartChatFromSummaryState>();
const listeners = new Set<() => void>();

function setSummaryState(
  chatId: string,
  state: StartChatFromSummaryState,
): void {
  summaryStates.set(chatId, state);
  for (const listener of listeners) listener();
}

export function subscribeStartChatFromSummary(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readStartChatFromSummary(
  chatId: string,
): StartChatFromSummaryState {
  return summaryStates.get(chatId) ?? IDLE;
}

/**
 * Recovery for a chat whose history passed a model gateway's size limit
 * (CAN-10317). Every retry would resend the same history, so this opens a new
 * chat whose draft is a summary of the old one, for the user to review and
 * send. The source chat is left as it is.
 *
 * The summary input is the chat's text alone: no images, file bodies or tool
 * output, and at most its most recent 24,000 characters. Main rebuilds it from
 * the stored transcript the same way. So the summary request can't pass the
 * limit the chat did.
 *
 * At most one request runs per chat. A failure is kept as the chat's `error`
 * until the next attempt, and is rethrown for the caller to report.
 */
export async function startChatFromSummary(
  getState: () => RecoveryStore,
  target: OversizedChatTarget,
): Promise<void> {
  if (readStartChatFromSummary(target.chatId).starting) return;
  setSummaryState(target.chatId, { starting: true, error: null });
  try {
    await startFromSummary(getState, target);
    setSummaryState(target.chatId, IDLE);
  } catch (cause: unknown) {
    setSummaryState(target.chatId, {
      starting: false,
      error:
        cause instanceof Error && cause.message
          ? cause.message
          : "Couldn't start the new chat.",
    });
    throw cause;
  }
}

async function startFromSummary(
  getState: () => RecoveryStore,
  target: OversizedChatTarget,
): Promise<void> {
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  const source = getState().worktreeChats[worktreeKey(scope)]?.tabs.find(
    (tab) => tab.id === target.chatId,
  );
  if (!source || source.kind === 'file') {
    throw new Error('This chat is no longer open.');
  }
  const response = await chatBackendFor(scope).chat.generateHandoffSummary({
    ...scope,
    conversationText: buildHandoffSummaryInput(source.messages),
    kind: 'oversized-chat',
    chatId: target.chatId,
  });
  if (response.modelUnavailable) {
    throw new HandoffModelUnavailableError(
      response.modelUnavailable,
      'oversized-chat',
    );
  }
  const summary = response.summary.trim();
  if (!summary) throw new Error('Summary generation returned no content.');

  getState().createTab(scope);
  const newTabId = getState().worktreeChats[worktreeKey(scope)]?.activeTabId;
  if (!newTabId || newTabId === target.chatId) {
    throw new Error("Couldn't start the new chat.");
  }
  getState().saveTabDraft(newTabId, sessionHandoffDraft(summary));
}
