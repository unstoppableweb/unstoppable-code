'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import {
  projectRemoteW5Recovery,
  readRemoteBackgroundService,
  remoteNoticeExplainsMissingRows,
  W5RecoveryStatusSchema,
  type SubmitBrowserRemoteControlCommandResponse,
} from '@canopy/protocol/remote-control/shell';
import {
  emptyRemoteControlShellState,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';
import {
  COMPUTER_CHANGE_MAX_WAIT_MS,
  COMPUTER_CHANGE_QUIET_MS,
  createQuietRefresh,
} from '@/lib/remote-control-direct/computer-refresh';
import {
  recordDirectSettlement,
  withDirectSettlements,
  worktreeArchiveSettlement,
  WORKTREE_REMOVAL_FAILED,
  type DirectSettlement,
  type DirectSettlements,
} from './direct-command-settlements';
import {
  RemoteFilesOnlyFeatureSchema,
  isFilesOnlyHomeProject,
  type RemoteFilesOnlyFeature,
} from '@canopy/protocol/remote-control';
import type { DirectComputer } from '@/lib/remote-control-direct/protocol';
import type { RemoteControlWorktreeLanding } from '@/components/remote-control/remote-control-types';
import type { DirectRemoteControl } from './direct-remote-control-provider';
import type { RemoteControlSession } from './remote-control-session';
import { useDirectComputerChild } from './use-direct-computer-child';
import { useDirectOrchestrator } from './use-direct-orchestrator';
import { useDirectChatProjection } from './use-direct-chat-projection';
import { useDirectActivityProjection } from './use-direct-activity-projection';
import { useDirectProviderUsage } from './use-direct-provider-usage';
import { useDirectFiles } from './use-direct-files';
import { useFilesOnlyRecheck } from './use-files-only-recheck';
import type { PairedChatSource } from './paired-chat-thread';
import {
  usePairedChats,
  type PairedChats,
  type PairedCore,
} from './use-paired-chats';

export function shellStateFromSessionViewModel(
  snapshot: SessionViewModel,
): RemoteControlSessionShellState {
  return {
    ...emptyRemoteControlShellState('active'),
    workspaces: snapshot.workspaces,
    worktrees: snapshot.worktrees.map(({ trackedBaseBranch, ...worktree }) =>
      trackedBaseBranch === null || trackedBaseBranch === undefined
        ? worktree
        : { ...worktree, trackedBaseBranch },
    ),
    standaloneChats: snapshot.standaloneChats,
    chatSummaries: snapshot.chatSummaries.flatMap((summary) =>
      summary.scope === 'app_advisor'
        ? []
        : [{ ...summary, scope: summary.scope }],
    ),
    plans: snapshot.plans.flatMap((plan) =>
      plan.localId === undefined ? [] : [{ ...plan, localId: plan.localId }],
    ),
    pipelines: snapshot.pipelines.flatMap((pipeline) =>
      pipeline.localId === undefined
        ? []
        : [{ ...pipeline, localId: pipeline.localId }],
    ),
    todoLists: snapshot.todoLists ?? [],
    worktreeSummaries: snapshot.worktreeSummaries ?? [],
    ...readRemoteNotices(snapshot),
    refreshing: snapshot.refreshing,
  };
}

export function directRowsRead(input: {
  readonly filesOnly: boolean;
  readonly snapshotRowsRead: boolean;
}): boolean {
  return !input.filesOnly && input.snapshotRowsRead;
}

export function shellStateFromFilesOnly(
  filesOnly: RemoteFilesOnlyFeature,
): RemoteControlSessionShellState {
  return {
    ...emptyRemoteControlShellState('active'),
    workspaces: filesOnly.projects.map((project) =>
      isFilesOnlyHomeProject(project)
        ? {
            localId: project.id,
            name: project.name,
            type: 'cowork' as const,
            layout: 'tree' as const,
          }
        : { localId: project.id, name: project.name },
    ),
    worktrees: filesOnly.projects.flatMap(
      (project): RemoteControlSessionShellState['worktrees'] =>
        isFilesOnlyHomeProject(project)
          ? [
              {
                localId: `files-only-home:${project.id}`,
                workspaceLocalId: project.id,
                branch: '',
                label: 'Files',
              },
            ]
          : project.worktrees.map((worktree) => ({
              localId: worktree.id,
              workspaceLocalId: project.id,
              branch: worktree.name,
              displayName: worktree.name,
            })),
    ),
  };
}

export function pairedChatsOf(
  core: PairedCore | null,
  chats: PairedChats,
  filesOnly: RemoteFilesOnlyFeature | undefined,
): PairedChatSource | null {
  if (core === null || filesOnly === undefined || chats.served === undefined)
    return null;
  const shared = chats.served
    ? filesOnly.projects.filter((project) => !isFilesOnlyHomeProject(project))
    : [];
  return {
    core,
    chats,
    sharesChats: shared.length > 0,
    serves: (workspaceId) => shared.some(({ id }) => id === workspaceId),
  };
}

function pairedChatPlace(
  filesOnly: RemoteFilesOnlyFeature | undefined,
  selected: UseDirectRemoteSessionInput['selectedWorktree'],
): { readonly workspaceId: string; readonly worktreeId: string } | null {
  if (filesOnly === undefined)
    return selected === undefined
      ? null
      : {
          workspaceId: selected.workspaceLocalId,
          worktreeId: selected.worktreeLocalId,
        };
  const project = filesOnly.projects.find(
    ({ id }) => id === selected?.workspaceLocalId,
  );
  const worktree = project?.worktrees.find(
    ({ id }) => id === selected?.worktreeLocalId,
  );
  return project === undefined ||
    worktree === undefined ||
    isFilesOnlyHomeProject(project)
    ? null
    : { workspaceId: project.id, worktreeId: worktree.id };
}

export function firstFilesOnlyWorktree(
  filesOnly: RemoteFilesOnlyFeature | undefined,
): Omit<RemoteControlWorktreeLanding, 'requestId'> | null {
  if (filesOnly === undefined) return null;
  const [first] = shellStateFromFilesOnly(filesOnly).worktrees;
  return first === undefined
    ? null
    : {
        workspaceLocalId: first.workspaceLocalId,
        worktreeLocalId: first.localId,
      };
}

function readRemoteNotices(
  snapshot: SessionViewModel,
): Pick<RemoteControlSessionShellState, 'w5Recovery' | 'backgroundService'> {
  const recovery = W5RecoveryStatusSchema.safeParse(snapshot.w5Recovery);
  const backgroundService = readRemoteBackgroundService(
    snapshot.backgroundService,
  );
  return {
    ...(recovery.success && {
      w5Recovery: projectRemoteW5Recovery(recovery.data),
    }),
    ...(backgroundService && { backgroundService }),
  };
}

export function withRemoteNotices(
  base: RemoteControlSessionShellState | null,
  notices: SessionViewModel,
): RemoteControlSessionShellState {
  return {
    ...(base ?? emptyRemoteControlShellState('active')),
    w5Recovery: undefined,
    backgroundService: undefined,
    ...readRemoteNotices(notices),
  };
}

const NO_TRANSCRIPT_READS = { available: false, v2Available: false, epoch: 0 };

const DIRECT_COMMAND_UNAVAILABLE =
  "This action isn't available on this connection yet.";
const OVERVIEW_READ_FAILED = "Couldn't read your computer's projects.";
const WORKTREE_READ_FAILED = "Couldn't read this worktree's chats.";
const DIRECT_SESSION_CLOSED =
  'Lost the connection to your computer before it answered.';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : fallback;
}

