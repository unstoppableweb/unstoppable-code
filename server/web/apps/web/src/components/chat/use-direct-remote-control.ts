'use client';

// ---------------------------------------------------------------------------
// Direct Remote Control for the unified `/chat` tab (CAN-5985).
//
// The tab's attach to the account's connection owner is app-wide
// (`DirectRemoteControlProvider`, CAN-5986); `/chat` reads it with
// `useSelectedDirectComputerClient()` and holds it while open, so the
// pairing dialog can list the account's computers.
//
// `useDirectRemoteSession` turns the selected computer into the same
// `RemoteControlSession` the Portal hook returns, so the page composes it
// with the cloud surface unchanged. Its child is the portable adapter over
// that computer's transport (one per computer, stable for its life). The
// child stays attached while the computer is selected; the composite reads
// liveness from its `connection.status` port and withholds the computer's
// rows whenever the session is not open. The shell state is read from the
// computer on every (re)connect and again once its stale pushes go quiet, and
// cleared on any disconnect: an offline computer keeps its name, never its
// old content.
// Nothing is replayed after a drop, and nothing falls back to Portal.
// ---------------------------------------------------------------------------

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
import type { DirectComputer } from '@/lib/remote-control-direct/protocol';
import type { DirectRemoteControl } from './direct-remote-control-provider';
import type { RemoteControlSession } from './remote-control-session';
import { useDirectComputerChild } from './use-direct-computer-child';
import { useDirectOrchestrator } from './use-direct-orchestrator';
import { useDirectChatProjection } from './use-direct-chat-projection';
import { useDirectActivityProjection } from './use-direct-activity-projection';
import { useDirectProviderUsage } from './use-direct-provider-usage';

// ---------------------------------------------------------------------------
// The selected computer as a Remote Control session.
// ---------------------------------------------------------------------------

/**
 * The sidebar's shell state from the computer's session snapshot: its rows
 * (projects, worktrees, chats). A worktree's chats and its plan, script, hook,
 * pipeline and summary rows are read when the worktree view asks for them
 * (`use-direct-chat-projection.ts`, `use-direct-activity-projection.ts`).
 * Everything else a view opens is read through the composite client, so the
 * Portal-only projections (file trees, previews, terminal buffers) stay empty
 * here. Settled commands are added by the session (`direct-command-settlements.ts`).
 */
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
    // App Advisor tabs have their own row model, not a chat summary row.
    chatSummaries: snapshot.chatSummaries.flatMap((summary) =>
      summary.scope === 'app_advisor'
        ? []
        : [{ ...summary, scope: summary.scope }],
    ),
    // Rows are keyed by local id; one without it cannot be listed.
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
    // The computer's own notices; validated, since an older host sends none.
    ...readRemoteNotices(snapshot),
    refreshing: snapshot.refreshing,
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

/**
 * `base` with the notices of a notices-only read in place of its own, for a
 * computer whose overview read failed (CAN-7061). With no rows read yet the
 * leg has none: the notice says why.
 */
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
const DIRECT_SESSION_CLOSED =
  'Lost the connection to your computer before it answered.';

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : fallback;
}

export interface UseDirectRemoteSessionInput {
  readonly direct: DirectRemoteControl;
  /** The computer to control, or null when another mode serves the page. */
  readonly computer: DirectComputer | null;
  /** The selected Cowork chat, if any. Only this chat needs its model catalog. */
  readonly selectedCoworkChatId: string | undefined;
  /** Shown while no direct computer is controlled: pairing is offered. */
  readonly pairable: boolean;
}

