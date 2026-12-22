import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  boundManagedMessageSnapshot,
  ManagedMessageReceiptDecodeError,
  type ManagedMessageReceiptV2,
  type StoredManagedDelegationMessageResult,
} from '../../chat/delegation/managed-message-receipt-v2';
import { readMetadataOfValidatedRecord } from '../../chat/delegation/record-v3';
import type { StoredDelegation } from '../../chat/delegation/broker';
import {
  FileDelegationStorage,
  FileManagedDelegationMessageStorage,
  type StoredManagedDelegationMessageReceipt,
} from '../../chat/delegation/storage';
import { isValidId } from '../../identifiers';
import { isSavedWorktreeReference } from '../../w5/worktree-storage-keys';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MESSAGE_CHARS = 32_768;

export type DelegationMessageDeliveryOutcome =
  | {
      readonly kind: 'result';
      readonly result: StoredManagedDelegationMessageResult;
    }
  | { readonly kind: 'no_live_broker' };

export interface DelegationMessageSendInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly delegationId: string;
  readonly operation: 'follow_up' | 'steer' | 'interrupt';
  readonly message?: string;
  readonly operationId: string;
}

export interface DelegationMessageControlOptions {
  readonly delegationDirectory: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => string;
  /**
   * Validates scope admission and symlink-free ancestors before any storage
   * read or receipt directory creation (refuses custom Bots and symlinked
   * app-managed / workspace ancestors).
   */
  readonly validateScope: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<boolean>;
  readonly isScopeClosing: (directory: string) => boolean;
  /** The closing fence by worktree scope, checked before any await. */
  readonly isScopeKeyClosing?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => boolean;
  /**
   * An error to refuse a found delegation's message with before any receipt
   * is stored, when nothing can reach its live runner (no desktop owner).
   */
  readonly refuseWithoutBroker?: () => Error | undefined;
  /**
   * A typed refusal returned before creating a pending receipt when neither
   * the daemon nor the connected desktop host can deliver live messages.
   */
  readonly refuseUndeliverable?: () =>
    | StoredManagedDelegationMessageResult
    | undefined;
  readonly deliverToLiveBroker: (
    request: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly delegationId: string;
      readonly operation: 'follow_up' | 'steer' | 'interrupt';
      readonly message?: string;
      readonly operationId: string;
      readonly expectedStore: 'legacy' | 'stream';
    },
    signal: AbortSignal,
  ) => Promise<DelegationMessageDeliveryOutcome>;
}

function userMessageError(
  code: Extract<StoredManagedDelegationMessageResult, { ok: false }>['code'],
  error: string,
): StoredManagedDelegationMessageResult {
  return { ok: false, code, error };
}

function pendingManagedMessageResult(): StoredManagedDelegationMessageResult {
  return userMessageError(
    'busy',
    'The delegate message outcome is still pending.',
  );
}

/** Canonical SHA-256 request hash matching Electron main's receipt codec. */
function delegationMessageRequestHash(request: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly delegationId: string;
  readonly operation: 'follow_up' | 'steer' | 'interrupt';
  readonly message?: string;
}): string {
  const message =
    request.operation === 'interrupt' ? undefined : request.message;
  return createHash('sha256')
    .update(
      JSON.stringify([
        request.projectId,
        request.worktreeId,
        request.chatId,
        request.delegationId,
        request.operation,
        message,
      ]) ?? '',
    )
    .digest('hex');
}

function sameChatRecord(
  record: StoredDelegation,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
): boolean {
  return (
    record.parent.projectId === target.projectId &&
    isSavedWorktreeReference(
      target.projectId,
      target.worktreeId,
      record.parent.worktreeId,
    ) &&
    record.parent.chatId === target.chatId
  );
}

async function completeReceipt(
  storage: FileManagedDelegationMessageStorage,
  receipt: StoredManagedDelegationMessageReceipt,
  result: StoredManagedDelegationMessageResult,
): Promise<StoredManagedDelegationMessageResult> {
  try {
    if ('version' in receipt) {
      const complete: ManagedMessageReceiptV2 = {
        version: 2,
        codec: 'stream',
        operationId: receipt.operationId,
        requestHash: receipt.requestHash,
        status: 'complete',
        result: result.ok
          ? boundManagedMessageSnapshot(result.snapshot)
          : result,
      };
      await storage.commit(complete);
      return complete.result;
    }
    await storage.commit({
      operationId: receipt.operationId,
      requestHash: receipt.requestHash,
      status: 'complete',
      result,
    });
    return result;
  } catch {
    return pendingManagedMessageResult();
  }
}

