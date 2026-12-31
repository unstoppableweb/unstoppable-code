/** Process-local dispatch capabilities; never serialized or accepted from clients. */
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { ChatTurnStateScope } from './chat-turn-state-handoff';
import {
  evaluateTurnAdmission,
  type TurnOwnershipRecord,
} from './chat-turn-phase';
import {
  getChatTurnOwnership,
  type ChatTurnOwnershipSnapshot,
} from './chat-turn-ownership';

export type ChatDispatchKind = 'ordinary';

/** Live pairing check carried with a remote send or queue action (CAN-7877). */
export type ChatPairingCheck = () => boolean;

/**
 * Host-only synchronous check run inside a chat send or creation commit
 * boundary (with no awaited work between the check and the commit). Throws
 * {@link ChatSendCommitRefusedError} when the caller's source is held (for
 * example an automation rollback hold), leaving nothing written and avoiding
 * remote-pairing side effects.
 */
export type ChatSendBeforeCommitCheck = () => void;

export class ChatSendCommitRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatSendCommitRefusedError';
  }
}

export const CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this send.';

/** A refused answer or dismissal; the question stays open for this computer. */
export const CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this answer.';

/**
 * A refused blocking answer: its provider stopped waiting (the question
 * expired, or its session ended) before the answer committed, so nothing was
 * saved and the provider never receives it (CAN-8168).
 */
export const CHAT_ANSWER_WAIT_CLOSED_MESSAGE =
  'This question is no longer waiting for an answer.';

/** A paired main window's sidebar edit whose pairing went (CAN-8093). */
export const SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this change.';

export class ChatSendAuthorizationRevokedError extends Error {
  constructor(message = CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE) {
    super(message);
    this.name = 'ChatSendAuthorizationRevokedError';
  }
}

/**
 * Delivery refused another computer's plan implementation because this
 * computer's managed terminal runs the chat (CAN-8775). It is final, and its
 * prompt stays as a failed turn with this reason.
 */
export class TerminalDeliveryRefusedError extends Error {
  constructor() {
    super('This chat runs in a terminal on that computer.');
    this.name = 'TerminalDeliveryRefusedError';
  }
}

/**
 * A same-id replay of a send whose prompt the queue removed after a refusal
 * (CAN-7877). It can never be sent, so the queue retires its row, as for a
 * revoked remote row, instead of retrying it.
 */
export class ChatSendPromptWithdrawnError extends Error {
  constructor() {
    super('This message was withdrawn. Send it again.');
    this.name = 'ChatSendPromptWithdrawnError';
  }
}

export function assertChatPairingAuthorized(
  canCommit: ChatPairingCheck | undefined,
  message?: string,
): void {
  if (canCommit?.() === false) {
    throw new ChatSendAuthorizationRevokedError(message);
  }
}

/**
 * A provider event's commit held to its sender's pairing (CAN-7877): spread
 * into `ingestProviderEvent`, it refuses the commit once the pairing is gone.
 * With no check (a local send) it adds nothing.
 */
export function pairingCheckAtPublish(
  canCommit: ChatPairingCheck | undefined,
): {
  beforePublish?: () => void;
} {
  return canCommit
    ? { beforePublish: (): void => assertChatPairingAuthorized(canCommit) }
    : {};
}

/**
 * The provider handoff of a send held to its sender's pairing (CAN-7877): the
 * last check before anything leaves this computer. A refused check throws and
 * `send` never runs; with no check (a local send) `send` runs as before.
 */
export function handOffWithPairingCheck<Result>(
  canCommit: ChatPairingCheck | undefined,
  send: () => Result,
): Result {
  assertChatPairingAuthorized(canCommit);
  return send();
}

/**
 * A paired main window's sidebar edit whose pairing went (CAN-8093): an
 * expected refusal with its own fixed copy, so stable IPC carries its
 * sentence instead of reporting a defect or generic input copy.
 */
