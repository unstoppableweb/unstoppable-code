'use client';

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import type {
  RemoteControlFileMutationResult,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';
import {
  joinRelativePath,
  parentDirOf,
  type FilesTabMutations,
} from '@canopy/ui-app';
import {
  classifyCloudFileRootId,
  cloudSandboxWakeAllowed,
  cloudSandboxWorkspacePath,
  sandboxStatusOf,
  wakeAllowedFromDetails,
  type CloudSandboxStatus,
} from '@canopy/protocol/cloud-session';
import { downloadCloudSandboxFile } from '@/lib/cloud/download-sandbox-file';
import {
  cloudSandboxDownloadTarget,
  resolveCloudSandboxFileRequest,
} from '@/lib/cloud-client/cloud-sandbox-file-request';
import { downloadCloudDeliverable } from '@/lib/cloud/download-deliverable';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import {
  DELIVERABLES_DIRECTORY,
  parseDeliverableLocator,
} from '@/lib/cloud-client/cloud-deliverables';
import {
  currentDeliverablesSessionId,
  deliverableTreeChatsOf,
  findDurableDeliverable,
  isSandboxNotAwakeCode,
  markCurrentSessionFolder,
  type SandboxNotAwakeCode,
} from '@/lib/cloud-client/deliverables-fallback';
import {
  buildRemoteControlFileDirectoryCommand,
  fileTreeCacheKey,
  listFileRootsForTarget,
} from './remote-control-file-tree-helpers';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';
import type {
  RemoteControlFileRootEntity,
  RemoteControlFileTreeNode,
  RemoteControlSessionShellState,
} from './remote-control-types';

type WorktreeTarget = Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;

export function buildRemoteControlFileRootsStateRequest(
  target: WorktreeTarget,
): Parameters<NonNullable<RemoteControlPanelProps['onSendCommand']>>[0] {
  const requestTarget = {
    workspaceLocalId: target.workspaceLocalId,
    worktreeLocalId: target.worktreeLocalId,
  };
  return {
    type: 'portal.state.request',
    target: requestTarget,
    payload: { scope: 'files', target: requestTarget },
  };
}

export interface UseRemoteControlFileTreeInput {
  readonly client?: CanopyClient;
  /**
   * Whether THIS host is the live file-tree host right now.
   *
   * The whole point of the input: every hook instance owns its own dedupe,
   * activation, and auto-wake refs, so two mounted hosts would each issue the
   * same `portal.file.directory` command. The activity rail passes
   * `activeTab === 'files'` (it is only a host while Files is open) and the
   * File Explorer panel passes its grid `isVisible` (the grid keeps inactive
   * tabs mounted, so a hidden panel would otherwise keep fetching — and
   * auto-wake a sleeping sandbox). A disabled host sends nothing and re-arms
   * its dedupe sets so re-enabling refetches.
   */
  readonly enabled: boolean;
  readonly state: RemoteControlSessionShellState;
  readonly target: WorktreeTarget;
  readonly commandsDisabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  /**
   * The chat the host is showing. Every chat of a cloud worktree shares one
   * sandbox, so the top-level `deliverables/` listing marks this chat's own
   * session folder with a "This chat" badge beside its title (see
   * {@link RemoteControlFileTree.entries}). Omit it, or select a chat without an
   * agent session yet, and no folder carries the badge.
   */
  readonly selectedChatId?: string;
  /**
   * After a rename succeeds: the file or folder at `from` is now at
   * `toRelativePath`, in the same root, so open files and their tab follow it.
   */
  readonly onRenamed?: (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
  ) => void;
}

/** One selectable file root, shaped for the shared FilesTab root switcher. */
export interface RemoteControlFileTreeRoot {
  readonly localId: string;
  readonly label: string;
  readonly kind?: RemoteControlFileRootEntity['rootKind'];
}

export type RemoteControlSandboxStatus = CloudSandboxStatus;

export interface RemoteControlFileTree {
  readonly interactionKey: string;
  readonly mutations: FilesTabMutations | undefined;
  readonly mutationPending: boolean;
  readonly canMutatePath: (relativePath: string) => boolean;
  readonly onReload: () => void;
  readonly reloading: boolean;
  readonly index:
    | { readonly paths: readonly string[]; readonly truncated: boolean }
    | undefined;
  readonly indexLoading: boolean;
  readonly indexError: string | null;
  readonly onEnsureIndex: () => void;
  readonly fileRoots: readonly RemoteControlFileTreeRoot[];
  /** `localId` of the active root, for the switcher's selected state. */
  readonly activeRootLocalId: string | undefined;
  /** Root id the wire is addressed by (`fileRootLocalId ?? localId`). */
  readonly fileRootLocalId: string | undefined;
  /** `fileTree` cache key for the listed directory, or `undefined` with no root. */
  readonly cacheKey: string | undefined;
  /**
   * The listed directory's rows as the host must render them: the cached
   * `state.fileTree[cacheKey]`, with the selected chat's session folder in
   * the top-level `deliverables/` listing marked `currentSession` (a "This
   * chat" badge beside its title). Same rows, titles, order, and paths as the
   * cache. Derived at read time — never refetched — so a chat switch moves
   * the badge without another `portal.file.directory` round trip (or sandbox
   * wake). `undefined` until the directory has been listed.
   */
  readonly entries: readonly RemoteControlFileTreeNode[] | undefined;
  readonly relativeDir: string;
  readonly downloadError: string | null;
  /** Present only where a root has a file download transport. */
  readonly onDownloadFile: ((relativePath: string) => void) | undefined;
  readonly onSelectFileRoot: (rootLocalId: string) => void;
  readonly onListDirectory: (dir: string) => void;
  readonly sandbox: RemoteControlSandboxStatus;
  readonly savedCopiesError: boolean;
  readonly savedCopiesLoading: boolean;
  readonly hasSavedCopies: boolean;
  readonly downloadNotice: string | null;
  readonly directoryRequestKey: string | undefined;
  readonly onRetrySavedFiles: () => void;
  readonly wakePending: boolean;
  /**
   * A read that asks to wake can wake the sandbox. False for one whose idle
   * session ended: it sleeps, and only a turn restarts it (CAN-6654).
   */
  readonly wakeAllowed: boolean;
  readonly directoryError: boolean;
  readonly directoryUnavailable: boolean;
  readonly retryPending: boolean;
  readonly onWake: () => void;
  readonly onRetry: () => void;
}

/**
 * The portal's file-tree transport state machine: root discovery, directory
 * listing, request dedupe, activation/stale-response guards, and the sandbox
 * sleep/wake/retry recovery — plus the sandbox-only per-row download.
 *
 * Extracted from `RemoteControlSharedActivityPanel` so the activity rail's Files tab
 * and the standalone File Explorer panel run the identical machine. See
 * {@link UseRemoteControlFileTreeInput.enabled} for why exactly one mounted host may
 * be live at a time.
 */
export function useRemoteControlFileTree({
  client,
  enabled,
  state,
  target,
  commandsDisabled,
  onSendCommand,
  selectedChatId,
  onRenamed,
}: UseRemoteControlFileTreeInput): RemoteControlFileTree {
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const targetCapabilities =
    client?.capabilitiesFor?.(target.workspaceLocalId) ?? client?.capabilities;
  // Roots fetch is driven by an effect on (host enabled, command
  // availability), not only a tab-click callback: a user can open Files while
  // the session is still pending (commands disabled), and no new activation
  // fires when commands become enabled — click-only wiring would leave the
  // listing empty (the exact CAN-1005 failure). The ref re-arms when the host
  // goes idle (fresh roots on re-open) or the request fails.
  const fileRootsRequestedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) {
      fileRootsRequestedForRef.current = null;
      return;
    }
    // Keyed per worktree so switching worktrees while open re-fetches.
    const requestKey = `${target.workspaceLocalId}/${target.worktreeLocalId}`;
    if (commandsDisabled || fileRootsRequestedForRef.current === requestKey) {
      return;
    }
    fileRootsRequestedForRef.current = requestKey;
    void onSendCommand(buildRemoteControlFileRootsStateRequest(target)).catch(
      (): void => {
        if (fileRootsRequestedForRef.current === requestKey) {
          fileRootsRequestedForRef.current = null;
        }
      },
    );
  }, [commandsDisabled, enabled, onSendCommand, target]);

  const roots = listFileRootsForTarget(state, target.worktreeLocalId).filter(
    (root) =>
      root.workspaceLocalId === undefined ||
      root.workspaceLocalId === target.workspaceLocalId,
  );
  const [activeRootLocalId, setActiveRootLocalId] = useState<string | null>(
    null,
  );
  const [relativeDir, setRelativeDir] = useState('');
  const root = roots.find((r) => r.localId === activeRootLocalId) ?? roots[0];
  const rootId = root?.fileRootLocalId ?? root?.localId;
  const targetKey = `${target.workspaceLocalId}/${target.worktreeLocalId}`;
  const [activation, setActivation] = useState({
    targetKey,
    rootId,
    enabled,
    generation: 0,
  });
  const [notAwake, setNotAwake] = useState<{
    readonly rootId: string;
    readonly activation: number;
    readonly code: SandboxNotAwakeCode;
    readonly wakeAllowed: boolean;
  } | null>(null);
  const [wakePendingKey, setWakePendingKey] = useState<string | null>(null);
  const [directoryErrorKey, setDirectoryErrorKey] = useState<string | null>(
    null,
  );
  const [directoryUnavailableKey, setDirectoryUnavailableKey] = useState<
    string | null
  >(null);
  const [directoryRetryPendingKey, setDirectoryRetryPendingKey] = useState<
    string | null
  >(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const requestedTreeKeysRef = useRef(new Set<string>());
  const autoWokenKeysRef = useRef(new Set<string>());
  const pendingWakeRef = useRef<{
    key: string;
    promise: Promise<boolean>;
  } | null>(null);
  const pendingDirectoriesRef = useRef(new Map<string, Promise<boolean>>());
  const contextRef = useRef<{
    rootId: string | undefined;
    activation: number;
    directory: string;
    revision: number;
    savedSource: boolean;
    enabled: boolean;
  } | null>(null);
  const [mutationPendingKey, setMutationPendingKey] = useState<string | null>(
    null,
  );
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [relistPendingKey, setRelistPendingKey] = useState<string | null>(null);
  const [indexState, setIndexState] = useState<{
    key: string;
    status: 'loading' | 'ready' | 'error';
    index?: { paths: readonly string[]; truncated: boolean };
    error?: string;
  } | null>(null);
  const indexWantedRef = useRef(false);
  const indexSequenceRef = useRef(0);
  const pendingIndexRef = useRef<{
    key: string;
    sequence: number;
    promise: Promise<void>;
  } | null>(null);
  const mutationInFlightRef = useRef<string | null>(null);
  // A finished change's follow-up, run with the latest render (CAN-10297).
  const changeFollowUpRef = useRef<(scope: string, wasAsleep: boolean) => void>(
    () => undefined,
  );
  const latestDownloadRequestIdRef = useRef(0);
  const directorySequenceRef = useRef(0);
  const latestReadySequenceRef = useRef(0);
  // Invalidate before effects: hidden/root-switched hosts must never act on a
  // response that settles between the transition render and its commit.
  if (
    activation.targetKey !== targetKey ||
    activation.rootId !== rootId ||
    activation.enabled !== enabled
  ) {
    // eslint-disable-next-line react-hooks/refs
    contextRef.current = null;
    setActivation({
      targetKey,
      rootId,
      enabled,
      generation: activation.generation + 1,
    });
    if (activation.targetKey !== targetKey) setActiveRootLocalId(null);
    if (activation.targetKey !== targetKey || activation.rootId !== rootId)
      setRelativeDir('');
    setNotAwake(null);
    setWakePendingKey(null);
    setDirectoryErrorKey(null);
    setDirectoryUnavailableKey(null);
    setDirectoryRetryPendingKey(null);
    setDownloadError(null);
    setDownloadNotice(null);
    setMutationPendingKey(null);
    setMutationError(null);
    setRelistPendingKey(null);
    setIndexState(null);
  }
  const cacheKey = rootId ? fileTreeCacheKey(rootId, relativeDir) : undefined;
  const coworkDirectories =
    rootId !== undefined &&
    classifyCloudFileRootId(rootId) === null &&
    (state.workspaces.some(
      (workspace) =>
        workspace.localId === target.workspaceLocalId &&
        workspace.type === 'cowork',
    ) ||
      roots.some(
        (candidate) =>
          (candidate.fileRootLocalId ?? candidate.localId) === 'workspace' &&
          candidate.rootKind === 'standalone',
      ));
  const directoryCache = coworkDirectories
    ? state.fileTreeByScope?.[
        JSON.stringify([target.workspaceLocalId, target.worktreeLocalId])
      ]
    : state.fileTree;
  const cachedEntries =
    cacheKey === undefined ? undefined : directoryCache?.[cacheKey];
  const currentSessionId = currentDeliverablesSessionId(
    state.chatSummaries,
    target.worktreeLocalId,
    selectedChatId,
  );
  // Only the workspace's own deliverables folder is the chat's: a repository
  // root's paths sit under its mount (CAN-6093 A2).
  const atDeliverables =
    cloudSandboxWorkspacePath(rootId ?? '', relativeDir) ===
    DELIVERABLES_DIRECTORY;
  const entries = useMemo(
    () =>
      cachedEntries === undefined ||
      currentSessionId === undefined ||
      !atDeliverables
        ? cachedEntries
        : markCurrentSessionFolder(
            cachedEntries,
            DELIVERABLES_DIRECTORY,
            currentSessionId,
          ),
    [cachedEntries, currentSessionId, atDeliverables],
  );
  const revision = rootId ? (state.fileTreeRevisionByRoot?.[rootId] ?? 0) : 0;
  const directoryRequestKey = cacheKey
    ? `${activation.generation}:${revision}:${cacheKey}`
    : undefined;
  const rootActivationKey = `${activation.generation}:${rootId ?? ''}`;
  useEffect(() => {
    contextRef.current = {
      rootId,
      activation: activation.generation,
      directory: relativeDir,
      revision,
      savedSource:
        rootId !== undefined && state.fileSavedCopies?.[rootId] !== undefined,
      enabled,
    };
  }, [
    rootId,
    activation.generation,
    relativeDir,
    revision,
    enabled,
    state.fileSavedCopies,
  ]);
  useEffect(
    () => () => {
      contextRef.current = null;
    },
    [],
  );

  type SendDirectory = (
    selectedRootId: string,
    dir: string,
    wake: boolean,
    suppressAutoWake?: boolean,
    force?: boolean,
  ) => Promise<boolean>;
  const sendDirectoryRef = useRef<SendDirectory>(() => Promise.resolve(false));
  const wakeRef = useRef<
    (selectedRootId: string, dir: string, force?: boolean) => Promise<boolean>
  >(() => Promise.resolve(false));
  const isCurrentRoot = useCallback(
    (selectedRootId: string, generation: number): boolean => {
      const context = contextRef.current;
      return (
        context?.enabled === true &&
        context.rootId === selectedRootId &&
        context.activation === generation
      );
    },
    [],
  );
  const sendDirectory: SendDirectory = async (
    selectedRootId,
    dir,
    wake,
    suppressAutoWake = false,
    force = false,
  ) => {
    if (
      !enabled ||
      commandsDisabled ||
      !isCurrentRoot(selectedRootId, activation.generation)
    )
      return false;
    const generation = activation.generation;
    const requestRevision = contextRef.current?.revision ?? revision;
    const requestKey = `${generation}:${requestRevision}:${fileTreeCacheKey(selectedRootId, dir)}`;
    const pendingKey = `${requestKey}:${wake}:${suppressAutoWake}`;
    const existing = pendingDirectoriesRef.current.get(pendingKey);
    if (existing && !force) return existing;
    requestedTreeKeysRef.current.add(requestKey);
    const sequence = ++directorySequenceRef.current;
    const operation = (async (): Promise<boolean> => {
      let code: string | undefined;
      let details: unknown;
      try {
        const result = await onSendCommand(
          buildRemoteControlFileDirectoryCommand({
            workspaceLocalId: target.workspaceLocalId,
            worktreeLocalId: target.worktreeLocalId,
            fileRootLocalId: selectedRootId,
            relativeDir: dir,
            wake,
          }),
        );
        if (result.fileDirectoryDiscarded === true) return false;
        code = result.errorCode;
        details = result.errorDetails;
      } catch (error) {
        code = errorCodeOf(error) ?? 'FILE_OPERATION_FAILED';
        details = errorDetailsOf(error);
      }
      if (!isCurrentRoot(selectedRootId, generation)) return false;
      const current = contextRef.current;
      if (isSandboxNotAwakeCode(code)) {
        // Publishing the saved source may bump the revision before this
        // envelope reaches the hook. Status still belongs to this root, not
        // the now-obsolete directory request key. A newer ready result or a
        // subsequent live source transition does fence an old offline result.
        if (
          sequence < latestReadySequenceRef.current ||
          (current?.revision !== requestRevision &&
            !current?.savedSource &&
            !(code === 'SANDBOX_NOT_READY' && !wakeAllowedFromDetails(details)))
        )
          return false;
        setDirectoryErrorKey(null);
        setDirectoryUnavailableKey(null);
        // Over the REST route Core sends no wakeAllowed; the code decides
        // whether a read can wake it (CAN-6654).
        const wakeAllowed = cloudSandboxWakeAllowed(code, details);
        setNotAwake({
          rootId: selectedRootId,
          activation: generation,
          code,
          wakeAllowed,
        });
        if (
          !wake &&
          !suppressAutoWake &&
          code === 'SANDBOX_NOT_READY' &&
          wakeAllowed &&
          !autoWokenKeysRef.current.has(requestKey)
        ) {
          autoWokenKeysRef.current.add(requestKey);
          void wakeRef.current(selectedRootId, dir);
        }
        return false;
      }
      const missingDirectory =
        dir !== '' && (code === 'FILE_NOT_FOUND' || code === 'PATH_NOT_FOUND');
      if (
        missingDirectory &&
        current?.directory === dir &&
        !current.savedSource
      ) {
        // A missing folder still proves the sandbox answered. The adapter may
        // already have committed its live-source revision before this error.
        const currentKey = `${generation}:${current.revision}:${fileTreeCacheKey(selectedRootId, dir)}`;
        setNotAwake(null);
        setDirectoryUnavailableKey(currentKey);
        setDirectoryErrorKey(currentKey);
        latestReadySequenceRef.current = Math.max(
          latestReadySequenceRef.current,
          sequence,
        );
        return false;
      }
      // Wakes retain ownership across navigation and revision bumps: the
      // adapter marks discarded wakes explicitly (rejected above), so an
      // accepted wake is authoritative even if the saved listing published
      // and bumped the revision while it was in flight.
      if (
        !wake &&
        (current?.directory !== dir || current.revision !== requestRevision)
      )
        return false;
      if (code !== undefined) {
        setDirectoryUnavailableKey(
          dir !== '' &&
            ['FILE_NOT_FOUND', 'NOT_FOUND', 'PATH_NOT_FOUND'].includes(code)
            ? requestKey
            : null,
        );
        setDirectoryErrorKey(requestKey);
        requestedTreeKeysRef.current.delete(requestKey);
        return false;
      }
      // The command adapter returns an empty envelope for discarded requests.
      // A real live listing clears saved-source metadata before it can become
      // ready; an empty stale no-wake envelope must not erase the offline
      // status. A wake is different: the adapter already accepts a wake=true
      // listing as the live source, and its state commit lands one scheduler
      // task after this continuation, so `savedSource` may still be stale here.
      // Discarding the wake left the status at 'sleeping' (Wake button back
      // on screen) until the revision bump re-listed the directory.
      if (current?.savedSource && !wake) return false;
      setDirectoryErrorKey(null);
      setDirectoryUnavailableKey(null);
      latestReadySequenceRef.current = Math.max(
        latestReadySequenceRef.current,
        sequence,
      );
      setNotAwake(null);
      return true;
    })();
    pendingDirectoriesRef.current.set(pendingKey, operation);
    try {
      return await operation;
    } finally {
      if (pendingDirectoriesRef.current.get(pendingKey) === operation)
        pendingDirectoriesRef.current.delete(pendingKey);
    }
  };

  const wakeDirectory = (
    selectedRootId: string,
    dir: string,
    force = false,
  ): Promise<boolean> => {
    if (
      !enabled ||
      commandsDisabled ||
      !isCurrentRoot(selectedRootId, activation.generation)
    )
      return Promise.resolve(false);
    const generation = activation.generation;
    const key = `${generation}:${selectedRootId}`;
    if (pendingWakeRef.current?.key === key && !force)
      return pendingWakeRef.current.promise;
    setWakePendingKey(key);
    const promise = sendDirectoryRef
      .current(selectedRootId, dir, true, false, force)
      .then(async (ready) => {
        if (!isCurrentRoot(selectedRootId, generation)) return false;
        const currentDir = contextRef.current?.directory;
        if (ready && currentDir !== undefined && currentDir !== dir) {
          await sendDirectoryRef.current(
            selectedRootId,
            currentDir,
            false,
            true,
          );
        }
        return ready;
      })
      .finally(() => {
        const ownsWake = pendingWakeRef.current?.promise === promise;
        if (ownsWake) pendingWakeRef.current = null;
        if (ownsWake && isCurrentRoot(selectedRootId, generation))
          setWakePendingKey((current) => (current === key ? null : current));
      });
    pendingWakeRef.current = { key, promise };
    return promise;
  };
  useEffect(() => {
    sendDirectoryRef.current = sendDirectory;
    wakeRef.current = wakeDirectory;
  });

  useEffect(() => {
    if (!enabled) {
      requestedTreeKeysRef.current.clear();
      autoWokenKeysRef.current.clear();
      return;
    }
    if (
      commandsDisabled ||
      !rootId ||
      !cacheKey ||
      !directoryRequestKey ||
      (cachedEntries !== undefined &&
        classifyCloudFileRootId(rootId) === null) ||
      requestedTreeKeysRef.current.has(directoryRequestKey)
    )
      return;
    requestedTreeKeysRef.current.add(directoryRequestKey);
    void sendDirectoryRef.current(rootId, relativeDir, false);
  }, [
    enabled,
    commandsDisabled,
    rootId,
    cacheKey,
    directoryRequestKey,
    relativeDir,
    cachedEntries,
  ]);

  const onSelectFileRoot = (nextRootLocalId: string): void => {
    contextRef.current = null;
    setActiveRootLocalId(nextRootLocalId);
    setRelativeDir('');
    setDownloadError(null);
    setDownloadNotice(null);
  };
  const onListDirectory = (dir: string): void => {
    if (!enabled || commandsDisabled || !rootId) return;
    setDirectoryErrorKey(null);
    setDirectoryUnavailableKey(null);
    setDirectoryRetryPendingKey(null);
    setDownloadError(null);
    setDownloadNotice(null);
    setRelativeDir(dir);
    if (contextRef.current)
      contextRef.current = { ...contextRef.current, directory: dir };
    // Explicit navigation re-lists even a previously cached directory.
    void sendDirectoryRef.current(rootId, dir, false);
  };

  const rootClassification = rootId ? classifyCloudFileRootId(rootId) : null;
  const downloadChatId =
    rootClassification?.kind === 'sandbox' ? rootClassification.chatId : null;
  const onDownloadFile =
    downloadChatId !== null
      ? (relativePath: string): void => {
          const generation = activation.generation;
          const requestDir = relativeDir;
          const requestId = ++latestDownloadRequestIdRef.current;
          setDownloadError(null);
          setDownloadNotice(null);
          const current = (): boolean =>
            rootId !== undefined &&
            isCurrentRoot(rootId, generation) &&
            contextRef.current?.directory === requestDir &&
            latestDownloadRequestIdRef.current === requestId;
          const locator = parseDeliverableLocator(
            cloudSandboxWorkspacePath(rootId ?? '', relativePath),
          );
          if (locator) {
            downloadCloudDeliverable({
              chatId: locator.chatId,
              deliverableId: locator.deliverableId,
            });
            return;
          }
          void resolveCloudSandboxFileRequest(client, {
            projectId: target.workspaceLocalId,
            worktreeId: target.worktreeLocalId,
            fileRootLocalId: rootId,
            relativePath,
          })
            .then((request) =>
              downloadCloudSandboxFile(cloudSandboxDownloadTarget(request)),
            )
            .then(async (result) => {
              if (!current()) return;
              if (
                result.status === 'failed' &&
                isSandboxNotAwakeCode(result.code)
              ) {
                try {
                  const saved = await findDurableDeliverable(
                    deliverableTreeChatsOf(
                      state.chatSummaries,
                      target.worktreeLocalId,
                    ),
                    cloudSandboxWorkspacePath(rootId ?? '', relativePath),
                    webCore,
                  );
                  if (!current()) return;
                  if (saved) {
                    downloadCloudDeliverable(saved);
                    setDownloadNotice(
                      'Downloading saved copy; it may differ from the working file.',
                    );
                    return;
                  }
                } catch {
                  /* Preserve the original live failure when saved lookup fails. */
                }
              }
              if (current())
                setDownloadError(
                  result.status === 'failed' ? result.message : null,
                );
            })
            .catch((error: unknown) => {
              if (current())
                setDownloadError(
                  error instanceof Error
                    ? error.message
                    : 'Download failed. Try again.',
                );
            });
        }
      : undefined;

  const wakePending = wakePendingKey === rootActivationKey;
  const showNotAwake =
    notAwake !== null &&
    notAwake.rootId === rootId &&
    notAwake.activation === activation.generation;
  const indexKey = `${rootActivationKey}:${revision}`;
  useEffect(() => {
    indexWantedRef.current = false;
    ++indexSequenceRef.current;
    pendingIndexRef.current = null;
    mutationInFlightRef.current = null;
  }, [rootActivationKey]);
  const fetchIndex = useCallback(
    (refresh = false): Promise<void> => {
      if (
        client === undefined ||
        rootId === undefined ||
        !enabled ||
        commandsDisabled ||
        classifyCloudFileRootId(rootId)?.kind !== 'sandbox'
      )
        return Promise.resolve();
      if (!refresh && pendingIndexRef.current?.key === indexKey)
        return pendingIndexRef.current.promise;
      const generation = activation.generation;
      const sequence = ++indexSequenceRef.current;
      setIndexState({ key: indexKey, status: 'loading' });
      const promise = (async (): Promise<void> => {
        try {
          const index = await client.query('file.index', {
            projectId: target.workspaceLocalId,
            worktreeId: target.worktreeLocalId,
            fileRootLocalId: rootId,
            limit: 25_000,
            refresh,
          });
          if (
            isCurrentRoot(rootId, generation) &&
            sequence === indexSequenceRef.current &&
            contextRef.current?.revision === revision
          )
            setIndexState({
              key: indexKey,
              status: 'ready',
              index: { paths: index.paths, truncated: index.truncated },
            });
        } catch (error) {
          if (
            !isCurrentRoot(rootId, generation) ||
            sequence !== indexSequenceRef.current ||
            contextRef.current?.revision !== revision
          )
            return;
          setIndexState({
            key: indexKey,
            status: 'error',
            error: isSandboxNotAwakeCode(errorCodeOf(error))
              ? 'Search is unavailable while the project is sleeping.'
              : 'Couldn’t load the file list for search.',
          });
        } finally {
          if (pendingIndexRef.current?.sequence === sequence)
            pendingIndexRef.current = null;
        }
      })();
      pendingIndexRef.current = { key: indexKey, sequence, promise };
      return promise;
    },
    [
      client,
      rootId,
      enabled,
      commandsDisabled,
      indexKey,
      activation.generation,
      target.workspaceLocalId,
      target.worktreeLocalId,
      isCurrentRoot,
      revision,
    ],
  );
  useEffect(() => {
    if (
      indexWantedRef.current &&
      enabled &&
      !commandsDisabled &&
      indexState?.key !== indexKey
    )
      void fetchIndex();
  }, [indexKey, enabled, commandsDisabled, indexState?.key, fetchIndex]);
  const relist = (): void => {
    if (!rootId || !enabled || commandsDisabled) return;
    const key = rootActivationKey;
    setRelistPendingKey(key);
    void sendDirectoryRef
      .current(
        rootId,
        contextRef.current?.directory ?? relativeDir,
        false,
        false,
        true,
      )
      .finally((): void => {
        if (isCurrentRoot(rootId, activation.generation))
          setRelistPendingKey((current): string | null =>
            current === key ? null : current,
          );
      });
  };
  const canMutatePath = (relativePath: string): boolean => {
    const workspacePath = cloudSandboxWorkspacePath(rootId ?? '', relativePath);
    return (
      rootClassification?.kind === 'sandbox' &&
      workspacePath !== DELIVERABLES_DIRECTORY &&
      !workspacePath.startsWith(`${DELIVERABLES_DIRECTORY}/`)
    );
  };
  const runMutation = async (
    path: string,
    run: () => Promise<RemoteControlFileMutationResult>,
  ): Promise<void> => {
    if (
      client === undefined ||
      targetCapabilities?.fileSystemAccess !== 'read-write' ||
      rootId === undefined ||
      !enabled ||
      commandsDisabled ||
      !canMutatePath(path) ||
      !isCurrentRoot(rootId, activation.generation)
    )
      throw new Error('File changes are unavailable.');
    if (mutationInFlightRef.current === rootActivationKey)
      throw new Error('Wait for the current file change to finish.');
    const generation = activation.generation;
    const scope = `${targetKey}\n${rootId}`;
    const wasAsleep = showNotAwake;
    mutationInFlightRef.current = rootActivationKey;
    setMutationPendingKey(rootActivationKey);
    setMutationError(null);
    try {
      await run();
    } catch (error) {
      if (isCurrentRoot(rootId, generation))
        setMutationError(
          error instanceof Error
            ? error.message
            : 'Couldn’t update files. Try again.',
        );
      throw error;
    } finally {
      if (isCurrentRoot(rootId, generation)) {
        mutationInFlightRef.current = null;
        setMutationPendingKey(null);
      }
    }
    // Every hide and show bumps the activation, and a show's own read may
    // predate the change, so the follow-up keys on the worktree and root
    // instead: it runs with the latest render whenever they are active again,
    // and a real worktree or root switch, or a hidden panel, drops it
    // (CAN-10297).
    changeFollowUpRef.current(scope, wasAsleep);
  };
  useEffect(() => {
    changeFollowUpRef.current = (scope, wasAsleep): void => {
      if (
        rootId === undefined ||
        scope !== `${targetKey}\n${rootId}` ||
        !isCurrentRoot(rootId, activation.generation)
      )
        return;
      ++indexSequenceRef.current;
      pendingIndexRef.current = null;
      setIndexState(null);
      if (wasAsleep)
        void wakeRef.current(
          rootId,
          contextRef.current?.directory ?? relativeDir,
          true,
        );
      else relist();
      if (indexWantedRef.current) void fetchIndex();
    };
  });
  const mutationPending = mutationPendingKey === rootActivationKey;
  const mutations: FilesTabMutations | undefined =
    client !== undefined &&
    targetCapabilities?.fileSystemAccess === 'read-write' &&
    rootId !== undefined &&
    rootClassification?.kind === 'sandbox'
      ? {
          onCreateFile: (parentDir, name): Promise<void> =>
            runMutation(
              joinRelativePath(parentDir, name),
              (): Promise<RemoteControlFileMutationResult> =>
                client.command('file.create', {
                  projectId: target.workspaceLocalId,
                  worktreeId: target.worktreeLocalId,
                  fileRootLocalId: rootId,
                  relativePath: joinRelativePath(parentDir, name),
                }),
            ),
          onCreateFolder: (parentDir, name): Promise<void> =>
            runMutation(
              joinRelativePath(parentDir, name),
              (): Promise<RemoteControlFileMutationResult> =>
                client.command('file.mkdir', {
                  projectId: target.workspaceLocalId,
                  worktreeId: target.worktreeLocalId,
                  fileRootLocalId: rootId,
                  relativePath: joinRelativePath(parentDir, name),
                }),
            ),
          onRename: async (relativePath, newName): Promise<void> => {
            const from = {
              projectId: target.workspaceLocalId,
              worktreeId: target.worktreeLocalId,
              fileRootLocalId: rootId,
              relativePath,
            };
            const toRelativePath = joinRelativePath(
              parentDirOf(relativePath),
              newName,
            );
            await runMutation(
              relativePath,
              (): Promise<RemoteControlFileMutationResult> =>
                client.command('file.rename', { ...from, toRelativePath }),
            );
            onRenamed?.(from, toRelativePath);
          },
          onDelete: (relativePath, isDir): Promise<void> =>
            runMutation(
              relativePath,
              (): Promise<RemoteControlFileMutationResult> =>
                client.command('file.delete', {
                  projectId: target.workspaceLocalId,
                  worktreeId: target.worktreeLocalId,
                  fileRootLocalId: rootId,
                  relativePath,
                  recursive: isDir,
                }),
            ),
          busy: mutationPending,
          error: mutationError,
          onClearError: (): void => setMutationError(null),
        }
      : undefined;
  const onEnsureIndex = useCallback((): void => {
    indexWantedRef.current = true;
    if (indexState?.key !== indexKey) void fetchIndex();
  }, [indexState?.key, indexKey, fetchIndex]);
  const onReload = (): void => {
    // Root titles are display metadata and can change independently of the
    // selected directory. Keep the active root/path while refreshing them.
    if (enabled && !commandsDisabled) {
      void onSendCommand(buildRemoteControlFileRootsStateRequest(target)).catch(
        (): void => {
          fileRootsRequestedForRef.current = null;
        },
      );
    }
    relist();
    void fetchIndex(true);
  };
  const saved = rootId ? state.fileSavedCopies?.[rootId] : undefined;
  const retryDirectory = (suppressAutoWake: boolean): void => {
    if (!rootId || !directoryRequestKey || !enabled || commandsDisabled) return;
    setDirectoryRetryPendingKey(directoryRequestKey);
    void sendDirectoryRef
      .current(rootId, relativeDir, false, suppressAutoWake)
      .finally(() => {
        if (isCurrentRoot(rootId, activation.generation))
          setDirectoryRetryPendingKey((current) =>
            current === directoryRequestKey ? null : current,
          );
      });
  };
  return {
    interactionKey: rootActivationKey,
    mutations,
    mutationPending,
    canMutatePath,
    onReload,
    reloading: mutationPending || relistPendingKey === rootActivationKey,
    index: indexState?.key === indexKey ? indexState.index : undefined,
    indexLoading:
      indexState?.key === indexKey && indexState.status === 'loading',
    indexError:
      indexState?.key === indexKey ? (indexState.error ?? null) : null,
    onEnsureIndex,
    fileRoots: roots.map((r) => ({
      localId: r.localId,
      label: r.label,
      ...(r.rootKind === undefined ? {} : { kind: r.rootKind }),
    })),
    activeRootLocalId: root?.localId,
    fileRootLocalId: rootId,
    cacheKey,
    entries,
    directoryRequestKey,
    relativeDir,
    downloadError,
    downloadNotice,
    onDownloadFile,
    onSelectFileRoot,
    onListDirectory,
    sandbox: showNotAwake
      ? sandboxStatusOf(notAwake, wakePending || mutationPending)
      : { kind: 'ready' },
    savedCopiesError: saved?.status === 'error',
    savedCopiesLoading: saved?.status === 'loading',
    hasSavedCopies: saved?.status === 'ready' && saved.hasSavedCopies,
    wakePending,
    wakeAllowed: !showNotAwake || notAwake === null || notAwake.wakeAllowed,
    directoryUnavailable:
      directoryUnavailableKey !== null &&
      directoryUnavailableKey === directoryRequestKey,
    directoryError:
      !showNotAwake &&
      directoryErrorKey !== null &&
      directoryErrorKey === directoryRequestKey,
    retryPending:
      directoryRetryPendingKey !== null &&
      directoryRetryPendingKey === directoryRequestKey,
    onWake: () => {
      if (rootId) void wakeDirectory(rootId, relativeDir);
    },
    onRetry: () => retryDirectory(false),
    onRetrySavedFiles: () => retryDirectory(true),
  };
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function errorDetailsOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'details' in error
    ? error.details
    : undefined;
}
