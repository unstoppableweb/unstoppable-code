import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CORE_PIPELINE_SHARED_READ_GRANT,
  PIPELINE_SHARED_LINK_REVISION,
  CORE_PIPELINE_SHARED_WRITE_GRANT,
  SHARED_PIPELINE_MAX_YAML_BYTES,
  SHARED_PIPELINE_YAML_LIMIT_MESSAGE,
  cloudAccountEndpointAuthority,
  type CanopyGrantName,
  type PipelineSharedCreateParams,
  type PipelineSharedDeleteParams,
  type PipelineSharedUpdateParams,
  type PipelineSharedListParams,
  type PipelineCuratedListParams,
  type PipelineSharedInstallPinResolveResult,
  type PipelineSharedInstallPinVerifyResult,
} from '@canopy/protocol/canopy-core';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import type { CuratedPipelineListResponse } from '@canopy/protocol/pipeline-catalog';
import { BRAND } from '@canopy/brand/current';
import {
  CanopyCloudClientError,
  type CanopyCloudConditionalResult,
} from '../canopy-cloud/client';
import {
  CanopyCloudConfigError,
  getCanopyCloudBaseUrl,
} from '../canopy-cloud/config';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import { daemonCloudAccountAdmissionIdentity } from '../canopy-cloud/daemon-account-provisioning';
import { cloudAccountCredentialDigest } from '../canopy-cloud/daemon-account-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  peekCanopyCloudAccount,
  readCanopyCloudAccountWithStatus,
} from '../lib/canopy-cloud-account-store';
import type {
  SharedPipelineDetail,
  SharedPipelinePublicShareInfo,
  SharedPipelineSummary,
} from '@canopy/protocol/pipelines';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { ShareOperationError } from '../sharing/share-operation-result';
import { assertPipelineContextSnapshot } from './resource-lanes';

export const DAEMON_PIPELINE_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
const owner = new AbortController();
const CLOUD_DISPLAY_NAME = `${BRAND.displayName} Cloud`;
const NO_CLOUD_REPLY = `The app didn't get a reply from ${CLOUD_DISPLAY_NAME}.`;
const CLOUD_FAILED = `${CLOUD_DISPLAY_NAME} couldn't answer the request.`;
const CLOUD_UNREADABLE = `${CLOUD_DISPLAY_NAME} sent a reply this version of the app can't read.`;
const READ_RETRY_DELAYS_MS = [400, 1_500] as const;
const CUSTODY_REFUSALS: ReadonlySet<string> = new Set([
  'permission_denied',
  'capability_unavailable',
  'invalid_argument',
]);

class RetryableHop extends Error {
  constructor(
    readonly projected: CanopyCloudClientError,
    readonly step: RetryableStep,
  ) {
    super(projected.message);
  }
}

type RetryableStep =
  | 'custody-read'
  | 'custody-inactive'
  | 'custody-credential'
  | 'account-not-admitted'
  | 'admission-hop'
  | 'lease-not-admitted'
  | 'account-mismatch'
  | 'daemon-hop';

export interface Binding {
  credentialGeneration: number;
  _meta: { expectedCloudAccountId: string };
}
export type Input<P> = Omit<P, keyof Binding>;

export interface CloudShareRouteFamily {
  code: 'core.pipeline.shared' | 'core.automation.shared';
  noun: 'Workflow' | 'Automation';
  clientInstanceId: string;
  grants: readonly CanopyGrantName[];
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>;
  refused: () => CanopyCloudClientError;
  assertSnapshot: (snapshot: string) => Promise<void>;
}

const PIPELINES: CloudShareRouteFamily = {
  code: 'core.pipeline.shared',
  noun: 'Workflow',
  clientInstanceId: 'electron-main:pipeline-shared',
  grants: [
    CORE_PIPELINE_SHARED_READ_GRANT.read,
    CORE_PIPELINE_SHARED_WRITE_GRANT.write,
  ],
  platforms: DAEMON_PIPELINE_SHARED_PLATFORMS,
  refused: () =>
    new CanopyCloudClientError(
      'missing-api-key',
      'Workflow unavailable (access-removed)',
    ),
  assertSnapshot: assertPipelineContextSnapshot,
};

