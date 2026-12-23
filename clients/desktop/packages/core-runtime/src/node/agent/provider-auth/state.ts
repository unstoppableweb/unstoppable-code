import type {
  CoreProviderAuthObserveParams,
  CoreProviderAuthObserveResult,
  CoreProviderAuthProvider,
  CoreProviderAuthProviderState,
  CoreProviderAuthSignIn,
  CoreProviderAuthSnapshot,
  CoreProviderAuthStatus,
  CoreProviderAuthTransition,
} from '@canopy/protocol/canopy-core';

// ---------------------------------------------------------------------------
// The native provider auth state machine (CAN-9909 A3), moved from Electron
// main's provider-auth-state.ts. The core daemon holds the one instance and is
// its one writer. It never probes and never touches a session: it records what
// main observed and answers what changed, and main acts on its own sessions.
// ---------------------------------------------------------------------------

/** The fingerprint main's Claude path uses; Codex sends its own. */
export function fingerprintProviderAuthStatus(
  status: CoreProviderAuthStatus,
): string {
  if (status.authenticated) {
    const accountIdentity = (status.accountEmail ?? status.accountLabel ?? '')
      .trim()
      .toLowerCase();
    return `auth:${status.accountKind ?? 'unknown'}:${accountIdentity}`;
  }
  return 'unauthenticated';
}

function emptyProviderState(): CoreProviderAuthProviderState {
  return {
    cache: null,
    lastConfirmedStatus: null,
    confirmedFingerprint: null,
    pendingFingerprint: null,
    unknownSessionBaseline: false,
    indeterminateBaselineAtMs: null,
    lastSignIn: null,
  };
}

export interface ProviderAuthStateMachine {
  snapshot(): CoreProviderAuthSnapshot;
  observe(params: CoreProviderAuthObserveParams): CoreProviderAuthObserveResult;
  /**
   * Monotonic counter incremented whenever a confirmed positive sign-in lands
   * on the state machine for `provider`. Daemon-initiated probes capture this
   * before spawning so a slower probe cannot overwrite a newer sign-in.
   */
  signInSequence(provider: CoreProviderAuthProvider): number;
}

