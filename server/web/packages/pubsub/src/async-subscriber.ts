import {
  redactError,
  type MessageContext,
  type TransportLogger,
} from './message-context';

export interface IncomingMessage {
  readonly id: string;
  readonly data: Buffer;
  readonly attributes: Record<string, string>;
  readonly deliveryAttempt?: number;
  ack(): void;
  nack(): void;
}

export interface SubscriptionHandle {
  onMessage(handler: (message: IncomingMessage) => void): void;
  onError(handler: (error: unknown) => void): void;
  close(): Promise<void>;
}

export interface SubscriptionRunner {
  start(signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
  inFlightCount(): number;
  waitForError(): Promise<unknown>;
}

export abstract class AsyncSubscriber<TEvent> implements SubscriptionRunner {
  protected abstract readonly subscriptionName: string;
  protected abstract readonly enabled: boolean;
  protected abstract readonly logger: TransportLogger;
  protected readonly maxConcurrentMessages: number = 100;

  private subscriptionHandle: SubscriptionHandle | undefined;
  private startPromise: Promise<void> | undefined;
  private inFlight = 0;
  private readonly activeDispatches = new Set<() => void>();
  private stopPromise: Promise<void> | undefined;
  private abortSignal: AbortSignal | undefined;
  private abortListener: (() => void) | undefined;
  private resolveStreamError: ((error: unknown) => void) | undefined;
  private readonly streamError = new Promise<unknown>((resolve) => {
    this.resolveStreamError = resolve;
  });

  protected abstract createSubscription(): Promise<SubscriptionHandle>;
  protected abstract acceptsMessage(message: IncomingMessage): boolean;
  protected abstract decode(message: IncomingMessage): TEvent;
  protected abstract handle(
    event: TEvent,
    context: MessageContext,
  ): Promise<void>;

  protected flowControl(): { maxMessages: number } {
    return { maxMessages: this.maxConcurrentMessages };
  }

  async start(signal: AbortSignal): Promise<void> {
    if (!this.enabled) {
      this.logger.info('subscriber disabled; not starting', {
        subscription: this.subscriptionName,
      });
      return;
    }
    if (this.subscriptionHandle !== undefined) return;

    if (this.stopPromise !== undefined) {
      await this.stopPromise;
      this.stopPromise = undefined;
    }
    this.startPromise ??= this.startOnce(signal);
    const startPromise = this.startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) {
        this.startPromise = undefined;
      }
    }
  }

  private async startOnce(signal: AbortSignal): Promise<void> {
    const handle = await this.createSubscription();
    this.subscriptionHandle = handle;
    handle.onError((error) => {
      this.logger.error('subscription stream error', {
        subscription: this.subscriptionName,
        error: redactError(error),
      });
      this.resolveStreamError?.(error);
      this.resolveStreamError = undefined;
    });
    handle.onMessage((message) => {
      void this.dispatch(message);
    });

    if (signal.aborted) {
      this.subscriptionHandle = undefined;
      await handle.close();
      return;
    }
    const abortListener = (): void => {
      void this.stop().catch((error: unknown) => {
        this.logger.error('subscriber stop failed after abort', {
          subscription: this.subscriptionName,
          error: redactError(error),
        });
      });
    };
    this.abortSignal = signal;
    this.abortListener = abortListener;
    signal.addEventListener('abort', abortListener, { once: true });
  }

  stop(): Promise<void> {
    this.stopPromise ??= this.stopOnce();
    return this.stopPromise;
  }

  private async stopOnce(): Promise<void> {
    const startPromise = this.startPromise;
    if (startPromise !== undefined) {
      await startPromise;
    }
    const abortSignal = this.abortSignal;
    const abortListener = this.abortListener;
    this.abortSignal = undefined;
    this.abortListener = undefined;
    if (abortSignal !== undefined && abortListener !== undefined) {
      abortSignal.removeEventListener('abort', abortListener);
    }
    const handle = this.subscriptionHandle;
    this.subscriptionHandle = undefined;
    if (handle !== undefined) {
      await handle.close();
    }
    await this.drain();
  }

  inFlightCount(): number {
    return this.inFlight;
  }

  waitForError(): Promise<unknown> {
    return this.streamError;
  }

  protected abandonActiveMessages(): void {
    const activeDispatches = Array.from(this.activeDispatches);
    for (const abandon of activeDispatches) {
      abandon();
    }
  }

  private async dispatch(message: IncomingMessage): Promise<void> {
    const deliveryAttempt = message.deliveryAttempt ?? 1;
    this.logger.info('message delivery received', {
      subscription: this.subscriptionName,
      messageId: message.id,
      deliveryAttempt,
    });

    if (!this.acceptsMessage(message)) {
      this.logger.warn('message not accepted; nacked for retry', {
        subscription: this.subscriptionName,
        messageId: message.id,
      });
      message.nack();
      return;
    }

    let settled = false;
    const settleAck = (): void => {
      if (settled) return;
      settled = true;
      message.ack();
    };
    const settleNack = (): void => {
      if (settled) return;
      settled = true;
      message.nack();
    };

    let countedInFlight = true;
    const releaseInFlight = (): void => {
      if (!countedInFlight) return;
      countedInFlight = false;
      this.inFlight -= 1;
    };
    const abandon = (): void => {
      settleNack();
      releaseInFlight();
      this.activeDispatches.delete(abandon);
    };
    this.inFlight += 1;
    this.activeDispatches.add(abandon);
    try {
      const event = this.decode(message);
      const context: MessageContext = {
        messageId: message.id,
        deliveryAttempt,
        signal: this.abortSignal ?? AbortSignal.abort('subscriber stopped'),
        ack: settleAck,
        nack: settleNack,
      };
      await this.handle(event, context);
      settleAck();
    } catch (error) {
      this.logger.error('message handling failed; nacked for retry', {
        subscription: this.subscriptionName,
        messageId: message.id,
        error: redactError(error),
      });
      settleNack();
    } finally {
      releaseInFlight();
      this.activeDispatches.delete(abandon);
    }
  }

  private async drain(): Promise<void> {
    while (this.inFlight > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
