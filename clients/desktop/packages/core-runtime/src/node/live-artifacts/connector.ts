import {
  LIVE_ARTIFACT_BYTES_PER_HOUR,
  LIVE_ARTIFACT_CONNECTOR_TOKEN_RENEW_BEFORE_MS,
} from '@canopy/protocol/shared-artifacts';
import { LIVE_ARTIFACT_MAX_STREAMS } from '@canopy/protocol/live-artifacts';
import type { LiveArtifactConnector as LiveArtifactConnectorGrant } from '@canopy/protocol/canopy-core';
import { TunnelBudget, type TunnelOpenHandler } from '../loopback-tunnel';
import {
  LiveArtifactGatewayConnection,
  type LiveArtifactConnectionEnd,
  type LiveArtifactSocketFactory,
} from './gateway-connection';
import {
  liveArtifactDialer,
  probeLiveArtifactPort,
  type LiveArtifactDialer,
  type LiveArtifactPortGuardDeps,
  type LiveArtifactPortPolicy,
  type LiveArtifactPortRefusal,
} from './port-guard';

export type LiveArtifactOfflineReason =
  | LiveArtifactPortRefusal
  | 'disabled'
  | 'unreachable'
  | 'replaced'
  | 'budgetExceeded';

export type LiveArtifactConnectorState =
  | { readonly kind: 'starting' }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'connected'; readonly since: number }
  | { readonly kind: 'offline'; readonly reason: LiveArtifactOfflineReason }
  | { readonly kind: 'ended' }
  | { readonly kind: 'stopped' };

export type LiveArtifactTokenFailure = 'gone' | 'disabled' | 'unavailable';

export class LiveArtifactTokenError extends Error {
  constructor(readonly failure: LiveArtifactTokenFailure) {
    super(`Live artifact connector token refused (${failure}).`);
    this.name = 'LiveArtifactTokenError';
  }
}

export interface LiveArtifactConnectorDeps {
  readonly connectorToken: () => Promise<LiveArtifactConnectorGrant>;
  readonly socketFactory: LiveArtifactSocketFactory;
  readonly guard: LiveArtifactPortGuardDeps;
  readonly now: () => number;
  readonly log: (
    message: string,
    fields: Record<string, number | string>,
  ) => void;
  readonly onState: (state: LiveArtifactConnectorState) => void;
  readonly onProgram: (program: string) => void;
  readonly timing?: Partial<LiveArtifactConnectorTiming>;
}

export interface LiveArtifactConnectorTiming {
  readonly offlinePollMs: number;
  readonly offlinePollMaxMs: number;
  readonly onlineCheckMs: number;
  readonly reconnectMs: number;
  readonly reconnectMaxMs: number;
  readonly replacedMs: number;
  readonly disabledMs: number;
  readonly budgetMs: number;
  readonly renewBeforeMs: number;
  readonly serverCheckMs: number;
  readonly stableMs: number;
  readonly renewTimeoutMs: number;
}

const DEFAULT_TIMING: LiveArtifactConnectorTiming = {
  offlinePollMs: 3_000,
  offlinePollMaxMs: 30_000,
  onlineCheckMs: 10_000,
  reconnectMs: 1_000,
  reconnectMaxMs: 60_000,
  replacedMs: 60_000,
  disabledMs: 10 * 60_000,
  budgetMs: 60 * 60_000,
  renewBeforeMs: LIVE_ARTIFACT_CONNECTOR_TOKEN_RENEW_BEFORE_MS,
  serverCheckMs: 10 * 60_000,
  stableMs: 60_000,
  renewTimeoutMs: 30_000,
};

export interface LiveArtifactServedPort {
  readonly port: number;
  readonly policy: LiveArtifactPortPolicy;
}

export class LiveArtifactConnector {
  private served: LiveArtifactServedPort;
  private readonly timing: LiveArtifactConnectorTiming;
  private readonly budget: TunnelBudget;
  private stateValue: LiveArtifactConnectorState = { kind: 'starting' };
  private connection: LiveArtifactGatewayConnection | null = null;
  private dialer: LiveArtifactDialer | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private offlineDelay: number;
  private reconnectDelay: number;
  private generation = 0;
  private lastConnectedAt: number | null = null;
  private checking = false;
  private undecidedChecks = 0;
  private serverCheckDue = true;
  private lastServerCheck = 0;

  constructor(
    served: LiveArtifactServedPort,
    private readonly deps: LiveArtifactConnectorDeps,
  ) {
    this.served = served;
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.offlineDelay = this.timing.offlinePollMs;
    this.reconnectDelay = this.timing.reconnectMs;
    this.budget = new TunnelBudget(
      {
        maxStreams: LIVE_ARTIFACT_MAX_STREAMS,
        byteBudget: LIVE_ARTIFACT_BYTES_PER_HOUR,
        byteBudgetWindowMs: 60 * 60 * 1000,
      },
      deps.now,
    );
  }

  get state(): LiveArtifactConnectorState {
    return this.stateValue;
  }

  get port(): number {
    return this.served.port;
  }

