import {
  createCloudTerminalPersistence,
  type CloudTerminalPersistence,
} from './persistence/cloud-terminal-persistence';
import {
  createConversationV2Persistence,
  pageSharedConversationV2Persistence,
  type ConversationV2Persistence,
} from './persistence/conversation-v2-persistence';

const CHANNEL_NAME = 'canopy-cloud-conversation-v2-account-lifecycle';

export interface ConversationV2Revocable {
  revokeAccount(): Promise<void>;
}

interface BroadcastChannelLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(data: unknown): void;
  close(): void;
}

interface BroadcastChannelConstructor {
  new (name: string): BroadcastChannelLike;
}

interface AccountRevocationMessage {
  readonly type: 'account.revoked';
  readonly accountKey: string;
  readonly authGeneration: string;
}

interface ConversationV2AccountLifecycleOptions {
  readonly BroadcastChannel?: BroadcastChannelConstructor;
  readonly createTerminalPersistence?: () => Pick<
    CloudTerminalPersistence,
    'revokeAccount' | 'close'
  >;
  readonly createPersistence?: () => Pick<
    ConversationV2Persistence,
    'revokeAccount' | 'close'
  >;
}

function registryKey(accountKey: string, authGeneration: string): string {
  return JSON.stringify([accountKey, authGeneration]);
}

function isAccountRevocationMessage(
  value: unknown,
): value is AccountRevocationMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'account.revoked' &&
    'accountKey' in value &&
    typeof value.accountKey === 'string' &&
    'authGeneration' in value &&
    typeof value.authGeneration === 'string'
  );
}

export interface ConversationV2AccountLifecycle {
  register(
    accountKey: string,
    authGeneration: string,
    binding: ConversationV2Revocable,
  ): () => void;
  revoke(accountKey: string, authGeneration: string): Promise<void>;
  dispose(): void;
}

export function createConversationV2AccountLifecycle(
  options: ConversationV2AccountLifecycleOptions = {},
): ConversationV2AccountLifecycle {
  const bindings = new Map<string, Set<ConversationV2Revocable>>();
  const ProvidedChannel = options.BroadcastChannel;
  const createChannel: ((name: string) => BroadcastChannelLike) | undefined =
    ProvidedChannel !== undefined
      ? (name) => new ProvidedChannel(name)
      : typeof globalThis.BroadcastChannel === 'function'
        ? (name) => {
            const nativeChannel = new globalThis.BroadcastChannel(name);
            const bridgedChannel: BroadcastChannelLike = {
              onmessage: null,
              postMessage(data) {
                nativeChannel.postMessage(data);
              },
              close() {
                nativeChannel.close();
              },
            };
            nativeChannel.onmessage = (event): void => {
              bridgedChannel.onmessage?.({ data: event.data });
            };
            return bridgedChannel;
          }
        : undefined;
  const createPersistence =
    options.createPersistence ?? createConversationV2Persistence;
  const createTerminalPersistence =
    options.createTerminalPersistence ?? createCloudTerminalPersistence;
  let channel: BroadcastChannelLike | null = null;

  const revokeLocal = async (
    accountKey: string,
    authGeneration: string,
  ): Promise<void> => {
    // The page's cache refuses it even with no chat mounted, uncached or not
    // (CAN-6871).
    pageSharedConversationV2Persistence().markRevoked(
      accountKey,
      authGeneration,
    );
    const registered = bindings.get(registryKey(accountKey, authGeneration));
    if (registered !== undefined) {
      await Promise.allSettled(
        [...registered].map((binding) => binding.revokeAccount()),
      );
    }
    const persistence = createPersistence();
    const terminalPersistence = createTerminalPersistence();
    try {
      // Logout can happen outside /chat after the runtime has unregistered.
      // Start both purges even if one storage backend is unavailable.
      const results = await Promise.allSettled([
        persistence.revokeAccount(accountKey, authGeneration),
        terminalPersistence.revokeAccount(accountKey),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    } finally {
      persistence.close();
      terminalPersistence.close();
    }
  };

  const getChannel = (): BroadcastChannelLike | null => {
    if (channel !== null || createChannel === undefined) return channel;
    const created = createChannel(CHANNEL_NAME);
    created.onmessage = (event): void => {
      if (!isAccountRevocationMessage(event.data)) return;
      void revokeLocal(event.data.accountKey, event.data.authGeneration).catch(
        () => undefined,
      );
    };
    channel = created;
    return created;
  };

  return {
    register(accountKey, authGeneration, binding) {
      getChannel();
      const key = registryKey(accountKey, authGeneration);
      const registered = bindings.get(key) ?? new Set();
      registered.add(binding);
      bindings.set(key, registered);
      return (): void => {
        registered.delete(binding);
        if (registered.size === 0) bindings.delete(key);
      };
    },
    async revoke(accountKey, authGeneration) {
      const message: AccountRevocationMessage = {
        type: 'account.revoked',
        accountKey,
        authGeneration,
      };
      getChannel()?.postMessage(message);
      await revokeLocal(accountKey, authGeneration);
    },
    dispose() {
      bindings.clear();
      channel?.close();
      channel = null;
    },
  };
}

export const conversationV2AccountLifecycle =
  createConversationV2AccountLifecycle();
