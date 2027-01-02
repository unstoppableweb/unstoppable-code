import {
  isWorkflowAssistantProject,
  runWorkflowScopeHostWork,
} from './chat-host-workflow-scopes';
import {
  CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE,
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_TURN_HISTORY_UNAVAILABLE,
  WORKER_AGENT_TURN_SESSION_MISSING,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  AGENT_START_MAY_STILL_RUN,
  turnStartFailureShown,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { DaemonBotTurnEnds } from './bots-turn-end';
import {
  createApprovalRuleRevisions,
  type ApprovalRuleRevisions,
} from '@canopy/core-runtime/node/agent/approvals';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  DaemonPlanFileScope,
  DaemonPlanTurnLease,
} from '@canopy/core-runtime/node/plans/plan-file-sync';
import {
  steeringUnavailableError,
  turnRunNotFoundError,
  type CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import type { TurnLaunchReferencePort } from '@canopy/core-runtime/node/agent/turns/turn-launch-resolver';
import type { DaemonAgentWorker } from './agent-host-worker';
import type { DaemonCodexThreadForks } from './chat-codex-thread-fork';
import { AgentTurnHeldError } from './agent-process-records';
import { claudeLoginAdvice } from './agent-self-custody-refusal';
import { AgentTurnUnpreparedError } from './agent-turn-capabilities';
import { TurnVariablesUnreadableError } from './agent-turn-environment';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { TurnAgentRefusedError } from './chat-turn-agents';
import type { DaemonTurnBranchToName } from './chat-turn-branch-naming';
import {
  daemonClaudeAccountNow,
  daemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
import { noteDaemonTurnPrompt } from './chat-turn-prompt-facts';
import { noteDaemonScopedRun } from './agent-claude-scoped-runs';
import {
  createDaemonChatTurnApprovalAuthority,
  type DaemonChatTurnApprovalAuthority,
  type DaemonChatTurnApprovalAuthorityOptions,
} from './agent-turn-approval-authority';
import { reopenAutoArchivedChat } from './chat-host-archive';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  daemonChatQueueWakeBlocker,
  queuedPromptMutations,
} from './chat-host-queue';
import {
  createClaudeSessionSaver,
  type ClaudeSessionSaver,
  type ClaudeTurnRun,
} from './chat-turn-claude-session';
import {
  buildDaemonTurnRunParams,
  BOT_CONTEXT_UNREAD,
  CLAUDE_FORK_HISTORY_UNAVAILABLE,
  CLAUDE_SESSION_UNSAVED,
  launchApprovalMode,
  type DaemonTurnLaunchClaim,
} from './chat-turn-launch-builder';
import {
  createDaemonCodexOpeningReader,
  type DaemonCodexOpeningReader,
} from './chat-codex-opening';
import { turnAutoArchiveMutations } from './chat-turn-auto-archive';
import { DaemonTurnAppDisconnectedError } from './chat-turn-credentials';
import { pinnedConnectionOf } from './chat-turn-pinned-connection';
import {
  createSeededSessionSaver,
  isSeededSessionProvider,
  OWED_HISTORY_UNREAD,
  type SeededSessionRun,
} from './chat-turn-owed-seed';
import type { DaemonToolSignIns } from './chat-turn-tool-sign-in';
import {
  takeRefusedForWork,
  workHasOtherSecretAccess,
  workHoldsAllowedServers,
} from './chat-turn-session-reuse';
import {
  createDaemonTurnStartedByReader,
  holdsOnlyScopedMessages,
  isTurnFromDevice,
} from './chat-turn-starter';
import type { DaemonOutsideAgents } from './outside-agent-turns';
import { latchDaemonTurnStart } from './chat-turn-start-latch';
import type {
  DaemonChatTurnAttemptKey,
  DaemonChatTurnHandoff,
  DaemonChatTurnWithdrawn,
} from './chat-turn-launch';
import type {
  DaemonChatTurnDiff,
  DaemonChatTurnDiffs,
} from './chat-turn-diffs';
import type {
  DaemonChatTurnOwnership,
  QueuedHandoff,
} from './chat-turn-ownership';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptGiven,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from './chat-host-ports';
import {
  applyOrgMemoryDisclosure,
  createDaemonChatTurnFrameWriter,
  DAEMON_CHAT_TURN_FRAME_DROPS,
  type DaemonChatTurnFrameWriter,
  type DaemonChatTurnFrameWriterCounts,
  type DaemonChatTurnWrittenRun,
} from './chat-turn-frame-writer';
import type {
  DaemonChatTurnAttemptsOptions,
  DaemonChatTurnRun,
} from './chat-turn-launch';
import type { DaemonTurnMemory } from './chat-turn-memory';
import { isOllamaTurn } from './chat-turn-provider';
import type { DaemonChatTurnAudit } from './chat-turn-run-audit';
import { randomUUID } from 'node:crypto';
import {
  MAIN_HOSTED_OFFERS_SERVED,
  WORKER_AGENT_TURN_PAYLOAD_FORMAT,
} from '@canopy/protocol/canopy-core';
import {
  checkDaemonChatWake,
  daemonChatWakeNamespace,
  daemonChatWakeOpenMutations,
  daemonChatWakeOutcome,
  daemonChatWakeTimerEndMutations,
  daemonChatWakeRecord,
  daemonChatWakeResumeOffer,
  registerDaemonChatWakeHost,
  type DaemonChatWakeCheck,
  type DaemonChatWakeHold,
  type DaemonChatWakeRequest,
  type DaemonChatWakeRun,
} from './chat-turn-wake';
import { showTurnStarting } from './chat-turn-starting';
import { endUnsavedRun, markedByQuit } from './chat-host-reconcile';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';
import {
  settledInputMutations,
  requeuedAtEnd,
  settleWorkerTurnEnd,
} from './chat-host-requeue';
import { turnRunMutations, withSavedEnd } from './chat-turn-saved-ends';
import {
  endStoredTurn,
  laterRunOf,
  repairStoredTurnEnd,
  stoppedRootRows,
  turnCompleted,
} from './chat-turn-stored-end';
import {
  CHAT_PREPARATION_HOLD,
  CHAT_REPLY_HOLD,
  CHAT_SAVE_HOLD,
} from './lifetime-health';
import { isCoworkRoot } from './chat-turn-instructions';
import { coworkMessageRecord } from './cowork-turn-gaps';
import type { DaemonWholeTurnLimit } from './project-turn-tools';
import { limitsProjectTurns } from './bots-turn-origins';
import { savesItsSender } from './queued-tools-on';
import { isWholeTurnAgent } from './whole-turn-agents';

type TurnState = Parameters<DaemonChatTurnOwnership['publish']>[1];

interface TrackedRun extends QueuedHandoff {
  readonly run: DaemonChatHandedOffRun;
  readonly settle: () => void;
  readonly withdrawal: AbortController;
  readonly withdrew: Promise<undefined>;
  readonly withdrawn: (
    approvalMoved?: boolean,
    waitFor?: DaemonChatTurnWithdrawn['waitFor'],
  ) => DaemonChatTurnWithdrawn;
  spent: boolean;
  markedConsuming: boolean;
  row: DaemonChatTurnWithdrawn['row'];
  memory?: DaemonTurnMemory | undefined;
}

async function discloseUsedMemory(
  repository: ChatStateV2Repository,
  key: DaemonChatTurnAttemptKey,
  used: NonNullable<DaemonTurnMemory['used']>,
  at: number,
): Promise<void> {
  await repository.transactWith(
    key.scope,
    ({ tabsFile }, _revision, transaction) => {
      const tab = tabsFile.tabs.find(({ id }) => id === key.chatId);
      if (
        !tab ||
        tab.kind === 'file' ||
        tab.readOnly ||
        transaction.hasRemovedMessage(key.messageId, key.chatId) ||
        !tab.messages.some(({ id }) => id === key.messageId) ||
        Object.prototype.hasOwnProperty.call(
          tab.memoryByMessageId ?? {},
          key.messageId,
        )
      )
        return [];
      const { memoryByMessageId } = applyOrgMemoryDisclosure(
        tab,
        key.messageId,
        used.organizationExternalId,
        used.searchId,
        used.facts,
        at,
      );
      return memoryByMessageId?.[key.messageId] === undefined
        ? []
        : [
            {
              type: 'tab.metadata_patched',
              tabId: key.chatId,
              patch: { memoryByMessageId },
            },
          ];
    },
    {
      source: 'provider',
      chatIds: [key.chatId],
      messageAnchor: { messageId: key.messageId },
    },
  );
}

async function setClaimConsuming(
  repository: ChatStateV2Repository,
  key: DaemonChatTurnAttemptKey,
  attemptRef: string,
  turnRunId: string,
  change:
    | {
        consuming: true;
        handoff: QueuedHandoff;
        given: ChatTurnLaunchAttemptGiven;
      }
    | {
        consuming: false;
        row: NonNullable<TrackedRun['row']>;
        handoff: QueuedHandoff;
      },
): Promise<boolean> {
  let recorded = false;
  const commit = await repository.transactWith(
    key.scope,
    (_current, _revision, transaction) => {
      if (change.handoff.expired) {
        if (change.consuming) return [];
        throw new Error('The queued claim repair expired before its write.');
      }
      const view = transaction.turnLaunchAttempts;
      const record = view?.find(attemptRef);
      if (
        !view ||
        record?.state !== 'claimed' ||
        (change.consuming && record.stopRequestId !== undefined) ||
        record.claim?.turnRunId !== turnRunId ||
        record.admissionGeneration !== key.admissionGeneration ||
        view.forMessage(key.chatId, key.messageId) !== record ||
        record.claim.consuming !== !change.consuming ||
        record.claim.quitRecorded
      )
        return [];
      view.put({
        ...record,
        claim: { ...record.claim, consuming: change.consuming },
        ...(change.consuming && { given: change.given }),
        ...(!change.consuming && { takenRow: { ...change.row } }),
      });
      recorded = true;
      return [];
    },
    { source: 'renderer-command', chatIds: [key.chatId] },
  );
  return recorded && commit.applied;
}

async function restoreUnspentClaim(
  repository: ChatStateV2Repository | undefined,
  {
    key,
    attemptRef,
    turnRunId,
  }: Pick<
    Parameters<DaemonChatTurnHandoff>[0],
    'key' | 'attemptRef' | 'turnRunId'
  >,
  row: TrackedRun['row'],
  repair: QueuedHandoff,
): Promise<void> {
  if (!repository || !row)
    throw new Error('Missing repository or row for the unspent queued claim.');
  const restored = await setClaimConsuming(
    repository,
    key,
    attemptRef,
    turnRunId,
    { consuming: false, row, handoff: repair },
  );
  if (!restored) throw new Error('The unspent queued claim no longer matches.');
  repair.confirmed = true;
}

export function unsentTextOf(error: unknown): string | undefined {
  if (error instanceof DaemonTurnAppDisconnectedError)
    return unsentTextOf(error.bindError) ?? error.message;
  return error instanceof AgentTurnHeldError ||
    error instanceof AgentTurnNotStartedError ||
    error instanceof AgentTurnUnpreparedError ||
    error instanceof TurnAgentRefusedError
    ? error.message
    : claudeLoginAdvice(error);
}

function isWithdrawn(outcome: unknown): outcome is DaemonChatTurnWithdrawn {
  return typeof outcome === 'object' && outcome !== null && 'settle' in outcome;
}

function trackedRun({
  key,
  turnRunId,
  queueEntryId,
}: Parameters<DaemonChatTurnHandoff>[0]): TrackedRun {
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const withdrawal = new AbortController();
  const withdraw = (): boolean => {
    if (!queueEntryId || tracked.spent) return false;
    withdrawal.abort();
    return true;
  };
  const tracked: TrackedRun = {
    withdraw,
    confirmed: false,
    expired: false,
    run: {
      key,
      turnRunId,
      settled,
      withdraw,
    },
    settle: () => settle(),
    withdrawal,
    withdrew: new Promise((resolve) => {
      withdrawal.signal.addEventListener('abort', () => resolve(undefined), {
        once: true,
      });
    }),
    withdrawn: (approvalMoved = false, waitFor) => ({
      row: tracked.row,
      expired: () => tracked.expired,
      ...(approvalMoved && { approvalMoved: true as const }),
      ...(waitFor && { waitFor }),
      settle: () => settle(),
    }),
    spent: false,
    markedConsuming: false,
    row: undefined,
  };
  return tracked;
}

const IDLE: TurnState = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

export const DAEMON_CHAT_STORED_END_TIMEOUT_MS = 10_000;
const STOP_RECORD_ENDS_MS = 1_000;
const STOP_REPAIR_DELAY_MS = 1_000;

export type DaemonChatForegroundKey = Parameters<
  ReturnType<typeof daemonChatQueueWakeBlocker>
>[0];

export interface DaemonChatForeground {
  readonly turnDiffs?: DaemonChatTurnDiffs;
  holdTurnDiff?(): (() => void) | undefined;
  bindMain?(
    key: DaemonChatForegroundKey,
    turnRunId: string,
  ): ReturnType<DaemonChatForeground['reserve']>;
  readonly blocker: (
    key: DaemonChatForegroundKey,
  ) => { readonly turnId: string } | undefined;
  reserve(
    key: DaemonChatForegroundKey,
    turnRunId: string,
  ):
    | { readonly ok: true; release(): void }
    | { readonly ok: false; readonly blocker?: { readonly turnId: string } };
}

const SETTLE_RETRY_DELAYS_MS = [100, 500];
const SETTLE_LATER_FIRST_MS = 1_000;
const SETTLE_LATER_MAX_MS = 30_000;

async function settleWithRetries(write: () => Promise<unknown>): Promise<void> {
  for (let tries = 0; ; tries += 1)
    try {
      await write();
      return;
    } catch (error) {
      const delay = SETTLE_RETRY_DELAYS_MS[tries];
      if (delay === undefined) throw error;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    }
}

export interface DaemonChatHandedOffRun {
  readonly key: DaemonChatTurnAttemptKey;
  readonly turnRunId: string;
  readonly settled: Promise<void>;
  readonly withdraw?: () => boolean;
}

export const TURN_LIMIT_UNCHECKED =
  "The limits of the Bots behind this message couldn't be checked, so nothing ran. Open the app, then send it again.";

type WholeTurnAnswer =
  | { readonly kind: 'not_limited' | 'requests_checked' | 'unchecked' }
  | { readonly kind: 'refused'; readonly refusal: string };

async function checkWholeTurn(
  limit: DaemonWholeTurnLimit | undefined,
  { scope, providerId, launch }: WorkerAgentTurnRunParams,
  scoped: boolean,
  signal: AbortSignal,
  onError: (error: unknown) => void,
): Promise<WholeTurnAnswer> {
  if (!limit || !launch || !isWholeTurnAgent(providerId))
    return { kind: 'not_limited' };
  const cowork = isCoworkRoot(scope.workspaceId, launch.cwdRootId);
  if (!cowork && (scoped || !limitsProjectTurns(scope.workspaceId)))
    return { kind: 'not_limited' };
  try {
    const refusal = await limit(
      {
        scope,
        messageId: launch.prompt.messageId,
        approvalMode: launch.approval.mode,
        harness: providerId,
        ...(!cowork && { recordedSendersOnly: true as const }),
      },
      signal,
    );
    if (typeof refusal === 'string') return { kind: 'refused', refusal };
    return {
      kind: refusal === null && !cowork ? 'requests_checked' : 'not_limited',
    };
  } catch (error) {
    if (!signal.aborted) onError(error);
    return { kind: 'unchecked' };
  }
}

export interface DaemonChatTurnHandoffsOptions extends Omit<
  DaemonChatTurnApprovalAuthorityOptions,
  'revisions'
> {
  readonly keepAlive?: (reason: string) => () => void;
  readonly revisions?: ApprovalRuleRevisions;
  readonly voiceOnly?: boolean;
  readonly approvalDefault?: DaemonTurnLaunchClaim['approvalDefault'];
  readonly claudeSetup?: DaemonTurnLaunchClaim['setup'];
  readonly wholeTurnLimit?: DaemonWholeTurnLimit;
  readonly outsideAgents?: Pick<DaemonOutsideAgents, 'runsAsTyped'>;
  readonly activePlanInstruction?: DaemonTurnLaunchClaim['activePlanInstruction'];
  readonly workflowFiles?: DaemonTurnLaunchClaim['workflowFiles'];
  readonly turnAgents?: DaemonTurnLaunchClaim['turnAgents'];
  readonly readRules?: DaemonTurnLaunchClaim['readRules'];
  readonly readPreferences?: DaemonTurnLaunchClaim['readPreferences'];
  readonly fileRoots?: DaemonChatFileRoots;
  readonly codexForkSettled?: DaemonCodexThreadForks['settled'];
  readonly worker: () =>
    | (Pick<DaemonAgentWorker, 'bindTurn' | 'stopping'> & {
        readonly turns?: Partial<DaemonAgentWorker['turns']>;
      })
    | undefined;
  readonly readCodexSignIn?: (workspaceId: string) => Promise<string | null>;
  readonly now?: () => number;
  readonly onFrameError?: (error: unknown, context: string) => void;
  readonly botTurnEnds?: DaemonBotTurnEnds;
  readonly toolsNamespace?: string;
  readonly frameDrainTimeoutMs?: number;
  readonly turnDiffs?: DaemonChatTurnDiffs;
  readonly beginPlanTurn?: (
    turnRunId: string,
    scope: DaemonPlanFileScope,
  ) => DaemonPlanTurnLease;
  readonly audit?: Pick<DaemonChatTurnAudit, 'record' | 'follow'>;
  readonly toolSignIns?: Pick<DaemonToolSignIns, 'follow'>;
  readonly nameBranch?: (turn: DaemonTurnBranchToName) => void;
}

export interface DaemonChatTurnHandoffs {
  readonly codexOpening: DaemonCodexOpeningReader;
  readonly revisions: ApprovalRuleRevisions;
  readonly authority: DaemonChatTurnApprovalAuthority;
  readonly references: TurnLaunchReferencePort;
  leases(): number;
  holdsRun(turnRunId: string): boolean;
  underWay(turnRunId: string): boolean;
  admittedRevision(turnRunId: string): number | null;
  holdsUnconfirmed(turnRunId: string): boolean;
  spent(turnRunId: string): boolean;
  stopRun(turnRunId: string, cause?: 'unrecorded'): boolean;
  finishRun(turnRunId: string): boolean;
  isEnding(turnRunId: string): boolean;
  closeTurnDiffs(limitMs: number): Promise<void>;
  releaseWakeHosts(): void;
  stopChat(key: DaemonChatForegroundKey): boolean;
  frames(): DaemonChatTurnFrameWriterCounts;
  framesSaved(limit: Promise<unknown>): Promise<boolean>;
  childFrame(
    turn: {
      readonly scope: WorkerAgentTurnScope;
      readonly messageId: string;
      readonly turnRunId: string;
      readonly local: boolean;
    },
    payload: unknown,
  ): void;
  trackWriter?(writer: DaemonChatTurnFrameWriter): void;
  foreground(ownership: DaemonChatTurnOwnership): DaemonChatForeground;
  handoff(host: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly ownership: DaemonChatTurnOwnership;
    readonly offersServed?: boolean;
    readonly getTurns?: () => Pick<CoreChatTurnRuns, 'attach'> | undefined;
    readonly settleRun?: (
      run: DaemonChatTurnRun,
      outcome: ChatTurnRunOutcome,
    ) => Promise<unknown>;
    readonly onReleased?: (chat: DaemonChatForegroundKey) => void;
    readonly wakeQueue?: DaemonChatTurnAttemptsOptions['wakeQueue'];
    readonly trackRun?: (run: DaemonChatHandedOffRun) => boolean;
    readonly onError?: (error: unknown, context: string) => void;
    readonly storedEndTimeoutMs?: number;
    readonly recordCutOff?: DaemonChatMainHosted['recordCutOff'];
  }): DaemonChatTurnHandoff;
}

