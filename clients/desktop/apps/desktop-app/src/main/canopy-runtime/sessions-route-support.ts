import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { TransientRetryStateSnapshotEntry } from '@canopy/desktop-shared/types';
import type { DaemonChatSessionOpener } from './daemon-chat-session';
import type { PluginSaveOptions } from './daemon-chat-plugin-save';
import type { ElectronDaemonClient } from './electron-daemon-host';

export type Target = { projectId: string; worktreeId: string; chatId: string };

export interface ChatSessionsRouteOptions extends PluginSaveOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction' | 'query'>
  >;
  readonly openSession?: DaemonChatSessionOpener;
}

export interface DaemonChatCallLimit {
  readonly signal: AbortSignal;
  readonly deadlineAt: string;
}

export function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export const wire = ({
  projectId,
  worktreeId,
  chatId,
}: Target): {
  scope: { workspaceId: string; worktreeId: string };
  chatId: string;
} => ({
  scope: { workspaceId: projectId, worktreeId },
  chatId,
});

export type Client = Record<
  'query' | 'instruction',
  (operation: string, params: unknown, ...rest: unknown[]) => Promise<unknown>
> & {
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'schemaRevisions'>;
};

export type SessionQuery =
  | 'core.chat.sessions.active.list'
  | 'core.chat.session.contextUsage.get'
  | 'core.chat.transientRetry.snapshot.get';

export type SessionInstruction =
  | 'core.chat.session.destroy'
  | 'core.chat.transientRetry.cancel'
  | 'core.chat.update';

export const hydratedRetries = new Map<
  string,
  TransientRetryStateSnapshotEntry['data']
>();

export function takeHydratedRetry(
  key: string,
): TransientRetryStateSnapshotEntry['data'] | undefined {
  const data = hydratedRetries.get(key);
  hydratedRetries.delete(key);
  return data;
}

export type StoppedDaemonChatTurn =
  | boolean
  | { readonly resumableTurn: { readonly userMessageId: string } };
