import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isBotProvisionable } from '@canopy/core-runtime/node/bots/registry-store';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  BotRegistryError,
  checkSharedBotDocumentInstallable,
  createFilePendingImportStore,
  createSharedBotImporter,
  localSharedBotPromptModelFields,
  passesSharedBotWorkflowGate,
  sharedBotCloudId,
  validateSharedBotRoutineCreateRequest,
  writeBotFileAtomically,
  type BotCreateInput,
  type FetchedSharedBot,
  type SharedBotFetchFailureStatus,
  type SharedBotImporter,
  type SharedBotPluginsOnComputer,
} from '@canopy/core-runtime/node/bots';
import type { LocalBotUpdateReader } from '@canopy/core-runtime/node/bots/shared-updates-module';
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
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import { publicShareSnapshotApiPath } from '@canopy/protocol';
import {
  serializeSharedBotForHash,
  validateSharedBotDocument,
  SHARED_BOT_READER_VERSION,
  SHARED_BOT_READER_VERSION_HEADER,
} from '@canopy/protocol/bots';
import type {
  SharedBotPluginOutcome,
  SharedBotSource,
} from '@canopy/protocol/bots/share-desktop';
import {
  canopyJsonObjectSchemaWithin,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  WorkerPipelineOwnerRequestSchema,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  getShareablePluginRefKey,
  samePluginName,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_OWNER_SCOPE = 'core:bots';
const BOTS_API = '/api/v1/bots';
const REQUEST_TIMEOUT_MS = 15_000;
const ACCOUNT_READ_DEADLINE_MS = 8_000;
const OWNER_REQUEST_DEADLINE_MS = 30_000;
const OWNER_INSTALL_PLUGINS_DEADLINE_MS = 120_000;
const READ_RETRY_DELAYS_MS = [400, 1_500] as const;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const READER_HEADERS = {
  [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
};

class DaemonBotImportFetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly missingCredential = false,
    readonly noAnswer = false,
  ) {
    super(message);
    this.name = 'DaemonBotImportFetchError';
  }
}

const fetchFailureStatus: SharedBotFetchFailureStatus = (error) => {
  if (!(error instanceof DaemonBotImportFetchError)) return null;
  if (error.missingCredential) return 'missing_credential';
  return error.status ?? null;
};

type ShareImportOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  {
    action:
      | 'owner.bots.shareImport.resolvePlugins'
      | 'owner.bots.shareImport.recordSharedRefs'
      | 'owner.bots.shareImport.installPlugins'
      | 'owner.bots.shareImport.createRoutine'
      | 'owner.bots.shareImport.workflow';
  }
>;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

async function readAccountBounded(
  authority: Pick<CloudAccountAuthority, 'read'>,
  settleMutations: boolean,
): Promise<CloudAccountAuthorityRead | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ACCOUNT_READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([
      authority
        .read({ settleMutations })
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

function parsedOrNull(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function errorBodyMessage(text: string | null): string | undefined {
  const payload = parsedOrNull(text);
  if (!isRecord(payload)) return undefined;
  if (typeof payload.error === 'string' && payload.error.trim().length > 0) {
    return payload.error;
  }
  if (
    isRecord(payload.error) &&
    typeof payload.error.message === 'string' &&
    payload.error.message.trim().length > 0
  ) {
    return payload.error.message;
  }
  return undefined;
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof DaemonBotImportFetchError)) return false;
  if (error.status === undefined) return error.noAnswer;
  return error.status === 502 || error.status === 503 || error.status === 504;
}

function formatPersonAccount(
  baseUrl: string,
  accountId: string | null,
  apiKey: string,
): string {
  const trimmed = accountId?.trim() ?? '';
  return `${baseUrl}\u0000${
    trimmed === '' ? `key:${sha256(apiKey)}` : `account:${trimmed}`
  }`;
}

function selectedPluginRefs(
  selected: ReadonlyArray<{
    readonly ref: ShareablePluginRef;
    readonly selection: {
      readonly kind: 'skill' | 'plugin';
      readonly pluginName?: string;
    };
  }>,
): ShareablePluginRef[] {
  return selected.flatMap(({ ref, selection }) =>
    ref.type === 'skill' ||
    selection.pluginName === undefined ||
    samePluginName(ref.plugin_name, selection.pluginName)
      ? []
      : [{ ...ref, plugin_name: selection.pluginName }],
  );
}

const wireRoutineRequestSchema = canopyJsonObjectSchemaWithin(256 * 1024);

function toWireRoutineRequest(
  request: object,
): ReturnType<typeof wireRoutineRequestSchema.parse> {
  const parsed: unknown = JSON.parse(JSON.stringify(request));
  return wireRoutineRequestSchema.parse(parsed);
}

type ShareFetcher = typeof globalThis.fetch;

export interface DaemonBotsShareImporterOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly fetch?: ShareFetcher;
  readonly ownerRequestDeadlineMs?: number;
  readonly installPluginsDeadlineMs?: number;
  readonly now?: () => Date;
}