export function assertSidebarChangeAuthorized(
  canCommit: ChatPairingCheck | undefined,
): void {
  if (canCommit?.() === false)
    throw classifyError(
      new ChatSendAuthorizationRevokedError(
        SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
      ),
      'input.remote_sidebar_change_refused',
    );
}

/**
 * A remote controller's Summary Refresh, held to its pairing (CAN-8903): the
 * run it starts here is a model run on this computer's credits.
 */
export function assertSummaryRefreshAuthorized(
  canCommit: ChatPairingCheck | undefined,
): void {
  if (canCommit?.() === false)
    throw classifyError(
      new ChatSendAuthorizationRevokedError(
        SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
      ),
      'input.remote_summary_refresh_refused',
    );
}

/** A remote controller's tracked plan change, held to its pairing (CAN-8632). */
export function assertPlanChangeAuthorized(
  canCommit: ChatPairingCheck | undefined,
): void {
  if (canCommit?.() === false)
    throw classifyError(
      new ChatSendAuthorizationRevokedError(
        SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE,
      ),
      'input.remote_plan_change_refused',
    );
}

/** A symbol registry must validate this value; structural shape is not authority. */
export interface AuthorizedChatDispatch {
  readonly authorizationToken: symbol;
  readonly scope: ChatTurnStateScope;
  readonly dispatchOwner: symbol;
  readonly userMessageId: string;
  readonly operationEpoch: number;
  readonly kind: ChatDispatchKind;
  readonly canDispatch?: ChatPairingCheck;
  readonly beforeCommit?: ChatSendBeforeCommitCheck;
}

export type ChatDispatchAuthorizationCheck =
  | { readonly kind: 'authorized'; readonly ownership: TurnOwnershipRecord }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'unknown-token'
        | 'consumed'
        | 'stale-owner'
        | 'scope-mismatch'
        | 'pairing-revoked';
    };

export interface ChatDispatchAuthorizationPort {
  issue(
    scope: ChatTurnStateScope,
    ownership: TurnOwnershipRecord & {
      readonly kind: 'dispatch';
      readonly userMessageId: string;
    },
    canDispatch?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): AuthorizedChatDispatch;
  consume(
    authorization: AuthorizedChatDispatch,
    target: ChatTurnStateScope & { readonly userMessageId: string },
  ): ChatDispatchAuthorizationCheck;
  /** Consume's authority check again, after it; it never consumes. */
  checkCurrentDispatch(
    authorization: AuthorizedChatDispatch,
  ): ChatDispatchAuthorizationCheck;
  revoke(authorization: AuthorizedChatDispatch): void;
}

/** S5 returns this to S2a; acceptance is not a durable provider start. */
export type ChatDispatchOutcome = {
  readonly dispatchOwner: symbol;
  readonly operationEpoch: number;
} & (
  | { readonly kind: 'accepted' }
  | {
      readonly kind: 'parked';
      readonly blockedByTurnId: string;
      readonly receiptGeneration: number;
      readonly promptCommitted: boolean;
      /** CAN-9909 D3: the row its parker already committed, first in line. */
      readonly queueEntryId?: string;
    }
  /**
   * CAN-9909 D3: a daemon launch already durable, its hand-off not yet
   * known: the queue keeps D and neither restores the row nor settles it.
   */
  | { readonly kind: 'held' }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'cancelled'
        | 'authorization'
        | 'deleted'
        | 'policy'
        | 'provider-refused';
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
      readonly providerStart: 'not-started' | 'uncertain' | 'started';
    }
);

/** Host-only synchronous seam: all operations run under per-chat serialization. */
export interface ChatDispatchAuthorizationHost {
  getSnapshot(scope: ChatTurnStateScope): ChatTurnOwnershipSnapshot;
}

interface AuthorizationEntry {
  readonly authorization: AuthorizedChatDispatch;
  readonly serviceEpoch: symbol;
  readonly canDispatch?: ChatPairingCheck;
  readonly beforeCommit?: ChatSendBeforeCommitCheck;
  consumed: boolean;
}

