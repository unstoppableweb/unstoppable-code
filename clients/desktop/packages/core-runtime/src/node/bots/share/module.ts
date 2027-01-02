import {
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  type BotShareBuild,
  type BotShareDeletionParams,
  type BotShareDeletionResult,
  type BotShareImportParams,
  type BotShareImportResult,
  type BotShareInspectImportParams,
  type BotShareInspectImportResult,
  type BotSharePublishParams,
  type BotSharePublishResult,
  type BotShareStateParams,
  type BotShareStateResult,
  type BotShareStopParams,
  type BotShareStopResult,
} from '@canopy/protocol/canopy-core';
import { validateSharedBotDocument } from '@canopy/protocol/bots';
import type { BotShareInclude } from '@canopy/protocol/bots/share-desktop';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import { BotHomeUnavailableError, toCoreBotOperationError } from '../bot-home';
import type {
  BotShareErrorClasses,
  BotShareHandlers,
  BuiltSharedBotDocument,
} from './handlers';
import type { SharedBotImporter } from './inspect-import';

export const CORE_BOTS_SHARE_OWNER_GRANTS = [BOT_GRANTS.shareWrite] as const;

export class CoreBotShareNotAllowedError extends Error {
  constructor(message = 'This Bot can’t be shared.') {
    super(message);
    this.name = 'BotShareNotAllowedError';
  }
}

export class CoreBotShareSettingsUnreadableError extends Error {
  constructor(message = 'Couldn’t read this Bot’s settings file.') {
    super(message);
    this.name = 'BotShareSettingsUnreadableError';
  }
}

export interface BotShareCall {
  readonly builds: readonly BotShareBuild[];
}

const NO_BUILDS: BotShareCall = { builds: [] };

export function builtForCall(
  call: BotShareCall,
  include: BotShareInclude,
): BuiltSharedBotDocument {
  const build = call.builds.find(
    (candidate) =>
      candidate.include.plugins === include.plugins &&
      candidate.include.routines === include.routines,
  );
  if (build === undefined)
    throw new Error('The Bot’s shared copy wasn’t prepared. Try again.');
  const { built } = build;
  if (!built.ok) {
    if (built.refusal === 'not_allowed')
      throw new CoreBotShareNotAllowedError(built.message);
    if (built.refusal === 'settings_unreadable')
      throw new CoreBotShareSettingsUnreadableError(built.message);
    if (built.refusal === 'failed') throw new Error(built.message);
    throw new BotHomeUnavailableError(built.refusal);
  }
  const checked = validateSharedBotDocument(built.document);
  if (!checked.ok)
    throw new Error('The Bot’s shared copy isn’t valid. Try again.');
  return { document: checked.document, excluded: built.excluded };
}

export function coreBotShareErrorClasses(
  CanopyCloudClientError: BotShareErrorClasses['CanopyCloudClientError'],
): BotShareErrorClasses {
  return {
    BotHomeUnavailableError,
    BotShareNotAllowedError: CoreBotShareNotAllowedError,
    BotShareSettingsUnreadableError: CoreBotShareSettingsUnreadableError,
    CanopyCloudClientError,
  };
}

function toShareOperationError(error: unknown): CanopyOperationError {
  if (
    error instanceof CanopyOperationError ||
    error instanceof BotHomeUnavailableError
  )
    return toCoreBotOperationError(error);
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message:
        error instanceof Error && error.message.length > 0
          ? error.message
          : 'Something went wrong. Try again.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export interface CoreBotsShareModuleOptions {
  readonly refreshEnabled?: () => Promise<unknown>;
  readonly importer?: SharedBotImporter;
}

export function createCoreBotsShareModule(
  handlers: BotShareHandlers<BotShareCall>,
  options: CoreBotsShareModuleOptions = {},
): RuntimeModule {
  const served = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      await options.refreshEnabled?.();
      return await run();
    } catch (error) {
      throw toShareOperationError(error);
    }
  };
  const requireImporter = (): SharedBotImporter => {
    if (!options.importer) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.bots.unavailable',
        message: 'Shared Bot import is not available on this core.',
        retry: { kind: 'never' },
      });
    }
    return options.importer;
  };
  return defineRuntimeModule({
    name: 'core.bots.share',
    plane: 'core',
    definitions: {
      queries: {
        'core.bots.share.inspectImport':
          BOT_QUERY_DEFINITIONS['core.bots.share.inspectImport'],
      },
      instructions: {
        'core.bots.share.state':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.share.state'],
        'core.bots.share.publish':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.share.publish'],
        'core.bots.share.stop':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.share.stop'],
        'core.bots.share.deletion':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.share.deletion'],
        'core.bots.share.import':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.share.import'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.share.inspectImport': (
          params: BotShareInspectImportParams,
        ): Promise<BotShareInspectImportResult> =>
          served(() => requireImporter().inspect(params.request.source)),
      },
      instructions: {
        'core.bots.share.state': (
          params: BotShareStateParams,
        ): Promise<BotShareStateResult> =>
          served(() =>
            handlers.stateOrRecord({ builds: params.builds }, params.request),
          ),
        'core.bots.share.publish': (
          params: BotSharePublishParams,
        ): Promise<BotSharePublishResult> =>
          served(() =>
            handlers.publish({ builds: params.builds }, params.request),
          ),
        'core.bots.share.stop': (
          params: BotShareStopParams,
        ): Promise<BotShareStopResult> =>
          served(() => handlers.stop(NO_BUILDS, params.request)),
        'core.bots.share.deletion': (
          params: BotShareDeletionParams,
        ): Promise<BotShareDeletionResult> =>
          served(async () =>
            params.call === 'takeDeleteAcceptance'
              ? {
                  call: 'takeDeleteAcceptance',
                  accepted: await handlers.takeDeleteAcceptance(params.botId),
                }
              : {
                  call: 'stopForDelete',
                  stopped: await handlers.stopForDelete(
                    params.botId,
                    params.acceptUnreadable,
                  ),
                },
          ),
        'core.bots.share.import': (
          params: BotShareImportParams,
        ): Promise<BotShareImportResult> =>
          served(() => requireImporter().importBot(params.request)),
      },
      streams: {},
    },
  });
}
