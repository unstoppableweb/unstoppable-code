import {
  boundedEditRequest,
  isUncertainEditFailure,
  EDIT_HOLD_LOST_NOTICE,
  type QueuedEditHoldClient,
} from '@/lib/cloud-client/session-v2/edit-hold-client';
import {
  isEditableDelivery,
  isEditHeldDelivery,
} from '@/lib/cloud-client/session-v2/effects';
import type {
  ConversationV2State,
  DeliveryStatus,
} from '@/lib/cloud-client/session-v2/types';
import { ConversationCommandRecoveredError } from '@/lib/cloud-client/session-v2/store';
import {
  CONVERSATION_SESSION_REBOUND,
  conversationRequestBound,
  ConversationTransportError,
  type QueueRead,
} from '@/lib/cloud-client/transport/conversation-v2-transport-contract';
import type {
  ConversationBindingCommands,
  ConversationPresentationView,
  ResolvedConversationHostBinding,
  WebCoreQueue,
} from '@/lib/cloud-client/conversation-host-binding';
import type { ConversationCommandInput } from '@/lib/cloud/conversation-v2-wire';
import type { RemoteControlQueuedMessage } from '@canopy/protocol/remote-control/shell';
import {
  conversationContentText,
  queuedTurnDisplay,
  type QueuedTurnDisplay,
} from '@/lib/cloud/queued-turn-display';
import { compareDecimal } from '@/lib/cloud/turn-order';
import { cloudAgentSentForDisplay } from '@/lib/cloud-client/cloud-snapshot';

type ExecutionState = Pick<
  ConversationV2State,
  'binding' | 'turns' | 'provisional'
>;

/** The running execution Stop and Send now act on, from the view. */
export function executionStateOfView(
  view: Pick<
    ConversationPresentationView,
    'binding' | 'activeExecution' | 'provisional'
  >,
): ExecutionState {
  const { binding, activeExecution: active } = view;
  return {
    binding: {
      chatId: binding?.externalChatId ?? '',
      sessionId: binding?.coreSessionId ?? '',
      protocolVersion: 2,
      adapter: 'conversation-v2',
      bindingGeneration: binding?.bindingGeneration ?? 0,
    },
    turns:
      active === null
        ? []
        : [
            {
              turnId: active.turnId,
              queueOrder: '0',
              clientRequestId: active.clientRequestId,
              userMessageId: active.userMessageId,
              inferenceRunId: active.inferenceRunId,
              assistantMessageId: active.assistantMessageId,
              status: 'RUNNING',
            },
          ],
    provisional: view.provisional,
  };
}

interface ExecutionIdentity {
  readonly bindingGeneration: number;
  readonly chatId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly inferenceRunId: string;
  readonly sourceKey: string;
}

type ExecutionInterruptResult =
  | {
      readonly kind: 'requested' | 'stale';
      readonly execution: ExecutionIdentity;
      readonly response: unknown;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason:
        | 'no-running-execution'
        | 'execution-metadata-unavailable';
    };

type ExecutionUnavailable = Extract<
  ExecutionInterruptResult,
  { kind: 'unavailable' }
>;

interface ExecutionInterruptOptions {
  readonly getState: () => ExecutionState;
  readonly postInterrupt: (
    chatId: string,
    sourceKey: string,
  ) => Promise<unknown>;
}

function resolveRunningExecution(
  state: ExecutionState,
): ExecutionIdentity | ExecutionUnavailable {
  const runningTurn = state.turns.find((turn) => turn.status === 'RUNNING');
  if (!runningTurn) {
    return { kind: 'unavailable', reason: 'no-running-execution' };
  }

  const { provisional } = state;
  if (
    !provisional ||
    provisional.turnId !== runningTurn.turnId ||
    provisional.userMessageId !== runningTurn.userMessageId ||
    provisional.inferenceRunId !== runningTurn.inferenceRunId
  ) {
    return {
      kind: 'unavailable',
      reason: 'execution-metadata-unavailable',
    };
  }

  return {
    bindingGeneration: state.binding.bindingGeneration,
    chatId: state.binding.chatId,
    sessionId: state.binding.sessionId,
    turnId: runningTurn.turnId,
    inferenceRunId: provisional.inferenceRunId,
    sourceKey: provisional.sourceKey,
  };
}

function isUnavailable(
  value: ExecutionIdentity | ExecutionUnavailable,
): value is ExecutionUnavailable {
  return 'kind' in value;
}

function isSameExecution(
  left: ExecutionIdentity,
  right: ExecutionIdentity | ExecutionUnavailable,
): right is ExecutionIdentity {
  return (
    !isUnavailable(right) &&
    left.bindingGeneration === right.bindingGeneration &&
    left.chatId === right.chatId &&
    left.sessionId === right.sessionId &&
    left.turnId === right.turnId &&
    left.inferenceRunId === right.inferenceRunId &&
    left.sourceKey === right.sourceKey
  );
}

function interruptResponseWasSuperseded(response: unknown): boolean {
  return (
    typeof response === 'object' &&
    response !== null &&
    'outcome' in response &&
    response.outcome === 'superseded'
  );
}

function interruptResponseAccepted(response: unknown): boolean {
  return (
    typeof response === 'object' &&
    response !== null &&
    'outcome' in response &&
    (response.outcome === 'interrupt_requested' ||
      response.outcome === 'already_terminal')
  );
}