interface PersonCredential {
  readonly account: string;
  readonly accountId: string | null;
  readonly apiKey: string;
  readonly credentialGeneration: number;
}

type ShareCloudOptions = Pick<
  DaemonBotsShareImporterOptions,
  'cloudAccount' | 'cloud' | 'fetch'
>;

function shareTransport(
  options: ShareCloudOptions,
  settleMutations: () => boolean,
  update?: {
    readonly assertCurrent: () => Promise<void>;
    readonly beforeSend: (credential: PersonCredential) => void;
  },
): {
  resolvePersonCredential: () => Promise<PersonCredential | null>;
  currentAccount: () => Promise<string | null>;
  fetchSharedBot: (source: SharedBotSource) => Promise<FetchedSharedBot>;
} {
  const { authority } = options.cloudAccount;
  const cloud = options.cloud;
  const fetcher = options.fetch ?? globalThis.fetch;
  const resolvePersonCredential =
    async (): Promise<PersonCredential | null> => {
      if (cloud === null) return null;
      const read = await readAccountBounded(authority, settleMutations());
      if (read === null || read.kind !== 'ok') return null;
      if (
        read.record === null ||
        isCredentialRefused(read) ||
        isGuestCloudAccount(read.record) ||
        !hasCloudAccountCredential(read.record)
      ) {
        return null;
      }
      const apiKey = read.record.apiKey.trim();
      if (apiKey.length === 0) return null;
      return {
        account: formatPersonAccount(
          cloud.baseUrl,
          read.record.accountId,
          apiKey,
        ),
        accountId: read.record.accountId,
        apiKey: read.record.apiKey,
        credentialGeneration: read.credentialGeneration,
      };
    };

  const currentAccount = async (): Promise<string | null> =>
    (await resolvePersonCredential())?.account ?? null;

  const fetchJsonWithRetries = async (
    sendAttempt: () => Promise<unknown>,
  ): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
      if (update) await update.assertCurrent();
      try {
        return await sendAttempt();
      } catch (error) {
        if (!isRetryable(error) || attempt >= READ_RETRY_DELAYS_MS.length) {
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, READ_RETRY_DELAYS_MS[attempt]),
        );
      }
    }
  };

  const fetchPublicShare = async (
    linkId: string,
  ): Promise<FetchedSharedBot> => {
    if (cloud === null) {
      throw new DaemonBotImportFetchError('Cloud is not configured.');
    }
    const path = publicShareSnapshotApiPath(cloud.apiNamespace, 'bot', linkId);
    const body = await fetchJsonWithRetries(async () => {
      let response: Response;
      try {
        response = await fetcher(`${cloud.baseUrl}${path}`, {
          method: 'GET',
          headers: new Headers({
            Accept: 'application/json',
            ...READER_HEADERS,
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: 'error',
        });
      } catch {
        throw new DaemonBotImportFetchError(
          'Couldn’t reach the cloud.',
          undefined,
          false,
          true,
        );
      }
      if (response.status < 200 || response.status > 299) {
        const contentType = response.headers.get('content-type') ?? '';
        const text = contentType.toLowerCase().includes('application/json')
          ? await boundedText(response, MAX_ERROR_BYTES).catch(() => null)
          : (void response.body?.cancel().catch(() => undefined), null);
        const msg = errorBodyMessage(text);
        throw new DaemonBotImportFetchError(
          msg ?? `HTTP ${response.status}`,
          response.status,
        );
      }
      const text = await boundedText(response, MAX_REPLY_BYTES).catch(() => {
        throw new DaemonBotImportFetchError(
          'Couldn’t read the cloud’s reply.',
          undefined,
          false,
          true,
        );
      });
      if (text === null) {
        throw new DaemonBotImportFetchError('The cloud’s reply was too large.');
      }
      const parsed = parsedOrNull(text);
      if (parsed === null) {
        throw new DaemonBotImportFetchError('The cloud’s reply wasn’t valid.');
      }
      return parsed;
    });
    if (
      !isRecord(body) ||
      typeof body.externalId !== 'string' ||
      typeof body.contentHash !== 'string' ||
      !('bot' in body)
    ) {
      throw new DaemonBotImportFetchError('The cloud’s reply wasn’t valid.');
    }
    return {
      source: { kind: 'public', externalId: body.externalId, linkId },
      document: body.bot,
      contentHash: body.contentHash,
      authorUsername:
        typeof body.authorUsername === 'string' ? body.authorUsername : null,
      reader: null,
    };
  };

  const fetchScopedShare = async (
    source: Extract<SharedBotSource, { kind: 'shared' }>,
  ): Promise<FetchedSharedBot> => {
    if (cloud === null) {
      throw new DaemonBotImportFetchError(
        'Log in to read this shared Bot.',
        undefined,
        true,
      );
    }
    const credential = await resolvePersonCredential();
    if (credential === null) {
      throw new DaemonBotImportFetchError(
        'Log in to read this shared Bot.',
        undefined,
        true,
      );
    }
    const path = `${BOTS_API}/${encodeURIComponent(source.sharedBotId)}`;
    const body = await fetchJsonWithRetries(async () => {
      let invalidated = false;
      const markInvalidated = (): void => {
        invalidated = true;
      };
      const stopAccount = authority.onAccountChanged(markInvalidated);
      const stopCustody = authority.onCustodyInvalidated?.(markInvalidated);
      let responsePromise: Promise<Response>;
      let requestProbe: ReturnType<CloudAccountAuthority['beginProbe']>;
      try {
        if (invalidated) {
          throw new DaemonBotImportFetchError(
            'The cloud account changed.',
            401,
          );
        }
        const current = await readAccountBounded(authority, settleMutations());
        if (
          invalidated ||
          current === null ||
          current.kind !== 'ok' ||
          current.record === null ||
          isCredentialRefused(current) ||
          isGuestCloudAccount(current.record) ||
          !hasCloudAccountCredential(current.record) ||
          current.credentialGeneration !== credential.credentialGeneration ||
          current.record.apiKey !== credential.apiKey ||
          (update && current.record.accountId !== credential.accountId)
        ) {
          throw new DaemonBotImportFetchError(
            'The cloud account changed.',
            401,
          );
        }
        const headers = new Headers({
          Accept: 'application/json',
          ...READER_HEADERS,
        });
        applyCloudAccountHeader(headers, credential.apiKey);
        if (invalidated) {
          throw new DaemonBotImportFetchError(
            'The cloud account changed.',
            401,
          );
        }
        update?.beforeSend(credential);
        requestProbe = authority.beginProbe();
        try {
          responsePromise = Promise.resolve(
            fetcher(`${cloud.baseUrl}${path}`, {
              method: 'GET',
              headers,
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              redirect: 'error',
            }),
          );
        } catch {
          throw new DaemonBotImportFetchError(
            'Couldn’t reach the cloud.',
            undefined,
            false,
            true,
          );
        }
      } finally {
        stopAccount();
        stopCustody?.();
      }
      let response: Response;
      try {
        response = await responsePromise;
      } catch {
        throw new DaemonBotImportFetchError(
          'Couldn’t reach the cloud.',
          undefined,
          false,
          true,
        );
      }
      const retire401 = async (): Promise<void> => {
        await authority
          .recordCredentialRejected(
            credential.credentialGeneration,
            'rejected',
            requestProbe,
          )
          .catch(() => undefined);
      };
      const echoed = (value: string | null | undefined): boolean =>
        echoes(value, credential.apiKey);
      const refuseEcho = async (): Promise<never> => {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401) {
          await retire401();
          throw new DaemonBotImportFetchError('HTTP 401: Unauthorized', 401);
        }
        throw new DaemonBotImportFetchError('The cloud’s reply wasn’t valid.');
      };
      if (
        echoed(response.headers.get('x-request-id')) ||
        echoed(response.headers.get('request-id')) ||
        echoed(response.statusText)
      ) {
        return refuseEcho();
      }
      if (response.status < 200 || response.status > 299) {
        const contentType = response.headers.get('content-type') ?? '';
        const text = contentType.toLowerCase().includes('application/json')
          ? await boundedText(response, MAX_ERROR_BYTES).catch(() => null)
          : (void response.body?.cancel().catch(() => undefined), null);
        if (
          echoed(text) ||
          echoesDecoded(parsedOrNull(text), credential.apiKey)
        ) {
          return refuseEcho();
        }
        const msg = errorBodyMessage(text);
        if (response.status === 401 && msg !== undefined) {
          await retire401();
        }
        throw new DaemonBotImportFetchError(
          msg ?? `HTTP ${response.status}`,
          response.status,
        );
      }
      const text = await boundedText(response, MAX_REPLY_BYTES).catch(() => {
        throw new DaemonBotImportFetchError(
          'Couldn’t read the cloud’s reply.',
          undefined,
          false,
          true,
        );
      });
      if (text === null) {
        throw new DaemonBotImportFetchError('The cloud’s reply was too large.');
      }
      if (echoed(text)) return refuseEcho();
      const parsed = parsedOrNull(text);
      if (parsed === null) {
        throw new DaemonBotImportFetchError('The cloud’s reply wasn’t valid.');
      }
      if (echoesDecoded(parsed, credential.apiKey)) return refuseEcho();
      return parsed;
    });
    if (
      !isRecord(body) ||
      (update && body.id !== source.sharedBotId) ||
      typeof body.contentHash !== 'string' ||
      !('bot' in body)
    ) {
      throw new DaemonBotImportFetchError('The cloud’s reply wasn’t valid.');
    }
    return {
      source,
      document: body.bot,
      contentHash: body.contentHash,
      authorUsername: null,
      reader: credential.account,
    };
  };

  const fetchSharedBot = (source: SharedBotSource): Promise<FetchedSharedBot> =>
    source.kind === 'public'
      ? fetchPublicShare(source.linkId ?? source.externalId)
      : fetchScopedShare(source);

  return { resolvePersonCredential, currentAccount, fetchSharedBot };
}

