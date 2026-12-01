import type { PendingApprovalView } from '@canopy/core-runtime/node/agent/approvals';
import type {
  ChatWaitKind,
  ChatWaitScope,
} from '@canopy/core-runtime/node/agent/waits';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
  ApprovalSecretInputRequest,
} from '@canopy/desktop-shared/types';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { getDesktopApprovalBroker } from './approval-broker';
import { sameApprovalRuleTarget } from './approval-decision-validation';

// Pending tool approvals are owned by the core approval broker (CAN-4129).
// These adapters keep the names the IPC handlers, the approval session and
// the busy-session checks already use.

export interface PendingApprovalIdentity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function subscribePendingApprovalChanges(
  listener: (identity: PendingApprovalIdentity) => void,
): () => void {
  let active = true;
  const notify = ({
    kind,
    scope,
  }: {
    kind: ChatWaitKind;
    scope: ChatWaitScope | null;
  }): void => {
    if (kind !== 'approval' || !scope) return;
    // The lifecycle opens before the broker registers its pending view.
    queueMicrotask(() => {
      if (!active) return;
      try {
        listener({
          projectId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          chatId: scope.chatId,
        });
      } catch {
        // A summary subscriber must not interrupt approval delivery or settling.
      }
    });
  };
  const unsubscribe = getDesktopChatWaits().observe({
    opened: notify,
    settled: notify,
  });
  return () => {
    active = false;
    unsubscribe();
  };
}

export function hasPendingApprovalForChat(
  identity: PendingApprovalIdentity,
): boolean {
  return getDesktopApprovalBroker()
    .pending()
    .some(
      ({ scope }) =>
        scope.workspaceId === identity.projectId &&
        scope.worktreeId === identity.worktreeId &&
        scope.chatId === identity.chatId,
    );
}

export interface ApprovalResponder {
  /** Stable id of the answering sender, for replay detection. */
  readonly id: string;
  /** The sender and the window it acts for (`approvalOwnersFor`). */
  readonly owners: readonly object[];
  /**
   * A remote controller's bridge answers (CAN-7865): it settles only a
   * chat's approval, with the rule the host builds (`remoteDecision`).
   */
  readonly remote?: boolean;
}

// One-use secret consumers stay out of the replayable card presentation.
const secretConsumers = new Map<string, (secret: string) => void>();

function pendingView(
  requestId: string,
): PendingApprovalView<ApprovalRequestEvent> | undefined {
  return getDesktopApprovalBroker()
    .pending()
    .find((view) => view.requestId === requestId);
}

function scopeOf(identity: PendingApprovalIdentity): {
  workspaceId: string;
  worktreeId: string;
  chatId: string;
} {
  return {
    workspaceId: identity.projectId,
    worktreeId: identity.worktreeId,
    chatId: identity.chatId,
  };
}

function isSecretInputAllow(
  requestId: string,
  decision: ApprovalPromptDecision,
): boolean {
  return (
    decision.behavior === 'allow' &&
    pendingView(requestId)?.presentation.secretInput !== undefined
  );
}

/**
 * What a remote controller's answer may settle (CAN-7865), or null to refuse
 * it. Only an approval that belongs to a chat: a non-chat prompt, such as a
 * cloud MCP server's reach-back, is answered only on this computer. Never a
 * project or global rule, and a session rule is built from the request
 * itself: a target the caller sends must name the same thing, and a request
 * with no rule to offer refuses it. A secret prompt only fails closed: a
 * Deny once, never an Allow or a rule.
 */
function remoteDecision(
  requestId: string,
  decision: ApprovalPromptDecision,
): ApprovalPromptDecision | null {
  if (decision.scope === 'project' || decision.scope === 'global') return null;
  const request = pendingView(requestId)?.presentation;
  // Settled already: the broker only replays this responder's own accepted
  // answer and settles nothing, so a retry gets its earlier result.
  if (!request) return decision;
  if (request.surface === 'non-chat') return null;
  if (
    request.secretInput !== undefined &&
    (decision.behavior !== 'deny' || decision.scope !== 'once')
  )
    return null;
  if (decision.scope === 'once') return decision;
  const target = request.suggestedTarget;
  if (
    target === undefined ||
    (decision.target !== undefined &&
      !sameApprovalRuleTarget(decision.target, target))
  )
    return null;
  return { ...decision, target };
}

