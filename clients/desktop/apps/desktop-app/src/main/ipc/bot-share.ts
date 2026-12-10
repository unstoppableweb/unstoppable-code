/**
 * Share a Bot (CAN-9525): the person's Share, re-share and Stop sharing for
 * a custom Bot, from this computer's app window.
 *
 * - The sender must be the live main frame of one of this computer's app
 *   windows, as for `bot-create.ts`; every channel is `blocked` for Remote
 *   Control and no agent action, tool or CLI command maps to them. Agents
 *   may only open the dialog (`sharing.open_dialog`).
 * - Main builds the shared copy from the Bot's own files
 *   (`build-shared-bot-document.ts`), screens it with the cloud's own check
 *   and refuses to send it while a secret remains.
 * - One share call runs at a time per Bot, so a double click can't create
 *   two shares.
 * - The default Bot is never shared. Bots off: nothing is read or sent.
 * - The local share record and the cloud share converge (CAN-9525 R1): only
 *   the account that published a share changes or stops it, and a new cloud
 *   share whose record can't be saved is removed again. See
 *   `otherAccountRefusal` and `publishNow`.
 * - One operation, one account, one content version (R2, rule D): each
 *   publish, link retry and stop resolves one credential at its start
 *   (`signedIn`) and sends every cloud call, its rollback and the saved
 *   record's account under it. Publish refuses a copy whose hash differs
 *   from the preview the person saw, before any cloud write. A link retry
 *   publishes only the link of the version already shared.
 * - A saved record is a live share until its removal is confirmed (R2, rule
 *   E): only the cloud's own successful delete confirms it. A 404 never
 *   does (R4): it may only mean this account can't see the share anymore,
 *   for example after another device moved it to a team this account left.
 *   The record then stays (`unconfirmed`) and the person may deliberately
 *   forget it (`stop` with `forget`).
 * - Every cloud write is tied to the exact state the person reviewed (R3/R4,
 *   rule V; CAN-9525 rule R2): an update and a link retry carry the
 *   reviewed content hash and revision (`reviewedOf`, from the request,
 *   never from the local record), `rereadReviewed` compares them with the
 *   cloud row before any cloud write, and the cloud compares them again
 *   under its row lock, where every change to what a share means is a new
 *   revision (rule R1). A create needs a review that saw no share and no
 *   record now. Stop only removes access, so it is tied to the reviewed
 *   share (rule N) but not to its version.
 * - A successful cloud read is the share's state (rule R3): `shareView`
 *   takes the audience, link, revision and content hash from the cloud row,
 *   and the local record stands in only when the cloud can't be read.
 * - Only a confirmed state changes the local record (R3/R4, rule U): an
 *   audience change is marked pending until the cloud answers, and a
 *   definite refusal puts the record back as it was. Stop succeeds without
 *   a cloud call only when the record was read and there is none
 *   (`share_state_unreadable` otherwise). The share read, Share and the
 *   link retry read the record the same way (`storedShare`), so a record
 *   that can't be read is never taken for a first share; every settings
 *   save keeps it as stored (`updateBotSettings`).
 * - Rule N: `beforeWrite` is the one admission check of every forward write
 *   (create, update and its pending mark, link publish, link retry, Stop,
 *   Forget), made immediately before it in the per-Bot queue. It checks
 *   (a) this computer's share record is still the share the request was
 *   reviewed for (its `sharedBotId`, none for a create, or the malformed
 *   record a Forget saw; `changed_elsewhere` otherwise), and the signed-in
 *   account is still the one it was reviewed under (the dialog's
 *   `expectedAccountId` for Share and the link retry, the operation's own
 *   for Stop and a pending create's fence (Stop or Forget; rule Q″
 *   never resends a create); signed out, unreadable or
 *   another account is `changed_elsewhere`), (b) the Bot's
 *   lifecycle: an active Bot for a write that publishes, active or archived
 *   for Stop and Forget, and (c) Bots are still on in Labs. It never
 *   throws for these: every guard refusal (`BotHomeUnavailableError`) is a
 *   typed result (`experiment_off`, or `failed` with the guard's words),
 *   and each caller then puts back its pending mark, returns the share
 *   that landed (`savedShare`), and sends nothing. Saving the record of a
 *   write that landed, and undoing one, always run: skipping them is what
 *   leaves a live share with no record. They go through `recordShare`
 *   (`recordBotShare`), the one settings write that skips the Labs gate,
 *   and pass an archived Bot (they start nothing), so Bots turned off or a
 *   Bot archived while a cloud call is in flight still leave the record
 *   matching the cloud. Forward writes use `updateSettings`. A guard
 *   refusal outside `beforeWrite` (an operation's first read, after it
 *   waited in the queue) is typed the same way at the handler.
 * - Rule Q: no share create without an identity Stop can reach. A create
 *   goes to the cloud's keyed route with a new create key, and is saved
 *   first as a pending record under the id that route gives it
 *   (`sharedBotIdForCreateKey`). A create whose reply is lost stays
 *   pending. A create that can’t be fenced is a typed refusal, never
 *   success, and `beforeWrite` admits no other write while it is pending.
 * - Rule Q′: the cloud claims a create key once, forever, so a create that
 *   arrives late never makes a share after its key was fenced.
 * - Rule Q″: a create is sent at most once, and a create whose outcome is
 *   unknown is only ever fenced, never resent. `fencePendingCreate` is the
 *   one place that touches a pending create: the share read, Share, Update,
 *   the link retry, Stop and Forget call it, each after its identity check
 *   (a stale request is `changed_elsewhere` before any network call). Only
 *   the fence's success clears the pending create; an unknown outcome keeps
 *   it, and the operation is a typed failure, never success. The share read
 *   then reports the Bot not shared (`earlier_share_cancelled`), and Share
 *   makes a new create with a new key.
 * - Rule U′: an update never creates. Publish update (`update: true`)
 *   names the confirmed share it changes and the cloud copy reviewed; with
 *   no record now (stopped elsewhere), no reviewed copy (the dialog's check
 *   failed) or only a create that didn't finish, it is `changed_elsewhere`
 *   before any network call, with no fence, create or link. Only Share,
 *   after the dialog's Anyone with the link confirmation (rule L), creates.
 * - CAN-9527: the person's Add of a shared Bot, from the same windows only
 *   (`bots/share/import-shared-bot.ts`). With Bots off, the share is still
 *   read for the install modal, but nothing on this computer is.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  botSharePath,
  screenSharedBotContent,
  serializeSharedBotForHash,
  sharedBotIdForCreateKey,
  sharedBotSecretMessage,
  SHARED_BOT_SECRET_DETECTED_CODE,
  type CreateSharedBotBody,
  type SharedBotDetail,
  type SharedBotPublicShareInfo,
  type SharedBotSummary,
} from '@canopy/protocol/bots';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { BotIdSchema } from '@canopy/protocol/canopy-core';
import type {
  BotShareFailureReason,
  BotShareImportResponse,
  BotShareInclude,
  BotShareInspectImportResponse,
  BotSharePublishResponse,
  BotShareRecordState,
  BotShareState,
  BotShareStopResponse,
  BotShareView,
} from '@canopy/desktop-shared/lib/bot-share';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  BotHomeUnavailableError,
  type BotHomeAvailabilityOptions,
} from '../bots/bot-home';
import type {
  BotSettingsFile,
  BotSettingsPatch,
  BotShareCleanupRead,
  BotShareRecord,
} from '../bots/bot-settings';
import {
  BotShareNotAllowedError,
  BotShareSettingsUnreadableError,
  type BuiltSharedBotDocument,
} from '../bots/share/build-shared-bot-document';
import type { BotShareClient } from '../bots/share/bot-share-client';
import type { SharedBotImporter } from '../bots/share/import-shared-bot';
import {
  CanopyCloudClientError,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { isErrnoException } from '../lib/type-guards';
import { registerIpcHandler } from './register';

const customBotId = BotIdSchema.refine((id) => id !== APP_ADVISOR_BOT_ID);
const includeSchema = z.strictObject({
  plugins: z.boolean(),
  routines: z.boolean(),
});
const targetId = z.string().min(1).max(256);
// Rule V: the reviewed public link, or null when the review saw none.
const publicShareId = z.string().min(1).max(256).nullable();
// Rule N (c): the signed-in account the dialog reviewed under.
const reviewedAccountId = z.string().min(1).max(512);

const stateRequestSchema = z.strictObject({
  botId: customBotId,
  include: includeSchema.optional(),
});
// Rule N (a′): only the share record, for the Archive and Delete stop gate.
const recordRequestSchema = z.strictObject({
  botId: customBotId,
  recordOnly: z.literal(true),
});
const publishRequestSchema = z
  .strictObject({
    botId: customBotId,
    audience: z.enum(['team', 'organization', 'public']),
    teamId: targetId.optional(),
    organizationId: targetId.optional(),
    include: includeSchema,
    expectedContentHash: z.string().min(1).max(256).optional(),
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
    expectedPublicShareId: publicShareId.optional(),
    // Rule N: the share the dialog reviewed. Alone (no reviewed cloud
    // copy), it is Share again over an earlier share that didn't finish
    // (rule Q″): that record's pending create.
    expectedSharedBotId: targetId.optional(),
    expectedAccountId: reviewedAccountId,
    previewContentHash: z.string().min(1).max(256),
    // Rule U′: Publish update of the share named above; it never creates.
    update: z.literal(true).optional(),
  })
  // Rule V: the reviewed cloud copy is all four parts, or none was
  // reviewed (the share's id may then still name a pending create).
  .refine(
    (request) =>
      (request.expectedContentHash === undefined) ===
        (request.expectedUpdatedAt === undefined) &&
      (request.expectedContentHash === undefined) ===
        (request.expectedPublicShareId === undefined) &&
      (request.expectedContentHash === undefined ||
        request.expectedSharedBotId !== undefined),
  );
// Rule R2: a link retry carries the version the dialog reviewed.
const retryLinkRequestSchema = z.strictObject({
  botId: customBotId,
  retryPublicLink: z.literal(true),
  expectedSharedBotId: targetId,
  expectedAccountId: reviewedAccountId,
  expectedContentHash: z.string().min(1).max(256),
  expectedUpdatedAt: z.string().min(1).max(64),
  expectedPublicShareId: publicShareId,
});
// Rule N: Stop and Forget carry the share the dialog reviewed, or null
// when it saw a record it couldn't read.
const stopRequestSchema = z.strictObject({
  botId: customBotId,
  expectedSharedBotId: targetId.nullable(),
  forget: z.literal(true).optional(),
});

export interface BotShareHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  isEnabled: () => boolean;
  build: (
    botId: BotId,
    include: BotShareInclude,
  ) => Promise<BuiltSharedBotDocument>;
  readSettings: (botId: BotId) => Promise<BotSettingsFile>;
  /**
   * Rule Z: loads the Bot registry, then returns a synchronous check of a
   * Bot's lifecycle as the registry holds it when the check runs (the
   * refusal reason, or null while active). Rule N runs it after its last
   * await, so an archive that started during any read is seen.
   */
  lifecycleProbe: () => Promise<
    (botId: BotId) => 'unknown_bot' | 'archived' | null
  >;
  /**
   * The share record of an active or archived Bot, read only: Stop sharing
   * still runs when a delete stopped partway after archiving the Bot. An
   * unreadable file or malformed record is reported, not read as unshared.
   */
  readShareForCleanup: (botId: BotId) => Promise<BotShareCleanupRead>;
  updateSettings: (
    botId: BotId,
    patch: BotSettingsPatch,
    options?: BotHomeAvailabilityOptions,
  ) => Promise<BotSettingsFile>;
  /**
   * Rule N's bookkeeping write: saves the share record of a cloud write that
   * landed (or clears it after a confirmed delete), or puts a record back
   * after a refused or undone write. Every check of `updateSettings` but
   * the Labs gate (`recordBotShare`). Never for a forward effect.
   */
  recordShare: (
    botId: BotId,
    share: BotShareRecord | null,
    options?: BotHomeAvailabilityOptions,
  ) => Promise<BotSettingsFile>;
  /**
   * The signed-in cloud credential and the account it belongs to, or null
   * when signed out. Read once per operation.
   */
  resolveCredential: () => Promise<CanopyCloudCredentialContext | null>;
  client: BotShareClient;
  /** The cloud's web address for `path`, or null when it is unknown. */
  webUrl: (path: string) => string | null;
}

