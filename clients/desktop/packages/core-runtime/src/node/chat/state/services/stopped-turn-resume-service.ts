import { randomUUID } from 'node:crypto';

/** The chat a resume offer belongs to. */
export interface StoppedTurnTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

/** How a resume request ended (the desktop `chat:resume-stopped-turn` answer). */
export type StoppedTurnResumeDisposition =
  | 'dispatched'
  | 'already_dispatched'
  | 'in_progress'
  | 'stale'
  | 'failed';

export interface StoppedTurnResumeResult {
  disposition: StoppedTurnResumeDisposition;
  /** Actionable display-safe failure text. Present only for `failed`. */
  error?: string;
  /** Failed dispatches retain the offer and may be attempted again. */
  retryable?: boolean;
}

type ResumeOfferState =
  | 'preparing'
  | 'available'
  | 'in_progress'
  | 'dispatched';

export interface ResumeOffer {
  attemptId: string;
  userMessageId: string;
  state: ResumeOfferState;
  executionId?: string;
  invalidatedByNewTurn?: boolean;
}

/**
 * A caller that carries a Resume execution id is fenced to it.
 * shortcut: callers without one (every dispatcher until phase 35c2 wires the
 * id) keep today's unfenced behavior; drop this once they all pass it.
 */
function matchesExecution(
  offer: ResumeOffer,
  executionId: string | undefined,
): boolean {
  return executionId === undefined || offer.executionId === executionId;
}

