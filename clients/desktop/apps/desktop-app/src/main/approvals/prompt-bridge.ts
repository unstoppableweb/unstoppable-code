import { randomUUID } from 'node:crypto';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals/approval-requests';
import {
  IPC_CHANNELS,
  type ApprovalPromptDecision,
  type ApprovalRuleTarget,
} from '@canopy/desktop-shared/types';
import {
  CORE_APPROVAL_PENDING_TEXT_MAX,
  CoreApprovalRuleTargetSchema,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingSettlement,
  type CoreApprovalPendingPresentation,
  type WorkerAgentTurnWaitResolution,
} from '@canopy/protocol/canopy-core';
import type { ChatTurnWaitEvent } from '../agent-runs/turn-runs';
import { isChatClientPresenceAttached } from '../chat-waits/desktop-chat-waits';
import { windowClientPresence } from '../lib/window-client-presence';
import {
  sendToWindowDetailed,
  type SendableBrowserWindow,
} from '../lib/window-send';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getAttentionTracker } from '../services/attention-tracker';
import {
  selectApprovalPendingHost,
  type ApprovalPendingHost,
} from '../canopy-runtime/daemon-approval-pending-route';
import {
  bindPendingApprovalHost,
  callApprovalSecretConsumer,
  forwardedApprovalDecision,
  fromProtocolDecision,
  markApprovalDelivered,
  markApprovalOpened,
  markApprovalSettled,
  registerPendingApproval,
  type PendingApprovalPresentation,
} from './pending-approvals';
import { getApprovalAuthorityRevision } from './rule-revisions';

interface ApprovalEventWatcher {
  onEvent(item: CoreApprovalPendingEventItem): void;
  /** The shared stream ended (the broker went away); nothing more arrives. */
  onEnd(): void;
}

interface SharedSubscription {
  refs: number;
  ended: boolean;
  readonly watchers: Map<string, ApprovalEventWatcher>;
  ready: Promise<() => void>;
}

// One core.approval.pending.events subscription per broker and worktree,
// shared by every request main has open there and fanned out by request id
// (CAN-9909).
const approvalEventSubscriptions = new Map<string, SharedSubscription>();

function approvalSubscriptionKey(
  host: ApprovalPendingHost,
  projectId: string,
  worktreeId: string,
): string {
  return `${host.kind}\0${projectId}\0${worktreeId}`;
}

async function watchApprovalEvents(
  host: ApprovalPendingHost,
  identity: { projectId: string; worktreeId: string },
  requestId: string,
  watcher: ApprovalEventWatcher,
): Promise<() => void> {
  const key = approvalSubscriptionKey(
    host,
    identity.projectId,
    identity.worktreeId,
  );
  let entry = approvalEventSubscriptions.get(key);
  if (!entry || entry.ended) {
    const created: SharedSubscription = {
      refs: 0,
      ended: false,
      watchers: new Map(),
      ready: Promise.resolve(() => undefined),
    };
    const end = (): void => {
      if (created.ended) return;
      created.ended = true;
      if (approvalEventSubscriptions.get(key) === created) {
        approvalEventSubscriptions.delete(key);
      }
      for (const each of Array.from(created.watchers.values())) each.onEnd();
    };
    created.ready = host.openEvents({
      projectId: identity.projectId,
      worktreeId: identity.worktreeId,
      chatId: null,
      onEvent: (item) => {
        created.watchers.get(item.requestId)?.onEvent(item);
      },
      onEnd: end,
    });
    created.ready.catch(() => {
      created.ended = true;
      if (approvalEventSubscriptions.get(key) === created) {
        approvalEventSubscriptions.delete(key);
      }
    });
    approvalEventSubscriptions.set(key, created);
    entry = created;
  }
  const shared = entry;
  shared.refs += 1;
  shared.watchers.set(requestId, watcher);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    shared.watchers.delete(requestId);
    shared.refs -= 1;
    if (shared.refs > 0) return;
    if (approvalEventSubscriptions.get(key) === shared) {
      approvalEventSubscriptions.delete(key);
    }
    shared.ended = true;
    void shared.ready.then(
      (close) => close(),
      () => undefined,
    );
  };
  try {
    await shared.ready;
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

export type ApprovalBridgeResult =
  | {
      readonly kind: 'decision';
      readonly decision: ApprovalPromptDecision;
      readonly by: 'client' | 'host';
    }
  | { readonly kind: 'policy_denied' }
  | { readonly kind: 'revalidation_failed' };

/** The request was cancelled, expired or failed; `message` is the reason. */
export class ApprovalRequestEndedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ApprovalRequestEndedError';
  }
}