type DispatchOwnership = TurnOwnershipRecord & {
  readonly kind: 'dispatch';
  readonly userMessageId: string;
};

function sameScope(
  left: ChatTurnStateScope,
  right: ChatTurnStateScope,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.worktreeId === right.worktreeId &&
    left.chatId === right.chatId
  );
}

function findOwner(
  snapshot: ChatTurnOwnershipSnapshot,
  token: symbol,
): TurnOwnershipRecord | undefined {
  return [...snapshot.dispatchOwners, ...snapshot.stopOwners].find(
    (owner) => owner.token === token,
  );
}

/** Tokens are object-identity capabilities as well as symbol-registry entries. */
export class ChatDispatchAuthorizationRegistry implements ChatDispatchAuthorizationPort {
  private readonly entries = new Map<symbol, AuthorizationEntry>();

  constructor(private readonly host: ChatDispatchAuthorizationHost) {}

  public issue(
    scope: ChatTurnStateScope,
    ownership: DispatchOwnership,
    canDispatch?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): AuthorizedChatDispatch {
    const snapshot = this.host.getSnapshot(scope);
    const installed = findOwner(snapshot, ownership.token);
    if (
      !sameScope(snapshot.scope, scope) ||
      snapshot.operationEpoch !== ownership.operationEpoch ||
      installed?.kind !== 'dispatch' ||
      installed.operationEpoch !== ownership.operationEpoch ||
      installed.userMessageId !== ownership.userMessageId ||
      installed.turnId !== ownership.turnId ||
      installed.reason !== ownership.reason ||
      evaluateTurnAdmission({ ...snapshot, callerToken: ownership.token })
        .kind !== 'allow'
    ) {
      throw new Error(
        'Dispatch authorization requires an installed, admitted owner',
      );
    }
    return this.register(
      scope,
      ownership,
      'ordinary',
      snapshot.serviceEpoch,
      canDispatch,
      beforeCommit,
    );
  }

  public consume(
    authorization: AuthorizedChatDispatch,
    target: ChatTurnStateScope & { readonly userMessageId: string },
  ): ChatDispatchAuthorizationCheck {
    const entry = this.entries.get(authorization.authorizationToken);
    if (!entry || entry.authorization !== authorization)
      return { kind: 'refused', reason: 'unknown-token' };
    if (entry.consumed) return { kind: 'refused', reason: 'consumed' };
    if (
      !sameScope(authorization.scope, target) ||
      authorization.userMessageId !== target.userMessageId
    )
      return { kind: 'refused', reason: 'scope-mismatch' };
    const check = this.checkCurrentDispatch(authorization);
    if (check.kind === 'authorized') entry.consumed = true;
    return check;
  }

  public checkCurrentDispatch(
    authorization: AuthorizedChatDispatch,
  ): ChatDispatchAuthorizationCheck {
    const entry = this.entries.get(authorization.authorizationToken);
    if (!entry || entry.authorization !== authorization)
      return { kind: 'refused', reason: 'unknown-token' };
    const snapshot = this.host.getSnapshot(authorization.scope);
    const owner = findOwner(snapshot, authorization.dispatchOwner);
    if (
      snapshot.serviceEpoch !== entry.serviceEpoch ||
      snapshot.operationEpoch !== authorization.operationEpoch ||
      !sameScope(snapshot.scope, authorization.scope) ||
      owner?.kind !== 'dispatch' ||
      owner.operationEpoch !== authorization.operationEpoch ||
      owner.userMessageId !== authorization.userMessageId
    )
      return { kind: 'refused', reason: 'stale-owner' };
    if (entry.canDispatch?.() === false)
      return { kind: 'refused', reason: 'pairing-revoked' };
    entry.beforeCommit?.();
    return { kind: 'authorized', ownership: owner };
  }