function sessionExpired(): CanopyCloudClientError {
  return new CanopyCloudClientError(
    'http-error',
    'Your Cloud session expired. Sign in again.',
    401,
    undefined,
    undefined,
    true,
  );
}

function projectError(error: unknown, write: boolean): CanopyCloudClientError {
  const details =
    error instanceof CanopyClientError ? error.payload.details : undefined;
  const http =
    details && typeof details === 'object' && !Array.isArray(details)
      ? details
      : {};
  const result =
    typeof http.httpStatus === 'number'
      ? new CanopyCloudClientError(
          'http-error',
          http.validatedServerError && error instanceof CanopyClientError
            ? error.payload.message
            : http.httpStatus >= 500
              ? CLOUD_FAILED
              : `${CLOUD_DISPLAY_NAME} declined the request.`,
          http.httpStatus,
          typeof http.serverCode === 'string' ? http.serverCode : undefined,
          undefined,
          http.validatedServerError === true,
          typeof http.retryAfterMs === 'number' ? http.retryAfterMs : undefined,
          false,
          typeof http.requiredPackageVersion === 'number'
            ? http.requiredPackageVersion
            : undefined,
          undefined,
          undefined,
          undefined,
          typeof http.serverReason === 'string' ? http.serverReason : undefined,
          typeof http.requestId === 'string' ? http.requestId : undefined,
          typeof http.serverOrganizationId === 'string'
            ? http.serverOrganizationId
            : undefined,
        )
      : new CanopyCloudClientError(
          'network-error',
          http.invalidCloudResult === true ? CLOUD_UNREADABLE : NO_CLOUD_REPLY,
        );
  result.failedRead = !write;
  return result;
}

async function admit(
  family: CloudShareRouteFamily,
  credential?: CapturedCredential,
): Promise<{
  client: ElectronDaemonClient;
  signal: AbortSignal;
  binding: Binding;
  stillCurrent: () => boolean;
  sameAccount: () => boolean;
}> {
  if (!family.platforms[hostPlatformOperatingSystem()]) throw family.refused();
  const endpointAuthority = cloudAccountEndpointAuthority({
    baseUrl: getCanopyCloudBaseUrl(),
    wellKnownNamespace: BRAND.web.wellKnownNamespace,
    apiNamespace: BRAND.web.apiNamespace,
  });
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') throw projectError(undefined, false);
  if (!read.entry?.account?.id) throw family.refused();
  const expectedCloudAccountId = read.entry.account.id;
  const digest = cloudAccountCredentialDigest(read.entry.apiKey);
  if (
    credential &&
    (credential.digest !== digest ||
      (credential.accountId !== undefined &&
        credential.accountId !== expectedCloudAccountId))
  )
    throw credential.strict ? family.refused() : projectError(undefined, false);
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    throw projectError(undefined, false);
  const { client, signal } = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: family.clientInstanceId,
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [
        ...family.grants,
        'core.integration.read',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    },
    owner.signal,
  );
  const lagged = (): CanopyCloudClientError =>
    credential?.strict
      ? new CanopyCloudClientError(
          'unsupported-capability',
          `${family.noun} request unavailable.`,
        )
      : projectError(undefined, false);
  const admitted = await daemonCloudAccountAdmissionIdentity(client);
  const custody = await client
    .query(
      'core.integration.cloudAccount.custody.get',
      { endpointAuthority },
      { signal },
    )
    .catch((error: unknown) => {
      if (
        credential?.strict &&
        error instanceof CanopyClientError &&
        CUSTODY_REFUSALS.has(error.payload.kind)
      ) {
        noteFailure('custody-refused', family);
        throw new CanopyCloudClientError(
          'unsupported-capability',
          `${family.noun} request unavailable.`,
        );
      }
      throw new RetryableHop(projectError(error, false), 'custody-read');
    });
  if (custody.state !== 'active')
    throw new RetryableHop(projectError(undefined, false), 'custody-inactive');
  if (
    custody.endpointAuthority !== endpointAuthority ||
    custody.credentialDigest !== digest ||
    custody.credentialGeneration === null
  )
    throw new RetryableHop(lagged(), 'custody-credential');
  if (custody.sessionExpired) throw sessionExpired();
  if (admitted !== expectedCloudAccountId)
    throw new RetryableHop(lagged(), 'account-not-admitted');
  const stillCurrent = (): boolean => {
    const current = peekCanopyCloudAccount();
    return (
      current?.account?.id === expectedCloudAccountId &&
      cloudAccountCredentialDigest(current.apiKey) === digest
    );
  };
  const sameAccount = (): boolean =>
    peekCanopyCloudAccount()?.account?.id === expectedCloudAccountId;
  return {
    client,
    signal,
    stillCurrent,
    sameAccount,
    binding: {
      credentialGeneration: custody.credentialGeneration,
      _meta: { expectedCloudAccountId },
    },
  };
}