const neverOpened = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.state === 'stopped' &&
  (record.requeuedAs !== undefined || record.claim?.consuming === false);

const promptNeverSent = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.claim?.host === 'electron_main' &&
  record.promptAcceptedKey === undefined &&
  (record.requeuedAs !== undefined ||
    (record.state === 'ended' && record.promptNotHandedOver === true));

const reachedAgent = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.claim !== undefined &&
  (record.state !== 'rejected' || record.reason === 'delivery_unconfirmed') &&
  record.state !== 'accept_failed' &&
  record.state !== 'parked' &&
  !neverOpened(record) &&
  !promptNeverSent(record);

export async function appRanTurnBefore(
  repository: ChatStateV2Repository,
  key: DaemonChatForegroundKey,
  attemptRef: string,
): Promise<boolean> {
  const { records } = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(key.scope),
    0,
  ).toLedger();
  const newest = records
    .filter(
      (record) =>
        record.chatId === key.chatId &&
        record.attemptRef !== attemptRef &&
        reachedAgent(record),
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
  return newest?.claim?.host !== undefined;
}

export async function messageRanBefore(
  repository: ChatStateV2Repository,
  key: DaemonChatForegroundKey & { readonly messageId: string },
  attemptRef: string,
): Promise<boolean> {
  try {
    return new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(key.scope),
      0,
    )
      .toLedger()
      .records.some(
        (record) =>
          record.chatId === key.chatId &&
          record.messageId === key.messageId &&
          record.attemptRef !== attemptRef &&
          reachedAgent(record),
      );
  } catch {
    return true;
  }
}

async function isSavedAsResume(
  repository: ChatStateV2Repository,
  { scope }: Pick<DaemonChatForegroundKey, 'scope'>,
  attemptRef: string,
): Promise<boolean> {
  try {
    return (
      new ChatTurnLaunchAttemptsView(
        await repository.getTurnLaunchAttempts(scope),
        0,
      ).find(attemptRef)?.manualResume === true
    );
  } catch {
    return false;
  }
}

