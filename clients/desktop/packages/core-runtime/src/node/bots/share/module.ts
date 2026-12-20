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

/**
 * What main's proven owner connection needs to share a Bot on core-daemon
 * (`core.bots.share.*`, CAN-9910). Main admits only its own app windows
 * before it asks.
 */
export const CORE_BOTS_SHARE_OWNER_GRANTS = [BOT_GRANTS.shareWrite] as const;

/** The default Bot, or a Bot that isn't custom, is never shared. */
export class CoreBotShareNotAllowedError extends Error {
  constructor(message = 'This Bot can’t be shared.') {
    super(message);
    this.name = 'BotShareNotAllowedError';
  }
}

/** Rule U: the Bot's settings file couldn't be read (an I/O error). */
export class CoreBotShareSettingsUnreadableError extends Error {
  constructor(message = 'Couldn’t read this Bot’s settings file.') {
    super(message);
    this.name = 'BotShareSettingsUnreadableError';
  }
}

/**
 * One share call on core-daemon: the copies Electron main built for it,
 * one per include choice the call may need (`core.bots.share.state` and
 * `.publish`). The state machine's `build` reads them; it never builds.
 */
export interface BotShareCall {
  readonly builds: readonly BotShareBuild[];
}

const NO_BUILDS: BotShareCall = { builds: [] };

/**
 * The copy main built for `include`, as the in-process build returns or
 * throws it. The document is checked again here (main is the daemon's
 * verified peer, but the daemon hashes, screens and sends what it gets). A
 * call that carries no copy for `include` fails: main builds every choice
 * the call can reach.
 */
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
    // A guard refusal, typed as the in-process build's own (rule N).
    throw new BotHomeUnavailableError(built.refusal);
  }
  const checked = validateSharedBotDocument(built.document);
  if (!checked.ok)
    throw new Error('The Bot’s shared copy isn’t valid. Try again.');
  return { document: checked.document, excluded: built.excluded };
}

/**
 * The daemon's error classes for the state machine (`BotShareErrorClasses`),
 * with the host's cloud error class.
 */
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

/**
 * A refusal the Share dialog shows as is: the state machine rejects with
 * its own words (an unreadable record, Bots off, an invalid request), as it
 * did over IPC. A Bot guard refusal keeps its typed code.
 */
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
  /**
   * Re-reads the Labs gate before each call, so the cached gate the state
   * machine checks matches the person's current choice (it starts closed).
   */
  readonly refreshEnabled?: () => Promise<unknown>;
  /**
   * Shared Bot inspect/import state machine (CAN-9527 / CAN-9910), served as
   * `core.bots.share.inspectImport` and `core.bots.share.import`.
   */
  readonly importer?: SharedBotImporter;
}

/**
 * Core Bots share module (CAN-9910): the Share dialog's read, Share and
 * Publish update, Stop sharing, and a delete's share steps (CAN-9594), over
 * one per-Bot share queue. The host composes `handlers` on its settings
 * store (the share record's one writer) and cloud authority; the daemon's
 * archive and delete use the same instance, so they wait in that queue.
 */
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
