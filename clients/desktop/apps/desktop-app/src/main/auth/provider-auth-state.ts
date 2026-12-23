import {
  allowlistedErrorCode,
  allowlistedErrorName,
  type ProviderAuthFailureKind,
} from '../observability/telemetry-error-details';
import { getAntigravityModelEntries } from '@canopy/execution-engine/model-catalog';
import { peekOpenCodeRuntimeAvailability } from '../opencode/runtime-availability';
import { resolveClaudePlanType } from '@canopy/desktop-shared/lib/account-proxy-claude-plan';
import { peekCopilotRuntimeAvailability } from '../copilot/runtime-availability';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type AgentProviderAuthStatus,
  type AgentProviderType,
  type RemoteControlChatProviderAvailability,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  getBundledClaudeBinaryPath,
  getEnhancedEnv,
} from '../pipelines/config-paths';
import { parseGetAccountResponsePayload } from '@canopy/core-runtime/node/agent/providers/codex';
import type { GetAccountResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/GetAccountResponse';
import { getObservedCanonicalCodexHome } from '@canopy/execution-engine/node/codex-runtime';
import { getCodexRuntimeService } from '../codex/runtime-service';
import {
  fetchMockControlPlaneRecord,
  getMockLlmOrigin,
} from '../lib/e2e-mock-control-plane';
import { readClaudeOauthPlanMetadata } from './claude-oauth-credentials';
import { peekCursorRuntimeAvailability } from '../cursor/runtime-availability';
import { peekCursorSignInRequired } from '../cursor/sign-in-state';
import {
  peekRemoteControlProviderSetup,
  providerSetupForDestination,
} from '../remote-projection/provider-setup-status';
import { invalidateCodexSpeedCatalog } from '../model-routing/codex-account-models';
import {
  getObservabilityService,
  peekObservabilityService,
} from '../observability';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';
import type {
  CoreProviderAuthEventsItem,
  CoreProviderAuthObserveParams,
  CoreProviderAuthObserveResult,
  CoreProviderAuthProviderState,
  CoreProviderAuthSnapshot,
  CoreProviderAuthStatus,
} from '@canopy/protocol/canopy-core';
import {
  followProviderAuthEventsOnDaemon,
  observeProviderAuthOnDaemon,
  ProviderAuthOwnerUnavailableError,
  readProviderAuthStateOnDaemon,
  readClaudeAuthStatusOnDaemon,
  readCodexAuthStatusOnDaemon,
  selectDaemonProviderAuth,
} from './daemon-provider-auth-route';
import {
  beginCodexAccountCutover,
  beginCodexAccountTransition,
  isCodexAccountCutoverPending,
  nextCodexAccountCutoverGeneration,
} from './codex-account-transition';

const execFileAsync = promisify(execFile);

/**
 * Timeout for a single provider auth CLI probe. Deliberately generous
 * (was 10s) so a slow-but-recoverable spawn — e.g. during a bundled-binary
 * swap on auto-update — is retried rather than counted as a failure.
 *
 * Tail-latency trade-off (intentional): with the single non-ENOENT retry, a
 * probe that truly hangs can block a `forceRefresh` caller for up to ~40s
 * (20s + {@link AUTH_PROBE_RETRY_BACKOFF_MS} + 20s). This is on the
 * interactive gating path ({@link isProviderNativelyAuthenticated}, terminal
 * launch, worker retry/run). We accept the worst case because it is TTL-cached
 * and request-deduped, and because the alternative — a short timeout that
 * false-fails a recoverable spawn — is the exact regression this change fixes.
 * If this ever needs tightening, cap the *total* budget across both attempts
 * rather than shrinking a single attempt below the binary's cold-start time.
 */
const AUTH_PROBE_TIMEOUT_MS = 20_000;
/** Backoff before the single non-ENOENT retry of an auth CLI probe. */
const AUTH_PROBE_RETRY_BACKOFF_MS = 250;
/**
 * Short cache TTL for a probe-failure entry so an inconclusive read recovers
 * quickly instead of pinning a stale "unknown" for the full confirmed TTL.
 */
const PROBE_FAILURE_TTL_MS = 3_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const invalidOutputErrors = new WeakSet<Error>();

function invalidOutputError(message: string): Error {
  const error = new Error(message);
  invalidOutputErrors.add(error);
  return error;
}

function providerAuthFailureMetadata(error: unknown): {
  errorName: string;
  errorCode?: string;
  failureKind: ProviderAuthFailureKind;
  exitCode?: number;
} {
  try {
    const object =
      (typeof error === 'object' && error !== null) ||
      typeof error === 'function'
        ? error
        : undefined;
    const name: unknown = object ? Reflect.get(object, 'name') : undefined;
    const code: unknown = object ? Reflect.get(object, 'code') : undefined;
    const killed: unknown = object ? Reflect.get(object, 'killed') : undefined;
    const signal: unknown = object ? Reflect.get(object, 'signal') : undefined;
    const errorName = allowlistedErrorName(name);
    const exitCode =
      typeof code === 'number' &&
      Number.isFinite(code) &&
      Number.isInteger(code)
        ? code
        : undefined;
    const failureKind: ProviderAuthFailureKind =
      code === 'ENOENT'
        ? 'missing_cli'
        : code === 'ETIMEDOUT' ||
            errorName === 'TimeoutError' ||
            (killed === true &&
              typeof signal === 'string' &&
              signal.length > 0 &&
              code == null)
          ? 'timeout'
          : exitCode !== undefined && exitCode !== 0
            ? 'exit_nonzero'
            : error instanceof SyntaxError ||
                (error instanceof Error && invalidOutputErrors.has(error))
              ? 'invalid_output'
              : 'other';
    return {
      errorName,
      errorCode: allowlistedErrorCode(code),
      failureKind,
      exitCode,
    };
  } catch {
    return { errorName: 'Error', failureKind: 'other' };
  }
}

/**
 * Emit a diagnostic + structured warn when an auth probe fails. Fire-and-forget:
 * never throws into the auth path. A failed probe is money-adjacent (it must not
 * be misread as a logout that force-routes to credits), so it is always logged.
 */
function recordProviderAuthProbeFailure(
  provider: AuthObservedProvider,
  error: unknown,
  retainedConfirmed: boolean,
): void {
  const metadata = providerAuthFailureMetadata(error);
  let message = 'Provider auth probe failed.';
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    // Local message inspection must not suppress safe structured reporting.
  }
  const reason = `${provider} auth probe failed (retainedConfirmed=${retainedConfirmed})`;
  try {
    logMainProcessWarn(`provider-auth: ${reason}`, message);
  } catch {
    // Logging must never break the auth probe being diagnosed.
  }
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'provider_auth_probe_failed',
      ...metadata,
      reason,
      error: message,
    });
  } catch {
    // Diagnostics are best-effort and must never throw into the auth path.
  }
}

type AuthObservedProvider = Extract<AgentProviderType, 'claude' | 'codex'>;

/**
 * Cooldown between repeat baseline probes for a stable-indeterminate provider.
 * Matches the provider status-cache TTL below so the two reconverge on the same
 * cadence.
 */
const INDETERMINATE_BASELINE_RETRY_TTL_MS = 30_000;
const CLAUDE_AUTH_STATUS_CACHE_TTL_MS = 30_000;
let claudeAuthStatusRefresh: Promise<AgentProviderAuthStatus> | null = null;
const CODEX_AUTH_STATUS_CACHE_TTL_MS = 30_000;
let codexAuthStatusRefresh: Promise<AgentProviderAuthStatus> | null = null;

// ---------------------------------------------------------------------------
// CAN-9909 A3: core-daemon is the one writer of the native auth state (the
// confirmed and pending fingerprints, the session-baseline flags, the status
// cache and the last confirmed sign-in). Main runs the probes, sends each
// result with `core.providerAuth.observe`, and reacts to each revision itself:
// it interrupts its own sessions, drops its Codex speed catalog and tells its
// sign-in listeners. `visible` is a read-only mirror of the daemon's latest
// revision for the synchronous peeks below; only daemon snapshots replace it.
// ---------------------------------------------------------------------------

const PROVIDERS = ['claude', 'codex'] as const;

/** The newest daemon revision main has seen. */
let latest: CoreProviderAuthSnapshot | null = null;
/** Only successfully applied owner snapshots are visible to synchronous callers. */
interface Follower {
  visible?: CoreProviderAuthProviderState;
  /** Session and listener effects survive an empty owner epoch. */
  sessions: string | null;
  unknownBaseline: boolean;
  notified: string | null;
  epoch?: string;
  revision: number;
  observations: number;
  deferred?: Promise<void>;
  resume?: () => void;
  tail?: Promise<void>;
  failed: boolean;
  signIn: number;
  unrecorded?: number;
  signingIn: number;
  /** The last explicit sign-in (post-login probe or managed commit). */
  explicitSignIn: number;
  explicitSigningIn: number;
  /** Callers waiting for in-flight sign-ins to settle. */
  settled: Array<() => void>;
  reportPending: boolean;
  reporting: boolean;
  /**
   * The interrupt each explicit sign-in owes, keyed by its observation
   * sequence, whichever delivery runs it: its lost reply's fallback, its
   * stream item or a reconnect read of the owner's decision for it.
   */
  retirements: Map<number, Retirement>;
}

interface Retirement {
  reason: string;
  done?: Promise<void>;
}

/** The fallback and the owner's delivery of one sign-in interrupt once. */
function retireOnce(
  provider: AuthObservedProvider,
  retirement: Retirement,
): Promise<void> {
  retirement.done ??= enqueueProviderInvalidation(
    provider,
    retirement.reason,
    'interrupt',
  );
  return retirement.done;
}

function newFollower(): Follower {
  return {
    sessions: null,
    unknownBaseline: false,
    notified: null,
    revision: 0,
    observations: 0,
    failed: false,
    signIn: 0,
    signingIn: 0,
    explicitSignIn: 0,
    explicitSigningIn: 0,
    settled: [],
    reportPending: false,
    reporting: false,
    retirements: new Map(),
  };
}

const followers = { claude: newFollower(), codex: newFollower() };
let ownerInSync = false;
let generation = 0;
let contacts = 0;
const observationSource = randomUUID();
let stopFollowing: (() => void) | null = null;
const hydratedSignIns = new Map<AuthObservedProvider, string>();

function mirrorCurrent(provider: AuthObservedProvider): boolean {
  const follower = followers[provider];
  return (
    ownerInSync &&
    follower.unrecorded === undefined &&
    !follower.signingIn &&
    !follower.tail &&
    !follower.failed &&
    selectDaemonProviderAuth()
  );
}

