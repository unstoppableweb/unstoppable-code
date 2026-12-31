'use client';

import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

import { useCallback, useEffect, useMemo, useRef, type JSX } from 'react';
import dynamic from 'next/dynamic';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import type { ShortcutPlatform } from '@canopy/protocol/shortcuts';
import { requestScriptActionsReview } from '@canopy/ui-app/script-actions/review-requests';
import {
  scriptActionsFoundMessage,
  scriptActionsReviewWorktree,
} from '@canopy/ui-app/script-actions/review/review-model';
import {
  useScriptActionsAddNotices,
  type ScriptActionsAddNotice,
  type ScriptActionsAddNoticeRequest,
} from '@canopy/ui-app/script-actions/review/add-notice';
import type { ToastStore } from './notifications/toast-store';
import type {
  RemoteControlSessionShellState,
  RemoteControlWorktreeEntity,
} from './remote-control-types';

const ScriptActionsReviewHost = dynamic(
  () =>
    import('@canopy/ui-app/script-actions/review').then(
      (module) => module.ScriptActionsReviewHost,
    ),
  { ssr: false },
);
const ScriptActionsReviewEntry = dynamic(
  () =>
    import('@canopy/ui-app/script-actions/review').then(
      (module) => module.ScriptActionsReviewEntry,
    ),
  { ssr: false },
);

export const REMOTE_CONTROL_SCRIPT_PREFERENCES_NOTE =
  'Shortcuts and pins apply on your desktop.';

const ALL_DESKTOP_PLATFORMS: readonly ShortcutPlatform[] = [
  'darwin',
  'win32',
  'linux',
];

export function browserShortcutPlatform(): ShortcutPlatform {
  if (typeof navigator === 'undefined') return 'linux';
  const platform = navigator.platform.toLowerCase();
  if (platform.includes('mac')) return 'darwin';
  if (platform.includes('win')) return 'win32';
  return 'linux';
}

export type RemoteControlScriptNoticeSink = (
  notice: ScriptActionsAddNotice,
) => void;

export interface RemoteControlScriptActionsController {
  readonly client: CanopyClient | null;
  readonly track: (request: ScriptActionsAddNoticeRequest) => void;
  readonly setNoticeSink: (sink: RemoteControlScriptNoticeSink | null) => void;
}

export function useRemoteControlScriptActionsController(
  remoteClient: CanopyClient | null,
  scopeKey: string,
): RemoteControlScriptActionsController {
  const client =
    remoteClient !== null && remoteClient.capabilities.scriptActions === true
      ? remoteClient
      : null;
  const sink = useRef<RemoteControlScriptNoticeSink | null>(null);
  const track = useScriptActionsAddNotices({
    client,
    scopeKey,
    onNotice: (notice) => sink.current?.(notice),
  });
  const setNoticeSink = useCallback(
    (next: RemoteControlScriptNoticeSink | null): void => {
      sink.current = next;
    },
    [],
  );
  return useMemo(
    () => ({ client, track, setNoticeSink }),
    [client, setNoticeSink, track],
  );
}

export function RemoteControlScriptActionsReviewHost({
  controller,
}: {
  readonly controller: RemoteControlScriptActionsController;
}): JSX.Element | null {
  if (controller.client === null) return null;
  return (
    <CanopyClientProvider client={controller.client}>
      <ScriptActionsReviewHost
        shortcutPlatform={browserShortcutPlatform()}
        shortcutValidationPlatforms={ALL_DESKTOP_PLATFORMS}
        preferencesNote={REMOTE_CONTROL_SCRIPT_PREFERENCES_NOTE}
      />
    </CanopyClientProvider>
  );
}

export function RemoteControlDetectedScriptsEntry({
  client,
  workspaceLocalId,
  worktreeLocalId,
  compact,
}: {
  readonly client: CanopyClient | null;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string | null;
  readonly compact?: boolean;
}): JSX.Element | null {
  if (client === null || isCloudLocalId(workspaceLocalId)) return null;
  return (
    <CanopyClientProvider client={client}>
      <ScriptActionsReviewEntry
        projectId={workspaceLocalId}
        worktreeId={worktreeLocalId}
        compact={compact}
      />
    </CanopyClientProvider>
  );
}

