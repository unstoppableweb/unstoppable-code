import { createHash } from 'node:crypto';
import {
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CloudAccountRedactedEntrySchema,
  CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CLOUD_ACCOUNT_SIGN_IN_QUERY_DEFINITIONS,
  type CloudAccountCustodyView,
  type CoreCloudAccountProvisionResult,
  type CoreCloudAccountSignInMethodsGetResult,
  type CoreCloudAccountStatusGetResult,
} from '@canopy/protocol/canopy-core';
import {
  canopyAccountRefreshFields,
  normalizeCanopyOrganizationSummaries,
  parseAuthoritativeOrganizationSnapshot,
  parseCanopyAccountSnapshot,
} from '@canopy/protocol/canopy-server/account-snapshot';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  canopyInvalidArgumentError,
  CanopyOperationError,
} from '../../runtime/errors';
import {
  cloudAccountCredentialDigest,
  type CloudAccountAuthority,
  type CloudAccountAuthorityFailure,
  type CloudAccountAuthorityRead,
} from './authority';
import {
  CLOUD_ACCOUNT_DAEMON_ISSUER,
  cloudAccountIdOf,
  cloudModelPolicySnapshotUnavailable,
  hasCloudAccountCredential,
  isDaemonIssuedCloudAccount,
  isGuestCloudAccount,
  swapsCloudAccount,
  swapsUnidentifiedCloudAccount,
  type CloudAccountRecord,
} from './record';
import { isCloudAccountBearerKey, type CloudAccountProbe } from './probe';
import type { CloudAccountRefresher } from './refresh';

export const CLOUD_ACCOUNT_REQUIRED_CAPABILITIES = [
  'pipelines-crud-v1',
  'account-v1',
  'organizations-v1',
  'teams-v1',
] as const;

export function cloudAccountCustodyView(
  read: CloudAccountAuthorityRead,
  endpointAuthority: string | null = null,
): CloudAccountCustodyView {
  if (read.kind !== 'ok')
    return {
      endpointAuthority,
      state: read.kind === 'inactive' ? 'inactive' : 'unavailable',
      ...(read.kind === 'unavailable' && { unavailableReason: read.reason }),
      credentialGeneration: null,
      credentialDigest: null,
      sessionExpired: false,
      entry: null,
    };
  const record = read.record;
  const entry: Record<string, unknown> | null = record
    ? { ...record.entry }
    : null;
  if (entry) delete entry.apiKey;
  return {
    endpointAuthority,
    state: 'active',
    credentialGeneration: read.credentialGeneration,
    credentialDigest: hasCloudAccountCredential(record)
      ? cloudAccountCredentialDigest(record.apiKey)
      : null,
    sessionExpired: read.sessionExpired,
    entry: entry ? CloudAccountRedactedEntrySchema.parse(entry) : null,
  };
}

type ErrorCodes = 'custody' | 'published' | 'publishedKeyed';

function inactive(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.integration.cloudAccount.custodyInactive',
    message: 'This background service holds no account.',
    retry: { kind: 'never' },
  });
}

type FenceRead =
  | 'core.integration.cloudAccount.custody.get'
  | 'core.integration.cloudAccount.status.get';

function fenceRequired(resource: FenceRead): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.integration.cloudAccount.fenceRequired',
    message: 'Read the account and send its credential generation.',
    retry: { kind: 'after_refresh', resource },
  });
}

function failed(
  failure: Extract<CloudAccountAuthorityFailure, { kind: 'unavailable' }>,
  codes: ErrorCodes,
): CanopyOperationError {
  const custody = codes === 'custody';
  if (failure.reason === 'busy')
    return new CanopyOperationError({
      kind: 'unavailable',
      ...(custody && { code: 'core.integration.cloudAccount.busy' }),
      message: 'Another account change is in progress.',
      retry:
        codes === 'publishedKeyed'
          ? { kind: 'same_idempotency_key', delayMs: 1_000 }
          : { kind: 'same_request', delayMs: 1_000 },
    });
  if (failure.reason === 'outcome_unknown')
    return new CanopyOperationError({
      kind: 'unavailable',
      ...(custody && { code: 'core.integration.cloudAccount.outcomeUnknown' }),
      message:
        'The account change may or may not have been saved; read the account again.',
      retry: { kind: 'never' },
    });
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.integration.cloudAccount.storageUnavailable',
    message: 'The account service could not complete the request.',
    details: { reason: failure.reason },
    retry:
      codes === 'publishedKeyed' &&
      (failure.reason === 'locked' || failure.reason === 'unavailable')
        ? { kind: 'same_idempotency_key', delayMs: 1_000 }
        : { kind: 'never' },
  });
}