function mirrorState(
  provider: AuthObservedProvider,
): CoreProviderAuthProviderState | null {
  return followers[provider].visible ?? null;
}

function mirrorCache(
  provider: AuthObservedProvider,
): { status: AgentProviderAuthStatus; checkedAtMs: number } | null {
  return mirrorState(provider)?.cache ?? null;
}

/**
 * How a confirmed sign-in came about: the first confirmation this launch, a
 * sign-in through the app, or an account change made outside it.
 */
export type ProviderAccountConnectSource =
  | 'at_startup'
  | 'in_app'
  | 'external_change';

/** A provider's account was confirmed signed in, as a new fingerprint. */
export interface ConfirmedProviderAuthEvent {
  provider: AuthObservedProvider;
  status: AgentProviderAuthStatus;
  /** The confirmed fingerprint; the same account repeats the same value. */
  fingerprint: string;
  connectSource: ProviderAccountConnectSource;
}

type ConfirmedProviderAuthListener = (
  event: ConfirmedProviderAuthEvent,
) => void;

const confirmedProviderAuthListeners = new Set<ConfirmedProviderAuthListener>();

/**
 * Hear each confirmed sign-in: the first confirmed observation of a signed-in
 * account, an explicit sign-in, a managed Codex sign-in, and a passive account
 * change once it is confirmed. A provider already confirmed signed in when
 * the listener subscribes is replayed to it at once, from the daemon's last
 * confirmed sign-in. A repeat observation of the same account, a sign-out,
 * and an inconclusive probe are not reported. Listeners must be quick and
 * must not throw; a throw is logged and the other listeners still run.
 */
export function subscribeConfirmedProviderAuth(
  listener: ConfirmedProviderAuthListener,
): () => void {
  followProviderAuthOwner();
  confirmedProviderAuthListeners.add(listener);
  for (const provider of PROVIDERS) {
    const signIn = mirrorState(provider)?.lastSignIn;
    if (signIn)
      deliverConfirmedProviderAuth(listener, {
        provider,
        ...signIn,
        ...(hydratedSignIns.get(provider) === signIn.fingerprint && {
          connectSource: 'at_startup' as const,
        }),
      });
  }
  return (): void => {
    confirmedProviderAuthListeners.delete(listener);
  };
}