export function createConversationV2ExecutionInterrupt({
  getState,
  postInterrupt,
}: ExecutionInterruptOptions): () => Promise<ExecutionInterruptResult> {
  return async () => {
    const execution = resolveRunningExecution(getState());
    if (isUnavailable(execution)) return execution;

    const response = await postInterrupt(execution.chatId, execution.sourceKey);
    const currentExecution = resolveRunningExecution(getState());

    return {
      kind:
        !interruptResponseWasSuperseded(response) &&
        (isSameExecution(execution, currentExecution) ||
          (interruptResponseAccepted(response) &&
            isUnavailable(currentExecution) &&
            currentExecution.reason === 'no-running-execution'))
          ? 'requested'
          : 'stale',
      execution,
      response,
    };
  };
}

const REQUEST_ENTRY_PREFIX = 'conversation-v2-request:';
const MAX_PROMOTE_RESENDS = 3;

export function conversationV2RequestEntryId(clientRequestId: string): string {
  return `${REQUEST_ENTRY_PREFIX}${encodeURIComponent(clientRequestId)}`;
}

type QueueSourceView = Pick<
  ConversationPresentationView,
  'stateVersion' | 'acceptedQueuedTurns' | 'queuedMessages'
> &
  Partial<
    Pick<ConversationPresentationView, 'backgroundWork' | 'webCoreQueue'>
  > & {
    readonly binding?: Pick<
      ResolvedConversationHostBinding,
      'coreSessionId'
    > | null;
  };

/**
 * The web core thread's queue (CAN-6509), when it was read from the store's
 * Core session, if it has one (versions count per session), at its state
 * version or later: Core's decimal versions, compared exactly.
 */
function currentWebCoreQueue(view: QueueSourceView): WebCoreQueue | undefined {
  const queue = view.webCoreQueue ?? undefined;
  if (queue === undefined) return undefined;
  const session = view.binding?.coreSessionId;
  return (session === undefined || queue.sessionId === session) &&
    (view.stateVersion === null ||
      compareDecimal(queue.stateVersion, view.stateVersion) >= 0)
    ? queue
    : undefined;
}

/** An accepted queued turn, from the web core's queue or the store's. */
interface AcceptedQueuedTurn {
  readonly turnId: string;
  readonly clientRequestId: string;
  readonly userMessageId: string;
  readonly revision?: number;
  readonly enqueuedAtMs: number;
  readonly display: QueuedTurnDisplay;
  /** A wake turn, or one Core holds or would hold: never being delivered. */
  readonly waits: boolean;
  /**
   * Run now runs it on the settings the background work started with: Core
   * previews holds, and holds or would hold it.
   */
  readonly runsOnKeptSettings: boolean;
}

/** The chat's accepted queued turns, in Core's queue order. */
function acceptedQueuedTurnsOf(view: QueueSourceView): AcceptedQueuedTurn[] {
  const webCore = currentWebCoreQueue(view);
  if (webCore !== undefined)
    return webCore.entries.map((entry) => ({
      turnId: entry.turnId,
      clientRequestId: entry.clientRequestId,
      userMessageId: entry.messageId,
      ...(entry.revision === undefined ? {} : { revision: entry.revision }),
      enqueuedAtMs: entry.enqueuedAtMs,
      display: {
        text: entry.text,
        promptSource: entry.promptSource,
        ...(entry.watcherFired === undefined
          ? {}
          : { watcherFired: entry.watcherFired }),
        ...(entry.agentSent === undefined
          ? {}
          : { agentSent: entry.agentSent }),
        hasAttachments: entry.hasAttachments,
        ...(entry.waitingReason === 'background_work'
          ? { waitingReason: 'background_work' as const }
          : {}),
        ...(entry.restartHeldChanges === undefined
          ? {}
          : { restartHeldChanges: entry.restartHeldChanges }),
      },
      waits:
        entry.wake === true ||
        entry.waitingReason !== undefined ||
        entry.restartHeldChanges !== undefined,
      // The web core names held changes only on a Core that previews holds.
      runsOnKeptSettings: entry.restartHeldChanges !== undefined,
    }));
  return [...view.acceptedQueuedTurns]
    .sort((left, right) =>
      BigInt(left.queueOrder) < BigInt(right.queueOrder) ? -1 : 1,
    )
    .map((turn) => {
      const message = view.queuedMessages.find(
        (candidate) => candidate.id === turn.userMessageId,
      );
      return {
        turnId: turn.turnId,
        clientRequestId: turn.clientRequestId,
        userMessageId: turn.userMessageId,
        ...(turn.revision === undefined ? {} : { revision: turn.revision }),
        enqueuedAtMs:
          message === undefined ? 0 : Date.parse(message.createdAt) || 0,
        display: queuedTurnDisplay(turn, message, view.backgroundWork),
        waits:
          turn.origin !== undefined ||
          (turn.waitingReason ?? null) !== null ||
          (turn.backgroundWorkHold ?? null) !== null,
        runsOnKeptSettings:
          view.backgroundWork?.holdPreview === true &&
          (turn.waitingReason === 'background_work' ||
            (turn.backgroundWorkHold ?? null) !== null),
      };
    });
}

