import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  TURN_MODEL_POLICY_BLOCKED_MESSAGE,
  type TurnModelPolicyCheck,
} from '@canopy/core-runtime/node/agent/turn-model-policy';
import type { TurnEventSink } from '@canopy/core-runtime/node/agent/turns';
import type { DaemonAgentTurnBinding } from './agent-host-worker';
import type { ChatStateTransactionContext } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  ORGANIZATION_WORK_UNSERVED_MESSAGE,
  UNKNOWN_SEND_OWNER_MESSAGE,
  CORE_CHAT_TURN_LAUNCH_REFUSALS,
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatTurnLaunchIntentSchema,
  DesktopAgentTurnRunParamsSchema,
  type WorkerAgentTurnRunParams,
  type CoreChatTurnCancelAttempt,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchParams,
  type CoreChatTurnLaunchReceipt,
  type CoreChatTurnLaunchRefusal,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import { desktopDispatchMatches } from './chat-turn-dispatch-match';
import type { DaemonTurnModelDefault } from './chat-turn-model-default';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { stableStringify } from '@canopy/protocol/plans';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  resolveLaunchLiveShareQuote,
  type DaemonLiveShareQuotes,
} from './chat-live-share-quotes';
import {
  ChatTurnLaunchAttemptsSaturatedError,
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from './chat-host-ports';

/*
 * The daemon chat turn attempt port (CAN-9909 8-C S31b + D2, step0-d2d5 §3.2
 * as amended by Ruling 09:03 OQ-1/OQ-2). One per chat host; the ONLY path
 * that may start a daemon chat turn. D5a composes it in production only
 * where the ownership rows hand the daemon every agent namespace.
 */

export interface DaemonChatTurnAttemptKey {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly eventNamespace: string;
  readonly admissionGeneration: number;
}

/** The retry's own message, whose first attempt `launchRetry` starts. */
export type DaemonChatRetryAttemptKey = Pick<
  DaemonChatTurnAttemptKey,
  'scope' | 'chatId' | 'messageId'
>;

/** The restrictions actually granted to this private worker run. */
export interface RetrySettings {
  readonly planMode: boolean;
  readonly deferredToolsAllowed: boolean;
}

export interface DaemonChatRetryProof {
  readonly settings?: RetrySettings;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly isLive: () => boolean;
  /** Release only this retry's Stop binding when its worker finishes. */
  readonly onRunEnd?: () => void;
  readonly onRunResult?: (
    run: DaemonChatTurnRun,
    outcome: ChatTurnRunOutcome,
  ) => void;
}

export type DaemonChatTurnLaunchReceipt = CoreChatTurnLaunchReceipt;

export type DaemonChatTurnLaunchResult = CoreChatTurnLaunchResult;

/** What D4-Stop / stopQueued answer: exact, idempotent, attempt-bound. */
export type DaemonChatTurnAttemptStopOutcome =
  | 'stopped'
  | 'already_settled'
  | 'not_found';

/**
 * What a send mints with its prompt (Ruling 09:03 OQ-2): the key, and for a
 * send that queued behind a running turn, its queue entry. `intent` is the
 * launch settings stored on the attempt record so a queue drain needs only
 * the key; absent, a queued launch refuses `not_admitted`.
 */
export interface DaemonChatTurnAttemptMint {
  readonly manualResume?: boolean;
  readonly key: DaemonChatTurnAttemptKey;
  readonly intent?: CoreChatTurnLaunchIntent;
  readonly queueEntryId?: string;
  /**
   * CAN-9909 SO-1: an agent send's hidden sender context and provenance,
   * durable on the attempt with its prompt. A launch refuses such an attempt
   * from this record alone, before any claim, park or hand-off.
   */
  readonly agentSend?: ChatTurnLaunchAttemptRecord['agentSend'];
  /** CAN-9908: main's own send's hidden context, durable on its attempt. */
  readonly hiddenContext?: ChatTurnLaunchAttemptRecord['hiddenContext'];
  /** CAN-10760: from `ownerAtSend`, or the attempt a resume or retry follows. */
  readonly sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'];
}

/** D5c-L: the run of one accepted attempt, exactly. */
export interface DaemonChatTurnRun {
  readonly scope: DaemonChatTurnAttemptKey['scope'];
  readonly chatId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
}

/** What `settleRun` answers: exact, idempotent, attempt-bound. */
export type DaemonChatTurnRunEnd = 'ended' | 'already_settled' | 'not_found';

export interface DesktopTurnDispatch {
  readonly params: WorkerAgentTurnRunParams;
  readonly signal: AbortSignal;
  readonly sink: TurnEventSink;
  bound(run: DaemonChatTurnRun, binding: DaemonAgentTurnBinding): void;
}

export interface DaemonChatTurnAttempts {
  /**
   * CAN-10760, `daemon` custody only: whose work a message sent now is, read
   * before its transaction and minted with it. Undefined when not known.
   */
  readonly ownerAtSend?: (
    workspaceId: string,
  ) => Promise<ChatTurnLaunchAttemptRecord['sentOwner']>;
  /** Local manifest and selection only. An absent revision cannot authorize a steer. */
  steerOwnerRevision?(workspaceId: string): Promise<string | undefined>;
  /** The owner worker uses the same durable claim as the peer launch. */
  launchWorker?(
    dispatch: DesktopTurnDispatch,
  ): Promise<DaemonChatTurnLaunchResult>;
  /** D2: inside the send's own transactWith; durable with the prompt or not at all. */
  mint(
    tx: ChatStateTransactionContext,
    mint: DaemonChatTurnAttemptMint,
  ): DaemonChatTurnLaunchReceipt;
  /** S31b: authenticate → bind cwd → secrets/ambient/auth gates → single-use claim → handoff. */
  launch(
    params: CoreChatTurnLaunchParams,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnLaunchResult>;
  /**
   * OQ-1, internal only (no wire op, no caller id, no grant): a queue drain's
   * launch of an attempt a proven-peer send minted, with the intent stored on
   * its record and `launchRequestId` `queue:<queueEntryId>`. Gates 3-9 of
   * §3.5 run unchanged; only the peer gate is replaced by the minted origin.
   */
  launchQueued(
    key: DaemonChatTurnAttemptKey,
    queueEntryId: string,
  ): Promise<DaemonChatTurnLaunchResult>;
  /**
   * CAN-9908: only a dispatched, failed attempt can vouch for a retry.
   * Recheck its identity and effective settings at each admission boundary.
   */
  launchRetry(
    key: DaemonChatRetryAttemptKey,
    proof: DaemonChatRetryProof,
  ): Promise<DaemonChatTurnLaunchResult>;
  /** Captured synchronously while the worker can still report a failure. */
  retrySettings?(turnRunId: string): RetrySettings | undefined;
  /** Wait for the current handoff transaction, never for a provider result. */
  awaitHandoff(attemptRef: string): Promise<void>;
  /** Cancel only the synthetic send's own still-unclaimed receipt. */
  retireRetry(
    key: DaemonChatRetryAttemptKey,
    receipt: DaemonChatTurnLaunchReceipt,
  ): Promise<void>;
  /** Synchronous admission check, including reservations, live and waking turns. */
  foregroundFree(key: DaemonChatTurnAttemptKey): boolean;
  /**
   * CAN-9909 SO-1: hydrates the chat's turn ownership; false when it is not
   * known, which never certifies the chat free.
   */
  foregroundKnown(key: DaemonChatTurnAttemptKey): Promise<boolean>;
  /** Lookup-only replay; never claims, never executes on a miss. */
  lookup(
    key: DaemonChatTurnAttemptKey,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnLaunchResult | undefined>;
  /** D5c-L: the scope's accepted runs, read from the ledger (no memory index). */
  running(
    scope: DaemonChatTurnAttemptKey['scope'],
  ): Promise<readonly DaemonChatTurnRun[]>;
  /**
   * D5c-L: `accepted` -> `ended`, only for the exact run; a replay answers
   * `ended` again. Any other state is `already_settled`, a mismatch
   * `not_found`. Writes no chat mutation; the spent floor is unchanged.
   */
  settleRun(
    run: DaemonChatTurnRun,
    outcome: ChatTurnRunOutcome,
  ): Promise<DaemonChatTurnRunEnd>;
  /**
   * Cancels a live run at its provider now, by id or, with none, the chat's.
   * Synchronous and in memory; the caller records the end. False when this
   * process holds no such run.
   */
  stopLive(
    chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    turnRunId?: string,
  ): boolean;
  /**
   * D3: park a claimed, unsent attempt behind a waking turn, once: the
   * record moves to `parked` and its queue row commits first in line in ONE
   * transaction. A parked attempt replays `parked`; a Stop or hand-off that
   * won first answers its own disposition and never requeues.
   */
  park(
    key: DaemonChatTurnAttemptKey,
    blockingTurnId: string,
  ): Promise<DaemonChatTurnLaunchResult>;
  /** D4-Stop: exact, idempotent, attempt-bound; proven desktop peer only. */
  stop(
    exact: CoreChatTurnCancelAttempt,
    ctx: CanopyHandlerContext,
  ): Promise<DaemonChatTurnAttemptStopOutcome>;
  /**
   * OQ-1, internal only: a queue cancel's exact stop of a drained attempt.
   * `offerResume` (CAN-10760 R8): the user's own turn Stop, which offers the
   * resume of a run it ended as `stop` does. `stopParked`: also ends an
   * attempt its launch parked behind another turn, with its queue row.
   */
  stopQueued(
    key: DaemonChatTurnAttemptKey,
    stopRequestId: string,
    options?: {
      readonly offerResume?: boolean;
      readonly stopParked?: boolean;
    },
  ): Promise<DaemonChatTurnAttemptStopOutcome>;
  /**
   * CAN-10760 R8: the scopes where this process is launching the message now,
   * from its launch's first check to its settled hand-off, or a run of it
   * whose acceptance is not on the record has not ended. In memory only.
   */
  launchingScopes(
    chatId: string,
    messageId: string,
  ): readonly DaemonChatTurnAttemptKey['scope'][];
  /**
   * CAN-10760 R8: the scopes where Electron main runs the message's turn
   * through this process (`launchWorker`), from its launch to its end.
   */
  desktopScopes(
    chatId: string,
    messageId: string,
  ): readonly DaemonChatTurnAttemptKey['scope'][];
  /** D5a: this process's closed-bucket attempt counts, for chat host health. */
  counts(): DaemonChatTurnAttemptCounts;
}

/**
 * D5a (R4 D5): closed buckets, no IDs, no persistence. `dispatched` counts
 * once per claim winner that reaches the hand-off; never a park, a refusal,
 * a replay, a duplicate or a revalidation. `refused` is keyed by the closed
 * launch refusals, anything else as `other`.
 */
export type DaemonChatTurnAttemptCounts = {
  readonly minted: number;
  readonly claimed: number;
  readonly dispatched: number;
  readonly parked: number;
  readonly stopped: number;
  /** Keyed by `CoreChatTurnLaunchRefusal` or `other`. */
  readonly refused: Readonly<Record<string, number>>;
};

/** The launch instructions this module registers, sorted. */
export const DAEMON_CHAT_TURN_LAUNCH_OPERATIONS = [
  'core.chat.turn.launch',
] as const;

export const DAEMON_CHAT_TURN_LAUNCH_MODULE = 'core.daemon.chat-turn-launch';

const REFUSED_CODE = 'core.chat.turn.launch.refused';

/** A typed refusal: nothing was claimed, written or posted. */
export function chatTurnLaunchRefused(
  reason: CoreChatTurnLaunchRefusal,
  /** Fixed text for the person, where the reason alone doesn't say enough. */
  message?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind:
      reason === 'peer_required'
        ? 'permission_denied'
        : reason === 'receipt_spent' ||
            reason === 'intent_changed' ||
            reason === 'generation_superseded'
          ? 'conflict'
          : 'failed_precondition',
    code: REFUSED_CODE,
    message:
      message ??
      (reason === 'model_policy_blocked'
        ? TURN_MODEL_POLICY_BLOCKED_MESSAGE
        : 'The chat turn launch was refused.'),
    details: {
      reason,
      ...(message === ORGANIZATION_WORK_UNSERVED_MESSAGE && {
        organizationWorkUnserved: true,
      }),
      ...(message === UNKNOWN_SEND_OWNER_MESSAGE && { sendOwnerUnknown: true }),
    },
    retry: { kind: 'never' },
  });
}

export { ORGANIZATION_WORK_UNSERVED_MESSAGE };

/**
 * D4-Stop: an attempt Stop of a run the worker accepted. Stopping it needs
 * the agent host's provider stop port, which the daemon lacks (as the
 * turnId arm's `provider_stop`): never answered as if it stopped.
 */
export function providerStopUnserved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The daemon does not serve this chat turn cancel.',
    details: {
      reason: 'action_unserved',
      requires: 'provider_stop',
      liveRun: 'daemon',
    },
    retry: { kind: 'never' },
  });
}