function contentHash(built: BuiltSharedBotDocument): string {
  return createHash('sha256')
    .update(serializeSharedBotForHash(built.document))
    .digest('hex');
}

function cloudStatus(error: unknown): number | undefined {
  return error instanceof CanopyCloudClientError ? error.status : undefined;
}

function failure(
  reason: BotShareFailureReason,
  message: string,
): { ok: false; reason: BotShareFailureReason; message: string } {
  return { ok: false, reason, message };
}

function errorMessage(error: unknown): string {
  // The cloud's own words (for example its install gate's 400 refusal),
  // without the client's "HTTP 400: " prefix.
  if (error instanceof CanopyCloudClientError && error.isValidatedServerError)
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
const EXPERIMENT_OFF_MESSAGE = 'Bots are turned off in Labs.';
/** Rule N (a) for Forget: the record the dialog saw was malformed. */
const MALFORMED_SHARE_RECORD = Symbol('malformed share record');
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
const PENDING_CREATE_SIGNED_OUT_MESSAGE =
  'Log in to confirm this Bot’s earlier share.';
const CREATE_UNCONFIRMED_MESSAGE =
  'Couldn’t confirm this Bot was shared, so it may be shared already. Try again or stop sharing it.';
const OLDER_CLOUD_LINK_MESSAGE =
  'Shared, but the cloud can’t publish its public link yet. Try again later.';

/**
 * Rule N: a refusal of the Bot availability guard (Bots off in Labs, the
 * Bot archived or gone, a link in its folder) as a typed result; null for
 * any other error. Nothing was written: the guard runs before any write.
 */
/** Rule Z: a read's value or its error, so every check runs after it. */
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

function guardRefusal(
  error: unknown,
): { ok: false; reason: BotShareFailureReason; message: string } | null {
  if (!(error instanceof BotHomeUnavailableError)) return null;
  return error.reason === 'experiment_off'
    ? failure('experiment_off', EXPERIMENT_OFF_MESSAGE)
    : failure('failed', error.message);
}

/** Rule N: the handler's own result, with a guard refusal typed. */
async function typedRefusals<T>(
  run: () => Promise<T>,
): Promise<T | { ok: false; reason: BotShareFailureReason; message: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = guardRefusal(error);
    if (refusal === null) throw error;
    return refusal;
  }
}

