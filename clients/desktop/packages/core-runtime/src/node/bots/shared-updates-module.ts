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
  type SharedBotUpdateReads,
} from './bot-home';
import type { CoreBotsModuleResult } from './module';

export const CORE_BOTS_SHARED_UPDATES_QUERY_DEFINITIONS = {
  'core.bots.sharedUpdates.check':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.check'],
  'core.bots.sharedUpdates.review':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.review'],
} as const;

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

export const CORE_BOTS_SHARED_UPDATES_OWNER_GRANTS = [
  BOT_GRANTS.sharedUpdatesRead,
  BOT_GRANTS.sharedUpdatesWrite,
] as const;

export interface LocalBotUpdateReader {
  readonly key: string;
  readonly cloud: CoreBotsSharedUpdatesModuleOptions['cloud'];
  readonly assertCurrent: () => Promise<void>;
}

export interface CoreBotsSharedUpdatesModuleOptions {
  readonly bots: Pick<
    CoreBotsModuleResult,
    'settings' | 'visibility' | 'emitEvent'
  >;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly cloud: Pick<
    SharedBotUpdateReadDependencies,
    'currentAccount' | 'fetch' | 'cloudStatus'
  >;
  readonly localReader?: () => Promise<LocalBotUpdateReader> | undefined;
  readonly ownerSeen: SharedBotUpdateDismissPorts['seen'];
  readonly ownerReview: (botId: BotId) => Promise<{
    readonly review: BotSharedUpdateReviewResult;
    readonly read: SharedBotUpdateReviewRead | null;
  } | null>;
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

export function createCoreBotsSharedUpdatesModule(
  options: CoreBotsSharedUpdatesModuleOptions,
): RuntimeModule {
  let stopped = false;
  const createReads = (
    cloud: CoreBotsSharedUpdatesModuleOptions['cloud'],
    bindSource = false,
  ): SharedBotUpdateReads =>
    createSharedBotUpdateReads({
      isEnabled: options.isEnabled,
      ...cloud,
      bindSource,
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
  const reads = createReads(options.cloud);
  let local: { key: string; reads: SharedBotUpdateReads } | undefined;
  const selectReads = async (): Promise<{
    reads: SharedBotUpdateReads;
    reader?: LocalBotUpdateReader;
  }> => {
    const opening = options.isEnabled() ? options.localReader?.() : undefined;
    if (!opening) return { reads };
    const reader = await opening;
    if (local?.key !== reader.key)
      local = { key: reader.key, reads: createReads(reader.cloud, true) };
    return { reads: local.reads, reader };
  };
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
  const report = createSharedBotUpdateReporter(() =>
    options.bots.emitEvent({ kind: 'updates_changed' }),
  );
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
        'core.bots.sharedUpdates.check': async (
          params: BotSharedUpdatesCheckParams,
        ): Promise<BotSharedUpdatesCheckResult> => {
          assertServing();
          try {
            if (options.refreshEnabled) await options.refreshEnabled();
            const { botId } = params;
            if (botId === APP_ADVISOR_BOT_ID) return { updates: {} };
            const selected = await selectReads();
            if (botId === undefined) {
              const updates = await selected.reads.checkAll();
              await selected.reader?.assertCurrent();
              bumpAllGen();
              report(updates);
              return { updates };
            }
            const state = await selected.reads.check(botId);
            await selected.reader?.assertCurrent();
            bumpBotGen(botId);
            report({ [botId]: state });
            return { updates: state === null ? {} : { [botId]: state } };
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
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
              if (!(await recordReview(botId, answer.read)))
                return { status: 'refused', reason: 'failed' };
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
            if (params.botId === APP_ADVISOR_BOT_ID)
              return { dismissed: false };
            const selected = await selectReads();
            const dismissed = await dismissSharedBotUpdate(
              {
                isEnabled: options.isEnabled,
                seen: async (botId, hash) => {
                  const seen = await selected.reads.seen(botId, hash);
                  if (selected.reader) {
                    await selected.reader.assertCurrent();
                    return seen;
                  }
                  return seen ?? options.ownerSeen(botId, hash);
                },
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
