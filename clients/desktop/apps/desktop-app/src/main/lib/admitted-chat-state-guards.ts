import { logMainProcessWarn } from './main-process-logging';
import type { ProviderEventInput } from '@canopy/core-runtime/node/chat/state/services/provider-event-reducer';
import { getAdmittedChatStateService } from '../services/chat-state-service';

export function ingestTerminalChatEventIfAdmitted(
  input: ProviderEventInput,
  onApplied: () => void,
): void {
  const warn = (reason: string): void =>
    logMainProcessWarn(
      `[claude-terminal] Chat event ${input.mutationId} not recorded: ${reason}`,
    );
  try {
    const chatState = getAdmittedChatStateService();
    if (!chatState) {
      warn('the daemon hosts chats');
      return;
    }
    void chatState.ingestProviderEvent(input).then(
      (applied): void => {
        if (!applied) return;
        try {
          onApplied();
        } catch {
          logMainProcessWarn(
            `[claude-terminal] Chat event ${input.mutationId} recorded but not delivered`,
          );
        }
      },
      (): void => warn('ingest failed'),
    );
  } catch {
    warn('ingest failed');
  }
}

export async function flushChatScopeIfAdmitted(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await getAdmittedChatStateService()?.flushScope(projectId, worktreeId);
  } catch {}
}