/** D4-Stop: only the launching desktop's proven peer sends an attempt Stop. */
export function attemptStopPeerRequired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Only the launching desktop may stop a launch attempt.',
    details: { reason: 'peer_required' },
    retry: { kind: 'never' },
  });
}

function uncomposed(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'execution_uncomposed' },
    retry: { kind: 'never' },
  });
}

type FactState = 'absent' | 'present' | 'unknown';
type AttemptRef = DaemonChatTurnAttemptKey & { readonly attemptRef: string };

/**
 * The daemon-trusted facts §3.5 gates 5-7 read, each bound to one attempt
 * and given its launch intent. The daemon composes them from its own reads
 * (`chat-turn-facts.ts`, CAN-9909 G0-1); absent, every launch refuses
 * `secret_guards_unavailable`. Main's or a peer's assertion is never one.
 */
export interface DaemonChatTurnAttemptFacts {
  readonly noSecrets?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly current: FactState;
        readonly allChats: FactState;
        readonly files: FactState;
        readonly ambient: FactState;
      }
    | undefined
  >;
  readonly ambient?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly ambientTurn: 'no' | 'yes' | 'unknown';
      }
    | undefined
  >;
  /** D4-cred: an owner-backed, value-free source proof. */
  readonly credential?: (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ) => Promise<
    | {
        readonly attemptRef: string;
        readonly defaultProfile: boolean;
        readonly equivalentCredentials: boolean;
      }
    | undefined
  >;
}

/** Hands a claimed attempt to the worker; none is composed in this build. */
export type DaemonChatTurnHandoff = (claimed: {
  readonly desktop?: DesktopTurnDispatch;
  readonly manualResume?: boolean;
  /** Bound only until this worker releases its event stream. */
  readonly trackSettings?: (settings: RetrySettings) => () => void;
  readonly retrySettings?: RetrySettings;
  /** A retry can be dismissed while the worker is preparing its binding. */
  readonly retryReady?: () => Promise<boolean>;
  readonly onRetryEnd?: () => void;
  readonly onRetryResult?: DaemonChatRetryProof['onRunResult'];
  /** The worker's effective launch, including a narrower committed mode. */
  readonly onAcceptedIntent?: (intent: CoreChatTurnLaunchIntent) => void;
  readonly key: DaemonChatTurnAttemptKey;
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  /**
   * The approval revision this daemon recorded when it admitted the send:
   * null when it holds none (an attempt minted before a restart), undefined
   * when no revision source is composed and the intent's own revision is
   * checked as before.
   */
  readonly admittedRevision?: number | null;
  /**
   * CAN-10172: the live share message the person attached, read by comment
   * id from this chat's own store and wrapped as attributed, untrusted data
   * (or a notice that it isn't available); null without one. The turn must
   * add it as `live-share-quote` hidden context, never drop it.
   */
  readonly liveShareQuote: string | null;
  /**
   * CAN-9908: main's own send's hidden context, from the attempt record; the
   * turn adds its text ahead of the prompt, as main's turn does.
   */
  readonly hiddenContext: string | null;
}) => Promise<
  | 'accepted'
  | 'accept_failed'
  | 'harness_unavailable'
  | 'outcome_unknown'
  /** Z-AQ6: another run owns the chat's foreground; nothing was spent. */
  | 'foreground_held'
>;

export interface DaemonChatTurnAttemptsOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /**
   * The daemon's own approval revision for a chat, from the tracker its
   * launch check reads. Recorded at mint, after the mint's own transaction
   * marks its approval state changes, so a launch is checked against one
   * source rather than the sender's counters.
   */
  readonly approvalRevision?: (chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => number | null;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly facts?: DaemonChatTurnAttemptFacts;
  readonly modelPolicy?: TurnModelPolicyCheck;
  /**
   * CAN-10760, `daemon` custody only: a queued, relaunched or resumed launch
   * is checked against the workspace's recorded owner. Such a launch is
   * isolated because main would answer from the window's selection, which may
   * have moved since the send. So may the daemon's stored selection, once an
   * app has claimed it: the owner at the send (`workOwnership`) is checked
   * too, and a message without one is refused. Absent (`desktop` custody):
   * the owner is sent as `null`.
   */
  readonly isolatedOwnerFromRecords?: boolean;
  /** With `isolatedOwnerFromRecords`: whose work a workspace's is now. */
  readonly workOwnership?: WorkOwnershipReader;
  readonly steerOwnerRevision?: DaemonChatTurnAttempts['steerOwnerRevision'];
  /**
   * CAN-6995 G2-b: main's lane-aware default (`owner.model.default`) for a
   * launch whose send and stored tab name no model. It is resolved, then
   * policy-checked like a named model, and frozen on the intent before the
   * claim. Absent, or no answer: such a launch refuses
   * `model_policy_unavailable`.
   */
  readonly modelDefault?: DaemonTurnModelDefault;
  readonly handoff?: DaemonChatTurnHandoff;
  /** CAN-10172: the comments an attached live share message is read from. */
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  /**
   * D3 (OQ-4): the waking turn a claimed, unsent attempt must park behind,
   * from the daemon queue's own turn ownership. Absent: nothing parks.
   */
  readonly wakeBlocker?: (
    key: DaemonChatTurnAttemptKey,
  ) => { readonly turnId: string } | undefined;
  /**
   * Z-AQ6: the foreground turn currently holding the chat (a live hand-off
   * reservation or a published turn). Checked inside every rejection
   * transaction so no failed launch overwrites another run's runtime.
   */
  readonly foregroundBlocker?: (
    key: DaemonChatTurnAttemptKey,
  ) => { readonly turnId: string } | undefined;
  /**
   * D3 wiring: hydrates the scope's turn ownership before `wakeBlocker`
   * reads it. False (unknown) never proceeds: a claim settles
   * `harness_unavailable`, a parked row stays parked.
   */
  readonly ownershipKnown?: (key: DaemonChatTurnAttemptKey) => Promise<boolean>;
  /**
   * Read the current canonical admission verdict inside a transaction without
   * starting hydration (covers knowledge, foreground, unacknowledged
   * lifecycle, dispatch owners, and stop owners).
   */
  readonly ownershipAllowsAdmissionNow?: (
    key: DaemonChatTurnAttemptKey,
  ) => boolean;
  /**
   * D3: the queue row a park commits in its own transaction, first in line
   * ahead of later sends. Absent, or no row: the park refuses
   * `execution_uncomposed` and nothing moves (fail closed).
   */
  readonly handBack?: (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    record: ChatTurnLaunchAttemptRecord,
    scope: DaemonChatTurnAttemptKey['scope'],
  ) =>
    | { readonly queueEntryId: string; readonly mutations: ChatMutationList }
    | undefined;
  /**
   * L2-1': a spent run's provider stop by its turnRunId. `held` says
   * whether this process holds the run live, accepted or never confirmed;
   * `revoke` cancels it and runs only after the Stop's end is durable.
   * Absent, an accepted run's Stop refuses `provider_stop` as before.
   */
  readonly providerStop?: {
    held(turnRunId: string): boolean;
    /** Whether the run has not ended yet, stopped or not. Absent: `held`. */
    underWay?(turnRunId: string): boolean;
    revoke(turnRunId: string): void;
    /** Cancels the chat's live run when its id cannot be read. */
    revokeChat?(
      chat: Pick<DaemonChatTurnAttemptKey, 'scope' | 'chatId'>,
    ): boolean;
  };
  /**
   * Runs once an accepted attempt is durable: brings the run to a chat mode
   * committed while it was starting, or stops it. Called outside the
   * attempt's own lock, which its stop takes.
   */
  readonly confirmApproval?: (run: DaemonChatTurnRun) => Promise<void>;
  /**
   * The unaccepted turn end an attempt records, as main does: `failed` for a
   * refused claim (a failed dispatch), `cancelled` for a Stop (D4-Stop).
   */
  readonly endTurn: (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    chatId: string,
    messageId: string,
    outcome: 'failed' | 'cancelled',
    /** Z-AQ6: another run owns the chat, so its runtime is not this end's. */
    foregroundHeld?: boolean,
  ) => ChatMutationList;
  readonly now?: () => number;
}