function notSent(error: CanopyClientError): boolean {
  const { details } = error.payload;
  const http =
    details && typeof details === 'object' && !Array.isArray(details)
      ? details
      : {};
  if (typeof http.httpStatus === 'number' || http.networkFailure === true)
    return false;
  return (
    error.payload.kind === 'invalid_argument' ||
    (error.payload.kind === 'resource_exhausted' &&
      oversizedMessage(error.payload.message))
  );
}

function oversizedMessage(message: string): boolean {
  return /exceeds the \d+-byte cap/.test(message);
}

function definitionTooLarge(error: CanopyClientError): boolean {
  if (oversizedMessage(error.payload.message)) return true;
  const { details } = error.payload;
  return JSON.stringify(details ?? null).includes('"rawPipeline"');
}

function retryableHop(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || !(error instanceof CanopyClientError)) return false;
  const { kind, code, details } = error.payload;
  return (
    code === undefined &&
    details === undefined &&
    (kind === 'unavailable' || kind === 'deadline_exceeded')
  );
}

function noteFailure(
  step: RetryableStep | 'account-changed' | 'custody-refused' | 'daemon-reply',
  family: CloudShareRouteFamily,
  daemon?: Record<string, string | number | boolean>,
): void {
  logMainProcessWarn('[pipeline-shared] read failed', {
    family: family.code,
    step,
    ...daemon,
  });
}

function noteReadFailure(error: unknown, family: CloudShareRouteFamily): void {
  if (!(error instanceof CanopyClientError)) {
    noteFailure('daemon-reply', family, { unexpected: true });
    return;
  }
  const { code, kind, details } = error.payload;
  const facts =
    details && typeof details === 'object' && !Array.isArray(details)
      ? details
      : {};
  noteFailure('daemon-reply', family, {
    kind,
    ...(code !== undefined && { code }),
    ...(typeof facts.httpStatus === 'number' && {
      httpStatus: facts.httpStatus,
    }),
    ...(facts.networkFailure === true && { networkFailure: true }),
    ...(facts.invalidCloudResult === true && { invalidCloudResult: true }),
  });
}

interface RouteOptions {
  write: boolean;
  sizeLimited?: boolean;
  credential?: CapturedCredential;
  linkOperation?: 'core.pipeline.shared.create' | 'core.pipeline.shared.delete';
  prepareDefinitionOwner?: boolean;
  assertCanSend?: () => void;
}

export interface CapturedCredential {
  digest: string;
  accountId?: string;
  strict?: boolean;
}

