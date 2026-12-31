import {
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  type BotSharedUpdateApplyParams,
  type BotSharedUpdateApplyResult,
  type BotSharedUpdateDismissParams,
  type BotSharedUpdateDismissResult,
  type BotSharedUpdateReviewParams,
  type BotSharedUpdateReviewResult,
  type BotSharedUpdatesCheckParams,
  type BotSharedUpdatesCheckResult,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  createSharedBotUpdateReads,
  createSharedBotUpdateReporter,
  dismissSharedBotUpdate,
  toCoreBotOperationError,
  type BotInstalledFrom,
  type SharedBotUpdateDismissPorts,
  type SharedBotUpdateReadDependencies,
} from './bot-home';
import type { CoreBotsModuleResult } from './module';

/** What the daemon serves for Slices B4a and B4b (CAN-9910). */
export const CORE_BOTS_SHARED_UPDATES_QUERY_DEFINITIONS = {
  'core.bots.sharedUpdates.check':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.check'],
  'core.bots.sharedUpdates.review':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.review'],
} as const;

/**
 * What Review's own read of the share found (see `ownerReview`): the
 * share's hash and the installed copy it saw, or the share gone (404/403),
 * for `reader` (`public`, or the signed-in account's key).
 */
export type SharedBotUpdateReviewRead =
  | {
      readonly gone: false;
      readonly reader: string;
      readonly contentHash: string;
      readonly installedContentHash: string;
    }
  | { readonly gone: true; readonly reader: string };

export const CORE_BOTS_SHARED_UPDATES_INSTRUCTION_DEFINITIONS = {
  'core.bots.sharedUpdates.dismiss':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.dismiss'],
  'core.bots.sharedUpdates.apply':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.apply'],
} as const;

/**
 * Extra owner grants for B4a (`core.bots.sharedUpdates.dismiss`) and B4b
 * (`core.bots.sharedUpdates.check`, which reads the share with the person's
 * credential through the owner).
 */
export const CORE_BOTS_SHARED_UPDATES_OWNER_GRANTS = [
  BOT_GRANTS.sharedUpdatesRead,
  BOT_GRANTS.sharedUpdatesWrite,
] as const;

export interface CoreBotsSharedUpdatesModuleOptions {
  /** B1's module, so reads and the dismissal use its one settings store. */
  readonly bots: Pick<
    CoreBotsModuleResult,
    'settings' | 'visibility' | 'emitEvent'
  >;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  /**
   * The owner cloud transport (B4b): the signed-in account and one read of
   * a copy's share, made by Electron main with the person's credential.
   */
  readonly cloud: Pick<
    SharedBotUpdateReadDependencies,
    'currentAccount' | 'fetch' | 'cloudStatus'
  >;
  /**
   * What Electron main read itself (Review, or its pre-send fallback),
   * asked when this module's own reads don't know the version; null when
   * no owner answers. See `SharedBotUpdateDismissPorts.seen`.
   */
  readonly ownerSeen: SharedBotUpdateDismissPorts['seen'];
  /**
   * Review update, made by Electron main (the diff needs the share's
   * document and the copy's own files), with what its read found; null
   * when no owner answers.
   */
  readonly ownerReview: (botId: BotId) => Promise<{
    readonly review: BotSharedUpdateReviewResult;
    readonly read: SharedBotUpdateReviewRead | null;
  } | null>;
  /**
   * Apply update, made by Electron main (routine writes are main's
   * automations), with what its read found; null when no owner answers.
   */
  readonly ownerApply?: (
    botId: BotId,
    expectedLatestContentHash: string,
  ) => Promise<{
    readonly result: BotSharedUpdateApplyResult;
    readonly read: SharedBotUpdateReviewRead | null;
  } | null>;
  readonly logCheckFailure: (error: unknown) => void;
  readonly now?: () => number;
}

/**
 * Core Bots shared-update module (CAN-9910, Slices B4a and B4b): the update
 * check of every shared Bot's copy, and Not now. The share is read through
 * the owner cloud transport, as Electron main keeps the cloud credential.
 * This module's reads are the one cache of what this computer read from the
 * shares: Review is served here too, made by main (`ownerReview`), and what
 * its read found is recorded in them, so the windows offer, and Not now
 * dismisses, the version Review listed. Update stays with main for now (its
 * routine writes are main's automations).
 */