  public revoke(authorization: AuthorizedChatDispatch): void {
    if (
      this.entries.get(authorization.authorizationToken)?.authorization ===
      authorization
    ) {
      this.entries.delete(authorization.authorizationToken);
    }
  }

  private register(
    scope: ChatTurnStateScope,
    ownership: DispatchOwnership,
    kind: ChatDispatchKind,
    serviceEpoch: symbol,
    canDispatch?: ChatPairingCheck,
    beforeCommit?: ChatSendBeforeCommitCheck,
  ): AuthorizedChatDispatch {
    const authorization: AuthorizedChatDispatch = Object.freeze({
      authorizationToken: Symbol('chat dispatch authorization'),
      scope: Object.freeze({ ...scope }),
      dispatchOwner: ownership.token,
      userMessageId: ownership.userMessageId,
      operationEpoch: ownership.operationEpoch,
      kind,
      ...(canDispatch ? { canDispatch } : {}),
      ...(beforeCommit ? { beforeCommit } : {}),
    });
    this.entries.set(authorization.authorizationToken, {
      authorization,
      serviceEpoch,
      ...(canDispatch ? { canDispatch } : {}),
      ...(beforeCommit ? { beforeCommit } : {}),
      consumed: false,
    });
    return authorization;
  }
}

let dispatchAuthorization: ChatDispatchAuthorizationPort | undefined;
export function getChatDispatchAuthorization(): ChatDispatchAuthorizationPort {
  dispatchAuthorization ??= new ChatDispatchAuthorizationRegistry(
    getChatTurnOwnership(),
  );
  return dispatchAuthorization;
}

/** A dispatcher's typed non-acceptance; the queue's dispatch adapter returns its outcome. */
export class ChatDispatchOutcomeError extends Error {
  constructor(
    readonly outcome: Extract<
      ChatDispatchOutcome,
      { kind: 'refused' | 'parked' }
    >,
  ) {
    super(`Chat dispatch ${outcome.kind}`);
    this.name = 'ChatDispatchOutcomeError';
  }
}

/**
 * Consume a dispatch capability once, before any prompt, start or paid
 * preparation. Every dispatch carries one: the queue issues it to queued and
 * direct host dispatches alike (35c6a), so a missing one is refused.
 */
export function consumeDispatchAuthorization(
  authorization: AuthorizedChatDispatch | undefined,
  target: ChatTurnStateScope & { readonly userMessageId: string },
): void {
  if (!authorization)
    throw new Error('Chat dispatch requires an admitted capability.');
  throwIfRefused(
    authorization,
    getChatDispatchAuthorization().consume(authorization, target),
  );
}

/**
 * The consumed dispatch's authority, read again after an await and beside
 * each last pre-send check: a newer owner, operation or service epoch, a
 * revoked capability or pairing refuses as consumption does. Never consumes.
 */
export function assertCurrentDispatch(
  authorization: AuthorizedChatDispatch,
): void {
  throwIfRefused(
    authorization,
    getChatDispatchAuthorization().checkCurrentDispatch(authorization),
  );
}

function throwIfRefused(
  authorization: AuthorizedChatDispatch,
  check: ChatDispatchAuthorizationCheck,
): void {
  if (check.kind === 'authorized') return;
  if (check.reason === 'pairing-revoked')
    throw new ChatSendAuthorizationRevokedError();
  throw new ChatDispatchOutcomeError({
    kind: 'refused',
    reason: 'authorization',
    dispatchOwner: authorization.dispatchOwner,
    operationEpoch: authorization.operationEpoch,
  });
}

/**
 * The last pre-send verdict under this dispatch's owner (contracts §3): when a
 * wake turn started while the prompt was prepared, the prompt parks behind it.
 */
