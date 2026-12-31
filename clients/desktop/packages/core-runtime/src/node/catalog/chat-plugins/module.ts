import {
  CHAT_PLUGIN_ERROR_CODES,
  CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../../runtime/errors';
import { StorageWriteRefusedError } from '../../../storage/writer-authority';
import {
  ChatPluginRequestRefused,
  ChatPluginStore,
  type ChatPluginStoreOptions,
} from './chat-plugin-store';

function requireDesktopPeer(caller: {
  readonly dispatchTagPrincipal?: string;
}): void {
  if (!isDesktopPeerCaller(caller)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Chat plugin folders are written only for the launching desktop peer.',
      retry: { kind: 'never' },
    });
  }
}

/** Typed refusals; never an error message, which can name host paths. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof ChatPluginRequestRefused) {
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        code: CHAT_PLUGIN_ERROR_CODES.invalid,
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (error instanceof StorageWriteRefusedError) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: CHAT_PLUGIN_ERROR_CODES.writeFailed,
        message:
          'This build does not admit core-daemon as the chat plugin writer.',
        retry: { kind: 'never' },
      });
    }
    throw new CanopyOperationError({
      kind: 'internal',
      code: CHAT_PLUGIN_ERROR_CODES.writeFailed,
      message: 'The chat plugin folder could not be written.',
      retry: { kind: 'never' },
    });
  }
}

/**
 * CAN-9911: serves `core.catalog.chatPlugin.*` from core-daemon, the sole
 * writer of `<data>/chat-plugins`, to the launching desktop's peer only.
 */
export function createChatPluginModule(options: ChatPluginStoreOptions): {
  readonly module: RuntimeModule;
  readonly store: ChatPluginStore;
} {
  const store = new ChatPluginStore(options);
  const module = defineRuntimeModule({
    name: 'core.catalog.chatPlugins',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CATALOG_CHAT_PLUGIN_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.catalog.chatPlugin.skillDir.materialize': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return guarded(() => store.materializeSkillDir(params));
        },
        'core.catalog.chatPlugin.project': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return guarded(() => store.project(params));
        },
        'core.catalog.chatPlugin.remove': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return guarded(() => store.remove(params));
        },
        'core.catalog.chatPlugin.relocate': (params, ctx) => {
          requireDesktopPeer(ctx.caller);
          return guarded(() => store.relocate(params));
        },
      },
    },
  });
  return { module, store };
}