export function createCoreBotsSharedUpdatesModule(
  options: CoreBotsSharedUpdatesModuleOptions,
): RuntimeModule {
  let stopped = false;
  const reads = createSharedBotUpdateReads({
    isEnabled: options.isEnabled,
    currentAccount: options.cloud.currentAccount,
    fetch: options.cloud.fetch,
    cloudStatus: options.cloud.cloudStatus,
    // Active custom Bots only: an archived copy is not checked.
    listBotIds: async () =>
      (await options.bots.visibility.readVisibleBots())
        .filter(
          (bot) =>
            bot.kind === 'custom' &&
            bot.botId !== APP_ADVISOR_BOT_ID &&
            bot.archive === undefined,
        )
        .map((bot) => bot.botId),
    readInstalledFrom: async (botId) =>
      (await options.bots.settings.read(botId)).installedFrom,
    logCheckFailure: options.logCheckFailure,
    now: options.now ?? ((): number => Date.now()),
  });
  // Monotonic observation generation per Bot so a late Apply reply cannot
  // overwrite a newer update observation (e.g. a concurrent check seeing V3
  // while Apply wrote V2).
  let nextObservationGen = 0;
  let globalObservationGen = 0;
  const botObservationGen = new Map<BotId, number>();
  const currentGen = (botId: BotId): number =>
    Math.max(globalObservationGen, botObservationGen.get(botId) ?? 0);
  const bumpBotGen = (botId: BotId): void => {
    nextObservationGen += 1;
    botObservationGen.set(botId, nextObservationGen);
  };
  const bumpAllGen = (): void => {
    nextObservationGen += 1;
    globalObservationGen = nextObservationGen;
  };
  // A state that differs from the last one reported reaches every window.
  const report = createSharedBotUpdateReporter(() =>
    options.bots.emitEvent({ kind: 'updates_changed' }),
  );
  // R3: what this module read, else what main read itself.
  const seen: SharedBotUpdateDismissPorts['seen'] = async (
    botId,
    contentHash,
  ) =>
    (await reads.seen(botId, contentHash)) ??
    (await options.ownerSeen(botId, contentHash));
  /** Review's read, recorded only while it is the copy's current reader's. */
  const recordReview = async (
    botId: BotId,
    read: SharedBotUpdateReviewRead,
  ): Promise<boolean> => {
    let installed: BotInstalledFrom | null;
    try {
      installed = (await options.bots.settings.read(botId)).installedFrom;
    } catch {
      return false;
    }
    if (installed === null) return false;
    if ((await reads.readerOf(installed.source)) !== read.reader) return false;
    if (read.gone) reads.noteGone(botId, read.reader);
    else
      reads.noteRead(
        botId,
        read.reader,
        read.contentHash,
        read.installedContentHash,
      );
    bumpBotGen(botId);
    return true;
  };
  const assertServing = (): void => {
    if (stopped) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'This service is stopping and no longer serves Bots.',
        retry: { kind: 'never' },
      });
    }
  };
  return defineRuntimeModule({
    name: 'core.bots.sharedUpdates',
    plane: 'core',
    services: [
      {
        name: 'core.bots.sharedUpdates',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: CORE_BOTS_SHARED_UPDATES_QUERY_DEFINITIONS,
      instructions: CORE_BOTS_SHARED_UPDATES_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        // CAN-9529: a copy of a shared Bot, never the default Bot. Nothing
        // is answered while Bots is off in Labs.
        'core.bots.sharedUpdates.check': async (
          params: BotSharedUpdatesCheckParams,
        ): Promise<BotSharedUpdatesCheckResult> => {
          assertServing();
          try {
            if (options.refreshEnabled) await options.refreshEnabled();
            const { botId } = params;
            if (botId === undefined) {
              const updates = await reads.checkAll();
              bumpAllGen();
              report(updates);
              return { updates };
            }
            if (botId === APP_ADVISOR_BOT_ID) return { updates: {} };
            const state = await reads.check(botId);
            bumpBotGen(botId);
            report({ [botId]: state });
            return { updates: state === null ? {} : { [botId]: state } };
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
        // CAN-9910 B4b: Review's read is this module's, so the next check,
        // and Not now, take the version Review listed.
        'core.bots.sharedUpdates.review': async (
          params: BotSharedUpdateReviewParams,
        ): Promise<BotSharedUpdateReviewResult> => {
          assertServing();
          try {
            if (options.refreshEnabled) await options.refreshEnabled();
            const { botId } = params;
            if (botId === APP_ADVISOR_BOT_ID) return { status: 'none' };
            if (!options.isEnabled())
              return { status: 'refused', reason: 'experiment_off' };
            const answer = await options.ownerReview(botId);
            if (answer === null) return { status: 'refused', reason: 'failed' };
            if (answer.read !== null) {
              // A read made as another reader than the copy's now (the
              // person switched accounts meanwhile) lists nothing.
              if (!(await recordReview(botId, answer.read)))
                return { status: 'refused', reason: 'failed' };
              // Announced as a check is: the windows re-read the state.
              report({ [botId]: await reads.check(botId) });
            }
            return answer.review;
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
      },
      streams: {},
      instructions: {
        'core.bots.sharedUpdates.dismiss': async (
          params: BotSharedUpdateDismissParams,
        ): Promise<BotSharedUpdateDismissResult> => {
          assertServing();
          try {
            if (options.refreshEnabled) await options.refreshEnabled();
            const dismissed = await dismissSharedBotUpdate(
              {
                isEnabled: options.isEnabled,
                seen,
                dismissUpdate: (botId, expected, contentHash) =>
                  options.bots.settings.dismissUpdate(
                    botId,
                    expected,
                    contentHash,
                  ),
              },
              params.botId,
              params.contentHash,
            );
            if (dismissed) {
              bumpBotGen(params.botId);
              // Announced just below, with the copy it names.
              report({ [params.botId]: null }, false);
              options.bots.emitEvent({
                kind: 'updates_changed',
                botId: params.botId,
              });
            }
            return { dismissed };
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
        // CAN-9529 S7b / CAN-9910: Apply runs through Electron main's owner
        // callback so its read updates the daemon's cache and announces
        // `updates_changed` once applied. Guarded by observation generation so
        // a late pre-write read never clobbers a concurrent newer observation.
        'core.bots.sharedUpdates.apply': async (
          params: BotSharedUpdateApplyParams,
        ): Promise<BotSharedUpdateApplyResult> => {
          assertServing();
          try {
            if (options.refreshEnabled) await options.refreshEnabled();
            const { botId, expectedLatestContentHash } = params;
            if (botId === APP_ADVISOR_BOT_ID)
              return { status: 'refused', reason: 'failed' };
            if (!options.isEnabled())
              return { status: 'refused', reason: 'experiment_off' };
            const genBefore = currentGen(botId);
            const answer = options.ownerApply
              ? await options.ownerApply(botId, expectedLatestContentHash)
              : null;
            if (answer === null) return { status: 'refused', reason: 'failed' };
            const concurrentObservation = currentGen(botId) !== genBefore;
            if (answer.result.status === 'applied') {
              if (!concurrentObservation) {
                if (answer.read !== null && !answer.read.gone) {
                  // Record the confirmed post-write version, not the stale
                  // pre-write installedContentHash from before Apply ran.
                  await recordReview(botId, {
                    gone: false,
                    reader: answer.read.reader,
                    contentHash: expectedLatestContentHash,
                    installedContentHash: expectedLatestContentHash,
                  });
                } else {
                  bumpBotGen(botId);
                }
                report({ [botId]: null }, false);
              } else {
                // Preserve the newer concurrent observation and re-report from
                // the cache against the updated installed copy.
                report({ [botId]: await reads.check(botId) }, false);
              }
              options.bots.emitEvent({
                kind: 'updates_changed',
                botId,
              });
            } else if (answer.read !== null && !concurrentObservation) {
              await recordReview(botId, answer.read);
              report({ [botId]: await reads.check(botId) });
            }
            return answer.result;
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
      },
    },
  });
}
