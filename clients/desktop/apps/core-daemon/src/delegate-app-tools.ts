import type { AgentRunRequest } from '@canopy/core-runtime/node/chat/delegation/types';
import type {
  DaemonCanopyToolServer,
  DaemonTurnToolLimit,
  DaemonTurnToolRegistration,
} from './canopy-tool-server';
import type { DaemonToolTurn } from './canopy-turn-tools';
import { daemonChildHarness } from './delegated-child-policy';
import type { ProjectToolCall, ProjectTurn } from './project-turn-tools';

export type DelegateToolRoute = Pick<
  DaemonTurnToolRegistration,
  'local' | 'close'
>;

export type DelegateToolRoutes = (
  child: {
    readonly request: AgentRunRequest;
    readonly turnRunId: string;
    readonly cwdRootId: string;
    readonly isLive: () => boolean;
  },
  allows: DaemonTurnToolLimit['allows'],
  signal: AbortSignal,
) => Promise<DelegateToolRoute | undefined>;

export function createDelegateToolRoutes(
  server: Pick<DaemonCanopyToolServer, 'ensureStarted' | 'turns'>,
  limit?: (
    child: Omit<ProjectTurn, 'approvalMode'> & { readonly turnRunId: string },
    call: ProjectToolCall,
  ) => Promise<string | null>,
): DelegateToolRoutes {
  return async (child, allows, signal) => {
    const { request, turnRunId, cwdRootId, isLive } = child;
    const { parent, route, cwd } = request;
    const provider = daemonChildHarness(route.harnessId);
    const messageId = parent.userMessageId;
    if (!provider || messageId === undefined) return undefined;
    await server.ensureStarted();
    const active = (): boolean => !signal.aborted && isLive();
    const turn = (): DaemonToolTurn | undefined =>
      active() ? { cwd, messageId, signal, turnRunId } : undefined;
    return server.turns.register(
      signal,
      undefined,
      {
        projectId: parent.projectId,
        worktreeId: parent.worktreeId,
        chatId: parent.chatId,
        cwdRootId,
        provider,
        active,
        turn,
        ...(limit && {
          limit: (call): Promise<string | null> =>
            limit(
              {
                scope: {
                  workspaceId: parent.projectId,
                  worktreeId: parent.worktreeId,
                  chatId: parent.chatId,
                },
                messageId,
                turnRunId,
              },
              call,
            ),
        }),
      },
      undefined,
      { allows, run: (_call, run) => run() },
    );
  };
}
