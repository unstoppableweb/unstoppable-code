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
  pendingSecretUseOf,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingSettlement,
  type CoreApprovalPendingPresentation,
} from '@canopy/protocol/canopy-core';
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
import { asksForDaemonTurn, hideForDaemonTurn } from './daemon-turn-requests';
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
  onEnd(): void;
}

interface SharedSubscription {
  refs: number;
  ended: boolean;
  readonly watchers: Map<string, ApprovalEventWatcher>;
  ready: Promise<() => void>;
}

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

export class ApprovalRequestEndedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ApprovalRequestEndedError';
  }
}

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
    title: clampCardText(title),
    ...(description !== undefined
      ? { description: clampCardText(description) }
      : {}),
    ...(target !== undefined ? { suggestedTarget: target } : {}),
  };
}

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
      return pendingSecretUseOf(details);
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

type ApprovalTurnPauseReporter = (
  scope: { projectId: string; worktreeId: string; chatId: string },
  type: 'PauseOpened' | 'PauseClosed',
  ownerId: string,
) => Promise<void>;

let turnPauseReporter: ApprovalTurnPauseReporter | null = null;

export function setApprovalTurnPauseReporter(
  reporter: ApprovalTurnPauseReporter | null,
): void {
  turnPauseReporter = reporter;
}

function settledDecisionOf(
  requestId: string,
  decision: CoreApprovalPendingDecision,
): ApprovalPromptDecision {
  return (
    forwardedApprovalDecision(requestId, decision) ??
    fromProtocolDecision(decision)
  );
}

async function shownEventOf(
  asked: PendingApprovalPresentation,
): Promise<PendingApprovalPresentation> {
  const { title, description, details, suggestedTarget, ...rest } = asked;
  const text = { title, description, details };
  const shown = await hideForDaemonTurn(asked, text);
  const rule = { suggestedTarget };
  const holdsValue = (await hideForDaemonTurn(asked, rule)) !== rule;
  if (shown === text && !holdsValue) return asked;
  return {
    ...rest,
    title: shown.title,
    ...(shown.description !== undefined && { description: shown.description }),
    details: shown.details,
    ...(suggestedTarget !== undefined && !holdsValue && { suggestedTarget }),
  };
}

export async function requestApprovalDecision(asked: {
  sessionKey: string;
  event: PendingApprovalPresentation;
  getWindow: () => SendableBrowserWindow | null;
  localWindowOnly?: boolean;
  revalidate: () => Promise<ApprovalRevalidation>;
  onAwaitingUser?: () => void;
  onRegistered?: (requestId: string) => void;
  timeoutMs?: number;
}): Promise<ApprovalBridgeResult> {
  const options = asksForDaemonTurn(asked.event)
    ? { ...asked, event: await shownEventOf(asked.event) }
    : asked;
  const { projectId, worktreeId, chatId } = options.event;

  if (
    !isChatClientPresenceAttached() ||
    !windowClientPresence(options.getWindow).attached()
  ) {
    throw new ApprovalRequestEndedError('approval_no_client');
  }

  const requestId: string = randomUUID();
  const abort = new AbortController();
  const chatScope = { projectId, worktreeId, chatId };
  const pauseOwnerId = `approval:${requestId}`;
  const pausesTurn =
    options.event.timerPauseOwnerId === undefined &&
    options.event.surface !== 'non-chat';
  const authorityRevisionAtStart = getApprovalAuthorityRevision();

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
  settledByBroker.catch(() => undefined);
  let pauseOpened = false;
  let parked = false;
  let shown = false;
  let withdrawn = false;
  try {
    const host: ApprovalPendingHost = await selectApprovalPendingHost();
    bindPendingApprovalHost(requestId, host);
    if (abort.signal.aborted) {
      throw new ApprovalRequestEndedError(
        String(abort.signal.reason ?? 'cancelled'),
      );
    }
    abort.signal.addEventListener(
      'abort',
      () => {
        const reason = String(abort.signal.reason ?? 'cancelled').slice(0, 256);
        void host.cancel(requestId, reason).catch(() => {});
      },
      { once: true },
    );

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
    parked = true;
    getExecutionObservabilityIngest().pauseChatTurn(
      projectId,
      worktreeId,
      chatId,
    );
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
      const opened = await host.open({
        requestId,
        presentation: protocolPresentationOf(options.event),
        sessionKey: options.sessionKey,
        timeoutMs: options.timeoutMs ?? null,
        delivery: 'events',
        desktopOnly: options.localWindowOnly ?? false,
        signal: abort.signal,
      });
      result =
        opened.state === 'open'
          ? await Promise.race([settledByBroker, aborted])
          : opened;
    } catch (error) {
      if (error instanceof ApprovalRequestEndedError) throw error;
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
    throw new ApprovalRequestEndedError('approval_unknown_settlement');
  } finally {
    unsubEvents?.();
    markApprovalSettled(requestId);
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
