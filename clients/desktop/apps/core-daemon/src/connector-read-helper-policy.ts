import { AsyncLocalStorage } from 'node:async_hooks';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type {
  ConnectorReadDispatchGuard,
  HelperPolicyPreflight,
  HelperRouteHost,
  HelperRouteLease,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  connectorReadAdmissionCurrent,
  HelperConnectorReadRouteError,
  HelperPolicyBlockedError,
} from '@canopy/core-runtime/node/agent/helpers';
import { readWithStoredPreferenceSource } from '@canopy/core-runtime/node/preferences/daemon-document';
import { normalizeAccountProxyConnection } from '@canopy/core-runtime/node/preferences/domain';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  isReadablePreferencesEnvelopeVersion,
  PREFERENCES_ENVELOPE_READ_VERSIONS,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';
import {
  cloudAccountSnapshotProvenance,
  type CloudAccountAuthority,
  type CloudAccountAuthorityRead,
} from '@canopy/core-runtime/node/cloud-account/authority';
import {
  cloudAccountMayRequireGateway,
  evaluateCloudModelPolicy,
} from '@canopy/core-runtime/node/cloud-account/availability';
import {
  cloudAccountRouteIdentity,
  type CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/record';
import type {
  CoreProviderAuthSnapshot,
  WorkerAgentHelperConnectorReadCustody,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { canonicalModelRoutingModelId } from '@canopy/protocol/model-routing';
import { isNativeClaudeModel } from './agent-host-worker';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

/*
 * Daemon-local policy and native-Claude route decisions for connector-read
 * helper kinds (`gmail_trigger_poll`, CAN-9909).
 *
 * Unlike non-connector portable helpers whose routes can fall back to main's
 * loopback proxy/gateway env, a connector read runs only on core-daemon on the
 * person's own native Claude sign-in and makes zero reverse callbacks over
 * `worker.agent.hostRequests` (no owner stream subscription required). Every
 * read fails closed:
 * - Cloud account authority is mandatory in every composition; missing or lost
 *   authority always refuses.
 * - Every request must carry reconciled `connectorRead.custody` (`signed_out`
 *   for positively confirmed empty/inactive custody, or `signed_in` with exact
 *   `routeIdentity` and `credentialGeneration`) plus a live desktop
 *   admission epoch and generation in both states. Missing or mismatched
 *   evidence is refused.
 * - One Cloud account snapshot (account identity, credential generation,
 *   provenance, and policy/gateway fingerprint) is pinned at policy admission,
 *   verified at route resolution, and revalidated again (together with
 *   preferences, gateway markers, device gateway, model-policy marker, and a
 *   final post-I/O authority + synchronous provider-auth/env check)
 *   immediately before posting to the serving agent host after cleanup, slot,
 *   and host-start waits.
 * - Organization work refuses any missing, empty, inactive, unverified, or
 *   non-member Cloud account.
 * - Personal work with positively bound `signed_out` custody works on fresh
 *   `inactive` profiles as well as cleared empty custody, while unreconciled
 *   or mismatched custody fails closed.
 * - Degraded list-bearing markers refuse unknown (`null`) owners and any
 *   organization absent from `ungovernedOrganizationIds`, matching Electron.
 * - Confirmed fresh native Claude sign-out (within
 *   `DAEMON_CONNECTOR_READ_CLAUDE_NEGATIVE_AUTH_MAX_AGE_MS` and without a
 *   user-supplied API key) refuses before launch; failed or stale negative
 *   observations defer to the live worker init probe.
 * - In `daemon` custody (CAN-10760) that cached status is not read at all: at
 *   route resolution and again before dispatch the login is checked live, and
 *   the work must be the person's own. An organization's read is refused even
 *   where its policy allows the model, as an organization's chat turn is.
 * - Windows environment variable lookups fold case-insensitively.
 * - Device-only `local-model-gateway.json` applies only when no account names
 *   a Personal organization.
 */

/** Matches desktop's `CLAUDE_AUTH_STATUS_CACHE_TTL_MS` (30 seconds). */
export const DAEMON_CONNECTOR_READ_CLAUDE_NEGATIVE_AUTH_MAX_AGE_MS = 30_000;

export interface DaemonConnectorReadPreferences {
  readonly aiCreditsRoutingMode?: string;
  readonly accountProxyEnabled?: boolean;
  readonly accountProxyConnection?: unknown;
  readonly accountProxyRouteClaude?: boolean;
}

export interface DaemonConnectorReadDecisionDeps {
  /** Host operating system (used for case-insensitive Windows env folding). */
  readonly os: PlatformOperatingSystem;
  /** Daemon-owned Cloud account authority (`cloudAccount?.authority`). */
  readonly cloudAccount: () =>
    | Pick<CloudAccountAuthority, 'read' | 'onAccountChanged'>
    | undefined;
  /** Daemon-owned preferences document; throws or returns undefined when unreadable. */
  readonly readPreferences: () => Promise<
    DaemonConnectorReadPreferences | undefined
  >;
  /** Daemon-owned native provider auth state machine (`providerAuthState.snapshot()`). */
  readonly providerAuth?: () => CoreProviderAuthSnapshot | undefined;
  /**
   * `daemon` custody's live check of the Claude login and of who may use it
   * (CAN-10760), which then replaces `providerAuth`; it rejects unless the work
   * is the person's own and Claude is signed in. Returns the last owner
   * check for dispatch. Absent in desktop custody.
   */
  readonly requireLiveClaudeLogin?: (
    work: DaemonConnectorReadWork,
    signal: AbortSignal,
  ) => Promise<() => Promise<void>>;
  /** Daemon process environment (`() => options.environment`). */
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  /** Daemon data root (for fail-closed markers when cloud custody is unavailable). */
  readonly dataRoot: string;
  /** Daemon secure data root (for read-only `local-model-gateway.json` check). */
  readonly secureDataRoot?: string;
  /** Optional workspace owner resolver when `workOwner` is absent and `workspaceId` is set. */
  readonly resolveWorkspaceOwner?: (
    workspaceId: string,
  ) => Promise<WorkOwner | undefined>;
  /** Whether owner-scoped organization policy enforcement is active (defaults to true). */
  readonly orgProjectsAvailable?: () => boolean;
  /** Optional wall-clock source for bounding cached negative provider-auth age. */
  readonly now?: () => number;
}

/** Whose work a connector read is, for {@link DaemonConnectorReadDecisionDeps}. */
export interface DaemonConnectorReadWork {
  /**
   * The owner its policy was decided for; `null` is unknown. Absent when the
   * request names only a workspace, and its owner was not known then: the
   * workspace's records decide.
   */
  readonly owner?: WorkOwner | null;
  readonly workspaceId?: string;
}

interface PinnedCloudAdmission {
  readonly authority: Pick<CloudAccountAuthority, 'read' | 'onAccountChanged'>;
  readonly pin: string;
  readonly effectiveOwner: WorkOwner | null;
  readonly scope: 'owner' | 'union';
}

interface ConnectorReadAdmissionStore {
  readonly expectedCustody: WorkerAgentHelperConnectorReadCustody | undefined;
  pinned?: PinnedCloudAdmission;
  invalidated?: boolean;
  /** The helper's own signal, from route resolution: cancel and deadline. */
  signal?: AbortSignal;
  /** The workspace the request names, if it names one. */
  workspaceId?: string;
  /** Whether the request itself names an owner, an unknown one included. */
  ownerNamed?: boolean;
  unsubscribe?: () => void;
}

const admissionStorage = new AsyncLocalStorage<ConnectorReadAdmissionStore>();

/** Runs one connector-read helper request inside a bound, pinned admission scope. */
export function withConnectorReadAdmission<T>(
  expectedCustody: WorkerAgentHelperConnectorReadCustody | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const store: ConnectorReadAdmissionStore = { expectedCustody };
  return admissionStorage.run(store, async () => {
    try {
      return await run();
    } finally {
      store.unsubscribe?.();
    }
  });
}

/**
 * Captures the current connector-read admission scope so a post-wait
 * revalidation callback keeps its exact pinned store across queue resumptions.
 */
export function bindConnectorReadAdmission<T>(
  fn: () => Promise<T>,
): () => Promise<T> {
  const runInScope = AsyncLocalStorage.snapshot();
  return () => runInScope(fn);
}

const MODEL_POLICY_MARKER_FILE = 'model-policy-marker.json';
const MODEL_GATEWAY_MARKER_FILE = 'model-gateway-marker.json';
const LOCAL_MODEL_GATEWAY_FILE = 'local-model-gateway.json';
const POLICY_MARKER_BLOCKED_MESSAGE =
  'The stored model policy blocks this helper model.';

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function normalizeOrgId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOrgIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const normalized = normalizeOrgId(item);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

function hasNonEmptyEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  os: PlatformOperatingSystem,
): boolean {
  if (os !== 'win32') {
    const value = env[name];
    return typeof value === 'string' && value.trim().length > 0;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (
      key.toLowerCase() === target &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function governedModelIdOf(model: string): string {
  const { aliases } = DAEMON_PREFERENCE_MODEL_PINS;
  const canonical = Object.prototype.hasOwnProperty.call(aliases, model)
    ? aliases[model]
    : model;
  return canonicalModelRoutingModelId(canonical ?? model);
}

function isClaudeAccountProxyActive(
  preferences: DaemonConnectorReadPreferences,
): boolean {
  return (
    preferences.accountProxyConnection != null &&
    preferences.accountProxyEnabled !== false &&
    preferences.accountProxyRouteClaude !== false
  );
}

/**
 * Refuses only when the latest Claude auth cache entry is a fresh, confirmed
 * negative (`authenticated === false && probeFailed !== true`, aged within
 * `DAEMON_CONNECTOR_READ_CLAUDE_NEGATIVE_AUTH_MAX_AGE_MS`) with no
 * user-supplied API key. Never falls back to historical `lastConfirmedStatus`
 * on failed probes, and expires stale negatives so an external Claude sign-in
 * can succeed via the live worker init probe without an unrelated refresh.
 */
function hasConfirmedClaudeSignOutWithoutUserKey(
  deps: DaemonConnectorReadDecisionDeps,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const cache = deps.providerAuth?.()?.providers.claude.cache;
  const cachedStatus = cache?.status;
  if (
    !cache ||
    !cachedStatus ||
    cachedStatus.probeFailed === true ||
    cachedStatus.authenticated !== false
  ) {
    return false;
  }
  const nowMs = (deps.now ?? Date.now)();
  const ageMs = nowMs - cache.checkedAtMs;
  if (
    !Number.isFinite(cache.checkedAtMs) ||
    ageMs < 0 ||
    ageMs > DAEMON_CONNECTOR_READ_CLAUDE_NEGATIVE_AUTH_MAX_AGE_MS
  ) {
    return false;
  }
  const hasUserKey =
    cachedStatus.userSuppliedCredential === true ||
    hasNonEmptyEnvValue(env, 'ANTHROPIC_API_KEY', deps.os) ||
    hasNonEmptyEnvValue(env, 'ANTHROPIC_AUTH_TOKEN', deps.os);
  return !hasUserKey;
}

function snapshotPinOf(read: CloudAccountAuthorityRead): string {
  if (read.kind !== 'ok') {
    return JSON.stringify({
      kind: read.kind,
      reason: read.kind === 'unavailable' ? read.reason : null,
    });
  }
  const record = read.record;
  if (record === null) {
    return JSON.stringify({
      kind: 'ok',
      record: null,
      credentialGeneration: read.credentialGeneration,
      sessionExpired: read.sessionExpired,
      policyUnavailable: read.policyUnavailable === true,
    });
  }
  const proof =
    read.provenance ??
    cloudAccountSnapshotProvenance(record, read.credentialGeneration);
  return JSON.stringify({
    kind: 'ok',
    accountId: record.accountId,
    routeIdentity: cloudAccountRouteIdentity(record),
    credentialGeneration: read.credentialGeneration,
    authMode: record.authMode,
    credentialSource: record.credentialSource,
    serverApiKeyId: record.serverApiKeyId,
    sessionExpired: read.sessionExpired,
    policyUnavailable: read.policyUnavailable === true,
    modelPolicyEnforcementUnavailable: record.modelPolicyEnforcementUnavailable,
    modelGatewayEnforcementUnavailable:
      record.modelGatewayEnforcementUnavailable,
    organizationIds: record.organizationIds,
    personalOrganizationId: record.personalOrganizationId,
    enforcedSettings: record.enforcedSettings,
    personalModelGateway: record.entry.personalModelGateway ?? null,
    personalModelGatewayEnforcementUnavailable:
      record.entry.personalModelGatewayEnforcementUnavailable === true,
    provenance: proof,
  });
}

function hasVerifiedAccountPolicyProof(
  read: Extract<CloudAccountAuthorityRead, { readonly kind: 'ok' }>,
): boolean {
  const record = read.record;
  if (!record) return false;
  if (read.sessionExpired || read.policyUnavailable === true) return false;
  const proof =
    read.provenance ??
    cloudAccountSnapshotProvenance(record, read.credentialGeneration);
  return (
    proof !== undefined &&
    proof.credentialGeneration === read.credentialGeneration &&
    !record.modelPolicyEnforcementUnavailable &&
    !record.modelGatewayEnforcementUnavailable &&
    proof.credential === 'accepted' &&
    proof.membership === true &&
    proof.policy === true
  );
}

/**
 * Verifies the live daemon authority read matches the desktop-bound
 * `connectorRead.custody` snapshot (`signed_out` for empty/inactive custody,
 * or `signed_in` with matching `routeIdentity`, `credentialGeneration`, and
 * verified policy proof). Missing custody evidence always fails closed.
 */
function matchesExpectedCustody(
  read: CloudAccountAuthorityRead,
  expectedCustody: WorkerAgentHelperConnectorReadCustody | undefined,
): boolean {
  if (expectedCustody === undefined) return false;
  if (read.kind === 'unavailable') return false;
  if (expectedCustody.kind === 'signed_out') {
    return (
      read.kind === 'inactive' || (read.kind === 'ok' && read.record === null)
    );
  }
  if (read.kind !== 'ok' || read.record === null) return false;
  return (
    cloudAccountRouteIdentity(read.record) === expectedCustody.routeIdentity &&
    read.credentialGeneration === expectedCustody.credentialGeneration &&
    hasVerifiedAccountPolicyProof(read)
  );
}

/**
 * Whether the account is no longer the one the request names. A busy or
 * unverified account is not: the same request may pass once it settles.
 */
function accountReplaced(
  read: CloudAccountAuthorityRead,
  expected: WorkerAgentHelperConnectorReadCustody,
): boolean {
  if (read.kind === 'unavailable') return false;
  const record = read.kind === 'ok' ? read.record : null;
  if (expected.kind === 'signed_out') return record !== null;
  return (
    read.kind !== 'ok' ||
    record === null ||
    cloudAccountRouteIdentity(record) !== expected.routeIdentity ||
    read.credentialGeneration !== expected.credentialGeneration
  );
}

async function readAuthoritySettled(
  authority: Pick<CloudAccountAuthority, 'read'>,
): Promise<CloudAccountAuthorityRead> {
  try {
    return await authority.read({ settleMutations: true });
  } catch {
    return { kind: 'unavailable', reason: 'outcome_unknown' };
  }
}

async function readOptionalJsonFile(
  filePath: string,
): Promise<
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'unreadable' }
> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const value: unknown = JSON.parse(raw);
    return { kind: 'ok', value };
  } catch (error) {
    if (isMissingFileError(error)) return { kind: 'missing' };
    return { kind: 'unreadable' };
  }
}

/**
 * Matches Electron main's `degradedBlocked` (`model-policy-state.ts:220-234`):
 * - Personal work is unblocked under owner-scoped enforcement.
 * - Legacy flag-only markers (neither org list present) follow `orgEnforced`.
 * - List-bearing markers (the ordinary v1 writer format, even with empty
 *   lists) require positive organization owner evidence: unknown (`null`)
 *   owners, union scope, and any organization absent from
 *   `ungovernedOrganizationIds` are refused.
 */
export async function readPolicyMarkerBlocked(
  dataRoot: string,
  owner: WorkOwner | null,
  scope: 'owner' | 'union',
): Promise<boolean> {
  if (scope === 'owner' && owner?.kind === 'personal') return false;
  const read = await readOptionalJsonFile(
    join(dataRoot, MODEL_POLICY_MARKER_FILE),
  );
  if (read.kind === 'missing') return false;
  if (read.kind === 'unreadable') return true;
  if (
    !isRecord(read.value) ||
    read.value.version !== 1 ||
    typeof read.value.orgEnforced !== 'boolean'
  )
    return true;
  const governed = normalizeOrgIdList(read.value.governedOrganizationIds);
  const ungoverned = normalizeOrgIdList(read.value.ungovernedOrganizationIds);
  const hasOrgLists = governed !== undefined || ungoverned !== undefined;
  if (!hasOrgLists) return read.value.orgEnforced;
  if (scope === 'union' || owner?.kind !== 'organization') return true;
  const orgId = normalizeOrgId(owner.organizationId);
  return (
    orgId === null ||
    (governed?.includes(orgId) ?? false) ||
    !(ungoverned?.includes(orgId) ?? false)
  );
}

/**
 * Matches Electron main's `requirementFromMarker`
 * (`model-gateway-state.ts:292-315`):
 * - Personal work follows `personalGatewayEnforced`.
 * - Legacy flag-only markers (neither org list present) follow `orgEnforced`.
 * - List-bearing markers (even with empty lists) refuse unknown (`null`)
 *   owners, union scope, and any organization not explicitly listed in
 *   `ungovernedOrganizationIds`.
 */
export async function readGatewayMarkerRequiresGateway(
  dataRoot: string,
  owner: WorkOwner | null,
  scope: 'owner' | 'union',
): Promise<boolean> {
  const read = await readOptionalJsonFile(
    join(dataRoot, MODEL_GATEWAY_MARKER_FILE),
  );
  if (read.kind === 'missing') return false;
  if (read.kind === 'unreadable') return true;
  if (
    !isRecord(read.value) ||
    read.value.version !== 1 ||
    typeof read.value.orgEnforced !== 'boolean'
  )
    return true;
  const personalEnforced = read.value.personalGatewayEnforced === true;
  if (scope === 'owner' && owner?.kind === 'personal') return personalEnforced;
  const governed = normalizeOrgIdList(read.value.governedOrganizationIds);
  const ungoverned = normalizeOrgIdList(read.value.ungovernedOrganizationIds);
  const hasOrgLists = governed !== undefined || ungoverned !== undefined;
  if (!hasOrgLists) return read.value.orgEnforced;
  if (scope === 'union' || owner?.kind !== 'organization') return true;
  const orgId = normalizeOrgId(owner.organizationId);
  return (
    orgId === null ||
    (governed?.includes(orgId) ?? false) ||
    !(ungoverned?.includes(orgId) ?? false)
  );
}

/**
 * Matches `accountUsesDeviceModelGateway` (`org-model-gateway.ts:138-142`):
 * a retained `local-model-gateway.json` only applies while no active Cloud
 * account names a Personal organization.
 */
export function accountUsesDeviceModelGatewayRecord(
  record: CloudAccountRecord | null,
): boolean {
  return normalizeOrgId(record?.personalOrganizationId) === null;
}

export async function readLocalDeviceGatewayOnlyMode(
  secureDataRoot: string | undefined,
): Promise<boolean> {
  if (!secureDataRoot) return true;
  const read = await readOptionalJsonFile(
    join(secureDataRoot, LOCAL_MODEL_GATEWAY_FILE),
  );
  if (read.kind === 'missing') return false;
  if (read.kind === 'unreadable') return true;
  if (!isRecord(read.value) || read.value.version !== 1) return true;
  const config = read.value.config;
  if (config === undefined) return false;
  if (
    !isRecord(config) ||
    typeof config.enabled !== 'boolean' ||
    typeof config.onlyThisGateway !== 'boolean'
  )
    return true;
  return config.enabled === true && config.onlyThisGateway === true;
}

async function resolveEffectiveOwner(
  deps: DaemonConnectorReadDecisionDeps,
  request: {
    readonly workspaceId?: string;
    readonly workOwner?: WorkOwner | null;
  },
): Promise<WorkOwner | null> {
  // Property presence is significant: explicit `null` preserves an unknown
  // bound owner instead of consulting workspace storage.
  if (request.workOwner !== undefined) return request.workOwner;
  if (request.workspaceId !== undefined && deps.resolveWorkspaceOwner) {
    try {
      return (await deps.resolveWorkspaceOwner(request.workspaceId)) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Marker and device stores replace files atomically, outside the daemon
 * event loop. Pin identity and nanosecond metadata before their async reads.
 * Missing is a distinct revision. Any other stat failure refuses admission.
 */
function fileRevision(path: string): string {
  try {
    const file = statSync(path, { bigint: true });
    if (file.isFile())
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(
        '/',
      );
  } catch (error) {
    if (isMissingFileError(error)) return 'missing';
  }
  throw new HelperConnectorReadRouteError();
}

function preferenceRevision(root: string): string {
  const primary = fileRevision(join(root, 'preferences.json'));
  // Only an absent primary makes last-good relevant to readTyped.
  if (primary !== 'missing') return primary;
  const lastGood = fileRevision(join(root, 'preferences.last-good.json'));
  return lastGood === 'missing' ? 'absent' : 'last-good/' + lastGood;
}

// An absent mode defaults to off. A null connection explicitly disconnects
// the proxy. Reject malformed values even if the typed view looks native.
function storedRouteIsNative(envelope: unknown): boolean {
  const source = readPreferencesEnvelopeRecord(envelope);
  if (!source) return false;
  if (
    source.aiCreditsRoutingMode !== undefined &&
    source.aiCreditsRoutingMode !== 'off'
  )
    return false;
  for (const key of [
    'accountProxyEnabled',
    'accountProxyEnabledSetByUser',
    'accountProxyRouteClaude',
  ]) {
    if (source[key] !== undefined && typeof source[key] !== 'boolean')
      return false;
  }
  if (source.accountProxyConnection == null) return true;
  return (
    normalizeAccountProxyConnection(source.accountProxyConnection) !== null &&
    (source.accountProxyEnabled === false ||
      source.accountProxyRouteClaude === false)
  );
}

/** A temporary refusal on the live connector path. */
export class ConnectorReadUncheckedError extends HelperConnectorReadRouteError {}
/** The admission or account this request names is gone: only a new one helps. */
export class ConnectorReadStaleError extends ConnectorReadUncheckedError {}
export class NativePreferencesCorruptError extends HelperConnectorReadRouteError {}
export const PREFERENCES_REPAIR = 'The preferences.json file needs repair.';
/** Good settings this build can't read. Never call them broken. */
export class NativePreferencesNewerError extends HelperConnectorReadRouteError {}
export const PREFERENCES_NEWER =
  'These preferences were saved by a newer version.';
const NEWEST_PREFERENCES_VERSION = Math.max(
  ...PREFERENCES_ENVELOPE_READ_VERSIONS,
);

/** Only the exact primary text observed by the typed read proves a parse
 * failure. A missing observation could instead mean an I/O failure. */
export async function readNativePreferenceSource<T>(
  read: () => Promise<T>,
): Promise<{ value: T; primaryText: string | null }> {
  const result = await readWithStoredPreferenceSource(read);
  if (result.value === undefined && result.primaryText !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.primaryText);
    } catch {
      throw new NativePreferencesCorruptError();
    }
    if (
      isRecord(parsed) &&
      typeof parsed.version === 'number' &&
      !isReadablePreferencesEnvelopeVersion(parsed.version)
    ) {
      if (parsed.version > NEWEST_PREFERENCES_VERSION)
        throw new NativePreferencesNewerError();
      return result;
    }
    if (!isRecord(parsed) || !isRecord(parsed.preferences))
      throw new NativePreferencesCorruptError();
  }
  return result;
}

function uncheckedRoute(live: boolean): HelperConnectorReadRouteError {
  return live
    ? new ConnectorReadUncheckedError()
    : new HelperConnectorReadRouteError();
}

/** The admission or account changed: the request that names it can't pass. */
function staleRoute(live: boolean): HelperConnectorReadRouteError {
  return live
    ? new ConnectorReadStaleError()
    : new HelperConnectorReadRouteError();
}

export async function verifyNativePreferences(
  deps: Pick<DaemonConnectorReadDecisionDeps, 'dataRoot' | 'readPreferences'>,
  live: boolean,
): Promise<string> {
  // readTyped waits for queued writes. Never attach a newer revision to
  // an older decision. Retry only the read, before the final posting check.
  let nonNative = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = preferenceRevision(deps.dataRoot);
      const { value: preferences, primaryText } = await (live
        ? readNativePreferenceSource(deps.readPreferences)
        : readWithStoredPreferenceSource(deps.readPreferences));
      if (!preferences) break;
      let validSource = revision === 'absent';
      if (primaryText !== null) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(primaryText);
        } catch {
          if (live) throw new NativePreferencesCorruptError();
          break;
        }
        validSource = storedRouteIsNative(parsed);
      } else if (!validSource) {
        // Readers outside the daemon document still need positive evidence
        // from the same revision. A last-good copy cannot authorize a poll.
        const file = await readOptionalJsonFile(
          join(deps.dataRoot, 'preferences.json'),
        );
        if (file.kind !== 'ok') break;
        validSource = storedRouteIsNative(file.value);
      }
      if (preferenceRevision(deps.dataRoot) !== revision) continue;
      if (
        validSource &&
        preferences.aiCreditsRoutingMode === 'off' &&
        !isClaudeAccountProxyActive(preferences)
      )
        return revision;
      nonNative = true;
      break;
    }
  } catch (error) {
    if (
      error instanceof NativePreferencesCorruptError ||
      error instanceof NativePreferencesNewerError
    )
      throw error;
    // Unreadable source or authority cannot establish the native route.
  }
  if (nonNative) throw new HelperConnectorReadRouteError();
  throw uncheckedRoute(live);
}