type ChatMutationList = Parameters<ChatStateV2Repository['transact']>[1];
type LaunchInput = {
  readonly desktop?: DesktopTurnDispatch;
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly launchRequestId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly retry?: DaemonChatRetryProof;
  readonly fromQueue?: boolean;
  readonly precheckedModel?: {
    readonly model: string;
    readonly owner: ChatTurnLaunchAttemptRecord['sentOwner'];
  };
  readonly signal?: AbortSignal;
  readonly markDispatched?: (() => void) | undefined;
};

/**
 * The prompt the attempt launches: the committed user message's text, or a
 * send queued behind a running turn (AQ-6), whose text only its queue row
 * holds. Neither found: the attempt names no prompt in this chat.
 */
async function userText(
  repository: ChatStateV2Repository,
  input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'>,
): Promise<string> {
  const state = await repository.getState(input.scope, {
    chatIds: [input.chatId],
  });
  const message = state.tabsFile.tabs
    .find((tab) => tab.id === input.chatId)
    ?.messages.find(
      (candidate) =>
        candidate.id === input.messageId && candidate.role === 'user',
    );
  if (message) {
    const block = message.blocks.find((candidate) => candidate.type === 'text');
    return block?.type === 'text' ? block.text : '';
  }
  const queued = state.runtimeByChatId[input.chatId]?.queuedMessages?.find(
    ({ request }) => request.userMessageId === input.messageId,
  );
  if (queued) return queued.request.text;
  throw chatTurnLaunchRefused('not_admitted');
}

const SENTINELS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
]);
const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

/**
 * Direct sends defer workspace/nav lookup to main (`undefined`);
 * isolated/sentinel/malformed fail closed (`null`). With `isolatedFromRecords`
 * (CAN-10760) a launch that is only isolated defers too, once its owner at
 * the send is known; an organization's is checked on every launch.
 */
export function resolveLaunchPolicyOwners(
  projectId: string,
  tab: { readonly executionContext?: string } | undefined,
  isolateNav: boolean,
  isolatedFromRecords: boolean,
  sentOwner?: ChatTurnLaunchAttemptRecord['sentOwner'],
): readonly (WorkOwner | null | undefined)[] {
  // A retry of the original direct receipt has no prior generation. It
  // needs the same evidence of ownership at send time as a queue drain.
  if (!tab || SENTINELS.has(projectId) || (isolatedFromRecords && !sentOwner))
    return [null];
  const ctx: unknown = tab.executionContext;
  const tabOwner =
    ctx === undefined
      ? undefined
      : typeof ctx === 'string'
        ? parseWorkspaceContext(ctx)
        : null;
  if (tabOwner === null) return [null];
  const org = tabOwner?.kind === 'organization' ? tabOwner : undefined;
  const sentBy =
    isolatedFromRecords && sentOwner?.kind === 'organization'
      ? [sentOwner]
      : [];
  if (isolateNav) {
    const workspace = isolatedFromRecords ? undefined : null;
    return [...(org ? [org] : []), ...sentBy, workspace];
  }
  if (isBotProjectId(projectId)) return [org ?? { kind: 'personal' }];
  return [...(org ? [org] : []), ...sentBy, undefined];
}

/** The intent's stable digest; the replay key binds it. */
export function chatTurnLaunchIntentDigest(
  intent: CoreChatTurnLaunchIntent,
): string {
  return createHash('sha256').update(stableStringify(intent)).digest('hex');
}

/**
 * CAN-9908: whether an unclaimed attempt's stored intent (its send's, the
 * first press's) is not this launch's; an unreadable one never matches.
 */
function storedIntentMoved(
  intent: Readonly<Record<string, unknown>> | undefined,
  digest: string,
): boolean {
  if (intent === undefined) return false;
  const stored = CoreChatTurnLaunchIntentSchema.safeParse(intent);
  return !stored.success || chatTurnLaunchIntentDigest(stored.data) !== digest;
}

type StoredRuntime = NonNullable<
  Awaited<
    ReturnType<ChatStateV2Repository['getState']>
  >['runtimeByChatId'][string]
>;

/** The chat's runtime without the queue row `entryId`; idle with none left. */
function withoutQueueRow(
  runtime: StoredRuntime,
  entryId: string,
): StoredRuntime {
  const queuedMessageIds = runtime.queuedMessageIds.filter(
    (id) => id !== entryId,
  );
  return {
    ...runtime,
    status:
      runtime.status === 'queued' && queuedMessageIds.length === 0
        ? 'idle'
        : runtime.status,
    queuedMessageIds,
    ...(runtime.queuedMessages && {
      queuedMessages: runtime.queuedMessages.filter(({ id }) => id !== entryId),
    }),
  };
}

export function latestUserMessageId(
  messages: readonly { readonly role: string; readonly id: string }[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1)
    if (messages[index]?.role === 'user') return messages[index]?.id;
  return undefined;
}

// Before mint the failed input must still be last. At claim and handoff
// the newly committed retry must still own that position.
export function retryStillOwnsChat(
  state: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  view: ChatTurnLaunchAttemptsView | undefined,
  chatId: string,
  latestId: string,
  proof: DaemonChatRetryProof,
): boolean {
  const prior = view?.forMessage(chatId, proof.messageId);
  const tab = state.tabsFile.tabs.find((t) => t.id === chatId);
  const runtime = state.runtimeByChatId[chatId];
  return (
    prior?.state === 'ended' &&
    prior.outcome === 'failed' &&
    !prior.agentSend &&
    prior.attemptRef === proof.attemptRef &&
    prior.admissionGeneration === proof.admissionGeneration &&
    prior.claim?.turnRunId === proof.turnRunId &&
    prior.intent !== undefined &&
    !storedIntentMoved(
      prior.intent,
      chatTurnLaunchIntentDigest(proof.intent),
    ) &&
    !!tab &&
    tab.kind !== 'file' &&
    // The worker's transient-retry signal is Claude-only. A tab with no saved
    // provider runs Claude, as the retry that armed it read it.
    (tab.providerType ?? 'claude') === 'claude' &&
    (tab.executionHarness === undefined || tab.executionHarness === 'claude') &&
    !tab.readOnly &&
    // A replayed composer choice cannot override a restriction saved since launch.
    // A legacy send without a mode can only have launched with plan off.
    (!proof.intent.mode || proof.settings !== undefined) &&
    (tab.planMode !== true || proof.settings?.planMode === true) &&
    (tab.deferredToolsAllowed !== false ||
      (proof.settings?.deferredToolsAllowed ??
        proof.intent.capabilities?.deferredToolsAllowed) !== true) &&
    latestUserMessageId(tab.messages) === latestId &&
    !runtime?.turn?.current &&
    !runtime?.activeTurn &&
    !runtime?.queuedMessageIds.length &&
    !runtime?.queuedMessages?.length &&
    (!runtime ||
      (runtime.status !== 'queued' && !LIVE_STATUSES.has(runtime.status))) &&
    proof.isLive()
  );
}

async function readAttempts(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
): Promise<ChatTurnLaunchAttemptsView> {
  return new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  );
}

/** A committed send's launch receipt, for a replayed send. */
export async function readChatTurnLaunchReceipt(
  repository: ChatStateV2Repository,
  scope: LaunchInput['scope'],
  chatId: string,
  messageId: string,
): Promise<DaemonChatTurnLaunchReceipt | undefined> {
  const record = (await readAttempts(repository, scope)).forMessage(
    chatId,
    messageId,
  );
  return (
    record && {
      attemptRef: record.attemptRef,
      admissionGeneration: record.admissionGeneration,
    }
  );
}

/**
 * D5c-L: the run end step, pure over a transaction's ledger view, so a frame
 * commit may also take it inside its own transaction.
 */
export function endChatTurnRun(
  view: ChatTurnLaunchAttemptsView,
  run: DaemonChatTurnRun,
  outcome: ChatTurnRunOutcome,
): DaemonChatTurnRunEnd {
  const record = view.find(run.attemptRef);
  if (
    !record ||
    record.chatId !== run.chatId ||
    record.admissionGeneration !== run.admissionGeneration ||
    record.claim?.turnRunId !== run.turnRunId
  )
    return 'not_found';
  if (record.state === 'ended') return 'ended';
  if (record.state !== 'accepted') return 'already_settled';
  view.put({ ...record, state: 'ended', outcome });
  return 'ended';
}

/**
 * The chat host's turn attempts (§3.2, §3.5). Every gate fails closed and
 * throws before any write, client, worker post or count; only the atomic
 * claim (gate 8) and the settle after it write. A Stop (D4-Stop) and the
 * hand-off after a claim run one at a time per attempt, so a Stop either
 * lands before the hand-off (which then never runs) or sees its outcome.
 * D3: a waking turn seen after the claim, or just before the hand-off,
 * parks the attempt instead; only a g+1 queue drain after it settles runs it.
 */