/**
 * Rule R4: a server before the reviewed routes has no such path. It answers
 * 404 (or 405) without the cloud's own words, having written nothing. The
 * cloud's own 404 for a Bot it can't find says so in its body.
 */
function olderCloud(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    !error.isValidatedServerError &&
    (error.status === 404 || error.status === 405)
  );
}

/**
 * Rule V: the cloud copy as the person reviewed it, its content hash, its
 * revision (`updatedAt`, which an audience change also moves) and its
 * public link (`publicShare?.externalId`, null for none). The link is its
 * own part: a revoke by a server before rule R1 doesn't move the revision.
 */
interface ReviewedVersion {
  readonly contentHash: string;
  readonly updatedAt: string;
  readonly publicShareId: string | null;
}

/**
 * Rule R2: the reviewed version a request carries, or null when it carries
 * none (a first share). Never the local record's: another window may have
 * saved a newer share there since this dialog's review.
 */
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

/** Rule V: a cloud row's public link, as {@link ReviewedVersion} holds it. */
function publicShareIdOf(row: SharedBotSummary): string | null {
  return row.publicShare?.externalId ?? null;
}

/** Rule R3: the audience a cloud row is shared with. */
function audienceOf(summary: SharedBotSummary): BotShareView['audience'] {
  // A public share is the creator's own (`private`) Bot with a public link.
  return summary.shareScope === 'private' ? 'public' : summary.shareScope;
}

/** One operation's credential and the account it belongs to. */
interface SignedIn {
  readonly credential: CanopyCloudCredentialContext;
  readonly accountId: string;
}

/**
 * Rule U: a cloud refusal that proves the write didn't happen (a 4xx). A
 * network error, a timeout or a 5xx may have landed.
 */
function definitelyRefused(error: unknown): boolean {
  const status = cloudStatus(error);
  return status !== undefined && status >= 400 && status < 500;
}

type PublicLinkResult =
  | {
      readonly kind: 'published';
      readonly publicShare: SharedBotPublicShareInfo;
      /** The cloud row's revision after the link (rule R1). */
      readonly revision: string;
    }
  /**
   * Worth retrying: the cloud didn't answer with a refusal. `confirmed` is
   * the version-checked public cloud row when the reread got that far.
   */
  | { readonly kind: 'failed'; readonly confirmed: SharedBotDetail | null }
  /** Rule V: the cloud copy is no longer the reviewed version. */
  | { readonly kind: 'changed' }
  /** Rule R3: the reviewed cloud row isn't shared publicly. */
  | { readonly kind: 'not_public' }
  /**
   * Rule E: the cloud answered "not found" for the share itself, which may
   * only mean this account lost access, so nothing confirms it either way.
   */
  | { readonly kind: 'missing' }
  /**
   * Rule R2: the cloud answered without the revision that proves it
   * checked the reviewed version, so the link isn't confirmed.
   */
  | { readonly kind: 'unconfirmed'; readonly confirmed: SharedBotDetail }
  /**
   * The cloud refused with its own words, or is older than the reviewed
   * routes (rule R4); retrying now can't help.
   */
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly confirmed: SharedBotDetail | null;
    }
  /** Rule N: the record or the Labs gate changed; nothing was sent. */
  | {
      readonly kind: 'blocked';
      readonly reason: BotShareFailureReason;
      readonly message: string;
    };

/**
 * Only the account that published a share may change or stop it: another
 * account's 404 can mean "no access" while the share stays live.
 */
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

export interface BotShareHandlers {
  getState: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareState>;
  getRecord: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareRecordState>;
  publish: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotSharePublishResponse>;
  stop: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareStopResponse>;
}

