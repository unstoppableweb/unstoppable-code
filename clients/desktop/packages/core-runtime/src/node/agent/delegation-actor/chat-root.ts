/**
 * CAN-9908 L2-B3a: the daemon's per-chat delegation roots. A root belongs to
 * one root chat (scope + chat) and one runtime generation, not to a provider
 * session. It holds the chat's `DelegationHostMessages` and delivers a
 * delegate's upward message into that chat: steered into the running turn
 * when nothing waits ahead of it, else queued as a hidden internal row
 * carrying the host-issued delivery id, the delegate's `internalRow` and its
 * trusted `agentSent` sender, all from the broker record. A closed root
 * withdraws every row it still holds. Unreachable until B5b, which adds the
 * per-chat and per-scope close with its caller.
 */
import type { ManagedDelegateSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatInputAdmission } from '@canopy/protocol/remote-control/shell/input-delivery';
import { DelegationHostMessages } from '../../chat/delegation/parent';

export interface DelegationChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The delegate an upward message comes from, as its broker record names it. */
export interface UpwardDeliverySource {
  readonly delegationId: string;
  readonly description?: string;
}

/** The hidden row a root sends: a chat send request's delegation fields. */
export interface DelegationHostMessageRequest extends DelegationChatTarget {
  readonly userMessageId: string;
  readonly text: string;
  readonly initiationSource: 'automation';
  /** Host-issued; equal to `userMessageId`. */
  readonly managedDelegationDeliveryId: string;
  readonly internalRow?: {
    readonly kind: 'delegation-request';
    readonly delegationId: string;
    readonly displayLine: string;
  };
  readonly agentSent?: ManagedDelegateSender;
}

export interface DelegationHostMessageOptions {
  /** False while an earlier message of this root still waits in the queue. */
  readonly steer: boolean;
  /** Whether the root still holds this delivery; rechecked before commits. */
  readonly live: () => boolean;
}

/** The chat queue a root delivers through; the daemon binds its own. */
export interface DelegationChatRootQueue {
  /** Steers into the running turn or holds a hidden row; throws when neither. */
  enqueue(
    request: DelegationHostMessageRequest,
    options: DelegationHostMessageOptions,
  ): Promise<'steered' | 'queued'>;
  /** Withdraws host-owned rows not yet sent; throws when one stays queued. */
  cancel(target: DelegationChatTarget, ids: readonly string[]): Promise<void>;
  /** Whether the queue still holds the row (queued or running). */
  holds(target: DelegationChatTarget, id: string): boolean;
}

/** One plain line: no control, format (bidi) characters, brackets or breaks. */
const plainLine = (value: string, limit: number): string =>
  value
    .replace(/[\p{Cc}\p{Cf}<>]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);

function displayLine(source: UpwardDeliverySource): string {
  const description = plainLine(source.description ?? '', 96);
  if (description) return `Delegate: ${description}`;
  const safeId = plainLine(source.delegationId, 64) || 'delegate';
  return `Delegate ${safeId} requests a response.`;
}

function rejected(attemptId: string, reason: string): ChatInputAdmission {
  return { kind: 'rejected', attemptId, reason };
}

export class DelegationChatRoot {
  readonly hostMessages = new DelegationHostMessages();
  private tail: Promise<void> = Promise.resolve();
  private live = true;

  constructor(
    readonly target: DelegationChatTarget,
    /** The parent runtime generation this root serves. */
    readonly generation: number,
    private readonly queue: DelegationChatRootQueue,
  ) {}

  get active(): boolean {
    return this.live;
  }

  /** Whether `id` is a delivery this root admitted and has not sent yet. */
  isDeliveryActive(id: string): boolean {
    return this.live && this.hostMessages.canDispatch(id);
  }

  /**
   * Delivers one upward message (port of main's root `deliverUpward`).
   * `accepted` once the turn or the queue owns it, not after the provider
   * handoff. A failed delivery is never resent automatically.
   */
  async deliverUpward(
    message: string,
    attemptId: string,
    source?: UpwardDeliverySource,
  ): Promise<ChatInputAdmission> {
    // One at a time, so a later delivery never overtakes an earlier one.
    const prior = this.tail;
    let done = (): void => undefined;
    this.tail = new Promise<void>((resolve) => (done = resolve));
    await prior;
    try {
      if (!this.live)
        return rejected(attemptId, 'The direct parent session is unavailable');
      // Rows the queue sent or dropped since no longer count against the cap
      // (one being withdrawn stays until its cancel settles).
      for (const id of this.hostMessages.ids)
        if (
          !this.hostMessages.isSubmitted(id) &&
          !this.queue.holds(this.target, id)
        )
          this.hostMessages.retire(id);
      // A message never overtakes an earlier one of this root.
      const steer = this.hostMessages.ids.length === 0;
      if (this.hostMessages.ids.includes(attemptId))
        return rejected(attemptId, 'This delivery was already admitted');
      if (!this.hostMessages.admit(attemptId))
        return rejected(
          attemptId,
          'The direct parent queue cannot accept another message',
        );
      const internalRow: DelegationHostMessageRequest['internalRow'] =
        source && {
          kind: 'delegation-request',
          delegationId: source.delegationId,
          displayLine: displayLine(source),
        };
      const request: DelegationHostMessageRequest = {
        ...this.target,
        userMessageId: attemptId,
        text: message,
        initiationSource: 'automation',
        managedDelegationDeliveryId: attemptId,
        ...(internalRow && { internalRow }),
        ...(source && {
          agentSent: {
            kind: 'managed_delegate',
            delegationId: source.delegationId,
            title:
              plainLine(source.description ?? '', 200) ||
              plainLine(source.delegationId, 64) ||
              'Delegate',
          },
        }),
      };
      try {
        const outcome = await this.queue.enqueue(request, {
          steer,
          live: () => this.isDeliveryActive(attemptId),
        });
        // A steered message is sent: nothing is left to withdraw.
        if (outcome === 'steered') this.hostMessages.retire(attemptId);
        return { kind: 'accepted', attemptId };
      } catch {
        // A row the queue still holds stays tracked, so a close withdraws it.
        if (!this.queue.holds(this.target, attemptId))
          this.hostMessages.retire(attemptId);
        return {
          kind: 'unknown',
          attemptId,
          reason:
            'Delivery was not confirmed. This message will not be resent automatically.',
        };
      }
    } finally {
      done();
    }
  }

