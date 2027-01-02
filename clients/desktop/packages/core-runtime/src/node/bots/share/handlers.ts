import { createHash, randomUUID } from 'node:crypto';
import {
  botSharePath,
  screenSharedBotContent,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  sharedBotSecretMessage,
  SHARED_BOT_SECRET_DETECTED_CODE,
  type CreateSharedBotBody,
  type KeyedCreateSharedBotBody,
  type ReviewedUpdateSharedBotBody,
  type SharedBotDetail,
  type SharedBotDocument,
  type SharedBotPublicShareInfo,
  type SharedBotSummary,
  validateSharedBotDocument,
} from '@canopy/protocol/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  type BotSharePublishRequest,
  BotSharePublishRequestSchema,
  BotShareRecordRequestSchema,
  BotShareRetryLinkRequestSchema,
  BotShareStateRequestSchema,
  BotShareStopRequestSchema,
} from '@canopy/protocol/canopy-core';
import { isUuid } from '@canopy/protocol/uuid';
import type {
  BotShareExclusionView,
  BotShareFailureReason,
  BotShareInclude,
  BotSharePublishResponse,
  BotShareRecordState,
  BotShareState,
  BotShareStopResponse,
  BotShareView,
} from '@canopy/protocol/bots/share-desktop';
import { isErrnoException } from '../../type-guards';
import type {
  BotHomeAvailabilityOptions,
  BotHomeUnavailableError,
  BotSettingsFile,
  BotSettingsPatch,
  BotShareCleanupRead,
  BotShareRecord,
  BotShareRecordOptions,
} from '../bot-home';

export interface BuiltSharedBotDocument {
  readonly document: SharedBotDocument;
  readonly excluded: readonly BotShareExclusionView[];
}

export interface BotShareCredential {
  readonly account?: { readonly id: string };
}

export interface BotShareCloudError extends Error {
  readonly status?: number;
  readonly isValidatedServerError: boolean;
  readonly serverCode?: string;
}

export interface BotShareClient<Credential> {
  get: (
    sharedBotId: string,
    credential: Credential,
  ) => Promise<SharedBotDetail>;
  readState: (
    sharedBotId: string,
    credential: Credential,
  ) => Promise<SharedBotDetail>;
  create: (
    body: KeyedCreateSharedBotBody,
    credential: Credential,
  ) => Promise<SharedBotDetail>;
  update: (
    sharedBotId: string,
    body: ReviewedUpdateSharedBotBody,
    credential: Credential,
  ) => Promise<SharedBotDetail>;
  publishPublic: (
    sharedBotId: string,
    reviewed: {
      readonly contentHash: string;
      readonly updatedAt: string;
      readonly publicShareId: string | null;
    },
    credential: Credential,
  ) => Promise<PublishedPublicLink>;
  remove: (sharedBotId: string, credential: Credential) => Promise<void>;
  fence: (createKey: string, credential: Credential) => Promise<void>;
}

export interface PublishedPublicLink {
  readonly publicShare: SharedBotPublicShareInfo;
  readonly revision: string | null;
}

type ErrorClass<T extends Error> = abstract new (...args: never[]) => T;

const stateRequestSchema = BotShareStateRequestSchema;
const recordRequestSchema = BotShareRecordRequestSchema;
const publishRequestSchema = BotSharePublishRequestSchema;
const retryLinkRequestSchema = BotShareRetryLinkRequestSchema;
const stopRequestSchema = BotShareStopRequestSchema;

export interface BotShareHandlerDependencies<
  Event,
  Credential extends BotShareCredential,
> {
  isTrustedSender: (event: Event) => boolean;
  isEnabled: () => boolean;
  build: (
    botId: BotId,
    include: BotShareInclude,
    event: Event,
  ) => Promise<BuiltSharedBotDocument>;
  readSettings: (botId: BotId) => Promise<BotSettingsFile>;
  lifecycleProbe: () => Promise<
    (botId: BotId) => 'unknown_bot' | 'archived' | null
  >;
  readShareForCleanup: (botId: BotId) => Promise<BotShareCleanupRead>;
  updateSettings: (
    botId: BotId,
    patch: BotSettingsPatch,
    options?: BotHomeAvailabilityOptions,
  ) => Promise<BotSettingsFile>;
  recordShare: (
    botId: BotId,
    share: BotShareRecord | null,
    options?: BotShareRecordOptions,
  ) => Promise<BotSettingsFile>;
  resolveCredential: () => Promise<Credential | null>;
  client: BotShareClient<Credential>;
  webUrl: (path: string) => string | null;
  errors: BotShareErrorClasses;
}

export interface BotShareErrorClasses {
  readonly BotHomeUnavailableError: typeof BotHomeUnavailableError;
  readonly BotShareNotAllowedError: ErrorClass<Error>;
  readonly BotShareSettingsUnreadableError: ErrorClass<Error>;
  readonly CanopyCloudClientError: ErrorClass<BotShareCloudError>;
}

function contentHash(built: BuiltSharedBotDocument): string {
  return createHash('sha256')
    .update(serializeSharedBotForHash(built.document))
    .digest('hex');
}

function cloudStatusIn(
  errors: BotShareErrorClasses,
  error: unknown,
): number | undefined {
  return error instanceof errors.CanopyCloudClientError
    ? error.status
    : undefined;
}

function failure(
  reason: BotShareFailureReason,
  message: string,
): { ok: false; reason: BotShareFailureReason; message: string } {
  return { ok: false, reason, message };
}

function errorMessageIn(errors: BotShareErrorClasses, error: unknown): string {
  if (
    error instanceof errors.CanopyCloudClientError &&
    error.isValidatedServerError
  )
    return error.message.replace(/^HTTP \d{3}: /, '');
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'Something went wrong. Try again.';
}

const OTHER_ACCOUNT_MESSAGE =
  'This Bot was shared from another account. Log in to that account to change or stop its sharing.';
const UNCONFIRMED_MESSAGE =
  'Couldn’t confirm this Bot’s shared copy is gone, so it still counts as shared. This account may have lost access to it. Open Share to try again or forget this share.';
const CONTENT_CHANGED_MESSAGE =
  'This Bot changed since you opened Share. Review it again.';
const SIGNED_OUT_MESSAGE = 'Log in to share Bots.';
const EXPERIMENT_OFF_MESSAGE = "Bots aren't available.";
const MALFORMED_SHARE_RECORD = Symbol('malformed share record');
const HELD_SHARE = Symbol('the share this computer holds');
const CHANGED_ELSEWHERE_MESSAGE = 'Changed elsewhere. Review again.';
const LINK_UNCONFIRMED_MESSAGE =
  'Shared, but couldn’t confirm its public link is for the version you reviewed. Close and reopen Share.';
