import {
  allowlistedErrorCode,
  allowlistedErrorName,
  type ProviderAuthFailureKind,
} from '../observability/telemetry-error-details';
import { getAntigravityModelEntries } from '@canopy/execution-engine/model-catalog';
import { peekOpenCodeRuntimeAvailability } from '../opencode/runtime-availability';
import { projectLocalClaudeLaunch } from '../local-only/claude-launch';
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

const AUTH_PROBE_TIMEOUT_MS = 20_000;
const AUTH_PROBE_RETRY_BACKOFF_MS = 250;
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

function recordProviderAuthProbeFailure(
  provider: AuthObservedProvider,
  error: unknown,
  retainedConfirmed: boolean,
): void {
  const metadata = providerAuthFailureMetadata(error);
  let message = 'Provider auth probe failed.';
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {}
  const reason = `${provider} auth probe failed (retainedConfirmed=${retainedConfirmed})`;
  try {
    logMainProcessWarn(`provider-auth: ${reason}`, message);
  } catch {}
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'provider_auth_probe_failed',
      ...metadata,
      reason,
      error: message,
    });
  } catch {}
}

type AuthObservedProvider = Extract<AgentProviderType, 'claude' | 'codex'>;

const INDETERMINATE_BASELINE_RETRY_TTL_MS = 30_000;
const CLAUDE_AUTH_STATUS_CACHE_TTL_MS = 30_000;
let claudeAuthStatusRefresh: Promise<AgentProviderAuthStatus> | null = null;
const CODEX_AUTH_STATUS_CACHE_TTL_MS = 30_000;
let codexAuthStatusRefresh: Promise<AgentProviderAuthStatus> | null = null;

const PROVIDERS = ['claude', 'codex'] as const;

let latest: CoreProviderAuthSnapshot | null = null;
interface Follower {
  visible?: CoreProviderAuthProviderState;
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
  explicitSignIn: number;
  explicitSigningIn: number;
  settled: Array<() => void>;
  reportPending: boolean;
  reporting: boolean;
  retirements: Map<number, Retirement>;
}

interface Retirement {
  reason: string;
  done?: Promise<void>;
}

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

export type ProviderAccountConnectSource =
  | 'at_startup'
  | 'in_app'
  | 'external_change';

export interface ConfirmedProviderAuthEvent {
  provider: AuthObservedProvider;
  status: AgentProviderAuthStatus;
  fingerprint: string;
  connectSource: ProviderAccountConnectSource;
}

type ConfirmedProviderAuthListener = (
  event: ConfirmedProviderAuthEvent,
) => void;

const confirmedProviderAuthListeners = new Set<ConfirmedProviderAuthListener>();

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