function connectError(
  code:
    | 'keyRejected'
    | 'missingCapabilities'
    | 'providerUnreachable'
    | 'guestProtected'
    | 'superseded',
  retryable = code === 'providerUnreachable',
): CanopyOperationError {
  const kinds = {
    keyRejected: 'permission_denied',
    missingCapabilities: 'failed_precondition',
    providerUnreachable: 'unavailable',
    guestProtected: 'failed_precondition',
    superseded: 'conflict',
  } as const;
  return new CanopyOperationError({
    kind: kinds[code],
    code: `core.integration.cloudAccount.${code}`,
    message:
      code === 'guestProtected'
        ? 'A manual API key cannot replace a guest session.'
        : 'The key was not connected.',
    retry: retryable
      ? { kind: 'same_idempotency_key', delayMs: 1_000 }
      : { kind: 'never' },
  });
}

function accountHeld(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.integration.cloudAccount.accountHeld',
    message: 'Another account is logged in. Log out first, or replace it.',
    retry: { kind: 'never' },
  });
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;

const opaqueId = (value: string | null | undefined): string | null =>
  value && value.length <= 512 ? value : null;

export function cloudAccountStatusView(
  read: CloudAccountAuthorityRead,
  baseUrl: string | null,
): CoreCloudAccountStatusGetResult {
  const record = read.kind === 'ok' ? read.record : null;
  const held = hasCloudAccountCredential(record) ? record : null;
  const account: unknown = held?.entry.account;
  const field = (name: string): unknown =>
    typeof account === 'object' && account !== null
      ? Reflect.get(account, name)
      : undefined;
  return {
    baseUrl,
    custody:
      read.kind === 'unavailable'
        ? { state: 'unavailable', unavailableReason: read.reason }
        : { state: read.kind === 'ok' ? 'active' : 'inactive' },
    kind: summary(held).kind,
    credentialGeneration:
      read.kind === 'ok'
        ? read.credentialGeneration
        : read.kind === 'inactive'
          ? 0
          : null,
    sessionExpired: read.kind === 'ok' && read.sessionExpired,
    credentialRefused:
      held !== null && read.kind === 'ok' && read.credentialRefused === true,
    accountId: opaqueId(held?.accountId),
    email: text(field('email'), 512),
    name: text(field('name'), 512),
    personalOrganizationId: opaqueId(held?.personalOrganizationId),
    organizations: normalizeCanopyOrganizationSummaries(
      held?.entry.organizations,
    )
      .filter(
        (organization) =>
          organization.id.length > 0 && organization.id.length <= 512,
      )
      .slice(0, 500)
      .map((organization) => ({
        organizationId: organization.id,
        name: organization.name.slice(0, 256),
        role:
          organization.role === 'OWNER' ||
          organization.role === 'ADMIN' ||
          organization.role === 'MEMBER'
            ? organization.role
            : null,
      })),
  };
}

function summary(record: CloudAccountRecord | null): {
  connected: boolean;
  kind: 'guest' | 'apiKey' | 'oauth' | 'none';
} {
  if (!hasCloudAccountCredential(record))
    return { connected: false, kind: 'none' };
  return {
    connected: true,
    kind: isGuestCloudAccount(record)
      ? 'guest'
      : record.authMode === 'oauth'
        ? 'oauth'
        : 'apiKey',
  };
}

