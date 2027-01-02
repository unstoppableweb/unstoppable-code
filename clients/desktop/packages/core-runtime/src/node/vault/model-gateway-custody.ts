import { createHash, randomUUID } from 'node:crypto';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { CloudAccountAuthority } from '../cloud-account/authority';
import type { CloudAccountRecord } from '../cloud-account/record';
import type { IntegrationCredentialFamily } from './credential-module';
import type { ModelGatewayCustodyFamily } from './model-gateway-family';
import { vaultFamilyExecutionReadServed } from './execution-read-module';
import { MODEL_GATEWAY_CUSTODY_PURPOSE } from './families';
import type {
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import type { GitHubCredentialResolution } from '../git/github-credential-lease';
import {
  applyLocalModelGatewayAdoptionClear,
  applyLocalModelGatewayClear,
  applyLocalModelGatewayRejection,
  applyLocalModelGatewaySave,
  applyLocalModelGatewayUpdate,
  decodeLocalModelGatewaySeed,
  emptyLocalModelGatewayDocument,
  encodeLocalModelGatewayDocument,
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  LocalModelGatewayError,
  localModelGatewayBinding,
  localModelGatewayBindingHolds,
  localModelGatewayCredentialFor,
  localModelGatewayHosts,
  localModelGatewayKind,
  localModelGatewayRevision,
  modelGatewayLeaseAdmits,
  parseLocalModelGatewayDocument,
  projectLocalModelGatewayConfig,
  type LocalModelGatewayBinding,
  type LocalModelGatewayDocument,
  type LocalModelGatewayErrorCode,
} from './local-model-gateway-document';
import {
  accountModelGatewayBaseUrls,
  accountUsesDeviceModelGateway,
  applyModelGatewayAdopt,
  applyModelGatewayClaimLegacy,
  applyModelGatewayClear,
  applyModelGatewayClearForEndpoint,
  applyModelGatewayClearForRemovedGateway,
  applyModelGatewayRejection,
  applyModelGatewaySave,
  configuredModelGatewayBaseUrl,
  configuredModelGatewayKind,
  emptyModelGatewayDocument,
  heldModelGatewayKey,
  encodeModelGatewayDocument,
  listModelGatewayIds,
  ModelGatewayEndpointError,
  modelGatewayLeaseSelection,
  modelGatewayOwnerFields,
  modelGatewayRecordGatewayId,
  parseModelGatewayDocument,
  pickModelGatewayRecord,
  resolveModelGatewayCredentialOwner,
  type ModelGatewayClaimDefault,
  type ModelGatewayDocument,
  type ModelGatewayOwnerFields,
  type ModelGatewayRejectionIdentity,
} from './model-gateway-document';

export type ModelGatewayCustodyFailure =
  | { readonly kind: 'notServed' }
  | { readonly kind: 'accountChanged' }
  | { readonly kind: 'storageUnavailable' }
  | { readonly kind: 'writeFailed' }
  | { readonly kind: 'outcomeUnknown' }
  | { readonly kind: 'cancelled' }
  | {
      readonly kind: 'notSeeded';
      readonly slot?: ModelGatewayCustodyChange['family'];
    };

export interface ModelGatewayMutationFence {
  readonly signal?: AbortSignal;
  readonly markDispatched?: () => void;
}

const NOT_SERVED = Object.freeze({ kind: 'notServed' } as const);
const ACCOUNT_CHANGED = Object.freeze({ kind: 'accountChanged' } as const);
const STORAGE_UNAVAILABLE = Object.freeze({
  kind: 'storageUnavailable',
} as const);
const WRITE_FAILED = Object.freeze({ kind: 'writeFailed' } as const);
const OUTCOME_UNKNOWN = Object.freeze({ kind: 'outcomeUnknown' } as const);
const CANCELLED = Object.freeze({ kind: 'cancelled' } as const);

export interface ModelGatewayCustodyOptions {
  readonly account: ModelGatewayCustodyFamily;
  readonly device: ModelGatewayCustodyFamily;
  readonly cloudAccount: Pick<CloudAccountAuthority, 'read'>;
  readonly now?: () => Date;
  readonly mintDeviceOrganizationId?: () => string;
}

export interface ModelGatewayCustodyChange {
  readonly family: 'model-gateway' | 'local-model-gateway';
}

export interface ModelGatewayAuthorization {
  readonly accountId: string;
  readonly slotKey: string;
  readonly gatewayId: string | null;
  readonly device?: LocalModelGatewayBinding;
}

export interface ModelGatewaySaveInput extends ModelGatewayMutationFence {
  readonly expectedAccountId?: string | null;
  readonly organizationId: string;
  readonly gatewayId?: string;
  readonly baseUrlAtSave: string;
  readonly apiKey: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  readonly authorized?: ModelGatewayAuthorization;
}

export interface ModelGatewayCredentialStatus {
  readonly hasKey: boolean;
  readonly maskedSuffix: string | null;
  readonly baseUrlAtSave: string;
  readonly updatedAt?: string;
  readonly lastValidatedAt?: string;
  readonly validated?: boolean;
  readonly lastError?: string;
  readonly keyForOtherUrl: boolean;
  readonly connectionFingerprint?: string;
}

export interface ModelGatewayEgressAllowance {
  readonly deviceHosts: readonly string[] | ModelGatewayCustodyFailure;
  readonly accountBaseUrls: readonly string[];
}

export type ModelGatewayProbeKey =
  | {
      readonly kind: 'key';
      readonly apiKey: string;
      readonly gatewayKind?: AiGatewayKind;
      readonly egress: ModelGatewayEgressAllowance;
    }
  | { readonly kind: 'noKey' }
  | { readonly kind: 'outsideAccountPolicy' };

export type ModelGatewayLease =
  | {
      readonly kind: 'available';
      readonly value: string;
      readonly credentialVersion: string;
      readonly rejection: ModelGatewayRejectionIdentity;
    }
  | { readonly kind: 'missing' };

export interface ModelGatewayDeviceSnapshot {
  readonly organizationId: string;
  readonly gateway: PersonalAiGatewayConfig | null;
  readonly gatewayKind: AiGatewayKind | null;
  readonly revision: string;
  readonly endpointHosts: readonly string[];
}

export interface ModelGatewayCustody {
  readonly served: boolean;
  authorize(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly baseUrl: string;
    readonly gatewayId?: string;
    readonly forSave?: boolean;
  }): Promise<
    | ({
        readonly kind: 'authorized';
        readonly baseUrl?: string;
        readonly endpoint?: string;
        readonly gatewayKind?: AiGatewayKind;
        readonly egress: ModelGatewayEgressAllowance;
      } & ModelGatewayAuthorization)
    | { readonly kind: 'outsideAccountPolicy' }
    | ModelGatewayCustodyFailure
  >;
  save(
    input: ModelGatewaySaveInput,
  ): Promise<
    | { readonly kind: 'saved' | 'cleared' }
    | { readonly kind: 'outsideAccountPolicy' }
    | { readonly kind: 'invalidEndpoint' }
    | ModelGatewayCustodyFailure
  >;
  clear(
    input: {
      readonly expectedAccountId?: string | null;
      readonly organizationId: string;
      readonly gatewayId?: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'cleared' | 'nothing-to-clear' | 'unauthorized' }
    | ModelGatewayCustodyFailure
  >;
  clearForEndpoint(
    input: {
      readonly accountId: string;
      readonly organizationId: string;
      readonly baseUrlFingerprint: string;
      readonly gatewayId?: string;
      readonly wasDefault?: boolean;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly deleted: boolean }
    | ModelGatewayCustodyFailure
  >;
  clearForRemovedGateway(
    input: {
      readonly accountId: string;
      readonly organizationId: string;
      readonly gatewayId: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly deleted: boolean }
    | ModelGatewayCustodyFailure
  >;
  listGatewayIds(input: {
    readonly accountId: string;
    readonly organizationId: string;
  }): Promise<
    | { readonly kind: 'ok'; readonly gatewayIds: readonly string[] }
    | ModelGatewayCustodyFailure
  >;
  claimLegacy(
    input: {
      readonly expectedAccountId?: string | null;
      readonly defaults?: readonly ModelGatewayClaimDefault[];
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly changed: boolean }
    | ModelGatewayCustodyFailure
  >;
  adoptDevice(
    input: {
      readonly expectedAccountId?: string | null;
      readonly accountId: string;
      readonly organizationId: string;
      readonly baseUrl: string;
      readonly deviceRevision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | {
        readonly kind: 'ok';
        readonly key: 'adopted' | 'exists' | 'no-key' | 'unauthorized';
        readonly deviceCleared: boolean;
      }
    | ModelGatewayCustodyFailure
  >;
  status(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl?: string;
  }): Promise<
    | ({ readonly kind: 'ok' } & ModelGatewayCredentialStatus)
    | { readonly kind: 'invalidEndpoint' }
    | ModelGatewayCustodyFailure
  >;
  lease(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl: string;
  }): Promise<ModelGatewayLease | ModelGatewayCustodyFailure>;
  reject(
    input: {
      readonly rejection: ModelGatewayRejectionIdentity;
      readonly status: number;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'recorded' | 'ignored' | 'stale' }
    | ModelGatewayCustodyFailure
  >;
  probeKey(input: {
    readonly expectedAccountId?: string | null;
    readonly organizationId: string;
    readonly gatewayId?: string;
    readonly baseUrl: string;
    readonly apiKey?: string;
    readonly authorizedCandidate?: boolean;
  }): Promise<ModelGatewayProbeKey | ModelGatewayCustodyFailure>;
  readDevice(input?: { readonly accountId?: string }): Promise<
    | ({
        readonly kind: 'ok';
        readonly keptAccountRevision?: string | null;
      } & ModelGatewayDeviceSnapshot)
    | ModelGatewayCustodyFailure
  >;
  updateDevice(
    patch: unknown,
    fence?: ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly gateway: PersonalAiGatewayConfig }
    | { readonly kind: LocalModelGatewayErrorCode }
    | ModelGatewayCustodyFailure
  >;
  clearDevice(
    input: {
      readonly expectedRevision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly cleared: boolean }
    | ModelGatewayCustodyFailure
  >;
  recordConflictNotice(
    input: {
      readonly accountId: string;
      readonly revision: string;
    } & ModelGatewayMutationFence,
  ): Promise<
    | { readonly kind: 'ok'; readonly recorded: boolean }
    | ModelGatewayCustodyFailure
  >;
  readKeptAccountChoice(input: {
    readonly accountId: string;
  }): Promise<
    | { readonly kind: 'ok'; readonly revision: string | null }
    | ModelGatewayCustodyFailure
  >;
  recordKeptAccountChoice(
    input: {
      readonly accountId: string;
      readonly revision: string;
    } & ModelGatewayMutationFence,
  ): Promise<{ readonly kind: 'ok' } | ModelGatewayCustodyFailure>;
  onChange(listener: (change: ModelGatewayCustodyChange) => void): () => void;
  seedFamilies(): readonly IntegrationCredentialFamily[];
}

type Owner =
  | {
      readonly kind: 'ok';
      readonly record: CloudAccountRecord | null;
      readonly fields: ModelGatewayOwnerFields | null;
      readonly policyUnavailable?: true;
    }
  | ModelGatewayCustodyFailure;

type Read<T> =
  | { readonly kind: 'ok'; readonly document: T }
  | ModelGatewayCustodyFailure;

type Target = 'account' | 'device' | 'refused';

interface Writes {
  account(
    document: ModelGatewayDocument,
  ): Promise<ModelGatewayCustodyFailure | null>;
  device(
    document: LocalModelGatewayDocument,
  ): Promise<ModelGatewayCustodyFailure | null>;
}

interface View {
  readonly kind: 'ok';
  readonly owner: Extract<Owner, { readonly kind: 'ok' }>;
  readonly devices: Read<LocalModelGatewayDocument>;
  readonly accounts: Read<ModelGatewayDocument>;
}

const DEVICE_ONLY = Object.freeze({ device: true, account: false });
const ACCOUNT_ONLY = Object.freeze({ device: false, account: true });
const BOTH = Object.freeze({ device: true, account: true });

const accountIdOf = (
  owner: Extract<Owner, { readonly kind: 'ok' }>,
): string | null => owner.record?.accountId ?? null;

const DENIED: GitHubCredentialMutation & GitHubCredentialResolution =
  Object.freeze({ kind: 'blocked', reason: 'denied' });

function withCanonicalGatewayId<
  T extends { readonly gatewayId?: string | null },
>(input: T): T {
  const { gatewayId } = input;
  if (typeof gatewayId !== 'string') return input;
  const canonical = normalizeUuid(gatewayId);
  return canonical === null || canonical === gatewayId
    ? input
    : { ...input, gatewayId: canonical };
}

function namesOrganization(
  owner: ModelGatewayOwnerFields | null,
  organizationId: string,
): boolean {
  const id = normalizeUuid(organizationId);
  if (id === null) return true;
  if (owner === null) return false;
  return (
    normalizeUuid(owner.personalOrganizationId) === id ||
    owner.organizations.some(
      (organization) => normalizeUuid(organization.id) === id,
    ) ||
    owner.enforcedSettings.some(
      (settings) => normalizeUuid(settings.organizationId) === id,
    )
  );
}

function deviceGatewayKind(
  document: LocalModelGatewayDocument,
  endpoint: string | null,
): AiGatewayKind | undefined {
  const { config } = document;
  return config?.enabled &&
    config.kind &&
    config.baseUrl !== null &&
    config.baseUrl === endpoint
    ? config.kind
    : undefined;
}

function savedForEndpoint(
  record: { readonly baseUrlAtSave: string },
  url: string | null,
): boolean {
  const endpoint = normalizeModelGatewayBaseUrl(url);
  return (
    endpoint !== null &&
    normalizeModelGatewayBaseUrl(record.baseUrlAtSave) === endpoint
  );
}

function connectionFingerprint(
  record:
    | {
        readonly apiKey: string;
        readonly baseUrlAtSave: string;
        readonly validated?: boolean;
        readonly lastError?: string;
      }
    | undefined,
): string | undefined {
  if (!record || record.validated === false || record.lastError) return;
  if (!record.apiKey) return;
  return createHash('sha256')
    .update(JSON.stringify([record.baseUrlAtSave, record.apiKey]))
    .digest('hex');
}

function maskedSuffix(apiKey: string): string | null {
  const key = apiKey.trim();
  if (!key) return null;
  const prefix = /^[a-z]{2,4}-/i.exec(key)?.[0] ?? '';
  const rest = key.length - prefix.length;
  if (rest >= 8) return `${prefix}…${key.slice(-4)}`;
  return rest >= 4 ? `${prefix}…` : '…';
}

export function createModelGatewayCustody(
  options: ModelGatewayCustodyOptions,
): ModelGatewayCustody {
  const { account, device, cloudAccount } = options;
  if (
    account.row.family !== 'model-gateway' ||
    device.row.family !== 'local-model-gateway'
  )
    throw new TypeError('The gateway custody composes its own two families.');
  const now = options.now ?? ((): Date => new Date());
  const mint = options.mintDeviceOrganizationId ?? randomUUID;
  const served =
    account.row.state === 'active' && device.row.state === 'active';
  const listeners = new Set<(change: ModelGatewayCustodyChange) => void>();
  let pendingDeviceOrganizationId: string | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  function serial<T>(run: () => Promise<T>): Promise<T> {
    const operation = tail.then(run);
    tail = operation.catch(() => undefined);
    return operation;
  }
  function operation<T>(
    run: () => Promise<T | ModelGatewayCustodyFailure>,
  ): Promise<T | ModelGatewayCustodyFailure> {
    if (!served) return Promise.resolve(NOT_SERVED);
    return serial(run).catch(() => STORAGE_UNAVAILABLE);
  }
  function emit(family: ModelGatewayCustodyChange['family']): void {
    for (const listener of listeners)
      try {
        listener({ family });
      } catch {}
  }

  async function seedFailure(
    family: ModelGatewayCustodyFamily,
  ): Promise<ModelGatewayCustodyFailure | null> {
    try {
      return (await family.awaitsSeed())
        ? {
            kind: 'notSeeded',
            slot: family === account ? 'model-gateway' : 'local-model-gateway',
          }
        : null;
    } catch {
      return STORAGE_UNAVAILABLE;
    }
  }
  async function readText(
    family: ModelGatewayCustodyFamily,
  ): Promise<
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'none' }
    | ModelGatewayCustodyFailure
  > {
    const unseeded = await seedFailure(family);
    if (unseeded) return unseeded;
    const resolved = await family.authority.resolve(
      MODEL_GATEWAY_CUSTODY_PURPOSE,
    );
    if (resolved.kind === 'absent') return { kind: 'none' };
    if (resolved.kind === 'blocked') return STORAGE_UNAVAILABLE;
    try {
      return {
        kind: 'text',
        text: Buffer.from(resolved.material).toString('utf8'),
      };
    } finally {
      resolved.material.fill(0);
    }
  }
  async function readAccountDocument(): Promise<Read<ModelGatewayDocument>> {
    const read = await readText(account);
    if (read.kind === 'none')
      return { kind: 'ok', document: emptyModelGatewayDocument() };
    if (read.kind !== 'text') return read;
    const document = parseModelGatewayDocument(read.text);
    return document ? { kind: 'ok', document } : STORAGE_UNAVAILABLE;
  }
  async function readDeviceDocument(): Promise<
    Read<LocalModelGatewayDocument>
  > {
    const read = await readText(device);
    if (read.kind === 'none') {
      pendingDeviceOrganizationId ??= mint();
      return {
        kind: 'ok',
        document: emptyLocalModelGatewayDocument(pendingDeviceOrganizationId),
      };
    }
    if (read.kind !== 'text') return read;
    const document = parseLocalModelGatewayDocument(read.text);
    return document ? { kind: 'ok', document } : STORAGE_UNAVAILABLE;
  }
  async function write(
    family: ModelGatewayCustodyFamily,
    text: string,
    admit: () => boolean,
  ): Promise<ModelGatewayCustodyFailure | null> {
    const material = Buffer.from(text, 'utf8');
    try {
      if (material.length > family.row.maxBytes) return WRITE_FAILED;
      if (!admit()) return CANCELLED;
      const put = await family.put.put(material);
      if (put.kind === 'unavailable') return STORAGE_UNAVAILABLE;
      if (put.kind !== 'committed' && put.kind !== 'outcomeUnknown')
        return WRITE_FAILED;
      emit(
        family.row.family === 'model-gateway'
          ? 'model-gateway'
          : 'local-model-gateway',
      );
      return put.kind === 'outcomeUnknown' ? OUTCOME_UNKNOWN : null;
    } finally {
      material.fill(0);
    }
  }
  function mutation<T>(
    fence: ModelGatewayMutationFence | undefined,
    run: (writes: Writes) => Promise<T | ModelGatewayCustodyFailure>,
  ): Promise<T | ModelGatewayCustodyFailure> {
    return operation(() => {
      if (fence?.signal?.aborted) return Promise.resolve(CANCELLED);
      let dispatched = false;
      const admit = (): boolean => {
        if (dispatched) return true;
        if (fence?.signal?.aborted) return false;
        dispatched = true;
        fence?.markDispatched?.();
        return true;
      };
      return run({
        account: (document) =>
          write(account, encodeModelGatewayDocument(document), admit),
        device: (document) =>
          write(device, encodeLocalModelGatewayDocument(document), admit),
      });
    });
  }

  async function readOwner(
    expectedAccountId: string | null | undefined,
  ): Promise<Owner> {
    const read = await cloudAccount.read();
    if (read.kind === 'unavailable') return STORAGE_UNAVAILABLE;
    const record = read.kind === 'ok' ? read.record : null;
    if (
      expectedAccountId !== undefined &&
      expectedAccountId !== (record?.accountId ?? null)
    )
      return ACCOUNT_CHANGED;
    return {
      kind: 'ok',
      record,
      fields: record ? modelGatewayOwnerFields(record) : null,
      ...((read.kind !== 'ok' || read.policyUnavailable) && {
        policyUnavailable: true as const,
      }),
    };
  }
  async function view(
    expectedAccountId: string | null | undefined,
    needs: { readonly device: boolean; readonly account: boolean },
  ): Promise<View | ModelGatewayCustodyFailure> {
    const devices = needs.device
      ? await readDeviceDocument()
      : STORAGE_UNAVAILABLE;
    const accounts = needs.account
      ? await readAccountDocument()
      : STORAGE_UNAVAILABLE;
    const owner = await readOwner(expectedAccountId);
    if (owner.kind !== 'ok') return owner;
    return { kind: 'ok', owner, devices, accounts };
  }
  function egressOf(
    owner: Extract<Owner, { readonly kind: 'ok' }>,
    devices: Read<LocalModelGatewayDocument>,
  ): ModelGatewayEgressAllowance {
    return {
      deviceHosts:
        devices.kind === 'ok'
          ? localModelGatewayHosts(devices.document)
          : devices,
      accountBaseUrls: accountModelGatewayBaseUrls(owner.fields),
    };
  }
  function targetOf(
    organizationId: string,
    owner: ModelGatewayOwnerFields | null,
    devices: Read<LocalModelGatewayDocument>,
  ): Target | ModelGatewayCustodyFailure {
    if (devices.kind !== 'ok')
      return (owner && !accountUsesDeviceModelGateway(owner)) ||
        namesOrganization(owner, organizationId)
        ? 'account'
        : devices;
    const normalized = normalizeUuid(organizationId);
    if (normalized === null || normalized !== devices.document.organizationId)
      return 'account';
    return accountUsesDeviceModelGateway(owner) ? 'device' : 'refused';
  }

  function loadAccountKey(
    documents: ModelGatewayDocument,
    owner: ModelGatewayOwnerFields | null,
    organizationId: string,
    expectedBaseUrl: string | undefined,
    gatewayId: string | undefined,
  ): {
    readonly key: string;
    readonly record: ModelGatewayDocument['records'][string];
  } | null {
    const slot = resolveModelGatewayCredentialOwner(
      owner,
      organizationId,
      expectedBaseUrl,
      gatewayId,
    );
    if (!slot) return null;
    const endpoint = normalizeModelGatewayBaseUrl(
      expectedBaseUrl ??
        configuredModelGatewayBaseUrl(owner, organizationId, gatewayId),
    );
    return (
      pickModelGatewayRecord(documents, organizationId, slot, endpoint) ?? null
    );
  }

  function seedAuthority(
    family: ModelGatewayCustodyFamily,
    decode: (text: string) => string | null,
  ): VaultFamilyAuthority {
    return {
      resolve: () => Promise.resolve(DENIED),
      set: () => Promise.resolve(DENIED),
      clear: () => Promise.resolve(DENIED),
      importIfAbsent: (input) => {
        const material = Uint8Array.from(input.material);
        const seed = {
          source: { ...input.source },
          legacyGeneration: input.legacyGeneration,
          material,
        };
        return serial(async (): Promise<GitHubCredentialMutation> => {
          const decoded = decode(Buffer.from(material).toString('utf8'));
          if (decoded === null) return DENIED;
          const imported = Buffer.from(decoded, 'utf8');
          let mutation: GitHubCredentialMutation;
          try {
            mutation = await family.authority.importIfAbsent({
              ...seed,
              material: imported,
            });
          } finally {
            imported.fill(0);
          }
          if (
            mutation.kind === 'committed' ||
            (mutation.kind === 'blocked' && mutation.reason === 'unconfirmed')
          )
            emit(
              family.row.family === 'model-gateway'
                ? 'model-gateway'
                : 'local-model-gateway',
            );
          return mutation;
        })
          .catch((): GitHubCredentialMutation => ({
            kind: 'blocked',
            reason: 'unavailable',
          }))
          .finally(() => material.fill(0));
      },
    };
  }

  const custody: ModelGatewayCustody = {
    served,
    authorize: (input) =>
      operation(async () => {
        const accountSeed =
          input.forSave === true ? await seedFailure(account) : null;
        const seen = await view(input.expectedAccountId, DEVICE_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        const normalized =
          normalizeModelGatewayBaseUrl(input.baseUrl) ?? input.baseUrl;
        const egress = egressOf(owner, devices);
        if (target === 'device') {
          const document = devices.kind === 'ok' ? devices.document : null;
          const endpoint = document
            ? normalizeModelGatewayBaseUrl(input.baseUrl)
            : null;
          const gatewayKind = document
            ? deviceGatewayKind(document, endpoint)
            : undefined;
          return {
            kind: 'authorized',
            baseUrl: normalized,
            ...(document &&
              endpoint !== null && {
                endpoint,
                device: localModelGatewayBinding(document, endpoint),
              }),
            accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
            slotKey: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
            gatewayId: null,
            ...(gatewayKind && { gatewayKind }),
            egress,
          };
        }
        const slot =
          target === 'account'
            ? resolveModelGatewayCredentialOwner(
                owner.fields,
                input.organizationId,
                normalized,
                input.gatewayId,
              )
            : null;
        if (!slot) return { kind: 'outsideAccountPolicy' };
        if (accountSeed) return accountSeed;
        const gatewayKind = configuredModelGatewayKind(
          owner.fields,
          input.organizationId,
          normalized,
          input.gatewayId,
        );
        return {
          kind: 'authorized',
          baseUrl: normalized,
          accountId: slot.accountId,
          slotKey: slot.key,
          gatewayId: slot.gatewayId ?? null,
          ...(gatewayKind && { gatewayKind }),
          egress,
        };
      }),

    save: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        const { authorized } = input;
        const target =
          authorized && authorized.accountId !== LOCAL_MODEL_GATEWAY_ACCOUNT_ID
            ? 'account'
            : targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        if (target === 'refused')
          return authorized
            ? ACCOUNT_CHANGED
            : { kind: 'outsideAccountPolicy' };
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          const binding = authorized?.device;
          if (
            binding &&
            input.apiKey.trim() &&
            !localModelGatewayBindingHolds(
              devices.document,
              binding,
              input.baseUrlAtSave,
            )
          )
            return ACCOUNT_CHANGED;
          let outcome: 'saved' | 'cleared';
          try {
            outcome = applyLocalModelGatewaySave(
              devices.document,
              input,
              now(),
            );
          } catch {
            return { kind: 'invalidEndpoint' };
          }
          return (
            (await writes.device(devices.document)) ?? {
              kind: outcome,
            }
          );
        }
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
          input.baseUrlAtSave,
          input.gatewayId,
        );
        if (authorized) {
          if (
            !slot ||
            slot.accountId !== authorized.accountId ||
            slot.key !== authorized.slotKey ||
            (slot.gatewayId ?? null) !== authorized.gatewayId
          )
            return ACCOUNT_CHANGED;
        } else if (!slot) return { kind: 'outsideAccountPolicy' };
        if (accounts.kind !== 'ok') return accounts;
        let outcome: 'saved' | 'cleared';
        try {
          outcome = applyModelGatewaySave(
            accounts.document,
            slot,
            input,
            now(),
          );
        } catch (error) {
          if (error instanceof ModelGatewayEndpointError)
            return { kind: 'invalidEndpoint' };
          throw error;
        }
        return (
          (await writes.account(accounts.document)) ?? {
            kind: outcome,
          }
        );
      }),

    clear: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        if (target === 'refused') return { kind: 'unauthorized' };
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          if (Object.keys(devices.document.credentials).length === 0)
            return { kind: 'nothing-to-clear' };
          devices.document.credentials = {};
          return (await writes.device(devices.document)) ?? { kind: 'cleared' };
        }
        const slot = resolveModelGatewayCredentialOwner(
          owner.fields,
          input.organizationId,
        );
        if (!slot) return { kind: 'unauthorized' };
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClear(
            accounts.document,
            slot,
            input.organizationId,
            input.gatewayId,
          )
        )
          return { kind: 'nothing-to-clear' };
        return (await writes.account(accounts.document)) ?? { kind: 'cleared' };
      }),

    clearForEndpoint: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(undefined, ACCOUNT_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClearForEndpoint(
            accounts.document,
            owner.fields,
            input,
          )
        )
          return { kind: 'ok', deleted: false };
        return (
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            deleted: true,
          }
        );
      }),

    clearForRemovedGateway: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(undefined, ACCOUNT_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClearForRemovedGateway(
            accounts.document,
            owner.fields,
            input,
          )
        )
          return { kind: 'ok', deleted: false };
        return (
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            deleted: true,
          }
        );
      }),

    listGatewayIds: (input) =>
      operation(async () => {
        const documents = await readAccountDocument();
        if (documents.kind !== 'ok') return documents;
        return {
          kind: 'ok',
          gatewayIds: listModelGatewayIds(
            documents.document,
            input.accountId,
            input.organizationId,
          ),
        };
      }),

    claimLegacy: (input) =>
      mutation(input, async (writes) => {
        const seen = await view(input.expectedAccountId, ACCOUNT_ONLY);
        if (seen.kind !== 'ok') return seen;
        const { owner, accounts } = seen;
        if (accounts.kind !== 'ok') return accounts;
        if (
          !applyModelGatewayClaimLegacy(
            accounts.document,
            owner.fields,
            input.defaults,
          )
        )
          return { kind: 'ok', changed: false };
        return (
          (await writes.account(accounts.document)) ?? {
            kind: 'ok',
            changed: true,
          }
        );
      }),

    adoptDevice: (input) =>
      mutation(input, async (writes) => {
        const adopting = (owner: Extract<Owner, { kind: 'ok' }>): boolean => {
          const personal = normalizeUuid(owner.fields?.personalOrganizationId);
          return (
            accountIdOf(owner) === input.accountId &&
            personal !== null &&
            personal === normalizeUuid(input.organizationId)
          );
        };
        const unauthorized = {
          kind: 'ok',
          key: 'unauthorized',
          deviceCleared: false,
        } as const;
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        if (!adopting(owner)) return unauthorized;
        if (devices.kind !== 'ok') return devices;
        const baseUrl = normalizeModelGatewayBaseUrl(input.baseUrl);
        if (baseUrl === null)
          return { kind: 'ok', key: 'no-key', deviceCleared: false };
        const endpoint = baseUrl;
        const local = localModelGatewayCredentialFor(
          devices.document,
          endpoint,
        )?.record;
        let key: 'adopted' | 'exists' | 'no-key' = 'no-key';
        if (local) {
          const slot = resolveModelGatewayCredentialOwner(
            owner.fields,
            input.organizationId,
            baseUrl,
          );
          if (!slot || slot.accountId !== input.accountId) return unauthorized;
          if (accounts.kind !== 'ok') return accounts;
          const adoption = applyModelGatewayAdopt(
            accounts.document,
            slot,
            { organizationId: input.organizationId, baseUrl, local },
            now(),
          );
          key = adoption === 'copied' ? 'exists' : adoption;
          if (key === 'adopted') {
            const failed = await writes.account(accounts.document);
            if (failed) return failed;
            const again = await readOwner(input.expectedAccountId);
            const current =
              again.kind === 'ok' && adopting(again)
                ? resolveModelGatewayCredentialOwner(
                    again.fields,
                    input.organizationId,
                    baseUrl,
                  )
                : null;
            const held =
              current?.accountId === input.accountId
                ? heldModelGatewayKey(
                    accounts.document,
                    current,
                    input.organizationId,
                    baseUrl,
                  )
                : undefined;
            if (!held || held.record.apiKey !== local.apiKey)
              return { kind: 'ok', key, deviceCleared: false };
          }
        }
        if (
          endpoint !== devices.document.config?.baseUrl ||
          localModelGatewayCredentialFor(devices.document, endpoint)?.record !==
            local ||
          !(local
            ? applyLocalModelGatewayAdoptionClear(
                devices.document,
                input.deviceRevision,
                local,
              )
            : applyLocalModelGatewayClear(
                devices.document,
                input.deviceRevision,
              ))
        )
          return { kind: 'ok', key, deviceCleared: false };
        const failed = await writes.device(devices.document);
        if (!failed) return { kind: 'ok', key, deviceCleared: true };
        if (key === 'adopted' && failed.kind !== 'outcomeUnknown')
          return { kind: 'ok', key, deviceCleared: false };
        return failed;
      }),

    status: (input) =>
      operation(async () => {
        if (
          input.baseUrl !== undefined &&
          normalizeModelGatewayBaseUrl(input.baseUrl) === null
        )
          return { kind: 'invalidEndpoint' };
        const seen = await view(input.expectedAccountId, BOTH);
        if (seen.kind !== 'ok') return seen;
        const { owner, devices, accounts } = seen;
        const target = targetOf(input.organizationId, owner.fields, devices);
        if (typeof target !== 'string') return target;
        let record:
          | {
              readonly apiKey: string;
              readonly baseUrlAtSave: string;
              readonly updatedAt: string;
              readonly lastValidatedAt?: string;
              readonly validated?: boolean;
              readonly lastError?: string;
            }
          | undefined;
        let anyKey = false;
        if (target === 'device') {
          if (devices.kind !== 'ok') return devices;
          record = localModelGatewayCredentialFor(
            devices.document,
            input.baseUrl === undefined
              ? undefined
              : normalizeModelGatewayBaseUrl(input.baseUrl),
          )?.record;
          anyKey = Boolean(
            localModelGatewayCredentialFor(
              devices.document,
            )?.record.apiKey.trim(),
          );
        } else if (target === 'account') {
          if (accounts.kind !== 'ok') return accounts;
          record = loadAccountKey(
            accounts.document,
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          )?.record;
          const slot = resolveModelGatewayCredentialOwner(
            owner.fields,
            input.organizationId,
            undefined,
            input.gatewayId,
          );
          anyKey = Boolean(
            slot &&
            pickModelGatewayRecord(
              accounts.document,
              input.organizationId,
              slot,
              null,
            )?.record.apiKey.trim(),
          );
        }
        const apiKey = record?.apiKey ?? '';
        const fingerprint = connectionFingerprint(record);
        return {
          kind: 'ok',
          ...(fingerprint === undefined
            ? {}
            : { connectionFingerprint: fingerprint }),
          hasKey: apiKey.trim() !== '',
          maskedSuffix: maskedSuffix(apiKey),
          baseUrlAtSave: record?.baseUrlAtSave ?? '',
          ...(record?.updatedAt === undefined
            ? {}
            : { updatedAt: record.updatedAt }),
          ...(record?.lastValidatedAt === undefined
            ? {}
            : { lastValidatedAt: record.lastValidatedAt }),
          ...(record?.validated === undefined
            ? {}
            : { validated: record.validated }),
          ...(record?.lastError === undefined
            ? {}
            : { lastError: record.lastError }),
          keyForOtherUrl: !apiKey.trim() && anyKey,
        };
      }),

    lease: (input) =>
      operation(
        async (): Promise<ModelGatewayLease | ModelGatewayCustodyFailure> => {
          const seen = await view(input.expectedAccountId, BOTH);
          if (seen.kind !== 'ok') return seen;
          const { owner, devices, accounts } = seen;
          const endpoint = normalizeModelGatewayBaseUrl(input.baseUrl);
          const target = targetOf(input.organizationId, owner.fields, devices);
          if (typeof target !== 'string') return target;
          if (target === 'refused' || endpoint === null)
            return { kind: 'missing' };
          if (target === 'device') {
            if (!vaultFamilyExecutionReadServed(device.row)) return NOT_SERVED;
            if (devices.kind !== 'ok') return devices;
            const found = localModelGatewayCredentialFor(devices.document);
            if (
              !found ||
              found.endpoint !== endpoint ||
              !savedForEndpoint(found.record, found.endpoint) ||
              found.record.lastError ||
              !found.record.apiKey.trim()
            )
              return { kind: 'missing' };
            return {
              kind: 'available',
              value: found.record.apiKey,
              credentialVersion: found.record.updatedAt,
              rejection: {
                accountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
                organizationId: devices.document.organizationId,
                gatewayId: null,
                endpoint: found.endpoint,
                credentialVersion: found.record.updatedAt,
              },
            };
          }
          if (!vaultFamilyExecutionReadServed(account.row)) return NOT_SERVED;
          const selected = modelGatewayLeaseSelection(owner.fields, input);
          if (!selected) return { kind: 'missing' };
          if (accounts.kind !== 'ok') return accounts;
          const found = pickModelGatewayRecord(
            accounts.document,
            input.organizationId,
            selected.slot,
            selected.endpoint,
          );
          const rejected =
            found && normalizeModelGatewayBaseUrl(found.record.baseUrlAtSave);
          if (
            !found ||
            !rejected ||
            !savedForEndpoint(found.record, input.baseUrl) ||
            found.record.lastError ||
            !found.record.apiKey.trim()
          )
            return { kind: 'missing' };
          const rejection = {
            accountId: found.record.accountId,
            organizationId: found.record.organizationId,
            gatewayId: modelGatewayRecordGatewayId(found.key, found.record),
            endpoint: rejected,
            credentialVersion: found.record.updatedAt,
          };
          if (!modelGatewayLeaseAdmits(owner.fields, input, rejection))
            return { kind: 'missing' };
          return {
            kind: 'available',
            value: found.record.apiKey,
            credentialVersion: found.record.updatedAt,
            rejection,
          };
        },
      ),

    reject: (input) =>
      mutation(input, async (writes) => {
        if (input.status !== 401) return { kind: 'ignored' };
        const { rejection } = input;
        if (rejection.accountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID) {
          const devices = await readDeviceDocument();
          if (devices.kind !== 'ok') return devices;
          if (
            devices.document.organizationId !== rejection.organizationId ||
            rejection.gatewayId !== null ||
            !applyLocalModelGatewayRejection(devices.document, rejection, now())
          )
            return { kind: 'stale' };
          return (
            (await writes.device(devices.document)) ?? { kind: 'recorded' }
          );
        }
        const documents = await readAccountDocument();
        if (documents.kind !== 'ok') return documents;
        if (
          !applyModelGatewayRejection(
            documents.document.records,
            rejection,
            now(),
          )
        )
          return { kind: 'stale' };
        return (
          (await writes.account(documents.document)) ?? { kind: 'recorded' }
        );
      }),

    probeKey: (input) =>
      operation(
        async (): Promise<
          ModelGatewayProbeKey | ModelGatewayCustodyFailure
        > => {
          const candidate = input.apiKey !== undefined;
          const seen = await view(
            input.expectedAccountId,
            candidate ? DEVICE_ONLY : BOTH,
          );
          if (seen.kind !== 'ok') return seen;
          const { owner, devices, accounts } = seen;
          if (
            candidate &&
            input.authorizedCandidate === true &&
            owner.policyUnavailable
          )
            return STORAGE_UNAVAILABLE;
          const target = targetOf(input.organizationId, owner.fields, devices);
          if (typeof target !== 'string') return target;
          if (target === 'refused') return { kind: 'outsideAccountPolicy' };
          const found = (
            apiKey: string,
            gatewayKind: AiGatewayKind | undefined,
          ): ModelGatewayProbeKey => ({
            kind: 'key',
            apiKey,
            ...(gatewayKind && { gatewayKind }),
            egress: egressOf(owner, devices),
          });
          const saved = (
            apiKey: string | undefined,
            gatewayKind: AiGatewayKind | undefined,
          ): ModelGatewayProbeKey =>
            apiKey ? found(apiKey, gatewayKind) : { kind: 'noKey' };
          if (target === 'device') {
            if (devices.kind !== 'ok') return devices;
            const endpoint = normalizeModelGatewayBaseUrl(input.baseUrl);
            const gatewayKind = deviceGatewayKind(devices.document, endpoint);
            if (input.apiKey !== undefined)
              return found(input.apiKey, gatewayKind);
            const record = localModelGatewayCredentialFor(
              devices.document,
              endpoint,
            )?.record;
            return saved(
              record && savedForEndpoint(record, endpoint)
                ? record.apiKey
                : undefined,
              gatewayKind,
            );
          }
          const gatewayKind = configuredModelGatewayKind(
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          );
          if (input.apiKey !== undefined) {
            if (
              devices.kind !== 'ok' &&
              !namesOrganization(owner.fields, input.organizationId)
            )
              return devices;
            if (
              input.authorizedCandidate === true &&
              !resolveModelGatewayCredentialOwner(
                owner.fields,
                input.organizationId,
                normalizeModelGatewayBaseUrl(input.baseUrl) ?? input.baseUrl,
                input.gatewayId,
              )
            )
              return { kind: 'outsideAccountPolicy' };
            return found(input.apiKey, gatewayKind);
          }
          const slot = resolveModelGatewayCredentialOwner(
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          );
          if (!slot) return { kind: 'outsideAccountPolicy' };
          if (accounts.kind !== 'ok') return accounts;
          const record = loadAccountKey(
            accounts.document,
            owner.fields,
            input.organizationId,
            input.baseUrl,
            input.gatewayId,
          )?.record;
          return saved(
            record && savedForEndpoint(record, input.baseUrl)
              ? record.apiKey
              : undefined,
            gatewayKind,
          );
        },
      ),

    readDevice: (input) =>
      operation(async () => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        const { document } = devices;
        const accountId = input?.accountId;
        return {
          kind: 'ok',
          organizationId: document.organizationId,
          gateway: projectLocalModelGatewayConfig(document),
          gatewayKind: localModelGatewayKind(document),
          revision: localModelGatewayRevision(document),
          endpointHosts: localModelGatewayHosts(document),
          ...(accountId !== undefined && {
            keptAccountRevision: document.keptAccountGateway[accountId] ?? null,
          }),
        };
      }),

    updateDevice: (patch, fence) =>
      mutation(fence, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        let gateway: PersonalAiGatewayConfig;
        try {
          gateway = applyLocalModelGatewayUpdate(devices.document, patch);
        } catch (error) {
          if (error instanceof LocalModelGatewayError)
            return { kind: error.code };
          throw error;
        }
        return (
          (await writes.device(devices.document)) ?? { kind: 'ok', gateway }
        );
      }),

    clearDevice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        if (
          !applyLocalModelGatewayClear(devices.document, input.expectedRevision)
        )
          return { kind: 'ok', cleared: false };
        return (
          (await writes.device(devices.document)) ?? {
            kind: 'ok',
            cleared: true,
          }
        );
      }),

    recordConflictNotice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        const notices = devices.document.conflictNotices;
        if (notices[input.accountId] === input.revision)
          return { kind: 'ok', recorded: false };
        notices[input.accountId] = input.revision;
        return (
          (await writes.device(devices.document)) ?? {
            kind: 'ok',
            recorded: true,
          }
        );
      }),

    readKeptAccountChoice: (input) =>
      operation(async () => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        return {
          kind: 'ok',
          revision:
            devices.document.keptAccountGateway[input.accountId] ?? null,
        };
      }),

    recordKeptAccountChoice: (input) =>
      mutation(input, async (writes) => {
        const devices = await readDeviceDocument();
        if (devices.kind !== 'ok') return devices;
        devices.document.keptAccountGateway[input.accountId] = input.revision;
        return (await writes.device(devices.document)) ?? { kind: 'ok' };
      }),

    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    seedFamilies: () => [
      {
        row: account.row,
        legacyGeneration: account.legacyGeneration,
        authority: seedAuthority(account, (text) =>
          parseModelGatewayDocument(text) === null ? null : text,
        ),
      },
      {
        row: device.row,
        legacyGeneration: device.legacyGeneration,
        authority: seedAuthority(device, decodeLocalModelGatewaySeed),
      },
    ],
  };
  return {
    ...custody,
    authorize: (input) => custody.authorize(withCanonicalGatewayId(input)),
    save: (input) => custody.save(withCanonicalGatewayId(input)),
    clear: (input) => custody.clear(withCanonicalGatewayId(input)),
    clearForEndpoint: (input) =>
      custody.clearForEndpoint(withCanonicalGatewayId(input)),
    clearForRemovedGateway: (input) =>
      custody.clearForRemovedGateway(withCanonicalGatewayId(input)),
    status: (input) => custody.status(withCanonicalGatewayId(input)),
    lease: (input) => custody.lease(withCanonicalGatewayId(input)),
    probeKey: (input) => custody.probeKey(withCanonicalGatewayId(input)),
    reject: (input) =>
      custody.reject({
        ...input,
        rejection: withCanonicalGatewayId(input.rejection),
      }),
  };
}