function describePendingFingerprints(
  confirmed: string | null,
  pending: string | null,
): string {
  const parts = (
    fingerprint: string | null,
  ): { kind: string; account: string | null } => {
    if (fingerprint === null) return { kind: 'none', account: null };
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
  if (observed !== undefined)
    for (const [sequence, record] of follower.retirements)
      if (sequence < observed && record.done)
        follower.retirements.delete(sequence);
  if (now === null) {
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

export async function readClaudeSettingsAuthStatus(options: {
  readonly forceRefresh?: boolean;
}): Promise<AgentProviderAuthStatus> {
  followProviderAuthOwner();
  const attached = generation;
  const sentAt = ++contacts;
  const status = await readClaudeAuthStatusOnDaemon(
    options,
    (snapshot, transition) => {
      if (
        attached === generation ||
        (ownerInSync && snapshot.epoch === latest?.epoch)
      )
        acceptSnapshot(snapshot, transition, sentAt);
    },
  );
  return attached === generation ? projectLocalClaudeLaunch(status) : status;
}

export function readCodexSettingsAuthStatus(options: {
  readonly forceRefresh?: boolean;
}): Promise<AgentProviderAuthStatus> {
  followProviderAuthOwner();
  const attached = generation;
  const sentAt = ++contacts;
  return readCodexAuthStatusOnDaemon(options, (snapshot, transition) => {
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
  if (retirement) follower.retirements.set(sentAt, retirement);
  let replied = false;
  try {
    const result = await observeProviderAuthOnDaemon({
      ...params,
      order: { source: observationSource, sequence: sentAt },
    });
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
    if (replied) follower.retirements.delete(sentAt);
  }
}

async function signInsSettled(provider: AuthObservedProvider): Promise<void> {
  const follower = followers[provider];
  while (follower.signingIn > 0 || follower.tail) {
    if (follower.signingIn > 0)
      await new Promise<void>((resolve) => follower.settled.push(resolve));
    else await follower.tail?.catch(() => undefined);
  }
}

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

function isExplicitSignIn(params: CoreProviderAuthObserveParams): boolean {
  return (
    params.status?.authenticated === true &&
    !params.status.probeFailed &&
    (params.forceInvalidation || params.explicitInvalidationApplied)
  );
}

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

function ownerUnavailableStatus(label: string): AgentProviderAuthStatus {
  return {
    authenticated: false,
    accountLabel: null,
    detail: null,
    error: `Could not verify ${label} authentication.`,
    probeFailed: true,
  };
}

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
  const endCodexTransition =
    provider === 'codex' ? beginCodexAccountTransition() : null;
  let next: Promise<void> | undefined;
  try {
    if (endCodexTransition) {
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
    if (endCodexTransition) {
      invalidateCodexSpeedCatalog('auth-transition');
      endCodexTransition();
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

  const indeterminateAtMs = state?.indeterminateBaselineAtMs ?? null;
  if (
    indeterminateAtMs !== null &&
    Date.now() - indeterminateAtMs < INDETERMINATE_BASELINE_RETRY_TTL_MS
  ) {
    return false;
  }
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
  } catch {}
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
      const confirmedLogoutStdout = readConfirmedClaudeLogoutStdout(error);
      if (confirmedLogoutStdout !== null) {
        return { stdout: confirmedLogoutStdout };
      }
      if (isMissingExecutableError(error)) {
        throw error;
      }
      await delay(AUTH_PROBE_RETRY_BACKOFF_MS);
      try {
        return await runProbe(executable);
      } catch (retryError: unknown) {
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
  if (probeSuperseded(params.provider, started, isExplicitSignIn(params)))
    return false;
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

async function recordProbeFailure(
  provider: AuthObservedProvider,
  reason: string,
  failureStatus: AgentProviderAuthStatus,
  error: unknown,
  started: number | undefined,
): Promise<AgentProviderAuthStatus> {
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
  } catch {}
  recordProviderAuthProbeFailure(
    provider,
    error,
    result?.snapshot.providers[provider].lastConfirmedStatus != null,
  );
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
    return recorded || (force && status.authenticated)
      ? status
      : await supersededProbeAnswer(
          'claude',
          started,
          ownerUnavailableStatus('Claude'),
        );
  } catch (error: unknown) {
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
  return readCodexAccountAuthStatus();
}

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

export async function commitVerifiedCodexAccount(
  verified: AgentProviderAuthStatus,
  options?: { readonly cutoverConfirmed?: boolean },
): Promise<AgentProviderAuthStatus> {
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
    logMainProcessWarn(
      'provider-auth: managed codex sign-in not recorded',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    invalidateCodexSpeedCatalog('auth-transition');
  }
  return verified;
}

export async function checkCodexAuthStatusObserved(
  reason: string,
  options: {
    forceAuthenticatedInvalidation?: boolean;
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
      const cutover = beginCodexAccountCutover();
      let cutOver = false;
      try {
        await enqueueProviderInvalidation('codex', reason, 'interrupt');
        explicitInvalidationApplied = true;
        await getCodexRuntimeService()
          .admin()
          .suspendWorkersForExternalAuthChange();
        cutOver = true;
        invalidateCodexSpeedCatalog('auth-transition');
      } finally {
        cutover.end();
        peekObservabilityService()?.noteCodexAccountTransition({
          cutoverConfirmed: cutOver,
          cutoverGeneration: cutover.generation,
        });
      }
    }
    if (
      options.forceAuthenticatedInvalidation !== true &&
      !selectDaemonProviderAuth()
    )
      return ownerUnavailableStatus('Codex');
    started = ++contacts;
    const status = await checkCodexAuthStatus();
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

export async function getCachedCodexAuthStatusObserved(
  reason: string,
  options: {
    forceAuthenticatedInvalidation?: boolean;
    forceRefresh?: boolean;
    maxAgeMs?: number;
  } = {},
): Promise<AgentProviderAuthStatus> {
  if (
    options.forceAuthenticatedInvalidation !== true &&
    !selectDaemonProviderAuth()
  )
    return ownerUnavailableStatus('Codex');
  const baseMaxAgeMs = options.maxAgeMs ?? CODEX_AUTH_STATUS_CACHE_TTL_MS;
  const codexAuthStatusCache = mirrorCache('codex');
  const maxAgeMs =
    codexAuthStatusCache?.status.probeFailed === true &&
    codexAuthStatusCache.status.probeRetryable !== false
      ? Math.min(baseMaxAgeMs, PROBE_FAILURE_TTL_MS)
      : baseMaxAgeMs;
  if (
    options.forceRefresh !== true &&
    codexAuthStatusCache &&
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

export async function isProviderNativelyAuthenticated(
  provider: Extract<AgentProviderType, 'claude' | 'codex'>,
  reason: string,
): Promise<boolean> {
  const status =
    provider === 'claude'
      ? await getCachedClaudeAuthStatusObserved(reason)
      : await getCachedCodexAuthStatusObserved(reason);
  if (status.probeFailed === true) {
    return true;
  }
  return status.authenticated;
}

const REFUSAL_AUTH_MAX_AGE_MS = 5_000;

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

const NATIVE_AUTH_FAILURE_REPROBE_COOLDOWN_MS = 60_000;
const lastNativeAuthFailureReprobeAtMs = new Map<
  Extract<AgentProviderType, 'claude' | 'codex'>,
  number
>();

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

export function peekProviderNativeAuthAvailability(): RemoteControlChatProviderAvailability {
  const availability: RemoteControlChatProviderAvailability = { ollama: true };
  for (const provider of PROVIDERS) {
    const cache = mirrorCache(provider);
    if (
      cache &&
      cache.status.probeFailed !== true &&
      (cache.status.authenticated || mirrorCurrent(provider))
    )
      availability[provider] = cache.status.authenticated;
  }
  return availability;
}

export function peekClaudeAuthInconclusiveWithoutSignIn(): boolean {
  const claudeAuthStatusCache = mirrorCache('claude');
  return (
    claudeAuthStatusCache !== null &&
    claudeAuthStatusCache.status.probeFailed === true &&
    claudeAuthStatusCache.status.authenticated !== true
  );
}

export function peekRemoteControlProviderAvailability(
  destination: { readonly antigravity: boolean } = { antigravity: true },
): RemoteControlChatProviderAvailability {
  const availability = peekProviderNativeAuthAvailability();
  availability.antigravity = getAntigravityModelEntries().length > 0;
  const opencode = peekOpenCodeRuntimeAvailability();
  if (opencode !== undefined) availability.opencode = opencode;
  const copilot = peekCopilotRuntimeAvailability();
  if (copilot !== undefined) availability.copilot = copilot;
  const cursor = peekCursorRuntimeAvailability();
  if (cursor !== undefined)
    availability.cursor = cursor && !peekCursorSignInRequired();
  const setup = providerSetupForDestination(
    peekRemoteControlProviderSetup(availability),
    destination,
  );
  if (Object.keys(setup).length > 0) availability.setup = setup;
  return availability;
}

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

export type ProviderBillingAccountKind = NonNullable<
  AgentProviderAuthStatus['accountKind']
>;

export function peekProviderBillingAccountKind(
  provider: AuthObservedProvider,
): ProviderBillingAccountKind {
  const cache = mirrorCache(provider);
  if (!cache || !cache.status.authenticated) {
    return 'unknown';
  }
  return cache.status.accountKind ?? 'unknown';
}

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

export function prewarmProviderNativeAuthStatus(
  provider: AuthObservedProvider = 'claude',
): void {
  warmProviderAccountIdentity(provider, 'native-auth-prewarm');
}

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
    preferences.lastResolvedDefaultLane === 'codex-native'
  );
}

const ROUTING_AUTH_STALE_WINDOW_MS = 300_000;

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
