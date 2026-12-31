import type {
  PlatformOperatingSystem,
  RuntimeModule,
  RuntimeService,
} from '@canopy/core-runtime';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { createDaemonBotsShareImporter } from './bots-share-import';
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

/*
 * CAN-9910: Share, Publish update and Stop sharing of a custom Bot on
 * core-daemon (`core.bots.share.*`). The daemon is the share record's one
 * writer: its per-Bot share queue holds every share write, and the daemon's
 * archive and delete wait in it. Cloud calls run under the daemon's own
 * Cloud-account authority (CAN-6997): the credential never leaves the
 * daemon, a validated 401 retires it, and a signed-out or unreadable account
 * sends nothing.
 */

const BOTS_API = '/api/v1/bots';
/** The cloud client's bound for a share call, as main's client has it. */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Rule R-B (CAN-9628): the Share dialog's read is a bounded dialog read,
 * 4 s per attempt and 8 s in all, retries included, as main's client reads.
 */
const DIALOG_READ_ATTEMPT_TIMEOUT_MS = 4_000;
const DIALOG_READ_DEADLINE_MS = 8_000;
/** A read retries a gateway error or a lost connection, as main's does. */
const READ_RETRY_DELAYS_MS = [400, 1_500] as const;
/** A reply carries a Bot document (at most SHARED_BOT_MAX_BYTES) and its row. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
/**
 * CAN-9947: every reply that carries a Bot document is served at this
 * version; without it, the server serves an image as the default mark.
 */
const READER_HEADERS = {
  [SHARED_BOT_READER_VERSION_HEADER]: String(SHARED_BOT_READER_VERSION),
};

/**
 * A cloud call that failed, as main's cloud client reports one: the HTTP
 * status (none for a network failure or timeout), and the cloud's own
 * words and code when its JSON body had them.
 */
