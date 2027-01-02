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

export type ChatPairingCheck = (() => boolean) & {
  readonly confirm?: () => Promise<boolean>;
};

export type ChatSendBeforeCommitCheck = () => void;

export class ChatSendCommitRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatSendCommitRefusedError';
  }
}

export const CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this send.';

export const CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this answer.';

export const CHAT_ANSWER_WAIT_CLOSED_MESSAGE =
  'This question is no longer waiting for an answer.';

export const SIDEBAR_CHANGE_AUTHORIZATION_REVOKED_MESSAGE =
  'The paired session no longer authorizes this change.';

export class ChatSendAuthorizationRevokedError extends Error {
  constructor(message = CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE) {
    super(message);
    this.name = 'ChatSendAuthorizationRevokedError';
  }
}

export class TerminalDeliveryRefusedError extends Error {
  constructor() {
    super('This chat runs in a terminal on that computer.');
    this.name = 'TerminalDeliveryRefusedError';
  }
}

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

export async function confirmChatPairing(
  canCommit: ChatPairingCheck | undefined,
): Promise<void> {
  if (canCommit?.confirm) await canCommit.confirm();
  assertChatPairingAuthorized(canCommit);
}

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
  checkCurrentDispatch(
    authorization: AuthorizedChatDispatch,
  ): ChatDispatchAuthorizationCheck;
  revoke(authorization: AuthorizedChatDispatch): void;
}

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
      readonly queueEntryId?: string;
      readonly queueRowUnsaved?: true;
    }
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
            readonly committedRowId?: string;
            readonly rowUnsaved?: true;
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

export function getChatDispatchOutcomeAction(
  outcome: ChatDispatchOutcome,
  currentOwner?: Pick<TurnOwnershipRecord, 'token' | 'operationEpoch'> | null,
): ChatDispatchQueueAction {
  if (
    currentOwner === null ||
    (currentOwner &&
      (currentOwner.token !== outcome.dispatchOwner ||
        currentOwner.operationEpoch !== outcome.operationEpoch))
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
        ...(outcome.queueRowUnsaved && { rowUnsaved: true as const }),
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