export async function openDaemonBotUpdateReader(
  options: ShareCloudOptions & {
    readonly botsBundle: Pick<DaemonBotsCoreBundle, 'core' | 'gate'>;
  },
  getAccountEpoch: () => number,
  liveEnabled: () => boolean,
): Promise<LocalBotUpdateReader> {
  const { core, gate } = options.botsBundle;
  const epoch = getAccountEpoch();
  const changed = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'The Cloud account changed. Check for updates again.',
      retry: { kind: 'never' },
    });
  const checkGate = (): void => {
    if (getAccountEpoch() !== epoch) throw changed();
    if (!gate.isEnabled() || !liveEnabled())
      throw new BotRegistryError('experiment_off');
  };
  const identity = (
    credential: PersonCredential,
  ): { key: string; accountKey: string } => {
    const accountKey = sha256(credential.account);
    return {
      key: `${accountKey}:${credential.credentialGeneration}:${epoch}`,
      accountKey,
    };
  };
  const readIdentity = async (): Promise<ReturnType<typeof identity>> => {
    const credential = await transport.resolvePersonCredential();
    if (getAccountEpoch() !== epoch) throw changed();
    if (!credential)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'No Cloud account is available. Log in to check shared Bots.',
        retry: { kind: 'never' },
      });
    checkGate();
    return identity(credential);
  };
  const assertCurrent = async (): Promise<void> => {
    await gate.refresh();
    if ((await readIdentity()).key !== key) throw changed();
  };
  const transport = shareTransport(options, () => true, {
    assertCurrent,
    beforeSend: (credential) => {
      checkGate();
      if (identity(credential).key !== key) throw changed();
    },
  });
  const { key, accountKey } = await readIdentity();
  return {
    key,
    assertCurrent,
    cloud: {
      currentAccount: () => Promise.resolve(accountKey),
      cloudStatus: (error) => {
        const status = fetchFailureStatus(error);
        return status === 'missing_credential' || status === 401
          ? 'login'
          : (status ?? undefined);
      },
      fetch: async (source, botId) => {
        WorkerPipelineOwnerRequestSchema.parse({
          action: 'owner.bots.share.read',
          botId,
          source,
        });
        const installed = (await core.settings.read(botId)).installedFrom;
        if (!installed || !sameSource(installed.source, source))
          throw new Error('This Bot was not added from that share.');
        const fetched = await transport.fetchSharedBot(installed.source);
        await assertCurrent();
        const checked = validateSharedBotDocument(fetched.document);
        if (
          sharedBotCloudId(fetched.source) !== sharedBotCloudId(source) ||
          !checked.ok ||
          sha256(serializeSharedBotForHash(checked.document)) !==
            fetched.contentHash
        )
          throw new Error('The shared Bot does not match its version.');
        return {
          contentHash: fetched.contentHash,
          reader: fetched.reader === null ? null : sha256(fetched.reader),
        };
      },
    },
  };
}

