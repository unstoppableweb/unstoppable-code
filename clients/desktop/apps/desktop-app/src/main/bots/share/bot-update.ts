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
  currentAccount: () => Promise<string | null>;
  fetch: (source: SharedBotSource) => Promise<FetchedSharedBot>;
  checkInstallable: (raw: unknown) => Promise<SharedBotValidationResult>;
  listBotIds: () => Promise<readonly BotId[]>;
  readInstalledFrom: (botId: BotId) => Promise<BotInstalledFrom | null>;
  readLocalCopy: (botId: BotId) => Promise<LocalBotCopy>;
  dismiss: (
    botId: BotId,
    expected: { readonly installedContentHash: string },
    contentHash: string,
  ) => Promise<boolean>;
  apply: (
    botId: BotId,
    installed: BotInstalledFrom,
    target: SharedBotUpdateTarget,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<'applied' | 'login_required' | 'failed'>;
  logCheckFailure: (error: unknown) => void;
  now: () => number;
  errors: { readonly CanopyCloudClientError: typeof CanopyCloudClientError };
}

export interface SharedBotUpdateChecker {
  check: (botId: BotId) => Promise<BotSharedUpdateState | null>;
  checkAll: () => Promise<Record<string, BotSharedUpdateState>>;
  review: (botId: BotId) => Promise<BotSharedUpdateReviewResult>;
  reviewRead: (botId: BotId) => Promise<{
    readonly review: BotSharedUpdateReviewResult;
    readonly read: SharedBotUpdateReviewedRead | null;
  }>;
  seen: (
    botId: BotId,
    contentHash: string,
  ) => Promise<{ readonly installedContentHash: string } | null>;
  dismiss: (botId: BotId, contentHash: string) => Promise<boolean>;
  apply: (
    botId: BotId,
    expectedLatestContentHash: string,
  ) => Promise<BotSharedUpdateApplyResult>;
  applyRead: (
    botId: BotId,
    expectedLatestContentHash: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<{
    readonly result: BotSharedUpdateApplyResult;
    readonly read: SharedBotUpdateReviewedRead | null;
  }>;
}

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

export const upToDate = sharedBotCopyUpToDate;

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