export class DaemonBotShareCloudError
  extends Error
  implements BotShareCloudError
{
  constructor(
    message: string,
    readonly status?: number,
    readonly isValidatedServerError = false,
    readonly serverCode?: string,
    /** No answer came (a lost connection or a timeout): a read may retry. */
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

/**
 * One operation's credential (CAN-9525 R2): the daemon's account record as
 * it was read at the operation's start. Never sent to a client: it stays in
 * the daemon and is only used for this module's own cloud calls.
 */
export interface DaemonBotShareCredential {
  readonly account: { readonly id: string };
  readonly apiKey: string;
  readonly credentialGeneration: number;
  readonly probe: ReturnType<CloudAccountAuthority['beginProbe']>;
  /** Invalidation epoch captured when this credential was resolved. */
  readonly accountEpoch?: number;
  /**
   * When the operation began resolving this credential (epoch ms): the
   * dialog read's deadline counts from here, the account read included.
   */
  readonly startedAt?: number;
  /**
   * A guest credential: its Labs choices are the device's local ones, not
   * the account's. Absent counts as a signed-in account.
   */
  readonly guest?: boolean;
}

/**
 * The Labs check `send()` makes for each request, for the credential it is
 * about to send: Bots on, as the daemon's live Labs holds it for that
 * credential's account.
 */
export interface DaemonBotShareLabsGate {
  isEnabled(credential: DaemonBotShareCredential): boolean;
  refresh(
    credential: DaemonBotShareCredential,
    endsAt?: number,
  ): Promise<boolean>;
}

/**
 * The authority's settled read, given up at `endsAt` (epoch ms): a queue
 * held by another account operation can't hold a bounded read past its
 * deadline, and a read that completes later admits nothing. Null when the
 * deadline came first.
 */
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
      authority.read({ settleMutations: true }).catch(
        (): CloudAccountAuthorityRead => ({
          kind: 'unavailable',
          reason: 'unavailable',
        }),
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits for `work` until `endsAt` (epoch ms) at most; `work` runs on. */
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
    // The authority's own decision, a refusal not yet durable included.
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
  // Never the cause's text: it can carry the request.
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

/** The cloud's own words and code from a JSON error body, if any. */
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

/**
 * A shared Bot row as the state machine reads it: its id, revision and
 * content hash. The rest is the cloud's, as main's client takes it.
 */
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

/** The shared Bot API on the daemon's own cloud endpoint and authority. */
export function createDaemonBotShareClient(
  cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>,
  cloud: DaemonCloudEndpoint,
  labs: DaemonBotShareLabsGate,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
  getAccountEpoch?: () => number,
): BotShareClient<DaemonBotShareCredential> {
  /**
   * Rule Z, at the send itself: settle and read the account first, then
   * refresh the Labs gate last, keeping the account/custody invalidation watch
   * armed continuously until `fetcher(...)` is synchronously invoked so no
   * await sits between the final authority/Labs check and request initiation.
   * A refusal here sent nothing, so it carries a 4xx status without the
   * cloud's words: the state machine reads it as a definite refusal and puts
   * its record back.
   */
  async function send(
    path: string,
    credential: DaemonBotShareCredential,
    init: {
      readonly method?: string;
      readonly body?: unknown;
      readonly reader?: boolean;
      readonly attemptMs?: number;
      /** The whole read's end (epoch ms), its admission included. */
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
      // A bounded read's admission waits on the account queue only until
      // its deadline: past it, no answer in time, and nothing is sent.
      const current: CloudAccountAuthorityRead | null =
        init.endsAt === undefined
          ? await cloudAccount.authority.read({ settleMutations: true }).catch(
              (): CloudAccountAuthorityRead => ({
                kind: 'unavailable',
                reason: 'unavailable',
              }),
            )
          : await readAccountBy(cloudAccount.authority, init.endsAt);
      if (current === null) throw noAnswerInTime();
      const enabled = await labs
        .refresh(credential, init.endsAt)
        .catch((): boolean => false);
      // The credential this operation read is still the current, live one:
      // a key replaced since (even for the same account), an effective
      // credential refusal (expired session, rejected or forbidden provenance),
      // or an account/custody invalidation sends nothing. Checked before the
      // Labs answer, so an account change never reads as Bots off.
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
      // Synchronous final check with zero awaits before starting `fetcher(...)`.
      if (wasInvalidated())
        throw new DaemonBotShareCloudError(
          'The cloud account changed. Try again.',
          401,
        );
      if (!labs.isEnabled(credential))
        throw new DaemonBotShareCloudError("Bots aren't available.", 403);
      // The probe fence for this request's answer, taken as it is sent: a
      // probe result that landed before the send can't make its 401 stale.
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
    // A 401: the cloud refused this credential. It is retired for the
    // generation this call used, as the daemon's other cloud calls do; a
    // later sign-in replaces it. The authority withdraws it at once; a
    // bounded read waits for its durable write only until the read's
    // deadline, and the write itself still lands after.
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
    // CAN-6997, as the Cloud account request port: a reply whose request id,
    // status text or body (raw or decoded) echoes the credential is no answer
    // and carries none of it out. An echoing 401 is still retired and stays a
    // definite 401 refusal, with no cloud words.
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
      // The reply was cut off or timed out: no answer, so a read may retry.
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

  /**
   * A read, retried on a gateway error or no answer (main's client rule);
   * `endsAt` bounds every attempt, admission and wait together.
   */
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
  // Rule R4: every write tied to a reviewed version goes to the reviewed route.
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
          // Counted from the operation's start: its account read is in it.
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
        // Never the reviewed revision in its place: only a server that
        // checked the reviewed version under its row lock answers one.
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

/** Never reached: with no Cloud, every operation reads as signed out. */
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
  /**
   * The daemon's own Labs service, read live before each Cloud request:
   * the gate's file is main's mirror of it and can lag a Bots off. Bots
   * counts as on only for the credential's own account, once that
   * account's choices are known.
   */
  readonly labs: Pick<
    LabsExperimentsService,
    'isExperimentEnabledForAccount' | 'retryChoiceLoadForAccount'
  >;
  readonly cloudAccount: Pick<DaemonCloudAccountServices, 'authority'>;
  /** Null when this build has no Cloud (local-only): signed out, always. */
  readonly cloud: DaemonCloudEndpoint | null;
  readonly dataRoot?: string;
  readonly os?: PlatformOperatingSystem;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly fetch?: typeof globalThis.fetch;
}

export interface DaemonBotsShareWrites {
  readonly module: RuntimeModule;
  /** The same per-Bot queue, for the daemon's archive and delete. */
  readonly handlers: BotShareHandlers<BotShareCall>;
}

/**
 * Composes the share state machine on B1's settings store (the share
 * record's one writer), its Labs gate and lifecycle probe, and the daemon's
 * Cloud-account authority. Electron main builds the copy Share sends (it
 * reads main's Automations) and passes it in each call.
 */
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
  // Each request (a read's retries included) also needs the live Labs
  // service on for the credential's own account with its choices known.
  // Labs moves to a new account asynchronously, so right after a switch it
  // can still hold the previous account; that, choices still loading, a
  // failed load with nothing cached, or a service that can't be read counts
  // as off and sends nothing.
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
      // Refresh the mirror after any wait, then check live Labs again at send.
      return (await gate.refresh()) && liveOn(credential);
    },
  };
  const handlers = createBotShareHandlers<
    BotShareCall,
    DaemonBotShareCredential
  >({
    // Only main's proven owner connection holds the share grant, and main
    // admits only its own app windows before it asks.
    isTrustedSender: () => true,
    isEnabled: gate.isEnabled,
    build: (_botId, include, call) =>
      Promise.resolve().then(() => builtForCall(call, include)),
    readSettings: (botId) => core.settings.read(botId),
    lifecycleProbe: () => core.home.customBotLifecycleProbe(),
    // Rule Z: the record is every check's first read, so the Labs gate is
    // read again here, and the write admission that follows sees a Bots
    // off that main mirrored while the call waited or read the cloud.
    readShareForCleanup: async (botId) => {
      await gate.refresh();
      return core.settings.readShareForCleanup(botId);
    },
    updateSettings: (botId, patch, settingsOptions) =>
      core.settings.update(botId, patch, settingsOptions),
    recordShare: (botId, share, recordOptions) =>
      core.settings.recordShare(botId, share, recordOptions),
    // Rule D: read once per operation. Signed out, an expired session, an
    // effectively refused credential or no account id sends nothing; custody
    // that can't be read fails the call.
    resolveCredential: async () => {
      // No Cloud in this build: as main's signed-out read, nothing is sent.
      if (cloud === null) return null;
      const startedAt = Date.now();
      const startingEpoch = accountEpoch;
      const probe = authority.beginProbe();
      // Bounded as the dialog read is (rule R-B): an account queue held past
      // the deadline is an unavailable account, never a late credential.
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