export function useDirectRemoteSession({
  direct,
  computer,
  selectedCoworkChatId,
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

  // The computer's shell state: read on every open, refreshed on stale
  // pushes, dropped the moment the session is not open. Each opening of the
  // session is its own epoch: a snapshot read before a drop never shows
  // after the reconnect.
  const [shell, setShell] = useState<{
    readonly child: CanopyClient;
    readonly epoch: number;
    /** False for a leg built from notices alone, with no rows read. */
    readonly rowsRead: boolean;
    readonly state: RemoteControlSessionShellState;
  } | null>(null);
  // Commands settled during this epoch (CAN-7438): overview reads and
  // worktree archive answers, which the web's removal and archive flows wait
  // on by id. Only the current child's open epoch is ever projected.
  const [settled, setSettled] =
    useState<DirectSettlements<CanopyClient> | null>(null);
  // The open epoch whose last overview read failed, until a read lands.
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
      // A completion after the session closed, or from an earlier child or
      // epoch, settles nothing.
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
  // Asks for a read once the computer's change notices go quiet.
  const refreshSoonRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (child === null || !open) {
      refreshRef.current = () => undefined;
      refreshSoonRef.current = () => undefined;
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    let again = false;
    // Overview requests no read has started for yet. Each read takes the
    // requests made before it began, so an in-flight read never settles a
    // later request, and a request made during a read sets `again`.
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
      void child
        .query('session.snapshot', {})
        .then((snapshot) => {
          if (!cancelled) {
            setShell({
              child,
              epoch: openEpoch,
              rowsRead: true,
              state: shellStateFromSessionViewModel(snapshot),
            });
            setOverviewFailed(null);
          }
          settleBatch({ ok: true });
        })
        // The overview fails closed while the computer's background service
        // is down; its notices still read, and replace only the notices.
        // Only the requests this read took fail.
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
                  // No rows and nothing saying why: an empty leg would read
                  // as a computer with no projects.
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
    // Each read is a full sidebar read on the computer: a burst of stale
    // pushes (a streaming chat, a running workflow) is read once it settles.
    const quiet = createQuietRefresh(() => refresh(), {
      quietMs: COMPUTER_CHANGE_QUIET_MS,
      maxWaitMs: COMPUTER_CHANGE_MAX_WAIT_MS,
    });
    // A read made at once also answers any quiet refresh still pending.
    refreshRef.current = (commandId?: string): void => {
      quiet.cancel();
      refresh(commandId);
    };
    refreshSoonRef.current = quiet.request;
    refresh();
    const stop = child.subscribe('session.snapshot-stale', quiet.request);
    // Requests still waiting when the session closes are dropped, not
    // failed: the shell state goes with the session, so no waiter could read
    // the failure. The waiters end on the close instead: the standalone chat
    // archive stops when commands turn off and resumes on reconnect, and a
    // worktree archive answered after the close rejects with
    // `DIRECT_SESSION_CLOSED`.
    return (): void => {
      cancelled = true;
      quiet.cancel();
      refreshSoonRef.current = () => undefined;
      stop();
    };
  }, [child, open, openEpoch, settle]);
  const orchestrator = useDirectOrchestrator({
    child,
    open,
    epoch: openEpoch,
  });
  const currentShell =
    shell !== null && shell.child === child && shell.epoch === openEpoch && open
      ? shell
      : null;
  const baseShell = currentShell?.state ?? null;
  const rowsRead = currentShell?.rowsRead === true;
  // Failed with nothing on screen: a notices-only leg explains itself. A
  // refresh that fails after rows were read keeps those rows (the shell is
  // not cleared), so it is not reported here.
  const rowsFailed =
    open &&
    currentShell === null &&
    overviewFailed?.child === child &&
    overviewFailed.epoch === openEpoch;
  const chats = useDirectChatProjection({
    child,
    open,
    epoch: openEpoch,
    base: baseShell,
    selectedCoworkChatId,
    persistentServed: open && computer?.codexPersistentEffort === true,
  });
  const activity = useDirectActivityProjection({
    child,
    open,
    epoch: openEpoch,
  });
  const settledEntries =
    settled !== null && settled.owner === child && settled.epoch === openEpoch
      ? settled.entries
      : null;
  const providerUsage = useDirectProviderUsage({
    child,
    open,
    epoch: openEpoch,
  });
  const providerUsageProjection = providerUsage.projection;
  const shellState = useMemo(() => {
    const projected = activity.project(
      chats.project(orchestrator.project(baseShell)),
    );
    if (projected === null) return projected;
    // The computer's quotas ride on its leg, so they leave with it.
    const withUsage =
      providerUsageProjection === undefined
        ? projected
        : { ...projected, providerUsage: providerUsageProjection };
    return settledEntries === null
      ? withUsage
      : withDirectSettlements(withUsage, settledEntries);
  }, [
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
      // State requests are how the shell asks for fresh rows; a direct
      // computer answers them with a snapshot read.
      if (request.type === 'portal.state.request' && open) {
        // The Orchestrator panel's requests settle once its rows are read.
        const payload =
          typeof request.payload === 'object' && request.payload !== null
            ? request.payload
            : null;
        const scope = payload ? Reflect.get(payload, 'scope') : undefined;
        const advisorCommandId =
          scope === 'app_advisor' ? orchestrator.request(request.target) : null;
        // The shell rows are read again; a worktree's chats, its panel rows
        // and a chat's transcript are read from the computer too.
        const commandId = advisorCommandId ?? crypto.randomUUID();
        if (advisorCommandId === null) {
          chats.request(scope, request.target);
          activity.request(scope, request.target);
          // An overview request settles once a read that started after it
          // lands (CAN-7438), and a `refresh` request follows something the
          // person just did (a chat or task created), so both read at once.
          // Other requests (opening a view, the shell's per-worktree
          // hydration) keep their own readers, and the shell rows follow
          // once requests go quiet: opening a worktree must not cost the
          // computer a full sidebar read each time.
          if (scope === 'overview') refreshRef.current(commandId);
          else if (payload && Reflect.get(payload, 'refresh') === true)
            refreshRef.current();
          else refreshSoonRef.current();
        }
        return Promise.resolve({
          commandId,
          queuedWhileReconnecting: false,
          ok: true,
        });
      }
      // Queue and activity actions run as the computer's own operations.
      // Shell commands never reach here: the page sends them as client
      // operations. Anything else is refused, never sent to Portal.
      const receipt =
        open && child !== null
          ? dispatchReceiptlessRemoteCommand(child, request)
          : null;
      if (receipt === null || child === null)
        return Promise.reject(new Error(DIRECT_COMMAND_UNAVAILABLE));
      if (request.type !== 'portal.worktree.archive') return receipt;
      // A worktree removal settles by id, as Portal streamed it: the
      // answer (or the computer's refusal) reaches the single-row and bulk
      // readers through the shell state, under the receipt's own id.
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
    [open, openEpoch, child, orchestrator, chats, activity, isLive, settle],
  );
  const noop = useCallback((): void => undefined, []);
  // Delegate transcript reads while the session is open (CAN-7432). The
  // epoch makes readers refetch after a reconnect.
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
  // Reads the computer's rows again: after pairing, or on Try again. A read
  // that starts clears the last failure, so the rail says it is connecting
  // again instead of repeating the failure while the read runs.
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
      rowsFailed,
      retryRows: readRowsAgain,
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
      transcriptReads,
      providerUsageControls,
      pairable,
      readRowsAgain,
      sendCommand,
      noop,
    ],
  );
}