function deliverConfirmedProviderAuth(
  listener: ConfirmedProviderAuthListener,
  event: ConfirmedProviderAuthEvent,
): void {
  try {
    listener(event);
  } catch (error) {
    logMainProcessWarn(
      `provider-auth: listener failed for ${event.provider} login`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function notifyConfirmedProviderAuth(event: ConfirmedProviderAuthEvent): void {
  for (const listener of Array.from(confirmedProviderAuthListeners))
    deliverConfirmedProviderAuth(listener, event);
}

/** Keep the evidence until an owner acknowledgement or successful retirement. */
function flushBaselineReport(provider: AuthObservedProvider): void {
  const follower = followers[provider];
  if (!follower.reportPending || follower.reporting || !ownerInSync) return;
  follower.reporting = true;
  void observeOnOwner({
    provider,
    kind: 'baseline_failed',
    reason: 'baseline-unrecorded',
    status: null,
    fingerprint: null,
    forceInvalidation: false,
    explicitInvalidationApplied: false,
  })
    .catch(() => undefined)
    .finally(() => {
      follower.reporting = false;
    });
}

/**
 * What a pending transition disagrees on, without the account itself: each
 * fingerprint's account kind and whether both name the same account. Probe
 * paths that disagree (CAN-10866) show here as a kind or account change.
 */
function describePendingFingerprints(
  confirmed: string | null,
  pending: string | null,
): string {
  const parts = (
    fingerprint: string | null,
  ): { kind: string; account: string | null } => {
    if (fingerprint === null) return { kind: 'none', account: null };
    // `auth:<kind>:<account>[:<suffix>]`: a suffix such as Codex's API key
    // revision is not the account, so only the third segment is compared.
    const [scheme, kind, account] = fingerprint.split(':');
    return scheme === 'auth' && kind !== undefined
      ? { kind: `auth:${kind}`, account: account ?? null }
      : {
          kind: fingerprint === 'unauthenticated' ? fingerprint : 'other',
          account: null,
        };
  };
  const from = parts(confirmed);
  const to = parts(pending);
  const sameAccount =
    from.account !== null && from.account === to.account ? 'yes' : 'no';
  return `confirmed ${from.kind}, observed ${to.kind}, same account ${sameAccount}`;
}

/**
 * Apply one provider's effects in revision order. A state read can overtake
 * both deliveries of a transition, so the owner also projects the last
 * session decision. Only successful work advances the session watermark.
 */
async function applySnapshot(
  provider: AuthObservedProvider,
  follower: Follower,
  snapshot: CoreProviderAuthSnapshot,
  transition?: CoreProviderAuthEventsItem['transition'],
): Promise<void> {
  const state = snapshot.providers[provider];
  const now = state.confirmedFingerprint;
  const initial = follower.epoch === undefined;
  if (transition?.outcome === 'pending')
    logMainProcessWarn(
      `provider-auth: observed possible ${provider} auth transition; awaiting confirmation (${transition.reason}; ${describePendingFingerprints(now, state.pendingFingerprint)})`,
    );
  else if (transition?.outcome === 'passive')
    logMainProcessInfo(
      `provider-auth: confirmed passive ${provider} auth transition; preserving active turns (${transition.reason})`,
    );
  else if (transition?.outcome === 'explicit')
    logMainProcessInfo(
      `provider-auth: applying explicit ${provider} auth transition (${transition.reason})`,
    );
  const change = state.sessionChange;
  const missed =
    !initial &&
    change &&
    (follower.epoch !== snapshot.epoch || change.revision > follower.revision)
      ? change
      : undefined;
  const decision = missed?.policy ?? transition?.invalidate;
  // The decision names its observation; only that sign-in's record matches.
  const decided =
    missed ??
    (transition && change?.revision === snapshot.revision ? change : undefined);
  const observed =
    decided?.observation?.source === observationSource
      ? decided.observation.sequence
      : undefined;
  const untracked = follower.unknownBaseline || follower.reportPending;
  const mustRetire =
    now !== null &&
    (untracked || (follower.sessions !== null && follower.sessions !== now));
  if (decision !== 'applied' && (decision || mustRetire)) {
    const reason =
      missed?.reason ??
      (transition?.invalidate ? transition.reason : 'daemon-resync');
    const retirement =
      decision === 'interrupt' && observed !== undefined
        ? follower.retirements.get(observed)
        : undefined;
    if (retirement && observed !== undefined) {
      follower.retirements.delete(observed);
      await retireOnce(provider, retirement);
    } else
      await enqueueProviderInvalidation(
        provider,
        reason,
        decision ?? 'preserve',
      );
  }
  if (followers[provider] !== follower) return;
  // Older sign-ins' decisions are never replayed past this one: drop the
  // records their fallbacks already ran.
  if (observed !== undefined)
    for (const [sequence, record] of follower.retirements)
      if (sequence < observed && record.done)
        follower.retirements.delete(sequence);
  if (now === null) {
    // An empty epoch does not establish a new session or notification base.
    follower.unknownBaseline ||= state.unknownSessionBaseline;
    if (state.unknownSessionBaseline) follower.reportPending = false;
    else if (follower.sessions !== null || follower.unknownBaseline)
      follower.reportPending = true;
  } else {
    follower.sessions = now;
    follower.unknownBaseline = false;
    follower.reportPending = false;
  }
  follower.epoch = snapshot.epoch;
  follower.revision = snapshot.revision;
  follower.visible = state;
  follower.failed = false;
  if (now !== null && follower.notified !== now) {
    hydratedSignIns.delete(provider);
    const signIn = transition?.signIn ?? state.lastSignIn;
    const previous = follower.notified;
    follower.notified = signIn?.fingerprint ?? null;
    if (signIn) {
      const hydrated = initial && !transition?.signIn;
      if (hydrated) hydratedSignIns.set(provider, signIn.fingerprint);
      notifyConfirmedProviderAuth({
        provider,
        ...signIn,
        connectSource: hydrated
          ? 'at_startup'
          : previous !== null && signIn.connectSource === 'at_startup'
            ? 'external_change'
            : signIn.connectSource,
      });
    }
  }
  flushBaselineReport(provider);
}

/** A read across a gap waits for every outstanding observation of its provider. */
function queueEffects(
  provider: AuthObservedProvider,
  snapshot: CoreProviderAuthSnapshot,
  gap: boolean,
  transition?: CoreProviderAuthEventsItem['transition'],
): void {
  const follower = followers[provider];
  if (gap && follower.observations > 0)
    follower.deferred ??= new Promise<void>((resolve) => {
      follower.resume = resolve;
    });
  const gate = follower.deferred;
  const previous = follower.tail ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      if (gate) await gate;
      await applySnapshot(provider, follower, snapshot, transition);
    });
  follower.tail = next;
  const finish = (): void => {
    if (follower.tail === next) follower.tail = undefined;
  };
  void next.then(finish, () => {
    follower.failed = true;
    finish();
  });
}

function acceptSnapshot(
  snapshot: CoreProviderAuthSnapshot,
  transition?: CoreProviderAuthEventsItem['transition'],
  readSentAt?: number,
): void {
  const previous = latest;
  const sameEpoch = previous?.epoch === snapshot.epoch;
  if (sameEpoch && snapshot.revision < previous.revision) return;
  const duplicate = sameEpoch && snapshot.revision === previous.revision;
  const gap =
    previous !== null &&
    (!sameEpoch || !transition || snapshot.revision > previous.revision + 1);
  latest = snapshot;
  ownerInSync = true;
  for (const provider of PROVIDERS) {
    const follower = followers[provider];
    if (
      readSentAt !== undefined &&
      follower.unrecorded !== undefined &&
      readSentAt > follower.unrecorded &&
      !follower.signingIn &&
      snapshot.providers[provider].cache?.status.authenticated === true
    )
      follower.unrecorded = undefined;
    if (duplicate) {
      if (follower.failed && !follower.tail)
        queueEffects(provider, snapshot, false);
      else flushBaselineReport(provider);
      continue;
    }
    queueEffects(
      provider,
      snapshot,
      gap,
      transition?.provider === provider ? transition : undefined,
    );
  }
}

function followProviderAuthOwner(): void {
  if (stopFollowing || !selectDaemonProviderAuth()) return;
  stopFollowing = followProviderAuthEventsOnDaemon({
    onItem: (item) => acceptSnapshot(item.snapshot, item.transition),
    onDetached: () => {
      generation += 1;
      ownerInSync = false;
    },
    onAttached: () => {
      const attached = generation;
      const sentAt = ++contacts;
      void readProviderAuthStateOnDaemon()
        .then((snapshot) => {
          if (attached === generation)
            acceptSnapshot(snapshot, undefined, sentAt);
        })
        .catch(() => undefined);
    },
  });
}

export function readClaudeSettingsAuthStatus(options: {
  readonly forceRefresh?: boolean;
}): Promise<AgentProviderAuthStatus> {
  followProviderAuthOwner();
  const attached = generation;
  const sentAt = ++contacts;
  return readClaudeAuthStatusOnDaemon(options, (snapshot, transition) => {
    // A reply from a detached owner must not replace a newer daemon epoch.
    if (
      attached === generation ||
      (ownerInSync && snapshot.epoch === latest?.epoch)
    )
      acceptSnapshot(snapshot, transition, sentAt);
  });
}

export function readCodexSettingsAuthStatus(options: {
  readonly forceRefresh?: boolean;
}): Promise<AgentProviderAuthStatus> {
  followProviderAuthOwner();
  const attached = generation;
  const sentAt = ++contacts;
  return readCodexAuthStatusOnDaemon(options, (snapshot, transition) => {
    // A reply from a detached owner must not replace a newer daemon epoch.
    if (
      attached === generation ||
      (ownerInSync && snapshot.epoch === latest?.epoch)
    )
      acceptSnapshot(snapshot, transition, sentAt);
  });
}

async function observeOnOwner(
  params: CoreProviderAuthObserveParams,
  retirement?: Retirement,
): Promise<CoreProviderAuthObserveResult> {
  const { provider, kind, status } = params;
  followProviderAuthOwner();
  const follower = followers[provider];
  const sentAt = ++contacts;
  const attached = generation;
  const positive = status?.authenticated === true && !status.probeFailed;
  const explicit = positive && isExplicitSignIn(params);
  if (positive) {
    follower.signIn = sentAt;
    follower.unrecorded = sentAt;
    follower.signingIn += 1;
  }
  if (explicit) {
    follower.explicitSignIn = sentAt;
    follower.explicitSigningIn += 1;
  }
  follower.observations += 1;
  // Kept past a lost reply, so a later delivery of its decision reuses it.
  if (retirement) follower.retirements.set(sentAt, retirement);
  let replied = false;
  try {
    const result = await observeProviderAuthOnDaemon({
      ...params,
      order: { source: observationSource, sequence: sentAt },
    });
    // A reply can outlive its stream. Never use an old connection to replace
    // a newer epoch or to restore confidence after a detach.
    if (
      attached === generation ||
      (ownerInSync && result.snapshot.epoch === latest?.epoch)
    ) {
      acceptSnapshot(result.snapshot, result.transition);
      if (
        follower.unrecorded !== undefined &&
        sentAt >= follower.unrecorded &&
        result.transition.outcome !== 'superseded' &&
        (positive ||
          (kind === 'probe' && !status?.probeFailed && !follower.signingIn))
      )
        follower.unrecorded = undefined;
    }
    replied = true;
    return result;
  } catch (error) {
    if (attached === generation) ownerInSync = false;
    throw error;
  } finally {
    if (positive) follower.signingIn -= 1;
    if (explicit) follower.explicitSigningIn -= 1;
    follower.observations -= 1;
    if (!follower.observations) {
      follower.resume?.();
      follower.resume = undefined;
      follower.deferred = undefined;
    }
    if (!follower.signingIn)
      for (const resolve of follower.settled.splice(0)) resolve();
    await follower.tail;
    // A reply means the owner's delivery is the only one; nothing to share.
    if (replied) follower.retirements.delete(sentAt);
  }
}

/** Resolves once no sign-in is in flight and its effects have been applied. */
async function signInsSettled(provider: AuthObservedProvider): Promise<void> {
  const follower = followers[provider];
  while (follower.signingIn > 0 || follower.tail) {
    if (follower.signingIn > 0)
      await new Promise<void>((resolve) => follower.settled.push(resolve));
    else await follower.tail?.catch(() => undefined);
  }
}

/**
 * The answer for a probe a newer sign-in superseded: once that sign-in has
 * settled the owner's state is the answer, not "couldn't verify".
 */
async function supersededProbeAnswer(
  provider: AuthObservedProvider,
  started: number | undefined,
  fallback: AgentProviderAuthStatus,
): Promise<AgentProviderAuthStatus> {
  if (started === undefined || !probeSuperseded(provider, started, false))
    return fallback;
  await signInsSettled(provider);
  return currentProbeAnswer(provider, fallback);
}

/**
 * A sign-in the user just made through the app. Only another explicit sign-in
 * may supersede it; a routine check that confirmed the same account first
 * must not swallow its transition and session interrupt.
 */
function isExplicitSignIn(params: CoreProviderAuthObserveParams): boolean {
  return (
    params.status?.authenticated === true &&
    !params.status.probeFailed &&
    (params.forceInvalidation || params.explicitInvalidationApplied)
  );
}

/** True when a sign-in newer than this probe's start was sent to the owner. */
function probeSuperseded(
  provider: AuthObservedProvider,
  started: number,
  explicit: boolean,
): boolean {
  const follower = followers[provider];
  return explicit
    ? started < follower.explicitSignIn || follower.explicitSigningIn > 0
    : started < follower.signIn || follower.signingIn > 0;
}

/** The answer while the owner can't record a probe: unknown, never signed out. */
function ownerUnavailableStatus(label: string): AgentProviderAuthStatus {
  return {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: `Could not verify ${label} authentication.`,
    probeFailed: true,
  };
}

/** The status's own fields only, so the owner's strict schema accepts it. */
function wireStatus(status: AgentProviderAuthStatus): CoreProviderAuthStatus {
  const wire: CoreProviderAuthStatus = {
    authenticated: status.authenticated,
    accountLabel: status.accountLabel,
    detail: status.detail,
    error: status.error,
  };
  if (status.accountEmail !== undefined)
    wire.accountEmail = status.accountEmail;
  if (status.planType !== undefined) wire.planType = status.planType;
  if (status.workspaceName !== undefined)
    wire.workspaceName = status.workspaceName;
  if (status.accountKind !== undefined) wire.accountKind = status.accountKind;
  if (status.authFingerprint !== undefined)
    wire.authFingerprint = status.authFingerprint;
  if (status.probeFailed !== undefined) wire.probeFailed = status.probeFailed;
  if (status.userSuppliedCredential !== undefined)
    wire.userSuppliedCredential = status.userSuppliedCredential;
  if (status.probeRetryable !== undefined)
    wire.probeRetryable = status.probeRetryable;
  return wire;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  return typeof field === 'string' && field.trim().length > 0
    ? field.trim()
    : null;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | null {
  const field = value[key];
  return typeof field === 'boolean' ? field : null;
}

function isMissingExecutableError(error: unknown): boolean {
  const errorCode =
    isRecord(error) && typeof error.code === 'string' ? error.code : null;
  return (
    errorCode === 'ENOENT' ||
    (error instanceof Error && error.message.includes('ENOENT'))
  );
}

/**
 * Unwrap the stdout of a non-zero `claude auth status --json` exit **only** when
 * it carries an explicit `loggedIn: false`, which is Claude CLI's normal
 * signed-out exit. Any other non-zero exit stays an inconclusive probe failure.
 *
 * Non-OAuth configurations are deliberately NOT a concern here: unlike Codex —
 * where a custom `model_provider` yields a successful-but-indeterminate read
 * that must not be treated as a logout — every third-party Claude configuration
 * reports `loggedIn: true` and exits 0. Verified against the bundled binary,
 * including with an empty `CLAUDE_CONFIG_DIR` so no OAuth credential could be
 * masking the result:
 *
 * - `CLAUDE_CODE_USE_BEDROCK=1` → `{ loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' }`
 * - `CLAUDE_CODE_USE_VERTEX=1`  → `{ loggedIn: true, authMethod: 'third_party', apiProvider: 'vertex' }`
 * - `ANTHROPIC_API_KEY=…`       → `{ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }`
 * - `ANTHROPIC_BASE_URL=…`      → `{ loggedIn: true, … }`
 *
 * So a `loggedIn: false` reaching this function is a genuine signed-out state,
 * never a user whose own provider is about to be suppressed by
 * `buildClaudeProxyEnv`. `provider-auth-state.test.ts` pins these payloads as
 * authenticated so a future CLI change that starts reporting `loggedIn: false`
 * for a third-party provider fails a test instead of silently rerouting spend.
 */
function readConfirmedClaudeLogoutStdout(error: unknown): string | null {
  if (!isRecord(error) || typeof error.stdout !== 'string') {
    return null;
  }

  try {
    const payload: unknown = JSON.parse(error.stdout);
    return isRecord(payload) && readBoolean(payload, 'loggedIn') === false
      ? error.stdout
      : null;
  } catch {
    return null;
  }
}

function fingerprintStatus(status: AgentProviderAuthStatus): string {
  if (status.authenticated) {
    const accountIdentity = (status.accountEmail ?? status.accountLabel ?? '')
      .trim()
      .toLowerCase();
    return `auth:${status.accountKind ?? 'unknown'}:${accountIdentity}`;
  }
  return 'unauthenticated';
}

function isCodexApiKeyStatus(status: AgentProviderAuthStatus): boolean {
  return status.authenticated && status.accountLabel === 'API key';
}

function hashCredentialRevision(value: string | Buffer): string {
  const hash = createHash('sha256');
  if (typeof value === 'string') {
    hash.update(value, 'utf8');
  } else {
    hash.update(value);
  }
  return hash.digest('hex').slice(0, 16);
}

function readCodexAuthFileCredentialRevision(
  env: Record<string, string | undefined>,
): string | null {
  const codexHome =
    getObservedCanonicalCodexHome() ??
    (env.CODEX_HOME?.trim() || path.join(env.HOME ?? homedir(), '.codex'));
  const authFilePath = path.join(codexHome, 'auth.json');
  try {
    if (!existsSync(authFilePath)) {
      return null;
    }
    return `auth-file:${hashCredentialRevision(readFileSync(authFilePath))}`;
  } catch {
    return null;
  }
}

function readCodexApiKeyCredentialRevision(): string {
  const env = getEnhancedEnv({ environment: false });
  const apiKey =
    typeof env.OPENAI_API_KEY === 'string' ? env.OPENAI_API_KEY.trim() : '';
  return (
    readCodexAuthFileCredentialRevision(env) ??
    (apiKey ? `env:${hashCredentialRevision(apiKey)}` : null) ??
    'unknown'
  );
}

export function fingerprintCodexAuthStatus(
  status: AgentProviderAuthStatus,
): string {
  if (!isCodexApiKeyStatus(status)) {
    return fingerprintStatus(status);
  }
  return `${fingerprintStatus(status)}:api-key:${readCodexApiKeyCredentialRevision()}`;
}

/** A recovery identity must change even when a separate CLI swaps credentials. */
export function fingerprintCodexRecoveryIdentity(
  status: AgentProviderAuthStatus,
): string | null {
  if (!status.authenticated || status.probeFailed) return null;
  const stableAccountIdentity =
    status.accountEmail?.trim() || status.accountLabel?.trim() || null;
  const credentialRevision = isCodexApiKeyStatus(status)
    ? readCodexApiKeyCredentialRevision()
    : (readCodexAuthFileCredentialRevision(
        getEnhancedEnv({ environment: false }),
      ) ?? (stableAccountIdentity ? fingerprintStatus(status) : null));
  if (!credentialRevision || credentialRevision === 'unknown') return null;
  return `credential:${status.accountKind ?? 'unknown'}:${credentialRevision}`;
}

const invalidationInFlight = new Map<AuthObservedProvider, Promise<void>>();

async function enqueueProviderInvalidation(
  provider: AuthObservedProvider,
  reason: string,
  activeTurnPolicy: 'interrupt' | 'preserve',
): Promise<void> {
  // Withhold the old Codex account's cached usage as soon as the change is
  // known, not only after its sessions retire: the shared app-server can
  // still answer for it while they drain (CAN-9909).
  const endCodexTransition =
    provider === 'codex' ? beginCodexAccountTransition() : null;
  let next: Promise<void> | undefined;
  try {
    if (endCodexTransition) {
      // Fence immediately; while `draining > 0`, ObservabilityService suppresses
      // any read against the still-draining app-server (CAN-9909).
      try {
        peekObservabilityService()?.noteCodexAccountTransition();
      } catch (error) {
        logMainProcessWarn(
          'provider-auth: codex pre-invalidation fence failed',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const previous = invalidationInFlight.get(provider) ?? Promise.resolve();
    next = previous
      .catch(() => undefined)
      .then(async () => {
        return agentSessionRuntime().invalidateProviderAuthSessions(
          provider,
          reason,
          // A passive identity confirmation can fire from the turn's own
          // start-up (the audit entry warms the account cache); keep that turn.
          activeTurnPolicy === 'preserve'
            ? { activeTurnPolicy, preservePreparingTurns: true }
            : { activeTurnPolicy },
        );
      });
    invalidationInFlight.set(provider, next);
    await next;
  } finally {
    if (next && invalidationInFlight.get(provider) === next) {
      invalidationInFlight.delete(provider);
    }
    // Models and speeds are per account: the old account's Codex catalog
    // must not outlive its sessions.
    if (endCodexTransition) {
      invalidateCodexSpeedCatalog('auth-transition');
      endCodexTransition();
      // A read made while the old sessions drained may still describe the
      // previous account: fence again and read the new one after cutover.
      // While a terminal sign-in cutover holds the transition until its
      // app-server suspend settles, let that cutover emit the final fence.
      if (!isCodexAccountCutoverPending()) {
        try {
          peekObservabilityService()?.noteCodexAccountTransition();
        } catch (error) {
          logMainProcessWarn(
            'provider-auth: codex post-invalidation transition notice failed',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
  }
}

export function resetProviderAuthStateForTests(): void {
  stopFollowing?.();
  stopFollowing = null;
  latest = null;
  generation += 1;
  for (const provider of PROVIDERS) followers[provider] = newFollower();
  hydratedSignIns.clear();
  ownerInSync = false;
  confirmedProviderAuthListeners.clear();
  invalidationInFlight.clear();
  claudeAuthStatusRefresh = null;
  codexAuthStatusRefresh = null;
  lastNativeAuthFailureReprobeAtMs.clear();
}

export async function ensureProviderAuthBaselineForSession(
  provider: AuthObservedProvider,
  reason: string,
): Promise<boolean> {
  const state = mirrorState(provider);
  if (state?.confirmedFingerprint) {
    return true;
  }

  // An indeterminate probe records NOTHING (see below), so the fingerprint
  // check above can never start short-circuiting for this provider. Without a
  // cooldown, a *stable* indeterminate state — a Codex custom `model_provider`
  // is permanent, not transient — makes every `getOrCreateSession`,
  // `sessionMatchesOptions`, and `canPreserveSessionCapabilitySnapshot` pay a
  // fresh UNCACHED probe (`checkCodexAuthStatus` is the raw
  // `admin().request('account/read')`, not the TTL-cached read), i.e. an
  // app-server round trip on essentially every message send.
  //
  // Reuse the provider status-cache TTL so the state still reconverges on its
  // own (a user who fixes their config is picked up within one window) while
  // the steady-state cost drops to at most one probe per TTL. The `catch` path
  // below deliberately does NOT take this cooldown: a thrown probe is genuinely
  // transient and should be retried on the next session check.
  const indeterminateAtMs = state?.indeterminateBaselineAtMs ?? null;
  if (
    indeterminateAtMs !== null &&
    Date.now() - indeterminateAtMs < INDETERMINATE_BASELINE_RETRY_TTL_MS
  ) {
    return false;
  }
  // Without the owner nothing can be recorded, so no baseline exists; the
  // owner hears of this session on the next contact.
  if (!selectDaemonProviderAuth()) {
    followers[provider].reportPending = true;
    return false;
  }

  try {
    const started = ++contacts;
    const status =
      provider === 'claude'
        ? await checkClaudeAuthStatus()
        : await checkCodexAuthStatus();
    // A *successful* probe can still be indeterminate (Codex custom
    // `model_provider`): the owner never labels it confirmed, records no
    // fingerprint, marks the session as created without a baseline (so a
    // later real login still invalidates it) and stamps the cooldown above.
    const indeterminate = status.probeFailed === true;
    if (started < followers[provider].signIn || followers[provider].signingIn)
      return Boolean(mirrorState(provider)?.confirmedFingerprint);
    const baseline = await observeOnOwner({
      provider,
      kind: 'baseline',
      reason,
      status: wireStatus(status),
      fingerprint: indeterminate
        ? null
        : provider === 'codex'
          ? fingerprintCodexAuthStatus(status)
          : fingerprintStatus(status),
      forceInvalidation: false,
      explicitInvalidationApplied: false,
    });
    return !indeterminate && baseline.transition.outcome !== 'superseded';
  } catch {
    await observeOnOwner({
      provider,
      kind: 'baseline_failed',
      reason,
      status: null,
      fingerprint: null,
      forceInvalidation: false,
      explicitInvalidationApplied: false,
    }).catch(() => {
      followers[provider].reportPending = true;
    });
    return false;
  }
}

function buildClaudeAuthDetail(
  payload: Record<string, unknown>,
): string | null {
  const method = readString(payload, 'authMethod');
  const subscription = readString(payload, 'subscriptionType');
  if (method && subscription) {
    return `${method} (${subscription})`;
  }
  return method ?? subscription;
}

/**
 * Map a parsed `claude auth status --json` payload to the renderer-facing auth
 * status. Pure: takes the already-parsed record, so it is unit-testable without
 * spawning a binary or hitting the network.
 */
export function buildClaudeAuthStatusFromPayload(
  payload: Record<string, unknown>,
): AgentProviderAuthStatus {
  const authenticated = readBoolean(payload, 'loggedIn') === true;
  const email = readString(payload, 'email');
  const subscriptionType = readString(payload, 'subscriptionType');
  const authMethod = readString(payload, 'authMethod');
  let accountKind: AgentProviderAuthStatus['accountKind'] = 'unknown';
  if (authenticated) {
    if (subscriptionType) {
      accountKind = 'subscription';
    } else if (authMethod && /api[_\s-]*key/i.test(authMethod)) {
      accountKind = 'api_key';
    }
  }
  return {
    authenticated,
    accountLabel: email ?? readString(payload, 'orgName'),
    detail: buildClaudeAuthDetail(payload),
    error: authenticated ? null : 'Claude is not authenticated.',
    accountEmail: authenticated ? email : null,
    planType: authenticated ? subscriptionType : null,
    accountKind,
  };
}

async function fetchMockClaudeAuthStatus(
  origin: string,
): Promise<AgentProviderAuthStatus> {
  const payload = await fetchMockControlPlaneRecord(
    origin,
    '/__mock/claude/auth',
  );
  return buildClaudeAuthStatusFromPayload(payload);
}

/**
 * `claude auth status --json` reports the billing plan in `subscriptionType`
 * (pro / max / team / enterprise) but hides sub-plan tiers: Max collapses 5x and
 * 20x to a bare `max`, and Team collapses standard/premium seats to `team`. The
 * distinguishing signal lives in the OAuth `rateLimitTier` — a *rate-limit
 * bucket*, not a billing plan — so we consult it only for the ambiguous plans
 * and interpret it in the context of `subscriptionType`:
 *
 * - `max`  → use the raw bucket (`default_claude_max_20x` / `_5x`); the web
 *   catalog normalizes it to the Max 20x / 5x plan key.
 * - `team` → premium seats report `default_claude_max_5x`; emit an explicit
 *   `team-premium` / `team` seat plan-type rather than the raw bucket (which
 *   would otherwise be misread as a personal Max plan downstream).
 *
 * For every other plan `subscriptionType` is authoritative.
 */
async function enrichClaudePlanTypeWithTier(
  status: AgentProviderAuthStatus,
): Promise<AgentProviderAuthStatus> {
  if (!status.authenticated) {
    return status;
  }
  const subscriptionType = status.planType?.trim().toLowerCase() ?? '';
  if (subscriptionType !== 'team' && !subscriptionType.startsWith('max')) {
    return status;
  }
  try {
    const credentials = await readClaudeOauthPlanMetadata();
    const rateLimitTier = credentials?.rateLimitTier;
    return {
      ...status,
      planType:
        resolveClaudePlanType(subscriptionType, rateLimitTier ?? null) ??
        status.planType,
    };
  } catch {
    // Keep the subscriptionType-derived plan type below.
  }
  return status;
}

export async function checkClaudeAuthStatus(): Promise<AgentProviderAuthStatus> {
  if (__CANOPY_E2E__) {
    const mockOrigin = getMockLlmOrigin();
    if (!mockOrigin) {
      throw new Error(
        'E2E Claude auth probe requires CANOPY_MOCK_LLM_BASE_URL.',
      );
    }
    return fetchMockClaudeAuthStatus(mockOrigin);
  }

  const bundledExecutable = getBundledClaudeBinaryPath();
  const runProbe = (executable: string): Promise<{ stdout: string }> =>
    execFileAsync(executable, ['auth', 'status', '--json'], {
      timeout: AUTH_PROBE_TIMEOUT_MS,
      env: getEnhancedEnv({ environment: false }),
      windowsHide: process.platform === 'win32',
    });
  const runProbeWithTransientRetry = async (
    executable: string,
  ): Promise<{ stdout: string }> => {
    try {
      return await runProbe(executable);
    } catch (error: unknown) {
      // Claude CLI exits 1 for a normal signed-out state while still emitting
      // the authoritative JSON payload on stdout. Treat only an explicit
      // `loggedIn: false` payload as a successful auth observation; every
      // other non-zero exit remains an inconclusive probe failure.
      const confirmedLogoutStdout = readConfirmedClaudeLogoutStdout(error);
      if (confirmedLogoutStdout !== null) {
        return { stdout: confirmedLogoutStdout };
      }
      // Missing executables are deterministic. Other failures get one retry
      // for transient swaps, locks, and cold-start timeouts.
      if (isMissingExecutableError(error)) {
        throw error;
      }
      await delay(AUTH_PROBE_RETRY_BACKOFF_MS);
      try {
        return await runProbe(executable);
      } catch (retryError: unknown) {
        // The retry gets the same treatment as the first attempt: a transient
        // failure followed by Claude CLI's normal signed-out exit 1 is still an
        // authoritative logout. Without this, that ordering degrades to
        // `probeFailed`, the user is treated as natively authenticated, and the
        // raw `Please run /login` this path exists to prevent comes back.
        const retryLogoutStdout = readConfirmedClaudeLogoutStdout(retryError);
        if (retryLogoutStdout !== null) {
          return { stdout: retryLogoutStdout };
        }
        throw retryError;
      }
    }
  };

  const { stdout } = await runProbeWithTransientRetry(bundledExecutable);

  const payload: unknown = JSON.parse(stdout);
  if (!isRecord(payload)) {
    throw invalidOutputError('Invalid Claude auth status response.');
  }

  return enrichClaudePlanTypeWithTier(
    buildClaudeAuthStatusFromPayload(payload),
  );
}

/**
 * Recheck the mirror after awaiting a shared refresh. A superseded refresh
 * answers unknown, so the owner's current state wins whenever it is in sync;
 * the failure stands only when there is no trusted state to answer with.
 */
function currentProbeAnswer(
  provider: AuthObservedProvider,
  answer: AgentProviderAuthStatus,
): AgentProviderAuthStatus {
  const cache = mirrorCache(provider);
  if (cache && mirrorCurrent(provider)) return cache.status;
  if (answer.probeFailed) return answer;
  return ownerUnavailableStatus(provider === 'claude' ? 'Claude' : 'Codex');
}

async function observeProbe(
  params: CoreProviderAuthObserveParams,
  started: number,
): Promise<boolean> {
  // The account can change both while the provider answers and while
  // transport acquires its connection. Fence both sides of that wait.
  if (probeSuperseded(params.provider, started, isExplicitSignIn(params)))
    return false;
  // Keyed to this observation: a lost reply's fallback and the owner's own
  // delivery of the same revision (stream or reconnect read) share it.
  const retirement: Retirement | undefined = params.forceInvalidation
    ? { reason: params.reason }
    : undefined;
  try {
    const result = await observeOnOwner(params, retirement);
    if (result.transition.outcome === 'superseded') return false;
    if (params.status?.probeFailed) return true;
    const cache = mirrorCache(params.provider);
    return (
      mirrorCurrent(params.provider) &&
      result.snapshot.epoch === latest?.epoch &&
      cache?.status.authenticated === params.status?.authenticated &&
      !cache?.status.probeFailed &&
      cache?.status.accountEmail === params.status?.accountEmail &&
      cache?.status.authFingerprint === params.status?.authFingerprint
    );
  } catch (error) {
    if (!(error instanceof ProviderAuthOwnerUnavailableError)) throw error;
    if (retirement) await retireOnce(params.provider, retirement);
    return false;
  }
}

/**
 * Record a thrown probe on the owner. The owner keeps the last *confirmed*
 * status (authenticated/identity/plan) flagged `probeFailed` when one exists,
 * and the cold failure otherwise; it retains from the last confirmed status,
 * not the working cache, so a second consecutive failure keeps the identity.
 */
async function recordProbeFailure(
  provider: AuthObservedProvider,
  reason: string,
  failureStatus: AgentProviderAuthStatus,
  error: unknown,
  started: number | undefined,
): Promise<AgentProviderAuthStatus> {
  // A probe that started before a newer sign-in says nothing about the new
  // account: recording it would mark that verified account inconclusive. A
  // failure that started after the sign-in was sent is newer, so it stands.
  if (started !== undefined && started < followers[provider].signIn) {
    recordProviderAuthProbeFailure(
      provider,
      error,
      mirrorState(provider)?.lastConfirmedStatus != null,
    );
    return supersededProbeAnswer(provider, started, failureStatus);
  }
  let result: CoreProviderAuthObserveResult | null = null;
  try {
    result = await observeOnOwner({
      provider,
      kind: 'probe_failed',
      reason,
      status: wireStatus(failureStatus),
      fingerprint: null,
      forceInvalidation: false,
      explicitInvalidationApplied: false,
    });
  } catch {
    // Unrecorded: the cold failure is still unknown, never signed out.
  }
  recordProviderAuthProbeFailure(
    provider,
    error,
    result?.snapshot.providers[provider].lastConfirmedStatus != null,
  );
  // A sign-in sent while the owner call was out is newer than this failure:
  // answer with the settled state, as a failure skipped up front would.
  return supersededProbeAnswer(
    provider,
    started,
    result?.status ?? failureStatus,
  );
}

export async function checkClaudeAuthStatusObserved(
  reason: string,
  options: { forceAuthenticatedInvalidation?: boolean } = {},
): Promise<AgentProviderAuthStatus> {
  const force = options.forceAuthenticatedInvalidation === true;
  // With no owner to record it, a routine check answers unknown unprobed.
  if (!force && !selectDaemonProviderAuth())
    return ownerUnavailableStatus('Claude');
  let started: number | undefined;
  try {
    started = ++contacts;
    const status = await checkClaudeAuthStatus();
    const recorded = await observeProbe(
      {
        provider: 'claude',
        kind: 'probe',
        reason,
        status: wireStatus(status),
        fingerprint: fingerprintStatus(status),
        forceInvalidation: force && status.authenticated,
        explicitInvalidationApplied: false,
      },
      started,
    );
    // An unrecorded routine answer is unknown: never a sign-out to route on.
    return recorded || (force && status.authenticated)
      ? status
      : await supersededProbeAnswer(
          'claude',
          started,
          ownerUnavailableStatus('Claude'),
        );
  } catch (error: unknown) {
    // The probe itself failed — this is NOT a confirmed logout. Mark it
    // `probeFailed` so no consumer reads `authenticated: false` as signed out.
    //
    // CONTRACT: reaching this branch means there was no authoritative auth
    // answer. A genuine logout can be exit 0 or Claude CLI's normal exit 1,
    // provided stdout is valid JSON with an explicit `loggedIn: false` field;
    // both are handled by `checkClaudeAuthStatus` above. Only spawn, timeout,
    // malformed-output, and other inconclusive failures land here.
    //
    // The `error` string is user-visible (ProviderAuthPanel/AuthLoginModal), so
    // it must read as an inconclusive verification failure, not a confirmed
    // signed-out state — "not authenticated" is reserved for a real logout.
    const failureStatus: AgentProviderAuthStatus = {
      authenticated: false,
      accountLabel: null,
      detail: null,
      error: isMissingExecutableError(error)
        ? 'Claude CLI is not installed.'
        : 'Could not verify Claude authentication.',
      probeFailed: true,
    };
    return recordProbeFailure('claude', reason, failureStatus, error, started);
  }
}

export async function getCachedClaudeAuthStatusObserved(
  reason: string,
  options: {
    forceAuthenticatedInvalidation?: boolean;
    forceRefresh?: boolean;
    maxAgeMs?: number;
  } = {},
): Promise<AgentProviderAuthStatus> {
  // With no owner the mirror may be stale: unknown, never a cached sign-out.
  if (
    options.forceAuthenticatedInvalidation !== true &&
    !selectDaemonProviderAuth()
  )
    return ownerUnavailableStatus('Claude');
  const baseMaxAgeMs = options.maxAgeMs ?? CLAUDE_AUTH_STATUS_CACHE_TTL_MS;
  const claudeAuthStatusCache = mirrorCache('claude');
  const maxAgeMs =
    claudeAuthStatusCache?.status.probeFailed === true
      ? Math.min(baseMaxAgeMs, PROBE_FAILURE_TTL_MS)
      : baseMaxAgeMs;
  if (
    options.forceRefresh !== true &&
    claudeAuthStatusCache &&
    // A cached sign-out may be stale while the mirror is out of sync.
    (claudeAuthStatusCache.status.authenticated || mirrorCurrent('claude')) &&
    Date.now() - claudeAuthStatusCache.checkedAtMs <= maxAgeMs
  ) {
    return claudeAuthStatusCache.status;
  }

  if (options.forceAuthenticatedInvalidation)
    return checkClaudeAuthStatusObserved(reason, options);
  if (claudeAuthStatusRefresh) {
    return currentProbeAnswer('claude', await claudeAuthStatusRefresh);
  }

  claudeAuthStatusRefresh = checkClaudeAuthStatusObserved(reason, {
    forceAuthenticatedInvalidation: options.forceAuthenticatedInvalidation,
  }).finally(() => {
    claudeAuthStatusRefresh = null;
  });
  return currentProbeAnswer('claude', await claudeAuthStatusRefresh);
}

function codexAccountToAuthStatus(
  response: GetAccountResponse,
): AgentProviderAuthStatus {
  const account = response.account;
  if (account?.type === 'chatgpt') {
    return {
      authenticated: true,
      accountLabel: account.email,
      detail: account.planType,
      error: null,
      accountEmail: account.email,
      planType: account.planType,
      workspaceName: account.workspaceName,
      accountKind: 'subscription',
    };
  }

  if (account?.type === 'apiKey') {
    return {
      authenticated: true,
      accountLabel: 'API key',
      detail: null,
      error: null,
      accountEmail: null,
      planType: null,
      accountKind: 'api_key',
    };
  }

  if (account?.type === 'amazonBedrock') {
    return {
      authenticated: true,
      accountLabel: 'Amazon Bedrock',
      detail: null,
      error: null,
      accountEmail: null,
      planType: null,
      accountKind: 'bedrock',
    };
  }

  // No account. Only `requiresOpenaiAuth` distinguishes a CONFIRMED logout from
  // an INDETERMINATE state, and conflating the two is a money bug (ECW-9091):
  // a confirmed `authenticated: false` routes onto the user's AI Credits in any
  // mode except `off`, and refuses the turn in `off` mode (CAN-7062), so an
  // indeterminate state read as "signed out" would silently bill, or block, a
  // user who has their own working provider. The canonical
  // example is a custom `model_provider` with `requires_openai_auth = false`
  // (Azure / self-hosted / proxy): `account/read` returns
  // `{ account: null, requiresOpenaiAuth: false }`, which
  // `buildCodexAccountUsageSummary` already models as `authState: 'unknown'`.
  //
  // `probeFailed` is the existing contract for "this `false` is not confirmed"
  // (see `AgentProviderAuthStatus`), so the indeterminate branch carries it and
  // every fail-closed consumer — `isProviderNativelyAuthenticated`,
  // `peekProviderNativeAuthAvailability`, the renderer's `probeFailed →
  // loading` mapping — treats it as unknown rather than signed out.
  if (response.requiresOpenaiAuth) {
    return {
      authenticated: false,
      accountLabel: null,
      detail: null,
      error: 'Codex is not authenticated.',
      accountEmail: null,
      planType: null,
      accountKind: 'unknown',
    };
  }

  return {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: 'Codex authentication status is unknown.',
    accountEmail: null,
    planType: null,
    accountKind: 'unknown',
    probeFailed: true,
    // The probe SUCCEEDED — this answer is stable, not a blip. Retrying cannot
    // change it, so the probe-failure retry TTL must not apply or a custom
    // `model_provider` account would re-probe ~10x more often, forever.
    probeRetryable: false,
  };
}

async function readCodexAccountAuthStatus(): Promise<AgentProviderAuthStatus> {
  if (__CANOPY_E2E__) {
    const mockOrigin = getMockLlmOrigin();
    if (!mockOrigin) {
      throw new Error(
        'E2E Codex auth probe requires CANOPY_MOCK_LLM_BASE_URL.',
      );
    }
    const payload = await fetchMockControlPlaneRecord(
      mockOrigin,
      '/__mock/codex/account',
    );
    const parsed = parseGetAccountResponsePayload(payload);
    if (!parsed) {
      throw invalidOutputError(
        'Codex auth mock returned an invalid account payload',
      );
    }
    return codexAccountToAuthStatus(parsed);
  }

  const response = await getCodexRuntimeService()
    .admin()
    .request('account/read', { refreshToken: false });
  const parsed = parseGetAccountResponsePayload(response);
  if (!parsed) {
    throw invalidOutputError(
      'Codex app-server returned an invalid account payload',
    );
  }
  return codexAccountToAuthStatus(parsed);
}

export async function checkCodexAuthStatus(): Promise<AgentProviderAuthStatus> {
  // The shared app-server is the authoritative account source. A failed
  // account/read is inconclusive: falling back to another process can touch
  // the same credential store and can misclassify a transient token failure as
  // a confirmed account transition.
  return readCodexAccountAuthStatus();
}

/** Accept only a fresh account read made while the runtime's login lease is held. */
export function verifiedCodexAccountStatus(
  response: unknown,
): AgentProviderAuthStatus {
  const parsed = parseGetAccountResponsePayload(response);
  if (!parsed) throw new Error('Could not verify Codex authentication.');
  const status = codexAccountToAuthStatus(parsed);
  if (status.probeFailed || !status.authenticated)
    throw new Error('Could not verify Codex authentication.');
  const fingerprint = fingerprintCodexAuthStatus(status);
  return { ...status, authFingerprint: fingerprint };
}

/**
 * Record a managed sign-in the runtime's login lease verified; the lease has
 * already interrupted the old account's sessions. The owner records it as an
 * explicit transition. If the owner can't record it the sign-in still stands:
 * nothing is recorded, and the next probe confirms the new account.
 */
export async function commitVerifiedCodexAccount(
  verified: AgentProviderAuthStatus,
  options?: { readonly cutoverConfirmed?: boolean },
): Promise<AgentProviderAuthStatus> {
  // Confirm cutover only when the managed login lease actually retired the
  // shared app-server (`session.ready` fulfilled). If lease suspension failed,
  // keep the cutover unconfirmed so shared usage stays fenced (CAN-9909).
  try {
    peekObservabilityService()?.noteCodexAccountTransition({
      cutoverConfirmed: options?.cutoverConfirmed !== false,
      cutoverGeneration: nextCodexAccountCutoverGeneration(),
    });
  } catch (error) {
    logMainProcessWarn(
      'provider-auth: codex cutover transition notification failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  const fingerprint =
    verified.authFingerprint ?? fingerprintCodexAuthStatus(verified);
  try {
    await observeOnOwner({
      provider: 'codex',
      kind: 'managed_commit',
      reason: 'managed-login',
      status: wireStatus(verified),
      fingerprint,
      forceInvalidation: false,
      explicitInvalidationApplied: true,
    });
  } catch (error) {
    // The verified sign-in stands either way; the next probe records it.
    logMainProcessWarn(
      'provider-auth: managed codex sign-in not recorded',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    invalidateCodexSpeedCatalog('auth-transition');
  }
  return verified;
}

export async function acceptVerifiedCodexAccount(
  response: unknown,
): Promise<AgentProviderAuthStatus> {
  return commitVerifiedCodexAccount(verifiedCodexAccountStatus(response));
}

export async function checkCodexAuthStatusObserved(
  reason: string,
  options: {
    forceAuthenticatedInvalidation?: boolean;
    /**
     * Successful external login flows must cut over the shared app-server
     * before probing; otherwise `account/read` can briefly return the old
     * in-memory identity and rate-limit reads can fail with its invalid token.
     */
    prepareExplicitTransitionBeforeProbe?: boolean;
  } = {},
): Promise<AgentProviderAuthStatus> {
  let explicitInvalidationApplied = false;
  let started: number | undefined;
  try {
    if (
      options.prepareExplicitTransitionBeforeProbe === true &&
      options.forceAuthenticatedInvalidation === true
    ) {
      // Hold the transition until the shared app-server is suspended too:
      // between session retirement and the suspend it still answers for the
      // old account, so no usage read may end the fence in that gap.
      const cutover = beginCodexAccountCutover();
      let cutOver = false;
      try {
        await enqueueProviderInvalidation('codex', reason, 'interrupt');
        explicitInvalidationApplied = true;
        await getCodexRuntimeService()
          .admin()
          .suspendWorkersForExternalAuthChange();
        cutOver = true;
        // A catalog refetched while old workers drained could still describe
        // the previous account; start over now that they are gone.
        invalidateCodexSpeedCatalog('auth-transition');
      } finally {
        // Release the active hold first (so a confirmed cutover can start a
        // post-cutover read and a throwing fence listener can never leave the
        // hold stuck), then fence with the cutover outcome: a failed or
        // skipped suspend latches the fence unconfirmed until a later cutover
        // succeeds.
        cutover.end();
        peekObservabilityService()?.noteCodexAccountTransition({
          cutoverConfirmed: cutOver,
          cutoverGeneration: cutover.generation,
        });
      }
    }
    // With no owner to record it, a routine check answers unknown unprobed.
    if (
      options.forceAuthenticatedInvalidation !== true &&
      !selectDaemonProviderAuth()
    )
      return ownerUnavailableStatus('Codex');
    started = ++contacts;
    const status = await checkCodexAuthStatus();
    // A *successful* `account/read` can still be indeterminate — see
    // `codexAccountToAuthStatus`. The owner observes such a status with the
    // same confidence as a thrown probe: not `confirmed`, no fingerprint (so
    // it never reads as an account transition), and it never overwrites the
    // last genuinely confirmed identity kept across inconclusive reads.
    const indeterminate = status.probeFailed === true;
    const fingerprint = indeterminate
      ? null
      : fingerprintCodexAuthStatus(status);
    const rendererStatus: AgentProviderAuthStatus = {
      ...status,
      authFingerprint: fingerprint,
    };
    const recorded = await observeProbe(
      {
        provider: 'codex',
        kind: 'probe',
        reason,
        status: wireStatus(rendererStatus),
        fingerprint,
        forceInvalidation:
          !explicitInvalidationApplied &&
          options.forceAuthenticatedInvalidation === true &&
          status.authenticated,
        explicitInvalidationApplied,
      },
      started,
    );
    // An unrecorded routine answer is unknown: never a sign-out to route on.
    if (
      !recorded &&
      (!status.authenticated || options.forceAuthenticatedInvalidation !== true)
    )
      return await supersededProbeAnswer(
        'codex',
        started,
        ownerUnavailableStatus('Codex'),
      );
    return rendererStatus;
  } catch (error: unknown) {
    // The probe itself failed — treat as unknown, never a confirmed logout.
    // Same CONTRACT as the Claude path: a genuine logout is a *successful*
    // probe (the app-server `account/read` confirms `false` before any CLI
    // fallback can throw), so only spawn/timeout/parse failures reach here.
    // The `error` string is user-visible, so it must read as an inconclusive
    // verification failure, not a confirmed signed-out state.
    const failureStatus: AgentProviderAuthStatus = {
      authenticated: false,
      accountLabel: null,
      detail: null,
      error: isMissingExecutableError(error)
        ? 'Codex CLI is not installed.'
        : 'Could not verify Codex authentication.',
      probeFailed: true,
    };
    return recordProbeFailure('codex', reason, failureStatus, error, started);
  }
}

/**
 * TTL-cached, deduped Codex auth status. Mirrors
 * {@link getCachedClaudeAuthStatusObserved}: `checkCodexAuthStatus()` spawns a
 * throwaway app-server on every call, which is far too expensive to run on
 * every session spawn, so the observed status is cached for a short TTL and a
 * concurrent burst of callers shares a single in-flight refresh.
 */
export async function getCachedCodexAuthStatusObserved(
  reason: string,
  options: {
    forceAuthenticatedInvalidation?: boolean;
    forceRefresh?: boolean;
    maxAgeMs?: number;
  } = {},
): Promise<AgentProviderAuthStatus> {
  // With no owner the mirror may be stale: unknown, never a cached sign-out.
  if (
    options.forceAuthenticatedInvalidation !== true &&
    !selectDaemonProviderAuth()
  )
    return ownerUnavailableStatus('Codex');
  const baseMaxAgeMs = options.maxAgeMs ?? CODEX_AUTH_STATUS_CACHE_TTL_MS;
  const codexAuthStatusCache = mirrorCache('codex');
  // Shorten the TTL to retry a FAILED probe soon — but only when retrying could
  // change the answer. A stable unknown (`probeRetryable: false`, i.e. a custom
  // `model_provider` account) keeps the normal TTL; clamping it would poll ~10x
  // more often, permanently, to re-learn the same answer.
  const maxAgeMs =
    codexAuthStatusCache?.status.probeFailed === true &&
    codexAuthStatusCache.status.probeRetryable !== false
      ? Math.min(baseMaxAgeMs, PROBE_FAILURE_TTL_MS)
      : baseMaxAgeMs;
  if (
    options.forceRefresh !== true &&
    codexAuthStatusCache &&
    // A cached sign-out may be stale while the mirror is out of sync.
    (codexAuthStatusCache.status.authenticated || mirrorCurrent('codex')) &&
    Date.now() - codexAuthStatusCache.checkedAtMs <= maxAgeMs
  ) {
    return codexAuthStatusCache.status;
  }

  if (options.forceAuthenticatedInvalidation)
    return checkCodexAuthStatusObserved(reason, options);
  if (codexAuthStatusRefresh) {
    return currentProbeAnswer('codex', await codexAuthStatusRefresh);
  }

  codexAuthStatusRefresh = checkCodexAuthStatusObserved(reason, {
    forceAuthenticatedInvalidation: options.forceAuthenticatedInvalidation,
  }).finally(() => {
    codexAuthStatusRefresh = null;
  });
  return currentProbeAnswer('codex', await codexAuthStatusRefresh);
}

/**
 * True iff the user is natively authenticated to the given provider, read from
 * the provider's TTL-cached observed auth status. Used by the AI Credits
 * routing decision so a session with no native login is force-routed through
 * credits. A Codex API key (`accountLabel === 'API key'`) is native auth and
 * therefore counts as authenticated — it must NOT trigger credit routing.
 *
 * Deliberate asymmetry: a `probeFailed` status returns `true` (fail **closed**
 * toward the user's subscription). A false negative here silently bills the
 * user's credits on an unreliable probe; a false positive merely lets the
 * native session surface its own auth error. So an inconclusive probe stays on
 * the native path rather than force-routing to credits.
 */
export async function isProviderNativelyAuthenticated(
  provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  reason: string,
): Promise<boolean> {
  const status =
    provider === 'claude'
      ? await getCachedClaudeAuthStatusObserved(reason)
      : await getCachedCodexAuthStatusObserved(reason);
  if (status.probeFailed === true) {
    // Includes the ENOENT (missing-binary) case, which is also flagged
    // `probeFailed`. That is deliberate: a missing bundled binary is treated as
    // fail-closed toward the subscription (return `true`, stay on the native
    // path) rather than force-routing to credits. The native session then
    // surfaces its own explicit spawn error, which is the correct place for a
    // "binary missing" failure to appear — silently billing credits because a
    // binary was absent would be the worse outcome.
    return true;
  }
  return status.authenticated;
}

/**
 * Max age of the auth read that confirms a no-billing-source refusal. A
 * cached "signed out" can lag a sign-in done outside the app (`claude /login`
 * in a terminal) by the 30 s status cache; re-reading one older than this
 * bounds that lag. Concurrent callers share the one in-flight probe.
 */
const REFUSAL_AUTH_MAX_AGE_MS = 5_000;

/**
 * `isProviderNativelyAuthenticated` for a turn about to be refused: the same
 * answer (a `probeFailed` status reads as authenticated). A cached
 * "authenticated" is used as is, so a signed-in user never waits on a probe;
 * only a cached "signed out" older than {@link REFUSAL_AUTH_MAX_AGE_MS} is
 * re-read before the refusal, which then waits on that probe (bounded by the
 * probe's own timeout).
 */
export async function isProviderNativelyAuthenticatedBeforeRefusal(
  provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  reason: string,
): Promise<boolean> {
  if (await isProviderNativelyAuthenticated(provider, reason)) return true;
  const status =
    provider === 'claude'
      ? await getCachedClaudeAuthStatusObserved(reason, {
          maxAgeMs: REFUSAL_AUTH_MAX_AGE_MS,
        })
      : await getCachedCodexAuthStatusObserved(reason, {
          maxAgeMs: REFUSAL_AUTH_MAX_AGE_MS,
        });
  return status.probeFailed === true ? true : status.authenticated;
}

/**
 * Minimum gap between two forced re-probes for the same provider after a
 * native turn fails authentication. A chat that keeps failing (retries, queued
 * turns, several open chats on one stale login) must not spawn a probe per
 * failure; one fresh answer per window is enough for readiness to settle.
 */
const NATIVE_AUTH_FAILURE_REPROBE_COOLDOWN_MS = 60_000;
const lastNativeAuthFailureReprobeAtMs = new Map<
  Extract<AgentProviderType, 'claude' | 'codex'>,
  number
>();

/**
 * Force a fresh auth probe after a NATIVE turn ended in an authentication
 * failure (billing setup gate, 2026-11-25). A stale credential can keep the
 * cached status at signed in while every turn fails; re-probing lets a
 * confirmed sign-out reach the renderer through the usual confirmed-status
 * notification, so readiness and the no-billing-source surfaces update.
 *
 * Native turns only: callers must not invoke this for a routed (AI Credits,
 * gateway or account proxy) turn, whose auth failure says nothing about the
 * user's own login. At most one probe runs per provider (the cached getters
 * dedupe in-flight refreshes) and a repeated failure inside the cooldown does
 * not probe again. A probe that still reads signed in leaves the status alone;
 * this never overrides a probe with turn evidence. Fire-and-forget: errors are
 * absorbed by the observed getters, which cache a `probeFailed` status.
 */
export function refreshProviderAuthAfterNativeFailure(
  provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  nowMs: number = Date.now(),
): boolean {
  const last = lastNativeAuthFailureReprobeAtMs.get(provider);
  if (
    last !== undefined &&
    nowMs - last < NATIVE_AUTH_FAILURE_REPROBE_COOLDOWN_MS
  ) {
    return false;
  }
  lastNativeAuthFailureReprobeAtMs.set(provider, nowMs);
  const reason = 'native-turn-auth-failure';
  const refresh =
    provider === 'claude'
      ? getCachedClaudeAuthStatusObserved(reason, { forceRefresh: true })
      : getCachedCodexAuthStatusObserved(reason, { forceRefresh: true });
  void refresh.catch(() => undefined);
  return true;
}

/**
 * Cheap, synchronous projection of native provider availability for the Portal
 * chat-summary entity (CAN-1217). Reads ONLY the daemon-fed mirror — never
 * spawns a probe — so it is safe to call on every chat-summary projection. A
 * provider key is set to the LAST OBSERVED `authenticated` value whenever a
 * cache entry exists (the TTL is intentionally NOT enforced here — a stale
 * value is preferred over blocking or omitting) and omitted only when the cache
 * is cold ("unknown"); Ollama is local and always usable. This is an optimistic
 * hint the portal reconciles against, not an authoritative gate. AI-credit
 * eligibility is renderer/cloud-derived and intentionally not projected here.
 */
export function peekProviderNativeAuthAvailability(): RemoteControlChatProviderAvailability {
  const availability: RemoteControlChatProviderAvailability = { ollama: true };
  for (const provider of PROVIDERS) {
    const cache = mirrorCache(provider);
    // A `probeFailed` status is "unknown", not signed-out: omit the key (like a
    // cold cache) so Portal availability never asserts signed-out from a blip.
    // A sign-out read while out of sync with the owner may be stale too.
    if (
      cache &&
      cache.status.probeFailed !== true &&
      (cache.status.authenticated || mirrorCurrent(provider))
    )
      availability[provider] = cache.status.authenticated;
  }
  return availability;
}

/**
 * Whether the last Claude sign-in check settled without an answer while this
 * process has never confirmed a sign-in. A retained confirmed sign-in is
 * spread into the failure status, so `authenticated` is `true` whenever one
 * exists. Read-only and TTL-free, like
 * {@link peekProviderNativeAuthAvailability}; a cold cache is `false` (the
 * probe is still pending, not inconclusive).
 *
 * This only ranks the default lane a fresh chat is seeded with. Routing a
 * session that already runs a Claude model still fails closed toward the
 * subscription on the same answer ({@link isProviderNativelyAuthenticated}).
 */
export function peekClaudeAuthInconclusiveWithoutSignIn(): boolean {
  const claudeAuthStatusCache = mirrorCache('claude');
  return (
    claudeAuthStatusCache !== null &&
    claudeAuthStatusCache.status.probeFailed === true &&
    claudeAuthStatusCache.status.authenticated !== true
  );
}

/**
 * Provider availability as projected to Portal worktree, App Advisor, and
 * Cowork chat surfaces: the native auth peek plus the managed Cursor runtime
 * state, and `setup`, the reason each managed-runtime provider is or isn't
 * ready.
 *
 * Cursor is not an auth probe. The key reports whether the managed runtime is
 * connected (supported, enabled, installed) as last observed by the shared
 * preflight, and is omitted until that preflight has run once. It is kept out
 * of {@link peekProviderNativeAuthAvailability} on purpose: that peek is read
 * by provider-keyed billing/routing code that treats `false` as a confirmed
 * native logout.
 *
 * `destination` says whether the catalog projected beside it carries
 * Antigravity; one that doesn't (App Advisor, bot projects) gets no
 * Antigravity setup reason.
 */
export function peekRemoteControlProviderAvailability(
  destination: { readonly antigravity: boolean } = { antigravity: true },
): RemoteControlChatProviderAvailability {
  const availability = peekProviderNativeAuthAvailability();
  availability.antigravity = getAntigravityModelEntries().length > 0;
  const opencode = peekOpenCodeRuntimeAvailability();
  if (opencode !== undefined) availability.opencode = opencode;
  const copilot = peekCopilotRuntimeAvailability();
  if (copilot !== undefined) availability.copilot = copilot;
  // A connected runtime whose login needs a sign-in can't run a turn, so it
  // reads unavailable here; the setup reason below then says signed out.
  const cursor = peekCursorRuntimeAvailability();
  if (cursor !== undefined)
    availability.cursor = cursor && !peekCursorSignInRequired();
  // Why a managed provider without rows is missing, so pickers can say so.
  const setup = providerSetupForDestination(
    peekRemoteControlProviderSetup(availability),
    destination,
  );
  if (Object.keys(setup).length > 0) availability.setup = setup;
  return availability;
}

/**
 * {@link peekProviderNativeAuthAvailability}, but the cache TTL IS enforced.
 *
 * The unqualified peek deliberately prefers a stale value over blocking, which
 * is right for an optimistic Portal hint and wrong for anything that DESTROYS
 * state on a negative. The lane resolver erases a stored `lastResolvedDefault-
 * Lane` record whenever a native lane reads `false`, and with lazy probing it
 * can reach that decision for a lane it never probed — so it needs "this
 * process confirmed the lane dead, recently", not "the cache once said so".
 *
 * A key is omitted when the cache is cold, when it holds a `probeFailed`
 * (unknown) status, or when the entry has aged past its TTL.
 */
export function peekFreshProviderNativeAuthAvailability(): RemoteControlChatProviderAvailability {
  const availability: RemoteControlChatProviderAvailability = { ollama: true };
  const now = Date.now();
  for (const provider of PROVIDERS) {
    const cache = mirrorCache(provider);
    const ttlMs =
      provider === 'claude'
        ? CLAUDE_AUTH_STATUS_CACHE_TTL_MS
        : CODEX_AUTH_STATUS_CACHE_TTL_MS;
    if (
      cache &&
      cache.status.probeFailed !== true &&
      now - cache.checkedAtMs <= ttlMs &&
      (cache.status.authenticated || mirrorCurrent(provider))
    )
      availability[provider] = cache.status.authenticated;
  }
  return availability;
}

/**
 * Derive the stable per-account attribution key for a provider auth status.
 *
 * Returns `` `${provider}:${normalizedEmail}` `` only when the status is an
 * authenticated subscription login with an email. API-key and Bedrock logins
 * (and any status without an email) return `null` — those turns stay
 * unattributed rather than being lumped under a synthetic account.
 */
export function deriveProviderAccountKey(
  provider: AuthObservedProvider,
  status: AgentProviderAuthStatus,
): string | null {
  if (!status.authenticated || status.accountKind !== 'subscription') {
    return null;
  }
  const email = status.accountEmail?.trim().toLowerCase();
  if (!email) {
    return null;
  }
  return `${provider}:${email}`;
}

export interface ProviderAccountIdentity {
  providerAccountKey: string;
  accountEmail: string;
  planType: string | null;
}

/**
 * Synchronously read the cached auth status for a provider and derive its
 * subscription-account identity, **ignoring the cache TTL**. This is safe
 * because switching accounts changes the provider auth fingerprint, which
 * destroys any live session — so a live session's account is stable for its
 * lifetime and a stale-but-present cache entry still reflects the driving
 * account. Returns `null` when nothing is cached yet or the cached status is
 * not an attributable subscription login.
 */
export function peekProviderAccountIdentity(
  provider: AuthObservedProvider,
): ProviderAccountIdentity | null {
  const cache = mirrorCache(provider);
  if (!cache) {
    return null;
  }
  const providerAccountKey = deriveProviderAccountKey(provider, cache.status);
  const accountEmail = cache.status.accountEmail?.trim();
  if (!providerAccountKey || !accountEmail) {
    return null;
  }
  return {
    providerAccountKey,
    accountEmail,
    planType: cache.status.planType ?? null,
  };
}

export function peekUsageResumeAuthProbeFailed(
  provider: AuthObservedProvider,
): boolean {
  const cache = mirrorCache(provider);
  return cache?.status.probeFailed === true;
}

/** How a provider's cached login is authenticated. */
export type ProviderBillingAccountKind = NonNullable<
  AgentProviderAuthStatus['accountKind']
>;

/**
 * Synchronously read how the cached auth status for a provider is
 * authenticated, **ignoring the cache TTL**, for the same reason
 * {@link peekProviderAccountIdentity} may: a live session's account is stable
 * for its lifetime. Performs no I/O and never probes the provider. Returns
 * `'unknown'` when nothing is cached yet, the cached status is signed out, or
 * the kind was not determined.
 */
export function peekProviderBillingAccountKind(
  provider: AuthObservedProvider,
): ProviderBillingAccountKind {
  const cache = mirrorCache(provider);
  if (!cache || !cache.status.authenticated) {
    return 'unknown';
  }
  return cache.status.accountKind ?? 'unknown';
}

/**
 * Fire-and-forget warm of the provider auth cache so a subsequent
 * {@link peekProviderAccountIdentity} at finalize time can observe the driving
 * account. Never throws and never blocks the caller.
 */
export function warmProviderAccountIdentity(
  provider: AuthObservedProvider,
  reason: string,
): void {
  if (provider === 'claude') {
    void getCachedClaudeAuthStatusObserved(reason).catch(() => undefined);
  } else {
    void getCachedCodexAuthStatusObserved(reason).catch(() => undefined);
  }
}

/**
 * Fire-and-forget warm of the native-auth cache at app startup (ECW-9091).
 * Since a missing native login decides between AI Credits routing and a
 * `no_billing_source` refusal (CAN-7062), every Claude/Codex spawn awaits an
 * auth probe; a cold probe costs up to
 * `AUTH_PROBE_TIMEOUT_MS` plus backoff and one retry. Prewarming moves that cost
 * off the first message. Never throws and never blocks the caller.
 *
 * **Claude by default, deliberately.** The Codex probe goes through
 * `getCachedCodexAuthStatusObserved` → `admin().request('account/read')`, and
 * `admin()` resolves a pooled profile anchor — so warming Codex unconditionally
 * would spawn an app-server process at *every* launch, including for the many
 * users who never open a Codex chat. Claude is the default provider
 * (`DEFAULT_MODEL = DEFAULT_CLAUDE_MODEL`) and therefore the reported
 * first-message path, and its probe is a comparatively cheap CLI read.
 *
 * Codex stays lazy for everyone else: the first Codex session spawns the
 * app-server anyway, so the probe rides on a process that turn already needed.
 * That costs a credits-only Codex user one cold probe on their first message —
 * latency, not correctness, and the fail-closed contract means an inconclusive
 * probe stays native.
 *
 * The ONE caller that passes `'codex'` is the startup path in `index.ts`, and
 * only on positive evidence that this user's default lane really is
 * `codex-native` (a persisted `lastResolvedDefaultLaneByScope` entry). An
 * unknown/absent lane — a first-ever launch above all — must NOT warm Codex.
 */
export function prewarmProviderNativeAuthStatus(
  provider: AuthObservedProvider = 'claude',
): void {
  warmProviderAccountIdentity(provider, 'native-auth-prewarm');
}

/**
 * Whether startup may warm the CODEX probe for this user.
 *
 * POSITIVE evidence only. A `!== 'claude-native'` test also matches `undefined`
 * — every first-ever launch, plus every credits-only or Ollama user — and would
 * spawn a Codex app-server at launch for all of them, which is exactly what the
 * "Claude by default" note above exists to avoid.
 */
export function shouldPrewarmCodexNativeAuthAtStartup(
  preferences: Pick<
    PreferencesData,
    'lastResolvedDefaultLane' | 'lastResolvedDefaultLaneByScope'
  >,
): boolean {
  const byScope = preferences.lastResolvedDefaultLaneByScope;
  return (
    byScope?.chat === 'codex-native' ||
    byScope?.worktree === 'codex-native' ||
    // Legacy scope-agnostic slot, for a preferences file written before the
    // per-scope map existed and not yet normalized through a read.
    preferences.lastResolvedDefaultLane === 'codex-native'
  );
}

/**
 * How long a confirmed **authenticated** cache entry may be served to a routing
 * decision past its normal TTL while a background revalidation runs.
 */
const ROUTING_AUTH_STALE_WINDOW_MS = 300_000;

/**
 * Routing-decision variant of {@link isProviderNativelyAuthenticated} with an
 * asymmetric stale-cache fast path (ECW-9091).
 *
 * A cached, non-`probeFailed`, **authenticated** entry up to
 * {@link ROUTING_AUTH_STALE_WINDOW_MS} old returns `true` immediately,
 * scheduling a background revalidation once it is past the normal TTL. Every
 * other state — cold cache, `probeFailed`, cached `authenticated: false`, or
 * beyond the stale window — falls through to the authoritative probe.
 *
 * The asymmetry is the point: "stay native" is the common case and the safe
 * direction to be stale about, while the money-moving direction (routing a turn
 * onto the user's AI Credits) skips this extended window entirely.
 *
 * It is NOT, however, guaranteed to hit the wire: the fall-through calls
 * {@link isProviderNativelyAuthenticated}, which still serves the standard
 * `*_AUTH_STATUS_CACHE_TTL_MS` entry. So a cached `authenticated: false` can
 * bill up to that TTL of turns to credits after the user signs in *outside* the
 * app (terminal `claude /login`). In-app login is unaffected — it force-writes
 * the cache (`ipc/auth-terminal.ts`) — and the TTL is 30s, so the exposure is
 * bounded and strictly smaller than the stale window above.
 *
 * KNOWN COST, deliberately accepted: because the extended window only ever
 * serves a cached `true`, a credits-only user — whose cache is permanently
 * `authenticated: false` — gets no benefit from it. Every session spawn more
 * than `*_AUTH_STATUS_CACHE_TTL_MS` after the last one pays a real probe on the
 * session-start path to re-learn an answer that does not change. That is
 * bounded (per session spawn, not per turn) and the startup prewarm covers the
 * first message, but it is a new mandatory cost for exactly the default-path
 * user. Symmetrically extending the window to cached `false` would be wrong —
 * it is the money-moving direction. A cheaper negative short-circuit (e.g. a
 * credentials-file existence check before paying for the subprocess) is the
 * right follow-up; it is not attempted here because it adds a second, weaker
 * source of truth for auth state.
 *
 * Use this for routing decisions only. The rare backstop re-checks stay on
 * {@link isProviderNativelyAuthenticated} so an abort decision is authoritative.
 */
export async function isProviderNativelyAuthenticatedForRouting(
  provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  reason: string,
): Promise<boolean> {
  const cache = mirrorCache(provider);
  if (
    cache &&
    cache.status.probeFailed !== true &&
    cache.status.authenticated === true
  ) {
    const ageMs = Date.now() - cache.checkedAtMs;
    if (ageMs <= ROUTING_AUTH_STALE_WINDOW_MS) {
      const ttlMs =
        provider === 'claude'
          ? CLAUDE_AUTH_STATUS_CACHE_TTL_MS
          : CODEX_AUTH_STATUS_CACHE_TTL_MS;
      if (ageMs > ttlMs) {
        warmProviderAccountIdentity(provider, `${reason}:stale-revalidate`);
      }
      return true;
    }
  }
  return isProviderNativelyAuthenticated(provider, reason);
}
