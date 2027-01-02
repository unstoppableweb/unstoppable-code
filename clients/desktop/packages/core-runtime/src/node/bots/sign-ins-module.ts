import {
  BOT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  BOT_SIGN_IN_QUERY_DEFINITIONS,
  type BotSignInListParams,
  type BotSignInListResult,
  type BotSignInRecordParams,
  type BotSignInRecordResult,
  type BotSignInResolveParams,
  type BotSignInResolveResult,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import {
  BotSignInStoreError,
  createBotSignInStore,
  type BotSignInStore,
} from './sign-in-store';

export interface CoreBotsSignInsModuleOptions {
  readonly dataRoot: string;
  readonly isEnabled: () => boolean;
  readonly refreshEnabled?: () => Promise<boolean>;
  readonly liveBotIds: () => Promise<ReadonlySet<BotId>>;
  readonly now?: () => Date;
  readonly log?: (message: string, error?: unknown) => void;
}

export interface CoreBotsSignInsModuleResult {
  readonly module: RuntimeModule;
  readonly store: BotSignInStore;
}

export function createCoreBotsSignInsModule(
  options: CoreBotsSignInsModuleOptions,
): CoreBotsSignInsModuleResult {
  const now = options.now ?? ((): Date => new Date());
  const store = createBotSignInStore({
    dataRoot: options.dataRoot,
    now,
    log: (message, error) => options.log?.(message, error),
  });
  let stopped = false;

  async function serve<T>(run: () => Promise<T>): Promise<T> {
    if (options.refreshEnabled) await options.refreshEnabled();
    if (stopped || !options.isEnabled()) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'Bot login items are not available.',
        details: { reason: 'experiment_off' },
        retry: { kind: 'never' },
      });
    }
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof BotSignInStoreError)) throw error;
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.bots.storageFailed',
        message: 'Bot login items could not be read or saved.',
        details: {
          reason: 'storage_failed',
          outcomeUnknown: error.outcomeUnknown,
        },
        retry: { kind: 'never' },
      });
    }
  }

  async function requireLive(botId: BotId): Promise<void> {
    if ((await options.liveBotIds()).has(botId)) return;
    throw new CanopyOperationError({
      kind: 'not_found',
      code: 'core.bots.notFound',
      message: 'There is no Bot with that ID.',
      details: { reason: 'unknown_bot' },
      retry: { kind: 'never' },
    });
  }

  const module = defineRuntimeModule({
    name: 'core.bots.signIns',
    plane: 'core',
    services: [
      {
        name: 'core.bots.signIns',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
          },
        },
      },
    ],
    definitions: {
      queries: BOT_SIGN_IN_QUERY_DEFINITIONS,
      instructions: BOT_SIGN_IN_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.signIns.list': (
          params: BotSignInListParams,
        ): Promise<BotSignInListResult> =>
          serve(async () => {
            const live = await options.liveBotIds();
            const items = await store.list(params.botId);
            return { items: items.filter((item) => live.has(item.botId)) };
          }),
      },
      instructions: {
        'core.bots.signIns.record': (
          params: BotSignInRecordParams,
        ): Promise<BotSignInRecordResult> =>
          serve(async () => {
            await requireLive(params.botId);
            const result = await store.record(params);
            try {
              await requireLive(params.botId);
            } catch (error) {
              await store.removeBot(params.botId);
              throw error;
            }
            return result;
          }),
        'core.bots.signIns.resolve': (
          params: BotSignInResolveParams,
        ): Promise<BotSignInResolveResult> =>
          serve(() => store.resolve(params)),
      },
      streams: {},
    },
  });
  return { module, store };
}