export function buildManualCloudAccountEntry(input: {
  readonly apiKey: string;
  readonly probe: Extract<CloudAccountProbe, { kind: 'authenticated' }>;
  readonly previous: CloudAccountRecord | null;
  readonly now: string;
}):
  | { readonly kind: 'entry'; readonly entry: Record<string, unknown> }
  | { readonly kind: 'missingCapabilities' }
  | { readonly kind: 'invalid' } {
  const { payload } = input.probe;
  const account: unknown =
    typeof payload === 'object' && payload !== null
      ? Reflect.get(payload, 'account')
      : undefined;
  if (typeof account !== 'object' || account === null)
    return { kind: 'invalid' };
  const snapshot = parseCanopyAccountSnapshot(
    payload,
    input.probe.capabilities,
  );
  if (
    CLOUD_ACCOUNT_REQUIRED_CAPABILITIES.some(
      (capability) => !snapshot.capabilities.includes(capability),
    )
  )
    return { kind: 'missingCapabilities' };
  const modelPolicyEnforcementUnavailable = cloudModelPolicySnapshotUnavailable(
    Reflect.get(Object(payload), 'enforcedSettings'),
  );
  return {
    kind: 'entry',
    entry: {
      apiKey: input.apiKey,
      authMode: 'api_key',
      credentialSource: 'manual',
      ...canopyAccountRefreshFields(snapshot),
      organizationsVerified: snapshot.organizationsRefreshed,
      modelPolicyVerified: !modelPolicyEnforcementUnavailable,
      modelPolicyEnforcementUnavailable,
      account,
      createdAt: input.previous?.createdAt ?? input.now,
      updatedAt: input.now,
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function buildDaemonOAuthCloudAccountEntry(input: {
  readonly tokenResponse: unknown;
  readonly now: string;
}):
  | {
      readonly kind: 'entry';
      readonly apiKey: string;
      readonly entry: Record<string, unknown>;
      readonly guestDataMerged?: boolean;
    }
  | { readonly kind: 'invalid'; readonly apiKey: string | null } {
  const body = isRecord(input.tokenResponse) ? input.tokenResponse : {};
  const token =
    typeof body.token === 'string' && body.token.length > 0 ? body.token : null;
  const keyId = isRecord(body.userApiKey) ? body.userApiKey.id : undefined;
  const account = body.account;
  if (
    token === null ||
    !isCloudAccountBearerKey(token) ||
    typeof keyId !== 'string' ||
    keyId.trim().length === 0 ||
    cloudAccountIdOf(account) === null ||
    parseAuthoritativeOrganizationSnapshot(body.organizations) === null
  )
    return { kind: 'invalid', apiKey: token };
  const snapshot = parseCanopyAccountSnapshot(body, []);
  const modelPolicyEnforcementUnavailable = cloudModelPolicySnapshotUnavailable(
    body.enforcedSettings,
  );
  return {
    kind: 'entry',
    apiKey: token,
    entry: {
      apiKey: token,
      authMode: 'oauth',
      credentialSource: 'oauth_desktop',
      serverApiKeyId: keyId.trim(),
      ...canopyAccountRefreshFields(snapshot),
      organizationsVerified: snapshot.organizationsRefreshed,
      modelPolicyVerified: !modelPolicyEnforcementUnavailable,
      modelPolicyEnforcementUnavailable,
      account,
      [CLOUD_ACCOUNT_DAEMON_ISSUER.field]: CLOUD_ACCOUNT_DAEMON_ISSUER.value,
      createdAt: input.now,
      updatedAt: input.now,
    },
    ...(typeof body.guestDataMerged === 'boolean' && {
      guestDataMerged: body.guestDataMerged,
    }),
  };
}

export interface CloudAccountModuleOptions {
  readonly endpointAuthority: string | null;
  readonly baseUrl?: string | null;
  readonly signInMethods?: (
    signal: AbortSignal,
  ) => Promise<CoreCloudAccountSignInMethodsGetResult>;
  readonly authority: CloudAccountAuthority;
  readonly refresher: CloudAccountRefresher;
  readonly probe: (
    apiKey: string,
    signal?: AbortSignal,
  ) => Promise<CloudAccountProbe>;
  readonly onProvisioned?: () => void;
  readonly revokeIssuedKey?: (apiKey: string) => Promise<void>;
  readonly now?: () => Date;
}

const CLOUD_ACCOUNT_SERVED_INSTRUCTIONS = {
  ...CORE_CLOUD_ACCOUNT_CUSTODY_INSTRUCTION_DEFINITIONS,
  'core.integration.cloudAccount.connectWithKey':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.connectWithKey'
    ],
  'core.integration.cloudAccount.disconnect':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.disconnect'
    ],
  'core.integration.cloudAccount.resetUnreadable':
    CORE_CLOUD_ACCOUNT_INSTRUCTION_DEFINITIONS[
      'core.integration.cloudAccount.resetUnreadable'
    ],
};

export function createCloudAccountModule(
  options: CloudAccountModuleOptions,
): RuntimeModule {
  const { authority } = options;
  const now = options.now ?? ((): Date => new Date());
  const custodyGet = async (): Promise<CloudAccountCustodyView> => {
    const read = await authority.read({ settleMutations: true });
    if (read.kind === 'unavailable' && read.reason === 'busy')
      throw failed(read, 'custody');
    return cloudAccountCustodyView(read, options.endpointAuthority);
  };
  const provisionedView = async (): Promise<CloudAccountCustodyView> =>
    cloudAccountCustodyView(await authority.read(), options.endpointAuthority);

  const digestOf = (record: CloudAccountRecord | null): string | null =>
    hasCloudAccountCredential(record)
      ? cloudAccountCredentialDigest(record.apiKey)
      : null;

  function revokeReplacedIssuedKey(
    replaced: CloudAccountRecord | null,
    kept: string | null = null,
  ): void {
    if (
      options.revokeIssuedKey &&
      hasCloudAccountCredential(replaced) &&
      isDaemonIssuedCloudAccount(replaced) &&
      replaced.apiKey !== kept
    )
      void options.revokeIssuedKey(replaced.apiKey).catch(() => undefined);
  }

  function provisioned(
    outcome: Awaited<ReturnType<CloudAccountAuthority['provision']>>,
    codes: ErrorCodes,
  ): CoreCloudAccountProvisionResult['status'] {
    if (outcome.kind === 'unavailable') throw failed(outcome, codes);
    if (outcome.kind === 'inactive') throw inactive();
    if (
      outcome.kind === 'provisioned' ||
      outcome.kind === 'cleared' ||
      outcome.kind === 'unchanged'
    )
      try {
        options.onProvisioned?.();
      } catch {}
    return outcome.kind;
  }

  return defineRuntimeModule({
    name: 'core.integration.cloudAccount',
    plane: 'core',
    services: [],
    definitions: {
      queries: {
        ...CORE_CLOUD_ACCOUNT_CUSTODY_QUERY_DEFINITIONS,
        ...CORE_CLOUD_ACCOUNT_QUERY_DEFINITIONS,
        ...CORE_CLOUD_ACCOUNT_SIGN_IN_QUERY_DEFINITIONS,
      },
      instructions: CLOUD_ACCOUNT_SERVED_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.cloudAccount.custody.get': custodyGet,
        'core.integration.cloudAccount.endpoint.get': () => ({
          baseUrl: options.baseUrl ?? null,
        }),
        'core.integration.cloudAccount.signInMethods.get': (_, { signal }) =>
          options.signInMethods
            ? options.signInMethods(signal)
            : { kind: 'legacy' as const },
        'core.integration.cloudAccount.status.get': async () => {
          const read = await authority.read({ settleMutations: true });
          if (read.kind === 'unavailable' && read.reason === 'busy')
            throw failed(read, 'published');
          return cloudAccountStatusView(read, options.baseUrl ?? null);
        },
      },
      streams: {},
      instructions: {
        'core.integration.cloudAccount.provision': async (
          {
            entry,
            expectedCredentialDigest,
            expectedCredentialGeneration,
            credentialRejected,
            endpointAuthority,
          },
          { signal },
        ) => {
          if (expectedCredentialGeneration === undefined)
            throw fenceRequired('core.integration.cloudAccount.custody.get');
          const status = provisioned(
            endpointAuthority === options.endpointAuthority
              ? await authority.provision(
                  entry,
                  expectedCredentialDigest,
                  signal,
                  expectedCredentialGeneration,
                  credentialRejected,
                )
              : { kind: 'invalid' },
            'custody',
          );
          if (status === 'provisioned' || status === 'unchanged') {
            const current = await authority.read();
            if (
              current.kind === 'ok' &&
              current.record &&
              current.provenance?.credential !== 'accepted'
            ) {
              await options.refresher.refresh(signal);
            }
          }
          return { status, custody: await provisionedView() };
        },
        'core.integration.cloudAccount.refresh': async (_, { signal }) => {
          const refreshed = await options.refresher.refresh(signal);
          const { outcome } = refreshed;
          if (outcome === 'inactive') throw inactive();
          if (
            refreshed.failure &&
            refreshed.failure.reason !== 'endpoint_mismatch'
          )
            throw failed(refreshed.failure, 'custody');
          return {
            outcome,
            billingStatesRefreshed: refreshed.billingStatesRefreshed,
            custody: await provisionedView(),
          };
        },
        'core.integration.cloudAccount.connectWithKey': async (
          { apiKey, replace },
          context,
        ) => {
          const key = apiKey.trim();
          if (!isCloudAccountBearerKey(key))
            throw canopyInvalidArgumentError('The key is not a valid API key.');
          if (options.endpointAuthority === null)
            throw connectError('providerUnreachable', false);
          const mayReplace =
            replace === true ||
            context.caller.grants.includes(
              CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
            );
          const seen: { replaced: CloudAccountRecord | null } = {
            replaced: null,
          };
          const outcome = await authority.connectVerified({
            commandId: createHash('sha256')
              .update(
                JSON.stringify([
                  context.caller.authorityId,
                  context.caller.principalId,
                  'core.integration.cloudAccount.connectWithKey',
                  context.metadata.idempotencyKey,
                ]),
              )
              .digest('hex'),
            credentialDigest: cloudAccountCredentialDigest(key),
            replace: mayReplace,
            signal: context.signal,
            admit: (before) =>
              mayReplace || !swapsUnidentifiedCloudAccount(before, key),
            verify: async (before, generation, sessionProbe, commandSignal) => {
              seen.replaced = before;
              if (!mayReplace && swapsUnidentifiedCloudAccount(before, key))
                throw accountHeld();
              const refuseHeld = async (
                outcome: 'rejected' | 'forbidden' | 'unknown',
              ): Promise<void> => {
                if (before?.apiKey !== key) return;
                const recorded = await authority.recordCredentialRejected(
                  generation,
                  outcome,
                  sessionProbe,
                );
                if (recorded.kind === 'unavailable')
                  throw failed(recorded, 'publishedKeyed');
              };
              const probe = await options.probe(key, commandSignal);
              commandSignal.throwIfAborted();
              if (probe.kind === 'rejected' || probe.kind === 'forbidden') {
                await refuseHeld(probe.kind);
                throw connectError('keyRejected');
              }
              if (probe.kind === 'offline')
                throw connectError('providerUnreachable');
              const built = buildManualCloudAccountEntry({
                apiKey: key,
                probe,
                previous: before,
                now: now().toISOString(),
              });
              if (built.kind === 'missingCapabilities')
                throw connectError('missingCapabilities');
              if (built.kind === 'invalid') {
                await refuseHeld('unknown');
                throw connectError('keyRejected');
              }
              if (
                !mayReplace &&
                swapsCloudAccount(before, key, built.entry.account)
              )
                throw accountHeld();
              return built.entry;
            },
            onCommitted: () => revokeReplacedIssuedKey(seen.replaced, key),
          });
          if (outcome.kind === 'refused') throw accountHeld();
          if (outcome.kind === 'guest-protected')
            throw connectError('guestProtected');
          if (outcome.kind === 'superseded') throw connectError('superseded');
          if (
            outcome.kind === 'invalid' ||
            outcome.kind === 'credential-rejected'
          )
            throw connectError('keyRejected');
          if (outcome.kind !== 'unchanged')
            provisioned(outcome, 'publishedKeyed');
          return { account: { connected: true, kind: 'apiKey' as const } };
        },
        'core.integration.cloudAccount.disconnect': async (
          { expectedCredentialGeneration },
          { signal },
        ) => {
          const recovery = 'core.integration.cloudAccount.status.get';
          if (expectedCredentialGeneration === undefined)
            throw fenceRequired(recovery);
          const superseded = (): CanopyOperationError =>
            new CanopyOperationError({
              kind: 'conflict',
              message: 'The account changed before disconnect completed.',
              retry: { kind: 'after_refresh', resource: recovery },
            });
          const observed = await authority.read({ settleMutations: true });
          if (observed.kind === 'unavailable')
            throw failed(observed, 'published');
          const before = observed.kind === 'ok' ? observed.record : null;
          if (observed.kind === 'ok' && before && isGuestCloudAccount(before)) {
            if (expectedCredentialGeneration !== observed.credentialGeneration)
              throw superseded();
            return { account: summary(before) };
          }
          const outcome = await authority.provision(
            null,
            digestOf(before),
            signal,
            expectedCredentialGeneration,
          );
          if (outcome.kind === 'superseded') throw superseded();
          provisioned(outcome, 'published');
          revokeReplacedIssuedKey(before);
          return { account: summary(null) };
        },
        'core.integration.cloudAccount.resetUnreadable': async (
          _,
          { signal },
        ): Promise<{
          readonly status: 'reset' | 'notNeeded';
          readonly account: ReturnType<typeof summary>;
        }> => {
          const reset = await authority.resetUnreadable(signal);
          if (reset.kind === 'reset')
            return { status: 'reset', account: summary(null) };
          if (reset.kind === 'not-needed')
            return { status: 'notNeeded', account: summary(reset.record) };
          if (reset.kind === 'inactive')
            return { status: 'notNeeded', account: summary(null) };
          throw failed(reset, 'published');
        },
      },
    },
  });
}