export async function route<T>(
  snapshot: string | undefined,
  options: RouteOptions,
  send: (
    client: ElectronDaemonClient,
    binding: Binding,
    signal: AbortSignal,
  ) => Promise<T>,
  family = PIPELINES,
): Promise<T> {
  let lag: CanopyCloudClientError | undefined;
  const keep = (error: RetryableHop): void => {
    if (
      options.credential?.strict &&
      error.projected.code === 'unsupported-capability'
    )
      lag = error.projected;
  };
  for (const wait of options.write ? [] : READ_RETRY_DELAYS_MS) {
    try {
      return await routeOnce(snapshot, options, send, family);
    } catch (error) {
      if (!(error instanceof RetryableHop)) throw error;
      keep(error);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  try {
    return await routeOnce(snapshot, options, send, family);
  } catch (error) {
    if (!(error instanceof RetryableHop)) throw error;
    noteFailure(error.step, family);
    throw lag ?? error.projected;
  }
}

async function routeOnce<T>(
  snapshot: string | undefined,
  {
    write,
    sizeLimited,
    linkOperation,
    prepareDefinitionOwner,
    credential,
    assertCanSend,
  }: RouteOptions,
  send: (
    client: ElectronDaemonClient,
    binding: Binding,
    signal: AbortSignal,
  ) => Promise<T>,
  family: CloudShareRouteFamily,
): Promise<T> {
  const { client, signal, binding, stillCurrent, sameAccount } = await admit(
    family,
    credential,
  ).catch((error: unknown) => {
    if (error instanceof RetryableHop) throw write ? error.projected : error;
    if (error instanceof CanopyCloudClientError) throw error;
    if (error instanceof CanopyCloudConfigError)
      throw new CanopyCloudClientError('cloud-not-configured', error.message);
    if (!write)
      throw new RetryableHop(projectError(error, false), 'admission-hop');
    throw projectError(error, false);
  });
  if (
    linkOperation &&
    (client.manifest.schemaRevisions?.get(linkOperation) ?? 1) <
      PIPELINE_SHARED_LINK_REVISION
  )
    throw new CanopyCloudClientError(
      'unsupported-capability',
      'The background service does not support workflow share links. Restart the app and try again.',
    );
  if (prepareDefinitionOwner) {
    const { registerDaemonDefinitionOwnerRequests } =
      await import('./daemon-definition-owner-requests');
    const { ensureDaemonPipelineOwnerSettlement } =
      await import('./daemon-pipeline-owner');
    registerDaemonDefinitionOwnerRequests();
    await ensureDaemonPipelineOwnerSettlement();
  }
  if (snapshot !== undefined) await family.assertSnapshot(snapshot);
  const moved = (sent: boolean): Error =>
    credential?.strict ? family.refused() : projectError(undefined, sent);
  if (!stillCurrent()) {
    if (!write) noteFailure('account-changed', family);
    throw moved(false);
  }
  assertCanSend?.();
  let result: T;
  try {
    result = await send(client, binding, signal);
  } catch (error) {
    try {
      if (error instanceof CanopyClientError) {
        const { code, kind, details } = error.payload;
        if (
          code === 'core.pipeline.shared.failed' &&
          details &&
          typeof details === 'object' &&
          !Array.isArray(details)
        ) {
          if (details.stillPresent === true)
            throw new Error(error.payload.message);
          if (details.linkFailure === true) {
            noteCloudWriteSent();
            if (typeof details.deletedRemoteId === 'string' && stillCurrent()) {
              const { retireDeletedWorkflowChatScopesInBackground } =
                await import('../pipeline-editor/workflow-chat-registry');
              retireDeletedWorkflowChatScopesInBackground({
                kind: 'shared',
                remoteId: details.deletedRemoteId,
              });
            }
            throw new Error(error.payload.message);
          }
        }
        if (code === `${family.code}.accountMismatch`) {
          if (!sameAccount()) throw family.refused();
          const reason =
            details && typeof details === 'object' && !Array.isArray(details)
              ? details.authorizationRefusal
              : undefined;
          if (reason === 'session-expired') throw sessionExpired();
          if (credential?.strict)
            throw new RetryableHop(
              new CanopyCloudClientError(
                'unsupported-capability',
                `${family.noun} request unavailable.`,
              ),
              'account-mismatch',
            );
          throw projectError(undefined, false);
        }
        if (code === `${family.code}.hostUnattached`)
          throw projectError(error, false);
        if (code === CANOPY_NOT_ADMITTED_CODE) {
          if (!write)
            throw new RetryableHop(
              projectError(error, false),
              'lease-not-admitted',
            );
          throw projectError(error, false);
        }
        if (notSent(error)) {
          if (sizeLimited && definitionTooLarge(error))
            throw new ShareOperationError(
              'unavailable',
              SHARED_PIPELINE_YAML_LIMIT_MESSAGE,
            );
          throw new CanopyCloudClientError(
            'unsupported-capability',
            `${family.noun} request unavailable.`,
          );
        }
        if (
          !details &&
          (write
            ? code === CANOPY_NOT_ADMITTED_CODE
            : [
                'invalid_argument',
                'not_found',
                'permission_denied',
                'capability_unavailable',
              ].includes(kind))
        ) {
          throw new CanopyCloudClientError(
            'unsupported-capability',
            `${family.noun} request unavailable.`,
          );
        }
      }
      if (write) noteCloudWriteSent();
      else if (retryableHop(error, signal))
        throw new RetryableHop(projectError(error, false), 'daemon-hop');
      throw projectError(error, write);
    } catch (thrown) {
      if (!write && !(thrown instanceof RetryableHop))
        noteReadFailure(error, family);
      throw thrown;
    }
  }
  if (write) noteCloudWriteSent();
  if (!stillCurrent()) {
    if (!write) noteFailure('account-changed', family);
    throw moved(write);
  }
  return result;
}

export async function routePublicRead<T>(
  send: (client: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
  family: CloudShareRouteFamily,
  readGrant: CanopyGrantName,
): Promise<T> {
  const attempt = async (): Promise<T> => {
    if (!family.platforms[hostPlatformOperatingSystem()]) {
      throw projectError(undefined, false);
    }
    try {
      getCanopyCloudBaseUrl();
    } catch (error) {
      if (error instanceof CanopyCloudConfigError) {
        throw new CanopyCloudClientError('cloud-not-configured', error.message);
      }
      throw error;
    }
    let client: ElectronDaemonClient;
    let signal: AbortSignal;
    try {
      const context = await getElectronDaemonFilesContext();
      if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
        throw projectError(undefined, false);
      }
      const connection = await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: family.clientInstanceId,
          authorityId: context.authorityId,
          interfaceKind: 'desktop',
          grants: [readGrant],
        },
        owner.signal,
      );
      client = connection.client;
      signal = connection.signal;
    } catch (error) {
      if (error instanceof CanopyCloudClientError) throw error;
      throw new RetryableHop(projectError(error, false), 'admission-hop');
    }
    try {
      return await send(client, signal);
    } catch (error) {
      if (error instanceof CanopyClientError) {
        const { code, kind, details } = error.payload;
        if (code === CANOPY_NOT_ADMITTED_CODE) {
          throw new RetryableHop(
            projectError(error, false),
            'lease-not-admitted',
          );
        }
        if (notSent(error)) {
          throw new CanopyCloudClientError(
            'unsupported-capability',
            `${family.noun} request unavailable.`,
          );
        }
        if (
          !details &&
          [
            'invalid_argument',
            'not_found',
            'permission_denied',
            'capability_unavailable',
          ].includes(kind)
        ) {
          throw new CanopyCloudClientError(
            'unsupported-capability',
            `${family.noun} request unavailable.`,
          );
        }
      }
      if (retryableHop(error, signal)) {
        throw new RetryableHop(projectError(error, false), 'daemon-hop');
      }
      throw projectError(error, false);
    }
  };

  for (const wait of READ_RETRY_DELAYS_MS) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof RetryableHop)) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof RetryableHop) throw error.projected;
    throw error;
  }
}