export function createBotShareHandlers(
  dependencies: BotShareHandlerDependencies,
): BotShareHandlers {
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
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error('Bots are shared only in this computer’s app window.');
  };
  // Rule D: the operation's one credential, read once at its start.
  const signedIn = async (): Promise<SignedIn | null> => {
    const credential = await dependencies.resolveCredential();
    const accountId = credential?.account?.id;
    return credential === null || accountId === undefined
      ? null
      : { credential, accountId };
  };
  /**
   * Rule U: this computer's share record. The lenient settings read shows
   * an unreadable file or a malformed record as "not shared"; this read
   * reports it (`undefined`), so it is never taken for a first share.
   */
  const storedShare = async (
    botId: BotId,
  ): Promise<BotShareRecord | null | undefined> => {
    const read = await dependencies.readShareForCleanup(botId);
    return read.status === 'read' ? read.share : undefined;
  };
  /**
   * Rule U, for Share and the link retry: the share record, read strictly
   * before any other settings read, then the lenient read (it refuses an
   * archived or deleted Bot). `undefined` when either can't read the file.
   */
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
  /**
   * Rule N, the one admission check of every forward write, made
   * immediately before it: (a) this computer's share record, read again
   * now, is still the share the request was reviewed for (`expected`: its
   * `sharedBotId`, null for "no share", or {@link MALFORMED_SHARE_RECORD}
   * for the malformed record a Forget saw), and rule N (c): the account
   * signed in now is `expectedAccountId` (null only for a Forget that sends
   * nothing to the cloud; signed out, unreadable or another account is
   * `changed_elsewhere`); (b) the Bot is active for a
   * write that publishes (`lifecycle: 'active'`; the lenient settings read
   * refuses an archived or deleted Bot), or active or archived for Stop
   * and Forget (the record read's own guard); (c) Bots are still on in
   * Labs. Rule Z: every input is awaited first (the account last), then
   * {@link admitWrite} makes every check at once, synchronously, with the
   * lifecycle and Labs read at that moment; each caller sends its write
   * straight after this returns null, so no check precedes an await. Rule
   * Q: the record carries no pending create but `pendingCreateKey`'s (none
   * for every write but a create's own). Null when the write may go ahead;
   * otherwise the typed refusal, and nothing is written. It never throws
   * for a guard refusal or a failed read.
   */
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
    // Rule Z: every awaited input first, the account last (the share
    // record has one writer, this per-Bot queue, so its read can't go stale
    // here; the account and the lifecycle can change at any time).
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
    // Then every check at once, with no await until the caller's write.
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
  /**
   * Rule Z: rule N's checks over inputs already read, synchronous, so no
   * await sits between the last check and the write. In order: (a) the
   * share record is the reviewed share; (b) the settings read passed and
   * the registry, read now, holds the Bot active; (c) the signed-in account
   * is the reviewed one; then Labs, read now. The typed refusal, or null.
   */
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
    account: SignedIn | null;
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
      // Rule Q: no write but the pending create's own while one is
      // unresolved.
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
    // Rule N (c): fail closed when the account can't be read.
    if (
      inputs.expectedAccountId !== null &&
      inputs.account?.accountId !== inputs.expectedAccountId
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    if (!dependencies.isEnabled())
      return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
    return null;
  };
  /**
   * After the cloud confirmed a share gone: clears its record, whatever the
   * Labs gate says. A deleted Bot's settings writer refuses it (`unknown_bot`);
   * the record then goes with the Bot's folder, and the share is gone all the
   * same.
   */
  const recordShareGone = async (botId: BotId): Promise<void> => {
    try {
      await dependencies.recordShare(botId, null, { allowArchived: true });
    } catch (error) {
      if (
        error instanceof BotHomeUnavailableError &&
        error.reason === 'unknown_bot'
      )
        return;
      throw error;
    }
  };

  /**
   * Rule Q″: a create is sent at most once, and a create whose outcome is
   * unknown is only ever fenced, never resent. This is the one place that
   * touches a pending create; the share read, Share, Update, the link retry,
   * Stop and Forget all call it, after their own identity check. It sends
   * the cloud's fence (`DELETE /bots/keyed/<key>`), which claims the key as
   * stopped and deletes the share the create made, if any, so the create
   * can never land after it. A create that was saved but never sent (a
   * refusal at its last admission check) is fenced the same way, which is
   * harmless. `fenced`: the pending create and the record are cleared. A
   * validated 404 means the key made a share this account can't read; it
   * never creates again, so the record stays as a share the cloud couldn't
   * confirm (`unconfirmed`, rule E), and Forget drops it (`fenced`). Any
   * other outcome keeps the pending create: a typed failure, never success.
   * Fencing only ever removes access, so it runs for an active, archived or
   * deleted Bot alike.
   */
  const fencePendingCreate = async (
    botId: BotId,
    stored: BotShareRecord,
    createKey: string,
    forget: boolean,
    accountOf: () => Promise<SignedIn | null>,
  ): Promise<
    | 'fenced'
    | 'unconfirmed'
    | { ok: false; reason: BotShareFailureReason; message: string }
  > => {
    const account = await accountOf();
    if (account === null)
      return failure('failed', PENDING_CREATE_SIGNED_OUT_MESSAGE);
    // Only the account that sent the create can fence it: another one's key
    // names another share.
    const refusal = otherAccountRefusal(stored, account.accountId);
    if (refusal !== null) return failure('failed', refusal);
    // Rule N, immediately before the fence.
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
  /**
   * Rule V: the one check that ties a cloud write to the reviewed version.
   * Rereads the cloud row; null when its content hash, revision or public
   * link differs from `reviewed`, or nothing was reviewed. Cloud errors are
   * the caller's.
   */
  const rereadReviewed = async (
    sharedBotId: string,
    reviewed: ReviewedVersion | null,
    credential: CanopyCloudCredentialContext,
  ): Promise<SharedBotDetail | null> => {
    const row = await dependencies.client.get(sharedBotId, credential);
    return reviewed !== null &&
      row.contentHash === reviewed.contentHash &&
      row.updatedAt === reviewed.updatedAt &&
      publicShareIdOf(row) === reviewed.publicShareId
      ? row
      : null;
  };
  // How a failed reread or link POST is answered (after the reread's own
  // "not found", which `publishLink` answers first).
  const linkFailure = (
    error: unknown,
    confirmed: SharedBotDetail | null,
  ): PublicLinkResult => {
    // The cloud's own compare: the row's version (or its audience) changed
    // after the reread.
    if (cloudStatus(error) === 409) return { kind: 'changed' };
    // Rule R4: a server without the reviewed route published nothing.
    if (olderCloud(error))
      return {
        kind: 'refused',
        message: OLDER_CLOUD_LINK_MESSAGE,
        confirmed,
      };
    // Rule E: a validated 404 from the reviewed route is the cloud's own
    // "not found" for the share, as Share, Stop and the share read treat it.
    if (cloudStatus(error) === 404) return { kind: 'missing' };
    // The cloud refused the stored copy with its own words (a 400 install
    // gate, or a 403 person-only refusal such as "Log in to share Bots."):
    // retrying can't help, so the dialog shows why instead of "Retry".
    if (
      error instanceof CanopyCloudClientError &&
      (error.status === 400 || error.status === 403) &&
      error.isValidatedServerError
    )
      return { kind: 'refused', message: errorMessage(error), confirmed };
    return { kind: 'failed', confirmed };
  };
  // The public link pins the cloud row's version: only the reviewed one, as
  // checked here and again by the cloud under its row lock.
  const publishLink = async (
    botId: BotId,
    sharedBotId: string,
    reviewed: ReviewedVersion,
    credential: CanopyCloudCredentialContext,
    expectedAccountId: string,
  ): Promise<PublicLinkResult> => {
    let row: SharedBotDetail | null;
    try {
      row = await rereadReviewed(sharedBotId, reviewed, credential);
    } catch (error) {
      // Rule E: the reread's "not found" is the share's own (every server
      // has that route), which may only mean this account lost access.
      if (cloudStatus(error) === 404) return { kind: 'missing' };
      return linkFailure(error, null);
    }
    if (row === null) return { kind: 'changed' };
    // Rule R3: whether a link fits is the version-checked cloud row's
    // audience, never the record's (a lost audience reply leaves the record
    // behind the cloud).
    if (audienceOf(row) !== 'public') return { kind: 'not_public' };
    // Rule N: the record is still this share, under the reviewed account,
    // the Bot still active, and Bots still on, after the reread.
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
      };
    } catch (error) {
      return linkFailure(error, row);
    }
  };

  const viewOf = (
    record: BotShareRecord,
    publicSharePath: string | null,
  ): BotShareView => ({
    sharedBotId: record.sharedBotId,
    audience: record.audience,
    publishedAt: record.publishedAt,
    includePlugins: record.includePlugins,
    includeRoutines: record.includeRoutines,
    link:
      record.audience === 'public'
        ? publicSharePath === null
          ? null
          : dependencies.webUrl(publicSharePath)
        : dependencies.webUrl(botSharePath(record.sharedBotId)),
  });

  /**
   * Rule R3, the one builder of the share read's view: a successful cloud
   * read is the share's state (its audience, link, revision and content
   * hash, "no link" included), whatever the record says, for example after
   * an update whose reply was lost. The record, with its cached link, stands
   * in only when the cloud can't be read.
   */
  const shareView = (
    record: BotShareRecord,
    remote: BotShareState['remote'],
  ): { view: BotShareView; contentHash: string } => {
    // A confirmed link (`externalId`, the public-share row's ID) is shown
    // at the Bot's own path, as the cloud builds it (`sharePath`), so the
    // cached link survives a revoke and republish elsewhere.
    // A create not yet confirmed (rule Q″) has no link to show.
    if (remote.status !== 'ok')
      return {
        view: viewOf(
          record,
          record.externalId === null || record.pendingCreate !== null
            ? null
            : botSharePath(record.sharedBotId),
        ),
        contentHash: record.publishedContentHash,
      };
    const { summary } = remote;
    const audience = audienceOf(summary);
    // CAN-9528: an update whose reply was lost published its pending
    // include choice exactly when the cloud copy has its content hash.
    const pending = record.pendingInclude;
    const published =
      pending !== null && pending.contentHash === summary.contentHash
        ? { includePlugins: pending.plugins, includeRoutines: pending.routines }
        : {};
    return {
      view: viewOf(
        {
          ...record,
          ...published,
          sharedBotId: summary.id,
          audience,
          publishedAt: summary.updatedAt,
        },
        audience === 'public' ? (summary.publicShare?.sharePath ?? null) : null,
      ),
      contentHash: summary.contentHash,
    };
  };

  const getState: BotShareHandlers['getState'] = async (event, request) => {
    admit(event);
    const parsed = stateRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled())
      throw new Error('Bots are turned off in Labs.');
    const botId: BotId = parsed.data.botId;
    // The lenient read refuses an archived or deleted Bot.
    await dependencies.readSettings(botId);
    let share = await storedShare(botId);
    if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
    const account = share === null ? null : await signedIn();
    // Rule Q″: a create whose outcome is unknown is never resent. The read
    // fences it before showing anything, in the Bot's queue like every
    // other share write, so the Bot then reads as not shared.
    let notice: BotShareState['notice'];
    let earlierShareFailure: BotShareState['earlierShareFailure'];
    if (share !== null && share.pendingCreate !== null) {
      // The read fences only the pending create it observed: a record
      // replaced while it waited (Stop, then another Share whose reply was
      // lost) is shown as it is now, never fenced by this read.
      const observed = {
        sharedBotId: share.sharedBotId,
        key: share.pendingCreate.key,
      };
      const fenced = await serialized(botId, async () => {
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
      if (fenced === 'fenced') notice = 'earlier_share_cancelled';
      else if (fenced !== null && typeof fenced !== 'string')
        earlierShareFailure = {
          reason: fenced.reason,
          message: fenced.message,
        };
      share = await storedShare(botId);
      if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
    }
    // Built before the cloud is asked: a Bot that can't be shared as it is
    // now fails here, with no cloud read.
    const requested = parsed.data.include;
    let include: BotShareInclude = requested ?? {
      plugins: share?.includePlugins ?? true,
      routines: share?.includeRoutines ?? true,
    };
    let built = await dependencies.build(botId, include);
    let remote: BotShareState['remote'] = { status: 'none' };
    const otherAccount =
      share === null || account === null
        ? null
        : otherAccountRefusal(share, account.accountId);
    if (otherAccount !== null) {
      // Another account's share: a known state, not a load failure. Its
      // read can't tell a live share from a gone one, so the cloud isn't
      // asked; only that account can change or stop it.
      remote = { status: 'other_account', message: otherAccount };
    } else if (
      share !== null &&
      (account === null ||
        // Rule Q″: the create couldn't be fenced, so nothing is known yet.
        share.pendingCreate !== null)
    ) {
      remote = { status: 'unavailable' };
    } else if (share !== null && account !== null) {
      try {
        remote = {
          status: 'ok',
          summary: summaryOf(
            await dependencies.client.get(
              share.sharedBotId,
              account.credential,
            ),
          ),
        };
      } catch (error) {
        // Rule E: a 404 may only mean this account lost access.
        remote = {
          status: cloudStatus(error) === 404 ? 'unconfirmed' : 'unavailable',
        };
      }
    }
    const shown = share === null ? null : shareView(share, remote);
    // CAN-9528, rule R3: unless the dialog chose, the preview carries what
    // the cloud's copy was published with. After an update whose reply was
    // lost, that is its pending choice, not the record's older one.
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
      built = await dependencies.build(botId, include);
    }
    const hash = contentHash(built);
    return {
      share: shown?.view ?? null,
      remote,
      include,
      currentContentHash: hash,
      changedSinceShared: shown !== null && shown.contentHash !== hash,
      document: built.document,
      excluded: built.excluded,
      screening: screenSharedBotContent(built.document),
      ...(notice === undefined ? {} : { notice }),
      ...(earlierShareFailure === undefined ? {} : { earlierShareFailure }),
    };
  };

  /**
   * Rule N (a′): the share this computer's record holds, read only: no
   * preview is built and the cloud isn't asked, so a Bot that can't be
   * shared as it is now (its instructions too long, say) still names its
   * share for Stop. An archived Bot passes (a delete that stopped partway
   * has archived it). Rejects when the record can't be read.
   */
  const getRecord: BotShareHandlers['getRecord'] = async (event, request) => {
    admit(event);
    const parsed = recordRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled())
      throw new Error('Bots are turned off in Labs.');
    const share = await storedShare(parsed.data.botId);
    if (share === undefined) throw new Error(SHARE_RECORD_UNREADABLE_MESSAGE);
    return { sharedBotId: share?.sharedBotId ?? null };
  };

  const publishNow = async (
    request: z.output<typeof publishRequestSchema>,
  ): Promise<BotSharePublishResponse> => {
    const botId: BotId = request.botId;
    const account = await signedIn();
    if (account === null) return failure('failed', SIGNED_OUT_MESSAGE);
    // Rule N (c): only under the account the dialog reviewed; a share made
    // after switching accounts would carry the other account's name.
    if (account.accountId !== request.expectedAccountId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    let stored = await shareBeforeWrite(botId);
    if (stored === undefined)
      return failure('share_state_unreadable', SHARE_RECORD_UNREADABLE_MESSAGE);
    // Rule N (a), before any network call: the record, a pending create
    // included, is the share the dialog reviewed (none for a create); a
    // share made since in another window is never changed, and a stale
    // Update never touches another share's pending create.
    if ((stored?.sharedBotId ?? null) !== (request.expectedSharedBotId ?? null))
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    // Rule U′: an update never creates. Publish update changes only the
    // confirmed share it names, from a review of its cloud copy; a share
    // stopped elsewhere, a review that failed, or a create that didn't
    // finish is refused before any network call. Only Share (after its
    // Anyone with the link confirmation, rule L) creates. Rule Z's
    // `admitWrite` then re-checks that record right before the update.
    if (
      request.update === true &&
      (stored === null ||
        stored.pendingCreate !== null ||
        reviewedOf(request) === null)
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    // Rule Q″: a share id with no reviewed cloud copy names only an earlier
    // share that didn't finish; a confirmed share is changed only from a
    // review of its cloud copy.
    if (
      stored !== null &&
      stored.pendingCreate === null &&
      reviewedOf(request) === null
    )
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    let built: BuiltSharedBotDocument;
    try {
      built = await dependencies.build(botId, request.include);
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
    // Rule D: only the version the person previewed (and saw the warnings
    // of) is shared; an edit since then is reviewed first.
    if (contentHash(built) !== request.previewContentHash)
      return failure('content_changed', CONTENT_CHANGED_MESSAGE);
    const { blocked } = screenSharedBotContent(built.document);
    const firstBlocked = blocked[0];
    if (firstBlocked !== undefined)
      return {
        ...failure('secret_detected', sharedBotSecretMessage(firstBlocked)),
        findings: blocked,
      };
    // A public share is the creator's own (`private`) Bot with a public
    // link, as for shared Agents: the cloud refuses a public link on a
    // Team or Organization share.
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
    // Rule V: the cloud copy the dialog showed (`existed: false` when
    // null). A share recorded since (another window) then counts as
    // changed, as does a reviewed share whose record is gone.
    const reviewed = reviewedOf(request);
    // Rule Q″: the reviewed share's earlier create, whose outcome is
    // unknown, is fenced, never resent; this Share then makes a new create
    // with a new key. A key that made a share this account can't read
    // leaves the share unconfirmed (rule E).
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
        // Rule V: a create only from a review that saw no share. A reviewed
        // share whose record is gone now (another window's Stop) is not
        // shared again unreviewed.
        if (reviewed !== null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        // Rule N, immediately before the create (the build took time).
        const blocked = await beforeWrite(
          botId,
          null,
          'active',
          request.expectedAccountId,
        );
        if (blocked !== null) return blocked;
        // Rule Q: no create without an identity Stop can reach. The create
        // is saved first as a pending record under the id the keyed create
        // gives it; the cloud's answer replaces it, a definite refusal
        // clears it, and an unknown outcome leaves it for the next share
        // operation to fence, never to resend (rule Q″,
        // `fencePendingCreate`).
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
        // A guard refusal here wrote nothing (the handler types it).
        await dependencies.updateSettings(botId, { share: pending });
        // Rule N again, immediately before the create is sent. Unless the
        // record now reads as another share or can't be read, the pending
        // create this queue saved is cleared on a refusal: nothing was sent.
        // Rule N (c): another signed-in account is `changed_elsewhere` while
        // the record still holds this pending create, so it is cleared too;
        // nothing was sent, so there is nothing to fence (rule Q″).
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
              // Left pending, the next share operation fences it (rule Q″).
              .catch(() => undefined);
          return late;
        }
        try {
          detail = await client.create({ ...body, createKey }, credential);
        } catch (error) {
          if (!definitelyRefused(error))
            // The create may have landed: the pending record is the share
            // Stop sharing reaches (it fences the key), so the dialog shows
            // it.
            return {
              ...failure('failed', CREATE_UNCONFIRMED_MESSAGE),
              savedShare: viewOf(pending, null),
            };
          await dependencies
            .recordShare(botId, null, { allowArchived: true })
            // Left pending, the next share operation fences it (rule Q″).
            .catch(() => undefined);
          throw error;
        }
        created = true;
      } else {
        let current: SharedBotDetail | null;
        try {
          current = await rereadReviewed(
            stored.sharedBotId,
            reviewed,
            credential,
          );
        } catch (error) {
          // Rule E: a 404 may only mean "no access"; the record stays, or a
          // second share would replace it.
          if (cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          throw error;
        }
        if (current === null || reviewed === null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        // Rule U: an update is marked pending first, so a lost reply can't
        // leave a stale audience (when it may move) or include choice
        // (CAN-9528) behind. The saved record below clears the mark; a
        // definite refusal puts the record back as it was.
        const movesAudience =
          stored.audience !== 'public' || request.audience !== 'public';
        const pendingMark: BotShareRecord = {
          ...stored,
          ...(movesAudience ? { pendingAudience: request.audience } : {}),
          pendingInclude: {
            plugins: request.include.plugins,
            routines: request.include.routines,
            contentHash: contentHash(built),
          },
        };
        // Rule N, immediately before the first write (after the reread).
        const blocked = await beforeWrite(
          botId,
          stored.sharedBotId,
          'active',
          request.expectedAccountId,
        );
        if (blocked !== null) return blocked;
        // A guard refusal here wrote nothing (the handler types it).
        await dependencies.updateSettings(botId, { share: pendingMark });
        // Rule N again, immediately before the update is sent. This queue
        // wrote the record, so unless it now reads as another share or
        // can't be read, the pending mark goes back on any refusal (Labs
        // off, the Bot archived, rule N (c): another signed-in account,
        // which is `changed_elsewhere` while the record is still this
        // share), as for a definite refusal.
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
              .recordShare(botId, stored, { allowArchived: true })
              // Left pending, the record still counts as a live share.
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
          // Rule V: the cloud compares the reviewed hash and revision again
          // under its row lock.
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
              .recordShare(botId, stored, { allowArchived: true })
              // Left pending, the record still counts as a live share.
              .catch(() => undefined);
          // Rule E: a validated 404 from the reviewed route is the cloud's
          // own "not found" for the share, which may only mean this account
          // lost access; an older server's 404 stays rule R4's, below.
          if (!olderCloud(error) && cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          throw error;
        }
      }
    } catch (error) {
      // Rule V: the cloud copy (its content, revision or audience) moved
      // since the review.
      if (cloudStatus(error) === 409)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
      // Rule R4: a server without the reviewed update route wrote nothing
      // (the record went back above, as for any refusal).
      if (olderCloud(error)) return failure('failed', OLDER_CLOUD_MESSAGE);
      if (
        error instanceof CanopyCloudClientError &&
        error.serverCode === SHARED_BOT_SECRET_DETECTED_CODE
      )
        return failure('secret_detected', errorMessage(error));
      return failure('failed', errorMessage(error));
    }
    // Rule U: a new share is recorded before anything public exists. Its
    // cloud id and revision are saved (the public audience still pending)
    // before the link is published, so a later failed save or an exit can't
    // leave a public link that Stop sharing never reaches. A new share this
    // computer can't record is removed again.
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
        // A pending create left behind would otherwise be resent, and make
        // the share again.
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
    // Rule R1: a published link moves the cloud row's revision.
    let revision = detail.updatedAt;
    let publicLinkFailed = false;
    let publicLinkRefusal: {
      readonly reason: BotShareFailureReason;
      readonly message: string;
    } | null = null;
    if (request.audience === 'public' && publicShare?.upToDate !== true) {
      // Rule V: the version just written is the reviewed one.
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
    // The cloud answered with this audience.
    const record = recordOf(
      request.audience === 'public' ? (publicShare?.externalId ?? null) : null,
      null,
      revision,
    );
    try {
      await dependencies.recordShare(botId, record, { allowArchived: true });
    } catch (error) {
      // An updated share keeps its id, so the old record still finds it, as
      // does the record a new public share saved before its link.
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
    // Rule U, a partial result: the share itself landed (and is recorded);
    // only its public link was refused. The saved share goes back so the
    // dialog shows Stop sharing.
    if (publicLinkRefusal !== null)
      return {
        ...failure(publicLinkRefusal.reason, publicLinkRefusal.message),
        savedShare: viewOf(record, null),
      };
    return {
      ok: true,
      share: viewOf(
        record,
        request.audience === 'public' ? (publicShare?.sharePath ?? null) : null,
      ),
      publicLinkFailed,
    };
  };

  // Rule D: Retry after a failed public link publishes only the link of the
  // version already shared; nothing is rebuilt or uploaded. Rule R2: only
  // the version the dialog reviewed, never what the record holds now.
  const retryLinkNow = async (
    botId: BotId,
    expectedSharedBotId: string,
    expectedAccountId: string,
    reviewed: ReviewedVersion,
  ): Promise<BotSharePublishResponse> => {
    const account = await signedIn();
    if (account === null) return failure('failed', SIGNED_OUT_MESSAGE);
    // Rule N (c): only under the account the dialog reviewed.
    if (account.accountId !== expectedAccountId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    const stored = await shareBeforeWrite(botId);
    if (stored === undefined)
      return failure('share_state_unreadable', SHARE_RECORD_UNREADABLE_MESSAGE);
    // Rule R3: whether the share is public is the cloud row's call, checked
    // in `publishLink`; the record's audience may trail it.
    if (stored === null) return failure('failed', NOT_PUBLIC_MESSAGE);
    // Rule N (a), before any network call: only the link of the share the
    // dialog reviewed, and never another share's pending create.
    if (stored.sharedBotId !== expectedSharedBotId)
      return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
    // Rule Q″: a create whose outcome is unknown is fenced, never resent,
    // so there is no share left to publish a link for.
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
    // Rule R3: once the reread confirmed the cloud row public at the
    // reviewed revision, a reply without the link is built from that row
    // (public, its revision, no link), not from a record a lost audience
    // reply left behind, so a retry from it carries the cloud's revision.
    const unpublished = (confirmed: SharedBotDetail | null): BotShareView =>
      confirmed === null
        ? viewOf(stored, null)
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
    // Rule N: nothing was sent.
    if (link.kind === 'blocked') return failure(link.reason, link.message);
    // Rule E: the record stays, and the share read offers Forget.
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
    // The cloud row confirmed a public share at the reviewed revision: it
    // is the audience now, whatever an earlier lost reply left pending.
    const record: BotShareRecord = {
      ...stored,
      audience: 'public',
      pendingAudience: null,
      publishedContentHash: reviewed.contentHash,
      externalId: link.publicShare.externalId,
      publishedAt: link.revision,
    };
    await dependencies.recordShare(botId, record, { allowArchived: true });
    return {
      ok: true,
      share: viewOf(record, link.publicShare.sharePath),
      publicLinkFailed: false,
    };
  };

  const publish: BotShareHandlers['publish'] = async (event, request) => {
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
    return serialized(data.botId, () => typedRefusals(() => publishNow(data)));
  };

  const stop: BotShareHandlers['stop'] = async (event, request) => {
    admit(event);
    const parsed = stopRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid Bot share request.');
    if (!dependencies.isEnabled())
      return failure('experiment_off', EXPERIMENT_OFF_MESSAGE);
    const botId: BotId = parsed.data.botId;
    const expected = parsed.data.expectedSharedBotId;
    const forget = parsed.data.forget === true;
    const stopNow = async (): Promise<BotShareStopResponse> => {
      // Rule D: one credential for the whole operation, read when first
      // needed.
      let accountRead: Promise<SignedIn | null> | null = null;
      const accountOnce = (): Promise<SignedIn | null> =>
        (accountRead ??= signedIn());
      const read = await dependencies.readShareForCleanup(botId);
      if (read.status !== 'read') {
        if (!forget)
          return failure(
            'share_state_unreadable',
            SHARE_STATE_UNREADABLE_MESSAGE,
          );
        // Rule N (a): only a dialog that saw this unreadable record may
        // forget it.
        if (expected !== null)
          return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
        // Forget this share: drop a malformed record; an unreadable file
        // is left as it is (its other settings already read as defaults).
        if (read.status === 'malformed_share') {
          // Rule N, immediately before the write.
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
      // Rule U: success with no cloud call only when the record was read
      // and there is none.
      if (stored === null) return { ok: true };
      // Rule N (a): a stale Stop or Forget never reaches a share made since
      // (another window's Forget, then Share), nor its pending create.
      if (stored.sharedBotId !== expected)
        return failure('changed_elsewhere', CHANGED_ELSEWHERE_MESSAGE);
      // Rule Q″: Stop and Forget never send a create. A create whose
      // outcome is unknown is fenced instead.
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
        // Forget this share: the person chose to drop the record the cloud
        // couldn't confirm; nothing is sent. Rule N, immediately before the
        // write, a forward effect.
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
        // Rule N, immediately before the delete.
        const blocked = await beforeWrite(
          botId,
          expected,
          'active_or_archived',
          account.accountId,
          SHARE_STATE_UNREADABLE_MESSAGE,
        );
        if (blocked !== null) return blocked;
        try {
          await dependencies.client.remove(
            stored.sharedBotId,
            account.credential,
          );
        } catch (error) {
          // Rule E: only the cloud's successful delete confirms the share
          // gone. A 404 may only mean this account can't see it anymore, so
          // the record stays and the person may forget it.
          if (cloudStatus(error) === 404)
            return failure('unconfirmed', UNCONFIRMED_MESSAGE);
          return failure('failed', errorMessage(error));
        }
        // A delete that stopped partway has already archived the Bot. After
        // a confirmed delete this records what landed, so it always runs,
        // even when Bots were turned off while the delete was in flight.
        await recordShareGone(botId);
      }
      return { ok: true };
    };
    return serialized(botId, () => typedRefusals(stopNow));
  };

  return { getState, getRecord, publish, stop };
}

export function registerBotShareHandlers(
  dependencies: BotShareHandlerDependencies,
): void {
  const handlers = createBotShareHandlers(dependencies);
  // The record-only read (rule N a′) shares the state channel, as the link
  // retry shares the publish channel.
  registerIpcHandler<[unknown], BotShareState | BotShareRecordState>(
    IPC_CHANNELS.botsShareGetState,
    (event, request) =>
      recordRequestSchema.safeParse(request).success
        ? handlers.getRecord(event, request)
        : handlers.getState(event, request),
  );
  registerIpcHandler<[unknown], BotSharePublishResponse>(
    IPC_CHANNELS.botsSharePublish,
    (event, request) => handlers.publish(event, request),
  );
  registerIpcHandler<[unknown], BotShareStopResponse>(
    IPC_CHANNELS.botsShareStop,
    (event, request) => handlers.stop(event, request),
  );
}

const shareSourceId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const importSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('public'), externalId: shareSourceId }),
  z.strictObject({ kind: z.literal('shared'), sharedBotId: shareSourceId }),
]);
const inspectImportRequestSchema = z.strictObject({
  source: importSourceSchema,
});
const importRequestSchema = z.strictObject({
  source: importSourceSchema,
  expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/),
  addAnotherCopy: z.boolean(),
  idempotencyKey: z
    .string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_-]+$/),
  linkAudience: z.enum(['PUBLIC', 'TEAM', 'ORGANIZATION']).optional(),
});

