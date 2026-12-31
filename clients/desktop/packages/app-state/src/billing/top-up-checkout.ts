import type {
  BillingTopUpResponse,
  ModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { BILLING_NO_SAVED_CARD_CODE as NO_SAVED_CARD_CODE } from '@canopy/protocol/billing';
import {
  BILLING_TOP_UP_MIN_USD,
  BILLING_TOP_UP_MAX_USD,
  isBillingRequestId,
  isModelLibraryUnlockSource,
} from '@canopy/protocol/billing';
import { createStore } from 'zustand/vanilla';

export type TopUpCheckoutStatus =
  | 'editing'
  | 'submitting'
  | 'needs_card'
  | 'authenticating'
  | 'processing'
  | 'confirming_access'
  | 'access_delayed'
  | 'confirming_credits'
  | 'credits_delayed'
  | 'complete';

export interface TopUpCheckoutState {
  readonly status: TopUpCheckoutStatus;
  readonly error: string | null;
  readonly paid: boolean;
  readonly creditsAvailable: boolean;
  readonly unlocked: boolean;
  readonly totalChargeUsd: number | null;
}

export interface TopUpChargeInput {
  readonly amountUsd: number;
  readonly requestId: string;
  readonly source?: ModelLibraryUnlockSource;
}

export type TopUpAuthentication =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface TopUpCheckoutDeps {
  readonly contextKey?: string;
  readonly reason: 'credits' | 'unlock_models';
  readonly source?: ModelLibraryUnlockSource;
  readonly attemptStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly topUp: (input: TopUpChargeInput) => Promise<BillingTopUpResponse>;
  readonly authenticate: (clientSecret: string) => Promise<TopUpAuthentication>;
  readonly fetchAccess?: () => Promise<ModelLibraryAccess | undefined>;
  readonly newRequestId: () => string;
  readonly wait: (ms: number) => Promise<void>;
  readonly onPaid?: () => void;
  readonly onUnlocked?: () => void;
}

export const TOP_UP_ACCESS_POLL_ATTEMPTS = 6;
export const TOP_UP_ACCESS_POLL_INTERVAL_MS = 1500;

export const TOP_UP_ERROR = 'Unable to complete purchase.';
export const BILLING_CARD_DECLINED_ERROR =
  'The card was declined. Use a different card or contact the card issuer.';
const INCOMPLETE_ERROR = 'The payment did not complete. Try again.';

const INITIAL_STATE: TopUpCheckoutState = {
  status: 'editing',
  error: null,
  paid: false,
  creditsAvailable: false,
  unlocked: false,
  totalChargeUsd: null,
};

type TopUpFailure =
  | { readonly kind: 'missing_card' }
  | { readonly kind: 'final'; readonly message: string }
  | { readonly kind: 'unknown'; readonly message: string };

function readStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return null;
  }
  return typeof error.status === 'number' ? error.status : null;
}

function readServerDetail(error: unknown): string | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('serverDetail' in error)
  ) {
    return null;
  }
  return typeof error.serverDetail === 'string' ? error.serverDetail : null;
}

export function classifyTopUpError(error: unknown): TopUpFailure {
  const status = readStatus(error);
  const code =
    readServerDetail(error) ??
    (error instanceof Error ? error.message : undefined);
  if (status === 409 && code === NO_SAVED_CARD_CODE) {
    return { kind: 'missing_card' };
  }
  if (status !== null && status >= 400 && status < 500 && status !== 409) {
    return {
      kind: 'final',
      message: status === 402 ? BILLING_CARD_DECLINED_ERROR : TOP_UP_ERROR,
    };
  }
  return { kind: 'unknown', message: TOP_UP_ERROR };
}

export class TopUpCheckout {
  private readonly store = createStore<TopUpCheckoutState>(() => ({
    ...INITIAL_STATE,
  }));
  private get state(): TopUpCheckoutState {
    return this.store.getState();
  }
  private attempt: {
    amountCents: number;
    requestId: string;
    source?: ModelLibraryUnlockSource;
  } | null = null;
  private amountUsd: number | null = null;
  private busy = false;
  private closed = false;
  private generation = 0;

  constructor(private deps: TopUpCheckoutDeps) {
    this.restoreAttempt();
  }

  private get storageKey(): string | null {
    return this.deps.contextKey === undefined
      ? null
      : `billing-top-up-attempt:${this.deps.contextKey}`;
  }

