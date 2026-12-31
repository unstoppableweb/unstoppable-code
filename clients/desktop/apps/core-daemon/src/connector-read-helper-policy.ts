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
import {
  readDeviceWithLegacyFallback,
  type DeviceReadWithFallback,
} from './device-gateway-legacy-fallback';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';
import { isReadFailure } from './telemetry-sync/data-root-readers';

export const DAEMON_CONNECTOR_READ_CLAUDE_NEGATIVE_AUTH_MAX_AGE_MS = 30_000;

export interface DaemonConnectorReadPreferences {
  readonly aiCreditsRoutingMode?: string;
  readonly accountProxyEnabled?: boolean;
  readonly accountProxyConnection?: unknown;
  readonly accountProxyRouteClaude?: boolean;
}

export interface DaemonConnectorReadDecisionDeps {
  readonly os: PlatformOperatingSystem;
  readonly cloudAccount: () =>
    | Pick<CloudAccountAuthority, 'read' | 'onAccountChanged'>
    | undefined;
  readonly readPreferences: () => Promise<
    DaemonConnectorReadPreferences | undefined
  >;
  readonly providerAuth?: () => CoreProviderAuthSnapshot | undefined;
  readonly requireLiveClaudeLogin?: (
    work: DaemonConnectorReadWork,
    signal: AbortSignal,
  ) => Promise<() => Promise<void>>;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly deviceGatewayOnlyMode?: DeviceGatewayOnlyModeSource;
  readonly resolveWorkspaceOwner?: (
    workspaceId: string,
  ) => Promise<WorkOwner | undefined>;
  readonly orgProjectsAvailable?: () => boolean;
  readonly now?: () => number;
}

export interface DaemonConnectorReadWork {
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
  signal?: AbortSignal;
  workspaceId?: string;
  ownerNamed?: boolean;
  unsubscribe?: () => void;
}

const admissionStorage = new AsyncLocalStorage<ConnectorReadAdmissionStore>();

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

type GatewayRequirement = boolean | 'unread';

async function readOptionalJsonFile(
  filePath: string,
): Promise<
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'unreadable'; readonly passing: boolean }
> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const value: unknown = JSON.parse(raw);
    return { kind: 'ok', value };
  } catch (error) {
    if (isMissingFileError(error)) return { kind: 'missing' };
    return { kind: 'unreadable', passing: isReadFailure(error) };
  }
}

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

