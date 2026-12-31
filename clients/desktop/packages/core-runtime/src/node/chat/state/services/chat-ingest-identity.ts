/**
 * A chat as its host admitted it for provider-event ingest (CAN-9199 I2a-1a).
 *
 * Core-runtime never decides which scopes share storage: a path string
 * cannot say whether a volume is case-insensitive or which directories are
 * aliases. The host's `ChatStorageIdentityResolver` decides, and core-runtime
 * only compares the tokens it mints.
 *
 * HOST CONTRACT (wired on core-daemon in I2b, not here): the resolver MUST
 * unify real filesystem aliases (realpath.native plus stat bigint dev:ino of
 * the store dir, which also works on win32 NTFS) and MUST reject
 * non-canonical workspace spellings.
 *
 * The identity is built once, at admission: the scope pinned to the
 * directory spelling the resolver returned (the CQ-2c-0 repository pin),
 * the host's storage token, and a lifecycle key of token and chat id that
 * resets use without any lookup. At the write boundary the engine resolves
 * again and refuses a scope whose storage token changed (a remap).
 */
import type { ChatScopeKey, PinnedChatScopeKey } from './chat-state-contracts';

/** Only `forToken` holds it, so nothing else constructs an identity. */
const MINT = Symbol('chat storage identity mint');
/** Each identity `forToken` minted, with its token; no other is accepted. */
const storageTokens = new WeakMap<object, string>();
const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

/**
 * A host-minted storage token, compared by token: equal storage means an
 * equal token. The token lives in module-private state, never on the object
 * or its (frozen) prototype; a minted identity holds nothing that grows.
 */
export class ChatStorageIdentity {
  private constructor(mint: symbol) {
    if (mint !== MINT) throw new ChatIngestIdentityError();
    Object.freeze(this);
  }
  /** For the host's resolver only: the identity of its canonical token. */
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
  /** The store directory spelling the scope resolved to, for the pin. */
  readonly storageDirectory: string;
}

/** The host port: resolves a scope's storage. Throws when it cannot. */
export interface ChatStorageIdentityResolver {
  resolve(scope: ChatScopeKey): ChatStorageResolution;
}

export interface ChatIngestIdentity {
  readonly scope: Readonly<PinnedChatScopeKey> & {
    readonly storageDirectory: string;
  };
  readonly chatId: string;
  readonly storage: ChatStorageIdentity;
  /** The lifecycle key: storage token and chat id. */
  readonly key: string;
}

/** Thrown for an identity with no chat, or storage no host minted. */
export class ChatIngestIdentityError extends Error {
  readonly code = 'chat_ingest_identity_invalid';
  constructor() {
    super('A chat ingest identity needs a chat id and host-minted storage');
    this.name = 'ChatIngestIdentityError';
  }
}

const minted = new WeakSet<object>();

/** Admits a chat: resolves its storage once and pins the scope to it. */
export function admitChatIngestIdentity(
  resolver: ChatStorageIdentityResolver,
  scope: ChatScopeKey | PinnedChatScopeKey,
  chatId: string,
): ChatIngestIdentity {
  if (!nonEmpty(chatId)) throw new ChatIngestIdentityError();
  const { storage, storageDirectory } = resolver.resolve(scope);
  const token = storageTokens.get(storage);
  // A scope already pinned elsewhere moved: never re-pin it to new storage.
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

/** Whether `value` is an identity `admitChatIngestIdentity` built. */
export function isChatIngestIdentity(
  value: unknown,
): value is ChatIngestIdentity {
  return typeof value === 'object' && value !== null && minted.has(value);
}

/**
 * At the write boundary: whether the scope still resolves to the storage it
 * was admitted with. An identity the factory did not build, or a resolver
 * that throws, counts as moved (fail closed).
 */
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