const NOT_PUBLIC_MESSAGE =
  'This Bot isn’t shared with a public link anymore. Close and reopen Share.';
const SHARE_STATE_UNREADABLE_MESSAGE =
  'Couldn’t read whether this Bot is shared, so sharing wasn’t stopped. Anyone it was shared with may still have it.';
const SHARE_RECORD_UNREADABLE_MESSAGE =
  'Couldn’t read whether this Bot is shared, so nothing was shared.';
const OLDER_CLOUD_MESSAGE =
  'The cloud can’t take this change yet, so nothing was changed. Try again later.';
const PENDING_CREATE_UNCONFIRMED_MESSAGE =
  'Couldn’t confirm the earlier share. Try again.';
const DIALOG_WAIT_MS = 8_000;
const DIALOG_WAIT_ENDED = Symbol('dialog wait ended');

async function withinDialogWait<T>(
  task: Promise<T>,
  startedAt: number,
): Promise<T | typeof DIALOG_WAIT_ENDED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<typeof DIALOG_WAIT_ENDED>((resolve) => {
    timer = setTimeout(
      () => {
        resolve(DIALOG_WAIT_ENDED);
      },
      Math.max(0, startedAt + DIALOG_WAIT_MS - Date.now()),
    );
  });
  try {
    return await Promise.race([task, ended]);
  } finally {
    clearTimeout(timer);
  }
}

const PENDING_CREATE_SIGNED_OUT_MESSAGE =
  'Log in to confirm this Bot’s earlier share.';
const CREATE_UNCONFIRMED_MESSAGE =
  'Couldn’t confirm this Bot was shared, so it may be shared already. Try again or stop sharing it.';
const OLDER_CLOUD_LINK_MESSAGE =
  'Shared, but the cloud can’t publish its public link yet. Try again later.';

type Settled<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

async function settled<T>(read: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

function guardRefusalIn(
  errors: BotShareErrorClasses,
  error: unknown,
): { ok: false; reason: BotShareFailureReason; message: string } | null {
  if (!(error instanceof errors.BotHomeUnavailableError)) return null;
  return error.reason === 'experiment_off'
    ? failure('experiment_off', EXPERIMENT_OFF_MESSAGE)
    : failure('failed', error.message);
}

async function typedRefusalsIn<T>(
  errors: BotShareErrorClasses,
  run: () => Promise<T>,
): Promise<T | { ok: false; reason: BotShareFailureReason; message: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = guardRefusalIn(errors, error);
    if (refusal === null) throw error;
    return refusal;
  }
}

function olderCloudIn(errors: BotShareErrorClasses, error: unknown): boolean {
  return (
    error instanceof errors.CanopyCloudClientError &&
    !error.isValidatedServerError &&
    (error.status === 404 || error.status === 405)
  );
}

interface ReviewedVersion {
  readonly contentHash: string;
  readonly updatedAt: string;
  readonly publicShareId: string | null;
}

function reviewedOf(request: {
  readonly expectedContentHash?: string;
  readonly expectedUpdatedAt?: string;
  readonly expectedPublicShareId?: string | null;
}): ReviewedVersion | null {
  return request.expectedContentHash !== undefined &&
    request.expectedUpdatedAt !== undefined &&
    request.expectedPublicShareId !== undefined
    ? {
        contentHash: request.expectedContentHash,
        updatedAt: request.expectedUpdatedAt,
        publicShareId: request.expectedPublicShareId,
      }
    : null;
}

function publicShareIdOf(row: SharedBotSummary): string | null {
  return row.publicShare?.externalId ?? null;
}

function audienceOf(summary: SharedBotSummary): BotShareView['audience'] {
  return summary.shareScope === 'private' ? 'public' : summary.shareScope;
}

interface SignedIn<Credential> {
  readonly credential: Credential;
  readonly accountId: string;
}

function definitelyRefusedIn(
  errors: BotShareErrorClasses,
  error: unknown,
): boolean {
  const status = cloudStatusIn(errors, error);
  return status !== undefined && status >= 400 && status < 500;
}

type PublicLinkResult =
  | {
      readonly kind: 'published';
      readonly publicShare: SharedBotPublicShareInfo;
      readonly revision: string;
      readonly confirmed: SharedBotDetail;
    }
  | { readonly kind: 'failed'; readonly confirmed: SharedBotDetail | null }
  | { readonly kind: 'changed' }
  | { readonly kind: 'not_public' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unconfirmed'; readonly confirmed: SharedBotDetail }
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly confirmed: SharedBotDetail | null;
    }
  | {
      readonly kind: 'blocked';
      readonly reason: BotShareFailureReason;
      readonly message: string;
    };

function otherAccountRefusal(
  stored: BotShareRecord,
  currentAccountId: string | null,
): string | null {
  return stored.accountId !== null && stored.accountId !== currentAccountId
    ? OTHER_ACCOUNT_MESSAGE
    : null;
}

function summaryOf(detail: SharedBotDetail): SharedBotSummary {
  return {
    id: detail.id,
    name: detail.name,
    description: detail.description,
    contentHash: detail.contentHash,
    shareScope: detail.shareScope,
    owner: detail.owner,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    createdBy: detail.createdBy,
    canUpdate: detail.canUpdate,
    canDelete: detail.canDelete,
    publicShare: detail.publicShare,
  };
}

function settlePending(
  record: BotShareRecord,
  cloud: { readonly row: SharedBotSummary } | { readonly live: true },
): BotShareRecord;
function settlePending(
  record: BotShareRecord,
  cloud: { readonly goneFor: string },
): BotShareRecord | null;
function settlePending(
  record: BotShareRecord,
  cloud:
    | { readonly row: SharedBotSummary }
    | { readonly live: true }
    | { readonly goneFor: string },
): BotShareRecord | null {
  if ('goneFor' in cloud)
    return record.pendingStop?.accountId === cloud.goneFor ? null : record;
  const live: BotShareRecord = { ...record, pendingStop: undefined };
  if (!('row' in cloud)) return live;
  const pending = record.pendingInclude;
  return pending !== null && pending.contentHash === cloud.row.contentHash
    ? {
        ...live,
        includePlugins: pending.plugins,
        includeRoutines: pending.routines,
        publishedContentHash: pending.contentHash,
        pendingInclude: null,
      }
    : live;
}