export function scriptReviewToastWorktree(
  worktrees: readonly RemoteControlWorktreeEntity[],
  workspaceLocalId: string,
  openWorktreeLocalId: string | null,
): string | null {
  return scriptActionsReviewWorktree(
    null,
    openWorktreeLocalId,
    worktrees
      .filter(
        (worktree) =>
          worktree.workspaceLocalId === workspaceLocalId &&
          worktree.hidden !== true &&
          worktree.setupPhase !== 'git-pending' &&
          worktree.healthIssue === undefined,
      )
      .map((worktree) => ({
        id: worktree.localId,
        lastActiveAt: worktree.lastActivityAt ?? worktree.createdAt,
      })),
  );
}

export function useRemoteControlScriptActionsToasts(
  controller: RemoteControlScriptActionsController | null,
  toastStore: ToastStore,
  resolveWorktree: (workspaceLocalId: string) => string | null,
): void {
  const resolveRef = useRef(resolveWorktree);
  useEffect(() => {
    resolveRef.current = resolveWorktree;
  });
  useEffect(() => {
    if (controller === null) return undefined;
    controller.setNoticeSink(({ receipt, targetName }) => {
      const reviewWorktreeId = (): string | null =>
        receipt.worktreeId ?? resolveRef.current(receipt.projectId);
      const reviewable = reviewWorktreeId() !== null;
      toastStore.add({
        type: 'success',
        message: scriptActionsFoundMessage(
          receipt.pendingCount,
          targetName,
          reviewable,
        ),
        ...(reviewable
          ? {
              action: {
                label: 'Review',
                run: (): boolean => {
                  const worktreeId = reviewWorktreeId();
                  return (
                    worktreeId !== null &&
                    requestScriptActionsReview({
                      projectId: receipt.projectId,
                      worktreeId,
                      source: 'toast',
                    })
                  );
                },
              },
            }
          : {}),
      });
    });
    return (): void => controller.setNoticeSink(null);
  }, [controller, toastStore]);
}

export function scriptActionsOperationIdOf(result: unknown): string | null {
  return typeof result === 'object' &&
    result !== null &&
    'scriptActionsOperationId' in result &&
    typeof result.scriptActionsOperationId === 'string' &&
    result.scriptActionsOperationId !== ''
    ? result.scriptActionsOperationId
    : null;
}

export type SettledRemoteControlCommands = Pick<
  RemoteControlSessionShellState,
  'completedCommandIds' | 'completedCommandResults' | 'failedCommandErrors'
>;

export function usePendingCloneScriptActions(
  track: RemoteControlScriptActionsController['track'],
  commands: SettledRemoteControlCommands | null | undefined,
): (commandId: string, targetName: string | null) => void {
  const watched = useRef(new Map<string, string | null>());
  const latestCommands = useRef(commands);
  const latestTrack = useRef(track);

  const settle = useCallback((): void => {
    const settled = latestCommands.current;
    if (!settled) return;
    for (const [commandId, targetName] of watched.current) {
      const result = settled.completedCommandResults[commandId];
      if (result === undefined) {
        if (
          settled.failedCommandErrors[commandId] !== undefined ||
          settled.completedCommandIds.includes(commandId)
        )
          watched.current.delete(commandId);
        continue;
      }
      watched.current.delete(commandId);
      const operationId = scriptActionsOperationIdOf(result);
      const projectId = result.workspaceId;
      if (operationId !== null && typeof projectId === 'string')
        latestTrack.current({ projectId, operationId, targetName });
    }
  }, []);

  useEffect(() => {
    latestCommands.current = commands;
    latestTrack.current = track;
    settle();
  }, [commands, settle, track]);

  return useCallback(
    (commandId: string, targetName: string | null): void => {
      watched.current.set(commandId, targetName);
      settle();
    },
    [settle],
  );
}

export function repositoryNameFromRemoteUrl(remoteUrl: string): string | null {
  const last = remoteUrl.trim().replace(/\/+$/, '').split(/[/:]/).pop();
  const name = last?.replace(/\.git$/, '');
  return name ? name : null;
}