export function projectConversationV2QueuedMessages(
  view: QueueSourceView &
    Pick<
      ConversationPresentationView,
      'localDeliveries' | 'transcript' | 'activeExecution'
    > &
    Partial<
      Pick<
        ConversationPresentationView,
        'hostStatus' | 'queuedEditHoldSupported'
      >
    >,
  /**
   * Resolves a send's `clientRequestId` to the host user-message id this tab
   * put on the wire, so an accepted row can name the optimistic bubble it
   * supersedes (REG-2981). Omitted by callers that never minted one.
   */
  userMessageIdFor?: (clientRequestId: string) => string | undefined,
  /** An open editor keeps its in-flight row in the queue, not the transcript. */
  isEditing?: (entryId: string) => boolean,
): RemoteControlQueuedMessage[] {
  if (view.hostStatus === 'revoked') return [];
  const turnPhase = view.activeExecution === null ? 'idle' : 'foreground';
  const acceptedTurns = acceptedQueuedTurnsOf(view);
  const acceptedRequestIds = new Set([
    ...acceptedTurns.map((turn) => turn.clientRequestId),
    ...(view.activeExecution === null
      ? []
      : [view.activeExecution.clientRequestId]),
    ...view.transcript.flatMap((row) =>
      row.canonical.clientRequestId === undefined
        ? []
        : [row.canonical.clientRequestId],
    ),
  ]);
  const accepted = acceptedTurns.map(
    (turn, index): RemoteControlQueuedMessage => {
      const id = conversationV2RequestEntryId(turn.clientRequestId);
      // Core accepts every send as QUEUED until its runner claims it. With
      // nothing running, the first user turn nothing holds is being
      // delivered now, so it reads as sent, not queued (CAN-6348).
      const delivering =
        view.activeExecution === null &&
        index === 0 &&
        !turn.waits &&
        isEditing?.(id) !== true;
      const supersedesUserMessageId =
        userMessageIdFor?.(turn.clientRequestId) ?? turn.userMessageId;
      const { agentSent: coreAgentSent, ...display } = turn.display;
      const agentSent = cloudAgentSentForDisplay(coreAgentSent);
      return {
        id,
        ...display,
        origin: 'portal',
        ...(agentSent === undefined ? {} : { agentSent }),
        enqueuedAtMs: turn.enqueuedAtMs,
        attachmentEditsPreservePayload: true,
        turnPhase,
        editLockAdvisory: view.queuedEditHoldSupported !== true,
        ...(supersedesUserMessageId === undefined
          ? {}
          : { supersedesUserMessageId }),
        ...(delivering ? { delivering: true } : {}),
      };
    },
  );
  // Nothing runs or waits in the chat, so its first local delivery is on its
  // way to the agent now, including while an ended session continues.
  const idle = view.activeExecution === null && accepted.length === 0;
  const local = view.localDeliveries
    .filter((entry) => !acceptedRequestIds.has(entry.clientRequestId))
    .map((entry, index): RemoteControlQueuedMessage => {
      // Delivered on the chat's new session (REG-3022 C3): it ran, so it
      // can be neither edited nor sent again.
      const rebound = entry.lastErrorCode === CONVERSATION_SESSION_REBOUND;
      const id = conversationV2RequestEntryId(entry.clientRequestId);
      const inFlight =
        entry.status === 'posting' || entry.status === 'accepted';
      const delivering =
        idle &&
        index === 0 &&
        entry.lastError === undefined &&
        // This tab paused it for an open editor, so it is not being sent.
        !isEditHeldDelivery(entry) &&
        !(entry.status === 'posting' && isEditing?.(id) === true) &&
        (entry.status === 'queued' ||
          entry.status === 'posting' ||
          (entry.status === 'uncertain' && rebound));
      const supersedesUserMessageId =
        entry.status === 'accepted'
          ? userMessageIdFor?.(entry.clientRequestId)
          : undefined;
      return {
        id,
        text: conversationContentText(entry.input.content),
        origin: 'portal',
        promptSource: 'human',
        enqueuedAtMs: entry.enqueuedAtMs,
        ...(entry.lastError === undefined
          ? {}
          : { lastErrorMessage: entry.lastError }),
        hasAttachments: (entry.input.cloudAttachments?.length ?? 0) > 0,
        attachmentEditsPreservePayload: true,
        // Editing pauses an editable local delivery; in-flight rows need a hold.
        editLockAdvisory: inFlight
          ? view.queuedEditHoldSupported !== true
          : !isEditableDelivery(entry),
        editLocked:
          entry.status === 'accepted'
            ? false
            : rebound ||
              entry.input.retryUncertain === true ||
              (entry.status !== 'posting' &&
                entry.attempts > 0 &&
                !(
                  entry.status === 'failed' &&
                  entry.lastErrorCode === 'continuation_failed'
                )),
        forceLocked:
          entry.status === 'accepted'
            ? false
            : rebound ||
              (entry.status !== 'failed' && entry.status !== 'uncertain'),
        ...(entry.status === 'failed' || entry.status === 'uncertain'
          ? { retryable: true }
          : {}),
        turnPhase,
        ...(supersedesUserMessageId === undefined
          ? {}
          : { supersedesUserMessageId }),
        ...(delivering ? { delivering: true } : {}),
      };
    });
  return [...accepted, ...local];
}

function queueTarget(entryId: string): string | null {
  if (!entryId.startsWith(REQUEST_ENTRY_PREFIX)) return null;
  try {
    return decodeURIComponent(entryId.slice(REQUEST_ENTRY_PREFIX.length));
  } catch {
    return null;
  }
}

type QueueBindingCommands = Pick<
  ConversationBindingCommands,
  | 'retry'
  | 'editDelivery'
  | 'cancelDelivery'
  | 'reorderDelivery'
  | 'command'
  | 'createEditHold'
  | 'setDeliveryEditLock'
