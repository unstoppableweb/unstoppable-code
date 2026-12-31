import type {
  PlatformOperatingSystem,
  RuntimeModule,
  RuntimeService,
} from '@canopy/core-runtime';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  createDaemonBotsShareImporter,
  openDaemonBotUpdateReader,
} from './bots-share-import';
import {
  createBotShareHandlers,
  type BotShareClient,
  type BotShareCloudError,
  type BotShareHandlers,
} from '@canopy/core-runtime/node/bots/share/handlers';
import {
  builtForCall,
  coreBotShareErrorClasses,
  createCoreBotsShareModule,
  type BotShareCall,
} from '@canopy/core-runtime/node/bots/share/module';
import {
  applyCloudAccountHeader,
  echoes,
  echoesDecoded,
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountAuthority,
  type CloudAccountAuthorityRead,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { LabsExperimentsService } from '@canopy/core-runtime/node/labs';
import {
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
  type PublishSharedBotPublicShareResponse,
  type ReviewedSharedBotVersion,
  type SharedBotDetail,
} from '@canopy/protocol/bots';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import type { DaemonBotsCoreBundle } from './bots';

const BOTS_API = '/api/v1/bots';
const REQUEST_TIMEOUT_MS = 15_000;
const DIALOG_READ_ATTEMPT_TIMEOUT_MS = 4_000;
const DIALOG_READ_DEADLINE_MS = 8_000;
const READ_RETRY_DELAYS_MS = [400, 1_500] as const;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const READER_HEADERS = {
  [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
};

export class DaemonBotShareCloudError
  extends Error
  implements BotShareCloudError
{
  constructor(
    message: string,
    readonly status?: number,
    readonly isValidatedServerError = false,
    readonly serverCode?: string,
    readonly noAnswer = false,
  ) {
    super(message);
    this.name = 'CanopyCloudClientError';
  }
}

function isRetryableRead(error: unknown): boolean {
  if (!(error instanceof DaemonBotShareCloudError)) return false;
  if (error.status === undefined) return error.noAnswer;
  return error.status === 502 || error.status === 503 || error.status === 504;
}

export interface DaemonBotShareCredential {
  readonly account: { readonly id: string };
  readonly apiKey: string;
  readonly credentialGeneration: number;
  readonly probe: ReturnType<CloudAccountAuthority['beginProbe']>;
  readonly accountEpoch?: number;
  readonly startedAt?: number;
  readonly guest?: boolean;
}

export interface DaemonBotShareLabsGate {
  isEnabled(credential: DaemonBotShareCredential): boolean;
  refresh(
    credential: DaemonBotShareCredential,
    endsAt?: number,
  ): Promise<boolean>;
}

async function readAccountBy(
  authority: Pick<CloudAccountAuthority, 'read'>,
  endsAt: number,
): Promise<CloudAccountAuthorityRead | null> {
  const left = endsAt - Date.now();
  if (left <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), left);
  });
  try {
    return await Promise.race([
      authority
        .read({ settleMutations: true })
        .catch((): CloudAccountAuthorityRead => ({
          kind: 'unavailable',
          reason: 'unavailable',
        })),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function settledBy(
  work: Promise<unknown>,
  endsAt: number,
): Promise<void> {
  const left = endsAt - Date.now();
  if (left <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function noAnswerInTime(): DaemonBotShareCloudError {
  return new DaemonBotShareCloudError(
    'The cloud didn’t answer in time.',
    undefined,
    false,
    undefined,
    true,
  );
}

function isCredentialRefused(
  read: Extract<CloudAccountAuthorityRead, { kind: 'ok' }>,
): boolean {
  return (
    read.credentialRefused === true ||
    read.sessionExpired ||
    read.provenance?.credential === 'rejected' ||
    read.provenance?.credential === 'forbidden'
  );
}

function isCredentialAdmitted(
  current: CloudAccountAuthorityRead,
  credential: DaemonBotShareCredential,
): boolean {
  return (
    current.kind === 'ok' &&
    !isCredentialRefused(current) &&
    current.credentialGeneration === credential.credentialGeneration &&
    hasCloudAccountCredential(current.record) &&
    current.record.accountId === credential.account.id &&
    current.record.apiKey === credential.apiKey
  );
}

function toTransportError(cause: unknown): DaemonBotShareCloudError {
  return new DaemonBotShareCloudError(
    cause instanceof Error && cause.name === 'TimeoutError'
      ? 'The cloud didn’t answer in time.'
      : 'Couldn’t reach the cloud.',
    undefined,
    false,
    undefined,
    true,
  );
}

async function boundedText(
  response: Response,
  limit: number,
): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function errorBody(text: string | null): {
  readonly message?: string;
  readonly code?: string;
} {
  if (!text) return {};
  try {
    const payload: unknown = JSON.parse(text);
    if (!isRecord(payload)) return {};
    const root = payload;
    const nested = isRecord(root.error) ? root.error : undefined;
    const message =
      typeof root.error === 'string'
        ? root.error
        : typeof nested?.message === 'string'
          ? nested.message
          : undefined;
    const code =
      typeof nested?.code === 'string'
        ? nested.code
        : typeof root.code === 'string'
          ? root.code
          : undefined;
    return {
      ...(message !== undefined && message.trim().length > 0
        ? { message }
        : {}),
      ...(code !== undefined ? { code } : {}),
    };
  } catch {
    return {};
  }
}

function parsedOrNull(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSharedBotDetail(value: unknown): value is SharedBotDetail {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.contentHash === 'string'
  );
}

function isPublishedLink(
  value: unknown,
): value is PublishSharedBotPublicShareResponse {
  return (
    isRecord(value) &&
    isRecord(value.publicShare) &&
    typeof value.publicShare.externalId === 'string' &&
    (value.botUpdatedAt === undefined ||
      value.botUpdatedAt === null ||
      typeof value.botUpdatedAt === 'string')
  );
}

export function createDaemonBotShareClient(
  cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>,
  cloud: DaemonCloudEndpoint,
  labs: DaemonBotShareLabsGate,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
  getAccountEpoch?: () => number,
): BotShareClient<DaemonBotShareCredential> {
  async function send(
    path: string,
    credential: DaemonBotShareCredential,
    init: {
      readonly method?: string;
      readonly body?: unknown;
      readonly reader?: boolean;
      readonly attemptMs?: number;
      readonly endsAt?: number;
    } = {},
  ): Promise<unknown> {
    const method = init.method ?? 'GET';
    let accountInvalidated = false;
    const expectedEpoch =
      getAccountEpoch === undefined
        ? undefined
        : (credential.accountEpoch ?? getAccountEpoch());
    const markInvalidated = (): void => {
      accountInvalidated = true;
    };
    const stopAccountWatch =
      getAccountEpoch === undefined
        ? cloudAccount.authority.onAccountChanged(markInvalidated)
        : undefined;
    const stopCustodyWatch =
      getAccountEpoch === undefined
        ? cloudAccount.authority.onCustodyInvalidated?.(markInvalidated)
        : undefined;
    const wasInvalidated = (): boolean =>
      accountInvalidated ||
      (getAccountEpoch !== undefined && getAccountEpoch() !== expectedEpoch);
    let responsePromise: Promise<Response>;
    let requestProbe: DaemonBotShareCredential['probe'];
    try {
      if (wasInvalidated())
        throw new DaemonBotShareCloudError(
          'The cloud account changed. Try again.',
          401,
        );
      const current: CloudAccountAuthorityRead | null =
        init.endsAt === undefined
          ? await cloudAccount.authority
              .read({ settleMutations: true })
              .catch((): CloudAccountAuthorityRead => ({
                kind: 'unavailable',
                reason: 'unavailable',
              }))
          : await readAccountBy(cloudAccount.authority, init.endsAt);
      if (current === null) throw noAnswerInTime();
      const enabled = await labs
        .refresh(credential, init.endsAt)
        .catch((): boolean => false);
      if (wasInvalidated() || !isCredentialAdmitted(current, credential))
        throw new DaemonBotShareCloudError(
          'The cloud account changed. Try again.',
          401,
        );
      if (!enabled || !labs.isEnabled(credential))
        throw new DaemonBotShareCloudError("Bots aren't available.", 403);
      const left =
        init.endsAt === undefined
          ? Number.POSITIVE_INFINITY
          : init.endsAt - Date.now();
      if (left <= 0) throw noAnswerInTime();
      const timeoutMs = Math.min(init.attemptMs ?? REQUEST_TIMEOUT_MS, left);
      const headers = new Headers({
        Accept: 'application/json',
        ...(init.reader ? READER_HEADERS : {}),
      });
      applyCloudAccountHeader(headers, credential.apiKey);
      const hasBody = init.body !== undefined;
      if (hasBody) headers.set('Content-Type', 'application/json');
      const body = hasBody ? JSON.stringify(init.body) : undefined;
      if (wasInvalidated())
        throw new DaemonBotShareCloudError(
          'The cloud account changed. Try again.',
          401,
        );
      if (!labs.isEnabled(credential))
        throw new DaemonBotShareCloudError("Bots aren't available.", 403);
      requestProbe = cloudAccount.authority.beginProbe();
      try {
        responsePromise = Promise.resolve(
          fetcher(`${cloud.baseUrl}${path}`, {
            method,
            headers,
            signal: AbortSignal.timeout(timeoutMs),
            ...(body !== undefined ? { body } : {}),
            redirect: 'error',
          }),
        );
      } catch (cause) {
        throw toTransportError(cause);
      }
    } finally {
      stopAccountWatch?.();
      stopCustodyWatch?.();
    }
    let response: Response;
    try {
      response = await responsePromise;
    } catch (cause) {
      throw toTransportError(cause);
    }
    const retire401 = async (): Promise<void> => {
      const retired = cloudAccount.authority
        .recordCredentialRejected(
          credential.credentialGeneration,
          'rejected',
          requestProbe,
        )
        .catch(() => undefined);
      if (init.endsAt === undefined) await retired;
      else await settledBy(retired, init.endsAt);
    };
    const echoed = (text: string | null | undefined): boolean =>
      echoes(text, credential.apiKey);
    const invalidReply = (): DaemonBotShareCloudError =>
      new DaemonBotShareCloudError('The cloud’s reply wasn’t valid.');
    const refuseEcho = async (): Promise<never> => {
      void response.body?.cancel().catch(() => undefined);
      if (response.status !== 401) throw invalidReply();
      await retire401();
      throw new DaemonBotShareCloudError('HTTP 401: Unauthorized', 401);
    };
    if (
      echoed(response.headers.get('x-request-id')) ||
      echoed(response.headers.get('request-id')) ||
      echoed(response.statusText)
    )
      return refuseEcho();
    if (response.status < 200 || response.status > 299) {
      const contentType = response.headers.get('content-type') ?? '';
      const text = contentType.toLowerCase().includes('application/json')
        ? await boundedText(response, MAX_ERROR_BYTES).catch(() => null)
        : (void response.body?.cancel().catch(() => undefined), null);
      if (echoed(text) || echoesDecoded(parsedOrNull(text), credential.apiKey))
        return refuseEcho();
      const { message, code } = errorBody(text);
      const validated = message !== undefined;
      if (response.status === 401 && validated) await retire401();
      const statusLine = `${response.status} ${response.statusText}`.trim();
      throw new DaemonBotShareCloudError(
        `HTTP ${response.status}: ${message ?? statusLine}`,
        response.status,
        validated,
        code,
      );
    }
    if (response.status === 204) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await boundedText(response, MAX_REPLY_BYTES).catch(() => {
      throw new DaemonBotShareCloudError(
        'Couldn’t read the cloud’s reply.',
        undefined,
        false,
        undefined,
        true,
      );
    });
    if (text === null)
      throw new DaemonBotShareCloudError('The cloud’s reply was too large.');
    if (text.trim().length === 0) return null;
    if (echoed(text)) return refuseEcho();
    let reply: unknown;
    try {
      reply = JSON.parse(text);
    } catch {
      throw invalidReply();
    }
    if (echoesDecoded(reply, credential.apiKey)) return refuseEcho();
    return reply;
  }

  async function read(
    path: string,
    credential: DaemonBotShareCredential,
    bounds: { readonly attemptMs?: number; readonly endsAt?: number } = {},
  ): Promise<unknown> {
    const endsAt = bounds.endsAt ?? null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await send(path, credential, {
          reader: true,
          ...(bounds.attemptMs === undefined
            ? {}
            : { attemptMs: bounds.attemptMs }),
          ...(endsAt === null ? {} : { endsAt }),
        });
      } catch (error) {
        const delay = READ_RETRY_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          !isRetryableRead(error) ||
          (endsAt !== null && Date.now() + delay >= endsAt)
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  const botPath = (sharedBotId: string): string =>
    `${BOTS_API}/${encodeURIComponent(sharedBotId)}`;
  const reviewedPath = (path: string): string => `${path}/reviewed`;
  const detail = (value: unknown): SharedBotDetail => {
    if (!isSharedBotDetail(value))
      throw new DaemonBotShareCloudError('The cloud’s reply wasn’t valid.');
    return value;
  };

  return {
    get: async (sharedBotId, credential) =>
      detail(await read(botPath(sharedBotId), credential)),
    readState: async (sharedBotId, credential) =>
      detail(
        await read(botPath(sharedBotId), credential, {
          attemptMs: DIALOG_READ_ATTEMPT_TIMEOUT_MS,
          endsAt:
            (credential.startedAt ?? Date.now()) + DIALOG_READ_DEADLINE_MS,
        }),
      ),
    create: async (body, credential) =>
      detail(
        await send(`${BOTS_API}/keyed`, credential, {
          method: 'POST',
          body,
          reader: true,
        }),
      ),
    update: async (sharedBotId, body, credential) =>
      detail(
        await send(reviewedPath(botPath(sharedBotId)), credential, {
          method: 'PUT',
          body,
          reader: true,
        }),
      ),
    publishPublic: async (sharedBotId, reviewed, credential) => {
      const body: ReviewedSharedBotVersion = {
        expectedContentHash: reviewed.contentHash,
        expectedUpdatedAt: reviewed.updatedAt,
        expectedPublicShareId: reviewed.publicShareId,
      };
      const response = await send(
        reviewedPath(`${botPath(sharedBotId)}/public-share`),
        credential,
        { method: 'POST', body },
      );
      if (!isPublishedLink(response))
        throw new DaemonBotShareCloudError('The cloud’s reply wasn’t valid.');
      return {
        publicShare: response.publicShare,
        revision: response.botUpdatedAt ?? null,
      };
    },
    remove: async (sharedBotId, credential) => {
      await send(botPath(sharedBotId), credential, { method: 'DELETE' });
    },
    fence: async (createKey, credential) => {
      await send(
        `${BOTS_API}/keyed/${encodeURIComponent(createKey)}`,
        credential,
        { method: 'DELETE' },
      );
    },
  };
}

const noCloud = (): Promise<never> =>
  Promise.reject(new DaemonBotShareCloudError('This build has no cloud.'));
const NO_CLOUD_CLIENT: BotShareClient<DaemonBotShareCredential> = {
  get: noCloud,
  readState: noCloud,
  create: noCloud,
  update: noCloud,
  publishPublic: noCloud,
  remove: noCloud,
  fence: noCloud,
};

export interface DaemonBotsShareWritesOptions {
  readonly botsBundle: Pick<
    DaemonBotsCoreBundle,
    'core' | 'gate' | 'provisionPrimary'
  >;
  readonly labs: Pick<
    LabsExperimentsService,
    'isExperimentEnabledForAccount' | 'retryChoiceLoadForAccount'
  >;
  readonly cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly dataRoot?: string;
  readonly os?: PlatformOperatingSystem;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly fetch?: typeof globalThis.fetch;
}

export interface DaemonBotsShareWrites {
  readonly openUpdateReader: (
    liveEnabled: () => boolean,
  ) => ReturnType<typeof openDaemonBotUpdateReader>;
  readonly module: RuntimeModule;
  readonly handlers: BotShareHandlers<BotShareCall>;
}

export function createDaemonBotsShareWrites(
  options: DaemonBotsShareWritesOptions,
): DaemonBotsShareWrites {
  const { core, gate } = options.botsBundle;
  const { authority } = options.cloudAccount;
  const cloud = options.cloud;
  let accountEpoch = 0;
  const onAccountInvalidated = (): void => {
    accountEpoch += 1;
  };
  const stopAccountWatch =
    cloud === null
      ? undefined
      : authority.onAccountChanged(onAccountInvalidated);
  const stopCustodyWatch =
    cloud === null
      ? undefined
      : authority.onCustodyInvalidated?.(onAccountInvalidated);
  const getAccountEpoch = (): number => accountEpoch;
  const liveOn = (credential: DaemonBotShareCredential): boolean => {
    try {
      return options.labs.isExperimentEnabledForAccount(
        BOTS_EXPERIMENT_ID,
        credential.guest === true ? null : credential.account.id,
      );
    } catch {
      return false;
    }
  };
  const requestGate: DaemonBotShareLabsGate = {
    isEnabled: (credential) => gate.isEnabled() && liveOn(credential),
    refresh: async (credential, endsAt) => {
      const retry = credential.guest
        ? undefined
        : options.labs.retryChoiceLoadForAccount(credential.account.id);
      if (retry)
        await settledBy(retry, endsAt ?? Date.now() + REQUEST_TIMEOUT_MS);
      return (await gate.refresh()) && liveOn(credential);
    },
  };
  const handlers = createBotShareHandlers<
    BotShareCall,
    DaemonBotShareCredential
  >({
    isTrustedSender: () => true,
    isEnabled: gate.isEnabled,
    build: (_botId, include, call) =>
      Promise.resolve().then(() => builtForCall(call, include)),
    readSettings: (botId) => core.settings.read(botId),
    lifecycleProbe: () => core.home.customBotLifecycleProbe(),
    readShareForCleanup: async (botId) => {
      await gate.refresh();
      return core.settings.readShareForCleanup(botId);
    },
    updateSettings: (botId, patch, settingsOptions) =>
      core.settings.update(botId, patch, settingsOptions),
    recordShare: (botId, share, recordOptions) =>
      core.settings.recordShare(botId, share, recordOptions),
    resolveCredential: async () => {
      if (cloud === null) return null;
      const startedAt = Date.now();
      const startingEpoch = accountEpoch;
      const probe = authority.beginProbe();
      const read = await readAccountBy(
        authority,
        startedAt + DIALOG_READ_DEADLINE_MS,
      );
      if (read === null || read.kind === 'unavailable')
        throw new Error('Couldn’t read the cloud account. Try again.');
      if (read.kind !== 'ok' || !hasCloudAccountCredential(read.record))
        return null;
      if (isCredentialRefused(read) || read.record.accountId === null)
        return null;
      if (accountEpoch !== startingEpoch)
        throw new DaemonBotShareCloudError(
          'The cloud account changed. Try again.',
          401,
        );
      return {
        account: { id: read.record.accountId },
        apiKey: read.record.apiKey,
        guest: isGuestCloudAccount(read.record),
        credentialGeneration: read.credentialGeneration,
        probe,
        accountEpoch: startingEpoch,
        startedAt,
      };
    },
    client:
      cloud === null
        ? NO_CLOUD_CLIENT
        : createDaemonBotShareClient(
            options.cloudAccount,
            cloud,
            requestGate,
            options.fetch,
            getAccountEpoch,
          ),
    webUrl: (path) =>
      cloud === null
        ? null
        : `${cloud.baseUrl}${path.startsWith('/') ? path : `/${path}`}`,
    errors: coreBotShareErrorClasses(DaemonBotShareCloudError),
  });
  const importer =
    options.dataRoot !== undefined && options.os !== undefined
      ? createDaemonBotsShareImporter({
          dataRoot: options.dataRoot,
          os: options.os,
          botsBundle: options.botsBundle,
          cloudAccount: options.cloudAccount,
          cloud,
          ...(options.owner && { owner: options.owner }),
          ...(options.fetch && { fetch: options.fetch }),
        })
      : undefined;
  const baseModule = createCoreBotsShareModule(handlers, {
    refreshEnabled: gate.refresh,
    ...(importer && { importer }),
  });
  const stopWatches: RuntimeService = {
    name: 'daemon.bots.share.accountWatch',
    plane: 'core',
    required: false,
    stop: {
      6: (): void => {
        accountEpoch += 1;
        stopAccountWatch?.();
        stopCustodyWatch?.();
      },
    },
  };
  return {
    openUpdateReader: (liveEnabled) =>
      openDaemonBotUpdateReader(options, getAccountEpoch, liveEnabled),
    module:
      cloud === null
        ? baseModule
        : {
            ...baseModule,
            services: [...(baseModule.services ?? []), stopWatches],
          },
    handlers,
  };
}