export interface BotShareHandlers<Event> {
  getState: (event: Event, request: unknown) => Promise<BotShareState>;
  getRecord: (event: Event, request: unknown) => Promise<BotShareRecordState>;
  publish: (event: Event, request: unknown) => Promise<BotSharePublishResponse>;
  stop: (event: Event, request: unknown) => Promise<BotShareStopResponse>;
  stateOrRecord: (
    event: Event,
    request: unknown,
  ) => Promise<BotShareState | BotShareRecordState>;
  stopForDelete: (
    botId: BotId,
    acceptUnreadable: boolean,
  ) => Promise<BotShareStopResponse>;
  takeDeleteAcceptance: (botId: BotId) => Promise<boolean>;
  runIfUnshared: (botId: BotId, run: () => Promise<void>) => Promise<boolean>;
  stopThenRun: <T>(
    botId: BotId,
    run: (stopped: BotShareStopResponse) => Promise<T>,
  ) => Promise<T>;
}

interface StopRequest {
  readonly botId: BotId;
  readonly named: string | null | typeof HELD_SHARE;
  readonly forget: boolean;
  readonly forDelete: boolean;
  readonly acceptUnreadable: boolean;
}

export function createBotShareHandlers<
  Event,
  Credential extends BotShareCredential,
>(
  dependencies: BotShareHandlerDependencies<Event, Credential>,
): BotShareHandlers<Event> {
  const { errors } = dependencies;
  const {
    BotHomeUnavailableError,
    BotShareNotAllowedError,
    BotShareSettingsUnreadableError,
    CanopyCloudClientError,
  } = errors;
  const cloudStatus = (error: unknown): number | undefined =>
    cloudStatusIn(errors, error);
  const errorMessage = (error: unknown): string =>
    errorMessageIn(errors, error);
  const guardRefusal = (error: unknown): ReturnType<typeof guardRefusalIn> =>
    guardRefusalIn(errors, error);
  const typedRefusals = <T>(
    run: () => Promise<T>,
  ): ReturnType<typeof typedRefusalsIn<T>> => typedRefusalsIn(errors, run);
  const olderCloud = (error: unknown): boolean => olderCloudIn(errors, error);
  const definitelyRefused = (error: unknown): boolean =>
    definitelyRefusedIn(errors, error);
  const queues = new Map<string, Promise<unknown>>();
  const serialized = <T>(botId: string, run: () => Promise<T>): Promise<T> => {
    const previous = queues.get(botId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(botId, settled);
    void settled.then(() => {
      if (queues.get(botId) === settled) queues.delete(botId);
    });
    return next;
  };
  const deleteAcceptances = new Set<BotId>();
  const admit = (event: Event): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('Bots are shared only in this computer’s app window.');
  };
  const signedIn = async (): Promise<SignedIn<Credential> | null> => {
    const credential = await dependencies.resolveCredential();
    const accountId = credential?.account?.id;
    return credential === null || accountId === undefined
      ? null
      : { credential, accountId };
  };
  const storedShare = async (
    botId: BotId,
  ): Promise<BotShareRecord | null | undefined> => {
    const read = await dependencies.readShareForCleanup(botId);
    return read.status === 'read' ? read.share : undefined;
  };
  const shareBeforeWrite = async (
    botId: BotId,
  ): Promise<BotShareRecord | null | undefined> => {
    const stored = await storedShare(botId);
    if (stored === undefined) return undefined;
    try {
      await dependencies.readSettings(botId);
    } catch (error) {
      if (isErrnoException(error)) return undefined;
      throw error;
    }
    return stored;
  };
  const beforeWrite = async (
    botId: BotId,
    expected: string | null | typeof MALFORMED_SHARE_RECORD,
    lifecycle: 'active' | 'active_or_archived',
    expectedAccountId: string | null,
    unreadableMessage: string = SHARE_RECORD_UNREADABLE_MESSAGE,
    pendingCreateKey: string | null = null,
  ): Promise<{
    ok: false;
    reason: BotShareFailureReason;
    message: string;
  } | null> => {
    const record = await settled(() => dependencies.readShareForCleanup(botId));
    const settings =
      lifecycle === 'active'
        ? await settled(() => dependencies.readSettings(botId))
        : null;
    const lifecycleNow =
      lifecycle === 'active'
        ? await settled(() => dependencies.lifecycleProbe())
        : null;
    const account =
      expectedAccountId === null ? null : await signedIn().catch(() => null);
    return admitWrite({
      botId,
      expected,
      expectedAccountId,
      unreadableMessage,
      pendingCreateKey,
      record,
      settings,
      lifecycleNow,
      account,
    });
  };
  const admitWrite = (inputs: {
    botId: BotId;
    expected: string | null | typeof MALFORMED_SHARE_RECORD;
    expectedAccountId: string | null;
    unreadableMessage: string;
    pendingCreateKey: string | null;
    record: Settled<BotShareCleanupRead>;
    settings: Settled<BotSettingsFile> | null;
    lifecycleNow: Settled<
      (botId: BotId) => 'unknown_bot' | 'archived' | null
    > | null;
    account: SignedIn<Credential> | null;
  }): {
    ok: false;
    reason: BotShareFailureReason;
    message: string;
  } | null => {
    const { expected, unreadableMessage } = inputs;
    const readRefusal = (
      error: unknown,
    ): { ok: false; reason: BotShareFailureReason; message: string } =>
      guardRefusal(error) ??
      (isErrnoException(error)
        ? failure('share_state_unreadable', unreadableMessage)
        : failure('failed', errorMessage(error)));
    if (!inputs.record.ok) return readRefusal(inputs.record.error);
    const now = inputs.record.value;
    if (expected === MALFORMED_SHARE_RECORD) {
      if (now.status === 'unreadable')
        return failure('share_state_unreadable', unreadableMessage);
      if (now.status !== 'malformed_share')
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    } else {
      if (now.status !== 'read')
        return failure('share_state_unreadable', unreadableMessage);
      if ((now.share?.sharedBotId ?? null) !== expected)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
      if ((now.share?.pendingCreate?.key ?? null) !== inputs.pendingCreateKey)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    }
    if (inputs.settings !== null && !inputs.settings.ok)
      return readRefusal(inputs.settings.error);
    if (inputs.lifecycleNow !== null) {
      if (!inputs.lifecycleNow.ok)
        return readRefusal(inputs.lifecycleNow.error);
      const reason = inputs.lifecycleNow.value(inputs.botId);
      if (reason !== null)
        return readRefusal(new BotHomeUnavailableError(reason));
    }
    if (
      inputs.expectedAccountId !== null &&
      inputs.account?.accountId !== inputs.expectedAccountId
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    if (!dependencies.isEnabled())
      return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
    return null;
  };
  const recordShareGone = async (botId: BotId): Promise<void> => {
    try {
      await dependencies.recordShare(botId, null, {
        allowArchived: true,
        allowDeleted: true,
      });
    } catch (error) {
      if (
        error instanceof BotHomeUnavailableError &&
        error.reason === 'unknown_bot'
      )
        return;
      throw error;
    }
  };

  const fencePendingCreate = async (
    botId: BotId,
    stored: BotShareRecord,
    createKey: string,
    forget: boolean,
    accountOf: () => Promise<SignedIn<Credential> | null>,
  ): Promise<
    | 'fenced'
    | 'unconfirmed'
    | { ok: false; reason: BotShareFailureReason; message: string }
  > => {
    const account = await accountOf();
    if (account === null)
      return failure('failed', PENDING_CREATE_SIGNED_OUT_MESSAGE);
    const refusal = otherAccountRefusal(stored, account.accountId);
    if (refusal !== null) return failure('failed', refusal);
    const blocked = await beforeWrite(
      botId,
      stored.sharedBotId,
      'active_or_archived',
      account.accountId,
      SHARE_STATE_UNREADABLE_MESSAGE,
      createKey,
    );
    if (blocked !== null) return blocked;
    try {
      await dependencies.client.fence(createKey, account.credential);
    } catch (error) {
      if (
        error instanceof CanopyCloudClientError &&
        error.isValidatedServerError &&
        error.status === 404
      ) {
        if (forget) {
          await recordShareGone(botId);
          return 'fenced';
        }
        await dependencies.recordShare(
          botId,
          { ...stored, pendingCreate: null },
          { allowArchived: true },
        );
        return 'unconfirmed';
      }
      return failure('failed', PENDING_CREATE_UNCONFIRMED_MESSAGE);
    }
    await recordShareGone(botId);
    return 'fenced';
  };
  const rereadReviewed = async (
    sharedBotId: string,
    reviewed: ReviewedVersion | null,
    credential: Credential,
  ): Promise<
    | {
        readonly verdict: 'reviewed' | 'changed';
        readonly row: SharedBotDetail;
      }
    | {
        readonly verdict: 'link_landed';
        readonly row: SharedBotDetail;
        readonly publicShare: SharedBotPublicShareInfo;
      }
  > => {
    const row = await dependencies.client.get(sharedBotId, credential);
    if (reviewed === null || row.contentHash !== reviewed.contentHash)
      return { verdict: 'changed', row };
    if (
      row.updatedAt === reviewed.updatedAt &&
      publicShareIdOf(row) === reviewed.publicShareId
    )
      return { verdict: 'reviewed', row };
    const { publicShare } = row;
    return row.id === sharedBotId &&
      audienceOf(row) === 'public' &&
      publicShare !== null &&
      publicShare.upToDate &&
      publicShare.pinnedContentHash === reviewed.contentHash
      ? { verdict: 'link_landed', row, publicShare }
      : { verdict: 'changed', row };
  };
  const linkFailure = (
    error: unknown,
    confirmed: SharedBotDetail | null,
  ): PublicLinkResult => {
    if (cloudStatus(error) === 409) return { kind: 'changed' };
    if (olderCloud(error))
      return {
        kind: 'refused',
        message: OLDER_CLOUD_LINK_MESSAGE,
        confirmed,
      };
    if (cloudStatus(error) === 404) return { kind: 'missing' };
    if (
      error instanceof CanopyCloudClientError &&
      (error.status === 400 || error.status === 403) &&
      error.isValidatedServerError
    )
      return { kind: 'refused', message: errorMessage(error), confirmed };
    return { kind: 'failed', confirmed };
  };
  const publishLink = async (
    botId: BotId,
    sharedBotId: string,
    reviewed: ReviewedVersion,
    credential: Credential,
    expectedAccountId: string,
  ): Promise<PublicLinkResult> => {
    let reread: Awaited<ReturnType<typeof rereadReviewed>>;
    try {
      reread = await rereadReviewed(sharedBotId, reviewed, credential);
    } catch (error) {
      if (cloudStatus(error) === 404) return { kind: 'missing' };
      return linkFailure(error, null);
    }
    if (reread.verdict === 'link_landed')
      return {
        kind: 'published',
        publicShare: reread.publicShare,
        revision: reread.row.updatedAt,
        confirmed: reread.row,
      };
    if (reread.verdict === 'changed') return { kind: 'changed' };
    const { row } = reread;
    if (audienceOf(row) !== 'public') return { kind: 'not_public' };
    const blocked = await beforeWrite(
      botId,
      sharedBotId,
      'active',
      expectedAccountId,
    );
    if (blocked !== null)
      return {
        kind: 'blocked',
        reason: blocked.reason,
        message: blocked.message,
      };
    try {
      const published = await dependencies.client.publishPublic(
        sharedBotId,
        reviewed,
        credential,
      );
      if (published.revision === null)
        return { kind: 'unconfirmed', confirmed: row };
      return {
        kind: 'published',
        publicShare: published.publicShare,
        revision: published.revision,
        confirmed: row,
      };
    } catch (error) {
      return linkFailure(error, row);
    }
  };

  const viewOf = (
    record: BotShareRecord,
    publicLinkId: string | null,
  ): BotShareView => ({
    sharedBotId: record.sharedBotId,
    audience: record.audience,
    publishedAt: record.publishedAt,
    includePlugins: record.includePlugins,
    includeRoutines: record.includeRoutines,
    link:
      record.audience === 'public'
        ? publicLinkId === null || !isUuid(publicLinkId)
          ? null
          : dependencies.webUrl(botSharePath(publicLinkId.toLowerCase()))
        : dependencies.webUrl(botSharePath(record.sharedBotId)),
  });

  const shareView = (
    record: BotShareRecord,
    remote: BotShareState['remote'],
  ): { view: BotShareView; contentHash: string } => {
    if (remote.status !== 'ok')
      return {
        view: viewOf(
          record,
          record.pendingCreate !== null ? null : record.externalId,
        ),
        contentHash: record.publishedContentHash,
      };
    const { summary } = remote;
    const audience = audienceOf(summary);
    return {
      view: viewOf(
        {
          ...settlePending(record, { row: summary }),
          sharedBotId: summary.id,
          audience,
          publishedAt: summary.updatedAt,
        },
        audience === 'public'
          ? (summary.publicShare?.externalId ?? null)
          : null,
      ),
      contentHash: summary.contentHash,
    };
  };

  const getState: BotShareHandlers<Event>['getState'] = async (
    event,
    request,
  ) => {
    const startedAt = Date.now();
    admit(event);
    const parsed = stateRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
    const botId: BotId = parsed.data.botId;
    await dependencies.readSettings(botId);
    let share = await storedShare(botId);
    if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
    const account = share === null ? null : await signedIn();
    let notice: BotShareState['notice'];
    let earlierShareFailure: BotShareState['earlierShareFailure'];
    let waitEnded = false;
    if (share !== null && share.pendingCreate !== null) {
      const observed = {
        sharedBotId: share.sharedBotId,
        key: share.pendingCreate.key,
      };
      const fencing = serialized(botId, async () => {
        const now = await storedShare(botId);
        const pending = now?.pendingCreate ?? null;
        if (
          now === undefined ||
          now === null ||
          pending === null ||
          now.sharedBotId !== observed.sharedBotId ||
          pending.key !== observed.key
        )
          return null;
        return typedRefusals(() =>
          fencePendingCreate(botId, now, pending.key, false, () =>
            Promise.resolve(account),
          ),
        );
      });
      const fenced = await withinDialogWait(fencing, startedAt);
      waitEnded = fenced === DIALOG_WAIT_ENDED;
      if (fenced === 'fenced') notice = 'earlier_share_cancelled';
      else if (
        fenced !== null &&
        fenced !== DIALOG_WAIT_ENDED &&
        typeof fenced !== 'string'
      )
        earlierShareFailure = {
          reason: fenced.reason,
          message: fenced.message,
        };
      share = await storedShare(botId);
      if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
      if (waitEnded && share?.pendingCreate?.key === observed.key)
        earlierShareFailure = {
          reason: 'failed',
          message: PENDING_CREATE_UNCONFIRMED_MESSAGE,
        };
    }
    const requested = parsed.data.include;
    let include: BotShareInclude = requested ?? {
      plugins: share?.includePlugins ?? true,
      routines: share?.includeRoutines ?? true,
    };
    let built = await dependencies.build(botId, include, event);
    let remote: BotShareState['remote'] = { status: 'none' };
    let published: SharedBotDocument | undefined;
    const otherAccount =
      share === null || account === null
        ? null
        : otherAccountRefusal(share, account.accountId);
    if (otherAccount !== null) {
      remote = { status: 'other_account', message: otherAccount };
    } else if (
      share !== null &&
      (account === null || share.pendingCreate !== null || waitEnded)
    ) {
      remote = { status: 'unavailable' };
    } else if (share !== null && account !== null) {
      try {
        const detail = await dependencies.client.readState(
          share.sharedBotId,
          account.credential,
        );
        remote = { status: 'ok', summary: summaryOf(detail) };
        const checked = validateSharedBotDocument(detail.bot);
        if (checked.ok) published = checked.document;
      } catch (error) {
        remote = {
          status: cloudStatus(error) === 404 ? 'unconfirmed' : 'unavailable',
        };
      }
    }
    const shown = share === null ? null : shareView(share, remote);
    if (
      requested === undefined &&
      shown !== null &&
      (shown.view.includePlugins !== include.plugins ||
        shown.view.includeRoutines !== include.routines)
    ) {
      include = {
        plugins: shown.view.includePlugins,
        routines: shown.view.includeRoutines,
      };
      built = await dependencies.build(botId, include, event);
    }
    const hash = contentHash(built);
    return {
      share: shown?.view ?? null,
      remote,
      include,
      currentContentHash: hash,
      changedSinceShared: shown !== null && shown.contentHash !== hash,
      document: built.document,
      ...(published === undefined ? {} : { published }),
      excluded: built.excluded,
      screening: screenSharedBotContent(built.document),
      ...(notice === undefined ? {} : { notice }),
      ...(earlierShareFailure === undefined ? {} : { earlierShareFailure }),
    };
  };

  const getRecord: BotShareHandlers<Event>['getRecord'] = async (
    event,
    request,
  ) => {
    admit(event);
    const parsed = recordRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled()) throw new Error("Bots aren't available.");
    deleteAcceptances.delete(parsed.data.botId);
    const share = await storedShare(parsed.data.botId);
    if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
    return { sharedBotId: share?.sharedBotId ?? null };
  };

  const publishNow = async (
    request: BotSharePublishRequest,
    event: Event,
  ): Promise<BotSharePublishResponse> => {
    const botId: BotId = request.botId;
    const account = await signedIn();
    if (account === null) return failure('failed', SIGNED_OUT_MESSAGE);
    if (account.accountId !== request.expectedAccountId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    let stored = await shareBeforeWrite(botId);
    if (stored === undefined)
      return failure('share_state_unreadable', SHARE_RECORD_UNREADABLE_MESSAGE);
    if ((stored?.sharedBotId ?? null) !== (request.expectedSharedBotId ?? null))
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    if (
      request.update === true &&
      (stored === null ||
        stored.pendingCreate !== null ||
        reviewedOf(request) === null)
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    if (
      stored !== null &&
      stored.pendingCreate === null &&
      reviewedOf(request) === null
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    let built: BuiltSharedBotDocument;
    try {
      built = await dependencies.build(botId, request.include, event);
    } catch (error) {
      if (error instanceof BotShareNotAllowedError)
        return failure('not_allowed', error.message);
      if (error instanceof BotShareSettingsUnreadableError)
        return failure(
          'share_state_unreadable',
          SHARE_RECORD_UNREADABLE_MESSAGE,
        );
      throw error;
    }
    if (contentHash(built) !== request.previewContentHash)
      return failure('content_changed', CONTENT_CHANGED_MESSAGE);
    const { blocked } = screenSharedBotContent(built.document);
    const firstBlocked = blocked[0];
    if (firstBlocked !== undefined)
      return {
        ...failure('secret_detected', sharedBotSecretMessage(firstBlocked)),
        findings: blocked,
      };
    let owner: Omit<CreateSharedBotBody, 'bot'> = { shareScope: 'private' };
    if (request.audience === 'team') {
      if (request.teamId === undefined)
        return failure('failed', 'Choose a team to share with.');
      owner = { shareScope: 'team', teamId: request.teamId };
    } else if (request.audience === 'organization') {
      if (request.organizationId === undefined)
        return failure('failed', 'Choose an organization to share with.');
      owner = {
        shareScope: 'organization',
        organizationId: request.organizationId,
      };
    }
    const { credential, accountId } = account;
    if (stored !== null) {
      const refusal = otherAccountRefusal(stored, accountId);
      if (refusal !== null) return failure('failed', refusal);
    }
    const reviewed = reviewedOf(request);
    if (stored !== null && stored.pendingCreate !== null) {
      const fenced = await fencePendingCreate(
        botId,
        stored,
        stored.pendingCreate.key,
        false,
        () => Promise.resolve(account),
      );
      if (fenced === 'unconfirmed')
        return failure('unconfirmed', UNCONFIRMED_MESSAGE);
      if (fenced !== 'fenced') return fenced;
      stored = null;
    }
    const client = dependencies.client;
    let detail: SharedBotDetail;
    let created = false;
    try {
      if (stored === null) {
        if (reviewed !== null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        const blocked = await beforeWrite(
          botId,
          null,
          'active',
          request.expectedAccountId,
        );
        if (blocked !== null) return blocked;
        const createKey = randomUUID();
        const body: CreateSharedBotBody = { bot: built.document, ...owner };
        const pending: BotShareRecord = {
          sharedBotId: sharedBotIdForCreateKey(accountId, createKey, (data) =>
            createHash('sha1').update(data).digest(),
          ),
          audience: request.audience,
          publishedContentHash: request.previewContentHash,
          externalId: null,
          publishedAt: new Date().toISOString(),
          includePlugins: request.include.plugins,
          includeRoutines: request.include.routines,
          accountId,
          pendingAudience: request.audience,
          pendingInclude: null,
          pendingCreate: { key: createKey, body },
        };
        await dependencies.updateSettings(botId, { share: pending });
        const late = await beforeWrite(
          botId,
          pending.sharedBotId,
          'active',
          request.expectedAccountId,
          SHARE_RECORD_UNREADABLE_MESSAGE,
          createKey,
        );
        if (late !== null) {
          if (
            late.reason !== 'share_state_unreadable' &&
            (late.reason !== 'changed_elsewhere' ||
              (await storedShare(botId).catch(() => undefined))?.pendingCreate
                ?.key === createKey)
          )
            await dependencies
              .recordShare(botId, null, { allowArchived: true })
              .catch(() => undefined);
          return late;
        }
        try {
          detail = await client.create({ ...body, createKey }, credential);
        } catch (error) {
          if (!definitelyRefused(error))
            return {
              ...failure('failed', CREATE_UNCONFIRMED_MESSAGE),
              savedShare: viewOf(pending, null),
            };
          await dependencies
            .recordShare(botId, null, { allowArchived: true })
            .catch(() => undefined);
          throw error;
        }
        created = true;
      } else {
        let reread: Awaited<ReturnType<typeof rereadReviewed>>;
        try {
          reread = await rereadReviewed(
            stored.sharedBotId,
            reviewed,
            credential,
          );
        } catch (error) {
          if (cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          throw error;
        }
        if (reread.verdict !== 'reviewed' || reviewed === null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        const current = reread.row;
        const settledStored = settlePending(stored, { row: current });
        const movesAudience =
          stored.audience !== 'public' || request.audience !== 'public';
        const pendingMark: BotShareRecord = {
          ...settledStored,
          ...(movesAudience ? { pendingAudience: request.audience } : {}),
          pendingInclude: {
            plugins: request.include.plugins,
            routines: request.include.routines,
            contentHash: contentHash(built),
          },
        };
        const blocked = await beforeWrite(
          botId,
          stored.sharedBotId,
          'active',
          request.expectedAccountId,
        );
        if (blocked !== null) return blocked;
        await dependencies.updateSettings(botId, { share: pendingMark });
        const late = await beforeWrite(
          botId,
          stored.sharedBotId,
          'active',
          request.expectedAccountId,
        );
        if (late !== null) {
          if (
            late.reason !== 'share_state_unreadable' &&
            (late.reason !== 'changed_elsewhere' ||
              (await storedShare(botId).catch(() => undefined))?.sharedBotId ===
                stored.sharedBotId)
          )
            await dependencies
              .recordShare(botId, settledStored, { allowArchived: true })
              .catch(() => undefined);
          return late;
        }
        const revoke =
          request.audience !== 'public' && current.publicShare !== null
            ? {
                revokePublicShare: {
                  externalId: current.publicShare.externalId,
                  updatedAt: current.publicShare.updatedAt,
                },
              }
            : {};
        try {
          detail = await client.update(
            current.id,
            {
              bot: built.document,
              expectedContentHash: reviewed.contentHash,
              expectedUpdatedAt: reviewed.updatedAt,
              expectedPublicShareId: reviewed.publicShareId,
              ...owner,
              ...revoke,
            },
            credential,
          );
        } catch (error) {
          if (definitelyRefused(error))
            await dependencies
              .recordShare(botId, settledStored, { allowArchived: true })
              .catch(() => undefined);
          if (!olderCloud(error) && cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          throw error;
        }
      }
    } catch (error) {
      if (cloudStatus(error) === 409)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
      if (olderCloud(error)) return failure('failed', OLDER_CLOUD_MESSAGE);
      if (
        error instanceof CanopyCloudClientError &&
        error.serverCode === SHARED_BOT_SECRET_DETECTED_CODE
      )
        return failure('secret_detected', errorMessage(error));
      return failure('failed', errorMessage(error));
    }
    const firstPublic = created && request.audience === 'public';
    const recordOf = (
      externalId: string | null,
      pendingAudience: BotShareRecord['pendingAudience'],
      revision: string = detail.updatedAt,
    ): BotShareRecord => ({
      sharedBotId: detail.id,
      audience: request.audience,
      publishedContentHash: detail.contentHash,
      externalId,
      publishedAt: revision,
      includePlugins: request.include.plugins,
      includeRoutines: request.include.routines,
      accountId,
      pendingAudience,
      pendingInclude: null,
      pendingCreate: null,
    });
    const undoUnrecorded = async (): Promise<BotSharePublishResponse> => {
      try {
        await client.remove(detail.id, credential);
        await dependencies
          .recordShare(botId, null, { allowArchived: true })
          .catch(() => undefined);
      } catch {
        return failure(
          'failed',
          'Couldn’t save the share on this computer, and its shared copy couldn’t be removed.',
        );
      }
      return failure(
        'failed',
        'Couldn’t save the share on this computer, so it was undone. Try again.',
      );
    };
    if (firstPublic) {
      try {
        await dependencies.recordShare(botId, recordOf(null, 'public'), {
          allowArchived: true,
        });
      } catch {
        return undoUnrecorded();
      }
    }
    let publicShare = detail.publicShare;
    let revision = detail.updatedAt;
    let publicLinkFailed = false;
    let publicLinkRefusal: {
      readonly reason: BotShareFailureReason;
      readonly message: string;
    } | null = null;
    if (request.audience === 'public' && publicShare?.upToDate !== true) {
      const link = await publishLink(
        botId,
        detail.id,
        {
          contentHash: detail.contentHash,
          updatedAt: detail.updatedAt,
          publicShareId: publicShareIdOf(detail),
        },
        credential,
        request.expectedAccountId,
      );
      if (link.kind === 'published') {
        publicShare = link.publicShare;
        revision = link.revision;
      } else if (link.kind === 'refused')
        publicLinkRefusal = { reason: 'failed', message: link.message };
      else if (link.kind === 'changed' || link.kind === 'not_public')
        publicLinkRefusal = {
          reason: 'changed_elsewhere',
          message: CHANGED_ELSEWHERE_MESSAGE,
        };
      else if (link.kind === 'unconfirmed')
        publicLinkRefusal = {
          reason: 'unconfirmed',
          message: LINK_UNCONFIRMED_MESSAGE,
        };
      else if (link.kind === 'missing')
        publicLinkRefusal = {
          reason: 'unconfirmed',
          message: UNCONFIRMED_MESSAGE,
        };
      else if (link.kind === 'blocked')
        publicLinkRefusal = { reason: link.reason, message: link.message };
      else publicLinkFailed = true;
    }
    const record = recordOf(
      request.audience === 'public' ? (publicShare?.externalId ?? null) : null,
      null,
      revision,
    );
    try {
      await dependencies.recordShare(botId, record, { allowArchived: true });
    } catch (error) {
      if (!created) throw error;
      if (firstPublic) {
        const kept = recordOf(null, 'public');
        return {
          ...failure(
            'failed',
            'Shared, but couldn’t save its link on this computer. Close and reopen Share.',
          ),
          savedShare: viewOf(kept, null),
        };
      }
      return undoUnrecorded();
    }
    if (publicLinkRefusal !== null)
      return {
        ...failure(publicLinkRefusal.reason, publicLinkRefusal.message),
        savedShare: viewOf(record, null),
      };
    return {
      ok: true,
      share: viewOf(
        record,
        request.audience === 'public'
          ? (publicShare?.externalId ?? null)
          : null,
      ),
      publicLinkFailed,
    };
  };

  const retryLinkNow = async (
    botId: BotId,
    expectedSharedBotId: string,
    expectedAccountId: string,
    reviewed: ReviewedVersion,
  ): Promise<BotSharePublishResponse> => {
    const account = await signedIn();
    if (account === null) return failure('failed', SIGNED_OUT_MESSAGE);
    if (account.accountId !== expectedAccountId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    const stored = await shareBeforeWrite(botId);
    if (stored === undefined)
      return failure('share_state_unreadable', SHARE_RECORD_UNREADABLE_MESSAGE);
    if (stored === null) return failure('failed', NOT_PUBLIC_MESSAGE);
    if (stored.sharedBotId !== expectedSharedBotId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    if (stored.pendingCreate !== null) {
      const fenced = await fencePendingCreate(
        botId,
        stored,
        stored.pendingCreate.key,
        false,
        () => Promise.resolve(account),
      );
      if (fenced === 'unconfirmed')
        return failure('unconfirmed', UNCONFIRMED_MESSAGE);
      if (fenced !== 'fenced') return fenced;
      return failure('failed', NOT_PUBLIC_MESSAGE);
    }
    const refusal = otherAccountRefusal(stored, account.accountId);
    if (refusal !== null) return failure('failed', refusal);
    const link = await publishLink(
      botId,
      stored.sharedBotId,
      reviewed,
      account.credential,
      expectedAccountId,
    );
    const unpublished = (confirmed: SharedBotDetail | null): BotShareView =>
      confirmed === null
        ? viewOf({ ...stored, publishedAt: reviewed.updatedAt }, null)
        : viewOf(
            {
              ...stored,
              sharedBotId: confirmed.id,
              audience: 'public',
              publishedAt: confirmed.updatedAt,
            },
            null,
          );
    if (link.kind === 'refused')
      return {
        ...failure('failed', link.message),
        savedShare: unpublished(link.confirmed),
      };
    if (link.kind === 'changed')
      return {
        ...failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE),
        savedShare: viewOf(stored, null),
      };
    if (link.kind === 'not_public')
      return failure('failed', NOT_PUBLIC_MESSAGE);
    if (link.kind === 'blocked') return failure(link.reason, link.message);
    if (link.kind === 'missing')
      return failure('unconfirmed', UNCONFIRMED_MESSAGE);
    if (link.kind === 'unconfirmed')
      return {
        ...failure('unconfirmed', LINK_UNCONFIRMED_MESSAGE),
        savedShare: unpublished(link.confirmed),
      };
    if (link.kind === 'failed')
      return {
        ok: true,
        share: unpublished(link.confirmed),
        publicLinkFailed: true,
      };
    const record: BotShareRecord = {
      ...settlePending(stored, { row: link.confirmed }),
      audience: 'public',
      pendingAudience: null,
      publishedContentHash: reviewed.contentHash,
      externalId: link.publicShare.externalId,
      publishedAt: link.revision,
    };
    await dependencies.recordShare(botId, record, { allowArchived: true });
    return {
      ok: true,
      share: viewOf(record, link.publicShare.externalId),
      publicLinkFailed: false,
    };
  };

  const publish: BotShareHandlers<Event>['publish'] = async (
    event,
    request,
  ) => {
    admit(event);
    const retry = retryLinkRequestSchema.safeParse(request);
    if (retry.success) {
      if (!dependencies.isEnabled())
        return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
      const botId: BotId = retry.data.botId;
      const expectedSharedBotId = retry.data.expectedSharedBotId;
      const expectedAccountId = retry.data.expectedAccountId;
      const reviewed: ReviewedVersion = {
        contentHash: retry.data.expectedContentHash,
        updatedAt: retry.data.expectedUpdatedAt,
        publicShareId: retry.data.expectedPublicShareId,
      };
      return serialized(botId, () =>
        typedRefusals(() =>
          retryLinkNow(botId, expectedSharedBotId, expectedAccountId, reviewed),
        ),
      );
    }
    const parsed = publishRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled())
      return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
    const data = parsed.data;
    return serialized(data.botId, () =>
      typedRefusals(() => publishNow(data, event)),
    );
  };

  const stopInQueue = (request: StopRequest): Promise<BotShareStopResponse> => {
    const { botId, named, forget } = request;
    const stopNow = async (): Promise<BotShareStopResponse> => {
      let accountRead: Promise<SignedIn<Credential> | null> | null = null;
      const accountOnce = (): Promise<SignedIn<Credential> | null> =>
        (accountRead ??= signedIn());
      const read = await dependencies.readShareForCleanup(botId);
      if (read.status !== 'read') {
        if (read.status === 'unreadable' && request.acceptUnreadable)
          return { ok: true };
        if (!forget)
          return failure(
            'share_state_unreadable',
            SHARE_STATE_UNREADABLE_MESSAGE,
          );
        if (named !== null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        if (read.status === 'unreadable' && request.forDelete)
          deleteAcceptances.add(botId);
        if (read.status === 'malformed_share') {
          const blocked = await beforeWrite(
            botId,
            MALFORMED_SHARE_RECORD,
            'active_or_archived',
            null,
            SHARE_STATE_UNREADABLE_MESSAGE,
          );
          if (blocked !== null) return blocked;
          await dependencies.updateSettings(
            botId,
            { share: null },
            { allowArchived: true },
          );
        }
        return { ok: true };
      }
      const stored = read.share;
      if (stored === null) return { ok: true };
      const expected = named === HELD_SHARE ? stored.sharedBotId : named;
      if (stored.sharedBotId !== expected)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
      if (stored.pendingCreate !== null) {
        const fenced = await fencePendingCreate(
          botId,
          stored,
          stored.pendingCreate.key,
          forget,
          accountOnce,
        );
        if (fenced === 'unconfirmed')
          return failure('unconfirmed', UNCONFIRMED_MESSAGE);
        return fenced === 'fenced' ? { ok: true } : fenced;
      }
      if (forget) {
        const blocked = await beforeWrite(
          botId,
          expected,
          'active_or_archived',
          null,
          SHARE_STATE_UNREADABLE_MESSAGE,
        );
        if (blocked !== null) return blocked;
        await dependencies.updateSettings(
          botId,
          { share: null },
          { allowArchived: true },
        );
      } else {
        const account = await accountOnce();
        if (account === null)
          return failure('failed', 'Log in to stop sharing this Bot.');
        const refusal = otherAccountRefusal(stored, account.accountId);
        if (refusal !== null) return failure('other_account', refusal);
        const blocked = await beforeWrite(
          botId,
          expected,
          'active_or_archived',
          account.accountId,
          SHARE_STATE_UNREADABLE_MESSAGE,
        );
        if (blocked !== null) return blocked;
        const marked = await dependencies
          .recordShare(
            botId,
            { ...stored, pendingStop: { accountId: account.accountId } },
            { allowArchived: true },
          )
          .then(
            () => true,
            () => false,
          );
        const putBack = async (
          restored: BotShareRecord = stored,
        ): Promise<void> => {
          if (!marked && restored === stored) return;
          let shouldRestore = false;
          try {
            const now = await storedShare(botId);
            shouldRestore = now?.sharedBotId === stored.sharedBotId;
          } catch (error) {
            shouldRestore =
              error instanceof BotHomeUnavailableError &&
              error.reason === 'experiment_off';
          }
          if (shouldRestore)
            await dependencies
              .recordShare(botId, restored, { allowArchived: true })
              .catch(() => undefined);
        };
        const late = await beforeWrite(
          botId,
          expected,
          'active_or_archived',
          account.accountId,
          SHARE_STATE_UNREADABLE_MESSAGE,
        );
        if (late !== null) {
          await putBack();
          return late;
        }
        try {
          await dependencies.client.remove(
            stored.sharedBotId,
            account.credential,
          );
        } catch (error) {
          const validatedNotFound =
            error instanceof CanopyCloudClientError &&
            error.isValidatedServerError &&
            error.status === 404;
          if (
            validatedNotFound &&
            settlePending(stored, { goneFor: account.accountId }) === null
          ) {
            await recordShareGone(botId);
            return { ok: true };
          }
          if (
            error instanceof CanopyCloudClientError &&
            error.isValidatedServerError &&
            error.status === 403
          )
            await putBack(settlePending(stored, { live: true }));
          else if (definitelyRefused(error)) await putBack();
          if (cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          return failure('failed', errorMessage(error));
        }
        await recordShareGone(botId);
      }
      return { ok: true };
    };
    return typedRefusals(stopNow);
  };
  const stopShare = (request: StopRequest): Promise<BotShareStopResponse> =>
    serialized(request.botId, () => stopInQueue(request));
  const heldShare = (botId: BotId): StopRequest => ({
    botId,
    named: HELD_SHARE,
    forget: false,
    forDelete: false,
    acceptUnreadable: false,
  });

  const stop: BotShareHandlers<Event>['stop'] = async (event, request) => {
    admit(event);
    const parsed = stopRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled())
      return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
    return stopShare({
      botId: parsed.data.botId,
      named: parsed.data.expectedSharedBotId,
      forget: parsed.data.forget === true,
      forDelete: parsed.data.forDelete === true,
      acceptUnreadable: false,
    });
  };

  const stateOrRecord: BotShareHandlers<Event>['stateOrRecord'] = (
    event,
    request,
  ) =>
    recordRequestSchema.safeParse(request).success
      ? getRecord(event, request)
      : getState(event, request);

  return {
    getState,
    getRecord,
    publish,
    stop,
    stateOrRecord,
    stopForDelete: (botId, acceptUnreadable) =>
      stopShare({ ...heldShare(botId), acceptUnreadable }).catch(
        (error: unknown) => failure('failed', errorMessage(error)),
      ),
    stopThenRun: (botId, run) =>
      serialized(botId, async () =>
        run(
          await stopInQueue(heldShare(botId)).catch((error: unknown) =>
            failure('failed', errorMessage(error)),
          ),
        ),
      ),
    takeDeleteAcceptance: (botId) =>
      Promise.resolve(deleteAcceptances.delete(botId)),
    runIfUnshared: (botId, run) =>
      serialized(botId, async () => {
        const read = await dependencies.readShareForCleanup(botId);
        if (read.status !== 'read' || read.share !== null) return false;
        await run();
        return true;
      }),
  };
}