>;

interface QueueCommandState {
  readonly queuedEditHoldSupported?: boolean;
  readonly stateVersion: string | null;
  readonly activeExecution: { readonly turnId: string } | null;
  readonly acceptedTurnIdFor?: (clientRequestId: string) => string | undefined;
  readonly latestAcceptedStateVersion?: () => string | undefined;
  readonly deliveryStatus?: (clientRequestId: string) => DeliveryStatus | null;
  readonly canEditDelivery?: (clientRequestId: string) => boolean;
  /** Whether Run now runs the turn on the background work's kept settings. */
  readonly runsOnKeptSettings?: (turnId: string) => boolean;
  /** A queued turn's revision (CAN-5841); absent from an older Core. */
  readonly entryRevisionOf?: (turnId: string) => number | undefined;
}

interface QueueCommandOptions {
  readonly commands: QueueBindingCommands;
  readonly getState: () => QueueCommandState;
  readonly uuid: () => string;
  readonly onEditHoldLost?: (entryId: string) => void;
  readonly getExecutionState?: () => ExecutionState;
  /**
   * Notifies on every delivery change, so an open in-flight editor requests
   * its hold as soon as the turn is accepted rather than on Save.
   */
  readonly subscribe?: (listener: () => void) => () => void;
}

interface QueueEditor {
  readonly target: string;
  hold?: QueuedEditHoldClient;
  opening: Promise<void>;
  /** This editor paused the local delivery and must resume it once. */
  paused: boolean;
  /** The delivery was posted (here or by a sibling tab) while editing. */
  inFlight: boolean;
  /** The accepted turn this in-flight editor protects, once known. */
  turnId?: string;
  /** The accepted turn is held, or holds are unsupported (advisory). */
  protected: boolean;
  /** This live editor acquired a hold that it has not released or lost. */
  held: boolean;
  failure?: Error;
  closed: boolean;
  saving?: Promise<void>;
  readonly waiters: Set<{
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  }>;
}

/**
 * The queue facts Cancel, Edit and Send now read from `view`: the web core's
 * queue when it is current (CAN-6509), else the store's.
 */
export function queueCommandStateOf(
  view: QueueSourceView &
    Pick<ConversationPresentationView, 'activeExecution' | 'localDeliveries'> &
    Partial<Pick<ConversationPresentationView, 'queuedEditHoldSupported'>>,
): QueueCommandState {
  const accepted = acceptedQueuedTurnsOf(view);
  const turnOf = (turnId: string) =>
    accepted.find((turn) => turn.turnId === turnId);
  const deliveryOf = (clientRequestId: string) =>
    view.localDeliveries.find(
      (entry) => entry.clientRequestId === clientRequestId,
    );
  return {
    // At or after the store's, when current.
    stateVersion: currentWebCoreQueue(view)?.stateVersion ?? view.stateVersion,
    queuedEditHoldSupported: view.queuedEditHoldSupported,
    activeExecution: view.activeExecution,
    acceptedTurnIdFor: (clientRequestId) =>
      accepted.find((turn) => turn.clientRequestId === clientRequestId)
        ?.turnId ?? deliveryOf(clientRequestId)?.acceptedTurnId,
    latestAcceptedStateVersion: () =>
      view.localDeliveries.reduce<string | undefined>((latest, entry) => {
        if (
          entry.status !== 'accepted' ||
          entry.acceptedStateVersion === undefined
        ) {
          return latest;
        }
        return latest === undefined ||
          BigInt(entry.acceptedStateVersion) > BigInt(latest)
          ? entry.acceptedStateVersion
          : latest;
      }, undefined),
    deliveryStatus: (clientRequestId) =>
      deliveryOf(clientRequestId)?.status ?? null,
    canEditDelivery: (clientRequestId) => {
      const entry = deliveryOf(clientRequestId);
      return entry !== undefined && isEditableDelivery(entry);
    },
    runsOnKeptSettings: (turnId) => turnOf(turnId)?.runsOnKeptSettings === true,
    entryRevisionOf: (turnId) => turnOf(turnId)?.revision,
  };
}

const NOT_EDITABLE_NOTICE = 'This message is no longer available to edit.';
const EDIT_STILL_CHECKING_NOTICE = 'The earlier save is still being checked.';

function editHoldFailure(error: unknown): Error {
  const code =
    error instanceof ConversationTransportError
      ? error.coreError?.code
      : undefined;
  return new Error(
    code === 'TURN_EDIT_HELD'
      ? 'This message is already being edited.'
      : code === 'TURN_NOT_QUEUED'
        ? NOT_EDITABLE_NOTICE
        : "Couldn't hold this message for editing. Try again.",
  );
}

interface AcceptedCommandAttempt {
  readonly turnId: string;
  readonly operation: 'edit' | 'cancel' | 'promote';
  readonly input: ConversationCommandInput;
  readonly hold?: QueuedEditHoldClient;
  readonly entryId?: string;
}

/** A replay ended with a known outcome, so its attempt is no longer pending. */
function isDefinitiveCommandFailure(error: unknown): boolean {
  return (
    error instanceof ConversationCommandRecoveredError ||
    (error instanceof ConversationTransportError &&
      !error.stale &&
      !isUncertainEditFailure(error))
  );
}

