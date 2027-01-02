import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  CanopySchemaOutput,
  CoreChatQueueAuthenticationPauseCommitParamsSchema,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';

export interface ChatTurnPause {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly type: 'PauseOpened' | 'PauseClosed';
  readonly ownerKind: 'approval' | 'question';
  readonly ownerId: string;
  readonly turnId?: string;
}

export interface ChatTurnPauseRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
}

const tails = new Map<string, Promise<void>>();

export function inOrder<T>(key: string, send: () => Promise<T>): Promise<T> {
  const sent = (tails.get(key) ?? Promise.resolve()).then(send, send);
  const settled = sent.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, settled);
  void settled.then(() => {
    if (tails.get(key) === settled) tails.delete(key);
  });
  return sent;
}

export type AuthenticationPauseChange = CanopySchemaOutput<
  typeof CoreChatQueueAuthenticationPauseCommitParamsSchema
>['change'];

export interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatAuthenticationPauseRouteOptions extends ChatTurnPauseRouteOptions {
  readonly servedScope?: (target: ChatTarget) => {
    readonly projectId: string;
    readonly worktreeId: string;
  } | null;
  readonly releaseRetryDelaysMs?: readonly number[];
  readonly onReconnect?: (listener: () => void) => () => void;
}

export const RELEASE_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

export const SIGN_IN_CALL_LIMIT_MS = 20_000;

export const RESEND_FIRST_DELAY_MS = 5_000;

export const RESEND_MAX_DELAY_MS = 300_000;

export async function servedScopeOf(
  target: ChatTarget,
): Promise<{ projectId: string; worktreeId: string } | null> {
  const {
    daemonChatScopeDecided,
    daemonServedChatScope,
    daemonServesChatScope,
  } = await import('./daemon-chat-scope-owner');
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  if (daemonServesChatScope(scope)) return daemonServedChatScope(scope);
  return daemonChatScopeDecided(scope) ? null : scope;
}

export const signInTail = ({
  projectId,
  worktreeId,
  chatId,
}: ChatTarget): string =>
  JSON.stringify(['sign-in', projectId, worktreeId, chatId]);

export interface UnsentRelease {
  readonly target: ChatTarget;
  readonly attemptId?: string;
  readonly options: ChatAuthenticationPauseRouteOptions;
  readonly delayMs: number;
}

export const unsentReleases = new Map<
  string,
  Map<string | undefined, UnsentRelease>
>();

export function forgetUnsent(target: ChatTarget, attemptId?: string): void {
  const key = signInTail(target);
  const kept = unsentReleases.get(key);
  kept?.delete(attemptId);
  if (attemptId === undefined || kept?.size === 0) unsentReleases.delete(key);
}
