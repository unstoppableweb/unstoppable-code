import {
  redactError,
  type MessageContext,
  type TransportLogger,
} from './message-context';

/** Minimal structural view of an incoming Pub/Sub message. */
export interface IncomingMessage {
  /** The Pub/Sub message ID. */
  readonly id: string;
  /** The raw (Avro-JSON-encoded) body. */
  readonly data: Buffer;
  /** String-valued Pub/Sub attributes. */
  readonly attributes: Record<string, string>;
  /** Pub/Sub delivery attempt, when dead-lettering is configured. */
  readonly deliveryAttempt?: number;
  ack(): void;
  nack(): void;
}

/**
 * Minimal structural view of a streaming-pull subscription handle. The concrete
 * `@google-cloud/pubsub` subscription is created by the app's composition root
 * and adapted to this port; the base never imports the Pub/Sub SDK directly.
 */
export interface SubscriptionHandle {
  onMessage(handler: (message: IncomingMessage) => void): void;
  onError(handler: (error: unknown) => void): void;
  /** Stop receiving new messages and release the streaming pull. */
  close(): Promise<void>;
}

/**
 * Runs the message subscription loop. Canonical home of the worker's
 * `SubscriptionRunner` seam; `apps/email-worker/src/contracts` re-exports this so
 * both sides import one shape and {@link AsyncSubscriber} can implement it.
 */
export interface SubscriptionRunner {
  /** Begin consuming; resolves once the subscription is established. */
  start(signal: AbortSignal): Promise<void>;
  /** Stop consuming and drain in-flight handlers before resolving. */
  stop(): Promise<void>;
  /** Number of messages currently being handled (for readiness/drain). */
  inFlightCount(): number;
  /** Resolves with the first fatal subscription-stream error. */
  waitForError(): Promise<unknown>;
}

/**
 * Reusable base for any versioned async event subscriber. Implements the
 * `SubscriptionRunner` shape (`start`/`stop`/`inFlightCount`) and owns the
 * cross-cutting concerns: the cached subscription handle, the enabled gate,
 * schema-attribute gating + Avro-JSON decoding (via seams), in-flight tracking,
 * idempotent ack/nack, and drain-on-stop. Derivations (e.g. the email
 * `EmailSubscriber`, backend) supply only the contract type and seams.
 */
export abstract class AsyncSubscriber<TEvent> implements SubscriptionRunner {
  /** Subscription the derivation consumes from. */
  protected abstract readonly subscriptionName: string;
  /** Enabled/disabled gate; when false, `start` is a no-op. */
  protected abstract readonly enabled: boolean;
  /** Redacted structured logger. */
  protected abstract readonly logger: TransportLogger;
  /** Max messages the base advertises for flow control (forwarded by seam). */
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

  /** Create the streaming-pull subscription handle. Cached after first call. */
  protected abstract createSubscription(): Promise<SubscriptionHandle>;
  /**
   * Whether this message should be processed. Implementations validate the
   * schema attributes here; returning false nacks the message for redelivery
   * (unknown schema versions are never acked).
   */
  protected abstract acceptsMessage(message: IncomingMessage): boolean;
  /** Validate attributes + Avro-JSON-decode the body. Throw to nack. */
  protected abstract decode(message: IncomingMessage): TEvent;
  /** Business handler invoked per accepted message. Throw to nack. */
  protected abstract handle(
    event: TEvent,
    context: MessageContext,
  ): Promise<void>;

  /** Flow-control settings a derivation forwards to the real subscription. */
  protected flowControl(): { maxMessages: number } {
    return { maxMessages: this.maxConcurrentMessages };
  }

  // --- SubscriptionRunner ---------------------------------------------------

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

  /**
   * Nack active messages, suppress their later settlement, and release them
   * from the drain. Their handlers may still finish, but can no longer ack.
   */
  protected abandonActiveMessages(): void {
    const activeDispatches = Array.from(this.activeDispatches);
    for (const abandon of activeDispatches) {
      abandon();
    }
  }

  // --- internals ------------------------------------------------------------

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
