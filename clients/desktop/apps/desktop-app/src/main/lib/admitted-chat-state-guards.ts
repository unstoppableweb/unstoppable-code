import { logMainProcessWarn } from './main-process-logging';
import {
  getAdmittedChatStateService,
  type ProviderEventInput,
} from '../services/chat-state-service';

/*
 * CAN-9909 Z-P0: main-process chat state calls that must neither throw nor
 * reject once the daemon hosts chats, when main never builds its chat state
 * service (getChatStateService() throws the typed daemon_owned refusal).
 * While chats stay in process both run exactly as before. Platform-neutral.
 */

/**
 * Ingests a provider event from a synchronous terminal callback. It never
 * throws into the callback and never rejects; `onApplied` runs only when the
 * event committed a canonical change. Under the daemon route the event is
 * dropped with a warning until main can route it to the daemon.
 */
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

/**
 * Best-effort flush of main's write-behind for one chat scope. It never
 * rejects, so a caller whose writes already landed still reports them. Under
 * the daemon route there is nothing to flush: the daemon commits each write
 * before acknowledging it.
 */
export async function flushChatScopeIfAdmitted(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await getAdmittedChatStateService()?.flushScope(projectId, worktreeId);
  } catch {
    // Best effort, as before: the tabs are already durable in the repository.
  }
}