  /** Withdraws the given host rows (the parent session's `removeQueued`). */
  removeQueued(ids: readonly string[]): Promise<void> {
    return this.withdraw(
      ids.filter((id) => this.hostMessages.ids.includes(id)),
    );
  }

  /**
   * Stops admitting and withdraws every row this root still holds, after any
   * withdrawal already running. A row whose cancel failed stays held, so a
   * later close tries it again and reports, never answering success over it.
   */
  close(): Promise<void> {
    this.live = false;
    // Closes run one after another, so two never cancel the same row.
    const closing = this.closeTail.then(async () => {
      // A removal's failed cancel releases its ids, so they are retried here.
      while (this.withdrawals.size) await Promise.allSettled(this.withdrawals);
      await this.withdraw(this.hostMessages.ids);
    });
    this.closeTail = closing.catch(() => undefined);
    return closing;
  }

  private closeTail: Promise<void> = Promise.resolve();
  private readonly withdrawals = new Set<Promise<void>>();

  /** Its ids stop being deliverable now and are forgotten once cancelled. */
  private withdraw(ids: readonly string[]): Promise<void> {
    // An id another withdrawal is cancelling is left to it (close joins it).
    const taken = ids.filter((id) => this.hostMessages.claim(id));
    if (!taken.length) return Promise.resolve();
    const withdrawal = this.queue.cancel(this.target, taken).then(
      () => taken.forEach((id) => this.hostMessages.retire(id)),
      (error: unknown) => {
        // Still queued: the next close or removal tries it again.
        taken.forEach((id) => this.hostMessages.release(id));
        throw error;
      },
    );
    this.withdrawals.add(withdrawal);
    void withdrawal.then(
      () => this.withdrawals.delete(withdrawal),
      () => this.withdrawals.delete(withdrawal),
    );
    return withdrawal;
  }
}

const keyOf = (target: DelegationChatTarget): string =>
  JSON.stringify([target.projectId, target.worktreeId, target.chatId]);

/** Every root chat's delegation root on one host. */
export class DelegationChatRoots {
  private readonly roots = new Map<string, DelegationChatRoot>();
  private closed = false;

  constructor(private readonly queue: DelegationChatRootQueue) {}

  /**
   * The chat's root for `generation`, created on first use. Undefined once
   * the host closed, or while a root of another generation holds the chat.
   */
  root(
    target: DelegationChatTarget,
    generation = 0,
  ): DelegationChatRoot | undefined {
    const key = keyOf(target);
    if (this.closed) return undefined;
    const existing = this.roots.get(key);
    if (existing)
      return existing.generation === generation ? existing : undefined;
    const { projectId, worktreeId, chatId } = target;
    const root = new DelegationChatRoot(
      { projectId, worktreeId, chatId },
      generation,
      this.queue,
    );
    this.roots.set(key, root);
    return root;
  }

  get(target: DelegationChatTarget): DelegationChatRoot | undefined {
    return this.roots.get(keyOf(target));
  }

  /** The chat queue's admission check for a host-issued delivery id. */
  isDeliveryActive(target: DelegationChatTarget, deliveryId: string): boolean {
    return this.get(target)?.isDeliveryActive(deliveryId) === true;
  }

  /**
   * Closes every root; none is created afterwards. A root whose rows are
   * not all withdrawn stays closing, so a later close retries it and reports.
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const [key, root] of this.roots) {
      this.roots.delete(key);
      this.closing.add(root);
    }
    const outcomes = await Promise.allSettled(
      [...this.closing].map(async (root) => {
        await root.close();
        this.closing.delete(root);
      }),
    );
    const failed = outcomes.find(
      (outcome): outcome is PromiseRejectedResult =>
        outcome.status === 'rejected',
    );
    if (failed) throw failed.reason;
  }

  private readonly closing = new Set<DelegationChatRoot>();
}
