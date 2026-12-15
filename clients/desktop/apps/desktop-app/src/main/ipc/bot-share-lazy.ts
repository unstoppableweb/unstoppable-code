/**
 * Bot sharing's channels in Electron main (CAN-10047). The handlers
 * themselves (`bot-share.ts`) are built as their own file,
 * `out/main/bot-share-handlers.js` (electron.vite.config.ts), and loaded on
 * the first call, so they stay out of main's bundle and startup runs none of
 * their code.
 *
 * - This is the one place main reaches them. `check:main-bundle-eviction`
 *   refuses a static import of `bot-share.ts` (MAIN_BUNDLE_FORBIDDEN_INPUTS):
 *   a second copy would have its own per-Bot queues.
 * - Channel names, payloads and answers are the same as before: each stub
 *   forwards the call unchanged.
 * - The handlers are made once, on the first call that loads the module. A
 *   load that throws rejects that call with the load's own error and leaves
 *   nothing cached, so the next call loads again. `require` is synchronous,
 *   so two calls can't both start a load.
 * - The leaf can't import main's error classes (its copies would never
 *   match `instanceof`), so they go in as `BOT_SHARE_MAIN_ERRORS`.
 * - CAN-9910: where core-daemon serves sharing (`isBotShareServedByDaemon`),
 *   the get-state, publish and stop channels go to the daemon, the share
 *   record's one writer, and main never makes the in-process handlers.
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
import { BotHomeUnavailableError } from '../bots/bot-home';
import {
  BotShareNotAllowedError,
  BotShareSettingsUnreadableError,
} from '../bots/share/build-shared-bot-document';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import type * as BotShareModule from './bot-share';
import type {
  BotShareErrorClasses,
  BotShareHandlerDependencies,
  BotShareHandlers,
  BotShareImportHandlerDependencies,
  BotShareImportHandlers,
} from './bot-share';
import { registerIpcHandler } from './register';
import { isBotShareServedByDaemon } from '../lib/daemon-bots-share-route';
import type * as DaemonBotShareRoute from '../lib/daemon-bots-share-route';

export type BotShareModuleLoader = () => typeof BotShareModule;

export const BOT_SHARE_MAIN_ERRORS: BotShareErrorClasses = {
  BotHomeUnavailableError,
  BotShareNotAllowedError,
  BotShareSettingsUnreadableError,
  CanopyCloudClientError,
};

function isBotShareModule(value: unknown): value is typeof BotShareModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createBotShareHandlers' in value &&
    typeof value.createBotShareHandlers === 'function' &&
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

let registeredHandlers: (() => BotShareHandlers) | null = null;

/**
 * The handlers that serve this app's share IPC, loaded on the first call, so
 * main's delete waits in the same per-Bot queue (CAN-9594). Throws before
 * they are registered, or when the load throws.
 */
export function getRegisteredBotShareHandlers(): BotShareHandlers {
  if (registeredHandlers === null) {
    throw new Error('Bot sharing is not ready.');
  }
  return registeredHandlers();
}

export function registerBotShareHandlers(
  dependencies: Omit<BotShareHandlerDependencies, 'errors'>,
  load: BotShareModuleLoader = loadBuiltBotShareModule,
  servedByDaemon: () => boolean = isBotShareServedByDaemon,
): void {
  if (servedByDaemon()) {
    registerDaemonBotShareHandlers(dependencies.isTrustedSender);
    return;
  }
  const handlers = onFirstCall<BotShareHandlers>(load, (module) =>
    module.createBotShareHandlers({
      ...dependencies,
      errors: BOT_SHARE_MAIN_ERRORS,
    }),
  );
  registeredHandlers = handlers;
  registerIpcHandler<[unknown], BotShareState | BotShareRecordState>(
    IPC_CHANNELS.botsShareGetState,
    async (event, request) => handlers().stateOrRecord(event, request),
  );
  registerIpcHandler<[unknown], BotSharePublishResponse>(
    IPC_CHANNELS.botsSharePublish,
    async (event, request) => handlers().publish(event, request),
  );
  registerIpcHandler<[unknown], BotShareStopResponse>(
    IPC_CHANNELS.botsShareStop,
    async (event, request) => handlers().stop(event, request),
  );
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
 * CAN-9910: the share channels on core-daemon. The sender is admitted here,
 * as the in-process handlers admit it; the daemon serves the rest. Loaded on
 * the first call, as the in-process handlers are.
 */
function registerDaemonBotShareHandlers(
  isTrustedSender: BotShareHandlerDependencies['isTrustedSender'],
): void {
  registeredHandlers = null;
  const admitted = async (
    event: Parameters<typeof isTrustedSender>[0],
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