export function createProviderAuthStateMachine(options: {
  readonly epoch: string;
  readonly now?: () => number;
}): ProviderAuthStateMachine {
  const now = options.now ?? Date.now;
  let revision = 0;
  const signInSeq: Record<CoreProviderAuthProvider, number> = {
    claude: 0,
    codex: 0,
  };
  const providers: Record<
    CoreProviderAuthProvider,
    CoreProviderAuthProviderState
  > = { claude: emptyProviderState(), codex: emptyProviderState() };

  // One proven desktop peer sends observations. Its sequence restarts with
  // main, independently of the daemon epoch. Baseline reports carry no probe.
  const lastOrder = new Map<
    CoreProviderAuthProvider,
    NonNullable<CoreProviderAuthObserveParams['order']>
  >();
  // A failure does not fence older observations: an earlier sign-in that
  // lands after it still records its identity, but not over the newer failure.
  // The watermark is monotonic per source.
  const lastFailure = new Map<
    CoreProviderAuthProvider,
    NonNullable<CoreProviderAuthObserveParams['order']>
  >();
  const snapshot = (): CoreProviderAuthSnapshot => ({
    epoch: options.epoch,
    revision,
    providers: {
      claude: structuredClone(providers.claude),
      codex: structuredClone(providers.codex),
    },
  });

  /** A confirmed sign-in to report, or the cleared replay on a sign-out. */
  const signIn = (
    state: CoreProviderAuthProviderState,
    status: CoreProviderAuthStatus,
    fingerprint: string,
    connectSource: CoreProviderAuthSignIn['connectSource'],
  ): CoreProviderAuthSignIn | null => {
    if (!status.authenticated) {
      state.lastSignIn = null;
      return null;
    }
    const event: CoreProviderAuthSignIn = {
      status,
      fingerprint,
      connectSource,
    };
    state.lastSignIn = event;
    return event;
  };

  type Decision = Omit<CoreProviderAuthTransition, 'provider' | 'reason'>;

  /** Main's former `observeProviderAuthStatus`, without the side effects. */
  const applyObservation = (
    state: CoreProviderAuthProviderState,
    status: CoreProviderAuthStatus,
    confirmed: boolean,
    givenFingerprint: string | null,
    forceInvalidation: boolean,
    explicitInvalidationApplied: boolean,
  ): Decision => {
    if (!confirmed) {
      state.pendingFingerprint = null;
      return { outcome: 'unknown', invalidate: null, signIn: null };
    }
    const fingerprint =
      givenFingerprint ?? fingerprintProviderAuthStatus(status);
    const previous = state.confirmedFingerprint;
    if (previous === null) {
      state.confirmedFingerprint = fingerprint;
      state.pendingFingerprint = null;
      // An in-app sign-in can be the first confirmed check of this run.
      const event = signIn(
        state,
        status,
        fingerprint,
        forceInvalidation || explicitInvalidationApplied
          ? 'in_app'
          : 'at_startup',
      );
      const unknownBaseline = state.unknownSessionBaseline;
      state.unknownSessionBaseline = false;
      return {
        outcome: 'first',
        invalidate: explicitInvalidationApplied
          ? null
          : forceInvalidation
            ? 'interrupt'
            : unknownBaseline
              ? 'preserve'
              : null,
        signIn: event,
      };
    }
    if (forceInvalidation || explicitInvalidationApplied) {
      state.confirmedFingerprint = fingerprint;
      state.pendingFingerprint = null;
      const event =
        previous !== fingerprint
          ? signIn(state, status, fingerprint, 'in_app')
          : null;
      return {
        outcome: 'explicit',
        invalidate: explicitInvalidationApplied ? null : 'interrupt',
        signIn: event,
      };
    }
    if (previous === fingerprint) {
      state.pendingFingerprint = null;
      return { outcome: 'unchanged', invalidate: null, signIn: null };
    }
    if (state.pendingFingerprint !== fingerprint) {
      state.pendingFingerprint = fingerprint;
      return { outcome: 'pending', invalidate: null, signIn: null };
    }
    state.confirmedFingerprint = fingerprint;
    state.pendingFingerprint = null;
    return {
      outcome: 'passive',
      invalidate: 'preserve',
      signIn: signIn(state, status, fingerprint, 'external_change'),
    };
  };

  const markUnknownBaseline = (state: CoreProviderAuthProviderState): void => {
    if (state.confirmedFingerprint === null)
      state.unknownSessionBaseline = true;
  };

  const requireStatus = (
    params: CoreProviderAuthObserveParams,
  ): CoreProviderAuthStatus => {
    if (params.status === null)
      throw new Error(
        `core.providerAuth.observe ${params.kind} needs a status.`,
      );
    return params.status;
  };

  const decide = (params: CoreProviderAuthObserveParams): Decision => {
    const state = providers[params.provider];
    switch (params.kind) {
      case 'probe': {
        const status = requireStatus(params);
        const indeterminate = status.probeFailed === true;
        const decision = applyObservation(
          state,
          status,
          !indeterminate,
          indeterminate ? null : params.fingerprint,
          !indeterminate && params.forceInvalidation,
          params.explicitInvalidationApplied,
        );
        // One probe reading "signed out" is not a sign-out until the next
        // agrees: every reader keeps the confirmed sign-in, so a send is not
        // refused on an unconfirmed answer (CAN-10865).
        if (decision.outcome === 'pending' && !status.authenticated)
          return decision;
        state.cache = { status, checkedAtMs: now() };
        if (!indeterminate) state.lastConfirmedStatus = status;
        return decision;
      }
      case 'probe_failed': {
        // A thrown probe is never a confirmed answer, whatever it was sent as.
        const failure = { ...requireStatus(params), probeFailed: true };
        const decision = applyObservation(
          state,
          failure,
          false,
          null,
          false,
          false,
        );
        // Keep the last confirmed identity across any run of failures.
        const retained = state.lastConfirmedStatus;
        state.cache = {
          status: retained ? { ...retained, probeFailed: true } : failure,
          checkedAtMs: now(),
        };
        return decision;
      }
      case 'baseline': {
        const status = requireStatus(params);
        const indeterminate = status.probeFailed === true;
        const decision = applyObservation(
          state,
          status,
          !indeterminate,
          indeterminate ? null : params.fingerprint,
          false,
          false,
        );
        if (indeterminate) {
          // Recorded nothing, so a later real sign-in must still invalidate.
          markUnknownBaseline(state);
          state.indeterminateBaselineAtMs = now();
        } else {
          state.indeterminateBaselineAtMs = null;
        }
        return decision;
      }
      case 'baseline_failed':
        markUnknownBaseline(state);
        return { outcome: 'recorded', invalidate: null, signIn: null };
      case 'managed_commit': {
        const status = requireStatus(params);
        // Only a verified, signed-in account is ever committed this way.
        if (!status.authenticated || status.probeFailed === true)
          throw new Error(
            'core.providerAuth.observe managed_commit needs a verified sign-in.',
          );
        const fingerprint =
          params.fingerprint ?? fingerprintProviderAuthStatus(status);
        const previous = state.confirmedFingerprint;
        state.confirmedFingerprint = fingerprint;
        state.pendingFingerprint = null;
        state.unknownSessionBaseline = false;
        state.cache = { status, checkedAtMs: now() };
        state.lastConfirmedStatus = status;
        return {
          outcome: 'explicit',
          // The managed lease already interrupted the old sessions.
          invalidate: null,
          signIn:
            previous !== fingerprint
              ? signIn(state, status, fingerprint, 'in_app')
              : null,
        };
      }
    }
  };

  return {
    snapshot,
    signInSequence(provider) {
      return signInSeq[provider];
    },
    observe(params) {
      const { provider, reason, order } = params;
      const previous = lastOrder.get(provider);
      if (
        order &&
        previous?.source === order.source &&
        order.sequence <= previous.sequence &&
        params.kind !== 'baseline_failed'
      ) {
        return {
          snapshot: snapshot(),
          transition: {
            provider,
            reason,
            outcome: 'superseded',
            invalidate: null,
            signIn: null,
          },
          status: providers[provider].cache?.status ?? null,
        };
      }
      const decision = decide(params);
      const failure = lastFailure.get(provider);
      const cache = providers[provider].cache;
      if (params.kind === 'probe_failed') {
        // Only ever forward: an older failure arriving late keeps the newest.
        if (
          order &&
          !(
            failure?.source === order.source &&
            failure.sequence >= order.sequence
          )
        )
          lastFailure.set(provider, order);
      } else if (
        order &&
        cache &&
        failure?.source === order.source &&
        failure.sequence > order.sequence &&
        (params.kind === 'probe' || params.kind === 'managed_commit')
      )
        cache.status = { ...cache.status, probeFailed: true };
      if (
        order &&
        params.kind !== 'baseline_failed' &&
        params.kind !== 'probe_failed'
      )
        lastOrder.set(provider, order);
      if (
        params.kind === 'managed_commit' ||
        (params.kind === 'probe' &&
          params.status?.authenticated === true &&
          !params.status.probeFailed)
      ) {
        signInSeq[provider] += 1;
      }
      revision += 1;
      const applied =
        params.kind === 'managed_commit' ||
        (params.explicitInvalidationApplied &&
          (decision.outcome === 'first' || decision.outcome === 'explicit'));
      const policy = applied ? 'applied' : decision.invalidate;
      if (policy)
        providers[params.provider].sessionChange = {
          revision,
          policy,
          reason: params.reason,
          ...(order && { observation: order }),
        };
      return {
        snapshot: snapshot(),
        transition: {
          provider: params.provider,
          reason: params.reason,
          ...decision,
        },
        status: providers[params.provider].cache?.status ?? null,
      };
    },
  };
}
