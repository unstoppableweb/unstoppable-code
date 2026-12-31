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
import { ShareOperationError } from '../sharing/share-operation-result';
import { assertPipelineContextSnapshot } from './resource-lanes';

export const DAEMON_PIPELINE_SHARED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };
const owner = new AbortController();
// The desktop Cloud GET budget, for a read the daemon hop itself dropped.
const READ_RETRY_DELAYS_MS = [400, 1_500] as const;
/** Custody answers that refuse the read itself, not a dropped hop. */
const CUSTODY_REFUSALS: ReadonlySet<string> = new Set([
  'permission_denied',
  'capability_unavailable',
  'invalid_argument',
]);

/**
 * An admission step the daemon hop or provisioning lag interrupted. Nothing
 * was sent; a read retries it, a write reports it as a transient failure.
 */
class RetryableHop extends Error {
  constructor(readonly projected: CanopyCloudClientError) {
    super(projected.message);
  }
}

export interface Binding {
  credentialGeneration: number;
  _meta: { expectedCloudAccountId: string };
}
export type Input<P> = Omit<P, keyof Binding>;

/** A hosted share family routed here (CAN-9910): workflows, automations. */
export interface CloudShareRouteFamily {
  code: 'core.pipeline.shared' | 'core.automation.shared';
  noun: 'Workflow' | 'Automation';
  clientInstanceId: string;
  grants: readonly CanopyGrantName[];
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>;
  /** The desktop is signed out, or signed in to another account. */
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

// The direct client saw a validated 401 here: sign in again, never a
// removed workflow (which would turn off background schedules).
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

// Preserve the hosted share classifier, especially the distinction between a
// validated refusal and an indeterminate write after a lost connection.
function projectError(
  error: unknown,
  write: boolean,
  family = PIPELINES,
): CanopyCloudClientError {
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
            : `The ${family.noun.toLowerCase()} service declined the request.`,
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
          `The ${family.noun.toLowerCase()} service is unavailable.`,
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
  if (read.status !== 'ok') throw projectError(undefined, false, family);
  if (!read.entry?.account?.id) throw family.refused();
  const expectedCloudAccountId = read.entry.account.id;
  const digest = cloudAccountCredentialDigest(read.entry.apiKey);
  // CAN-9910: a read made for main's captured credential runs only under
  // that credential, on every attempt; nothing is sent after a switch.
  if (
    credential &&
    (credential.digest !== digest ||
      (credential.accountId !== undefined &&
        credential.accountId !== expectedCloudAccountId))
  )
    // A strict read's switch is a refusal, never an outage its cached page
    // could answer.
    throw credential.strict
      ? family.refused()
      : projectError(undefined, false, family);
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    throw projectError(undefined, false, family);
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
  // Unset while provisioning reconciles or after the hop dropped; custody
  // still tells an expired desktop credential apart from a lag.
  // CAN-9910: a daemon still on another credential is retried; for a
  // strict read, one that outlasts the retries is refused, never an outage
  // a cached page could answer.
  const lagged = (): CanopyCloudClientError =>
    credential?.strict
      ? new CanopyCloudClientError(
          'unsupported-capability',
          `${family.noun} request unavailable.`,
        )
      : projectError(undefined, false, family);
  const admitted = await daemonCloudAccountAdmissionIdentity(client);
  const custody = await client
    .query(
      'core.integration.cloudAccount.custody.get',
      { endpointAuthority },
      { signal },
    )
    .catch((error: unknown) => {
      // CAN-9910: for a strict read, a custody refusal (not a dropped hop)
      // is final, never an outage, so no cached page answers for it.
      if (
        credential?.strict &&
        error instanceof CanopyClientError &&
        CUSTODY_REFUSALS.has(error.payload.kind)
      )
        throw new CanopyCloudClientError(
          'unsupported-capability',
          `${family.noun} request unavailable.`,
        );
      throw new RetryableHop(projectError(error, false, family));
    });
  // Unavailable custody (locked or unreadable credential storage) is an
  // outage even when an expired session is also recorded.
  if (custody.state !== 'active')
    throw new RetryableHop(projectError(undefined, false, family));
  // A credential other than the desktop's (mid-rotation) is a lag, whatever
  // its expiry; only the desktop's own credential can be expired.
  if (
    custody.endpointAuthority !== endpointAuthority ||
    custody.credentialDigest !== digest ||
    custody.credentialGeneration === null
  )
    throw new RetryableHop(lagged());
  if (custody.sessionExpired) throw sessionExpired();
  // Provisioning can lag a desktop account switch: retry later, the
  // desktop's own account decides access.
  if (admitted !== expectedCloudAccountId) throw new RetryableHop(lagged());
  const stillCurrent = (): boolean => {
    const current = peekCanopyCloudAccount();
    return (
      current?.account?.id === expectedCloudAccountId &&
      cloudAccountCredentialDigest(current.apiKey) === digest
    );
  };
  // Access is removed only when the account itself changed; a same-account
  // credential renewal is a lag, never a lost workflow.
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

/** A request the daemon refused before any cloud call (or never received). */
function notSent(error: CanopyClientError): boolean {
  const { details } = error.payload;
  const http =
    details && typeof details === 'object' && !Array.isArray(details)
      ? details
      : {};
  if (typeof http.httpStatus === 'number' || http.networkFailure === true)
    return false;
  // A schema refusal is decided before dispatch. Of the uncoded exhaustion
  // refusals, only the encoder's size cap is; a closed connection may have
  // handed the request over already.
  return (
    error.payload.kind === 'invalid_argument' ||
    (error.payload.kind === 'resource_exhausted' &&
      oversizedMessage(error.payload.message))
  );
}

function oversizedMessage(message: string): boolean {
  return /exceeds the \d+-byte cap/.test(message);
}

/** A params refusal that names the definition, or the transport size cap. */
function definitionTooLarge(error: CanopyClientError): boolean {
  if (oversizedMessage(error.payload.message)) return true;
  const { details } = error.payload;
  return JSON.stringify(details ?? null).includes('"rawPipeline"');
}

/** A daemon hop failure (no cloud answer, no daemon refusal) a read may retry. */
function retryableHop(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || !(error instanceof CanopyClientError)) return false;
  const { kind, code, details } = error.payload;
  return (
    code === undefined &&
    details === undefined &&
    (kind === 'unavailable' || kind === 'deadline_exceeded')
  );
}

interface RouteOptions {
  write: boolean;
  /** create/update: a refusal before send is the hosted YAML size limit. */
  sizeLimited?: boolean;
  /** The credential main captured for this read; admission must match it. */
  credential?: CapturedCredential;
  linkOperation?: 'core.pipeline.shared.create' | 'core.pipeline.shared.delete';
  prepareDefinitionOwner?: boolean;
}

/** Main's captured credential: its digest and, when known, its account. */
export interface CapturedCredential {
  digest: string;
  accountId?: string;
  /**
   * CAN-9910: a switch, a refused custody read or a custody lag that
   * outlasts the retries is a refusal, never an outage, for a read whose
   * caller would otherwise answer it from a cached page.
   */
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
  // CAN-9910: a strict read keeps a custody lag it saw on an earlier
  // attempt, so a hop dropped on a later one never turns it into an outage.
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
    if (error instanceof RetryableHop) throw lag ?? error.projected;
    throw error;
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
    // A lease reconnecting or a custody read the hop dropped: nothing was
    // sent, so a read keeps its retry budget.
    if (!write) throw new RetryableHop(projectError(error, false, family));
    throw projectError(error, false, family);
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
  // CAN-9910: a strict read whose captured credential no longer holds is
  // refused, never an outage a cached page could answer.
  const moved = (sent: boolean): Error =>
    credential?.strict
      ? family.refused()
      : projectError(undefined, sent, family);
  if (!stillCurrent()) throw moved(false);
  let result: T;
  try {
    result = await send(client, binding, signal);
  } catch (error) {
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
          // A local clear failure must not keep the deleted workflow's chat alive.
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
      // The daemon's account moved off the one admitted: access is removed
      // only when the desktop's own sign-in moved too; otherwise it is a lag.
      if (code === `${family.code}.accountMismatch`) {
        if (!sameAccount()) throw family.refused();
        const reason =
          details && typeof details === 'object' && !Array.isArray(details)
            ? details.authorizationRefusal
            : undefined;
        if (reason === 'session-expired') throw sessionExpired();
        // CAN-9910: a strict read whose credential moved on the same account
        // (a renewal, a refusal not yet durable) retries as a lag and ends as
        // a refusal, never an outage its cached page could answer.
        if (credential?.strict)
          throw new RetryableHop(
            new CanopyCloudClientError(
              'unsupported-capability',
              `${family.noun} request unavailable.`,
            ),
          );
        throw projectError(undefined, false, family);
      }
      if (code === `${family.code}.hostUnattached`)
        throw projectError(error, false, family);
      // Refused before admission (no live lease): nothing ran. A read retries
      // on a fresh lease; an expired lease is never a missing capability.
      if (code === CANOPY_NOT_ADMITTED_CODE) {
        if (!write) throw new RetryableHop(projectError(error, false, family));
        throw projectError(error, false, family);
      }
      // Refused before any cloud call: nothing was written. For a definition
      // this is the hosted size limit, never a lost publish.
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
      // A bare refusal is final for a read. A write is only known unsent when
      // it was refused before admission: a lease fenced after dispatch also
      // answers a bare refusal, so its outcome stays unknown.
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
      throw new RetryableHop(projectError(error, false, family));
    throw projectError(error, write, family);
  }
  if (write) noteCloudWriteSent();
  if (!stillCurrent()) throw moved(write);
  return result;
}

/**
 * Unauthenticated read over the daemon's public-shares Cloud transport: no
 * Cloud account credential or custody check is required, so public share
 * inspection works while signed out as well as signed in (CAN-9910).
 */
export async function routePublicRead<T>(
  send: (client: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
  family: CloudShareRouteFamily,
  readGrant: CanopyGrantName,
): Promise<T> {
  const attempt = async (): Promise<T> => {
    if (!family.platforms[hostPlatformOperatingSystem()]) {
      throw projectError(undefined, false, family);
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
        throw projectError(undefined, false, family);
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
      throw new RetryableHop(projectError(error, false, family));
    }
    try {
      return await send(client, signal);
    } catch (error) {
      if (error instanceof CanopyClientError) {
        const { code, kind, details } = error.payload;
        if (code === CANOPY_NOT_ADMITTED_CODE) {
          throw new RetryableHop(projectError(error, false, family));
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
        throw new RetryableHop(projectError(error, false, family));
      }
      throw projectError(error, false, family);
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
  /** One lane page, conditional on the lane's last ETag. */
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
  /**
   * One curated catalog page (CAN-9910); main keeps the page cache. An
   * invalid Cloud page the daemon refused is null, never a network error, so
   * main's stale and remembered-revision fallbacks stay closed for it.
   */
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
  /** CAN-9910: the current install pin of a shared workflow. */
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
  /** CAN-9910: whether a schedule's pin is still the shared workflow's. */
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
  ): Promise<null> =>
    route(
      snapshot,
      {
        write: true,
        linkOperation: clearLinks ? 'core.pipeline.shared.delete' : undefined,
        prepareDefinitionOwner: !!clearLinks,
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