export function createDaemonChatTurnAttempts(
  options: DaemonChatTurnAttemptsOptions,
): DaemonChatTurnAttempts {
  const facts = options.facts ?? {};
  const inFlight = new Set<string>();
  /** CAN-10760 R8: what `launchingScopes` and `desktopScopes` answer from. */
  type Launching = Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'> & {
    readonly desktop: boolean;
    active: boolean;
    turnRunId?: string;
  };
  const launching = new Set<Launching>();
  const runUnderWay = (turnRunId: string): boolean => {
    const stop = options.providerStop;
    return stop?.underWay?.(turnRunId) ?? stop?.held(turnRunId) ?? false;
  };
  const launchesOf = (chatId: string, messageId: string): Launching[] => {
    for (const entry of launching)
      if (!entry.active && !(entry.turnRunId && runUnderWay(entry.turnRunId)))
        launching.delete(entry);
    return [...launching].filter(
      (entry) => entry.chatId === chatId && entry.messageId === messageId,
    );
  };
  const runSettings = new Map<string, RetrySettings>();
  /**
   * attemptRef -> the approval revision at its admission. Process-local on
   * purpose: an attempt admitted by an earlier daemon has none and is
   * refused as stale, since this tracker restarted from zero. Keep the
   * Resume marker with admission through parking and queue drain rather
   * than inferring it from a caller-selected request id.
   */
  const admissions = new Map<
    string,
    { revision: number | null; manualResume: boolean }
  >();
  const ADMITTED_REVISIONS_MAX = 4096;
  const recordAdmission = (
    attemptRef: string,
    revision: number | null | undefined,
    manualResume = false,
  ): void => {
    if (!manualResume && (revision === null || revision === undefined)) return;
    if (admissions.size >= ADMITTED_REVISIONS_MAX) {
      const oldest = admissions.keys().next().value;
      if (oldest !== undefined) admissions.delete(oldest);
    }
    admissions.set(attemptRef, { revision: revision ?? null, manualResume });
  };
  const admittedRevisionOf = (attemptRef: string): number | null | undefined =>
    options.approvalRevision
      ? (admissions.get(attemptRef)?.revision ?? null)
      : undefined;
  const tally = { minted: 0, claimed: 0, dispatched: 0, parked: 0, stopped: 0 };
  const refused: Record<string, number> = {};
  const countRefused = (reason: unknown): void => {
    const key =
      typeof reason === 'string' &&
      (CORE_CHAT_TURN_LAUNCH_REFUSALS as readonly string[]).includes(reason)
        ? reason
        : 'other';
    refused[key] = (refused[key] ?? 0) + 1;
  };
  /** Counts a launch's typed refusal once, at the public entry. */
  const counted = async (
    launch: Promise<DaemonChatTurnLaunchResult>,
  ): Promise<DaemonChatTurnLaunchResult> => {
    try {
      return await launch;
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === REFUSED_CODE
      )
        countRefused(
          (error.payload.details as { reason?: unknown } | undefined)?.reason,
        );
      throw error;
    }
  };
  const turns = new Map<string, Promise<unknown>>();
  const preflights = new Map<string, Promise<unknown>>();

  /** Runs `run` after every earlier turn of this attempt settles. */
  const exclusive = <T>(
    attemptRef: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const next = (turns.get(attemptRef) ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => undefined);
    turns.set(attemptRef, tail);
    void tail.then(() => {
      if (turns.get(attemptRef) === tail) turns.delete(attemptRef);
    });
    return next;
  };
  const acquirePreflight = async (key: string): Promise<() => void> => {
    const prev = preflights.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => gate);
    preflights.set(key, tail);
    await prev;
    let done = false;
    return (): void => {
      if (done) return;
      done = true;
      release();
      if (preflights.get(key) === tail) preflights.delete(key);
    };
  };
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw uncomposed('The chat host has not started on this daemon.');
    return repository;
  };

  /** Gate 4: one ordinary root of the scope, by its physical identity. */
  const bindCwd = async (
    scope: LaunchInput['scope'],
    cwdRootId: string,
  ): Promise<string> => {
    const roots = options.fileRoots;
    const path = await Promise.resolve(
      roots?.resolveFileRoot(scope, cwdRootId),
    ).catch(() => null);
    if (!roots || !path || !isAbsolute(path))
      throw chatTurnLaunchRefused('cwd_unbound');
    const attachments = await Promise.resolve(
      roots.resolveAttachmentsRoot?.(scope),
    ).catch(() => null);
    const stat = await lstat(path).catch(() => undefined);
    if (
      attachments === path ||
      !stat?.isDirectory() ||
      (await realpath(path).catch(() => undefined)) !== path
    )
      throw chatTurnLaunchRefused('cwd_unbound');
    return `${stat.dev}:${stat.ino}`;
  };

  /**
   * Gates 5-7, in order, each bound to this attempt. CAN-6995 G2-b: they run
   * after the model policy, on the intent it froze, so a launch that fails
   * both is refused for its model (model_policy_blocked or
   * model_policy_unavailable) before secrets, ambient approvals or
   * native_auth.
   */
  const requireFacts = async (
    attempt: AttemptRef,
    intent: CoreChatTurnLaunchIntent,
  ): Promise<void> => {
    const secrets = await facts.noSecrets?.(attempt, intent);
    if (!secrets || secrets.attemptRef !== attempt.attemptRef)
      throw chatTurnLaunchRefused('secret_guards_unavailable');
    const states = [
      secrets.current,
      secrets.allChats,
      secrets.files,
      secrets.ambient,
    ];
    if (states.includes('unknown'))
      throw chatTurnLaunchRefused('secret_guards_unavailable');
    if (states.includes('present'))
      throw chatTurnLaunchRefused('secrets_present');
    // Before any approval-client factory: the launch composes none.
    const ambient = await facts.ambient?.(attempt, intent);
    if (
      ambient?.attemptRef !== attempt.attemptRef ||
      ambient.ambientTurn !== 'no'
    )
      throw chatTurnLaunchRefused('approval_clients_without_ambient_fact');
    const credential = await facts.credential?.(attempt, intent);
    if (
      credential?.attemptRef !== attempt.attemptRef ||
      !credential.defaultProfile ||
      !credential.equivalentCredentials
    )
      throw chatTurnLaunchRefused('native_auth');
  };

  const assertActive = (s?: AbortSignal): void => {
    if (!s?.aborted) return;
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The chat turn launch was cancelled.',
      retry: { kind: 'never' },
    });
  };
  type PolicyOutcome =
    | { ok: true; model: string }
    | {
        ok: false;
        reason: 'model_policy_blocked' | 'model_policy_unavailable';
        message?: string;
      };
  const checkModelPolicy = async (
    repo: ChatStateV2Repository,
    input: Pick<
      LaunchInput,
      'scope' | 'chatId' | 'intent' | 'signal' | 'retry'
    >,
    isolateNav: boolean,
    sentOwner: ChatTurnLaunchAttemptRecord['sentOwner'],
  ): Promise<PolicyOutcome> => {
    assertActive(input.signal);
    const check = options.modelPolicy;
    const state = await repo
      .getState(input.scope, { chatIds: [input.chatId] })
      .catch(() => undefined);
    if (!state) return { ok: false, reason: 'model_policy_unavailable' };
    const found = state.tabsFile.tabs.find((t) => t.id === input.chatId);
    const tab = found && found.kind !== 'file' ? found : undefined;
    // An empty model, sent or stored, names none.
    const named = (value: unknown): unknown =>
      value === '' ? null : (value ?? null);
    // CAN-9908: a retry never falls back to the tab model. Its stored intent
    // carries the checked model (a claim persists it); a null left there (a
    // legacy record) takes the G2-b default below and is policy-checked.
    const raw = input.retry
      ? named(input.intent.model.selectedModelId)
      : (named(input.intent.model.selectedModelId) ??
        named(tab?.model) ??
        null);
    const pid = input.scope.projectId;
    const owners = resolveLaunchPolicyOwners(
      pid,
      tab,
      isolateNav,
      options.isolatedOwnerFromRecords === true,
      sentOwner,
    );
    // Resolve the workspace before asking for a default. A refusal must
    // describe the decision we made, even if the selection changes later.
    const fromRecords = options.isolatedOwnerFromRecords === true;
    const workspace = fromRecords
      ? await options.workOwnership?.(pid).catch(() => undefined)
      : undefined;
    assertActive(input.signal);
    const organization =
      fromRecords &&
      (workspace?.kind === 'organization' ||
        owners.some((owner) => owner?.kind === 'organization'));
    const unavailable: PolicyOutcome = {
      ok: false,
      reason: 'model_policy_unavailable',
      ...(fromRecords && !sentOwner
        ? { message: UNKNOWN_SEND_OWNER_MESSAGE }
        : organization && { message: ORGANIZATION_WORK_UNSERVED_MESSAGE }),
    };
    // A newly selected organization isn't among the recorded owners. Don't
    // let another switch during model resolution turn its work Personal.
    // Named, recorded owners still go through their own policy checks.
    if (
      (fromRecords && (!workspace || workspace.kind === 'unknown')) ||
      (workspace?.kind === 'organization' &&
        sentOwner?.kind !== 'organization') ||
      (organization && raw === null)
    )
      return unavailable;
    // CAN-6995 G2-a, policy parity with Electron main, stricter than main: a
    // stored tab model is checked too. Main checks the stored policy only for
    // a send that names a model
    // (apps/desktop-app/src/main/services/chat-service.ts:3701-3706, `if
    // (request.model && isModelBlockedByStoredPolicy(...))`). A named model
    // (the send's, else the chat's stored one) is checked here, trimmed, and
    // fails closed; so does a malformed one (not a string, or only
    // whitespace).
    // CAN-6995 G2-b: a launch that names no model (neither the send nor the
    // chat's stored tab) runs on main's lane-aware default, as main's own
    // model-less send does (worktree-chat-turn.ts `laneDefault`). It is
    // resolved, then checked exactly like a named model; no owner, no answer,
    // or a blank or malformed default refuses. Never "no model, unchecked".
    let model: string;
    if (raw === null) {
      const provider = tab?.providerType;
      const resolved =
        options.modelDefault && (provider === 'claude' || provider === 'codex')
          ? await options
              .modelDefault({
                workspaceId: pid,
                provider,
                ...(input.signal && { signal: input.signal }),
              })
              .catch(() => null)
          : null;
      assertActive(input.signal);
      model = typeof resolved === 'string' ? resolved.trim() : '';
      if (model === '' || model.length > 256) return unavailable;
    } else {
      model = typeof raw === 'string' ? raw.trim() : '';
      if (model === '') return unavailable;
    }
    if (!check) return unavailable;
    const o = { workspaceId: pid, signal: input.signal };
    assertActive(input.signal);
    const settled = await Promise.allSettled(
      owners.map((w) => check(model, w, o)),
    );
    assertActive(input.signal);
    if (settled.some((r) => r.status === 'fulfilled' && r.value === 'blocked'))
      return { ok: false, reason: 'model_policy_blocked' };
    if (settled.some((r) => r.status !== 'fulfilled' || r.value !== 'allowed'))
      return unavailable;
    return { ok: true, model };
  };
  const disposition = (
    record: ChatTurnLaunchAttemptRecord,
  ): DaemonChatTurnLaunchResult => {
    const claim = record.claim;
    if (!claim) throw chatTurnLaunchRefused('not_admitted');
    const binding = {
      attemptRef: record.attemptRef,
      admissionGeneration: record.admissionGeneration,
      turnRunId: claim.turnRunId,
      durableRevision: record.revision,
    };
    // An ended run was accepted (D5c-L); the wire has no `ended` disposition.
    if (record.state === 'accepted' || record.state === 'ended')
      return { disposition: 'accepted', ...binding };
    if (record.state === 'accept_failed')
      return { disposition: record.state, ...binding };
    if (record.state === 'parked')
      return {
        disposition: 'parked',
        ...binding,
        queueEntryId: record.queueEntryId ?? '',
        blockingTurnId: record.blockingTurnId ?? '',
        queueRevision: record.queueRevision ?? 0,
      };
    if (record.state === 'rejected' || record.state === 'stopped')
      return {
        disposition: record.state,
        ...binding,
        reason: (CORE_CHAT_TURN_LAUNCH_REFUSALS as readonly string[]).includes(
          record.reason ?? '',
        )
          ? (record.reason as CoreChatTurnLaunchRefusal)
          : 'harness_unavailable',
      };
    return {
      disposition: inFlight.has(record.attemptRef)
        ? 'pending'
        : 'outcome_unknown',
      ...binding,
    };
  };

  /**
   * Z-AQ6: whether another run owns the chat's foreground when a failed
   * launch settles, checked inside the rejection transaction over the
   * committed state so no failed launch overwrites the owning run's
   * persisted `status` or `activeTurn`.
   */
  const foregroundOwnedByOther = (
    current: Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    input: Pick<LaunchInput, 'scope' | 'chatId' | 'messageId'>,
    record: ChatTurnLaunchAttemptRecord,
    foregroundHeld?: boolean,
  ): boolean => {
    if (foregroundHeld) return true;
    const runId = record.claim?.turnRunId;
    const key: DaemonChatTurnAttemptKey = {
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      eventNamespace: record.eventNamespace,
      admissionGeneration: record.admissionGeneration,
    };
    const fg = options.foregroundBlocker?.(key);
    if (fg && fg.turnId !== runId) return true;
    const wake = options.wakeBlocker?.(key);
    if (wake && wake.turnId !== runId) return true;
    const rt = current.runtimeByChatId[input.chatId];
    if (rt?.turn?.current && rt.turn.current.id !== runId) return true;
    return rt?.status !== undefined && LIVE_STATUSES.has(rt.status);
  };

  /** One serialized transaction over the record; undefined when it moved. */
  const transition = async (
    repository: ChatStateV2Repository,
    input: Pick<
      LaunchInput,
      'scope' | 'chatId' | 'messageId' | 'attemptRef' | 'retry'
    >,
    next: (
      record: ChatTurnLaunchAttemptRecord,
      view: ChatTurnLaunchAttemptsView,
    ) => Omit<ChatTurnLaunchAttemptRecord, 'revision'> | undefined,
    end?: 'failed' | 'cancelled',
    foregroundHeld?: boolean,
    /** CAN-10760 R8: a stopped parked attempt's row, dropped with it. */
    dropQueueEntryId?: string,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    await repository.transactWith(
      input.scope,
      (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(input.attemptRef);
        if (
          input.retry &&
          record?.state === 'admitted' &&
          (!retryStillOwnsChat(
            current,
            view,
            input.chatId,
            input.messageId,
            input.retry,
          ) ||
            !attempts.foregroundFree({
              scope: input.scope,
              chatId: input.chatId,
              messageId: input.messageId,
              admissionGeneration: record.admissionGeneration,
              eventNamespace: record.eventNamespace,
            }))
        )
          throw chatTurnLaunchRefused('not_admitted');
        const change = view && record && next(record, view);
        if (!change) return [];
        staged = view.put(change);
        const held =
          end === 'failed'
            ? foregroundOwnedByOther(current, input, record, foregroundHeld)
            : foregroundHeld;
        const ended = end
          ? options.endTurn(current, input.chatId, input.messageId, end, held)
          : [];
        const runtime = current.runtimeByChatId[input.chatId];
        return dropQueueEntryId === undefined || !runtime
          ? [...ended]
          : [
              ...ended,
              // A `cancelled` end patches no runtime, so this is the only one.
              {
                type: 'runtime.patched',
                chatId: input.chatId,
                runtime: withoutQueueRow(runtime, dropQueueEntryId),
              },
            ];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-launch:${input.attemptRef}:${randomUUID()}`,
        chatIds: [input.chatId],
      },
    );
    return staged;
  };

  /** Atomically retire a policy-refused parked row (re-checks wake/live turn, strips durable queue fields). */
  const retireParked = async (
    repository: ChatStateV2Repository,
    key: DaemonChatTurnAttemptKey,
    attemptRef: string,
    queueEntryId: string,
    reason: 'model_policy_blocked' | 'model_policy_unavailable',
  ): Promise<
    | { kind: 'settled' | 'blocked'; record: ChatTurnLaunchAttemptRecord }
    | undefined
  > => {
    let outcome:
      | { kind: 'settled' | 'blocked'; record: ChatTurnLaunchAttemptRecord }
      | undefined;
    await repository.transactWith(
      key.scope,
      (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const r = view?.find(attemptRef);
        if (!view || r?.state !== 'parked') return [];
        const rt = current.runtimeByChatId[key.chatId];
        if (
          options.wakeBlocker?.(key) ||
          options.foregroundBlocker?.(key) ||
          rt?.turn?.current !== undefined ||
          (rt?.status !== undefined && LIVE_STATUSES.has(rt.status))
        ) {
          outcome = { kind: 'blocked', record: r };
          return [];
        }
        outcome = {
          kind: 'settled',
          record: view.put({ ...r, state: 'rejected', reason }),
        };
        const eid = r.queueEntryId ?? queueEntryId;
        const drop = (x: NonNullable<typeof rt>): NonNullable<typeof rt> => ({
          ...x,
          queuedMessageIds: (x.queuedMessageIds ?? []).filter(
            (id) => id !== eid,
          ),
          ...(x.queuedMessages
            ? { queuedMessages: x.queuedMessages.filter((q) => q.id !== eid) }
            : {}),
        });
        let patched = false;
        const next = [
          ...options.endTurn(current, key.chatId, key.messageId, 'failed'),
        ].map((m) =>
          m.type === 'runtime.patched' && m.chatId === key.chatId
            ? ((patched = true), { ...m, runtime: drop(m.runtime) })
            : m,
        );
        if (!patched && rt)
          next.push({
            type: 'runtime.patched',
            chatId: key.chatId,
            runtime: drop(rt),
          });
        return next;
      },
      {
        source: 'renderer-command',
        mutationId: `turn-launch:${attemptRef}:${randomUUID()}`,
        chatIds: [key.chatId],
      },
    );
    return outcome;
  };

  /**
   * D3: claimed -> parked with its queue row, in ONE transaction; a record
   * that moved meanwhile answers its own disposition.
   */
  const parkClaimed = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    claimed: ChatTurnLaunchAttemptRecord,
    blockingTurnId: string,
    intent?: CoreChatTurnLaunchIntent,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const handBack = options.handBack;
    if (!handBack)
      throw uncomposed('Parking a launch attempt is not composed.');
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    let refused = false;
    await repository.transactWith(
      scope,
      (current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const record = view?.find(claimed.attemptRef);
        if (!view || record?.state !== 'claimed') return [];
        const back = handBack(current, record, scope);
        if (!back) {
          refused = true;
          return [];
        }
        const parked = {
          ...record,
          state: 'parked' as const,
          ...(intent && { intent }),
          queueEntryId: back.queueEntryId,
          blockingTurnId,
        };
        // queueRevision is this very commit's revision.
        staged = view.put({
          ...parked,
          queueRevision: view.put({ ...parked, queueRevision: 0 }).revision,
        });
        return [...back.mutations];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-park:${claimed.attemptRef}:${randomUUID()}`,
        chatIds: [claimed.chatId],
      },
    );
    if (refused) throw uncomposed('This attempt has no queue row to park.');
    if (staged) tally.parked += 1;
    const record =
      staged ??
      (await readAttempts(repository, scope)).find(claimed.attemptRef);
    if (!record) throw chatTurnLaunchRefused('receipt_spent');
    return disposition(record);
  };

  /**
   * D3: mints the g+1 attempt of a parked row (same message, row and
   * intent); the parked generation stays spent. Idempotent: a row whose
   * newer generation exists answers that one.
   */
  const drainParked = async (
    repository: ChatStateV2Repository,
    scope: LaunchInput['scope'],
    parked: ChatTurnLaunchAttemptRecord,
  ): Promise<ChatTurnLaunchAttemptRecord | undefined> => {
    let staged: ChatTurnLaunchAttemptRecord | undefined;
    await repository.transactWith(
      scope,
      (_current, _revision, transaction) => {
        const view = transaction.turnLaunchAttempts;
        const newest = view?.forMessage(parked.chatId, parked.messageId);
        if (
          !view ||
          newest?.attemptRef !== parked.attemptRef ||
          newest.state !== 'parked'
        )
          return [];
        staged = view.put({
          attemptRef: randomUUID(),
          admissionGeneration: view.nextGeneration(),
          chatId: parked.chatId,
          messageId: parked.messageId,
          eventNamespace: parked.eventNamespace,
          state: 'admitted',
          ...(parked.intent && { intent: parked.intent }),
          ...(parked.queueEntryId && { queueEntryId: parked.queueEntryId }),
          ...(parked.agentSend && { agentSend: parked.agentSend }),
          ...(parked.hiddenContext && { hiddenContext: parked.hiddenContext }),
          // An edit may have changed the owner since policy ran.
          ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
        });
        const admission = admissions.get(parked.attemptRef);
        if (admission)
          recordAdmission(
            staged.attemptRef,
            admission.revision,
            admission.manualResume,
          );
        return [];
      },
      {
        source: 'renderer-command',
        mutationId: `turn-drain:${parked.attemptRef}:${randomUUID()}`,
        chatIds: [parked.chatId],
      },
    );
    return (
      staged ??
      (await readAttempts(repository, scope)).forMessage(
        parked.chatId,
        parked.messageId,
      )
    );
  };

  const settle = async (
    repository: ChatStateV2Repository,
    input: LaunchInput,
    state: 'accepted' | 'accept_failed' | 'rejected',
    reason?: CoreChatTurnLaunchRefusal,
    foregroundHeld?: boolean,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const settled = await transition(
      repository,
      input,
      (record) =>
        record.state === 'claimed'
          ? {
              ...record,
              state,
              // Replay still compares the original claim digest. A retry
              // reads only the settings the worker actually accepted.
              ...(state === 'accepted' && { intent: input.intent }),
              ...(reason && { reason }),
            }
          : undefined,
      state === 'rejected' ? 'failed' : undefined,
      foregroundHeld,
    );
    if (settled && state === 'rejected') countRefused(reason);
    const record =
      settled ??
      (await readAttempts(repository, input.scope)).find(input.attemptRef);
    if (!record) throw chatTurnLaunchRefused('receipt_spent');
    return disposition(record);
  };

  const launchAttempt = async (
    input: LaunchInput,
    claimRace = false,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const { scope, chatId, messageId } = input;
    const entry: Launching = {
      scope,
      chatId,
      messageId,
      desktop: input.desktop !== undefined,
      active: true,
    };
    launching.add(entry);
    try {
      const unlock = await acquirePreflight(input.attemptRef);
      try {
        const result = await launchAttemptBody(
          input,
          claimRace,
          unlock,
          (turnRunId) => {
            entry.turnRunId = turnRunId;
          },
        );
        // Settled on its record, so its run is found and stopped by that;
        // one of Electron main's stays known as main's until it ends.
        if (result.disposition !== 'outcome_unknown' && !entry.desktop)
          delete entry.turnRunId;
        return result;
      } finally {
        unlock();
      }
    } finally {
      entry.active = false;
      // Forgets it now, unless its run is still under way here.
      launchesOf(chatId, messageId);
    }
  };
  const launchAttemptBody = async (
    input: LaunchInput,
    claimRace: boolean,
    unlock: () => void,
    onClaim: (turnRunId: string) => void,
  ): Promise<DaemonChatTurnLaunchResult> => {
    const repository = requireRepository();
    // Gate 3: lookup only; a miss never reaches the claim.
    const view = await readAttempts(repository, input.scope);
    const record = view.find(input.attemptRef);
    if (!record)
      throw chatTurnLaunchRefused(
        input.admissionGeneration <= view.floor
          ? 'receipt_spent'
          : 'not_admitted',
      );
    if (record.chatId !== input.chatId || record.messageId !== input.messageId)
      throw chatTurnLaunchRefused('not_admitted');
    if (
      record.admissionGeneration !== input.admissionGeneration ||
      view.forMessage(input.chatId, input.messageId)?.attemptRef !==
        record.attemptRef
    )
      throw chatTurnLaunchRefused('generation_superseded');
    // CAN-9909 SO-1: an agent send's attempt, marked at mint, is never
    // claimed, parked or handed off until a launch carries its sender context
    // and main's recheck; decided from the record, before any chat read.
    if (record.agentSend) throw chatTurnLaunchRefused('harness_unavailable');
    const digest = chatTurnLaunchIntentDigest(input.intent);
    if (record.claim) {
      if (record.claim.launchRequestId !== input.launchRequestId)
        throw chatTurnLaunchRefused('receipt_spent');
      if (record.claim.intentDigest !== digest)
        throw chatTurnLaunchRefused('intent_changed');
      return disposition(record);
    }
    if (record.state === 'stopped')
      throw chatTurnLaunchRefused('stopped_before_handoff');
    // CAN-9908: a replay whose settings moved never replaces the intent its
    // send stored. Not intent_changed: nothing launched, and the desktop reads
    // that as a turn already running under the first press.
    if (storedIntentMoved(record.intent, digest))
      throw chatTurnLaunchRefused('not_admitted');
    if (record.state !== 'admitted' || claimRace)
      throw chatTurnLaunchRefused('receipt_spent');
    const attempt = {
      scope: input.scope,
      chatId: input.chatId,
      messageId: input.messageId,
      eventNamespace: record.eventNamespace,
      admissionGeneration: record.admissionGeneration,
      attemptRef: record.attemptRef,
    };
    const identity = await bindCwd(input.scope, input.intent.cwdRootId);
    const prior = view
      .toLedger()
      .records.some(
        (r) =>
          r.chatId === input.chatId &&
          r.messageId === input.messageId &&
          r.attemptRef !== record.attemptRef,
      );
    const iso = Boolean(
      input.fromQueue ||
      record.queueEntryId ||
      prior ||
      input.launchRequestId.startsWith('resume-'),
    );
    const priorCheck = input.precheckedModel;
    const checked =
      priorCheck &&
      (priorCheck.owner && record.sentOwner
        ? isSameWorkspaceContext(priorCheck.owner, record.sentOwner)
        : priorCheck.owner === record.sentOwner)
        ? priorCheck.model
        : await checkModelPolicy(repository, input, iso, record.sentOwner).then(
            (r) => {
              if (!r.ok) throw chatTurnLaunchRefused(r.reason, r.message);
              return r.model;
            },
          );
    const m = input.intent.model;
    const effectiveIntent: CoreChatTurnLaunchIntent =
      checked !== null && checked !== m.selectedModelId
        ? { ...input.intent, model: { ...m, selectedModelId: checked } }
        : input.intent;
    // A desktop dispatch naming another provider or model than the one that
    // would run is refused while its receipt is still unspent.
    if (input.desktop) {
      const { tabsFile } = await repository.getState(input.scope, {
        chatIds: [input.chatId],
      });
      if (
        !desktopDispatchMatches(
          tabsFile.tabs.find(({ id }) => id === input.chatId),
          effectiveIntent,
          input.desktop.params,
        )
      )
        throw chatTurnLaunchRefused('not_admitted');
    }
    // Gates 5-7 read the frozen model (CAN-6995 G2-b): main vouches for, and
    // routes, the model that will run, its resolved default included.
    await requireFacts(attempt, effectiveIntent);
    // CAN-10172: the prompt, read before the claim, for its attached live
    // share message; a failed read, or no prompt, leaves it unclaimed.
    const text = options.handoff ? await userText(repository, input) : '';
    assertActive(input.signal);
    input.markDispatched?.();
    // Gate 8: admitted -> claimed, once; the losing racer rereads.
    const turnRunId = randomUUID();
    const claimed = await transition(repository, input, (current) =>
      current.state === 'admitted' &&
      // An edit that restricted ownership invalidates this preflight.
      current.revision === record.revision &&
      !current.claim &&
      !current.agentSend &&
      !storedIntentMoved(current.intent, digest)
        ? {
            ...current,
            state: 'claimed',
            // L2-1': keep the frozen checked model for resume; claim.intentDigest keeps input.intent for replay.
            intent: effectiveIntent,
            claim: {
              launchRequestId: input.launchRequestId,
              intentDigest: digest,
              turnRunId,
            },
          }
        : undefined,
    );
    if (!claimed) {
      unlock();
      return launchAttempt(input, true);
    }
    tally.claimed += 1;
    onClaim(turnRunId);
    inFlight.add(record.attemptRef);
    unlock();
    try {
      const launched = await exclusive(record.attemptRef, async () => {
        // A Stop that landed first ends the attempt: no hand-off.
        const current = (await readAttempts(repository, input.scope)).find(
          record.attemptRef,
        );
        if (current?.state !== 'claimed')
          return disposition(current ?? claimed);
        // D3: unknown ownership never reaches the wake check (fail closed).
        if (options.ownershipKnown && !(await options.ownershipKnown(attempt)))
          return await settle(
            repository,
            input,
            'rejected',
            'harness_unavailable',
          );
        // D3: a wake turn seen at the claim parks it behind that turn.
        const woken = options.wakeBlocker?.(attempt);
        if (woken && input.retry)
          return settle(
            repository,
            input,
            'rejected',
            'harness_unavailable',
            true,
          );
        if (woken)
          return await parkClaimed(
            repository,
            input.scope,
            current,
            woken.turnId,
            effectiveIntent,
          );
        // Gate 9: the identity is rechecked before the handoff.
        const recheck = await bindCwd(
          input.scope,
          input.intent.cwdRootId,
        ).catch(() => undefined);
        if (recheck !== identity)
          return await settle(repository, input, 'rejected', 'cwd_unbound');
        const handoff = options.handoff;
        // CAN-10172: an attached live share message, read again by id.
        const liveShareQuote = handoff
          ? await resolveLaunchLiveShareQuote(options.liveShareQuotes, {
              scope: input.scope,
              chatId: input.chatId,
              text,
            })
          : null;
        const proof = input.retry;
        const retryReady =
          proof &&
          (async (): Promise<boolean> => {
            if (!proof.isLive()) return false;
            // One snapshot: another chat's mint can evict the failed row.
            // No mutations or staged ledger edits, so no revision is written.
            let matches = false;
            await repository.transactWith(
              input.scope,
              (state, _revision, { turnLaunchAttempts: latest }) => {
                const own = latest?.forMessage(input.chatId, input.messageId);
                matches =
                  own?.attemptRef === record.attemptRef &&
                  own.state === 'claimed' &&
                  retryStillOwnsChat(
                    state,
                    latest,
                    input.chatId,
                    input.messageId,
                    proof,
                  );
                return [];
              },
              { source: 'automation', chatIds: [input.chatId] },
            );
            return (
              matches && proof.isLive() && attempts.foregroundFree(attempt)
            );
          });
        if (retryReady && !(await retryReady()))
          return settle(
            repository,
            input,
            'rejected',
            'harness_unavailable',
            true,
          );
        // D3: and once more, immediately before the hand-off.
        const late = options.wakeBlocker?.(attempt);
        if (late && input.retry)
          return settle(
            repository,
            input,
            'rejected',
            'harness_unavailable',
            true,
          );
        if (late)
          return await parkClaimed(
            repository,
            input.scope,
            current,
            late.turnId,
            effectiveIntent,
          );
        let acceptedIntent = effectiveIntent;
        if (handoff) tally.dispatched += 1;
        const outcome = handoff
          ? await handoff({
              key: attempt,
              ...(input.desktop && { desktop: input.desktop }),
              onAcceptedIntent: (intent) => {
                acceptedIntent = intent;
              },
              admittedRevision: admittedRevisionOf(record.attemptRef),
              manualResume:
                admissions.get(record.attemptRef)?.manualResume === true,
              attemptRef: record.attemptRef,
              turnRunId,
              intent: effectiveIntent,
              trackSettings: (settings) => {
                runSettings.set(turnRunId, settings);
                return (): void => {
                  runSettings.delete(turnRunId);
                };
              },
              ...(proof?.settings && { retrySettings: proof.settings }),
              ...(retryReady && { retryReady }),
              ...(proof?.onRunResult && { onRetryResult: proof.onRunResult }),
              ...(proof?.onRunEnd && { onRetryEnd: proof.onRunEnd }),
              liveShareQuote,
              hiddenContext: record.hiddenContext?.text ?? null,
            })
          : 'harness_unavailable';
        // AQ-5b2: a spent permission with no known end stays claimed, so it
        // answers outcome_unknown and is never granted again.
        if (outcome === 'outcome_unknown') {
          inFlight.delete(record.attemptRef);
          return disposition(current);
        }
        // Z-AQ6: refused behind another run, it ends only its own message.
        return outcome === 'harness_unavailable' ||
          outcome === 'foreground_held'
          ? await settle(
              repository,
              input,
              'rejected',
              'harness_unavailable',
              outcome === 'foreground_held',
            )
          : await settle(
              repository,
              { ...input, intent: acceptedIntent },
              outcome,
            ).catch((error: unknown) => {
              // Live but never recorded, so no approval change could reach
              // it: it must not go on running.
              if (outcome === 'accepted')
                options.providerStop?.revoke(turnRunId);
              throw error;
            });
      });
      // A chat mode committed before this acceptance found no live run; one
      // committed after it finds this one (`chat.set_approval_mode`).
      if (launched.disposition === 'accepted')
        await options
          .confirmApproval?.({
            scope: input.scope,
            chatId: input.chatId,
            attemptRef: record.attemptRef,
            admissionGeneration: record.admissionGeneration,
            turnRunId,
          })
          // It stops the run itself when it fails.
          .catch(() => undefined);
      return launched;
    } finally {
      inFlight.delete(record.attemptRef);
    }
  };

  /**
   * D4-Stop (§4): tombstones an admitted attempt or invalidates a claimant
   * that has not handed off, with the `cancelled` end, once. The record
   * keeps `stopRequestId`, so the same Stop replays `stopped`; any other
   * settled attempt is `already_settled`. A run the worker accepted is
   * stopped at its provider through `providerStop` (L2-1') and ends
   * `cancelled` with the same replay key; one this process does not hold
   * (or with no `providerStop` composed) refuses `provider_stop`. A claimed
   * attempt whose run is held is stopped at its provider too (CAN-10760 R8):
   * its hand-off is over, but its acceptance was never confirmed.
   * `stopParked` also ends the message's newest attempt when it is parked,
   * with its queue row, so no drain starts it.
   */
  const stopAttempt = async (
    scope: LaunchInput['scope'],
    locate: (
      view: ChatTurnLaunchAttemptsView,
    ) => ChatTurnLaunchAttemptRecord | undefined,
    matches: (record: ChatTurnLaunchAttemptRecord) => boolean,
    stopRequestId: string,
    stopParked = false,
  ): Promise<DaemonChatTurnAttemptStopOutcome> => {
    const repository = requireRepository();
    const located = locate(await readAttempts(repository, scope));
    if (!located) return 'not_found';
    return exclusive(located.attemptRef, async () => {
      const record = (await readAttempts(repository, scope)).find(
        located.attemptRef,
      );
      if (!record || !matches(record)) return 'not_found';
      if (
        (record.state === 'stopped' || record.state === 'ended') &&
        record.stopRequestId === stopRequestId
      )
        return 'stopped';
      const run = record.claim?.turnRunId;
      const stop = options.providerStop;
      const held = run !== undefined && stop?.held(run) === true;
      if (record.state === 'accepted' || (record.state === 'claimed' && held)) {
        // L2-1': the Stop reaches the provider through the run's live
        // binding; a run this process does not hold is never pretended
        // stopped. The end is written first, so a failed write leaves the
        // run live and the Stop retryable, and a run that ended on its own
        // meanwhile is never revoked.
        if (!run || !stop || !held) throw providerStopUnserved();
        const ended = await transition(
          repository,
          { scope, ...record },
          (current) =>
            current.state === record.state
              ? {
                  ...current,
                  state: 'ended',
                  outcome: 'cancelled',
                  stopRequestId,
                }
              : undefined,
        );
        if (!ended) return 'already_settled';
        tally.stopped += 1;
        // A crash between the durable cancelled end and this revoke leaves
        // the provider turn running until the agent host is torn down;
        // acceptable, as the in-process host dies with the daemon.
        stop.revoke(run);
        return 'stopped';
      }
      const parked = record.state === 'parked';
      if (
        record.state !== 'admitted' &&
        record.state !== 'claimed' &&
        !(parked && stopParked)
      )
        return 'already_settled';
      const stopped = await transition(
        repository,
        { scope, ...record },
        (current, view) =>
          current.state === record.state &&
          // A drain that minted the next attempt took the parked row over.
          (!parked ||
            view.forMessage(record.chatId, record.messageId)?.attemptRef ===
              record.attemptRef)
            ? {
                ...current,
                state: 'stopped',
                reason: 'stopped_before_handoff',
                stopRequestId,
              }
            : undefined,
        'cancelled',
        undefined,
        // Nothing is left to drain, so its row goes with it.
        parked ? record.queueEntryId : undefined,
      );
      if (stopped) tally.stopped += 1;
      return stopped ? 'stopped' : 'already_settled';
    });
  };

  const { workOwnership } = options;
  const attempts: Omit<DaemonChatTurnAttempts, 'counts'> = {
    ...(options.isolatedOwnerFromRecords === true && {
      ...(options.steerOwnerRevision && {
        steerOwnerRevision: options.steerOwnerRevision,
      }),
      ownerAtSend: async (
        workspaceId: string,
      ): Promise<ChatTurnLaunchAttemptRecord['sentOwner']> => {
        const owner = await workOwnership?.(workspaceId).catch(() => undefined);
        return owner && owner.kind !== 'unknown' ? owner : undefined;
      },
    }),
    mint: (
      transaction,
      {
        key,
        intent,
        queueEntryId,
        agentSend,
        hiddenContext,
        sentOwner,
        manualResume,
      },
    ) => {
      const view = transaction.turnLaunchAttempts;
      if (!view)
        throw uncomposed('This chat repository keeps no launch attempts.');
      const record = view.put({
        attemptRef: randomUUID(),
        admissionGeneration: Math.max(
          key.admissionGeneration,
          view.nextGeneration(),
        ),
        chatId: key.chatId,
        messageId: key.messageId,
        eventNamespace: key.eventNamespace,
        state: 'admitted',
        ...(intent && { intent }),
        ...(queueEntryId !== undefined && { queueEntryId }),
        ...(agentSend && { agentSend }),
        ...(hiddenContext && { hiddenContext }),
        ...(sentOwner && { sentOwner }),
      });
      // CAN-9909 m2: recorded after this transaction marks its own approval
      // state changes, so a send that changes them in its own commit is not
      // refused as stale against the revision before its own write.
      const recordRevision = (): void =>
        recordAdmission(
          record.attemptRef,
          options.approvalRevision?.({
            projectId: key.scope.projectId,
            worktreeId: key.scope.worktreeId,
            chatId: key.chatId,
          }),
          manualResume,
        );
      if (transaction.afterApprovalStateMarks)
        transaction.afterApprovalStateMarks(recordRevision);
      else recordRevision();
      tally.minted += 1;
      return {
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
      };
    },
    launchWorker: async (desktop) => {
      const parsed = DesktopAgentTurnRunParamsSchema.safeParse(desktop.params);
      if (!parsed.success) throw chatTurnLaunchRefused('not_admitted');
      const {
        scope: { workspaceId: projectId, worktreeId, chatId },
        turnId,
        turnRunId,
        launch,
        eventNamespace,
        admission,
      } = parsed.data;
      const scope = { projectId, worktreeId };
      const repository = requireRepository();
      const view = await readAttempts(repository, scope);
      const record = view.forMessage(chatId, turnId);
      // A retry or queue drain has its own path and must never be picked up
      // by a late desktop dispatch for the same message.
      if (
        !record ||
        record.state !== 'admitted' ||
        // The caller proves it holds this send's own receipt, as the peer
        // launch does.
        record.attemptRef !== admission.attemptRef ||
        record.admissionGeneration !== admission.admissionGeneration ||
        record.queueEntryId ||
        record.eventNamespace !== eventNamespace ||
        !record.intent ||
        view
          .toLedger()
          .records.some(
            (r) =>
              r.chatId === chatId &&
              r.messageId === turnId &&
              r.attemptRef !== record.attemptRef,
          )
      )
        throw chatTurnLaunchRefused('not_admitted');
      // The send stored its whole intent (CAN-9908: mode, capabilities,
      // harness, input mode, resume, reseed). Launch exactly that one: a
      // rebuild from the dispatch's fields never matches the stored digest.
      const stored = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
      if (!stored.success) throw chatTurnLaunchRefused('not_admitted');
      const intent = stored.data;
      // The dispatch must still describe it: overlaying the dispatch's root,
      // model and approval leaves the stored digest unchanged.
      const dispatched = CoreChatTurnLaunchIntentSchema.safeParse({
        ...intent,
        cwdRootId: launch.cwdRootId,
        model: launch.model,
        approval: {
          mode: launch.approval.mode,
          policyRevision: launch.approval.policyRevision,
        },
      });
      if (
        !dispatched.success ||
        storedIntentMoved(
          record.intent,
          chatTurnLaunchIntentDigest(dispatched.data),
        )
      )
        throw chatTurnLaunchRefused('not_admitted');
      return launchAttempt({
        desktop,
        scope,
        chatId,
        messageId: turnId,
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        launchRequestId: turnRunId,
        intent,
        signal: desktop.signal,
      });
    },
    launch: async (params, context) => {
      // Gate 1: only the launching desktop's proven peer holds core.chat.write.
      if (!context.caller.grants.includes('core.chat.write'))
        throw chatTurnLaunchRefused('peer_required');
      return launchAttempt({
        scope: {
          projectId: params.scope.workspaceId,
          worktreeId: params.scope.worktreeId,
        },
        chatId: params.chatId,
        messageId: params.messageId,
        attemptRef: params.receipt.attemptRef,
        admissionGeneration: params.receipt.admissionGeneration,
        launchRequestId: params.launchRequestId,
        intent: params.intent,
        signal: context.signal,
        markDispatched: context.markDispatched,
      });
    },
    foregroundFree: (key) =>
      options.ownershipAllowsAdmissionNow?.(key) === true &&
      !options.foregroundBlocker?.(key) &&
      !options.wakeBlocker?.(key),
    foregroundKnown: (key) =>
      options.ownershipKnown?.(key) ?? Promise.resolve(false),
    launchQueued: async (key, queueEntryId) => {
      // OQ-1: no peer; the attempt must have been minted by a peer's send.
      const repository = requireRepository();
      let record = (await readAttempts(repository, key.scope)).forMessage(
        key.chatId,
        key.messageId,
      );
      // D3: a g+1 drained from this row answers under the row's own key.
      if (
        !record ||
        record.admissionGeneration < key.admissionGeneration ||
        record.queueEntryId !== queueEntryId
      )
        throw chatTurnLaunchRefused('not_admitted');
      // CAN-9909 SO-1: a drain never launches an agent send's attempt.
      if (record.agentSend) throw chatTurnLaunchRefused('harness_unavailable');
      let precheckedModel: LaunchInput['precheckedModel'];
      if (record.state === 'parked') {
        const read = (): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
          readAttempts(repository, key.scope).then((v) =>
            v.forMessage(key.chatId, key.messageId),
          );
        const wait = async (): Promise<boolean> =>
          Boolean(
            (options.ownershipKnown && !(await options.ownershipKnown(key))) ||
            options.wakeBlocker?.(key),
          );
        const unlock = await acquirePreflight(record.attemptRef);
        try {
          const cur = await read();
          if (cur?.state !== 'parked') record = cur;
          else if (await wait()) return disposition(cur);
          else {
            const p = CoreChatTurnLaunchIntentSchema.safeParse(cur.intent);
            if (!p.success) throw chatTurnLaunchRefused('not_admitted');
            const arg = { ...key, intent: p.data };
            const checked = await checkModelPolicy(
              repository,
              arg,
              true,
              cur.sentOwner,
            );
            const next = await read();
            if (next?.state !== 'parked' || next.attemptRef !== cur.attemptRef)
              record = next;
            else if (await wait()) return disposition(next);
            else if (!checked.ok) {
              const res = await retireParked(
                repository,
                key,
                next.attemptRef,
                queueEntryId,
                checked.reason,
              );
              if (res?.kind === 'blocked') return disposition(res.record);
              if (res?.kind === 'settled') {
                countRefused(checked.reason);
                return disposition(res.record);
              }
              const after = await read();
              if (
                after?.claim &&
                (after.attemptRef === next.attemptRef ||
                  after.queueEntryId === queueEntryId)
              )
                return disposition(after);
              throw chatTurnLaunchRefused(checked.reason, checked.message);
            } else {
              record = await drainParked(repository, key.scope, next);
              precheckedModel = { model: checked.model, owner: cur.sentOwner };
            }
          }
        } finally {
          unlock();
        }
      }
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent);
      if (!record || !intent.success)
        throw chatTurnLaunchRefused('not_admitted');
      const launchRequestId = `queue:${queueEntryId}`;
      if (record.claim) {
        if (
          record.claim.launchRequestId !== launchRequestId &&
          record.state !== 'rejected' &&
          record.state !== 'stopped'
        )
          throw chatTurnLaunchRefused('receipt_spent');
        return disposition(record); // Policy already settled or passed before this claim was written.
      }
      return launchAttempt({
        scope: key.scope,
        chatId: key.chatId,
        messageId: key.messageId,
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        launchRequestId,
        intent: intent.data,
        fromQueue: true,
        ...(precheckedModel !== undefined && { precheckedModel }),
      });
    },
    launchingScopes: (chatId, messageId) =>
      launchesOf(chatId, messageId).map(({ scope }) => scope),
    desktopScopes: (chatId, messageId) =>
      launchesOf(chatId, messageId)
        .filter(({ desktop }) => desktop)
        .map(({ scope }) => scope),
    retrySettings: (turnRunId) => runSettings.get(turnRunId),
    awaitHandoff: async (attemptRef) => {
      await turns.get(attemptRef);
    },
    retireRetry: async (key, receipt) => {
      const stopped = await transition(
        requireRepository(),
        { ...key, attemptRef: receipt.attemptRef },
        (record) =>
          record.state === 'admitted' &&
          !record.claim &&
          !record.agentSend &&
          record.queueEntryId === undefined &&
          record.chatId === key.chatId &&
          record.messageId === key.messageId &&
          record.admissionGeneration === receipt.admissionGeneration
            ? {
                ...record,
                state: 'stopped',
                reason: 'stopped_before_handoff',
                stopRequestId: `retry-cancel:${receipt.attemptRef}`,
              }
            : undefined,
        'cancelled',
      );
      if (stopped) tally.stopped += 1;
    },
    launchRetry: async (key, proof) => {
      const repository = requireRepository();
      const state = await repository.getState(key.scope, {
        chatIds: [key.chatId],
      });
      const view = await readAttempts(repository, key.scope);
      const record = view.forMessage(key.chatId, key.messageId);
      if (
        !record ||
        record.state !== 'admitted' ||
        proof.messageId === key.messageId ||
        !retryStillOwnsChat(state, view, key.chatId, key.messageId, proof) ||
        record.agentSend ||
        record.queueEntryId !== undefined ||
        // A fresh mint: the message's only attempt, never a relaunch.
        view
          .toLedger()
          .records.some(
            (other) =>
              other.chatId === key.chatId &&
              other.messageId === key.messageId &&
              other.attemptRef !== record.attemptRef,
          )
      )
        throw chatTurnLaunchRefused('not_admitted');
      const intent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent);
      if (
        !intent.success ||
        chatTurnLaunchIntentDigest(intent.data) !==
          chatTurnLaunchIntentDigest(proof.intent)
      )
        throw chatTurnLaunchRefused('not_admitted');
      return launchAttempt({
        scope: key.scope,
        chatId: key.chatId,
        messageId: key.messageId,
        attemptRef: record.attemptRef,
        admissionGeneration: record.admissionGeneration,
        launchRequestId: `retry:${key.messageId}`,
        retry: proof,
        intent: intent.data,
      });
    },
    lookup: async (key) => {
      const record = (
        await readAttempts(requireRepository(), key.scope)
      ).forMessage(key.chatId, key.messageId);
      return record?.claim &&
        record.admissionGeneration === key.admissionGeneration
        ? disposition(record)
        : undefined;
    },
    running: async (scope) =>
      (await readAttempts(requireRepository(), scope))
        .toLedger()
        .records.flatMap(({ state, claim, chatId, attemptRef, ...record }) =>
          state === 'accepted' && claim
            ? [
                {
                  scope,
                  chatId,
                  attemptRef,
                  admissionGeneration: record.admissionGeneration,
                  turnRunId: claim.turnRunId,
                },
              ]
            : [],
        ),
    settleRun: (run, outcome) =>
      exclusive(run.attemptRef, async () => {
        let ended: DaemonChatTurnRunEnd = 'not_found';
        await requireRepository().transactWith(
          run.scope,
          (_current, _revision, transaction) => {
            const view = transaction.turnLaunchAttempts;
            if (view) ended = endChatTurnRun(view, run, outcome);
            return [];
          },
          {
            source: 'renderer-command',
            mutationId: `turn-run-end:${run.attemptRef}:${randomUUID()}`,
            chatIds: [run.chatId],
          },
        );
        return ended;
      }),
    stopLive: (chat, turnRunId) => {
      const stop = options.providerStop;
      if (!stop) return false;
      if (turnRunId === undefined) return stop.revokeChat?.(chat) ?? false;
      if (!stop.held(turnRunId)) return false;
      stop.revoke(turnRunId);
      return true;
    },
    park: async (key, blockingTurnId) => {
      const repository = requireRepository();
      const located = (await readAttempts(repository, key.scope)).forMessage(
        key.chatId,
        key.messageId,
      );
      if (
        !located ||
        located.admissionGeneration !== key.admissionGeneration ||
        located.eventNamespace !== key.eventNamespace
      )
        throw chatTurnLaunchRefused('not_admitted');
      return exclusive(located.attemptRef, async () => {
        const record = (await readAttempts(repository, key.scope)).find(
          located.attemptRef,
        );
        if (!record) throw chatTurnLaunchRefused('receipt_spent');
        return record.state === 'claimed'
          ? parkClaimed(repository, key.scope, record, blockingTurnId)
          : disposition(record);
      });
    },
    stop: async (exact, context) => {
      if (!context.caller.grants.includes('core.chat.write'))
        throw attemptStopPeerRequired();
      return stopAttempt(
        {
          projectId: exact.scope.workspaceId,
          worktreeId: exact.scope.worktreeId,
        },
        (view) => view.find(exact.attemptRef),
        (record) =>
          record.messageId === exact.messageId &&
          record.eventNamespace === exact.eventNamespace &&
          record.admissionGeneration === exact.admissionGeneration &&
          (!record.claim || record.claim.turnRunId === exact.turnRunId),
        exact.stopRequestId,
      );
    },
    stopQueued: (key, stopRequestId, stopOptions) =>
      stopAttempt(
        key.scope,
        (view) => view.forMessage(key.chatId, key.messageId),
        (record) =>
          record.eventNamespace === key.eventNamespace &&
          record.admissionGeneration === key.admissionGeneration,
        stopRequestId,
        stopOptions?.stopParked,
      ),
  };
  return {
    ...attempts,
    launch: (params, context) => counted(attempts.launch(params, context)),
    launchQueued: (key, queueEntryId) =>
      counted(attempts.launchQueued(key, queueEntryId)),
    launchRetry: (key, proof) => counted(attempts.launchRetry(key, proof)),
    counts: () => ({ ...tally, refused: { ...refused } }),
  };
}