/** Open requests these owners may answer, each with its current policy revision. */
export function pendingApprovalRequests(
  owners: readonly object[],
): ApprovalRequestEvent[] {
  return getDesktopApprovalBroker()
    .pending()
    .filter((view) => {
      try {
        return view.port.accepts(owners);
      } catch {
        return false;
      }
    })
    .map((view) => ({
      ...view.presentation,
      requestId: view.requestId,
      policyRevision: view.policyRevision,
    }));
}

/** True while an approval of this session is open on the chat wait lifecycle. */
export function hasPendingApprovalForSession(sessionKey: string): boolean {
  return getDesktopApprovalBroker().hasPendingForOwner(sessionKey);
}

export function hasPendingApprovalsForSession(sessionKey: string): boolean {
  return getDesktopApprovalBroker().hasPendingForOwner(sessionKey);
}

/** A client's answer: true when it settled the request or repeats the answer that did. */
export function resolveApproval(
  requestId: string,
  decision: ApprovalPromptDecision,
  responder: ApprovalResponder,
  identity: PendingApprovalIdentity,
  policyRevision: number | undefined,
): boolean {
  // A secret-input card is allowed only with its secret.
  if (isSecretInputAllow(requestId, decision)) return false;
  const settled =
    responder.remote === true ? remoteDecision(requestId, decision) : decision;
  if (settled === null) return false;
  return (
    getDesktopApprovalBroker().respond({
      requestId,
      scope: scopeOf(identity),
      responderId: responder.id,
      responder: responder.owners,
      policyRevision: policyRevision ?? null,
      decision: settled,
    }).status !== 'refused'
  );
}

/** Host release (CAN-3083): the session key is the authorization. */
export function resolveApprovalFromMain(
  requestId: string,
  sessionKey: string,
  decision: ApprovalPromptDecision,
): boolean {
  if (isSecretInputAllow(requestId, decision)) return false;
  return getDesktopApprovalBroker().resolveFromHost(
    requestId,
    sessionKey,
    decision,
  );
}

export function cancelApproval(requestId: string, reason: string): boolean {
  secretConsumers.delete(requestId);
  return getDesktopApprovalBroker().cancel(requestId, reason);
}

export function rejectAllApprovalsForSession(
  sessionKey: string,
  reason = 'session_destroyed',
): void {
  getDesktopApprovalBroker().cancelForOwner(sessionKey, reason);
}

/** One-use callback for a pending secret-input card, kept out of its presentation. */
export function registerApprovalSecretConsumer(
  requestId: string,
  consumer: (secret: string) => void,
): boolean {
  if (
    pendingView(requestId)?.presentation.secretInput === undefined ||
    secretConsumers.has(requestId)
  ) {
    return false;
  }
  secretConsumers.set(requestId, consumer);
  return true;
}

/**
 * A secret submission is the card's allow: it goes through the broker like
 * any client allow (current revision, eligible sender, first valid answer),
 * and the secret reaches its consumer only once the broker accepted it.
 */
export function resolveApprovalSecretInput(
  request: ApprovalSecretInputRequest,
  responder: ApprovalResponder,
): boolean {
  const consume = secretConsumers.get(request.requestId);
  if (
    !consume ||
    pendingView(request.requestId)?.presentation.secretInput?.bindingId !==
      request.bindingId
  ) {
    return false;
  }
  const result = getDesktopApprovalBroker().respond({
    requestId: request.requestId,
    scope: scopeOf(request),
    responderId: responder.id,
    responder: responder.owners,
    policyRevision: request.policyRevision ?? null,
    decision: { behavior: 'allow', scope: 'once' },
  });
  if (result.status !== 'accepted') return false;
  secretConsumers.delete(request.requestId);
  consume(request.secret);
  return true;
}
