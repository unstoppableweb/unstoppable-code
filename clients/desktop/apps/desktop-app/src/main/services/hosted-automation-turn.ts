import { runningMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';

interface HostedChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const automationMessages = new Map<string, string>();
const MAX_CHATS = 512;

const keyOf = ({ projectId, worktreeId, chatId }: HostedChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function noteHostedAutomationTurn(
  target: HostedChat & { readonly userMessageId: string },
): void {
  const open = runningMainHostedTurn(target, { includePending: true });
  if (open && open.target.userMessageId !== target.userMessageId) return;
  const key = keyOf(target);
  automationMessages.delete(key);
  automationMessages.set(key, target.userMessageId);
  const [oldest] = automationMessages.keys();
  if (automationMessages.size > MAX_CHATS && oldest !== undefined)
    automationMessages.delete(oldest);
}

export function runsHostedAutomationTurn(target: HostedChat): boolean {
  const userMessageId = automationMessages.get(keyOf(target));
  return (
    userMessageId !== undefined &&
    runningMainHostedTurn(target, { includePending: true })?.target
      .userMessageId === userMessageId
  );
}