  get lastConnected(): number | null {
    return this.stateValue.kind === 'connected'
      ? this.deps.now()
      : this.lastConnectedAt;
  }

  start(): void {
    if (this.finished()) return;
    this.attempt();
  }

  wake(): void {
    if (this.finished() || this.stateValue.kind === 'connected') return;
    this.offlineDelay = this.timing.offlinePollMs;
    this.reconnectDelay = this.timing.reconnectMs;
    this.attempt();
  }

  repoint(served: LiveArtifactServedPort): void {
    if (this.finished()) return;
    this.served = served;
    this.dropConnection();
    this.offlineDelay = this.timing.offlinePollMs;
    this.reconnectDelay = this.timing.reconnectMs;
    this.attempt();
  }

  stop(): void {
    if (this.finished()) return;
    this.dropConnection();
    this.clearTimer();
    this.setState({ kind: 'stopped' });
  }

  private finished(): boolean {
    return (
      this.stateValue.kind === 'stopped' || this.stateValue.kind === 'ended'
    );
  }

  private setState(state: LiveArtifactConnectorState): void {
    if (this.stateValue.kind === 'connected' && state.kind !== 'connected')
      this.lastConnectedAt = this.deps.now();
    this.stateValue = state;
    this.deps.onState(state);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private later(ms: number, run: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      run();
    }, ms);
    this.timer.unref?.();
  }

  private offline(reason: LiveArtifactOfflineReason, retryMs: number): void {
    this.dropConnection();
    this.setState({ kind: 'offline', reason });
    this.later(retryMs, () => this.attempt());
  }

  private attempt(): void {
    this.clearTimer();
    this.dropConnection();
    const generation = ++this.generation;
    void this.run(generation);
  }

  private async run(generation: number): Promise<void> {
    const current = (): boolean =>
      generation === this.generation && !this.finished();
    if (this.stateValue.kind !== 'offline')
      this.setState({ kind: 'connecting' });
    let grant: LiveArtifactConnectorGrant | null = null;
    if (
      this.serverCheckDue ||
      this.deps.now() - this.lastServerCheck >= this.timing.serverCheckMs
    ) {
      try {
        grant = await this.deps.connectorToken();
      } catch (error) {
        if (!current()) return;
        this.tokenFailed(error);
        return;
      }
      if (!current()) return;
      this.serverCheckDue = false;
      this.lastServerCheck = this.deps.now();
    }
    let verdict: Awaited<ReturnType<typeof probeLiveArtifactPort>>;
    try {
      verdict = await probeLiveArtifactPort(
        this.served.port,
        this.served.policy,
        this.deps.guard,
      );
    } catch {
      verdict = { ok: false, reason: 'ownershipUnavailable' };
    }
    if (!current()) return;
    if (!verdict.ok) {
      const delay = this.offlineDelay;
      this.offlineDelay = Math.min(delay * 2, this.timing.offlinePollMaxMs);
      this.offline(verdict.reason, delay);
      return;
    }
    this.offlineDelay = this.timing.offlinePollMs;
    this.remember(verdict.program);
    if (this.budget.exhausted) {
      this.offline('budgetExceeded', this.timing.budgetMs);
      return;
    }
    if (grant === null) {
      try {
        grant = await this.deps.connectorToken();
      } catch (error) {
        if (!current()) return;
        this.tokenFailed(error);
        return;
      }
      if (!current()) return;
      this.lastServerCheck = this.deps.now();
    }
    this.setState({ kind: 'connecting' });
    this.connect(grant, generation);
  }

  private remember(program: string): void {
    if (this.served.policy.program === program) return;
    this.served = {
      ...this.served,
      policy: { ...this.served.policy, program },
    };
    this.deps.onProgram(program);
  }

  private tokenFailed(error: unknown): void {
    const failure =
      error instanceof LiveArtifactTokenError ? error.failure : 'unavailable';
    if (failure === 'gone') {
      this.dropConnection();
      this.clearTimer();
      this.setState({ kind: 'ended' });
      return;
    }
    if (failure === 'disabled') {
      this.offline('disabled', this.timing.disabledMs);
      return;
    }
    this.backoff();
  }

  private backoff(): void {
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, this.timing.reconnectMaxMs);
    this.offline(
      'unreachable',
      delay + Math.floor(Math.random() * (delay / 4)),
    );
  }

  private connect(grant: LiveArtifactConnectorGrant, generation: number): void {
    this.dialer = liveArtifactDialer({
      policy: () => this.served.policy,
      deps: this.deps.guard,
      budget: this.budget,
      active: () => generation === this.generation && !this.finished(),
      onRefused: () => this.checkHealth(generation),
      log: this.deps.log,
    });
    const dialer = this.dialer;
    const open: TunnelOpenHandler = async (request, signal) => {
      const decision = await dialer.open(request, signal);
      if (
        !decision.ok &&
        (decision.code === 'refused' || decision.code === 'unreachable')
      )
        this.checkHealth(generation);
      return decision;
    };
    let connection: LiveArtifactGatewayConnection;
    try {
      connection = new LiveArtifactGatewayConnection({
        url: grant.connectUrl,
        token: grant.token,
        socketFactory: this.deps.socketFactory,
        open,
        renewTimeoutMs: this.timing.renewTimeoutMs,
        port: (): number => this.served.port,
        onHello: (hello): void => {
          if (generation !== this.generation) return;
          this.setState({ kind: 'connected', since: this.deps.now() });
          this.scheduleRenew(hello.tokenExpiresAt, generation);
          this.startHealthChecks(generation);
        },
        onRenewed: (expiresAt): void => {
          if (generation === this.generation)
            this.scheduleRenew(expiresAt, generation);
        },
        onEnd: (end): void => this.ended(end, generation),
      });
    } catch {
      this.backoff();
      return;
    }
    this.connection = connection;
  }

  private ended(end: LiveArtifactConnectionEnd, generation: number): void {
    if (generation !== this.generation || this.finished()) return;
    const { stateValue } = this;
    const stable =
      stateValue.kind === 'connected' &&
      this.deps.now() - stateValue.since >= this.timing.stableMs;
    if (stable) this.reconnectDelay = this.timing.reconnectMs;
    this.connection = null;
    this.stopConnectionTimers();
    this.dialer?.close();
    this.dialer = null;
    if (end.kind === 'stopped') return;
    this.deps.log('Live artifact connection ended', {
      end: end.kind === 'gateway' ? end.reason : end.kind,
    });
    if (end.kind !== 'gateway') {
      this.backoff();
      return;
    }
    switch (end.reason) {
      case 'revoked':
        this.serverCheckDue = true;
        if (!stable) {
          this.backoff();
          return;
        }
        this.setState({ kind: 'connecting' });
        this.later(0, () => this.attempt());
        return;
      case 'tokenExpired':
        if (!stable) {
          this.backoff();
          return;
        }
        this.later(0, () => this.attempt());
        return;
      case 'replaced':
        this.offline('replaced', this.timing.replacedMs);
        return;
      case 'budgetExceeded':
        this.offline('budgetExceeded', this.timing.budgetMs);
        return;
      case 'protocol':
      case 'shutdown':
        this.backoff();
        return;
    }
  }

  private scheduleRenew(expiresAt: string, generation: number): void {
    if (this.renewTimer !== null) clearTimeout(this.renewTimer);
    const expiry = Date.parse(expiresAt);
    const wait = Number.isFinite(expiry)
      ? Math.max(0, expiry - this.deps.now() - this.timing.renewBeforeMs)
      : 0;
    this.renewTimer = setTimeout(() => {
      this.renewTimer = null;
      void this.renew(expiry, generation);
    }, wait);
    this.renewTimer.unref?.();
  }

  private async renew(expiry: number, generation: number): Promise<void> {
    if (generation !== this.generation || this.connection === null) return;
    try {
      const grant = await this.deps.connectorToken();
      if (generation !== this.generation) return;
      this.connection?.renew(grant.token);
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof LiveArtifactTokenError && error.failure === 'gone') {
        this.tokenFailed(error);
        return;
      }
      const retry = Math.min(10_000, Math.max(0, expiry - this.deps.now()));
      if (retry <= 0) return;
      this.renewTimer = setTimeout(() => {
        this.renewTimer = null;
        void this.renew(expiry, generation);
      }, retry);
      this.renewTimer.unref?.();
    }
  }

  private startHealthChecks(generation: number): void {
    if (this.healthTimer !== null) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(
      () => this.checkHealth(generation),
      this.timing.onlineCheckMs,
    );
    this.healthTimer.unref?.();
  }

  private checkHealth(generation: number): void {
    if (this.checking || generation !== this.generation) return;
    if (this.stateValue.kind !== 'connected') return;
    this.checking = true;
    void probeLiveArtifactPort(
      this.served.port,
      this.served.policy,
      this.deps.guard,
    )
      .catch((): Awaited<ReturnType<typeof probeLiveArtifactPort>> => ({
        ok: false,
        reason: 'ownershipUnavailable',
      }))
      .then((verdict) => {
        if (generation !== this.generation || this.finished()) return;
        if (verdict.ok) {
          this.undecidedChecks = 0;
          return;
        }
        if (verdict.reason === 'ownershipUnavailable') {
          this.undecidedChecks += 1;
          if (this.undecidedChecks < 2) return;
        }
        this.undecidedChecks = 0;
        this.generation += 1;
        this.offlineDelay = this.timing.offlinePollMs;
        this.offline(verdict.reason, this.offlineDelay);
      })
      .finally(() => {
        this.checking = false;
      });
  }

  private stopConnectionTimers(): void {
    if (this.renewTimer !== null) clearTimeout(this.renewTimer);
    this.renewTimer = null;
    if (this.healthTimer !== null) clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  private dropConnection(): void {
    this.stopConnectionTimers();
    const connection = this.connection;
    this.connection = null;
    this.dialer?.close();
    this.dialer = null;
    connection?.close();
  }
}
