/**
 * "Update available" for a shared Bot's copy (CAN-9529): check whether its
 * creator shared a newer version, show what an update would change, and
 * Not now, and Update (S7b, `bot-update-apply.ts`).
 *
 * - R1/R2: the check, its cache and backoff are core-runtime's
 *   (`createSharedBotUpdateReads`), which core-daemon serves as
 *   `core.bots.sharedUpdates.check` (CAN-9910 B4b), with the one cache.
 *   core-daemon serves Review too, made here (`reviewRead`), and records
 *   what its read found; nothing of it stays here. Main's own reads serve
 *   only its in-process fallback, with no core-daemon, and Update.
 * - R3: Not now takes only the hash this computer last fetched for the
 *   Bot and reader (`seen`), and writes it only while the copy is still the
 *   version that fetch saw. The write is core-daemon's
 *   (`core.bots.sharedUpdates.dismiss`, CAN-9910 B4a), which asks `seen`
 *   through `owner.bots.sharedUpdates.seen`; `dismiss` here is the same
 *   core-runtime rule for main's pre-send fallback.
 * - R6/U1: Review and Update read the share through the one install gate
 *   (`loadLatest`); a refusal is a closed reason, never the server's text.
 *   Update writes only the version Review showed.
 */
import { createHash } from 'node:crypto';
import {
  serializeSharedBotForHash,
  type SharedBotValidationResult,
} from '@canopy/protocol/bots';
import type {
  BotSharedUpdateApplyResult,
  BotSharedUpdateReviewResult,
  BotSharedUpdateState,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  createSharedBotUpdateReads,
  dismissSharedBotUpdate,
  sharedBotCopyUpToDate,
  sharedBotUpdateOffered,
  type SharedBotUpdateCloudStatus,
} from '@canopy/core-runtime/node/bots/bot-home';
import type { SharedBotSource } from '@canopy/protocol/bots/share-desktop';
import type { CanopyCloudClientError } from '../../canopy-cloud/client';
import type { BotInstalledFrom } from '../bot-settings';
import {
  computeSharedBotUpdateDiff,
  type LocalBotCopy,
} from './bot-update-diff';
import type { SharedBotUpdateTarget } from './bot-update-apply';
import { reviewedName } from './bot-update-name';
import type { FetchedSharedBot } from './import-shared-bot';