/**
 * Authoritative durable message controller for `core.managedDelegation.message`
 * (CAN-9909). Persists versioned idempotency receipts in `user-messages/`,
 * enforces conflict detection on reused `operationId`, resolves persisted
 * records when no live broker is active, and dispatches live delivery through
 * the daemon runtime or proven owner channel.
 */
function delegationScopeKey(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

export class DelegationMessageController {
  private readonly locks = new Map<string, Promise<void>>();
  /** Sends per worktree scope, registered before their first await. */
  private readonly inFlight = new Map<string, Set<Promise<unknown>>>();

  /**
   * Awaits every send registered for the scope. Called after
   * `isScopeClosing(directory)` fences new sends, so no receipt read, live
   * delivery or receipt write outlives the scope's teardown.
   */
  async drain(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<void> {
    const scopeKey = delegationScopeKey(scope);
    for (;;) {
      const pending = this.inFlight.get(scopeKey);
      if (!pending || pending.size === 0) return;
      await Promise.allSettled(Array.from(pending));
    }
  }

  constructor(private readonly options: DelegationMessageControlOptions) {}

  async send(
    params: DelegationMessageSendInput,
    signal: AbortSignal,
  ): Promise<StoredManagedDelegationMessageResult> {
    if (
      !isValidId(params.projectId) ||
      !isValidId(params.worktreeId) ||
      !isValidId(params.chatId) ||
      !isValidId(params.delegationId) ||
      !UUID_RE.test(params.operationId)
    ) {
      return userMessageError(
        'invalid_request',
        'Invalid delegation message identity.',
      );
    }

    const messageText =
      typeof params.message === 'string' ? params.message : '';
    if (
      params.operation !== 'interrupt' &&
      (messageText.trim().length === 0 ||
        messageText.length > MAX_MESSAGE_CHARS)
    ) {
      return userMessageError(
        'invalid_request',
        `A non-empty message of at most ${String(MAX_MESSAGE_CHARS)} characters is required.`,
      );
    }

    // A send arriving while its scope closes is refused before any await, so
    // it cannot cross the closure (the directory check below still applies).
    if (this.options.isScopeKeyClosing?.(params) === true) {
      return userMessageError(
        'parent_unavailable',
        'This chat has no live delegation broker.',
      );
    }

    // Track the send from here, before its first await: scope.close drains
    // every send registered for the scope, including one still validating.
    const scopeKey = delegationScopeKey(params);
    let pending = this.inFlight.get(scopeKey);
    if (!pending) {
      pending = new Set();
      this.inFlight.set(scopeKey, pending);
    }
    const tracked = pending;
    const sending = this.sendAdmitted(params, messageText, signal);
    tracked.add(sending);
    try {
      return await sending;
    } finally {
      tracked.delete(sending);
      if (tracked.size === 0 && this.inFlight.get(scopeKey) === tracked) {
        this.inFlight.delete(scopeKey);
      }
    }
  }

  private async sendAdmitted(
    params: DelegationMessageSendInput,
    messageText: string,
    signal: AbortSignal,
  ): Promise<StoredManagedDelegationMessageResult> {
    // Admission and ancestor symlink verification must run before any
    // directory resolution or receipt storage read/write.
    let scopeAllowed = false;
    try {
      scopeAllowed = await this.options.validateScope({
        projectId: params.projectId,
        worktreeId: params.worktreeId,
      });
    } catch {
      scopeAllowed = false;
    }
    if (!scopeAllowed) {
      return userMessageError(
        'not_found',
        'The delegation was not found in this chat.',
      );
    }

    const operationId = params.operationId.toLowerCase();
    const requestHash = delegationMessageRequestHash(params);
    const baseDir = this.options.delegationDirectory({
      projectId: params.projectId,
      worktreeId: params.worktreeId,
    });
    if (this.options.isScopeClosing(baseDir)) {
      return userMessageError(
        'parent_unavailable',
        'This chat has no live delegation broker.',
      );
    }

    const receiptDir = join(baseDir, 'user-messages');
    const receiptStorage = new FileManagedDelegationMessageStorage(receiptDir);
    const lockKey = `${receiptDir}:${operationId}`;

    const admitted = this.withLock(lockKey, async () => {
      let existing: StoredManagedDelegationMessageReceipt | undefined;
      try {
        existing = await receiptStorage.loadReadOnly(operationId);
      } catch (error) {
        if (error instanceof ManagedMessageReceiptDecodeError) {
          return userMessageError(
            'failed',
            'The delegation message receipt is unavailable.',
          );
        }
        return userMessageError(
          'failed',
          'The delegation message receipt is unavailable.',
        );
      }

      if (existing) {
        if (existing.requestHash !== requestHash) {
          return userMessageError(
            'invalid_request',
            'An operation ID cannot be reused with different arguments.',
          );
        }
        if (existing.status === 'complete') {
          return existing.result
            ? structuredClone(existing.result)
            : userMessageError(
                'failed',
                'The delegation message receipt is invalid.',
              );
        }
        const pending = pendingManagedMessageResult();
        if (this.options.refuseUndeliverable?.()) return pending;
        return completeReceipt(receiptStorage, existing, pending);
      }

      // Neither host can deliver live messages (e.g. delegation_records is
      // daemon-owned before daemon live delegation exists): refuse every fresh
      // send after receipt replay and scope validation, before any receipt
      // write or host request.
      const undeliverable = this.options.refuseUndeliverable?.();
      if (undeliverable) return undeliverable;

      const runsStorage = new FileDelegationStorage(join(baseDir, 'runs'));
      let streamCodec = false;
      let found = false;
      try {
        const retained = await runsStorage.loadOne(params.delegationId);
        if (retained) {
          found = true;
          if (!sameChatRecord(retained, params)) {
            return userMessageError(
              'not_found',
              'The delegation was not found in this chat.',
            );
          }
          streamCodec =
            readMetadataOfValidatedRecord(retained)?.current.store === 'stream';
        }
      } catch {
        // Fail closed on corrupt or unreadable delegation records; never fall
        // back to the legacy receipt codec or dispatch live delivery.
        return userMessageError(
          'failed',
          'The delegation record is unavailable.',
        );
      }

      // Retryable, and no receipt is stored: the caller delivers it elsewhere.
      const refusal = found ? this.options.refuseWithoutBroker?.() : undefined;
      if (refusal) throw refusal;

      const receipt: StoredManagedDelegationMessageReceipt = streamCodec
        ? {
            version: 2,
            codec: 'stream',
            operationId,
            requestHash,
            status: 'pending',
          }
        : {
            operationId,
            requestHash,
            status: 'pending',
          };

      try {
        await receiptStorage.commit(receipt);
      } catch {
        return userMessageError(
          'failed',
          'The delegation message receipt is unavailable.',
        );
      }

      let outcome: StoredManagedDelegationMessageResult;
      try {
        const delivered = await this.options.deliverToLiveBroker(
          {
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            chatId: params.chatId,
            delegationId: params.delegationId,
            operation: params.operation,
            ...(params.operation === 'interrupt'
              ? {}
              : { message: messageText }),
            operationId,
            expectedStore: streamCodec ? 'stream' : 'legacy',
          },
          signal,
        );
        if (delivered.kind === 'result') {
          outcome = delivered.result;
        } else {
          try {
            const retained = await runsStorage.loadOne(params.delegationId);
            outcome =
              retained && sameChatRecord(retained, params)
                ? userMessageError(
                    'parent_unavailable',
                    'This chat has no live delegation broker.',
                  )
                : userMessageError(
                    'not_found',
                    'The delegation was not found in this chat.',
                  );
          } catch {
            outcome = userMessageError(
              'failed',
              'The delegation record is unavailable.',
            );
          }
        }
      } catch {
        outcome = userMessageError(
          'failed',
          'The delegate message could not be delivered.',
        );
      }

      return completeReceipt(receiptStorage, receipt, outcome);
    });
    return admitted;
  }

  private async withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    this.locks.set(key, queued);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.locks.get(key) === queued) {
        this.locks.delete(key);
      }
    }
  }
}