async function prepareDispatch(
  deps: DaemonConnectorReadDecisionDeps,
  store: ConnectorReadAdmissionStore | undefined,
): Promise<() => void> {
  const custody = store?.expectedCustody;
  const live = deps.requireLiveClaudeLogin !== undefined;
  if (!store?.pinned || !custody) throw new HelperConnectorReadRouteError();
  if (store.invalidated) throw staleRoute(live);
  const { authority, effectiveOwner, scope, pin } = store.pinned;
  if (deps.cloudAccount() !== authority) throw staleRoute(live);
  let recheckOwner: (() => Promise<void>) | undefined;
  // First, since it may take seconds: the reads below stay close to the post.
  if (deps.requireLiveClaudeLogin) {
    if (!store.signal) throw new HelperConnectorReadRouteError();
    const { workspaceId } = store;
    const recordsDecide =
      effectiveOwner === null &&
      store.ownerNamed !== true &&
      workspaceId !== undefined;
    recheckOwner = await deps.requireLiveClaudeLogin(
      {
        ...(!recordsDecide && { owner: effectiveOwner }),
        ...(workspaceId !== undefined && { workspaceId }),
      },
      store.signal,
    );
  }
  const files = new Map<string, string>();
  const revisionOf = (path: string): string => {
    try {
      return fileRevision(path);
    } catch {
      throw uncheckedRoute(live);
    }
  };
  const watch = (path: string): void => {
    files.set(path, revisionOf(path));
  };
  let preferencesRevision = await verifyNativePreferences(deps, live);

  const read = await readAuthoritySettled(authority);
  if (snapshotPinOf(read) !== pin) {
    // Account, credential generation, provenance, or policy/gateway snapshot
    // changed since admission: fail closed. Only another account is final.
    throw accountReplaced(read, custody)
      ? staleRoute(live)
      : uncheckedRoute(live);
  }
  if (read.kind === 'unavailable') throw uncheckedRoute(live);
  if (!matchesExpectedCustody(read, store.expectedCustody)) {
    throw new HelperConnectorReadRouteError();
  }
  let activeAccountRecord: CloudAccountRecord | null = null;

  if (read.kind === 'ok' && read.record !== null) {
    if (
      cloudAccountMayRequireGateway(
        read.record,
        scope === 'owner' ? effectiveOwner : null,
      )
    ) {
      throw new HelperConnectorReadRouteError();
    }
    activeAccountRecord = read.record;
  } else {
    if (effectiveOwner?.kind === 'organization') {
      throw new HelperConnectorReadRouteError();
    }
    watch(join(deps.dataRoot, MODEL_GATEWAY_MARKER_FILE));
    if (
      await readGatewayMarkerRequiresGateway(
        deps.dataRoot,
        effectiveOwner,
        scope,
      )
    ) {
      throw new HelperConnectorReadRouteError();
    }
  }
  const usesDeviceGateway =
    effectiveOwner?.kind !== 'organization' &&
    accountUsesDeviceModelGatewayRecord(activeAccountRecord);
  if (usesDeviceGateway) {
    if (deps.secureDataRoot)
      watch(join(deps.secureDataRoot, LOCAL_MODEL_GATEWAY_FILE));
    if (await readLocalDeviceGatewayOnlyMode(deps.secureDataRoot)) {
      throw new HelperConnectorReadRouteError();
    }
  }
  if (activeAccountRecord === null) {
    if (scope !== 'owner' || effectiveOwner?.kind !== 'personal')
      watch(join(deps.dataRoot, MODEL_POLICY_MARKER_FILE));
    if (await readPolicyMarkerBlocked(deps.dataRoot, effectiveOwner, scope)) {
      throw new HelperPolicyBlockedError(POLICY_MARKER_BLOCKED_MESSAGE);
    }
  }
  if (activeAccountRecord === null || usesDeviceGateway) {
    const latestAuthority = deps.cloudAccount();
    if (latestAuthority !== authority) throw staleRoute(live);
    const latestRead = await readAuthoritySettled(latestAuthority);
    if (
      snapshotPinOf(latestRead) !== pin ||
      !matchesExpectedCustody(latestRead, store.expectedCustody)
    ) {
      throw accountReplaced(latestRead, custody)
        ? staleRoute(live)
        : uncheckedRoute(live);
    }
  }
  // A concurrent save may change only unrelated settings. Refresh the typed
  // route decision once. Any further revision at post needs a new poll.
  const preferencesChanged = (): boolean => {
    try {
      return preferenceRevision(deps.dataRoot) !== preferencesRevision;
    } catch {
      throw uncheckedRoute(live);
    }
  };
  if (preferencesChanged())
    preferencesRevision = await verifyNativePreferences(deps, live);

  // The account queue and preference reads can outlast an owner change.
  if (recheckOwner) await recheckOwner();

  // The caller executes this synchronously after its final await, including
  // any queue and host-start continuations. Never return an async callback.
  return (): void => {
    const env = deps.environment();
    if (
      hasNonEmptyEnvValue(env, 'ANTHROPIC_BASE_URL', deps.os) ||
      (!deps.requireLiveClaudeLogin &&
        hasConfirmedClaudeSignOutWithoutUserKey(deps, env))
    )
      throw new HelperConnectorReadRouteError();
    for (const [path, revision] of files) {
      if (revisionOf(path) === revision) continue;
      if (path === join(deps.dataRoot, MODEL_POLICY_MARKER_FILE))
        throw new HelperPolicyBlockedError(POLICY_MARKER_BLOCKED_MESSAGE);
      throw uncheckedRoute(live);
    }
    // The request names its admission and account, so a repeat fails too.
    if (
      deps.cloudAccount() !== authority ||
      !connectorReadAdmissionCurrent(deps.dataRoot, custody) ||
      store.invalidated
    )
      throw staleRoute(live);
    if (preferencesChanged()) throw uncheckedRoute(live);
  };
}

