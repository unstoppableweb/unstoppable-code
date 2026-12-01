// ---------------------------------------------------------------------------
// Shell-state merge for the unified `/chat` tab.
//
// The composite `CanopyClient` merges `session.snapshot` for everything the
// shared store drives; `RemoteControlShell` additionally renders its sidebar and
// activity surfaces from the `state` prop, so the two halves have to be
// concatenated there as well. Ids never collide — every cloud row is
// `cloud:`-namespaced — so arrays concatenate (cloud first, matching the
// snapshot merge) and records spread.
//
// This is additionally the only place that knows which half is which, so it
// does the two things that need that knowledge (see `asRemoteControlLeg`):
// labels the desktop half's rows with their backend, and offsets their sidebar
// `order` past the cloud half's.
// ---------------------------------------------------------------------------

import {
  emptyRemoteControlShellState,
  type RemoteControlAppAdvisorChatSummary,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import type {
  RemoteControlChatEventPayload,
  RemoteControlChatStreamingStatus,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

const NO_BACKGROUND_TASKS: ReadonlyMap<string, number> = new Map();

function isActiveChatStatus(status: string): boolean {
  return status === 'streaming' || status === 'pending';
}

/**
 * Overlay cloud worktree activity from the bootstrap and live chat feeds that
 * power the shared chat store. The sidebar consumes a separate shell-state prop,
 * so it cannot observe those live events unless they are projected here too.
 */
export function projectCloudWorktreeStreaming(
  state: RemoteControlSessionShellState,
  bootstrapActiveChatIds: readonly string[] = [],
  liveMessages: readonly RemoteControlChatEventPayload[] = [],
  compactingChatIds: readonly string[] = [],
  continuingChatIds: readonly string[] = [],
  /** Live background tasks per cloud chat (CAN-4050), from the task store. */
  backgroundTaskCounts: ReadonlyMap<string, number> = NO_BACKGROUND_TASKS,
): RemoteControlSessionShellState {
  const streamingWorktreeIds = new Set<string>();
  const worktreeIdByChatId = new Map(
    state.chatSummaries
      .filter((summary) => summary.scope === 'worktree')
      .map((summary) => [summary.chatId, summary.worktreeLocalId]),
  );

  const backgroundTasksByWorktreeId = new Map<string, number>();
  for (const [chatId, count] of backgroundTaskCounts) {
    const worktreeLocalId = worktreeIdByChatId.get(chatId);
    if (worktreeLocalId !== undefined)
      backgroundTasksByWorktreeId.set(
        worktreeLocalId,
        (backgroundTasksByWorktreeId.get(worktreeLocalId) ?? 0) + count,
      );
  }

  for (const chatId of bootstrapActiveChatIds) {
    const worktreeLocalId = worktreeIdByChatId.get(chatId);
    if (worktreeLocalId !== undefined) {
      streamingWorktreeIds.add(worktreeLocalId);
    }
  }
  for (const message of state.chatMessages) {
    if (
      message.scope === 'worktree' &&
      message.worktreeLocalId !== undefined &&
      isActiveChatStatus(message.status)
    ) {
      streamingWorktreeIds.add(message.worktreeLocalId);
    }
  }
  for (const event of liveMessages) {
    if (
      event.scope === 'worktree' &&
      event.worktreeLocalId !== undefined &&
      isActiveChatStatus(event.message.status)
    ) {
      streamingWorktreeIds.add(event.worktreeLocalId);
    }
  }

  // `continuing` is checked first: it is the phase BEFORE the replacement
  // session exists, so a chat cannot be compacting at the same time.
  //
  // Both id sets are keyed on the external id. The two producers happen to
  // agree on the local form today, but the continuation tracks whichever id
  // its caller sent, so normalizing one and not the other would leave an
  // asymmetry invisible at the call site and a silent mismatch the first time
  // either producer changed namespace form.
  const compacting = new Set(compactingChatIds.map(cloudExternalIdOf));
  const continuing = new Set(continuingChatIds.map(cloudExternalIdOf));
  const streamingStatusOf = (
    chatId: string,
  ): RemoteControlChatStreamingStatus | undefined => {
    const externalId = cloudExternalIdOf(chatId);
    return continuing.has(externalId)
      ? 'continuing'
      : compacting.has(externalId)
        ? 'compacting'
        : undefined;
  };
  return {
    ...state,
    worktrees: state.worktrees.map((worktree) => {
      if (worktree.backend !== 'cloud') return worktree;
      const backgroundTasks = backgroundTasksByWorktreeId.get(worktree.localId);
      return {
        ...worktree,
        isStreaming: streamingWorktreeIds.has(worktree.localId),
        ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
      };
    }),
    ...(compacting.size === 0 &&
    continuing.size === 0 &&
    backgroundTaskCounts.size === 0
      ? {}
      : {
          chatSummaries: state.chatSummaries.map((summary) => {
            const streamingStatus = streamingStatusOf(summary.chatId);
            const backgroundTasks = backgroundTaskCounts.get(summary.chatId);
            return streamingStatus === undefined &&
              backgroundTasks === undefined
              ? summary
              : {
                  ...summary,
                  ...(streamingStatus === undefined ? {} : { streamingStatus }),
                  ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
                };
          }),
        }),
  };
}

/**
 * Prepare the desktop leg for composition: label its rows with their backend,
 * and move its workspaces' sidebar `order` past the cloud leg's.
 *
 * **Backend.** The cloud projection stamps itself at the source
 * (`cloud-snapshot.ts`), but the desktop projects the wire shape it always
 * has — it has no concept of a second backend to distinguish itself from. Only
 * fills gaps: an explicit value on the wire wins, so a future desktop that hosts
 * cloud-backed rows itself keeps its own per-row answer.
 *
 * **Order.** Array position is NOT the sidebar's order — `partitionWorkspaces`
 * re-sorts by `compareWorkspaces` (`order`, then name, then localId). Each leg
 * numbers `order` from 0 independently (cloud from its projection index, the
 * desktop from its own normalized sidebar sequence), so without an offset a
 * desktop row ties with a cloud row and wins on name, interleaving the two
 * backends. Shifting by the cloud leg's ceiling keeps each leg's INTERNAL
 * ordering — gaps, ties, and name tie-breaks alike — while guaranteeing the two
 * blocks stay separate, which is what the concatenation already implies.
 *
 * Applied ONLY when both legs are being composed. The backend pip is inherently
 * comparative — it tells one kind of row apart from another — so labelling every
 * row of a tab that has just one backend would be noise, and would change the
 * cloud-flag-off tab this ticket does not touch. The offset is likewise a
 * two-leg concern.
 */
function asRemoteControlLeg(
  state: RemoteControlSessionShellState,
  orderOffset: number,
): RemoteControlSessionShellState {
  return {
    ...state,
    workspaces: state.workspaces.map((workspace, index) => ({
      ...workspace,
      backend: workspace.backend ?? 'remote-control',
      order: orderOffset + (workspace.order ?? index),
    })),
    worktrees: state.worktrees.map((worktree) => ({
      ...worktree,
      backend: worktree.backend ?? 'remote-control',
    })),
  };
}

/**
 * One past the highest sidebar `order` the cloud leg occupies, so the desktop
 * leg can start there. `compareWorkspaces` treats a missing `order` as 0, so
 * absent values count as occupying 0 here too.
 */
function orderCeiling(
  workspaces: RemoteControlSessionShellState['workspaces'],
): number {
  return workspaces.reduce(
    (ceiling, workspace) => Math.max(ceiling, (workspace.order ?? 0) + 1),
    0,
  );
}

function mergeOptionalRecord<T>(
  cloud: Readonly<Record<string, T>> | undefined,
  remote: Readonly<Record<string, T>> | undefined,
): Record<string, T> | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  return { ...cloud, ...remote };
}

/**
 * App Advisor rows are keyed by `chatId` with no per-leg namespacing (unlike
 * every other row family, whose cloud ids are `cloud:`-prefixed), so a plain
 * concatenation could surface the same tab twice. The paired desktop is the
 * authoritative producer, so on a collision its row wins.
 */
function mergeAppAdvisorChats(
  cloud: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
  remote: readonly RemoteControlAppAdvisorChatSummary[] | undefined,
): RemoteControlAppAdvisorChatSummary[] | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  const remoteRows = remote ?? [];
  const remoteChatIds = new Set(remoteRows.map((summary) => summary.chatId));
  return [
    ...(cloud ?? []).filter((summary) => !remoteChatIds.has(summary.chatId)),
    ...remoteRows,
  ];
}