export async function readGatewayMarkerRequirement(
  dataRoot: string,
  owner: WorkOwner | null,
  scope: 'owner' | 'union',
): Promise<GatewayRequirement> {
  const read = await readOptionalJsonFile(
    join(dataRoot, MODEL_GATEWAY_MARKER_FILE),
  );
  if (read.kind === 'missing') return false;
  if (read.kind === 'unreadable') return read.passing ? 'unread' : true;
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

export async function readGatewayMarkerRequiresGateway(
  dataRoot: string,
  owner: WorkOwner | null,
  scope: 'owner' | 'union',
): Promise<boolean> {
  return (await readGatewayMarkerRequirement(dataRoot, owner, scope)) !== false;
}

export function accountUsesDeviceModelGatewayRecord(
  record: CloudAccountRecord | null,
): boolean {
  return normalizeOrgId(record?.personalOrganizationId) === null;
}

export async function readLocalDeviceGatewayRequirement(
  secureDataRoot: string | undefined,
): Promise<GatewayRequirement> {
  return (await readLocalDeviceGatewayOnlyModeFile(secureDataRoot)) ?? false;
}

export async function readLocalDeviceGatewayOnlyModeFile(
  secureDataRoot: string | undefined,
): Promise<GatewayRequirement | null> {
  if (!secureDataRoot) return true;
  const read = await readOptionalJsonFile(
    join(secureDataRoot, LOCAL_MODEL_GATEWAY_FILE),
  );
  if (read.kind === 'missing') return null;
  if (read.kind === 'unreadable') return read.passing ? 'unread' : true;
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

export async function readLocalDeviceGatewayOnlyMode(
  secureDataRoot: string | undefined,
): Promise<boolean> {
  return (await readLocalDeviceGatewayRequirement(secureDataRoot)) !== false;
}

export interface DeviceGatewayOnlyModeSource {
  read(): Promise<boolean>;
  readRequirement?(): Promise<GatewayRequirement>;
  generation(): number;
}

type DeviceGatewayCustodyRead =
  | {
      readonly kind: 'ok';
      readonly gateway: {
        readonly enabled: boolean;
        readonly onlyThisGateway: boolean;
      } | null;
    }
  | { readonly kind: string };

export function createDeviceGatewayOnlyModeSource(options: {
  readonly readDevice: () => Promise<DeviceGatewayCustodyRead>;
  readonly onDeviceChange: (listener: () => void) => () => void;
  readonly readFile: () => Promise<GatewayRequirement | null>;
  readonly importedConfigVerdict?: () => Promise<boolean | null>;
}): DeviceGatewayOnlyModeSource {
  let generation = 0;
  let cached: Promise<GatewayRequirement> | undefined;
  options.onDeviceChange(() => {
    generation += 1;
    cached = undefined;
  });
  async function load(): Promise<{
    value: GatewayRequirement;
    cache: boolean;
  }> {
    let read: DeviceReadWithFallback<
      DeviceGatewayCustodyRead,
      GatewayRequirement
    >;
    try {
      read = await readDeviceWithLegacyFallback(
        options.readDevice,
        options.readFile,
      );
    } catch {
      return { value: true, cache: false };
    }
    if (read.source === 'file')
      return {
        value: read.file ?? false,
        cache: read.settled && read.file !== 'unread',
      };
    const { held } = read;
    if ('gateway' in held) {
      if (held.gateway === null && options.importedConfigVerdict) {
        let verdict: boolean | null;
        try {
          verdict = await options.importedConfigVerdict();
        } catch {
          return { value: true, cache: false };
        }
        if (verdict !== null) return { value: verdict, cache: true };
      }
      return {
        value:
          held.gateway?.enabled === true &&
          held.gateway.onlyThisGateway === true,
        cache: true,
      };
    }
    return { value: true, cache: false };
  }
  function readRequirement(): Promise<GatewayRequirement> {
    if (cached) return cached;
    const at = generation;
    const loading: Promise<GatewayRequirement> = load().then(
      ({ value, cache }) => {
        if ((!cache || generation !== at) && cached === loading)
          cached = undefined;
        return value;
      },
    );
    cached = loading;
    return loading;
  }
  return {
    generation: () => generation,
    readRequirement,
    async read(): Promise<boolean> {
      return (await readRequirement()) !== false;
    },
  };
}

async function resolveEffectiveOwner(
  deps: DaemonConnectorReadDecisionDeps,
  request: {
    readonly workspaceId?: string;
    readonly workOwner?: WorkOwner | null;
  },
): Promise<WorkOwner | null> {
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
  if (primary !== 'missing') return primary;
  const lastGood = fileRevision(join(root, 'preferences.last-good.json'));
  return lastGood === 'missing' ? 'absent' : 'last-good/' + lastGood;
}

export function nativeRouteRevision({
  dataRoot,
  secureDataRoot,
}: Pick<
  DaemonConnectorReadDecisionDeps,
  'dataRoot' | 'secureDataRoot'
>): string {
  return [
    preferenceRevision(dataRoot),
    fileRevision(join(dataRoot, MODEL_GATEWAY_MARKER_FILE)),
    secureDataRoot &&
      fileRevision(join(secureDataRoot, LOCAL_MODEL_GATEWAY_FILE)),
  ].join('|');
}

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

export class ConnectorReadUncheckedError extends HelperConnectorReadRouteError {}
export class ConnectorReadStaleError extends ConnectorReadUncheckedError {}
export class NativePreferencesCorruptError extends HelperConnectorReadRouteError {}
export const PREFERENCES_REPAIR = 'The preferences.json file needs repair.';
export class NativePreferencesNewerError extends HelperConnectorReadRouteError {}
export const PREFERENCES_NEWER =
  'These preferences were saved by a newer version.';
const NEWEST_PREFERENCES_VERSION = Math.max(
  ...PREFERENCES_ENVELOPE_READ_VERSIONS,
);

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

function staleRoute(live: boolean): HelperConnectorReadRouteError {
  return live
    ? new ConnectorReadStaleError()
    : new HelperConnectorReadRouteError();
}

export async function verifyNativePreferences(
  deps: Pick<DaemonConnectorReadDecisionDeps, 'dataRoot' | 'readPreferences'>,
  live: boolean,
): Promise<string> {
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
  let deviceGeneration: number | undefined;
  if (usesDeviceGateway) {
    const source = deps.deviceGatewayOnlyMode;
    if (source) {
      deviceGeneration = source.generation();
      if (await source.read()) throw new HelperConnectorReadRouteError();
    } else {
      if (deps.secureDataRoot)
        watch(join(deps.secureDataRoot, LOCAL_MODEL_GATEWAY_FILE));
      if (await readLocalDeviceGatewayOnlyMode(deps.secureDataRoot)) {
        throw new HelperConnectorReadRouteError();
      }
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
  const preferencesChanged = (): boolean => {
    try {
      return preferenceRevision(deps.dataRoot) !== preferencesRevision;
    } catch {
      throw uncheckedRoute(live);
    }
  };
  if (preferencesChanged())
    preferencesRevision = await verifyNativePreferences(deps, live);

  if (recheckOwner) await recheckOwner();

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
    if (
      deps.cloudAccount() !== authority ||
      !connectorReadAdmissionCurrent(deps.dataRoot, custody) ||
      store.invalidated
    )
      throw staleRoute(live);
    if (
      preferencesChanged() ||
      (deviceGeneration !== undefined &&
        deps.deviceGatewayOnlyMode?.generation() !== deviceGeneration)
    )
      throw uncheckedRoute(live);
  };
}

export interface DaemonConnectorReadPorts {
  readonly policy: HelperPolicyPreflight;
  readonly routes: HelperRouteHost;
  readonly revalidateBeforeDispatch: ConnectorReadDispatchGuard;
}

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
        if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
          return false;
        }
        return true;
      }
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
          if (effectiveOwner?.kind === 'organization') return true;
          if (scope === 'owner' && effectiveOwner?.kind === 'personal') {
            return false;
          }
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