function sameSource(a: SharedBotSource, b: SharedBotSource): boolean {
  return a.kind === 'shared'
    ? b.kind === 'shared' && a.sharedBotId === b.sharedBotId
    : b.kind === 'public' &&
        a.externalId === b.externalId &&
        a.linkId === b.linkId;
}

export function createDaemonBotsShareImporter(
  options: DaemonBotsShareImporterOptions,
): SharedBotImporter {
  const { core, gate, provisionPrimary } = options.botsBundle;
  const { authority } = options.cloudAccount;
  const cloud = options.cloud;
  const owner = options.owner;
  const ownerDeadlineMs =
    options.ownerRequestDeadlineMs ?? OWNER_REQUEST_DEADLINE_MS;
  const installPluginsDeadlineMs =
    options.installPluginsDeadlineMs ?? OWNER_INSTALL_PLUGINS_DEADLINE_MS;
  let inAccountFenceDepth = 0;

  const syncDirectory = async (directoryPath: string): Promise<void> => {
    await flushDirectory(directoryPath, { os: options.os });
  };

  const pendingImports = createFilePendingImportStore({
    filePath: () => join(options.dataRoot, 'bot-imports-pending.json'),
    writeAtomically: (filePath, contents) =>
      writeBotFileAtomically(filePath, contents, {
        mode: 0o600,
        durable: true,
        syncDirectory,
      }),
  });

  const raiseOwner = async (
    request: ShareImportOwnerRequest,
    deadlineMs: number,
  ): Promise<WorkerPipelineOwnerResult | null> => {
    if (
      !owner ||
      !owner.ownerSubscribed() ||
      !owner.broker.servesOwner(
        request.action,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[request.action],
      )
    ) {
      return null;
    }
    const deadline = AbortSignal.timeout(deadlineMs);
    let settlement: Awaited<
      ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
    >;
    try {
      settlement = await owner.broker.raiseOwner(
        {
          requestId: randomUUID(),
          executionId: BOT_OWNER_SCOPE,
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          request,
        },
        deadline,
      );
    } catch (error) {
      if (
        error instanceof PipelineHostUnavailableError ||
        !owner.ownerSubscribed() ||
        deadline.aborted
      ) {
        return null;
      }
      throw error;
    }
    if (settlement.result.status !== 'owner') {
      const message =
        settlement.result.status === 'failure' && settlement.result.message
          ? settlement.result.message
          : `Desktop owner failed request ${request.action}.`;
      throw new Error(message);
    }
    return settlement.result.value;
  };

  const fetcher = options.fetch ?? globalThis.fetch;
  const { resolvePersonCredential, currentAccount, fetchSharedBot } =
    shareTransport(options, () => inAccountFenceDepth === 0);

  const botResumable = async (botId: BotId): Promise<boolean> =>
    (await core.visibility.readVisibleBots()).some(
      (bot) => bot.botId === botId && bot.archive === undefined,
    );

  const listInstalledFrom = async (): Promise<
    Array<{ botId: BotId; source: SharedBotSource; archived: boolean }>
  > => {
    const copies: Array<{
      botId: BotId;
      source: SharedBotSource;
      archived: boolean;
    }> = [];
    for (const bot of await core.visibility.readVisibleBots()) {
      if (bot.kind !== 'custom' || bot.botId === APP_ADVISOR_BOT_ID) continue;
      const { installedFrom } = await core.settings.readForArchive(bot.botId, {
        strictRead: true,
        strictProvenance: true,
      });
      if (installedFrom !== null) {
        copies.push({
          botId: bot.botId,
          source: installedFrom.source,
          archived: bot.archive !== undefined,
        });
      }
    }
    return copies;
  };

  const createBot = async (request: {
    readonly idempotencyKey: string;
    readonly name: string;
    readonly description: string | null;
    readonly glyph?: BotCreateInput['glyph'];
    readonly pins: readonly string[];
  }): Promise<
    | {
        readonly ok: true;
        readonly bot: Awaited<
          ReturnType<typeof core.visibility.projectVisible>
        >;
      }
    | {
        readonly ok: false;
        readonly reason:
          | 'name_conflict'
          | 'invalid_input'
          | 'unknown_project'
          | 'experiment_off'
          | 'storage_failed'
          | 'offline';
      }
  > => {
    const receiptScope = sha256(
      `local-desktop-user\0bots.import:${request.idempotencyKey}`,
    );
    const fingerprintInput = {
      name: request.name,
      description: request.description,
      ...(request.glyph === undefined ? {} : { glyph: request.glyph }),
      pins: [...request.pins],
    };
    const receipt = {
      scope: receiptScope,
      fingerprint: sha256(stableStringify(fingerprintInput) ?? 'null'),
    };
    const input: BotCreateInput = {
      name: request.name,
      description: request.description,
      ...(request.glyph === undefined ? {} : { glyph: request.glyph }),
      pins: [...request.pins],
    };
    let record: Awaited<ReturnType<typeof core.store.create>>;
    try {
      record = await core.store.create(input, receipt);
    } catch (error) {
      if (error instanceof BotRegistryError) {
        if (
          error.reason === 'name_conflict' ||
          error.reason === 'invalid_input' ||
          error.reason === 'unknown_project' ||
          error.reason === 'experiment_off'
        ) {
          return { ok: false, reason: error.reason };
        }
        return { ok: false, reason: 'storage_failed' };
      }
      return { ok: false, reason: 'offline' };
    }
    try {
      if (isBotProvisionable(core.store, record.botId)) {
        await core.home.scaffoldNewCustomBotHome(record.botId);
        if (provisionPrimary) {
          await provisionPrimary(record, new AbortController().signal);
        }
      }
    } catch {
      return { ok: false, reason: 'offline' };
    }
    return { ok: true, bot: await core.visibility.projectVisible(record) };
  };

  const reportInstalled = async (install: {
    readonly source: SharedBotSource;
    readonly audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION';
    readonly account: string;
  }): Promise<void> => {
    if (cloud === null) return;
    const credential = await resolvePersonCredential();
    if (credential === null || credential.account !== install.account) return;
    const headers = new Headers({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    applyCloudAccountHeader(headers, credential.apiKey);
    const body = JSON.stringify({
      entityType: 'BOT',
      eventType: 'INSTALLED',
      audience: install.audience,
      entityExternalId: sharedBotCloudId(install.source),
    });
    try {
      const response = await fetcher(
        `${cloud.baseUrl}/api/v1/${cloud.apiNamespace}/share-events/desktop-handoff`,
        {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: 'error',
        },
      );
      void response.body?.cancel().catch(() => undefined);
    } catch {}
  };

  const resolvePlugins = async (
    refs: readonly ShareablePluginRef[],
  ): Promise<SharedBotPluginsOnComputer | null> => {
    if (refs.length === 0) {
      return { missingRefs: [], uninstallableRefs: [], present: [] };
    }
    const answer = await raiseOwner(
      { action: 'owner.bots.shareImport.resolvePlugins', refs: [...refs] },
      ownerDeadlineMs,
    );
    if (answer === null) return null;
    if (answer.kind !== 'bots.shareImport.resolvePlugins') {
      throw new Error(
        'Unexpected owner response for owner.bots.shareImport.resolvePlugins.',
      );
    }
    return answer.plugins;
  };

  const recordSharedRefs = async (
    refs: readonly ShareablePluginRef[],
  ): Promise<void> => {
    if (refs.length === 0) return;
    const answer = await raiseOwner(
      { action: 'owner.bots.shareImport.recordSharedRefs', refs: [...refs] },
      ownerDeadlineMs,
    );
    if (answer === null) {
      throw new Error('Desktop owner is unavailable to record shared refs.');
    }
    if (answer.kind !== 'bots.shareImport.recordSharedRefs') {
      throw new Error(
        'Unexpected owner response for owner.bots.shareImport.recordSharedRefs.',
      );
    }
  };

  const installPlugins = async (
    refs: readonly ShareablePluginRef[],
  ): Promise<readonly SharedBotPluginOutcome[]> => {
    if (refs.length === 0) return [];
    const answer = await raiseOwner(
      { action: 'owner.bots.shareImport.installPlugins', refs: [...refs] },
      installPluginsDeadlineMs,
    );
    if (answer === null) {
      return refs.map((ref) => ({
        key: getShareablePluginRefKey(ref),
        outcome: 'failed' as const,
        reason: 'install_failed' as const,
      }));
    }
    if (answer.kind !== 'bots.shareImport.installPlugins') {
      throw new Error(
        'Unexpected owner response for owner.bots.shareImport.installPlugins.',
      );
    }
    return answer.outcomes;
  };

  const createRoutine = async (
    request: object,
    key: {
      readonly importKey: string;
      readonly sharedRoutineId: string;
      readonly turnOn?: true;
    },
  ): Promise<'saved' | 'labs_off' | 'refused'> => {
    const answer = await raiseOwner(
      {
        action: 'owner.bots.shareImport.createRoutine',
        request: toWireRoutineRequest(request),
        key: {
          importKey: key.importKey,
          sharedRoutineId: key.sharedRoutineId,
          ...(key.turnOn === true ? { turnOn: true as const } : {}),
        },
      },
      ownerDeadlineMs,
    );
    if (answer === null) {
      throw new Error('Desktop owner is unavailable to create shared routine.');
    }
    if (answer.kind !== 'bots.shareImport.createRoutine') {
      throw new Error(
        'Unexpected owner response for owner.bots.shareImport.createRoutine.',
      );
    }
    return answer.outcome;
  };

  const raiseWorkflow = async (
    call: Extract<
      ShareImportOwnerRequest,
      { action: 'owner.bots.shareImport.workflow' }
    >['call'],
  ): Promise<
    Extract<
      WorkerPipelineOwnerResult,
      { kind: 'bots.shareImport.workflow' }
    >['result']
  > => {
    const answer = await raiseOwner(
      { action: 'owner.bots.shareImport.workflow', call },
      ownerDeadlineMs,
    );
    if (answer === null) {
      throw new Error('Desktop owner is unavailable for workflow routine.');
    }
    if (answer.kind !== 'bots.shareImport.workflow') {
      throw new Error(
        'Unexpected owner response for owner.bots.shareImport.workflow.',
      );
    }
    return answer.result;
  };

  return createSharedBotImporter({
    isEnabled: gate.isEnabled,
    refreshEnabled: gate.refresh,
    currentAccount,
    withAccountFence: (operation) =>
      authority.withAccountFence(async () => {
        inAccountFenceDepth += 1;
        try {
          return await operation();
        } finally {
          inAccountFenceDepth -= 1;
        }
      }),
    pendingImports,
    botResumable,
    fetch: fetchSharedBot,
    fetchFailureStatus,
    checkInstallable: checkSharedBotDocumentInstallable,
    listInstalledFrom,
    createBot,
    readInstructions: (botId) => core.home.readCustomBotInstructions(botId),
    saveInstructions: async (botId, request) => {
      const saved = await core.home.saveCustomBotInstructions(botId, request);
      core.emitEvent({ kind: 'settings_changed', botId });
      return saved;
    },
    flushInstructions: (botId) =>
      core.home.flushCustomBotInstructionsDurably(botId),
    updateSettings: async (botId, patch) => {
      const updated = await core.settings.update(botId, patch, {
        durable: true,
      });
      core.emitEvent({ kind: 'settings_changed', botId });
      return updated;
    },
    createRoutine,
    workflowRoutines: {
      hasRoutine: async (key) => {
        const result = await raiseWorkflow({
          op: 'hasRoutine',
          key: {
            importKey: key.importKey,
            sharedRoutineId: key.sharedRoutineId,
          },
        });
        if (result.op !== 'hasRoutine') {
          throw new Error('Unexpected workflow hasRoutine answer.');
        }
        return result.exists;
      },
      readPipeline: async (pipelineId) => {
        const result = await raiseWorkflow({ op: 'readPipeline', pipelineId });
        if (result.op !== 'readPipeline') {
          throw new Error('Unexpected workflow readPipeline answer.');
        }
        return result.pipeline === null
          ? null
          : {
              rawContent: result.pipeline.rawContent,
              owner: result.pipeline.owner,
            };
      },
      savePipeline: async ({ pipelineId, name, rawContent }) => {
        const result = await raiseWorkflow({
          op: 'savePipeline',
          pipelineId,
          name,
          rawContent,
        });
        if (result.op !== 'savePipeline') {
          throw new Error('Unexpected workflow savePipeline answer.');
        }
      },
      claimPipeline: async (key, pipelineId) => {
        const result = await raiseWorkflow({
          op: 'claimPipeline',
          key: {
            importKey: key.importKey,
            sharedRoutineId: key.sharedRoutineId,
          },
          pipelineId,
        });
        if (result.op !== 'claimPipeline') {
          throw new Error('Unexpected workflow claimPipeline answer.');
        }
      },
    },
    passesGate: passesSharedBotWorkflowGate,
    validateCreateRequest: validateSharedBotRoutineCreateRequest,
    localPromptModelFields: localSharedBotPromptModelFields,
    selectedPluginRefs,
    resolvePlugins,
    recordSharedRefs,
    installPlugins,
    reportInstalled,
    now: options.now ?? ((): Date => new Date()),
  });
}