/**
 * The protocol presentation of a desktop card. A desktop file-write target
 * names a path where the protocol names a root and pattern, so it is not
 * sent, nor is the Always allow offer, which only main's answer check reads
 * (CAN-9953); main keeps the full card and shows that one.
 */
function protocolPresentationOf(
  event: PendingApprovalPresentation,
): CoreApprovalPendingPresentation {
  const {
    suggestedTarget,
    offersBotAlwaysAllow,
    title,
    description,
    details,
    ...rest
  } = event;
  void offersBotAlwaysAllow;
  const target = protocolSuggestedTarget(suggestedTarget);
  return {
    ...rest,
    details: portableDetailsOf(details),
    // The broker's copy is bounded; the window gets main's full card.
    title: clampCardText(title),
    ...(description !== undefined
      ? { description: clampCardText(description) }
      : {}),
    ...(target !== undefined ? { suggestedTarget: target } : {}),
  };
}

/**
 * The broker's copy of the card details without host filesystem paths
 * (`command.cwd`, `file-write.path`, `tool.path`, and `agent-secret-use`
 * `cwd`/`path`). Main's own card keeps them; the protocol DTO stays portable.
 */
function portableDetailsOf(
  details: PendingApprovalPresentation['details'],
): CoreApprovalPendingPresentation['details'] {
  switch (details.kind) {
    case 'command':
      return {
        kind: 'command',
        command: details.command,
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
      };
    case 'file-write':
      return {
        kind: 'file-write',
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : {}),
        ...(details.change !== undefined ? { change: details.change } : {}),
        ...(details.itemId !== undefined ? { itemId: details.itemId } : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
      };
    case 'tool':
      return {
        kind: 'tool',
        toolName: details.toolName,
        ...(details.displayPath !== undefined
          ? { displayPath: details.displayPath }
          : {}),
        ...(details.inputSummary !== undefined
          ? { inputSummary: details.inputSummary }
          : {}),
        ...(details.reason !== undefined ? { reason: details.reason } : {}),
        ...(details.presentation !== undefined
          ? { presentation: details.presentation }
          : {}),
        ...(details.facts !== undefined ? { facts: details.facts } : {}),
      };
    case 'agent-secret-use':
      return {
        kind: 'agent-secret-use',
        tool: details.tool,
        ...(details.command !== undefined ? { command: details.command } : {}),
        secretNames: details.secretNames,
      };
    default:
      return details;
  }
}