export interface ConversationV2QueueCommands {
  setEditLock(entryId: string, locked: boolean): Promise<void>;
  /** A row has an open editor in this tab. */
  readonly isEditing: (entryId: string) => boolean;
  /**
   * Closes every editor. Binding replacement and revocation pass
   * `notifyLostHolds` so editors that held their turn report the loss.
   */
  dispose(options?: { readonly notifyLostHolds?: boolean }): void;
  edit(entryId: string, content: unknown): Promise<void>;
  cancel(entryId: string): Promise<void>;
  reorder(entryId: string, beforeEntryId: string | null): Promise<void>;
  force(
    entryId: string,
  ): Promise<
    | { readonly kind: 'submitted' }
    | { readonly kind: 'stale-interrupt' }
    | { readonly kind: 'unavailable' }
  >;
}

export function createConversationV2QueueCommands({
  commands,
  getState,
  uuid,
  onEditHoldLost,
  getExecutionState,
  subscribe,
}: QueueCommandOptions): ConversationV2QueueCommands {
  const uncertainAttempts = new Map<string, AcceptedCommandAttempt>();
  // Each command's request until it settles, its queue re-read with it, by
  // the same key: the host gives up at its own bound while the request may
  // still be out, and the person must see whether it landed before an edit
  // goes again (CAN-7196).
  const unsettled = new Map<
    string,
    { readonly settled: Promise<unknown>; queueRead?: QueueRead }
  >();
  const holdUntil = (
    key: string,
    settled: Promise<unknown>,
    queueRead?: QueueRead,
  ): { queueRead?: QueueRead } => {
    const entry: { readonly settled: Promise<unknown>; queueRead?: QueueRead } =
      {
        settled,
        ...(queueRead === undefined ? {} : { queueRead }),
      };
    unsettled.set(key, entry);
    void settled.then(() => {
      if (unsettled.get(key) === entry) unsettled.delete(key);
    });
    return entry;
  };
  const editors = new Map<string, QueueEditor>();
  let unsubscribe: (() => void) | undefined;
  let disposed = false;
  const assertOpen = (): void => {
    if (disposed) throw new Error(NOT_EDITABLE_NOTICE);
  };

  const acceptedAttempt = (
    clientRequestId: string,
    turnId: string,
    operation: AcceptedCommandAttempt['operation'],
    content?: unknown,
    hold?: QueuedEditHoldClient,
  ): AcceptedCommandAttempt | null => {
    const key = `${operation}:${turnId}`;
    const existing = uncertainAttempts.get(key);
    if (
      existing !== undefined &&
      (operation !== 'edit' || Object.is(existing.input.content, content))
    ) {
      return existing;
    }
    const current = getState();
    const acceptedStateVersion = current.latestAcceptedStateVersion?.();
    const expectedStateVersion =
      current.stateVersion === null
        ? (acceptedStateVersion ?? null)
        : acceptedStateVersion !== undefined &&
            BigInt(acceptedStateVersion) > BigInt(current.stateVersion)
          ? acceptedStateVersion
          : current.stateVersion;
    if (expectedStateVersion === null) return null;
    let interruptTurnId: string | undefined;
    if (operation === 'promote' && current.activeExecution !== null) {
      const executionState = getExecutionState?.();
      if (executionState === undefined) return null;
      const execution = resolveRunningExecution(executionState);
      if (
        isUnavailable(execution) ||
        execution.turnId !== current.activeExecution.turnId
      )
        return null;
      interruptTurnId = execution.sourceKey;
    }
    const entryRevision = current.entryRevisionOf?.(turnId);
    const attempt = {
      turnId,
      operation,
      hold,
      input: {
        commandId: uuid(),
        expectedStateVersion,
        ...(operation === 'edit' ? { content } : {}),
        ...(hold === undefined ? {} : { holdId: hold.beginSave() }),
        ...(interruptTurnId !== undefined ? { interruptTurnId } : {}),
        ...(entryRevision === undefined ? {} : { entryRevision }),
        ...(operation === 'promote' &&
        interruptTurnId === undefined &&
        current.runsOnKeptSettings?.(turnId) === true
          ? { runOnKeptSettings: true }
          : {}),
      },
    } satisfies AcceptedCommandAttempt;
    uncertainAttempts.set(key, attempt);
    return attempt;
  };

  const executeAccepted = async (
    attempt: AcceptedCommandAttempt,
  ): Promise<void> => {
    const key =
      attempt.entryId === undefined
        ? `${attempt.operation}:${attempt.turnId}`
        : `edit:${attempt.entryId}`;
    assertOpen();
    const request = commands.command(
      attempt.turnId,
      attempt.operation,
      attempt.input,
    );
    // A late answer that waits on its queue read keeps the entry held until
    // that read is in, though the host has given up on the request.
    let held: { queueRead?: QueueRead } = {};
    held = holdUntil(
      key,
      request.then(
        () => undefined,
        (error: unknown) => {
          if (
            !(error instanceof ConversationTransportError) ||
            error.queueRead === undefined
          )
            return undefined;
          held.queueRead = error.queueRead;
          return error.queueRead.shown;
        },
      ),
    );
    try {
      await boundedEditRequest(
        request,
        conversationRequestBound(attempt.operation),
        attempt.input.commandId,
      );
      uncertainAttempts.delete(key);
      attempt.hold?.saved();
    } catch (error) {
      // An answer that never came may still have applied: nothing sends it
      // again on its own (CAN-7196). The attempt stays, so pressing it again
      // goes under the same key and revision, unless Core refused it for its
      // ended hold: then no attempt landed or can, so the next press starts
      // afresh while the notice still says it couldn't confirm.
      if (
        error instanceof ConversationCommandRecoveredError ||
        !isUncertainEditFailure(error) ||
        (error instanceof ConversationTransportError && error.holdGone)
      )
        uncertainAttempts.delete(key);
      // Its queue couldn't be read again: nothing goes until a read is in.
      if (
        error instanceof ConversationTransportError &&
        error.queueRead !== undefined
      )
        holdUntil(key, error.queueRead.shown, error.queueRead);
      await attempt.hold?.release();
      throw error;
    }
  };

  const reconcile = async (entryId: string): Promise<void> => {
    // Its request is still out, or its queue re-read, whether or not an
    // attempt is kept: nothing goes again.
    const waiting = unsettled.get(`edit:${entryId}`);
    if (waiting !== undefined)
      throw new ConversationTransportError(EDIT_STILL_CHECKING_NOTICE, {
        uncertain: true,
        retryable: true,
        ...(waiting.queueRead === undefined
          ? {}
          : { queueRead: waiting.queueRead }),
      });
    const pending = uncertainAttempts.get(`edit:${entryId}`);
    if (pending === undefined) return;
    await executeAccepted(pending);
  };
  const settle = (editor: QueueEditor): void => {
    if (editor.waiters.size === 0) return;
    const error = editor.closed
      ? new Error(EDIT_HOLD_LOST_NOTICE)
      : editor.failure;
    if (error === undefined && !editor.protected) return;
    const waiters = [...editor.waiters];
    editor.waiters.clear();
    for (const waiter of waiters) {
      if (error === undefined) waiter.resolve();
      else waiter.reject(error);
    }
  };
  const resumeDelivery = (editor: QueueEditor): void => {
    if (!editor.paused) return;
    editor.paused = false;
    commands.setDeliveryEditLock(editor.target, false);
  };
  const closeEditor = (entryId: string, editor: QueueEditor): void => {
    if (editors.get(entryId) === editor) editors.delete(entryId);
    if (editors.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
    if (editor.closed) return;
    editor.closed = true;
    editor.held = false;
    settle(editor);
    resumeDelivery(editor);
  };
  const protect = (
    entryId: string,
    editor: QueueEditor,
    turnId: string,
  ): void => {
    if (editor.turnId !== undefined) return;
    // Reserve before anything below can notify and re-enter the watcher.
    editor.turnId = turnId;
    if (getState().queuedEditHoldSupported !== true) {
      editor.protected = true;
      settle(editor);
      return;
    }
    let hold: QueuedEditHoldClient;
    try {
      hold = commands.createEditHold(turnId, () => {
        editor.held = false;
        if (!disposed && editors.get(entryId) === editor) {
          editor.failure = new Error(EDIT_HOLD_LOST_NOTICE);
          settle(editor);
          onEditHoldLost?.(entryId);
        }
      });
    } catch (error) {
      editor.failure = editHoldFailure(error);
      settle(editor);
      return;
    }
    editor.hold = hold;
    hold.acquire().then(
      () => {
        // A cancelled editor's late hold is released, never used.
        if (editor.closed || editor.failure !== undefined) {
          void hold.release();
          return;
        }
        editor.held = true;
        editor.protected = true;
        settle(editor);
      },
      (error: unknown) => {
        if (editor.closed) return;
        editor.failure = editHoldFailure(error);
        settle(editor);
      },
    );
  };
  /** Follows a local or in-flight editor's delivery through fresh state. */
  const observe = (entryId: string, editor: QueueEditor): void => {
    if (
      editor.closed ||
      editor.failure !== undefined ||
      (!editor.paused && !editor.inFlight)
    ) {
      return;
    }
    const current = getState();
    const turnId = current.acceptedTurnIdFor?.(editor.target);
    if (editor.turnId !== undefined) {
      if (
        turnId !== editor.turnId ||
        current.activeExecution?.turnId === editor.turnId
      ) {
        editor.failure = new Error(NOT_EDITABLE_NOTICE);
        editor.held = false;
        settle(editor);
        void editor.hold?.release();
      }
      return;
    }
    if (turnId !== undefined) {
      editor.inFlight = true;
      resumeDelivery(editor);
      protect(entryId, editor, turnId);
      return;
    }
    const status = current.deliveryStatus?.(editor.target) ?? null;
    if (status === 'posting') {
      // Posted by a sibling tab: this tab's copy is obsolete from here on.
      editor.inFlight = true;
      resumeDelivery(editor);
      return;
    }
    if (!editor.inFlight && (status === 'queued' || status === 'failed')) {
      return;
    }
    // Failed, uncertain or gone after it left this tab: never edit or resend.
    editor.failure = new Error(NOT_EDITABLE_NOTICE);
    resumeDelivery(editor);
    settle(editor);
  };
  const watch = (): void => {
    if (unsubscribe !== undefined || subscribe === undefined || disposed) {
      return;
    }
    unsubscribe = subscribe(() => {
      for (const [entryId, editor] of [...editors]) observe(entryId, editor);
    });
  };
  const openEditor = (entryId: string): Promise<void> => {
    assertOpen();
    const existing = editors.get(entryId);
    if (existing !== undefined) return existing.opening;
    const target = queueTarget(entryId);
    if (target === null) return Promise.reject(new Error(NOT_EDITABLE_NOTICE));
    const editor: QueueEditor = {
      target,
      opening: Promise.resolve(),
      paused: false,
      inFlight: false,
      protected: false,
      held: false,
      closed: false,
      waiters: new Set(),
    };
    editors.set(entryId, editor);
    const open = async (): Promise<void> => {
      const local = getState();
      if (
        !uncertainAttempts.has(`edit:${entryId}`) &&
        local.acceptedTurnIdFor?.(target) === undefined
      ) {
        const status = local.deliveryStatus?.(target);
        if (status === 'queued' || status === 'failed') {
          if (local.canEditDelivery?.(target) === false)
            throw new Error(NOT_EDITABLE_NOTICE);
          // Pause before yielding, so delivery cannot start while editing.
          editor.paused = true;
          commands.setDeliveryEditLock(target, true);
        } else if (status === 'posting') {
          editor.inFlight = true;
        }
        if (editor.paused || editor.inFlight) {
          watch();
          observe(entryId, editor);
          if (editor.failure !== undefined) throw editor.failure;
          return;
        }
      }
      // Resolve the exact earlier command before minting any new acquisition.
      const reconciling = uncertainAttempts.has(`edit:${entryId}`);
      try {
        await reconcile(entryId);
      } catch (error) {
        // A definitive outcome settled the earlier command, so reopening can
        // continue against fresh state. A still-uncertain one blocks it.
        if (
          uncertainAttempts.has(`edit:${entryId}`) ||
          !isDefinitiveCommandFailure(error)
        )
          throw error;
      }
      assertOpen();
      if (editors.get(entryId) !== editor)
        throw new Error(EDIT_HOLD_LOST_NOTICE);
      const current = getState();
      const turnId = current.acceptedTurnIdFor?.(target);
      const status = current.deliveryStatus?.(target);
      // A settled replay cannot make a departed or now-running turn editable.
      if (
        (reconciling && turnId === undefined) ||
        (turnId !== undefined && current.activeExecution?.turnId === turnId)
      )
        throw new Error(NOT_EDITABLE_NOTICE);
      if (
        turnId === undefined &&
        status !== undefined &&
        status !== 'queued' &&
        status !== 'failed'
      ) {
        throw new Error(NOT_EDITABLE_NOTICE);
      }
      if (turnId !== undefined && current.queuedEditHoldSupported === true) {
        editor.hold = commands.createEditHold(turnId, () => {
          editor.held = false;
          if (!disposed && editors.get(entryId) === editor)
            onEditHoldLost?.(entryId);
        });
        try {
          await editor.hold.acquire();
        } catch (error) {
          throw editHoldFailure(error);
        }
      }
      assertOpen();
      if (editors.get(entryId) !== editor)
        throw new Error(EDIT_HOLD_LOST_NOTICE);
      if (editor.hold !== undefined) editor.held = true;
    };
    editor.opening = open().catch((error: unknown) => {
      closeEditor(entryId, editor);
      editor.hold?.dispose();
      throw error;
    });
    return editor.opening;
  };
  /** Waits until an in-flight editor's accepted turn is held, or fails. */
  const awaitProtection = async (editor: QueueEditor): Promise<void> => {
    if (editor.turnId === undefined && subscribe === undefined) {
      // Nothing would report the acceptance this Save needs to wait for.
      throw new Error(EDIT_HOLD_LOST_NOTICE);
    }
    await new Promise<void>((resolve, reject) => {
      editor.waiters.add({ resolve, reject });
      settle(editor);
    });
  };
  const save = async (
    entryId: string,
    editor: QueueEditor,
    target: string,
    content: unknown,
  ): Promise<void> => {
    observe(entryId, editor);
    if (editor.failure !== undefined) throw editor.failure;
    if (editor.paused && !editor.inFlight) {
      if (getState().canEditDelivery?.(target) === false)
        throw new Error(NOT_EDITABLE_NOTICE);
      // Apply the edit before resuming, so only the edited text is sent.
      commands.editDelivery(target, content);
      closeEditor(entryId, editor);
      return;
    }
    if (editor.inFlight) {
      await awaitProtection(editor);
      assertOpen();
      if (editor.closed || editors.get(entryId) !== editor)
        throw new Error(EDIT_HOLD_LOST_NOTICE);
      observe(entryId, editor);
      if (editor.failure !== undefined) throw editor.failure;
    }
    let current: QueueEditor | undefined = editor;
    let turnId = editor.turnId ?? getState().acceptedTurnIdFor?.(target);
    if (
      turnId !== undefined &&
      getState().queuedEditHoldSupported === true &&
      editor.hold === undefined
    ) {
      // Local delivery became accepted while the editor was open. Upgrade at
      // save time; never mutate its obsolete outbox copy after an await.
      closeEditor(entryId, editor);
      await openEditor(entryId);
      current = editors.get(entryId);
      turnId = getState().acceptedTurnIdFor?.(target);
    }
    assertOpen();
    if (current === undefined) throw new Error(EDIT_HOLD_LOST_NOTICE);
    if (turnId === undefined) {
      const status = getState().deliveryStatus?.(target);
      if (
        current.hold !== undefined ||
        current.inFlight ||
        (status !== undefined && status !== 'queued' && status !== 'failed')
      )
        throw new Error(EDIT_HOLD_LOST_NOTICE);
      commands.editDelivery(target, content);
      closeEditor(entryId, current);
      return;
    }
    const attempt = acceptedAttempt(
      target,
      turnId,
      'edit',
      content,
      current.hold,
    );
    if (attempt === null) throw new Error(NOT_EDITABLE_NOTICE);
    // Index uncertain edits by stable row identity, even if the turn leaves
    // the queue before a response can be reconciled.
    uncertainAttempts.delete(`edit:${turnId}`);
    const editAttempt = { ...attempt, entryId };
    uncertainAttempts.set(`edit:${entryId}`, editAttempt);
    try {
      await executeAccepted(editAttempt);
    } finally {
      closeEditor(entryId, current);
    }
  };
  return {
    setEditLock: async (entryId, locked) => {
      if (locked) return openEditor(entryId);
      const editor = editors.get(entryId);
      if (editor === undefined) return;
      closeEditor(entryId, editor);
      await editor.hold?.release();
    },
    isEditing: (entryId) => editors.has(entryId),
    dispose(options): void {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      unsubscribe = undefined;
      const lost: string[] = [];
      for (const [entryId, editor] of [...editors]) {
        // Decide before cleanup clears the editor's hold state.
        if (
          options?.notifyLostHolds === true &&
          editor.held &&
          !editor.closed &&
          editor.failure === undefined
        )
          lost.push(entryId);
        try {
          closeEditor(entryId, editor);
        } catch {
          // The binding is already gone, and its pauses with it.
        }
        editor.hold?.dispose();
      }
      editors.clear();
      uncertainAttempts.clear();
      unsettled.clear();
      for (const entryId of lost) onEditHoldLost?.(entryId);
    },
    async edit(entryId, content) {
      assertOpen();
      const saving = editors.get(entryId)?.saving;
      if (saving !== undefined) return saving;
      const target = queueTarget(entryId);
      if (target === null) throw new Error(NOT_EDITABLE_NOTICE);
      const pending = uncertainAttempts.get(`edit:${entryId}`);
      if (pending !== undefined) {
        await reconcile(entryId);
        if (Object.is(pending.input.content, content)) return;
      }
      await openEditor(entryId);
      const editor = editors.get(entryId);
      if (editor === undefined) throw new Error(EDIT_HOLD_LOST_NOTICE);
      // One Save per editor: a repeated click cannot issue a second edit.
      if (editor.saving !== undefined) return editor.saving;
      const completion = save(entryId, editor, target, content);
      editor.saving = completion;
      try {
        await completion;
      } finally {
        if (editor.saving === completion) editor.saving = undefined;
      }
    },
    async cancel(entryId) {
      assertOpen();
      const target = queueTarget(entryId);
      if (target === null) return;
      const turnId = getState().acceptedTurnIdFor?.(target);
      if (turnId === undefined) {
        // Remove the delivery before resuming it, so it is never sent.
        commands.cancelDelivery(target);
        const editor = editors.get(entryId);
        if (editor !== undefined) {
          closeEditor(entryId, editor);
          void editor.hold?.release();
        }
        return;
      }
      const attempt = acceptedAttempt(target, turnId, 'cancel');
      if (attempt !== null) {
        await executeAccepted(attempt);
        const editor = editors.get(entryId);
        editor?.hold?.saved();
        if (editor !== undefined) closeEditor(entryId, editor);
      }
    },
    async reorder(entryId, beforeEntryId) {
      assertOpen();
      const target = queueTarget(entryId);
      const beforeTarget =
        beforeEntryId === null ? null : queueTarget(beforeEntryId);
      if (
        target === null ||
        (beforeEntryId !== null && beforeTarget === null) ||
        getState().acceptedTurnIdFor?.(target) !== undefined ||
        (beforeTarget !== null &&
          getState().acceptedTurnIdFor?.(beforeTarget) !== undefined)
      ) {
        return;
      }
      commands.reorderDelivery(target, beforeTarget);
    },
    async force(entryId) {
      assertOpen();
      const target = queueTarget(entryId);
      if (target === null) return { kind: 'unavailable' };
      const turnId = getState().acceptedTurnIdFor?.(target);
      if (turnId === undefined) {
        const status = getState().deliveryStatus?.(target) ?? null;
        if (status !== 'failed' && status !== 'uncertain') {
          return { kind: 'unavailable' };
        }
        commands.retry(target);
        return { kind: 'submitted' };
      }
      let attempt = acceptedAttempt(target, turnId, 'promote');
      if (attempt === null) return { kind: 'unavailable' };
      for (let resends = 0; ; resends += 1) {
        try {
          await executeAccepted(attempt);
          return { kind: 'submitted' };
        } catch (error) {
          // With no turn to interrupt, a newer state version cannot change
          // what Run now means. Core moves it on every few seconds while
          // background work runs, and it can move again before the recovered
          // promote lands, so the promote goes again on each recovered state,
          // a bounded number of times, unless a turn has started since: the
          // user never chose to interrupt it.
          // A Run now Core no longer holds the first attempt of is stale
          // intent: it stops at the reload (CAN-7196).
          if (
            resends >= MAX_PROMOTE_RESENDS ||
            !(error instanceof ConversationCommandRecoveredError) ||
            error.code !== 'CONVERSATION_VERSION_CONFLICT' ||
            error.reason === 'retry_expired' ||
            attempt.input.interruptTurnId !== undefined ||
            getState().activeExecution !== null
          )
            throw error;
          const retry = acceptedAttempt(target, turnId, 'promote');
          if (retry === null) throw error;
          attempt = retry;
        }
      }
    },
  };
}