/**
 * The desktop (remote-control) half of a merge, paired with the liveness
 * evidence needed to decide whether it may be rendered at all.
 *
 * This is a PARAMETER SHAPE rather than a bare state on purpose. The
 * withholding rule below used to live in `chat-page.tsx`, one of two hosts
 * that merge these legs; the other host never had it, so dead Remote Control
 * rows rendered on every route except `/chat`. Requiring the status alongside
 * the state makes the question impossible to skip: a caller cannot compile
 * without answering it.
 */
export interface RemoteControlLeg {
  /**
   * RAW server-authoritative link status — never the debounced
   * `visibleStatus`. The debounced value exists to keep banners from
   * flickering, and holding rows on screen for that extra window is exactly
   * the dead-end this gate removes.
   */
  readonly linkStatus: RemoteControlConnectionStatus | null;
  readonly shellState: RemoteControlSessionShellState | null;
}

/**
 * Whether the desktop leg's rows may render.
 *
 * `reconnecting` counts as NOT live, deliberately: rows that render on first
 * load and then vanish are worse than rows that appear once the link settles.
 * Only a link the server currently considers `active` produces rows a user can
 * actually act on — anything else opens a cached transcript behind a read-only
 * composer, a dead end the tree never admits to.
 */
export function isRemoteControlLegLive(
  status: RemoteControlConnectionStatus | null,
): boolean {
  return status === 'active';
}