export interface UseDirectRemoteSessionInput {
  readonly direct: DirectRemoteControl;
  readonly computer: DirectComputer | null;
  readonly selectedCoworkChatId: string | undefined;
  readonly selectedWorktree:
    | Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>
    | undefined;
  readonly pairable: boolean;
}

export function useDirectRemoteSession({
  direct,
  computer,
  selectedCoworkChatId,
  selectedWorktree,
  pairable,
}: UseDirectRemoteSessionInput): RemoteControlSession {
  const {
    child,
    childModule,
    status,
    open,
    epoch: openEpoch,
  } = useDirectComputerChild({ direct, computer });
  const deviceId = computer?.deviceId ?? null;

  const [shell, setShell] = useState<{
    readonly child: CanopyClient;
    readonly epoch: number;
    readonly rowsRead: boolean;
    readonly state: RemoteControlSessionShellState;
  } | null>(null);
  const [settled, setSettled] =
    useState<DirectSettlements<CanopyClient> | null>(null);
  const [overviewFailed, setOverviewFailed] = useState<{
    readonly child: CanopyClient;
    readonly epoch: number;
  } | null>(null);
  const liveRef = useRef<{
    readonly child: CanopyClient;
    readonly epoch: number;
  } | null>(null);
  useEffect(() => {
    liveRef.current =
      child !== null && open ? { child, epoch: openEpoch } : null;
  }, [child, open, openEpoch]);
  const isLive = useCallback(
    (owner: CanopyClient, ownerEpoch: number): boolean =>
      liveRef.current?.child === owner && liveRef.current.epoch === ownerEpoch,
    [],
  );
  const settle = useCallback(
    (
      owner: CanopyClient,
      ownerEpoch: number,
      commandId: string,
      settlement: DirectSettlement,
    ): void => {
      if (!isLive(owner, ownerEpoch)) return;
      setSettled((current) =>
        recordDirectSettlement(
          current,
          owner,
          ownerEpoch,
          commandId,
          settlement,
        ),
      );
    },
    [isLive],
  );
  const refreshRef = useRef<(commandId?: string) => void>(() => undefined);
  const refreshSoonRef = useRef<() => void>(() => undefined);
  const filesOnlyKey =
    computer?.filesOnly === undefined
      ? null
      : JSON.stringify(computer.filesOnly);
  const filesOnly = useMemo((): RemoteFilesOnlyFeature | undefined => {
    if (filesOnlyKey === null) return undefined;
    const listed: unknown = JSON.parse(filesOnlyKey);
    return RemoteFilesOnlyFeatureSchema.parse(listed);
  }, [filesOnlyKey]);
  useEffect(() => {
    if (child === null || !open) {
      refreshRef.current = () => undefined;
      refreshSoonRef.current = () => undefined;
      return undefined;
    }
    if (filesOnly !== undefined) {
      refreshRef.current = (commandId?: string): void => {
        if (commandId !== undefined)
          settle(child, openEpoch, commandId, { ok: true });
      };
      refreshSoonRef.current = () => undefined;
      return (): void => {
        refreshRef.current = () => undefined;
      };
    }
    let cancelled = false;
    let inFlight = false;
    let again = false;
    let waiting: string[] = [];
    const refresh = (commandId?: string): void => {
      if (commandId !== undefined) waiting.push(commandId);
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      const batch = waiting;
      waiting = [];
      const settleBatch = (settlement: DirectSettlement): void => {
        if (cancelled) return;
        for (const id of batch) settle(child, openEpoch, id, settlement);
      };
      const overviewReadAt = performance.now();
      void child
        .query('session.snapshot', {})
        .then((snapshot) => {
          if (!cancelled) {
            setShell({
              child,
              epoch: openEpoch,
              rowsRead: true,
              state: {
                ...shellStateFromSessionViewModel(snapshot),
                overviewReadAt,
              },
            });
            setOverviewFailed(null);
          }
          settleBatch({ ok: true });
        })
        .catch((error: unknown) => {
          if (!cancelled) setOverviewFailed({ child, epoch: openEpoch });
          settleBatch({
            ok: false,
            error: errorMessage(error, OVERVIEW_READ_FAILED),
          });
          return child
            .query('session.snapshot', { noticesOnly: true })
            .then((notices) => {
              if (!cancelled)
                setShell((previous) => {
                  const base =
                    previous?.child === child &&
                    previous.epoch === openEpoch &&
                    previous.rowsRead
                      ? previous.state
                      : null;
                  const state = withRemoteNotices(base, notices);
                  if (base === null && !remoteNoticeExplainsMissingRows(state))
                    return null;
                  return {
                    child,
                    epoch: openEpoch,
                    rowsRead: base !== null,
                    state,
                  };
                });
            });
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (again && !cancelled) {
            again = false;
            refresh();
          }
        });
    };
    const quiet = createQuietRefresh(() => refresh(), {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    refreshRef.current = (commandId?: string): void => {
      quiet.cancel();
      refresh(commandId);
    };
    refreshSoonRef.current = quiet.request;
    refresh();
    const stop = child.subscribe('session.snapshot-stale', quiet.request);
    return (): void => {
      cancelled = true;
      quiet.cancel();
      refreshSoonRef.current = () => undefined;
      stop();
    };
  }, [child, open, openEpoch, settle, filesOnly]);
  const servesChats = open && filesOnly === undefined;
  const orchestrator = useDirectOrchestrator({
    child,
    open: servesChats,
    epoch: openEpoch,
  });
  const { client: directClient } = direct;
  const sharesFilesOnly = filesOnly !== undefined;
  const pairedCore = useMemo(
    () =>
      directClient === null || deviceId === null
        ? null
        : directClient.core(deviceId),
    [directClient, deviceId],
  );
  const pairedChats = usePairedChats({
    core: pairedCore,
    open: open && sharesFilesOnly,
    epoch: openEpoch,
    place: pairedChatPlace(filesOnly, selectedWorktree),
  });
  const pairedChatSource = useMemo(
    () => pairedChatsOf(pairedCore, pairedChats, filesOnly),
    [pairedCore, pairedChats, filesOnly],
  );
  const filesOnlyShell = useMemo(
    () =>
      filesOnly === undefined
        ? null
        : {
            ...shellStateFromFilesOnly(filesOnly),
            chatSummaries: [...pairedChats.summaries],
          },
    [filesOnly, pairedChats.summaries],
  );
  const currentShell =
    shell !== null && shell.child === child && shell.epoch === openEpoch && open
      ? shell
      : null;
  const baseShell =
    filesOnlyShell === null
      ? (currentShell?.state ?? null)
      : open
        ? filesOnlyShell
        : null;
  const rowsRead = directRowsRead({
    filesOnly: filesOnlyShell !== null,
    snapshotRowsRead: currentShell?.rowsRead === true,
  });
  const rowsFailed =
    open &&
    currentShell === null &&
    overviewFailed?.child === child &&
    overviewFailed.epoch === openEpoch;
  const files = useDirectFiles({
    child,
    open,
    filesOnly: filesOnly !== undefined,
    epoch: openEpoch,
    settle,
  });
  const recheck = useFilesOnlyRecheck({
    client: direct.client,
    deviceId,
    epoch: openEpoch,
    nothingToOpen:
      open &&
      filesOnly !== undefined &&
      filesOnly.projects.length > 0 &&
      firstFilesOnlyWorktree(filesOnly) === null,
  });
  const chats = useDirectChatProjection({
    child,
    open: servesChats,
    epoch: openEpoch,
    base: baseShell,
    selectedCoworkChatId,
    persistentServed: open && computer?.codexPersistentEffort === true,
  });
  const activity = useDirectActivityProjection({
    base: baseShell,
    selectedWorktree,
    child,
    deviceId,
    open: servesChats,
    epoch: openEpoch,
  });
  const settledEntries =
    settled !== null && settled.owner === child && settled.epoch === openEpoch
      ? settled.entries
      : null;
  const providerUsage = useDirectProviderUsage({
    child,
    open: servesChats,
    epoch: openEpoch,
  });
  const providerUsageProjection = providerUsage.projection;
  const shellState = useMemo(() => {
    const projected = files.project(
      activity.project(chats.project(orchestrator.project(baseShell))),
    );
    if (projected === null) return projected;
    const withUsage =
      providerUsageProjection === undefined
        ? projected
        : { ...projected, providerUsage: providerUsageProjection };
    return settledEntries === null
      ? withUsage
      : withDirectSettlements(withUsage, settledEntries);
  }, [
    files,
    activity,
    chats,
    orchestrator,
    baseShell,
    providerUsageProjection,
    settledEntries,
  ]);
  const providerUsageControls = useMemo(
    () => ({
      hostOutdated: providerUsage.hostOutdated,
      load: providerUsage.load,
      apply: providerUsage.apply,
      beginRefresh: providerUsage.beginRefresh,
      handleRefreshFailure: providerUsage.handleRefreshFailure,
    }),
    [
      providerUsage.hostOutdated,
      providerUsage.load,
      providerUsage.apply,
      providerUsage.beginRefresh,
      providerUsage.handleRefreshFailure,
    ],
  );

  const sendCommand = useCallback(
    (request: {
      readonly type: string;
      readonly target?: Record<string, string | undefined>;
      readonly payload: unknown;
    }): Promise<SubmitBrowserRemoteControlCommandResponse> => {
      const filesAnswer = files.request(request);
      if (filesAnswer !== null) return filesAnswer;
      if (request.type === 'portal.state.request' && open) {
        const payload =
          typeof request.payload === 'object' && request.payload !== null
            ? request.payload
            : null;
        const scope = payload ? Reflect.get(payload, 'scope') : undefined;
        const advisorCommandId =
          scope === 'app_advisor' ? orchestrator.request(request.target) : null;
        const commandId = advisorCommandId ?? crypto.randomUUID();
        if (advisorCommandId === null) {
          chats.request(scope, request.target, (outcome) => {
            if (child === null) return;
            settle(
              child,
              openEpoch,
              commandId,
              outcome.ok
                ? { ok: true }
                : {
                    ok: false,
                    error: errorMessage(outcome.error, WORKTREE_READ_FAILED),
                  },
            );
          });
          const refresh =
            payload !== null && Reflect.get(payload, 'refresh') === true;
          activity.request(scope, request.target, refresh);
          if (scope === 'overview') refreshRef.current(commandId);
          else if (refresh) refreshRef.current();
          else refreshSoonRef.current();
        }
        return Promise.resolve({
          commandId,
          queuedWhileReconnecting: false,
          ok: true,
        });
      }
      const receipt =
        open && child !== null
          ? dispatchReceiptlessRemoteCommand(child, request)
          : null;
      if (receipt === null || child === null)
        return Promise.reject(new Error(DIRECT_COMMAND_UNAVAILABLE));
      if (request.type !== 'portal.worktree.archive') return receipt;
      const ownerEpoch = openEpoch;
      return receipt.then(
        (answer) => {
          if (!isLive(child, ownerEpoch))
            throw new Error(DIRECT_SESSION_CLOSED);
          settle(
            child,
            ownerEpoch,
            answer.commandId,
            worktreeArchiveSettlement(answer.result),
          );
          return answer;
        },
        (error: unknown) => {
          if (!isLive(child, ownerEpoch))
            throw new Error(DIRECT_SESSION_CLOSED);
          const commandId = crypto.randomUUID();
          settle(child, ownerEpoch, commandId, {
            ok: false,
            error: errorMessage(error, WORKTREE_REMOVAL_FAILED),
          });
          return { commandId, queuedWhileReconnecting: false, ok: true };
        },
      );
    },
    [
      open,
      openEpoch,
      child,
      orchestrator,
      chats,
      activity,
      files,
      isLive,
      settle,
    ],
  );
  const noop = useCallback((): void => undefined, []);
  const delegateReads = child?.capabilities.delegationTranscriptReads === true;
  const delegateBlocks = child?.capabilities.delegationBlockReads === true;
  const transcriptReads = useMemo(
    () =>
      open && delegateReads
        ? {
            available: true,
            v2Available: delegateBlocks,
            epoch: openEpoch,
          }
        : NO_TRANSCRIPT_READS,
    [open, delegateReads, delegateBlocks, openEpoch],
  );
  const readRowsAgain = useCallback((): void => {
    setOverviewFailed(null);
    refreshRef.current();
  }, []);

  return useMemo(
    (): RemoteControlSession => ({
      status,
      visibleStatus: status,
      commandsDisabled: status !== 'active',
      degraded: false,
      loading: false,
      sessionId: null,
      authorityId:
        child !== null && deviceId !== null && childModule !== null
          ? childModule.directAuthorityId(deviceId)
          : null,
      sessionStatus: null,
      sessionCapabilities: undefined,
      shellState,
      providerUsage: providerUsageControls,
      hydrated: shellState !== null,
      rowsRead,
      rowsFailed:
        filesOnly === undefined
          ? rowsFailed
          : files.rootsFailed || recheck.failed,
      retryRows:
        filesOnly === undefined
          ? readRowsAgain
          : recheck.failed
            ? recheck.ask
            : files.retryRoots,
      filesOnlyRoots: filesOnly === undefined ? undefined : files.roots,
      pairedChats: pairedChatSource,
      pairedChatsPending: pairedChats.pending,
      transcriptReads,
      client: child,
      pairable: child === null && pairable,
      available: true,
      onPaired: readRowsAgain,
      sendCommand,
      registerChatStore: noop,
      unregisterChatStore: noop,
      requestSemanticRepair: noop,
    }),
    [
      status,
      child,
      childModule,
      deviceId,
      shellState,
      rowsRead,
      rowsFailed,
      filesOnly,
      files.rootsFailed,
      files.retryRoots,
      files.roots,
      pairedChatSource,
      pairedChats.pending,
      recheck.failed,
      recheck.ask,
      transcriptReads,
      providerUsageControls,
      pairable,
      readRowsAgain,
      sendCommand,
      noop,
    ],
  );
}