export function createDaemonChatTurnHandoffs(
  options: DaemonChatTurnHandoffsOptions,
): DaemonChatTurnHandoffs {
  const revisions = options.revisions ?? createApprovalRuleRevisions();
  const authority = createDaemonChatTurnApprovalAuthority({
    ...options,
    revisions,
  });
  const codexOpening = createDaemonCodexOpeningReader({
    ...(options.claudeSetup && { setup: options.claudeSetup }),
    ...(options.readPreferences && {
      readPreferences: options.readPreferences,
    }),
    approvals: authority,
    ...(options.approvalDefault && {
      approvalDefault: options.approvalDefault,
    }),
    ...(options.readRules && { readRules: options.readRules }),
    ...(options.readCodexSignIn && {
      readCodexSignIn: options.readCodexSignIn,
    }),
  });
  const now = options.now ?? Date.now;
  const leases = new Map<
    string,
    {
      cwdRootId: string;
      admissionId: string;
      policyRevision: number;
      spent?: true;
    }
  >();
  const references: TurnLaunchReferencePort = {
    readClaudeCapabilities: () => null,
    hasRoot: (cwdRootId) =>
      [...leases.values()].some((lease) => lease.cwdRootId === cwdRootId),
    hasAdmission: (admissionId, key, policyRevision) =>
      leases.get(key.turnRunId)?.admissionId === admissionId &&
      authority.isAdmitted(admissionId, key, policyRevision),
    servesRoute: () => false,
  };
  const live = new Map<
    string,
    { readonly chat: string; revoke(cause?: 'unrecorded'): unknown }
  >();
  const unconfirmed = new Map<
    string,
    { readonly chat: string; revoke(cause?: 'unrecorded'): unknown }
  >();
  const stopRun = (turnRunId: string, cause?: 'unrecorded'): boolean => {
    const binding = live.get(turnRunId) ?? unconfirmed.get(turnRunId);
    if (!binding) return false;
    live.delete(turnRunId);
    unconfirmed.delete(turnRunId);
    binding.revoke(cause);
    return true;
  };
  const finishing = new Map<string, () => void>();
  const endings = new Set<string>();
  const storing = new Set<Promise<void>>();
  let turnDiffsClosed = false;
  const holdForStore = (): (() => void) => {
    const letIdle = options.keepAlive?.(CHAT_SAVE_HOLD);
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    storing.add(settled);
    return () => {
      storing.delete(settled);
      settle();
      letIdle?.();
    };
  };
  const writers: DaemonChatTurnFrameWriter[] = [];
  let ownWriter: DaemonChatTurnFrameWriter | undefined;
  const wakeHostReleases: (() => void)[] = [];
  const reportFrameError = (error: unknown, context: string): void => {
    try {
      options.onFrameError?.(error, context);
    } catch {}
  };
  const release = (turnRunId: string): void => {
    const lease = leases.get(turnRunId);
    if (!lease) return;
    leases.delete(turnRunId);
    authority.admitted.release(lease.admissionId);
  };

  type Held = { readonly turnRunId: string; taken: boolean };
  const reserved = new Map<string, Held>();
  const chatOf = ({ scope, chatId }: DaemonChatForegroundKey): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
  const drop = (
    key: DaemonChatForegroundKey,
    entry: Held | undefined,
  ): void => {
    if (entry && reserved.get(chatOf(key)) === entry)
      reserved.delete(chatOf(key));
  };
  const foreground = (
    ownership: DaemonChatTurnOwnership,
  ): DaemonChatForeground & {
    take(key: DaemonChatForegroundKey, turnRunId: string): Held | undefined;
  } => {
    const published = daemonChatQueueWakeBlocker(ownership.port);
    const known = ({ scope, chatId }: DaemonChatForegroundKey): boolean =>
      ownership.port.isBound() &&
      ownership.port.getSnapshot({ ...scope, chatId }).knowledge === 'known';
    const blocker: DaemonChatForeground['blocker'] = (key) => {
      const held = reserved.get(chatOf(key));
      return held ? { turnId: held.turnRunId } : published(key);
    };
    const claim = (
      key: DaemonChatForegroundKey,
      turnRunId: string,
    ): Held | { readonly blocker?: { readonly turnId: string } } => {
      if (!known(key)) return {};
      const held = reserved.get(chatOf(key));
      if (held && held.turnRunId !== turnRunId)
        return { blocker: { turnId: held.turnRunId } };
      const woken = published(key);
      if (woken && woken.turnId !== turnRunId) return { blocker: woken };
      const entry = held ?? { turnRunId, taken: false };
      reserved.set(chatOf(key), entry);
      return entry;
    };
    return {
      ...(options.turnDiffs && {
        turnDiffs: options.turnDiffs,
        holdTurnDiff: () => (turnDiffsClosed ? undefined : holdForStore()),
      }),
      blocker,
      bindMain: (key, turnRunId) => {
        const entry = claim(key, turnRunId);
        if (!('taken' in entry)) return { ok: false, ...entry };
        if (entry.taken)
          return { ok: false, blocker: { turnId: entry.turnRunId } };
        entry.taken = true;
        return { ok: true, release: () => drop(key, entry) };
      },
      reserve: (key, turnRunId) => {
        const entry = claim(key, turnRunId);
        if (!('taken' in entry)) return { ok: false, ...entry };
        return {
          ok: true,
          release: (): void => {
            if (!entry.taken) drop(key, entry);
          },
        };
      },
      take: (key, turnRunId) => {
        const entry = claim(key, turnRunId);
        if (!('taken' in entry) || entry.taken) return undefined;
        entry.taken = true;
        return entry;
      },
    };
  };

  return {
    revisions,
    foreground,
    authority,
    codexOpening,
    references,
    leases: () => leases.size,
    holdsRun: (turnRunId) => live.has(turnRunId),
    holdsUnconfirmed: (turnRunId) => unconfirmed.has(turnRunId),
    underWay: (turnRunId) => leases.has(turnRunId),
    spent: (turnRunId) => leases.get(turnRunId)?.spent === true,
    trackWriter: (writer): void => {
      writers.push(writer);
    },
    admittedRevision: (turnRunId) =>
      live.has(turnRunId)
        ? (leases.get(turnRunId)?.policyRevision ?? null)
        : null,
    childFrame: ({ scope, messageId, turnRunId, local }, payload) => {
      const chat = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      };
      runWorkflowScopeHostWork([chat], () =>
        ownWriter?.childFrame(
          {
            scope: chat,
            chatId: scope.chatId,
            messageId,
            turnRunId,
            ...(local && { storedProvider: 'ollama' as const }),
          },
          payload,
        ),
      );
    },
    framesSaved: async (limit) =>
      (await Promise.all(writers.map((writer) => writer.saved(limit)))).every(
        Boolean,
      ),
    frames: () => {
      const dropped = Object.fromEntries(
        DAEMON_CHAT_TURN_FRAME_DROPS.map((reason) => [reason, 0]),
      ) as Record<(typeof DAEMON_CHAT_TURN_FRAME_DROPS)[number], number>;
      let written = 0;
      let trusted = 0;
      for (const writer of writers) {
        const counts = writer.counts();
        written += counts.written;
        trusted += counts.trusted;
        for (const reason of DAEMON_CHAT_TURN_FRAME_DROPS)
          dropped[reason] += counts.dropped[reason];
      }
      return { written, trusted, dropped };
    },
    stopRun,
    finishRun: (turnRunId) => {
      const endWait = finishing.get(turnRunId);
      endWait?.();
      return endWait !== undefined;
    },
    isEnding: (turnRunId) => endings.has(turnRunId),
    closeTurnDiffs: async (limitMs): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let expired = false;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve();
        }, limitMs);
      });
      const lastReads = setTimeout(
        () => {
          turnDiffsClosed = true;
          for (const endWait of finishing.values()) endWait();
        },
        Math.max(0, limitMs - STOP_RECORD_ENDS_MS),
      );
      while (storing.size > 0 && !expired)
        await Promise.race([Promise.all(storing), limit]);
      clearTimeout(timer);
      clearTimeout(lastReads);
      turnDiffsClosed = true;
      if (storing.size > 0)
        reportFrameError(
          new Error("The stop may have left a turn's changed files unsaved."),
          'chat-turn-stop:changed-files-not-saved-yet',
        );
    },
    releaseWakeHosts: (): void => {
      for (const release of wakeHostReleases.splice(0)) release();
    },
    stopChat: (key) =>
      [...live, ...unconfirmed]
        .filter(([, { chat }]) => chat === chatOf(key))
        .map(([turnRunId]) => stopRun(turnRunId))
        .includes(true),
    handoff: ({
      getRepository,
      ownership,
      offersServed,
      getTurns,
      settleRun,
      onReleased,
      wakeQueue,
      trackRun,
      onError,
      storedEndTimeoutMs = DAEMON_CHAT_STORED_END_TIMEOUT_MS,
      recordCutOff,
    }): DaemonChatTurnHandoff => {
      const gate = foreground(ownership);
      const frames = createDaemonChatTurnFrameWriter({
        getRepository,
        ownership,
        ...(offersServed !== undefined && { offersServed }),
        ...(recordCutOff && { recordCutOff }),
        toolsNamespace: options.toolsNamespace,
        now,
        ...(options.onFrameError && { onError: options.onFrameError }),
        ...(options.botTurnEnds && { botTurnEnds: options.botTurnEnds }),
        ...(options.frameDrainTimeoutMs !== undefined && {
          drainTimeoutMs: options.frameDrainTimeoutMs,
        }),
      });
      writers.push(frames);
      ownWriter = frames;
      const wakeRuns = new Map<string, DaemonChatWakeRun>();
      const unsavedWakeEnds = new Map<
        string,
        { readonly turnRunId: string; readonly save: () => Promise<unknown> }
      >();
      let unopenedWake: string | undefined;
      const wakeHost: { unregister?: () => void } = {};
      const holdWake = async (
        request: DaemonChatWakeRequest,
      ): Promise<DaemonChatWakeHold> => {
        const repository = getRepository();
        if (!repository) {
          wakeHost.unregister?.();
          return { refused: 'host_unavailable' };
        }
        const key = { scope: request.scope, chatId: request.chatId };
        const scope = { ...request.scope, chatId: request.chatId };
        const namespace = daemonChatWakeNamespace(
          request.afterTurnRunId,
          request.providerTurnId,
        );
        const running = wakeRuns.get(`${chatOf(key)}:${namespace}`);
        if (running) return { held: running };
        if (!(await ownership.known(scope)))
          return { refused: 'host_unavailable' };
        if (gate.blocker(key)?.turnId === request.afterTurnRunId)
          return { refused: 'wake_stop_settling' };
        const unsaved = unsavedWakeEnds.get(chatOf(key));
        if (unsaved?.turnRunId === request.afterTurnRunId)
          try {
            await unsaved.save();
          } catch {
            return { refused: 'wake_stop_settling' };
          }
        unsavedWakeEnds.delete(chatOf(key));
        const turnRunId = randomUUID();
        const attemptRef = randomUUID();
        const mine = gate.take(key, turnRunId);
        const stops: Array<() => void> = [];
        let stopped = false;
        live.set(turnRunId, {
          chat: chatOf(key),
          revoke: () => {
            stopped = true;
            for (const stop of stops.splice(0)) {
              try {
                stop();
              } catch (error) {
                reportFrameError(error, 'chat-turn-wake:stop');
              }
            }
          },
        });
        const giveUp = (): void => {
          live.delete(turnRunId);
          drop(key, mine);
        };
        let check: DaemonChatWakeCheck | undefined;
        try {
          await repository.transactWith(
            request.scope,
            (current, _revision, transaction) => {
              const view = transaction.turnLaunchAttempts;
              if (!view) return [];
              const startedAtMs = now();
              const reopened = reopenAutoArchivedChat(current, request.chatId, {
                id: turnRunId,
                startedAtMs,
              });
              const state = reopened?.state ?? current;
              check = checkDaemonChatWake(
                state,
                view,
                request,
                mine === undefined,
              );
              if (check.kind !== 'open') return [];
              if (reopened && stopped) {
                check = { kind: 'refused', reason: 'wake_stopped' };
                return reopened.keepClosed;
              }
              const record = daemonChatWakeRecord(
                view,
                request,
                check.ended,
                attemptRef,
                turnRunId,
              );
              return [
                ...(reopened?.mutations ?? []),
                ...stoppedRootRows(state, check.ended),
                ...daemonChatWakeOpenMutations(
                  state,
                  request.chatId,
                  check.ended.messageId,
                  turnRunId,
                  request.cause,
                  startedAtMs,
                ),
                ...turnAutoArchiveMutations(state, view, view.put(record)),
              ];
            },
            {
              source: 'renderer-command',
              mutationId: `wake-open:${attemptRef}`,
              fullTranscript: true,
              chatIds: [request.chatId],
            },
          );
        } catch (error) {
          giveUp();
          if (unopenedWake !== namespace)
            reportFrameError(error, 'chat-turn-wake:open');
          unopenedWake = namespace;
          return { refused: stopped ? 'wake_stopped' : 'wake_stop_settling' };
        }
        const checked = check;
        if (!checked || checked.kind !== 'open') {
          giveUp();
          if (!checked) return { refused: 'host_unavailable' };
          return checked.kind === 'refused'
            ? { refused: checked.reason }
            : { refused: 'wake_not_after_turn' };
        }
        const anchor = checked.ended.messageId;
        ownership.publish(scope, {
          ...IDLE,
          phase: 'foreground',
          current: {
            id: turnRunId,
            origin: 'autonomous',
            ...(request.cause && { spawnedBy: request.cause }),
            startedAtMs: now(),
            pauses: [],
          },
        });
        const writer = frames.open({
          scope: request.scope,
          chatId: request.chatId,
          messageId: anchor,
          turnRunId,
          providerId: 'claude',
          ...(daemonClaudeKeptSessions().liveSettings({
            ...request.scope,
            chatId: request.chatId,
          })?.payer?.route === 'ollama' && {
            storedProvider: 'ollama' as const,
          }),
          wake: true,
        });
        writer.accept();
        const planTurn = options.beginPlanTurn?.(turnRunId, request.scope);
        let sequence = 0;
        let ended: Promise<void> | undefined;
        let chatGone = false;
        let offersResume = false;
        const saveEnd = async (
          outcome: ChatTurnRunOutcome,
        ): Promise<boolean> => {
          const { state } = await repository.transactWith(
            request.scope,
            async (current, _revision, transaction) => {
              chatGone = !current.tabsFile.tabs.some(
                ({ id }) => id === request.chatId,
              );
              const view = transaction.turnLaunchAttempts;
              const record = view?.find(attemptRef);
              if (!view || record?.claim?.turnRunId !== turnRunId) return [];
              const timer = daemonChatWakeTimerEndMutations(
                current,
                request.chatId,
                turnRunId,
                now(),
                daemonChatWakeOutcome(record, outcome, writer.incomplete()),
              );
              if (record.state !== 'accepted') return timer;
              const settled = view.put({
                ...record,
                state: 'ended',
                outcome,
                ...(writer.incomplete() && {
                  transcriptIncomplete: true,
                }),
              });
              const offer =
                offersResume && outcome === 'interrupted'
                  ? daemonChatWakeResumeOffer(current, timer, settled)
                  : [];
              await recordCutOff?.(request.scope, current, settled, offer);
              return [
                ...timer,
                ...offer,
                ...turnAutoArchiveMutations(current, view, settled),
              ];
            },
            {
              source: 'renderer-command',
              mutationId: `wake-end:${attemptRef}`,
              chatIds: [request.chatId],
            },
          );
          const repaired =
            !chatGone &&
            (await repairStoredTurnEnd(
              repository,
              request.scope,
              request.chatId,
              anchor,
              now(),
              () => ownership.closed?.() === true,
              {
                offersServed,
                onError,
                heldByAnother: () => {
                  const holder = gate.blocker(key)?.turnId;
                  return holder !== undefined && holder !== turnRunId;
                },
              },
            ));
          return requeuedAtEnd(
            repaired
              ? await repository.getState(request.scope, { chatIds: [] })
              : state,
            request.chatId,
            anchor,
          );
        };
        const run: DaemonChatWakeRun = {
          turnRunId,
          frame: (payload, terminal) =>
            writer.frame({
              kind: 'transcript',
              turnRunId,
              sequence: (sequence += 1),
              format: WORKER_AGENT_TURN_PAYLOAD_FORMAT,
              terminal,
              payload:
                terminal && isRecord(payload)
                  ? { ...payload, canopy_execution_turn_id: turnRunId }
                  : payload,
            }),
          onStop: (listener) => {
            if (stopped) listener();
            else stops.push(listener);
          },
          end: (outcome, cutOff = false) =>
            (ended ??= (async (): Promise<void> => {
              let returned = false;
              offersResume = cutOff;
              planTurn?.end();
              live.delete(turnRunId);
              wakeRuns.delete(`${chatOf(key)}:${namespace}`);
              try {
                const draining = writer.drain(outcome);
                if (draining) await draining;
                returned = await saveEnd(outcome);
              } catch (error) {
                unsavedWakeEnds.set(chatOf(key), {
                  turnRunId,
                  save: () => saveEnd(outcome),
                });
                saveLater(key, async () => {
                  await saveEnd(outcome);
                  return chatGone ? 'not_found' : 'ended';
                });
                reportFrameError(error, 'chat-turn-wake:end');
              } finally {
                drop(key, mine);
                ownership.publish(
                  scope,
                  { ...IDLE, endedTurnIds: [turnRunId] },
                  {
                    outcome,
                    ...(writer.creditRefused?.() && { creditRefused: true }),
                  },
                );
              }
              if (returned) await wakeQueue?.(key, true);
            })()),
        };
        wakeRuns.set(`${chatOf(key)}:${namespace}`, run);
        return { held: run };
      };
      wakeHost.unregister = registerDaemonChatWakeHost({
        hold: holdWake,
        notice: async (request, text) => {
          const repository = getRepository();
          if (!repository) return false;
          let shown = false;
          await repository.transactWith(
            request.scope,
            (current) => {
              const tab = current.tabsFile.tabs.find(
                ({ id }) => id === request.chatId,
              );
              if (!tab || tab.kind === 'file') return [];
              shown = true;
              return [
                {
                  type: 'message.upserted',
                  chatId: request.chatId,
                  message: {
                    id: `wake-notice-${randomUUID()}`,
                    role: 'system',
                    timestamp: now(),
                    blocks: [{ type: 'text', text }],
                  },
                },
              ];
            },
            { source: 'renderer-command', chatIds: [request.chatId] },
          );
          return shown;
        },
      });
      wakeHostReleases.push(wakeHost.unregister);
      const reportStoredEnd = (error: unknown): void => {
        try {
          onError?.(error, 'chat-turn-stop:stored-end');
        } catch {}
      };
      const repairLater = (
        key: DaemonChatTurnAttemptKey,
        turnRunId: string,
        pendingQueueIds: readonly string[] | undefined,
      ): void => {
        const retry = setTimeout(() => {
          const repository = getRepository();
          const deadline = performance.now() + storedEndTimeoutMs;
          const blocked = (): boolean =>
            performance.now() >= deadline || ownership.closed?.() === true;
          if (!repository || blocked()) return;
          void repairStoredTurnEnd(
            repository,
            key.scope,
            key.chatId,
            key.messageId,
            now(),
            (latest) =>
              blocked() ||
              latest.claim?.turnRunId !== turnRunId ||
              latest.admissionGeneration !== key.admissionGeneration,
            {
              offersServed,
              heldByAnother: () => gate.blocker(key) !== undefined,
              pendingQueueIds,
              onError,
              wakeQueue: (chat, drain) => {
                if (!ownership.closed?.()) return wakeQueue?.(chat, drain);
              },
            },
          ).catch(reportStoredEnd);
        }, STOP_REPAIR_DELAY_MS);
        retry.unref?.();
      };
      const saveLater = (
        { scope, chatId }: DaemonChatForegroundKey,
        save: () => Promise<unknown>,
        delay = SETTLE_LATER_FIRST_MS,
      ): void => {
        const retry = setTimeout(() => {
          const repository = getRepository();
          if (!repository || ownership.closed?.()) return;
          try {
            if (repository.isAbsentScope(scope)) return;
          } catch (error) {
            return reportFrameError(error, 'chat-turn-frames:settle-later');
          }
          save().then(
            (end) => {
              if (end !== 'not_found' && !ownership.closed?.())
                void wakeQueue?.({ scope, chatId }, true);
            },
            (error: unknown) => {
              reportFrameError(error, 'chat-turn-frames:settle-later');
              saveLater(
                { scope, chatId },
                save,
                Math.min(delay * 2, SETTLE_LATER_MAX_MS),
              );
            },
          );
        }, delay);
        retry.unref?.();
      };
      const settleLater = (
        run: DaemonChatTurnRun,
        outcome: ChatTurnRunOutcome,
      ): void => {
        if (settleRun) saveLater(run, () => settleRun(run, outcome));
      };
      const endInChat = async (
        key: DaemonChatTurnAttemptKey,
        turnRunId: string,
        {
          combinedFailed,
          framesDrained,
        }: {
          readonly combinedFailed: boolean;
          readonly framesDrained: boolean;
        },
        own?: {
          readonly run: DaemonChatTurnRun;
          readonly recorded: ChatTurnRunOutcome | undefined;
          readonly outcome: ChatTurnRunOutcome;
        },
      ): Promise<ChatTurnRunOutcome | undefined> => {
        const { scope, chatId, messageId } = key;
        const heldByAnother = (): boolean => {
          const holder = reserved.get(chatOf(key));
          return holder !== undefined && holder.turnRunId !== turnRunId;
        };
        let expired = false;
        let told: ChatTurnRunOutcome | undefined;
        let attemptEnded = false;
        let pendingQueueIds: readonly string[] | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let writing: Promise<unknown> | undefined;
        const late = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error('Storing the stopped turn timed out.'));
          }, storedEndTimeoutMs);
          timer.unref?.();
        });
        try {
          await Promise.race([
            (writing = getRepository()?.transactWith(
              scope,
              (current, _revision, { turnLaunchAttempts: attempts }) => {
                pendingQueueIds = undefined;
                const held = heldByAnother();
                if (expired || (held && !combinedFailed)) return [];
                if (
                  combinedFailed &&
                  reserved.get(chatOf(key))?.turnRunId !== turnRunId
                ) {
                  const latest = attempts?.forMessage(chatId, messageId);
                  if (
                    ownership.closed?.() ||
                    latest?.state !== 'ended' ||
                    latest.claim?.turnRunId !== turnRunId ||
                    latest.admissionGeneration !== key.admissionGeneration
                  )
                    return [];
                }
                const ending = attempts?.forRun(chatId, turnRunId);
                if (attempts && ending && laterRunOf(attempts, ending))
                  return [];
                let outcome: ChatTurnRunOutcome = 'cancelled';
                let marker: ReturnType<typeof turnRunMutations> = [];
                let state = current;
                let rowsLost = false;
                attemptEnded = false;
                if (own) {
                  const record = attempts?.find(own.run.attemptRef);
                  if (
                    record &&
                    (record.claim?.turnRunId !== turnRunId ||
                      record.admissionGeneration !== key.admissionGeneration)
                  )
                    return [];
                  const recorded =
                    (record?.state === 'ended' && record.outcome) ||
                    own.recorded;
                  if (
                    !recorded &&
                    record?.stopRequestId === undefined &&
                    (ownership.closed?.() ||
                      markedByQuit(
                        current.tabsFile.tabs.find(({ id }) => id === chatId),
                        messageId,
                        record,
                      ))
                  )
                    return [];
                  const settled =
                    attempts &&
                    endUnsavedRun(current, attempts, own.run, own.outcome);
                  const after = attempts?.find(own.run.attemptRef);
                  if (attempts && settled && after?.state === 'ended') {
                    attemptEnded = true;
                    marker = turnRunMutations(current, attempts, after, now());
                    state = withSavedEnd(current, attempts, after, now());
                  }
                  const completed = turnCompleted(current, chatId, messageId);
                  outcome = completed
                    ? 'completed'
                    : settled || recorded || own.outcome;
                  rowsLost =
                    own.run.transcriptIncomplete === true ||
                    after?.transcriptIncomplete === true;
                  told =
                    outcome === 'completed' && rowsLost && !completed
                      ? 'failed'
                      : outcome;
                }
                const settled = settleWorkerTurnEnd(
                  state,
                  chatId,
                  messageId,
                  framesDrained ? attempts : undefined,
                  now(),
                  offersServed ?? MAIN_HOSTED_OFFERS_SERVED,
                );
                if (settled.runtime) {
                  const before =
                    state.runtimeByChatId[chatId]?.queuedMessageIds.length ?? 0;
                  const ids = settled.runtime.queuedMessageIds;
                  pendingQueueIds = ids.slice(0, ids.length - before);
                }
                return [
                  ...marker,
                  ...settledInputMutations(
                    chatId,
                    settled,
                    held
                      ? []
                      : endStoredTurn(
                          settled.state,
                          chatId,
                          messageId,
                          outcome,
                          now(),
                          turnRunId,
                          { rowsLost },
                        ),
                  ),
                ];
              },
              { source: 'provider', chatIds: [chatId], fullTranscript: true },
            )),
            late,
          ]);
          if (pendingQueueIds && !ownership.closed?.()) {
            pendingQueueIds = undefined;
            await Promise.race([wakeQueue?.({ scope, chatId }, true), late]);
          }
          if (own && told && attemptEnded)
            void settleRun?.({ ...own.run, endSaved: true }, told).catch(
              (error: unknown) =>
                reportFrameError(error, 'chat-turn-stop:stored-end'),
            );
        } catch (error) {
          told = undefined;
          reportStoredEnd(error);
          if (combinedFailed) {
            const repair = (): void =>
              repairLater(key, turnRunId, pendingQueueIds);
            if (expired)
              void writing?.then(repair, (late: unknown) => {
                reportStoredEnd(late);
                repair();
              });
            else repair();
          }
        } finally {
          clearTimeout(timer);
        }
        return told;
      };
      const unmarkAtQuit = async (
        claimed: Parameters<typeof restoreUnspentClaim>[1],
        tracked: TrackedRun,
      ): Promise<void> => {
        if (!tracked.markedConsuming || tracked.spent) return;
        tracked.markedConsuming = false;
        await restoreUnspentClaim(
          getRepository(),
          claimed,
          tracked.row,
          tracked,
        ).catch((error: unknown) =>
          reportFrameError(error, 'chat-turn-handoff:unspent'),
        );
      };
      const settledInTime = async (
        settling: Promise<void>,
      ): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), storedEndTimeoutMs);
          timer.unref?.();
        });
        try {
          const inTime = await Promise.race([settling.then(() => true), late]);
          if (!inTime)
            reportStoredEnd(new Error('Storing the stopped turn timed out.'));
          return inTime;
        } finally {
          clearTimeout(timer);
        }
      };
      const start = async (
        {
          key,
          queueEntryId,
          checksQueuedRules,
          denyRules,
          attemptRef,
          turnRunId,
          requiredAccountProxyConnectionId,
          intent,
          liveShareQuote,
          desktop,
          admittedRevision,
          readmitted,
          hiddenContext,
          hiddenContextKind,
          agentSend,
          outsideAgent,
          pendingInstructions,
          retryReady,
          retryWanted,
          trackSettings,
          retrySettings,
          continuesSession,
          manualResume,
          retry,
          automatic,
          automationRun,
          automationGrants,
          quick,
          sentOwner,
          onRetryEnd,
          onRetryResult,
          onAcceptedIntent,
          stopRequested,
          scoped,
          delegateSent,
          onWorkerRun,
        }: Parameters<DaemonChatTurnHandoff>[0],
        tracked: TrackedRun,
      ): Promise<Awaited<ReturnType<DaemonChatTurnHandoff>>> => {
        const worker = options.worker();
        const repository = getRepository();
        if (!worker || !repository) return 'harness_unavailable';
        const scope = { ...key.scope, chatId: key.chatId };
        if (!(await ownership.known(scope))) return 'harness_unavailable';
        const holder = gate.blocker(key);
        if (
          (holder && holder.turnId !== turnRunId) ||
          reserved.get(chatOf(key))?.taken
        )
          return 'foreground_held';
        if (!(trackRun?.(tracked.run) ?? true))
          return queueEntryId ? tracked.withdrawn() : 'harness_unavailable';
        if (queueEntryId) {
          let claimed = false;
          await repository.transactWith(
            key.scope,
            (current, _revision, transaction) => {
              if (tracked.expired) return [];
              const record = transaction.turnLaunchAttempts?.find(attemptRef);
              if (
                record?.state !== 'claimed' ||
                record.stopRequestId !== undefined ||
                record.claim?.turnRunId !== turnRunId ||
                record.claim.consuming !== false ||
                transaction.turnLaunchAttempts?.forMessage(
                  key.chatId,
                  key.messageId,
                ) !== record ||
                record.queueEntryId !== queueEntryId ||
                record.admissionGeneration !== key.admissionGeneration ||
                record.chatId !== key.chatId ||
                record.messageId !== key.messageId
              )
                return [];
              claimed = true;
              tracked.row = current.runtimeByChatId[
                key.chatId
              ]?.queuedMessages?.find(({ id }) => id === queueEntryId);
              if (tracked.row)
                transaction.turnLaunchAttempts?.put({
                  ...record,
                  takenRow: { ...tracked.row },
                });
              const tab = current.tabsFile.tabs.find(
                ({ id }) => id === key.chatId,
              );
              return queuedPromptMutations(
                current,
                key.scope,
                record,
                'launch',
                tab &&
                  tracked.row &&
                  (isCoworkRoot(key.scope.projectId, intent.cwdRootId) ||
                    (limitsProjectTurns(key.scope.projectId) &&
                      savesItsSender(tracked.row.request)))
                  ? coworkMessageRecord(tab, tracked.row.request)
                  : undefined,
              );
            },
            {
              source: 'renderer-command',
              chatIds: [key.chatId],
              messageAnchor: { messageId: key.messageId },
              queuedInputOriginsFor: key.chatId,
            },
          );
          if (!claimed) return 'harness_unavailable';
        }
        const startEnded = AbortSignal.any([
          tracked.withdrawal.signal,
          ...(stopRequested ? [stopRequested] : []),
          ...(desktop ? [desktop.signal] : []),
        ]);
        await options.codexForkSettled?.(
          { ...key.scope, chatId: key.chatId },
          startEnded,
        );
        if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
        if (stopRequested?.aborted) return 'stop_requested';
        let revisionAtBuild: number | null = null;
        let built = await buildDaemonTurnRunParams(
          {
            key,
            turnRunId,
            ...pinnedConnectionOf({ requiredAccountProxyConnectionId }),
            intent,
            liveShareQuote,
            hiddenContext,
            ...(hiddenContextKind !== undefined && { hiddenContextKind }),
            ...(agentSend && { agentSend }),
            ...(outsideAgent && { outsideAgent }),
            ...(automationGrants && { automationGrants }),
            pendingInstructions,
            ...(intent.activePlan && {
              activePlanInstruction: options.activePlanInstruction,
              signal: startEnded,
            }),
            ...(checksQueuedRules && { checksQueuedRules }),
            ...(denyRules && { denyRules }),
            voiceOnly: options.voiceOnly === true,
            ...(options.approvalDefault && {
              approvalDefault: options.approvalDefault,
            }),
            ...(options.claudeSetup && { setup: options.claudeSetup }),
            ...(options.workflowFiles && {
              workflowFiles: options.workflowFiles,
            }),
            ...(options.turnAgents && { turnAgents: options.turnAgents }),
            ...(options.readRules && { readRules: options.readRules }),
            ...(options.readPreferences && {
              readPreferences: options.readPreferences,
            }),
            ...(scoped && { scoped }),
            ...(retrySettings && { retrySettings }),
            ...(continuesSession && { continuesSession }),
            ...(retry && { retry }),
            ...(automatic && { automatic }),
            ...(quick && { quick }),
            ...(manualResume && { manualResume }),
            ...(admittedRevision !== undefined && { admittedRevision }),
            ...(readmitted && { readmitted }),
            ...(delegateSent && { delegateSent }),
          },
          repository,
          {
            revision: (scope) => authority.revision(scope),
            checkedAt: (revision) => {
              revisionAtBuild = revision;
            },
            revisionKey: (scope) => authority.revisionKey(scope),
            ...(authority.parentDelegation && {
              parentDelegation: authority.parentDelegation,
            }),
          },
          undefined,
          options.fileRoots,
        );
        tracked.memory = built.ok ? built.memory : undefined;
        if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
        if (!built.ok && built.refusal === 'fork_history')
          return { unsent: CLAUDE_FORK_HISTORY_UNAVAILABLE };
        if (!built.ok && built.refusal === 'bot_context')
          return { unsent: built.unsent ?? BOT_CONTEXT_UNREAD };
        if (!built.ok && built.refusal === 'agent' && built.unsent)
          return { unsent: built.unsent };
        if (!built.ok && built.refusal === 'session_unsaved')
          return { unsent: CLAUDE_SESSION_UNSAVED };
        if (!built.ok && built.refusal === 'owed_history')
          return { unsent: OWED_HISTORY_UNREAD };
        if (
          desktop &&
          built.ok &&
          (built.params.providerId !== desktop.params.providerId ||
            (desktop.params.model !== null &&
              built.params.model !== desktop.params.model) ||
            desktop.signal.aborted)
        )
          return 'harness_unavailable';
        const limited: WholeTurnAnswer = built.ok
          ? await checkWholeTurn(
              options.wholeTurnLimit,
              built.params,
              scoped === true,
              startEnded,
              (error) => reportFrameError(error, 'chat-turn:whole-turn-limit'),
            )
          : { kind: 'not_limited' };
        if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
        if (stopRequested?.aborted) return 'stop_requested';
        if (desktop?.signal.aborted) return 'harness_unavailable';
        if (limited.kind === 'refused') return { unsent: limited.refusal };
        if (limited.kind === 'unchecked')
          return tracked.run.withdraw?.() === true
            ? tracked.withdrawn(false, 'desktop_app')
            : { unsent: TURN_LIMIT_UNCHECKED };
        const asTyped =
          built.ok &&
          built.startedByOther === true &&
          (await options.outsideAgents?.runsAsTyped(
            built.params.scope,
            key.messageId,
          )) === true;
        const resumedByPerson =
          automationRun === true &&
          manualResume === true &&
          (await isSavedAsResume(repository, key, attemptRef));
        if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
        if (stopRequested?.aborted) return 'stop_requested';
        const withheld =
          (built.ok && built.withoutSecrets === true && !asTyped) ||
          (automationRun === true && !resumedByPerson);
        const onLocalModel = built.ok && isOllamaTurn(built.params);
        const withoutSecrets = withheld || onLocalModel;
        const startedByOther =
          automationRun === true ||
          (built.ok && built.startedByOther === true && !asTyped);
        if (
          built.ok &&
          built.params.providerId === 'claude' &&
          !desktop &&
          !scoped &&
          !retry &&
          queueEntryId === undefined &&
          !isBotProjectId(key.scope.projectId)
        ) {
          const sessions = daemonClaudeKeptSessions();
          const chat = { ...key.scope, chatId: key.chatId };
          const isOthers =
            workHoldsAllowedServers(sessions, chat) &&
            (startedByOther ||
              (!asTyped &&
                (await createDaemonTurnStartedByReader(getRepository)(
                  built.params.scope,
                  key.messageId,
                )) === 'other'));
          if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
          if (stopRequested?.aborted) return 'stop_requested';
          if (
            (isOthers && workHoldsAllowedServers(sessions, chat)) ||
            workHasOtherSecretAccess(sessions, chat, !withoutSecrets)
          )
            return 'foreground_held';
        }
        if (built.ok && !desktop) {
          const keptChat = { ...key.scope, chatId: key.chatId };
          const kept = daemonClaudeKeptSessions();
          const live =
            kept.takeLiveRun(keptChat, key.messageId, attemptRef) &&
            built.params.providerId === 'claude' &&
            kept.hasLiveWork(keptChat)
              ? kept.liveSettings(keptChat)
              : undefined;
          const launch = built.params.launch;
          const losesPlan =
            launch?.mode.planMode === true && live?.planMode === false;
          const losesTools =
            launch !== undefined &&
            !launch.capabilities.deferredToolsAllowed &&
            live?.deferredToolsAllowed === true;
          const resumes = manualResume === true || built.autoResume === true;
          if (losesTools && !resumes)
            return queueEntryId ? tracked.withdrawn() : 'foreground_held';
          const sentByApp =
            automationRun === true ||
            automatic === true ||
            built.startedByOther === true;
          const looser =
            live !== undefined &&
            !!launch &&
            ((sentByApp && losesPlan) ||
              (resumes && (losesPlan || losesTools)) ||
              (losesPlan &&
                launch.approval.mode === 'full-access' &&
                isOllamaTurn(built.params)));
          if (live && launch && !looser) {
            built = {
              ...built,
              params: {
                ...built.params,
                launch: {
                  ...launch,
                  model: {
                    ...launch.model,
                    thinkingLevel:
                      live.thinkingLevel as typeof launch.model.thinkingLevel,
                  },
                  mode: { ...launch.mode, planMode: live.planMode },
                  capabilities: {
                    ...launch.capabilities,
                    deferredToolsAllowed: live.deferredToolsAllowed,
                  },
                },
              },
            };
            kept.markLiveRun(turnRunId);
          }
        }
        if (!built.ok || !authority.admit(built.params)) {
          if (queueEntryId) {
            if (!built.ok && built.refusal === 'terminal_open')
              return tracked.withdrawn(false, 'terminal_view');
            const stale = built.ok || built.refusal === 'approval_stale';
            const current = built.ok
              ? authority.revision(built.params.scope)
              : revisionAtBuild;
            if (
              stale &&
              typeof admittedRevision === 'number' &&
              current !== null &&
              current !== admittedRevision
            )
              return tracked.withdrawn(true);
            if (!built.ok && built.refusal === 'host_state_unwired')
              return {
                unsent:
                  "Couldn't apply this chat's saved approval rules to the queued message. Send it again when the chat is free.",
              };
            if (
              stale &&
              authority.revision({
                workspaceId: scope.projectId,
                worktreeId: scope.worktreeId,
                chatId: scope.chatId,
              }) === null
            )
              return tracked.withdrawn();
          }
          return 'harness_unavailable';
        }
        const approval = built.params.launch?.approval;
        const admissionId = approval?.admissionId ?? '';
        const policyRevision = approval?.policyRevision ?? Number.NaN;
        leases.set(turnRunId, {
          cwdRootId: intent.cwdRootId,
          admissionId,
          policyRevision,
        });
        const approvalMoved = (): boolean =>
          !authority.isAdmitted(
            admissionId,
            { turnRunId, scope: built.params.scope },
            policyRevision,
          );
        const signal = desktop?.signal ?? tracked.withdrawal.signal;
        const { scope: turnScope, turnId, eventNamespace } = built.params;
        const attached = getTurns?.()?.attach(
          turnRunId,
          (params) =>
            worker.turns?.steer
              ? worker.turns.steer(params, signal)
              : Promise.reject(steeringUnavailableError()),
          desktop
            ? undefined
            : {
                ref: {
                  turnRunId,
                  operationId: attemptRef,
                  scope: turnScope,
                  turnId,
                  eventNamespace,
                },
                answer: (control): Promise<unknown> =>
                  worker.turns?.control
                    ? worker.turns.control({ turnRunId, control }, signal)
                    : Promise.reject(turnRunNotFoundError()),
              },
        );
        const letIdle = options.keepAlive?.(CHAT_REPLY_HOLD);
        const launch = built.params.launch;
        const account =
          built.params.providerId === 'claude'
            ? daemonClaudeAccountNow()
            : undefined;
        const forgetSettings =
          launch && launch.mode.planMode !== null
            ? trackSettings?.({
                planMode: launch.mode.planMode,
                deferredToolsAllowed:
                  launch.capabilities.deferredToolsAllowed === true,
                ...(account !== undefined && { account }),
                ...((built.params.providerId === 'claude' ||
                  built.params.providerId === 'codex') && {
                  agent: built.params.providerId,
                }),
              })
            : undefined;
        let released = false;
        const end = (): void => {
          if (released) return;
          released = true;
          forgetSettings?.();
          attached?.detach();
          release(turnRunId);
          if (!tracked.withdrawal.signal.aborted) tracked.settle();
          letIdle?.();
        };
        const claude: ClaudeTurnRun | undefined =
          built.params.providerId === 'claude'
            ? {
                chatId: key.chatId,
                attemptRef,
                turnRunId,
                stored: built.storedSession,
                ...(built.delivers && { delivers: built.delivers }),
                ...(built.startedWith !== undefined && {
                  startedWith: built.startedWith,
                }),
                ...(built.seeded && { seeded: true as const }),
              }
            : undefined;
        const { providerId } = built.params;
        const seededSession: SeededSessionRun | undefined =
          built.seeded && isSeededSessionProvider(providerId)
            ? {
                provider: providerId,
                chatId: key.chatId,
                attemptRef,
                turnRunId,
              }
            : undefined;
        const desktopSaver =
          desktop &&
          (claude
            ? createClaudeSessionSaver(claude)
            : seededSession && createSeededSessionSaver(seededSession));
        const saveDesktopSession = async (
          event: Parameters<ClaudeSessionSaver['names']>[0],
        ): Promise<void> => {
          if (!desktopSaver) return;
          if (!desktopSaver.names(event) && event.kind !== 'terminal') return;
          try {
            await desktopSaver.save((build) =>
              repository.transactWith(
                key.scope,
                (current, _revision, tx) =>
                  build(current, tx.turnLaunchAttempts),
                { source: 'provider', chatIds: [key.chatId] },
              ),
            );
          } catch (error) {
            reportFrameError(error, 'chat-turn-frames:session');
          }
        };
        const written: DaemonChatTurnWrittenRun | undefined = desktop
          ? undefined
          : frames.open({
              scope: key.scope,
              chatId: key.chatId,
              messageId: key.messageId,
              queued: queueEntryId !== undefined,
              turnRunId,
              ...(queueEntryId && {
                queuedAttempt: {
                  attemptRef,
                  admissionGeneration: key.admissionGeneration,
                },
              }),
              providerId: built.params.providerId,
              ...(isOllamaTurn(built.params) && {
                storedProvider: 'ollama' as const,
              }),
              given: built.given,
              ...(claude && { claude }),
              ...(seededSession && { seededSession }),
            });
        const audited =
          written && options.audit
            ? options.audit.record(written, {
                key: {
                  ...key.scope,
                  chatId: key.chatId,
                  messageId: key.messageId,
                },
                attemptRef,
                turnRunId,
                params: built.params,
                retry: retry === true || automatic === true,
                onWaiting: (waiting) => {
                  const live = ownership.state?.(scope);
                  if (
                    live?.phase !== 'foreground' ||
                    live.current?.id !== turnRunId
                  )
                    return;
                  ownership.publish(scope, {
                    ...live,
                    current: {
                      ...live.current,
                      pauses: waiting
                        ? [
                            {
                              ownerKind: 'approval',
                              ownerId: `daemon-wait:${turnRunId}`,
                              startedAtMs: now(),
                            },
                          ]
                        : [],
                    },
                  });
                },
              })
            : undefined;
        const run = audited ?? written;
        const follow = desktop
          ? options.audit?.follow(built.params.providerId)
          : undefined;
        const signIns =
          written &&
          options.toolSignIns?.follow({
            key,
            attemptRef,
            turnRunId,
            provider: built.params.providerId,
            write: (failure) =>
              runWorkflowScopeHostWork([key.scope], () =>
                written.authFailure(failure),
              ),
          });
        const diff =
          run &&
          options.turnDiffs?.open({
            scope: key.scope,
            chatId: key.chatId,
            messageId: key.messageId,
            ranBefore: await messageRanBefore(repository, key, attemptRef),
          });
        let answered = false;
        let answer = (): void => undefined;
        const decided = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const decide = (): void => {
          answered = true;
          answer();
        };
        const forgetScoped =
          scoped &&
          noteDaemonScopedRun(turnRunId, async () =>
            holdsOnlyScopedMessages(
              await repository.getState(key.scope, {
                chatIds: [key.chatId],
                messageAnchor: { messageId: key.messageId },
              }),
              key.chatId,
              key.messageId,
            ),
          );
        const followsAppTurn =
          isBotProjectId(key.scope.projectId) &&
          (await appRanTurnBefore(repository, key, attemptRef).catch(
            () => true,
          ));
        const fromDevice =
          (built.params.providerId === 'codex' ||
            built.params.providerId === 'copilot') &&
          (await isTurnFromDevice(
            repository,
            key.scope,
            key.chatId,
            key.messageId,
          ).catch(() => true));
        const forgetPrompt = noteDaemonTurnPrompt(turnRunId, {
          given: built.given,
          carriesHistory: built.carriesHistory === true,
          startedByOther,
          ...(withoutSecrets && { withoutSecrets: true as const }),
          ...(onLocalModel && !withheld && { onLocalModel: true as const }),
          ...(fromDevice && { fromDevice: true as const }),
          ...(retry &&
            built.params.providerId === 'codex' &&
            retrySettings?.ranWithoutAsking !== true && {
              asksFirst: true as const,
            }),
          ...(limited.kind === 'requests_checked' &&
            built.withoutSecrets === true && {
              requestsCheckedByApp: true as const,
            }),
          followsAppTurn,
        });
        const planTurn = desktop
          ? undefined
          : options.beginPlanTurn?.(turnRunId, key.scope);
        const endPlanTurn = (): void => planTurn?.end();
        let binding;
        try {
          const bound = worker.bindTurn(
            built.params,
            { attemptRef, generation: key.admissionGeneration },
            signal,
            async (event) => {
              runWorkflowScopeHostWork([key.scope], () => run?.frame(event));
              signIns?.(event);
              follow?.(event);
              await attached?.sink(event);
              await saveDesktopSession(event);
              await desktop?.sink({
                ...event,
                turnRunId: desktop.params.turnRunId,
              });
            },
          );
          binding = await Promise.race([bound, tracked.withdrew]);
          if (!binding) {
            void bound.then(
              (late) => {
                late.result.catch(() => undefined);
                late.revoke();
              },
              () => undefined,
            );
            throw new Error('The run was withdrawn.');
          }
        } catch (error) {
          endPlanTurn();
          forgetScoped?.();
          forgetPrompt();
          diff?.cancel();
          const moved =
            !!queueEntryId &&
            !tracked.withdrawal.signal.aborted &&
            approvalMoved();
          const unread =
            !!queueEntryId &&
            !tracked.withdrawal.signal.aborted &&
            !stopRequested?.aborted &&
            error instanceof TurnVariablesUnreadableError &&
            isWorkflowAssistantProject(key.scope.projectId);
          const waitForWork = takeRefusedForWork(turnRunId);
          const waits =
            waitForWork !== undefined &&
            automationRun === true &&
            !retry &&
            !desktop &&
            !scoped &&
            !isBotProjectId(key.scope.projectId) &&
            (!!queueEntryId || manualResume !== true);
          if (waits && queueEntryId) waitForWork();
          if (moved || unread || (waits && queueEntryId))
            tracked.run.withdraw?.();
          run?.refuse();
          end();
          if (tracked.withdrawal.signal.aborted)
            return tracked.withdrawn(
              moved,
              unread ? 'settings_variables' : undefined,
            );
          if (stopRequested?.aborted) return 'stop_requested';
          if (waits) return { waitForWork };
          const unsent = unsentTextOf(error);
          if (unsent === undefined) return 'harness_unavailable';
          return error instanceof AgentTurnUnpreparedError &&
            error.fault === 'service_cannot_load'
            ? { unsent, serviceCannotLoad: true }
            : { unsent };
        }
        void binding.result.then(endPlanTurn, endPlanTurn);
        const turnRun: DaemonChatTurnRun = {
          scope: key.scope,
          chatId: key.chatId,
          attemptRef,
          admissionGeneration: key.admissionGeneration,
          turnRunId,
          get sessionUnsaved(): { readonly over: string | null } | undefined {
            return desktopSaver?.unsaved();
          },
        };
        desktop?.bound(turnRun, binding);
        const checkDefault = async (): Promise<
          'holds' | 'lowered' | 'unavailable'
        > => {
          const mode = built.params.launch?.approval.mode;
          if (!built.defaultBound || mode === undefined || mode === 'ask')
            return 'holds';
          try {
            const current = await Promise.race([
              options.approvalDefault?.(built.params.scope),
              tracked.withdrew,
            ]);
            if (tracked.withdrawal.signal.aborted) return 'holds';
            if (!WORKER_AGENT_APPROVAL_MODES.some((known) => known === current))
              return 'unavailable';
            return launchApprovalMode(mode, current) === mode
              ? 'holds'
              : 'lowered';
          } catch {
            return 'unavailable';
          }
        };
        void binding.result.catch(() => undefined);
        const { ownerLost, appDisconnected } = binding;
        let accepted = false;
        let ended = false;
        let unknown = false;
        let stopped = false;
        let unrecorded = false;
        let settledRun: DaemonChatTurnRun | undefined;
        let stoppedAt = 0;
        let deciding = false;
        if (diff) {
          const giveUp = (): void => diff.cancel();
          const enders = [stopRequested, tracked.withdrawal.signal];
          for (const ender of enders) {
            ender?.addEventListener('abort', giveUp, { once: true });
            if (ender?.aborted) giveUp();
          }
          await diff.started;
          for (const ender of enders)
            ender?.removeEventListener('abort', giveUp);
        }
        const quitting = (): boolean => ownership.closed?.() === true;
        const stillReady = async (markedConsuming = false): Promise<boolean> =>
          !tracked.withdrawal.signal.aborted &&
          !quitting() &&
          (!retryReady ||
            (await Promise.race([
              retryReady(markedConsuming).catch(() => false),
              tracked.withdrew,
            ])) === true);
        const ready =
          (await stillReady()) && (!queueEntryId || !approvalMoved());
        const checked =
          !queueEntryId && ready && !tracked.withdrawal.signal.aborted
            ? await checkDefault()
            : 'holds';
        const blocked = checked !== 'holds';
        const moved = approvalMoved();
        if (queueEntryId && (!ready || moved || quitting()))
          tracked.run.withdraw?.();
        const withdrawn = tracked.withdrawal.signal.aborted;
        const mine =
          ready && !blocked && !withdrawn
            ? gate.take(key, turnRunId)
            : undefined;
        let outcome: ChatTurnRunOutcome = 'failed';
        let recorded: ChatTurnRunOutcome | undefined;
        let shown: ChatTurnRunOutcome | undefined;
        let unsaved = false;
        let turnSettled = false;
        let endPending = false;
        let unsettled: DaemonChatTurnRun | undefined;
        const leavePending = (
          settling: Promise<void>,
          framesDrained: boolean,
          run: DaemonChatTurnRun,
        ): void => {
          endPending = true;
          unsaved = true;
          void settling.catch((error: unknown) => {
            reportStoredEnd(error);
            if (!unrecorded && !desktop && !ownership.closed?.())
              void endInChat(key, turnRunId, {
                combinedFailed: true,
                framesDrained,
              });
            settleLater(run, outcome);
          });
        };
        const resumed = built.params.launch?.session.providerSessionId;
        const lost: { missingSession?: string } = {};
        let historyUnavailable = false;
        let startFailure: string | undefined;
        let mayStillRun = false;
        let cancelled = false;
        const cutOffText = (): string | undefined =>
          !stopped && appDisconnected?.() === true
            ? new DaemonTurnAppDisconnectedError().message
            : undefined;
        const settled = binding.result.then(
          (result) => {
            const lostOwner =
              !stopped && !desktop && !scoped && ownerLost?.() === true;
            outcome =
              result.status !== 'cancelled'
                ? result.status
                : unrecorded
                  ? 'failed'
                  : lostOwner
                    ? 'interrupted'
                    : 'cancelled';
            cancelled = result.status === 'cancelled';
            if (result.status !== 'failed') return;
            const { reason, message } = result.error;
            mayStillRun = message === AGENT_START_MAY_STILL_RUN;
            if (reason === undefined)
              startFailure = turnStartFailureShown(message);
            historyUnavailable =
              reason === WORKER_AGENT_TURN_HISTORY_UNAVAILABLE;
            if (reason === WORKER_AGENT_TURN_SESSION_MISSING && resumed)
              lost.missingSession = resumed;
          },
          () => undefined,
        );
        void binding.result
          .catch(() => undefined)
          .finally(async () => {
            ended = true;
            forgetScoped?.();
            forgetPrompt();
            const cutOff = worker.stopping?.() === true;
            if (!mayStillRun) endings.add(turnRunId);
            live.delete(turnRunId);
            unconfirmed.delete(turnRunId);
            attached?.detach();
            try {
              onRetryEnd?.();
            } catch (error) {
              reportFrameError(error, 'chat-turn-frames:retry-end');
            }
            let changes: Awaited<ReturnType<DaemonChatTurnDiff['end']>>;
            let letStoreGo: (() => void) | undefined;
            try {
              if (deciding && !answered) await decided;
              if (written && diff) {
                await decided;
                if (accepted && !turnDiffsClosed) {
                  finishing.set(turnRunId, () => diff.cancel());
                  letStoreGo = holdForStore();
                  const byStop =
                    stopped ||
                    outcome === 'cancelled' ||
                    outcome === 'interrupted';
                  const at = performance.now();
                  changes = await diff.end(
                    byStop ? at - (stopped ? stoppedAt : at) : undefined,
                  );
                }
              }
              if (run) {
                if (!answered) await decided;
                const draining = run.drain(
                  lost.missingSession === undefined ? outcome : undefined,
                  stopped && !desktop,
                );
                if (draining) await draining;
                const sessionUnsaved = written?.sessionUnsaved();
                if (accepted && settleRun && !cutOff) {
                  const ending: DaemonChatTurnRun = (settledRun = {
                    scope: key.scope,
                    chatId: key.chatId,
                    attemptRef,
                    admissionGeneration: key.admissionGeneration,
                    turnRunId,
                    framesDrained: true,
                    ...(stopped && !desktop && { stopped: true }),
                    onRecorded: (saved, chatEnd, turnEnded) => {
                      recorded = saved;
                      shown = chatEnd;
                      turnSettled ||= turnEnded;
                    },
                    ...(run.incomplete() && { transcriptIncomplete: true }),
                    ...(sessionUnsaved && { sessionUnsaved }),
                    ...lost,
                  });
                  unsettled = ending;
                  const settling = settleWithRetries(() =>
                    settleRun(ending, outcome),
                  );
                  if (!ending.stopped) await settling;
                  else if (!(await settledInTime(settling)))
                    leavePending(settling, true, ending);
                  unsettled = undefined;
                }
              }
              if (unknown && settleRun && !cutOff) {
                const ending: DaemonChatTurnRun = {
                  scope: key.scope,
                  chatId: key.chatId,
                  attemptRef,
                  admissionGeneration: key.admissionGeneration,
                  turnRunId,
                  unconfirmed: true,
                  ...(mayStillRun && { mayStillRun: true as const }),
                };
                unsettled = ending;
                const settling = settleWithRetries(() =>
                  settleRun(ending, outcome),
                );
                if (!stopped) await settling;
                else if (!(await settledInTime(settling)))
                  leavePending(settling, false, ending);
                unsettled = undefined;
              }
            } catch (error) {
              unsaved = true;
              if (unsettled) settleLater(unsettled, outcome);
              reportFrameError(error, 'chat-turn-frames:settle');
            } finally {
              finishing.delete(turnRunId);
              endings.delete(turnRunId);
              if (
                stopped &&
                !desktop &&
                !endPending &&
                (unrecorded || !turnSettled)
              ) {
                const told = await endInChat(
                  key,
                  turnRunId,
                  {
                    combinedFailed: unsaved && settledRun?.stopped === true,
                    framesDrained: settledRun !== undefined,
                  },
                  unrecorded
                    ? {
                        run: settledRun ?? {
                          scope: key.scope,
                          chatId: key.chatId,
                          attemptRef,
                          admissionGeneration: key.admissionGeneration,
                          turnRunId,
                          ...(run?.incomplete() && {
                            transcriptIncomplete: true as const,
                          }),
                        },
                        recorded,
                        outcome,
                      }
                    : undefined,
                );
                recorded = told ?? recorded;
                shown = told ?? shown;
              }
              if (written && changes)
                void changes
                  .store((stored) => written.turnDiff(stored))
                  .finally(letStoreGo);
              else letStoreGo?.();
              drop(key, mine);
              end();
              if (accepted)
                ownership.publish(
                  scope,
                  { ...IDLE, endedTurnIds: [turnRunId] },
                  {
                    outcome:
                      shown ??
                      recorded ??
                      (!unsaved
                        ? outcome
                        : stopped && !desktop && !unrecorded
                          ? 'cancelled'
                          : 'interrupted'),
                    ...(written?.creditRefused?.() && { creditRefused: true }),
                  },
                );
              else onReleased?.({ scope: key.scope, chatId: key.chatId });
            }
          });
        if (!mine) {
          run?.refuse();
          decide();
          binding.revoke();
          end();
          if (withdrawn) return tracked.withdrawn(moved);
          const holder = gate.blocker(key);
          return holder && !(blocked && holder.turnId === turnRunId)
            ? 'foreground_held'
            : 'harness_unavailable';
        }
        deciding = true;
        const latched = await latchDaemonTurnStart(
          repository,
          { key, attemptRef, turnRunId, retry: retry === true },
          (error) => reportFrameError(error, 'chat-turn-handoff:turn-start'),
        );
        if (latched.kind === 'refused') {
          run?.refuse();
          decide();
          binding.revoke();
          drop(key, mine);
          end();
          return stopRequested?.aborted === true
            ? 'stop_requested'
            : tracked.withdrawal.signal.aborted
              ? tracked.withdrawn()
              : 'harness_unavailable';
        }
        deciding = latched.undo !== undefined;
        const neverStarted = async (): Promise<void> => {
          await latched.undo?.().catch((error: unknown) => {
            reportFrameError(error, 'chat-turn-handoff:turn-start-undo');
          });
        };
        const beforeMark =
          queueEntryId &&
          built.defaultBound &&
          !tracked.withdrawal.signal.aborted &&
          !approvalMoved()
            ? await checkDefault()
            : 'holds';
        const bound = binding;
        let loginRefusal: { readonly error: unknown } | undefined;
        let endCheck = (): void => undefined;
        const stopCame = new Promise<void>((resolve) => {
          endCheck = resolve;
        });
        stopRequested?.addEventListener('abort', endCheck, { once: true });
        if (stopRequested?.aborted) endCheck();
        try {
          if (!tracked.withdrawal.signal.aborted && beforeMark === 'holds')
            await Promise.race([bound.recheck?.(), tracked.withdrew, stopCame]);
        } catch (error) {
          loginRefusal = { error };
        } finally {
          stopRequested?.removeEventListener('abort', endCheck);
        }
        if (loginRefusal) {
          await neverStarted();
          run?.refuse();
          decide();
          bound.revoke();
          drop(key, mine);
          end();
          if (tracked.withdrawal.signal.aborted) return tracked.withdrawn();
          if (stopRequested?.aborted) return 'stop_requested';
          const unsent = claudeLoginAdvice(loginRefusal.error);
          return unsent === undefined ? 'harness_unavailable' : { unsent };
        }
        const takeable =
          !queueEntryId ||
          (beforeMark === 'holds' &&
            (await stillReady()) &&
            !tracked.withdrawal.signal.aborted &&
            !approvalMoved() &&
            (await setClaimConsuming(repository, key, attemptRef, turnRunId, {
              consuming: true,
              handoff: tracked,
              given: built.given,
            }).catch(() => false)));
        if (queueEntryId && takeable) tracked.markedConsuming = true;
        let toolsOff = false;
        let toolsUnread = false;
        if (
          beforeMark === 'holds' &&
          takeable &&
          !desktop &&
          built.autoResume &&
          launch?.capabilities.deferredToolsAllowed &&
          !tracked.withdrawal.signal.aborted
        ) {
          try {
            const { tabsFile } = await repository.getState(key.scope, {
              chatIds: [],
            });
            const tab = tabsFile.tabs.find(({ id }) => id === key.chatId);
            toolsUnread = !tab;
            toolsOff = tab?.deferredToolsAllowed === false;
          } catch (error) {
            reportFrameError(error, 'chat-turn-handoff:resume-tools');
            toolsUnread = true;
          }
        }
        const stillTakeable = takeable && (await stillReady(true));
        const last =
          stillTakeable && !tracked.withdrawal.signal.aborted
            ? await checkDefault()
            : beforeMark;
        const movedSince = approvalMoved();
        const quit = quitting();
        const stopAsked = stopRequested?.aborted === true;
        const unwanted = retryWanted?.() === false;
        if (
          queueEntryId &&
          !stopAsked &&
          last !== 'unavailable' &&
          (!stillTakeable ||
            movedSince ||
            quit ||
            toolsOff ||
            last === 'lowered')
        )
          tracked.run.withdraw?.();
        if (
          stopAsked ||
          tracked.withdrawal.signal.aborted ||
          !stillTakeable ||
          movedSince ||
          quit ||
          unwanted ||
          toolsOff ||
          toolsUnread ||
          last !== 'holds'
        ) {
          if (quit) await unmarkAtQuit({ key, attemptRef, turnRunId }, tracked);
          await neverStarted();
          run?.refuse();
          decide();
          binding.revoke();
          drop(key, mine);
          end();
          if (stopAsked) return 'stop_requested';
          if (tracked.withdrawal.signal.aborted)
            return tracked.withdrawn(movedSince);
          return toolsOff &&
            stillTakeable &&
            last === 'holds' &&
            !movedSince &&
            !quit &&
            !unwanted
            ? { unsent: CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE }
            : 'harness_unavailable';
        }
        tracked.spent = true;
        const lease = leases.get(turnRunId);
        if (lease) lease.spent = true;
        const held = binding;
        const stoppable = {
          chat: chatOf(key),
          revoke: (cause?: 'unrecorded'): unknown => {
            stopped = true;
            unrecorded = cause === 'unrecorded';
            stoppedAt = performance.now();
            attached?.detach();
            return held.revoke();
          },
        };
        if (!ended) live.set(turnRunId, stoppable);
        onWorkerRun?.(tracked.run.settled);
        let consumed: Awaited<
          ReturnType<
            Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>['consume']
          >
        >;
        const holdUnconfirmed = (): void => {
          unknown = true;
          live.delete(turnRunId);
          if (!ended) unconfirmed.set(turnRunId, stoppable);
        };
        const stopStarting = (): void => void held.revoke();
        const stopPressed = (): boolean => stopRequested?.aborted === true;
        stopRequested?.addEventListener('abort', stopStarting, { once: true });
        const shownStarting = showTurnStarting(
          repository,
          key,
          turnRunId,
          now(),
        ).catch((error: unknown) =>
          reportFrameError(error, 'chat-turn-handoff:starting'),
        );
        try {
          consumed = await binding.consume();
        } catch (error) {
          holdUnconfirmed();
          await neverStarted();
          run?.refuse();
          decide();
          throw error;
        } finally {
          stopRequested?.removeEventListener('abort', stopStarting);
          await shownStarting;
        }
        const spent = consumed === 'accepted' || consumed === 'outcome_unknown';
        if (!spent) {
          live.delete(turnRunId);
          await neverStarted();
          drop(key, mine);
          if (stopPressed()) {
            run?.refuse();
            decide();
            end();
            return 'stop_requested';
          }
        }
        if (consumed === 'outcome_unknown') holdUnconfirmed();
        if (consumed === 'accepted') {
          accepted = true;
          if (stopPressed()) stoppable.revoke();
          diff?.accept();
          if (onRetryResult && !(run && settleRun))
            void binding.result.then(
              ({ status }) => onRetryResult(turnRun, status),
              () => onRetryResult(turnRun, 'failed'),
            );
          if (launch) {
            const harness = launch.executionHarness;
            onAcceptedIntent?.({
              ...intent,
              approval: { ...intent.approval, mode: launch.approval.mode },
              ...(built.autoResume &&
                !launch.capabilities.deferredToolsAllowed && {
                  capabilities: { deferredToolsAllowed: false },
                }),
              ...(desktop &&
                harness &&
                intent.defaultRoute?.moved !== true && {
                  harness: { providerType: harness, executionHarness: harness },
                }),
            });
          }
          if (!ended || run)
            ownership.publish(scope, {
              ...IDLE,
              phase: 'foreground',
              current: {
                id: turnRunId,
                origin: 'user',
                userMessageId: key.messageId,
                startedAtMs: now(),
                pauses: [],
              },
            });
          run?.accept();
          void built.movedFolder?.delivered();
          if (!desktop && built.namesBranchFrom !== undefined)
            options.nameBranch?.({
              scope: {
                projectId: key.scope.projectId,
                worktreeId: key.scope.worktreeId,
              },
              chatId: key.chatId,
              text: built.namesBranchFrom,
              executionContext: launch?.executionContext,
              ...(sentOwner && { sentOwner }),
            });
          if (built.memory?.used)
            void discloseUsedMemory(
              repository,
              key,
              built.memory.used,
              now(),
            ).catch((error: unknown) =>
              reportFrameError(error, 'chat-turn-handoff:memory'),
            );
          decide();
          return 'accepted';
        }
        if (consumed === 'outcome_unknown') audited?.unconfirmed();
        run?.refuse();
        decide();
        attached?.detach();
        if (consumed === 'outcome_unknown') return 'outcome_unknown';
        release(turnRunId);
        if (consumed === 'not_accepted')
          return {
            refusalDetails: settled.then(() => {
              end();
              const unsent = cancelled ? cutOffText() : startFailure;
              return {
                historyUnavailable,
                ...lost,
                ...(unsent !== undefined && { unsent }),
              };
            }),
          };
        end();
        if (historyUnavailable) return 'history_unavailable';
        const unsent = cutOffText();
        if (unsent !== undefined && lost.missingSession === undefined)
          return { unsent };
        return lost.missingSession === undefined
          ? 'harness_unavailable'
          : { missingSession: lost.missingSession };
      };
      const bind: DaemonChatTurnHandoff = async (claimed) => {
        if (claimed.queueEntryId && ownership.closed?.())
          return 'harness_unavailable';
        const tracked = trackedRun(claimed);
        const untrack = claimed.queueEntryId
          ? ownership.trackQueued?.(claimed.attemptRef, tracked)
          : undefined;
        let outcome: Awaited<ReturnType<DaemonChatTurnHandoff>> | undefined;
        const releasePreparation = claimed.queueEntryId
          ? options.keepAlive?.(CHAT_PREPARATION_HOLD)
          : undefined;
        try {
          outcome = await start(claimed, tracked).catch((error: unknown) => {
            if (!claimed.queueEntryId || tracked.spent) throw error;
            reportFrameError(error, 'chat-turn-handoff:queued');
            return 'harness_unavailable' as const;
          });
          if (
            claimed.queueEntryId &&
            !tracked.spent &&
            (outcome === 'harness_unavailable' ||
              outcome === 'foreground_held' ||
              (typeof outcome === 'object' && 'unsent' in outcome))
          ) {
            const { signal } = tracked.withdrawal;
            const onlyAnAppCanLoad =
              typeof outcome === 'object' && outcome.serviceCannotLoad === true;
            if (
              !signal.aborted &&
              claimed.retryReady &&
              !(await Promise.race([
                claimed.retryReady(tracked.markedConsuming).catch(() => false),
                tracked.withdrew,
              ]))
            )
              tracked.run.withdraw?.();
            if (signal.aborted) outcome = tracked.withdrawn();
            else if (
              claimed.vouchedHere &&
              outcome !== 'foreground_held' &&
              !(onlyAnAppCanLoad && claimed.standsIn?.() === true) &&
              tracked.run.withdraw?.()
            )
              outcome = {
                ...tracked.withdrawn(),
                waitFor: 'policy_unavailable',
              };
          }
          if (claimed.queueEntryId && !tracked.spent && ownership.closed?.()) {
            outcome = 'harness_unavailable';
            await unmarkAtQuit(claimed, tracked);
          } else if (isWithdrawn(outcome) && tracked.markedConsuming) {
            await restoreUnspentClaim(
              getRepository(),
              claimed,
              tracked.row,
              tracked,
            ).catch((error: unknown) =>
              reportFrameError(error, 'chat-turn-handoff:withdraw'),
            );
          }
          return outcome;
        } finally {
          releasePreparation?.();
          tracked.memory?.settle(
            outcome === 'accepted'
              ? 'delivered'
              : isWithdrawn(outcome) || outcome === 'stop_requested'
                ? 'turn_aborted'
                : 'send_failed',
          );
          if (isWithdrawn(outcome)) {
            if (untrack) void tracked.run.settled.then(untrack);
          } else {
            untrack?.();
            if (!tracked.spent) tracked.settle();
          }
        }
      };
      const handoff: DaemonChatTurnHandoff = async (request) => {
        if (!request.onRetryEnd) return bind(request);
        let finish: (() => void) | undefined = request.onRetryEnd;
        const once = (): void => {
          const notify = finish;
          finish = undefined;
          notify?.();
        };
        let accepted = false;
        try {
          const outcome = await bind({ ...request, onRetryEnd: once });
          accepted = outcome === 'accepted';
          return outcome;
        } finally {
          if (!accepted) once();
        }
      };
      return Object.assign(handoff, {
        framesSaved: (limit: Promise<unknown>) => frames.saved(limit),
      });
    },
  };
}
