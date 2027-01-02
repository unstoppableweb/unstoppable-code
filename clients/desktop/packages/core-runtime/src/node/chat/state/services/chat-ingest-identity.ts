import type { ChatScopeKey, PinnedChatScopeKey } from './chat-state-contracts';

const MINT = Symbol('chat storage identity mint');
const storageTokens = new WeakMap<object, string>();
const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export class ChatStorageIdentity {
  private constructor(mint: symbol) {
    if (mint !== MINT) throw new ChatIngestIdentityError();
    Object.freeze(this);
  }
  static forToken(token: string): ChatStorageIdentity {
    if (!nonEmpty(token)) throw new ChatIngestIdentityError();
    const identity = new ChatStorageIdentity(MINT);
    storageTokens.set(identity, token);
    return identity;
  }
}
Object.freeze(ChatStorageIdentity.prototype);

export interface ChatStorageResolution {
  readonly storage: ChatStorageIdentity;
  readonly storageDirectory: string;
}

export interface ChatStorageIdentityResolver {
  resolve(scope: ChatScopeKey): ChatStorageResolution;
}

export interface ChatIngestIdentity {
  readonly scope: Readonly<PinnedChatScopeKey> & {
    readonly storageDirectory: string;
  };
  readonly chatId: string;
  readonly storage: ChatStorageIdentity;
  readonly key: string;
}

export class ChatIngestIdentityError extends Error {
  readonly code = 'chat_ingest_identity_invalid';
  constructor() {
    super('A chat ingest identity needs a chat id and host-minted storage');
    this.name = 'ChatIngestIdentityError';
  }
}

const minted = new WeakSet<object>();

export function admitChatIngestIdentity(
  resolver: ChatStorageIdentityResolver,
  scope: ChatScopeKey | PinnedChatScopeKey,
  chatId: string,
): ChatIngestIdentity {
  if (!nonEmpty(chatId)) throw new ChatIngestIdentityError();
  const { storage, storageDirectory } = resolver.resolve(scope);
  const token = storageTokens.get(storage);
  const pinned =
    'storageDirectory' in scope ? scope.storageDirectory : undefined;
  if (
    token === undefined ||
    !nonEmpty(storageDirectory) ||
    (pinned !== undefined && pinned !== storageDirectory)
  )
    throw new ChatIngestIdentityError();
  const identity: ChatIngestIdentity = Object.freeze({
    scope: Object.freeze({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      storageDirectory,
    }),
    chatId,
    storage,
    key: JSON.stringify([token, chatId]),
  });
  minted.add(identity);
  return identity;
}

export function isChatIngestIdentity(
  value: unknown,
): value is ChatIngestIdentity {
  return typeof value === 'object' && value !== null && minted.has(value);
}

export function chatIngestStorageMoved(
  resolver: ChatStorageIdentityResolver,
  identity: ChatIngestIdentity,
): boolean {
  if (!isChatIngestIdentity(identity)) return true;
  try {
    const { storage, storageDirectory } = resolver.resolve(identity.scope);
    const token = storageTokens.get(storage);
    return (
      token === undefined ||
      storageDirectory !== identity.scope.storageDirectory ||
      token !== storageTokens.get(identity.storage)
    );
  } catch {
    return true;
  }
}