export function wakeParkingOutcome(
  authorization: AuthorizedChatDispatch,
): Extract<ChatDispatchOutcome, { kind: 'parked' }> | undefined {
  const snapshot = getChatTurnOwnership().getSnapshot(authorization.scope);
  const verdict = evaluateTurnAdmission({
    ...snapshot,
    callerToken: authorization.dispatchOwner,
  });
  if (verdict.kind !== 'blocked') return undefined;
  const wake = verdict.blockers.find(
    (blocker) =>
      blocker.kind === 'receipt-foreground' ||
      blocker.kind === 'committed-foreground',
  );
  if (!wake || !('turnId' in wake)) return undefined;
  return {
    kind: 'parked',
    blockedByTurnId: wake.turnId,
    receiptGeneration: snapshot.receipt?.generation ?? 0,
    // Every authorized dispatch path commits its prompt before this check.
    promptCommitted: true,
    dispatchOwner: authorization.dispatchOwner,
    operationEpoch: authorization.operationEpoch,
  };
}

type DispatchAttempt = Pick<
  ChatDispatchOutcome,
  'dispatchOwner' | 'operationEpoch'
>;
export type ChatDispatchQueueAction =
  | { readonly kind: 'ignore-stale' }
  | (DispatchAttempt &
      (
        | { readonly kind: 'retain-accepted-start' | 'retain-held' }
        | {
            readonly kind: 'durable-hand-back';
            readonly blockedByTurnId: string;
            readonly receiptGeneration: number;
            readonly promptCommitted: boolean;
            readonly preserveOriginalRow: true;
            readonly emitVisiblePrompt: false;
            readonly revokeAuthorization: true;
            readonly releaseOwnerAfter: 'hand-back-commit';
            /** D3: already durable under this id; restore it, write nothing. */
            readonly committedRowId?: string;
          }
        | {
            readonly kind: 'retire-after-refusal-commit';
            readonly reason: Extract<
              ChatDispatchOutcome,
              { kind: 'refused' }
            >['reason'];
            readonly revokeAuthorization: true;
          }
        | {
            readonly kind:
              | 'recover-undispatched'
              | 'retain-for-reconciliation'
              | 'settle-captured-turn';
            readonly error: unknown;
            readonly revokeAuthorization: true;
          }
      ));

/** Instructions only: the queue must await durable hand-back before releasing D. */
export function getChatDispatchOutcomeAction(
  outcome: ChatDispatchOutcome,
  currentOwner?: Pick<TurnOwnershipRecord, 'token' | 'operationEpoch'>,
): ChatDispatchQueueAction {
  if (
    currentOwner &&
    (currentOwner.token !== outcome.dispatchOwner ||
      currentOwner.operationEpoch !== outcome.operationEpoch)
  )
    return { kind: 'ignore-stale' };
  const attempt = {
    dispatchOwner: outcome.dispatchOwner,
    operationEpoch: outcome.operationEpoch,
  };
  switch (outcome.kind) {
    case 'accepted':
      return { kind: 'retain-accepted-start', ...attempt };
    case 'held':
      return { kind: 'retain-held', ...attempt };
    case 'parked':
      return {
        kind: 'durable-hand-back',
        ...attempt,
        blockedByTurnId: outcome.blockedByTurnId,
        receiptGeneration: outcome.receiptGeneration,
        promptCommitted: outcome.promptCommitted,
        preserveOriginalRow: true,
        emitVisiblePrompt: false,
        revokeAuthorization: true,
        releaseOwnerAfter: 'hand-back-commit',
        ...(outcome.queueEntryId !== undefined && {
          committedRowId: outcome.queueEntryId,
        }),
      };
    case 'refused':
      return {
        kind: 'retire-after-refusal-commit',
        ...attempt,
        reason: outcome.reason,
        revokeAuthorization: true,
      };
    case 'failed':
      return {
        kind:
          outcome.providerStart === 'not-started'
            ? 'recover-undispatched'
            : outcome.providerStart === 'uncertain'
              ? 'retain-for-reconciliation'
              : 'settle-captured-turn',
        ...attempt,
        error: outcome.error,
        revokeAuthorization: true,
      };
  }
}