function clampCardText(text: string): string {
  if (text.length <= CORE_APPROVAL_PENDING_TEXT_MAX) return text;
  let end = CORE_APPROVAL_PENDING_TEXT_MAX - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function protocolSuggestedTarget(
  target: ApprovalRuleTarget | undefined,
): CoreApprovalPendingPresentation['suggestedTarget'] {
  if (target === undefined) return undefined;
  const parsed = CoreApprovalRuleTargetSchema.safeParse(target);
  return parsed.success ? parsed.data : undefined;
}

type ApprovalTurnWaitReporter = (
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  event: ChatTurnWaitEvent,
) => boolean;

let turnWaitReporter: ApprovalTurnWaitReporter | null = null;

/**
 * Reports each approval wait on the chat's live turn run (CAN-4129): set by
 * `installApprovalTurnWaits`, which the desktop runtime calls at startup.
 */
export function setApprovalTurnWaitReporter(
  reporter: ApprovalTurnWaitReporter | null,
): void {
  turnWaitReporter = reporter;
}

/** Opens or closes a pause on the turn of the chat a card waits in. */
type ApprovalTurnPauseReporter = (
  scope: { projectId: string; worktreeId: string; chatId: string },
  type: 'PauseOpened' | 'PauseClosed',
  ownerId: string,
) => Promise<void>;

let turnPauseReporter: ApprovalTurnPauseReporter | null = null;

/**
 * CAN-9963: marks a chat's turn paused while its card waits, so every window
 * shows the chat blocked, not only the one the card is in. It is recorded
 * before the card shows and released before the decision returns, as the
 * approval service does for its own. Unlike there, a pause that can't be
 * recorded never decides the card: these cards also ask in chats with no
 * canonical tab. The reporter settles either way. Set by
 * `installApprovalTurnWaits`.
 */
export function setApprovalTurnPauseReporter(
  reporter: ApprovalTurnPauseReporter | null,
): void {
  turnPauseReporter = reporter;
}

/** CAN-4128 D12: a request that ended without an answer ended as a cancellation. */
function turnWaitResolutionOf(
  result: CoreApprovalPendingSettlement | null,
): WorkerAgentTurnWaitResolution {
  if (result === null) return 'cancelled';
  switch (result.state) {
    case 'allowed':
      return 'answered';
    case 'denied':
      return result.by === 'policy' ? 'cancelled' : 'answered';
    case 'expired':
      return 'expired';
    case 'cancelled':
    case 'failed':
      return 'cancelled';
  }
}

/** The decision main forwarded when it settled the request, else the daemon's. */
function settledDecisionOf(
  requestId: string,
  decision: CoreApprovalPendingDecision,
): ApprovalPromptDecision {
  return (
    forwardedApprovalDecision(requestId, decision) ??
    fromProtocolDecision(decision)
  );
}

/**
 * Opens a tool-approval request on the daemon broker and waits for it to
 * settle (CAN-6995 S4). Nothing here allows a tool: only a decision the
 * broker accepted is returned as one.
 */
export async function requestApprovalDecision(options: {
  sessionKey: string;
  event: PendingApprovalPresentation;
  getWindow: () => SendableBrowserWindow | null;
  localWindowOnly?: boolean;
  revalidate: () => Promise<ApprovalRevalidation>;
  onAwaitingUser?: () => void;
  /** Called synchronously once the request is open, before it is delivered. */
  onRegistered?: (requestId: string) => void;
  timeoutMs?: number;
}): Promise<ApprovalBridgeResult> {
  const { projectId, worktreeId, chatId } = options.event;
  const turnScope = { workspaceId: projectId, worktreeId, chatId };

  // A request whose own window is absent at open is denied, as before the
  // broker: pipeline and worker sessions have no window to show it in.
  if (
    !isChatClientPresenceAttached() ||
    !windowClientPresence(options.getWindow).attached()
  ) {
    throw new ApprovalRequestEndedError('approval_no_client');
  }

  const requestId: string = randomUUID();
  const abort = new AbortController();
  // The approval service pauses the turn itself, fail closed, and names its
  // pause; a card outside a chat has no turn to pause.
  const chatScope = { projectId, worktreeId, chatId };
  const pauseOwnerId = `approval:${requestId}`;
  const pausesTurn =
    options.event.timerPauseOwnerId === undefined &&
    options.event.surface !== 'non-chat';
  // Before the host is chosen: a rule saved while it is chosen is checked
  // below, as one saved while the request is set up.
  const authorityRevisionAtStart = getApprovalAuthorityRevision();

  // The card shown is main's own (desktop rule targets intact), at the
  // daemon's revision. An undelivered send keeps the request open but is not
  // a delivery, so no allow is accepted until a later send reaches the window.
  const sendCard = (policyRevision: number): boolean => {
    try {
      return sendToWindowDetailed(
        options.getWindow(),
        IPC_CHANNELS.approvalRequest,
        { ...options.event, requestId, policyRevision },
      ).delivered;
    } catch {
      return false;
    }
  };

  registerPendingApproval({
    requestId,
    sessionKey: options.sessionKey,
    presentation: options.event,
    getWindow: options.getWindow,
    localWindowOnly: options.localWindowOnly ?? false,
    revalidate: options.revalidate,
    redeliver: sendCard,
    // Registered at once, so a cancel while the host is chosen reaches it.
    host: null,
    abort,
  });

  let unsubEvents: (() => void) | undefined;
  let result: CoreApprovalPendingSettlement | null = null;
  let settledResolve: (
    settlement: CoreApprovalPendingSettlement,
  ) => void = () => undefined;
  let settledReject: (error: Error) => void = () => undefined;
  const settledByBroker = new Promise<CoreApprovalPendingSettlement>(
    (resolve, reject) => {
      settledResolve = resolve;
      settledReject = reject;
    },
  );
  // Observed below; a request that never reaches open must not leave an
  // unhandled rejection behind.
  settledByBroker.catch(() => undefined);
  let pauseOpened = false;
  let waitOpened = false;
  let parked = false;
  let shown = false;
  let withdrawn = false;
  try {
    // The request stays on this broker, daemon or in process, until it
    // settles. Nothing is open while it is chosen.
    const host: ApprovalPendingHost = await selectApprovalPendingHost();
    bindPendingApprovalHost(requestId, host);
    if (abort.signal.aborted) {
      throw new ApprovalRequestEndedError(
        String(abort.signal.reason ?? 'cancelled'),
      );
    }
    // Forward cancelApproval() calls to the daemon broker.
    abort.signal.addEventListener(
      'abort',
      () => {
        const reason = String(abort.signal.reason ?? 'cancelled').slice(0, 256);
        void host.cancel(requestId, reason).catch(() => {});
      },
      { once: true },
    );

    // This request's events arrive on the worktree's shared subscription,
    // registered before the open so none is missed: deliveries and
    // withdrawals go to its window, and its settlement ends the wait.
    try {
      unsubEvents = await watchApprovalEvents(
        host,
        { projectId, worktreeId },
        requestId,
        {
          onEnd: () => {
            settledReject(
              new ApprovalRequestEndedError('approval_unavailable'),
            );
          },
          onEvent: (event) => {
            if (event.kind === 'settled') {
              settledResolve(event.settlement);
            } else if (event.kind === 'deliver') {
              shown = true;
              markApprovalDelivered(
                requestId,
                event.policyRevision,
                sendCard(event.policyRevision),
              );
            } else {
              withdrawn = true;
              sendToWindowDetailed(
                options.getWindow(),
                IPC_CHANNELS.approvalCancelled,
                { requestId },
              );
            }
          },
        },
      );
    } catch {
      // Without the subscription nothing could reach the window or report
      // the settlement: end the request unanswered.
      throw new ApprovalRequestEndedError('approval_unavailable');
    }
    if (abort.signal.aborted) {
      throw new ApprovalRequestEndedError(
        String(abort.signal.reason ?? 'cancelled'),
      );
    }

    if (pausesTurn) {
      pauseOpened = true;
      await turnPauseReporter?.(chatScope, 'PauseOpened', pauseOwnerId);
    }

    // Policy that changed while the request was being set up is checked
    // here; after `markApprovalOpened` the revise verdicts cover it.
    markApprovalOpened(requestId);
    if (getApprovalAuthorityRevision() !== authorityRevisionAtStart) {
      let verdict: ApprovalRevalidation;
      try {
        verdict = await options.revalidate();
      } catch {
        verdict = 'failed';
      }
      if (verdict === 'deny') return { kind: 'policy_denied' };
      if (verdict === 'failed') return { kind: 'revalidation_failed' };
    }
    if (abort.signal.aborted) {
      throw new ApprovalRequestEndedError(
        String(abort.signal.reason ?? 'cancelled'),
      );
    }

    options.onRegistered?.(requestId);
    options.onAwaitingUser?.();
    waitOpened = (turnWaitReporter ?? ((): boolean => false))(turnScope, {
      kind: 'wait_opened',
      waitId: requestId,
      waitKind: 'approval',
    });
    parked = true;
    getExecutionObservabilityIngest().pauseChatTurn(
      projectId,
      worktreeId,
      chatId,
    );
    // The turn is now parked on a human decision; raise the cloud attention
    // signal with the card's own summary (CAN-3195).
    getAttentionTracker().mark({
      projectId,
      worktreeId,
      chatId,
      state: 'needs_input',
      reason: 'tool_approval',
      sourceId: `approval:${requestId}`,
      detail: options.event.title,
    });

    const aborted = new Promise<never>((_, reject) => {
      const end = (): void => {
        reject(
          new ApprovalRequestEndedError(
            String(abort.signal.reason ?? 'cancelled'),
          ),
        );
      };
      if (abort.signal.aborted) end();
      else abort.signal.addEventListener('abort', end, { once: true });
    });
    aborted.catch(() => undefined);
    try {
      // `events` delivery: the broker holds the request, main holds no call
      // while it waits, and the settlement arrives on the subscription.
      const opened = await host.open({
        requestId,
        presentation: protocolPresentationOf(options.event),
        sessionKey: options.sessionKey,
        timeoutMs: options.timeoutMs ?? null,
        delivery: 'events',
        signal: abort.signal,
      });
      result =
        opened.state === 'open'
          ? await Promise.race([settledByBroker, aborted])
          : opened;
    } catch (error) {
      if (error instanceof ApprovalRequestEndedError) throw error;
      // A cancelled call ends with its own reason; anything else (the daemon
      // unreachable, the connection lost) ends the request unanswered.
      throw new ApprovalRequestEndedError(
        abort.signal.aborted
          ? String(abort.signal.reason ?? 'cancelled')
          : 'approval_unavailable',
      );
    }
    if (result.state === 'allowed' && result.secret !== null) {
      callApprovalSecretConsumer(requestId, result.secret);
    }
    switch (result.state) {
      case 'allowed':
        return {
          kind: 'decision',
          decision: settledDecisionOf(requestId, result.decision),
          by: result.by,
        };
      case 'denied':
        if (result.by === 'policy') {
          return result.reason === 'policy_denied'
            ? { kind: 'policy_denied' }
            : { kind: 'revalidation_failed' };
        }
        return {
          kind: 'decision',
          decision:
            result.decision !== undefined
              ? settledDecisionOf(requestId, result.decision)
              : { behavior: 'deny', scope: 'once' },
          by: result.by,
        };
      case 'cancelled':
        throw new ApprovalRequestEndedError(result.reason);
      case 'expired':
        throw new ApprovalRequestEndedError('approval_timeout');
      case 'failed':
        throw new ApprovalRequestEndedError(
          result.reason === 'no_client' ? 'approval_no_client' : result.reason,
        );
    }
    // Unreachable for a schema-valid settlement; fail closed otherwise.
    throw new ApprovalRequestEndedError('approval_unknown_settlement');
  } finally {
    unsubEvents?.();
    markApprovalSettled(requestId);
    // The daemon withdraws a card it settled; one main stopped waiting for
    // (cancelled, or the daemon lost) is withdrawn here. A host release is
    // never withdrawn: the auto-resolved notice replaces the card.
    const releasedByHost =
      (result?.state === 'allowed' || result?.state === 'denied') &&
      result.by === 'host';
    if (shown && !withdrawn && !releasedByHost) {
      sendToWindowDetailed(
        options.getWindow(),
        IPC_CHANNELS.approvalCancelled,
        {
          requestId,
        },
      );
    }
    if (waitOpened) {
      turnWaitReporter?.(turnScope, {
        kind: 'wait_resolved',
        waitId: requestId,
        resolution: turnWaitResolutionOf(result),
      });
    }
    if (parked) {
      getExecutionObservabilityIngest().resumeChatTurn(
        projectId,
        worktreeId,
        chatId,
      );
      getAttentionTracker().clear(
        projectId,
        worktreeId,
        chatId,
        `approval:${requestId}`,
      );
    }
    if (pauseOpened)
      await turnPauseReporter?.(chatScope, 'PauseClosed', pauseOwnerId);
  }
}
