/**
 * Bot sharing's channels in Electron main (CAN-10047).
 *
 * - Share, Publish update and Stop sharing (`bots:share:get-state`,
 *   `bots:share:publish`, `bots:share:stop`) are core-daemon's (CAN-9910):
 *   the daemon is the share record's one writer, on every OS, and main never
 *   makes share handlers of its own. A daemon that can't be reached, or an
 *   E2E build without its Cloud-account fixture
 *   (`CANOPY_E2E_DAEMON_CLOUD_ACCOUNT=1`), refuses the call; nothing runs in
 *   process.
 * - The Add of a shared Bot (CAN-9527) stays in main. Its handlers
 *   (`bot-share.ts`) are built as their own file,
 *   `out/main/bot-share-handlers.js` (electron.vite.config.ts), and loaded on
 *   the first call, so they stay out of main's bundle and startup runs none
 *   of their code. `check:main-bundle-eviction` refuses a static import of
 *   `bot-share.ts` (MAIN_BUNDLE_FORBIDDEN_INPUTS).
 * - Channel names, payloads and answers are the same as before.
 * - The import handlers are made once, on the first call that loads the
 *   module. A load that throws rejects that call with the load's own error
 *   and leaves nothing cached, so the next call loads again. `require` is
 *   synchronous, so two calls can't both start a load.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type {
  BotShareImportResponse,
  BotShareInspectImportResponse,
  BotSharePublishResponse,
  BotShareRecordState,
  BotShareState,
  BotShareStopResponse,
} from '@canopy/protocol/bots/share-desktop';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { IpcMainInvokeEvent } from 'electron';
import type * as BotShareModule from './bot-share';
import type {
  BotShareImportHandlerDependencies,
  BotShareImportHandlers,
} from './bot-share';
import { registerIpcHandler } from './register';
import type * as DaemonBotShareRoute from '../lib/daemon-bots-share-route';

export type BotShareModuleLoader = () => typeof BotShareModule;

function isBotShareModule(value: unknown): value is typeof BotShareModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createBotShareImportHandlers' in value &&
    typeof value.createBotShareImportHandlers === 'function'
  );
}

function loadBuiltBotShareModule(): typeof BotShareModule {
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'bot-share-handlers'),
  );
  if (!isBotShareModule(built)) {
    throw new Error('The Bot sharing handlers file is missing its handlers.');
  }
  return built;
}

/** `create(load())` on the first call that succeeds, then the same value. */
function onFirstCall<T>(
  load: BotShareModuleLoader,
  create: (module: typeof BotShareModule) => T,
): () => T {
  let made: { readonly value: T } | null = null;
  return () => {
    made ??= { value: create(load()) };
    return made.value;
  };
}

export function registerBotShareImportHandlers(
  dependencies: BotShareImportHandlerDependencies,
  load: BotShareModuleLoader = loadBuiltBotShareModule,
): void {
  const handlers = onFirstCall<BotShareImportHandlers>(load, (module) =>
    module.createBotShareImportHandlers(dependencies),
  );
  registerIpcHandler<[unknown], BotShareInspectImportResponse>(
    IPC_CHANNELS.botsShareInspectImport,
    async (event, request) => handlers().inspect(event, request),
  );
  registerIpcHandler<[unknown], BotShareImportResponse>(
    IPC_CHANNELS.botsShareImport,
    async (event, request) => {
      try {
        return await handlers().importBot(event, request);
      } finally {
        dependencies.onImportAnswered?.();
      }
    },
  );
}

/**
 * CAN-9910: the share channels, on core-daemon. The sender is admitted here
 * (only the live main frame of this computer's own app window); the daemon
 * serves the rest. The route loads on the first call.
 */
export function registerBotShareHandlers(dependencies: {
  /** True only for the live main frame of this computer's own app window. */
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
}): void {
  registerDaemonBotShareHandlers(dependencies.isTrustedSender);
}

function registerDaemonBotShareHandlers(
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
): void {
  const admitted = async (
    event: IpcMainInvokeEvent,
  ): Promise<typeof DaemonBotShareRoute> => {
    if (!isTrustedSender(event))
      throw new Error('Bots are shared only in this computer’s app window.');
    return import('../lib/daemon-bots-share-route');
  };
  registerIpcHandler<[unknown], BotShareState | BotShareRecordState>(
    IPC_CHANNELS.botsShareGetState,
    async (event, request) =>
      (await admitted(event)).getBotShareStateInDaemon(request),
  );
  registerIpcHandler<[unknown], BotSharePublishResponse>(
    IPC_CHANNELS.botsSharePublish,
    async (event, request) =>
      (await admitted(event)).publishBotShareInDaemon(request),
  );
  registerIpcHandler<[unknown], BotShareStopResponse>(
    IPC_CHANNELS.botsShareStop,
    async (event, request) =>
      (await admitted(event)).stopBotShareInDaemon(request),
  );
}