/**
 * Registers `core.chat.turn.launch` on the chat host. Without composed
 * attempts (every production build until D5a) it refuses
 * `execution_uncomposed` after the peer and ownership gates.
 */
export function createDaemonChatTurnLaunchModule(options: {
  readonly attempts?: DaemonChatTurnAttempts;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly admit?: (module: RuntimeModule) => RuntimeModule;
}): RuntimeModule {
  const module = defineRuntimeModule({
    name: DAEMON_CHAT_TURN_LAUNCH_MODULE,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.chat.turn.launch':
          CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.launch'],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.turn.launch': async (params, context) => {
          if (!context.caller.grants.includes('core.chat.write'))
            throw chatTurnLaunchRefused('peer_required');
          for (const namespace of [
            'chat_storage_v2',
            'chat_storage_manifests',
          ] as const)
            if (
              !evaluateStorageWrite(namespace, 'daemon', options.ownership)
                .allowed
            )
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message:
                  'The daemon does not write chat storage under the current ownership rows.',
                details: { reason: 'ownership' },
                retry: { kind: 'never' },
              });
          if (!options.attempts)
            throw uncomposed(
              'Chat turn launches require live turn execution, which is not composed on this daemon.',
            );
          try {
            return await options.attempts.launch(params, context);
          } catch (error) {
            if (error instanceof ChatTurnLaunchAttemptsSaturatedError)
              throw new CanopyOperationError({
                kind: 'unavailable',
                code: 'core.chat.turn.launch.saturated',
                message: 'This chat scope holds too many launch attempts.',
                retry: { kind: 'never' },
              });
            throw error;
          }
        },
      },
      streams: {},
    },
  });
  return options.admit ? options.admit(module) : module;
}