export interface SharedBotUpdateDependencies {
  isEnabled: () => boolean;
  /** The signed-in person's account, or null for a guest or signed out. */
  currentAccount: () => Promise<string | null>;
  /** Throws `CanopyCloudClientError` when the cloud refuses. */
  fetch: (source: SharedBotSource) => Promise<FetchedSharedBot>;
  /** The one install gate (CAN-9523). */
  checkInstallable: (raw: unknown) => Promise<SharedBotValidationResult>;
  /** This computer's active custom Bots. */
  listBotIds: () => Promise<readonly BotId[]>;
  /** A Bot's provenance, or null; throws when its settings can't be read. */
  readInstalledFrom: (botId: BotId) => Promise<BotInstalledFrom | null>;
  readLocalCopy: (botId: BotId) => Promise<LocalBotCopy>;
  /** The settings CAS (`BotSettingsStore.dismissUpdate`): false when nothing was written. */
  dismiss: (
    botId: BotId,
    expected: { readonly installedContentHash: string },
    contentHash: string,
  ) => Promise<boolean>;
  /** `applySharedBotUpdate` (S7b). */
  apply: (
    botId: BotId,
    installed: BotInstalledFrom,
    target: SharedBotUpdateTarget,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<'applied' | 'login_required' | 'failed'>;
  logCheckFailure: (error: unknown) => void;
  now: () => number;
  /**
   * Main's own class. This module is built into main's shared-Bot update
   * leaf (CAN-10050), where an imported class would be a copy that never
   * matches `instanceof`.
   */
  errors: { readonly CanopyCloudClientError: typeof CanopyCloudClientError };
}

export interface SharedBotUpdateChecker {
  check: (botId: BotId) => Promise<BotSharedUpdateState | null>;
  checkAll: () => Promise<Record<string, BotSharedUpdateState>>;
  review: (botId: BotId) => Promise<BotSharedUpdateReviewResult>;
  /**
   * Review for core-daemon (`owner.bots.sharedUpdates.review`): the same
   * result, and what its read found instead of recording it here.
   */
  reviewRead: (botId: BotId) => Promise<{
    readonly review: BotSharedUpdateReviewResult;
    readonly read: SharedBotUpdateReviewedRead | null;
  }>;
  /**
   * R3: the installed copy the last read of the share saw, when
   * `contentHash` is the version that read returned for this Bot and its
   * reader; otherwise null. Answers `owner.bots.sharedUpdates.seen`.
   */
  seen: (
    botId: BotId,
    contentHash: string,
  ) => Promise<{ readonly installedContentHash: string } | null>;
  /** In-process Not now, for main's pre-send fallback. */
  dismiss: (botId: BotId, contentHash: string) => Promise<boolean>;
  apply: (
    botId: BotId,
    expectedLatestContentHash: string,
  ) => Promise<BotSharedUpdateApplyResult>;
  /**
   * Apply for core-daemon (`owner.bots.sharedUpdates.apply`): the same
   * result, and what its read found instead of recording it here.
   */
  applyRead: (
    botId: BotId,
    expectedLatestContentHash: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<{
    readonly result: BotSharedUpdateApplyResult;
    readonly read: SharedBotUpdateReviewedRead | null;
  }>;
}

/** What a read of the share found, for `reader` (main's own reader name). */
export type SharedBotUpdateReviewedRead =
  | {
      readonly outcome: 'read';
      readonly reader: string;
      readonly contentHash: string;
      readonly installedContentHash: string;
    }
  | { readonly outcome: 'gone'; readonly reader: string };

type Latest =
  | { readonly ok: false; readonly result: BotSharedUpdateReviewResult }
  | {
      readonly ok: true;
      readonly installed: BotInstalledFrom;
      readonly target: SharedBotUpdateTarget;
    };

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type RefusalReason = Extract<
  BotSharedUpdateReviewResult,
  { status: 'refused' }
>['reason'];

function refused(reason: RefusalReason): BotSharedUpdateReviewResult {
  return { status: 'refused', reason };
}

const REVIEW = {
  labsOff: refused('experiment_off'),
  login: refused('login_required'),
  gone: refused('not_found'),
  invalid: refused('not_installable'),
  failed: refused('failed'),
} as const;

function cloudStatus(
  errors: SharedBotUpdateDependencies['errors'],
  error: unknown,
): SharedBotUpdateCloudStatus {
  if (!(error instanceof errors.CanopyCloudClientError)) return undefined;
  if (error.code === 'missing-api-key' || error.status === 401) return 'login';
  return error.status;
}

/** Rule A (core-runtime's): see `sharedBotCopyUpToDate`. */
export const upToDate = sharedBotCopyUpToDate;

/** Rule A (core-runtime's): see `sharedBotUpdateOffered`. */
export const offered = sharedBotUpdateOffered;

export function createSharedBotUpdateChecker(
  dependencies: SharedBotUpdateDependencies,
): SharedBotUpdateChecker {
  const cloudStatusOf = (error: unknown): SharedBotUpdateCloudStatus =>
    cloudStatus(dependencies.errors, error);
  const reads = createSharedBotUpdateReads({
    ...dependencies,
    cloudStatus: cloudStatusOf,
  });

  const readInstalled = async (
    botId: BotId,
  ): Promise<BotInstalledFrom | null> => {
    try {
      return await dependencies.readInstalledFrom(botId);
    } catch {
      return null;
    }
  };

  /** Records a read in main's own reads (its in-process check, Update). */
  const noteHere =
    (botId: BotId) =>
    (read: SharedBotUpdateReviewedRead): void => {
      if (read.outcome === 'gone') reads.noteGone(botId, read.reader);
      else
        reads.noteRead(
          botId,
          read.reader,
          read.contentHash,
          read.installedContentHash,
        );
    };

  /**
   * R6/U1: the share's latest version through the one install gate. What
   * the read found goes to `note`.
   */
  const loadLatest = async (
    botId: BotId,
    note: (read: SharedBotUpdateReviewedRead) => void,
  ): Promise<Latest> => {
    const refuse = (result: BotSharedUpdateReviewResult): Latest => ({
      ok: false,
      result,
    });
    if (!dependencies.isEnabled()) return refuse(REVIEW.labsOff);
    const installed = await readInstalled(botId);
    if (installed === null) return refuse({ status: 'none' });
    const reader = await reads.readerOf(installed.source);
    if (reader === null) return refuse(REVIEW.login);
    let fetched: FetchedSharedBot;
    try {
      fetched = await dependencies.fetch(installed.source);
    } catch (error) {
      const status = cloudStatusOf(error);
      if (status === 'login') return refuse(REVIEW.login);
      if (status === 404 || status === 403) {
        note({ outcome: 'gone', reader });
        return refuse(REVIEW.gone);
      }
      return refuse(REVIEW.failed);
    }
    if (installed.source.kind === 'shared' && fetched.reader !== reader)
      return refuse(REVIEW.failed);
    const checked = await dependencies.checkInstallable(fetched.document);
    if (!checked.ok) return refuse(REVIEW.invalid);
    const contentHash = sha256(serializeSharedBotForHash(checked.document));
    if (contentHash !== fetched.contentHash) return refuse(REVIEW.invalid);
    note({
      outcome: 'read',
      reader,
      contentHash,
      installedContentHash: installed.installedContentHash,
    });
    return {
      ok: true,
      installed,
      target: {
        source: installed.source,
        document: checked.document,
        contentHash,
        reader,
      },
    };
  };

  const reviewWith = async (
    botId: BotId,
    note: (read: SharedBotUpdateReviewedRead) => void,
  ): Promise<BotSharedUpdateReviewResult> => {
    const loaded = await loadLatest(botId, note);
    if (!loaded.ok) return loaded.result;
    const { installed, target } = loaded;
    if (upToDate(installed, target.contentHash)) return { status: 'none' };
    let local: LocalBotCopy;
    try {
      local = await dependencies.readLocalCopy(botId);
    } catch {
      return REVIEW.failed;
    }
    const name = reviewedName(installed, local, target.document);
    return {
      status: 'ready',
      latestContentHash: target.contentHash,
      // Rule A: a pending record means an Update started and hasn't ended.
      unfinished: installed.pendingUpdate !== undefined,
      diff: {
        ...computeSharedBotUpdateDiff(botId, installed, local, target.document),
        ...(name === undefined ? {} : { name }),
      },
    };
  };

  const review: SharedBotUpdateChecker['review'] = (botId) =>
    reviewWith(botId, noteHere(botId));

  const reviewRead: SharedBotUpdateChecker['reviewRead'] = async (botId) => {
    let read: SharedBotUpdateReviewedRead | null = null;
    const result = await reviewWith(botId, (found) => {
      read = found;
    });
    return { review: result, read };
  };

  /** U2/Rule A: the stored copy is `expected` with no unfinished Update. */
  const isUpToDate = async (
    botId: BotId,
    expected: string,
  ): Promise<boolean> => {
    const stored = await readInstalled(botId);
    return stored !== null && upToDate(stored, expected);
  };

  const applyWith = async (
    botId: BotId,
    expected: string,
    note: (read: SharedBotUpdateReviewedRead) => void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<BotSharedUpdateApplyResult> => {
    const failed: BotSharedUpdateApplyResult = {
      status: 'refused',
      reason: 'failed',
    };
    if (options?.signal?.aborted) return failed;
    if (!dependencies.isEnabled())
      return { status: 'refused', reason: 'experiment_off' };
    if (await isUpToDate(botId, expected)) return { status: 'applied' };
    const loaded = await loadLatest(botId, note);
    if (!loaded.ok)
      return loaded.result.status === 'refused' ? loaded.result : failed;
    if (options?.signal?.aborted) return failed;
    // U1: only the version Review showed; nothing is written.
    if (loaded.target.contentHash !== expected)
      return { status: 'refused', reason: 'newer_version' };
    const outcome = await dependencies.apply(
      botId,
      loaded.installed,
      loaded.target,
      options,
    );
    if (outcome === 'login_required')
      return { status: 'refused', reason: 'login_required' };
    return outcome === 'applied' || (await isUpToDate(botId, expected))
      ? { status: 'applied' }
      : failed;
  };

  const apply: SharedBotUpdateChecker['apply'] = (botId, expected) =>
    applyWith(botId, expected, noteHere(botId));

  const applyRead: SharedBotUpdateChecker['applyRead'] = async (
    botId,
    expected,
    options,
  ) => {
    let read: SharedBotUpdateReviewedRead | null = null;
    const result = await applyWith(
      botId,
      expected,
      (found) => {
        read = found;
      },
      options,
    );
    return { result, read };
  };

  return {
    check: reads.check,
    apply,
    applyRead,
    checkAll: reads.checkAll,
    review,
    reviewRead,
    seen: reads.seen,
    dismiss: (botId, contentHash) =>
      dismissSharedBotUpdate(
        {
          isEnabled: dependencies.isEnabled,
          seen: reads.seen,
          dismissUpdate: dependencies.dismiss,
        },
        botId,
        contentHash,
      ),
  };
}