function targetKey(target: StoppedTurnTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

function displayError(): string {
  return 'Could not resume the stopped turn. Try again.';
}

/**
 * Process-local ownership for explicit stopped-turn resumes (CAN-9199 B2-A:
 * moved from Electron main so the daemon chat host keeps the same state
 * machine; Electron main keeps its own process instance).
 *
 * Offers intentionally do not survive restart: they describe a user stop in
 * the current provider/session lifecycle. Durable transcript state remains
 * authoritative, while this coordinator prevents stale or duplicate dispatch.
 */
export class StoppedTurnResumeService {
  private readonly offers = new Map<string, ResumeOffer>();
  private readonly turnsWithUnpersistedContext = new Map<string, string>();

  public offer(target: StoppedTurnTarget, userMessageId: string): void {
    const offer = this.beginOffer(target, userMessageId);
    if (offer) this.completeOffer(target, offer);
  }

  /**
   * Record whether a new root turn carries context that canonical tab metadata
   * cannot reconstruct. Resume must fail closed for that exact turn rather
   * than recreating its provider session with missing capabilities.
   */
  public recordTurnContext(
    target: StoppedTurnTarget,
    userMessageId: string,
    hasUnpersistedContext: boolean,
  ): void {
    const key = targetKey(target);
    if (hasUnpersistedContext) {
      this.turnsWithUnpersistedContext.set(key, userMessageId);
      const offer = this.offers.get(key);
      if (
        offer?.userMessageId === userMessageId &&
        offer.state !== 'dispatched'
      ) {
        this.offers.delete(key);
      }
    } else {
      this.turnsWithUnpersistedContext.delete(key);
    }
  }

  public beginOffer(
    target: StoppedTurnTarget,
    userMessageId: string,
  ): ResumeOffer | undefined {
    const key = targetKey(target);
    if (this.turnsWithUnpersistedContext.get(key) === userMessageId) {
      return undefined;
    }
    const offer: ResumeOffer = {
      attemptId: randomUUID(),
      userMessageId,
      state: 'preparing',
    };
    this.offers.set(key, offer);
    return offer;
  }

  public completeOffer(
    target: StoppedTurnTarget,
    offer: ResumeOffer | undefined,
  ): boolean {
    if (!offer) return false;
    if (this.offers.get(targetKey(target)) !== offer) return false;
    offer.state = 'available';
    return true;
  }

  public invalidate(target: StoppedTurnTarget): void {
    this.offers.delete(targetKey(target));
  }

  public invalidateForNewTurn(
    target: StoppedTurnTarget,
    userMessageId: string,
  ): void {
    const key = targetKey(target);
    const offer = this.offers.get(key);
    if (
      offer &&
      offer.userMessageId !== userMessageId &&
      offer.state === 'dispatched'
    ) {
      offer.invalidatedByNewTurn = true;
    } else if (offer && offer.userMessageId !== userMessageId) {
      this.offers.delete(key);
    }
  }

  /**
   * Promote an in-progress attempt immediately before its synchronous queue
   * reservation. From this point, a newer send may hide the offer but must not
   * discard terminal-settlement ownership for the active resumed turn.
   */
  public markDispatchStarted(
    target: StoppedTurnTarget,
    userMessageId: string,
    attemptId: string,
    executionId?: string,
  ): boolean {
    const offer = this.offers.get(targetKey(target));
    if (
      offer?.userMessageId !== userMessageId ||
      offer.attemptId !== attemptId ||
      offer.state !== 'in_progress' ||
      !matchesExecution(offer, executionId)
    ) {
      return false;
    }
    offer.state = 'dispatched';
    return true;
  }

  /** True while the resumed dispatch owns terminal settlement for this turn. */
  public ownsTerminalSettlement(
    target: StoppedTurnTarget,
    userMessageId: string,
    attemptId?: string,
    executionId?: string,
  ): boolean {
    const offer = this.offers.get(targetKey(target));
    return (
      offer !== undefined &&
      offer.userMessageId === userMessageId &&
      (attemptId === undefined || offer.attemptId === attemptId) &&
      matchesExecution(offer, executionId) &&
      (offer.state === 'in_progress' || offer.state === 'dispatched')
    );
  }

  /** Release ownership once the resumed transport itself has settled. */
  public settleTerminalOwnership(
    target: StoppedTurnTarget,
    userMessageId: string,
    attemptId?: string,
    executionId?: string,
  ): void {
    const key = targetKey(target);
    const offer = this.offers.get(key);
    if (
      offer?.userMessageId === userMessageId &&
      (attemptId === undefined || offer.attemptId === attemptId) &&
      matchesExecution(offer, executionId) &&
      (offer.state === 'in_progress' || offer.state === 'dispatched')
    ) {
      this.offers.delete(key);
    }
  }

  private currentOwnedOfferState(
    key: string,
    expectedOffer: ResumeOffer,
    executionId: string,
  ): ResumeOfferState | undefined {
    const currentOffer = this.offers.get(key);
    if (
      currentOffer !== expectedOffer ||
      currentOffer.executionId !== executionId
    ) {
      return undefined;
    }
    return currentOffer.state;
  }

  public async resume(
    request: StoppedTurnTarget & { userMessageId: string },
    dispatch: (
      attemptId: string,
      isCurrent: () => boolean,
      executionId: string,
    ) => Promise<boolean | void>,
  ): Promise<StoppedTurnResumeResult> {
    const key = targetKey(request);
    const offer = this.offers.get(key);
    if (!offer || offer.userMessageId !== request.userMessageId) {
      return { disposition: 'stale' };
    }
    if (offer.state === 'preparing' || offer.state === 'in_progress') {
      return { disposition: 'in_progress' };
    }
    if (offer.state === 'dispatched') {
      return offer.invalidatedByNewTurn
        ? { disposition: 'stale' }
        : { disposition: 'already_dispatched' };
    }

    offer.state = 'in_progress';
    const executionId = randomUUID();
    offer.executionId = executionId;
    try {
      const dispatched = await dispatch(
        offer.attemptId,
        () =>
          this.offers.get(key) === offer &&
          offer.state === 'in_progress' &&
          offer.executionId === executionId,
        executionId,
      );
      const stateAfterDispatch = this.currentOwnedOfferState(
        key,
        offer,
        executionId,
      );
      if (stateAfterDispatch === undefined) return { disposition: 'stale' };
      if (stateAfterDispatch === 'dispatched' && dispatched !== false)
        return { disposition: 'dispatched' };
      if (stateAfterDispatch !== 'in_progress') return { disposition: 'stale' };
      if (dispatched === false) {
        if (offer.invalidatedByNewTurn) this.offers.delete(key);
        else offer.state = 'available';
        return { disposition: 'stale' };
      }
      offer.state = 'dispatched';
      return { disposition: 'dispatched' };
    } catch {
      const stateAfterFailure = this.currentOwnedOfferState(
        key,
        offer,
        executionId,
      );
      if (stateAfterFailure === 'in_progress') {
        if (offer.invalidatedByNewTurn) this.offers.delete(key);
        else offer.state = 'available';
      }
      return {
        disposition: 'failed',
        error: displayError(),
        retryable: true,
      };
    }
  }

  public resetForTests(): void {
    this.offers.clear();
    this.turnsWithUnpersistedContext.clear();
  }
}

let processService: StoppedTurnResumeService | undefined;

/** Electron main's one in-process coordinator; the daemon chat host makes its own. */
export function getStoppedTurnResumeService(): StoppedTurnResumeService {
  return (processService ??= new StoppedTurnResumeService());
}
