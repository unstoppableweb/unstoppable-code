import { CodexSpeedPage } from '../canopy-runtime/daemon-codex-speed-route';
import { codexSpeedRoute } from '../canopy-runtime/daemon-codex-speed-session';
import {
  BrowserWindow,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import {
  IPC_CHANNELS,
  type CodexSpeedCatalog,
  type CodexSpeedReadCapabilitiesOptions,
  type CodexSpeedSetActiveRequest,
  type ReadCodexSpeedRouteRequest,
} from '@canopy/desktop-shared/types';
import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import { isCodexSpeedReadRouteRequest } from '@canopy/desktop-shared/lib/codex-speed-route';
import { readCodexSpeedRouteFacts } from '@canopy/core-runtime/node/agent/providers/codex';
import { registerAccountProxyCodexSpeedCatalog } from '../account-proxy/codex-speed-catalog';
import { withMainHostedChatReads } from '../lib/chat-tabs-reader';
import { validateId } from '../lib/validation';
import {
  readSelectorCatalog,
  setCodexSpeedConsumerActive,
  subscribeCodexSpeedCatalog,
} from '../model-routing/codex-account-models';
import { registerCodexAccountModelRegistrySync } from '../model-routing/codex-account-model-registry';
import { sendToAllWindows } from '../lib/window-send';
import { registerIpcHandler } from './register';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';

const DESKTOP_WINDOW_REQUIRED =
  'Codex speed capabilities require a desktop window.';
const INVALID_REQUEST = 'Invalid Codex speed capability request.';
const MAX_CONSUMER_ID_LENGTH = 128;
const CONSUMER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]*$/;
const pages = new Map<number, CodexSpeedPage>();
let disposeCatalogBroadcast: (() => void) | null = null;

function assertDesktopWindowSender(event: IpcMainInvokeEvent): WebContents {
  const { sender } = event;
  if (
    sender.isDestroyed() ||
    event.senderFrame !== sender.mainFrame ||
    !BrowserWindow.fromWebContents(sender)
  )
    throw new Error(DESKTOP_WINDOW_REQUIRED);
  return sender;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function parseReadOptions(
  options: unknown,
): CodexSpeedReadCapabilitiesOptions | undefined {
  if (options === undefined) return undefined;
  if (
    !isPlainObject(options) ||
    !hasOnlyKeys(options, ['force', 'route']) ||
    (options.force !== undefined && typeof options.force !== 'boolean') ||
    (options.route !== undefined && options.route !== 'account-proxy')
  )
    throw new Error(INVALID_REQUEST);
  const force = options.force === true;
  const route = options.route === 'account-proxy';
  if (!force && !route) return undefined;
  return {
    ...(force ? { force: true } : {}),
    ...(route ? { route: 'account-proxy' } : {}),
  };
}

function isConsumerId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_CONSUMER_ID_LENGTH &&
    CONSUMER_ID_PATTERN.test(value)
  );
}

function parseSetActiveRequest(request: unknown): CodexSpeedSetActiveRequest {
  if (
    !isPlainObject(request) ||
    Object.keys(request).length !== 2 ||
    !hasOnlyKeys(request, ['consumerId', 'active'])
  )
    throw new Error(INVALID_REQUEST);
  const { consumerId, active } = request;
  if (!isConsumerId(consumerId) || typeof active !== 'boolean')
    throw new Error(INVALID_REQUEST);
  return { consumerId, active };
}

function pageFor(sender: WebContents): CodexSpeedPage {
  const id = sender.id;
  const existing = pages.get(id);
  if (existing) return existing;
  const page = new CodexSpeedPage(codexSpeedRoute, (refresh) =>
    setCodexSpeedConsumerActive(`page:${id}`, refresh),
  );
  pages.set(id, page);
  const release = (): void => {
    sender.off('render-process-gone', release);
    sender.off('did-navigate', release);
    sender.off('destroyed', release);
    pages.delete(id);
    page.close();
  };
  sender.once('render-process-gone', release);
  sender.once('did-navigate', release);
  sender.once('destroyed', release);
  return page;
}

export function registerCodexSpeedHandlers(): void {
  registerAccountProxyCodexSpeedCatalog();
  const previousBroadcast = disposeCatalogBroadcast;
  disposeCatalogBroadcast = null;
  previousBroadcast?.();
  disposeCatalogBroadcast = subscribeCodexSpeedCatalog((catalog): void => {
    sendToAllWindows(IPC_CHANNELS.codexSpeedChanged, catalog);
  });
  registerCodexAccountModelRegistrySync();

  registerIpcHandler<[request: unknown], CodexSpeedRouteFacts>(
    IPC_CHANNELS.codexSpeedReadRoute,
    async (event, request): Promise<CodexSpeedRouteFacts> => {
      assertDesktopWindowSender(event);
      if (!isCodexSpeedReadRouteRequest(request))
        throw new Error(INVALID_REQUEST);
      const context = request.context;
      if (context.kind === 'chat') {
        validateId(context.projectId, 'projectId');
        validateId(context.worktreeId, 'worktreeId');
        validateId(context.chatId, 'chatId');
      } else if (context.kind === 'home' && context.projectId !== undefined) {
        validateId(context.projectId, 'projectId');
      }
      const parsed: ReadCodexSpeedRouteRequest = {
        context: { ...context },
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.modelSelection === undefined
          ? {}
          : { modelSelection: request.modelSelection }),
      };
      const read = (): Promise<CodexSpeedRouteFacts> =>
        readCodexSpeedRouteFacts(parsed, (facts) =>
          codexSpeedRoute.readRoute({
            ...facts,
            daemonChat:
              context.kind === 'chat' &&
              resolveChatMessagingRoute()() === 'daemon',
          }),
        );
      return context.kind === 'chat'
        ? withMainHostedChatReads(context, read)
        : read();
    },
  );

  registerIpcHandler<[options?: unknown], CodexSpeedCatalog>(
    IPC_CHANNELS.codexSpeedRead,
    async (event, options): Promise<CodexSpeedCatalog> => {
      assertDesktopWindowSender(event);
      return readSelectorCatalog(parseReadOptions(options), (observation) =>
        codexSpeedRoute.read(observation),
      );
    },
  );

  registerIpcHandler<[request: unknown], void>(
    IPC_CHANNELS.codexSpeedSetActive,
    (event, request): Promise<void> => {
      const sender = assertDesktopWindowSender(event);
      const { consumerId, active } = parseSetActiveRequest(request);
      return pageFor(sender).update(consumerId, active);
    },
  );
}