function validateSize(rawPipeline: string): void {
  if (Buffer.byteLength(rawPipeline, 'utf8') > SHARED_PIPELINE_MAX_YAML_BYTES)
    throw new ShareOperationError(
      'unavailable',
      SHARED_PIPELINE_YAML_LIMIT_MESSAGE,
    );
}

type Page = { data: SharedPipelineSummary[]; nextCursor: string | null };

export const sharedPipelineDaemon = {
  listConditional: (
    params: Input<PipelineSharedListParams>,
    etag: string | null,
    snapshot?: string,
  ): Promise<CanopyCloudConditionalResult<Page>> =>
    route(snapshot, { write: false }, async (client, binding, signal) => {
      const reply = await client.query(
        'core.pipeline.shared.list',
        {
          ...params,
          ...(etag && /^[!-~]{1,512}$/.test(etag) && { ifNoneMatch: etag }),
          ...binding,
        },
        { signal },
      );
      if (reply.status === 'not-modified') return reply;
      const { data, nextCursor } = reply;
      return { status: 'fresh', body: { data, nextCursor }, etag: reply.etag };
    }),
  list: async (
    params: Input<PipelineSharedListParams>,
    snapshot?: string,
  ): Promise<Page> => {
    const reply = await sharedPipelineDaemon.listConditional(
      params,
      null,
      snapshot,
    );
    if (reply.status !== 'fresh') throw projectError(undefined, false);
    return reply.body;
  },
  curatedList: (
    params: Input<PipelineCuratedListParams>,
    credential: CapturedCredential,
  ): Promise<CuratedPipelineListResponse | null> =>
    route(undefined, { write: false, credential }, (client, binding, signal) =>
      client
        .query(
          'core.pipeline.curated.list',
          { ...params, ...binding },
          { signal },
        )
        .catch((error: unknown) => {
          const details =
            error instanceof CanopyClientError && error.payload.details;
          if (
            details &&
            typeof details === 'object' &&
            'invalidCloudResult' in details &&
            details.invalidCloudResult === true
          )
            return null;
          throw error;
        }),
    ),
  get: (remoteId: string, snapshot?: string): Promise<SharedPipelineDetail> =>
    route(snapshot, { write: false }, (client, binding, signal) =>
      client.query(
        'core.pipeline.shared.get',
        { remoteId, ...binding },
        { signal },
      ),
    ),
  resolveInstallPin: (
    remoteId: string,
    snapshot?: string,
  ): Promise<PipelineSharedInstallPinResolveResult> =>
    route(snapshot, { write: false }, (client, binding, signal) =>
      client.query(
        'core.pipeline.installPin.resolve',
        { remoteId, ...binding },
        { signal },
      ),
    ),
  verifyInstallPin: (
    remoteId: string,
    installPin: PipelineShareInstallPin,
    snapshot?: string,
  ): Promise<PipelineSharedInstallPinVerifyResult> =>
    route(snapshot, { write: false }, (client, binding, signal) =>
      client.query(
        'core.pipeline.installPin.verify',
        {
          remoteId,
          installPin: {
            pipelineContentHash: installPin.pipelineContentHash,
            distributionMode: installPin.distributionMode,
            ...(installPin.packageDigest !== undefined && {
              packageDigest: installPin.packageDigest,
            }),
          },
          ...binding,
        },
        { signal },
      ),
    ),
  create: (
    params: Input<PipelineSharedCreateParams>,
    snapshot?: string,
  ): Promise<SharedPipelineDetail> => {
    validateSize(params.rawPipeline);
    return route(
      snapshot,
      {
        write: true,
        sizeLimited: true,
        linkOperation: params.link ? 'core.pipeline.shared.create' : undefined,
        prepareDefinitionOwner: !!params.link && 'definitionId' in params.link,
      },
      (client, binding, signal) =>
        client.instruction(
          'core.pipeline.shared.create',
          { ...params, ...binding },
          { signal },
        ),
    );
  },
  update: (
    params: Input<PipelineSharedUpdateParams>,
    snapshot?: string,
  ): Promise<SharedPipelineDetail> => {
    validateSize(params.rawPipeline);
    return route(
      snapshot,
      { write: true, sizeLimited: true },
      (client, binding, signal) =>
        client.instruction(
          'core.pipeline.shared.update',
          { ...params, ...binding },
          { signal },
        ),
    );
  },
  delete: (
    remoteId: string,
    snapshot?: string,
    clearLinks?: PipelineSharedDeleteParams['clearLinks'],
    assertCanSend?: () => void,
  ): Promise<null> =>
    route(
      snapshot,
      {
        write: true,
        linkOperation: clearLinks ? 'core.pipeline.shared.delete' : undefined,
        prepareDefinitionOwner: !!clearLinks,
        assertCanSend,
      },
      (client, binding, signal) =>
        client.instruction(
          'core.pipeline.shared.delete',
          { remoteId, ...binding, ...(clearLinks && { clearLinks }) },
          { signal },
        ),
    ),
  publish: (
    remoteId: string,
    snapshot?: string,
  ): Promise<{ publicShare: SharedPipelinePublicShareInfo }> =>
    route(snapshot, { write: true }, (client, binding, signal) =>
      client.instruction(
        'core.pipeline.shared.publishToPublic',
        { remoteId, ...binding },
        { signal },
      ),
    ),
  revoke: (remoteId: string, snapshot?: string): Promise<null> =>
    route(snapshot, { write: true }, (client, binding, signal) =>
      client.instruction(
        'core.pipeline.shared.revokePublic',
        { remoteId, ...binding },
        { signal },
      ),
    ),
};