  private restoreAttempt(): void {
    const key = this.storageKey;
    if (key === null || !this.deps.attemptStorage) return;
    try {
      const saved = this.deps.attemptStorage.getItem(key);
      if (saved === null) return;
      const value: unknown = JSON.parse(saved);
      if (
        typeof value !== 'object' ||
        value === null ||
        !('version' in value) ||
        value.version !== 1 ||
        !('amountCents' in value) ||
        typeof value.amountCents !== 'number' ||
        !Number.isInteger(value.amountCents) ||
        value.amountCents < BILLING_TOP_UP_MIN_USD * 100 ||
        value.amountCents > BILLING_TOP_UP_MAX_USD * 100 ||
        !('requestId' in value) ||
        !isBillingRequestId(value.requestId) ||
        ('source' in value && !isModelLibraryUnlockSource(value.source))
      )
        throw new Error('Invalid payment attempt');
      this.attempt = {
        amountCents: value.amountCents,
        requestId: value.requestId,
        ...('source' in value && isModelLibraryUnlockSource(value.source)
          ? { source: value.source }
          : {}),
      };
      this.amountUsd = value.amountCents / 100;
      this.set({ status: 'processing' });
    } catch {
      this.set({
        status: 'processing',
        error: 'Check billing history before starting another purchase.',
      });
    }
  }

  private clearStoredAttempt(): void {
    const key = this.storageKey;
    try {
      if (key !== null) this.deps.attemptStorage?.removeItem(key);
    } catch {}
  }

  private clearAttempt(): void {
    this.clearStoredAttempt();
    this.attempt = null;
  }

  setDeps(deps: TopUpCheckoutDeps): void {
    const changedOwner = this.deps.contextKey !== deps.contextKey;
    const interruptedRead =
      this.closed &&
      !changedOwner &&
      this.attempt !== null &&
      this.state.status === 'submitting';
    if (changedOwner) {
      this.close();
      this.attempt = null;
      this.amountUsd = null;
      this.store.setState({ ...INITIAL_STATE }, true);
    }
    this.deps = deps;
    this.closed = false;
    if (changedOwner) this.restoreAttempt();
    else if (interruptedRead) this.set({ status: 'processing' });
  }

