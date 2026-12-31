/**
 * The chat document types the store persists. A host that owns the full
 * document model names them by augmenting `ChatStorageDocumentTypes`:
 *
 *   declare module '@canopy/core-runtime/node/chat/storage/documents' {
 *     interface ChatStorageDocumentTypes {
 *       PersistedChatTab: PersistedChatTab;
 *       // ...
 *     }
 *   }
 *
 * Without an augmentation, the portable shapes below apply. Types erase, so
 * the store's emitted JavaScript is the same for every host.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- hosts augment it
export interface ChatStorageDocumentTypes {}

type ChatStorageDocument<Name extends string, Portable> =
  ChatStorageDocumentTypes extends Record<Name, infer Hosted>
    ? Hosted
    : Portable;

export interface PortablePersistedChatTab {
  id: string;
}

export interface PortableChatTabsFile {
  version: number;
  tabs: unknown[];
  activeTabId: string;
}

export interface PortableArchivedChatEntry {
  tab: unknown;
  turnCount: number;
}

export interface PortableChatRuntimeState {
  status: string;
  queuedMessageIds: string[];
}

export interface PortablePersistedCommandReceipt {
  commandId: string;
}

export type PersistedChatTab = ChatStorageDocument<
  'PersistedChatTab',
  PortablePersistedChatTab
>;
export type ChatTabsFile = ChatStorageDocument<
  'ChatTabsFile',
  PortableChatTabsFile
>;
export type ArchivedChatEntry = ChatStorageDocument<
  'ArchivedChatEntry',
  PortableArchivedChatEntry
>;
export type ChatRuntimeState = ChatStorageDocument<
  'ChatRuntimeState',
  PortableChatRuntimeState
>;
export type PersistedCommandReceipt = ChatStorageDocument<
  'PersistedCommandReceipt',
  PortablePersistedCommandReceipt
>;