export interface BotShareImportHandlerDependencies {
  /** True only for the live main frame of this computer's own app window. */
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  importer: () => Promise<SharedBotImporter>;
}

export interface BotShareImportHandlers {
  inspect: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareInspectImportResponse>;
  importBot: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<BotShareImportResponse>;
}

export function createBotShareImportHandlers(
  dependencies: BotShareImportHandlerDependencies,
): BotShareImportHandlers {
  const admit = (event: IpcMainInvokeEvent): void => {
    if (!dependencies.isTrustedSender(event))
      throw new Error(
        'Shared Bots are added only in this computer’s app window.',
      );
  };
  return {
    inspect: async (event, request) => {
      admit(event);
      const parsed = inspectImportRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid shared Bot request.');
      return (await dependencies.importer()).inspect(parsed.data.source);
    },
    importBot: async (event, request) => {
      admit(event);
      const parsed = importRequestSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid shared Bot request.');
      return (await dependencies.importer()).importBot(parsed.data);
    },
  };
}

export function registerBotShareImportHandlers(
  dependencies: BotShareImportHandlerDependencies,
): void {
  const handlers = createBotShareImportHandlers(dependencies);
  registerIpcHandler<[unknown], BotShareInspectImportResponse>(
    IPC_CHANNELS.botsShareInspectImport,
    (event, request) => handlers.inspect(event, request),
  );
  registerIpcHandler<[unknown], BotShareImportResponse>(
    IPC_CHANNELS.botsShareImport,
    (event, request) => handlers.importBot(event, request),
  );
}