  readonly getState = (): TopUpCheckoutState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    return this.store.subscribe(listener);
  };

  get inFlight(): boolean {
    return this.busy;
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.busy = false;
  }

  submit(amountUsd: number): void {
    if (this.busy || this.state.paid || this.state.status !== 'editing') return;
    this.amountUsd = amountUsd;
    void this.run(this.charge(amountUsd, false));
  }

  cardSaved(): void {
    const { amountUsd } = this;
    if (
      this.busy ||
      this.state.paid ||
      this.state.status !== 'needs_card' ||
      amountUsd === null
    )
      return;
    void this.run(this.charge(amountUsd, false));
  }

  cancelCard(): void {
    if (this.busy || this.state.status !== 'needs_card') return;
    this.set({ status: 'editing', error: null });
  }

  recheckPayment(): void {
    const { amountUsd } = this;
    if (this.busy || this.state.status !== 'processing' || amountUsd === null) {
      return;
    }
    void this.run(this.charge(amountUsd, false, true));
  }

  recheckAccess(): void {
    if (this.busy || this.state.status !== 'access_delayed') return;
    void this.run(this.confirmAccess());
  }

  refresh(): void {
    if (this.state.status === 'access_delayed') this.recheckAccess();
    else if (this.state.status === 'credits_delayed')
      void this.run(this.confirmCredits());
    else if (this.state.status === 'processing') this.recheckPayment();
  }

  private set(patch: Partial<TopUpCheckoutState>): void {
    this.store.setState(patch);
  }

  private async run(
    step: (alive: () => boolean) => Promise<void>,
  ): Promise<void> {
    if (this.closed) return;
    const generation = this.generation;
    const alive = (): boolean => generation === this.generation;
    this.busy = true;
    try {
      await step(alive);
    } finally {
      if (alive()) this.busy = false;
    }
  }

  private requestIdFor(amountUsd: number): string {
    const amountCents = Math.round(amountUsd * 100);
    if (this.attempt === null || this.attempt.amountCents !== amountCents) {
      const attempt = {
        amountCents,
        requestId: this.deps.newRequestId(),
        ...(this.deps.source === undefined ? {} : { source: this.deps.source }),
      };
      this.attempt = attempt;
    }
    const key = this.storageKey;
    if (key !== null)
      this.deps.attemptStorage?.setItem(
        key,
        JSON.stringify({ version: 1, ...this.attempt }),
      );
    return this.attempt.requestId;
  }

  private charge(
    amountUsd: number,
    authenticated: boolean,
    rechecking = false,
  ): (alive: () => boolean) => Promise<void> {
    return async (alive) => {
      this.set({ status: 'submitting', error: null });
      let requestId: string;
      try {
        requestId = this.requestIdFor(amountUsd);
      } catch {
        this.set({ status: 'editing', error: TOP_UP_ERROR });
        return;
      }
      let response: BillingTopUpResponse;
      try {
        response = await this.deps.topUp({
          amountUsd,
          requestId,
          ...(this.attempt?.source === undefined
            ? {}
            : { source: this.attempt.source }),
        });
      } catch (error) {
        if (!alive()) return;
        const failure = classifyTopUpError(error);
        if (failure.kind === 'missing_card') {
          if (authenticated || rechecking) {
            this.set({
              status: 'processing',
              error: authenticated ? null : TOP_UP_ERROR,
            });
            return;
          }
          this.clearStoredAttempt();
          this.set({ status: 'needs_card', error: null });
          return;
        }
        if (authenticated || (rechecking && readStatus(error) !== 402)) {
          this.set({
            status: 'processing',
            error: authenticated ? null : failure.message,
          });
          return;
        }
        if (failure.kind === 'unknown') {
          this.set({ status: 'processing', error: failure.message });
          return;
        }
        this.clearAttempt();
        this.set({ status: 'editing', error: failure.message });
        return;
      }
      if (!alive()) return;
      await this.settle(response, amountUsd, authenticated, alive);
    };
  }

  private async settle(
    response: BillingTopUpResponse,
    amountUsd: number,
    authenticated: boolean,
    alive: () => boolean,
  ): Promise<void> {
    if (response.status === 'succeeded') {
      const firstSettlement = !this.state.paid;
      this.set({
        paid: true,
        totalChargeUsd: response.totalChargeUsd,
        creditsAvailable: response.creditsAvailable === true,
      });
      if (firstSettlement) this.deps.onPaid?.();
      if (this.deps.reason !== 'unlock_models' || !this.deps.fetchAccess) {
        if (this.state.creditsAvailable) {
          this.clearAttempt();
          this.set({ status: 'complete' });
        } else await this.confirmCredits()(alive);
        return;
      }
      await this.confirmAccess()(alive);
      return;
    }
    if (response.status === 'processing') {
      this.set({
        status: 'processing',
        totalChargeUsd: response.totalChargeUsd,
      });
      return;
    }
    if (
      !authenticated &&
      response.clientSecret !== undefined &&
      (response.status === 'requires_action' ||
        response.status === 'requires_confirmation')
    ) {
      this.set({ status: 'authenticating' });
      let result: TopUpAuthentication;
      try {
        result = await this.deps.authenticate(response.clientSecret);
      } catch {
        result = { ok: false, message: INCOMPLETE_ERROR };
      }
      if (!alive()) return;
      if (!result.ok) {
        this.set({ status: 'processing', error: result.message });
        return;
      }
      await this.charge(amountUsd, true)(alive);
      return;
    }
    if (
      response.status === 'requires_action' ||
      response.status === 'requires_confirmation' ||
      response.status === 'requires_capture'
    ) {
      this.set({ status: 'processing', error: INCOMPLETE_ERROR });
      return;
    }
    this.clearAttempt();
    this.set({ status: 'editing', error: INCOMPLETE_ERROR });
  }

  private confirmAccess(): (alive: () => boolean) => Promise<void> {
    return async (alive) => {
      const { fetchAccess } = this.deps;
      if (!fetchAccess) return;
      this.set({ status: 'confirming_access', error: null });
      for (let attempt = 0; attempt < TOP_UP_ACCESS_POLL_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          await this.deps.wait(TOP_UP_ACCESS_POLL_INTERVAL_MS);
          if (!alive()) return;
        }
        let access: ModelLibraryAccess | undefined;
        try {
          access = await fetchAccess();
        } catch {
          access = undefined;
        }
        if (!alive()) return;
        if (access === 'unlocked') {
          const firstUnlock = !this.state.unlocked;
          this.set({ unlocked: true });
          if (firstUnlock) this.deps.onUnlocked?.();
          if (!alive()) return;
          if (this.state.creditsAvailable) {
            this.clearAttempt();
            this.set({ status: 'complete' });
          } else await this.confirmCredits()(alive);
          return;
        }
      }
      this.set({ status: 'access_delayed' });
    };
  }

  private confirmCredits(): (alive: () => boolean) => Promise<void> {
    return async (alive) => {
      if (this.amountUsd === null || this.attempt === null) return;
      this.set({ status: 'confirming_credits', error: null });
      for (let poll = 0; poll < TOP_UP_ACCESS_POLL_ATTEMPTS; poll++) {
        if (poll > 0) {
          await this.deps.wait(TOP_UP_ACCESS_POLL_INTERVAL_MS);
          if (!alive()) return;
        }
        try {
          const response = await this.deps.topUp({
            amountUsd: this.amountUsd,
            requestId: this.attempt.requestId,
            ...(this.attempt.source === undefined
              ? {}
              : { source: this.attempt.source }),
          });
          if (!alive()) return;
          if (
            response.status === 'succeeded' &&
            response.creditsAvailable === true
          ) {
            this.set({ creditsAvailable: true, status: 'complete' });
            this.clearAttempt();
            return;
          }
        } catch {
          if (!alive()) return;
        }
      }
      this.set({ status: 'credits_delayed' });
    };
  }
}