export interface DaemonConnectorReadPorts {
  readonly policy: HelperPolicyPreflight;
  readonly routes: HelperRouteHost;
  /** Revalidates bound custody, preferences, markers, and auth right before worker post. */
  readonly revalidateBeforeDispatch: ConnectorReadDispatchGuard;
}

/**
 * Builds daemon-local policy, native-route, and pre-dispatch revalidation
 * ports for connector-read helper kinds (`gmail_trigger_poll`). Never raises a
 * host request to Electron main. When `deps` is absent or Cloud account
 * authority is missing, all ports fail closed.
 */
export function createDaemonConnectorReadPorts(
  deps: DaemonConnectorReadDecisionDeps | undefined,
): DaemonConnectorReadPorts {
  const policy: HelperPolicyPreflight = {
    async isBlocked(request): Promise<boolean> {
      if (!deps) return true;
      const effectiveOwner = await resolveEffectiveOwner(deps, request);
      const orgProjects = deps.orgProjectsAvailable?.() ?? true;
      const scope: 'owner' | 'union' =
        orgProjects && effectiveOwner !== null ? 'owner' : 'union';
      const governedModelId = governedModelIdOf(request.model);
      const authority = deps.cloudAccount();
      const store = admissionStorage.getStore();
      if (!authority) {
        // Missing Cloud account authority fails closed in every composition:
        // org/unknown/union block here, and personal refuses in route resolution.
        if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
          return false;
        }
        return true;
      }
      // Cover changes during a settled read, including session rejection
      // without a credential write. Timestamp-only confirmations emit no change.
      if (store && !store.unsubscribe) {
        store.unsubscribe = authority.onAccountChanged(() => {
          store.invalidated = true;
        });
      }
      const read = await readAuthoritySettled(authority);
      if (store) {
        store.pinned = {
          authority,
          pin: snapshotPinOf(read),
          effectiveOwner,
          scope,
        };
      }
      if (read.kind === 'ok') {
        if (read.record === null) {
          // Organization work requires a signed-in account with verified
          // membership: an empty/signed-out Cloud record is always refused.
          if (effectiveOwner?.kind === 'organization') return true;
          if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
            return false;
          }
          // Unknown owner or union scope: consult the degraded marker (which
          // refuses list-bearing markers for null owners).
          return readPolicyMarkerBlocked(deps.dataRoot, effectiveOwner, scope);
        }
        if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
          return false;
        }
        if (
          read.policyUnavailable === true ||
          read.record.modelPolicyEnforcementUnavailable
        ) {
          return true;
        }
        if (
          store?.expectedCustody?.kind === 'signed_in' &&
          (cloudAccountRouteIdentity(read.record) !==
            store.expectedCustody.routeIdentity ||
            read.credentialGeneration !==
              store.expectedCustody.credentialGeneration)
        ) {
          // Bound desktop account differs from the daemon's live custody:
          // refuse as a custody/route mismatch rather than evaluating another
          // account's policy.
          throw new HelperConnectorReadRouteError();
        }
        const answer = evaluateCloudModelPolicy({
          read,
          owner: effectiveOwner,
          scope,
          governedModelId,
        });
        return answer.kind !== 'allowed';
      }
      if (read.kind === 'inactive') {
        if (effectiveOwner?.kind === 'organization') return true;
        if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
          return false;
        }
        return readPolicyMarkerBlocked(deps.dataRoot, effectiveOwner, scope);
      }
      // Custody unavailable (locked / corrupt / busy / outcome_unknown): fail
      // closed for organization, unknown, and union scopes.
      if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
        return false;
      }
      return true;
    },
  };

  const routes: HelperRouteHost = {
    async resolve(request, signal): Promise<HelperRouteLease> {
      if (signal.aborted) {
        throw (
          signal.reason ??
          new DOMException('This operation was aborted', 'AbortError')
        );
      }
      if (!deps) throw new HelperConnectorReadRouteError();
      if (!isNativeClaudeModel(request.model)) {
        throw new HelperConnectorReadRouteError();
      }
      const store = admissionStorage.getStore();
      if (store) {
        store.signal = signal;
        store.workspaceId = request.workspaceId;
        store.ownerNamed = request.workOwner !== undefined;
      }
      const check = await prepareDispatch(deps, store);
      check();
      return {
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-managed',
        sdkModel: request.model,
        resolvedModel: request.model,
        aiCreditsRouted: false,
        release: () => undefined,
      };
    },
  };

  const revalidateBeforeDispatch: ConnectorReadDispatchGuard = async () => {
    if (!deps) throw new HelperConnectorReadRouteError();
    const store = admissionStorage.getStore();
    return prepareDispatch(deps, store);
  };

  return { policy, routes, revalidateBeforeDispatch };
}
