import {
  hasActiveChatTurns,
  hasActiveChatTurnsForWorktree,
  hasAgentSessionRuntime,
} from '@canopy/core-runtime/node/agent/session';

export interface ChatsWorkingScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface ChatsWorkingPort {
  readonly anyChatWorks: () => Promise<boolean>;
  readonly worktreeChatsWork: (
    scope: ChatsWorkingScope,
    waitMs?: number,
  ) => Promise<boolean>;
}

const inApp = (works: () => boolean): boolean =>
  hasAgentSessionRuntime() && works();

let registeredPort: ChatsWorkingPort | undefined;

export function registerChatsWorkingPort(port: ChatsWorkingPort): void {
  registeredPort = port;
}

export const anyChatWorks = (): Promise<boolean> =>
  registeredPort
    ? registeredPort.anyChatWorks()
    : Promise.resolve(inApp(hasActiveChatTurns));

export const worktreeChatsWork = (
  scope: ChatsWorkingScope,
  waitMs?: number,
): Promise<boolean> =>
  registeredPort
    ? registeredPort.worktreeChatsWork(scope, waitMs)
    : Promise.resolve(
        inApp(() =>
          hasActiveChatTurnsForWorktree(scope.projectId, scope.worktreeId),
        ),
      );
