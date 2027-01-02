import type { BotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { ManagedDelegateSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatInputAdmission } from '@canopy/protocol/remote-control/shell/input-delivery';
import { DelegationHostMessages } from '../../chat/delegation/parent';

export interface DelegationChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface UpwardDeliverySource {
  readonly delegationId: string;
  readonly description?: string;
}

export interface DelegationHostMessageRequest extends DelegationChatTarget {
  readonly userMessageId: string;
  readonly text: string;
  readonly initiationSource: 'automation';
  readonly managedDelegationDeliveryId: string;
  readonly internalRow?: {
    readonly kind: 'delegation-request';
    readonly delegationId: string;
    readonly displayLine: string;
  };
  readonly agentSent?: ManagedDelegateSender;
  readonly botModeOrigins?: BotModeOrigins;
}

export interface DelegationHostMessageOptions {
  readonly steer: boolean;
  readonly live: () => boolean;
  readonly waits?: boolean;
}

export interface DelegationChatRootQueue {
  enqueue(
    request: DelegationHostMessageRequest,
    options: DelegationHostMessageOptions,
  ): Promise<'steered' | 'queued' | 'refused'>;
  cancel(target: DelegationChatTarget, ids: readonly string[]): Promise<void>;
  holds(target: DelegationChatTarget, id: string): boolean;
}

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

const CARRIED_MAX = 1024;

export class DelegationChatRoot {
  readonly hostMessages = new DelegationHostMessages();
  private readonly carriedIds = new Set<string>();
  private tail: Promise<void> = Promise.resolve();
  private live = true;

  constructor(
    readonly target: DelegationChatTarget,
    readonly generation: number,
    private readonly queue: DelegationChatRootQueue,
  ) {}

  get active(): boolean {
    return this.live;
  }

  isDeliveryActive(id: string): boolean {
    return this.live && this.hostMessages.canDispatch(id);
  }

  carried(id: string): boolean {
    return this.carriedIds.has(id);
  }

  private carry(id: string): void {
    this.carriedIds.add(id);
    for (const oldest of this.carriedIds) {
      if (this.carriedIds.size <= CARRIED_MAX) return;
      this.carriedIds.delete(oldest);
    }
  }

  async deliverUpward(
    message: string,
    attemptId: string,
    source?: UpwardDeliverySource,
    within: {
      readonly waits?: boolean;
      readonly live?: () => boolean;
      readonly botModeOrigins?: BotModeOrigins;
    } = {},
  ): Promise<ChatInputAdmission> {
    const prior = this.tail;
    let done = (): void => undefined;
    this.tail = new Promise<void>((resolve) => (done = resolve));
    await prior;
    try {
      if (!this.live)
        return rejected(attemptId, 'The direct parent session is unavailable');
      for (const id of this.hostMessages.ids)
        if (
          !this.hostMessages.isSubmitted(id) &&
          !this.queue.holds(this.target, id)
        )
          this.hostMessages.retire(id);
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
        ...(within.botModeOrigins && {
          botModeOrigins: within.botModeOrigins,
        }),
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
      this.carry(attemptId);
      try {
        const outcome = await this.queue.enqueue(request, {
          steer,
          live: () =>
            this.isDeliveryActive(attemptId) && within.live?.() !== false,
          ...(within.waits === false && { waits: false }),
        });
        if (outcome !== 'queued') this.hostMessages.retire(attemptId);
        if (outcome === 'refused') {
          this.carriedIds.delete(attemptId);
          return rejected(
            attemptId,
            'The direct parent cannot take a message now',
          );
        }
        return { kind: 'accepted', attemptId };
      } catch {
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

  removeQueued(ids: readonly string[]): Promise<void> {
    return this.withdraw(
      ids.filter((id) => this.hostMessages.ids.includes(id)),
    );
  }

  close(): Promise<void> {
    this.live = false;
    const closing = this.closeTail.then(async () => {
      while (this.withdrawals.size) await Promise.allSettled(this.withdrawals);
      await this.withdraw(this.hostMessages.ids);
    });
    this.closeTail = closing.catch(() => undefined);
    return closing;
  }

  private closeTail: Promise<void> = Promise.resolve();
  private readonly withdrawals = new Set<Promise<void>>();

  private withdraw(ids: readonly string[]): Promise<void> {
    const taken = ids.filter((id) => this.hostMessages.claim(id));
    if (!taken.length) return Promise.resolve();
    const withdrawal = this.queue.cancel(this.target, taken).then(
      () => taken.forEach((id) => this.hostMessages.retire(id)),
      (error: unknown) => {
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

export class DelegationChatRoots {
  private readonly roots = new Map<string, DelegationChatRoot>();
  private closed = false;

  constructor(private readonly queue: DelegationChatRootQueue) {}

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

  carried(target: DelegationChatTarget, id: string): boolean {
    return this.get(target)?.carried(id) === true;
  }

  isDeliveryActive(target: DelegationChatTarget, deliveryId: string): boolean {
    return this.get(target)?.isDeliveryActive(deliveryId) === true;
  }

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