/**
 * The desktop leg's shell state if its link is live, otherwise `null`.
 *
 * Callers that need to know whether the desktop half is on screen (command
 * routing, for instance) must derive that from THIS result, not from
 * `leg.shellState` — a withheld leg is not present.
 */
export function admitRemoteControlLeg(
  leg: RemoteControlLeg,
): RemoteControlSessionShellState | null {
  return isRemoteControlLegLive(leg.linkStatus) ? leg.shellState : null;
}

/**
 * Concatenate the cloud and remote-control shell states. Either side may be
 * absent (flag off, no shell-eligible session, or a desktop link that is not
 * live); with both absent the caller still gets a renderable empty shell.
 *
 * `connectionStatus` follows the composite client's policy: the always-on
 * cloud surface speaks for the tab whenever it is present, so a dropped
 * remote-control link never makes the whole tab look disconnected. The remote
 * link status is surfaced separately (banner).
 */
export function mergeChatShellStates(
  cloud: RemoteControlSessionShellState | null,
  remoteLegInput: RemoteControlLeg,
): RemoteControlSessionShellState {
  const remote = admitRemoteControlLeg(remoteLegInput);
  if (!cloud) return remote ?? emptyRemoteControlShellState('active');
  if (!remote)
    return cloud.providerUsage === undefined
      ? cloud
      : { ...cloud, providerUsage: undefined };
  const remoteLeg = asRemoteControlLeg(remote, orderCeiling(cloud.workspaces));
  const sessionModels = cloud.availableModels ?? remoteLeg.availableModels;
  const sessionProviders =
    cloud.providerAvailability ?? remoteLeg.providerAvailability;
  return {
    providerUsage: remoteLeg.providerUsage,
    autoDeleteAttention: remoteLeg.autoDeleteAttention,
    // Only the paired computer has a cold recovery or background service.
    w5Recovery: remoteLeg.w5Recovery,
    backgroundService: remoteLeg.backgroundService,
    workspaces: [...cloud.workspaces, ...remoteLeg.workspaces],
    worktrees: [...cloud.worktrees, ...remoteLeg.worktrees],
    standaloneChats: [...cloud.standaloneChats, ...remoteLeg.standaloneChats],
    scriptDescriptors: [
      ...cloud.scriptDescriptors,
      ...remoteLeg.scriptDescriptors,
    ],
    scriptRuns: [...cloud.scriptRuns, ...remoteLeg.scriptRuns],
    hookDescriptors: [...cloud.hookDescriptors, ...remoteLeg.hookDescriptors],
    hookRuns: [...cloud.hookRuns, ...remoteLeg.hookRuns],
    plans: [...cloud.plans, ...remoteLeg.plans],
    pipelines: [...cloud.pipelines, ...remoteLeg.pipelines],
    pipelineRuns: [...cloud.pipelineRuns, ...remoteLeg.pipelineRuns],
    chatMessages: [...cloud.chatMessages, ...remoteLeg.chatMessages],
    chatSummaries: [...cloud.chatSummaries, ...remoteLeg.chatSummaries],
    // Only the paired desktop projects App Advisor tabs; the cloud side is
    // merged defensively so a future cloud emitter cannot be dropped here.
    appAdvisorChats: mergeAppAdvisorChats(
      cloud.appAdvisorChats,
      remoteLeg.appAdvisorChats,
    ),
    // Only the paired desktop has Orchestrator Work Entries (CAN-7604).
    ...(remoteLeg.appAdvisorWorkEntries === undefined
      ? {}
      : { appAdvisorWorkEntries: remoteLeg.appAdvisorWorkEntries }),
    todoLists: [...cloud.todoLists, ...remoteLeg.todoLists],
    backgroundProcesses: [
      ...cloud.backgroundProcesses,
      ...remoteLeg.backgroundProcesses,
    ],
    chatTranscripts: mergeOptionalRecord(
      cloud.chatTranscripts,
      remoteLeg.chatTranscripts,
    ),
    terminalSessions: [
      ...cloud.terminalSessions,
      ...remoteLeg.terminalSessions,
    ],
    terminalBuffers: { ...cloud.terminalBuffers, ...remoteLeg.terminalBuffers },
    diffSnapshots: { ...cloud.diffSnapshots, ...remoteLeg.diffSnapshots },
    changedFiles: { ...cloud.changedFiles, ...remoteLeg.changedFiles },
    prStatuses: { ...cloud.prStatuses, ...remoteLeg.prStatuses },
    // Only cloud worktrees have action rows (REG-3025).
    prActionRows: mergeOptionalRecord(
      cloud.prActionRows,
      remoteLeg.prActionRows,
    ),
    fileRoots: [...cloud.fileRoots, ...remoteLeg.fileRoots],
    filePreviews: { ...cloud.filePreviews, ...remoteLeg.filePreviews },
    fileTree: { ...cloud.fileTree, ...remoteLeg.fileTree },
    fileTreeTruncated: mergeOptionalRecord(
      cloud.fileTreeTruncated,
      remoteLeg.fileTreeTruncated,
    ),
    fileSavedCopies: mergeOptionalRecord(
      cloud.fileSavedCopies,
      remoteLeg.fileSavedCopies,
    ),
    fileTreeRevisionByRoot: mergeOptionalRecord(
      cloud.fileTreeRevisionByRoot,
      remoteLeg.fileTreeRevisionByRoot,
    ),
    worktreeSummaries: [
      ...cloud.worktreeSummaries,
      ...remoteLeg.worktreeSummaries,
    ],
    completedCommandIds: [
      ...cloud.completedCommandIds,
      ...remoteLeg.completedCommandIds,
    ],
    completedCommandResults: {
      ...cloud.completedCommandResults,
      ...remoteLeg.completedCommandResults,
    },
    failedCommandRefusals: {
      ...cloud.failedCommandRefusals,
      ...remoteLeg.failedCommandRefusals,
    },
    failedCommandErrors: {
      ...cloud.failedCommandErrors,
      ...remoteLeg.failedCommandErrors,
    },
    // Session-level model catalog. Only the cloud leg projects one (from
    // `/api/cloud/models`, fetched independently of workspaces), and it is the
    // sole fallback the composer has before any chat exists to carry a
    // chat-scoped copy — so dropping it here would leave the first-run model
    // picker empty for exactly the users who also have a paired desktop.
    // Remote is read defensively so a future desktop emitter is not discarded.
    ...(sessionModels ? { availableModels: sessionModels } : {}),
    ...(sessionProviders ? { providerAvailability: sessionProviders } : {}),
    refreshing: cloud.refreshing || remoteLeg.refreshing,
    viewMode: cloud.viewMode ?? remoteLeg.viewMode,
    connectionStatus: cloud.connectionStatus,
  };
}
