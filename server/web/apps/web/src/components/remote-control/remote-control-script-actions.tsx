'use client';

import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

import { useCallback, useEffect, useMemo, useRef, type JSX } from 'react';
import dynamic from 'next/dynamic';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state';
import type { ShortcutPlatform } from '@canopy/protocol/shortcuts';
import { requestScriptActionsReview } from '@canopy/ui-app/script-actions/review-requests';
import { scriptActionsFoundMessage } from '@canopy/ui-app/script-actions/review/review-model';
import {
  useScriptActionsAddNotices,
  type ScriptActionsAddNotice,
  type ScriptActionsAddNoticeRequest,
} from '@canopy/ui-app/script-actions/review/add-notice';
import type { ToastStore } from './notifications/toast-store';
import type { RemoteControlSessionShellState } from './remote-control-types';

// `/chat` mounts this wiring on every load, but review opens on demand. A
// static import put the review UI, shortcut recorder and run registry on the
// route's first-load JavaScript.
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

/** Portal review copy: preferences are stored for, and act on, the desktop. */
export const REMOTE_CONTROL_SCRIPT_PREFERENCES_NOTE =
  'Shortcuts and pins apply on your desktop.';

/**
 * Older desktops may omit shortcut metadata; use conservative validation on
 * that compatibility path. Current snapshots override this fallback with the
 * executing host platform and reservations. The browser platform only seeds
 * recorder display until the host snapshot arrives.
 */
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

/** Raises the post-add notice; registered by the shell that owns toasts. */
export type RemoteControlScriptNoticeSink = (
  notice: ScriptActionsAddNotice,
) => void;

export interface RemoteControlScriptActionsController {
  /** The composite, only while its remote leg serves script actions. */
  readonly client: CanopyClient | null;
  /** Polls an add operation's receipt and notifies once when it completes. */
  readonly track: (request: ScriptActionsAddNoticeRequest) => void;
  readonly setNoticeSink: (sink: RemoteControlScriptNoticeSink | null) => void;
}

/**
 * Script-action wiring for the Portal. `client` is the composite: it exposes
 * script actions when its remote leg (Portal or direct) does, and cloud chats
 * have no capability, so nothing renders for them.
 */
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

/**
 * The one review dialog for the Portal. It listens for review requests from
 * any tree (the sidebar's settings dialog, toasts) and runs against the
 * remote client.
 */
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

/**
 * The **Detected scripts** entry for the Portal's project Scripts settings.
 * Renders nothing without a script-actions capable desktop.
 */
export function RemoteControlDetectedScriptsEntry({
  client,
  workspaceLocalId,
  worktreeLocalId,
  compact,
}: {
  /** The controller's remote client; null renders nothing. */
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

/**
 * Routes post-add notices into the shell's toast stack with a visible
 * Review action. The web stack has no informational type; `success` is the
 * closest supported variant.
 */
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
      toastStore.add({
        type: 'success',
        message: scriptActionsFoundMessage(receipt.pendingCount, targetName),
        action: {
          label: 'Review',
          run: (): void => {
            const worktreeId =
              receipt.worktreeId ?? resolveRef.current(receipt.projectId);
            if (worktreeId === null) return;
            requestScriptActionsReview({
              projectId: receipt.projectId,
              worktreeId,
              source: 'toast',
            });
          },
        },
      });
    });
    return (): void => controller.setNoticeSink(null);
  }, [controller, toastStore]);
}

/** Operation ID on an add response, when the desktop returned one. */
export function scriptActionsOperationIdOf(result: unknown): string | null {
  return typeof result === 'object' &&
    result !== null &&
    'scriptActionsOperationId' in result &&
    typeof result.scriptActionsOperationId === 'string' &&
    result.scriptActionsOperationId !== ''
    ? result.scriptActionsOperationId
    : null;
}

/** The command outcomes a session stream has settled. */
export type SettledRemoteControlCommands = Pick<
  RemoteControlSessionShellState,
  'completedCommandIds' | 'completedCommandResults' | 'failedCommandErrors'
>;

/**
 * Tracks the script scan of a device clone whose add answered pending. The
 * create route waits only briefly for the desktop, so a slower clone's
 * operation ID arrives with its completed command on the stream rather than
 * on the add response. Returns `watch`, called with the pending command ID.
 * A command that fails or completes without a result is dropped.
 */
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
      // The stream can deliver the completion before the add response.
      settle();
    },
    [settle],
  );
}

/** Repository name from a clone URL, for the notice copy. */
export function repositoryNameFromRemoteUrl(remoteUrl: string): string | null {
  const last = remoteUrl.trim().replace(/\/+$/, '').split(/[/:]/).pop();
  const name = last?.replace(/\.git$/, '');
  return name ? name : null;
}
