import {
  unacceptedTurnTimerId,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { MainHostedTurnTarget } from './daemon-chat-provider-event-route';
import {
  isServiceBusy,
  readRepeatingWhileBusy,
} from './service-overload-repeat';

export type PairedMessageInChat =
  | 'held'
  | 'not_run'
  | 'no_chat'
  | 'absent'
  | 'busy'
  | 'unknown';

const MESSAGE_IN_CHAT_BUDGET_MS = 10_000;

export async function pairedMessageInChat({
  projectId: workspaceId,
  worktreeId,
  chatId,
  userMessageId,
}: MainHostedTurnTarget): Promise<PairedMessageInChat> {
  try {
    const [{ getActiveDesktopRuntimeIfAccepting }, { desktopChatReader }] =
      await Promise.all([
        import('./desktop-runtime'),
        import('./desktop-runtime-identity'),
      ]);
    const runtime = getActiveDesktopRuntimeIfAccepting();
    if (!runtime?.daemonChatStatePort) return 'unknown';
    const options = {
      caller: desktopChatReader('chat-state-port'),
      signal: AbortSignal.timeout(MESSAGE_IN_CHAT_BUDGET_MS),
    };
    const deadlineAt = new Date(
      Date.now() + MESSAGE_IN_CHAT_BUDGET_MS,
    ).toISOString();
    const { tabs, archives, runtimeByChatId } = await readRepeatingWhileBusy(
      () =>
        runtime.query(
          'core.chat.snapshot.get',
          { scope: { workspaceId, worktreeId } },
          options,
        ),
      deadlineAt,
    );
    const tab = tabs.items.find((item) => item.chatId === chatId);
    if (!tab)
      return archives.some((archived) => archived.chatId === chatId)
        ? 'unknown'
        : 'no_chat';
    const isMessage = ({ inputId }: { readonly inputId: string }): boolean =>
      inputId === userMessageId;
    if (runtimeByChatId[chatId]?.queuedInputs?.some(isMessage)) return 'held';
    const rows = new Set<string>();
    let earlier: { before: number; transcriptRevision: number } | undefined;
    for (;;) {
      const from = earlier;
      const page = await readRepeatingWhileBusy(
        () =>
          runtime.query(
            'core.chat.transcript.page',
            { scope: { workspaceId, worktreeId, chatId }, ...from },
            options,
          ),
        deadlineAt,
      );
      for (const { id } of page.messages) rows.add(id);
      if (rows.has(userMessageId)) {
        if (rows.has(unsentPromptErrorId(userMessageId))) return 'not_run';
        return rows.has(unacceptedTurnTimerId(userMessageId))
          ? 'unknown'
          : 'held';
      }
      const { before = 0, transcriptRevision } = page;
      if (before === 0) break;
      if (
        earlier &&
        (before >= earlier.before ||
          transcriptRevision !== earlier.transcriptRevision)
      )
        return 'unknown';
      earlier = { before, transcriptRevision };
    }
    return tab.facts?.watcherInputs?.rows.some(isMessage)
      ? 'unknown'
      : 'absent';
  } catch (error) {
    logMainProcessWarn(
      "[paired-send] Couldn't check whether a chat holds a message",
      error,
    );
    return isServiceBusy(error) ? 'busy' : 'unknown';
  }
}
