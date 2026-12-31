import {
  CHAT_STORAGE_WRITER_NAMESPACES,
  isAgentDaemonHostingRequired,
} from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  STORAGE_PLATFORMS,
  StorageWriteRefusedError,
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { MAIN_MAY_HOST_CHATS } from '@canopy/desktop-shared/node/agent-host-route/main-chat-hosting';

function splitChatWriterNamespace(
  rows: readonly StorageOwnershipRow[],
): (typeof CHAT_STORAGE_WRITER_NAMESPACES)[number] | undefined {
  for (const platform of STORAGE_PLATFORMS) {
    const flipped = CHAT_STORAGE_WRITER_NAMESPACES.filter(
      (namespace) =>
        evaluateStorageWrite(namespace, 'daemon', rows, platform).allowed,
    );
    if (flipped.length === 1) return flipped[0];
  }
  return undefined;
}

export function isChatStateConstructionAdmitted(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return (
    MAIN_MAY_HOST_CHATS &&
    !isAgentDaemonHostingRequired(rows) &&
    splitChatWriterNamespace(rows) === undefined
  );
}

export function chatStateConstructionRefusal(): StorageWriteRefusedError {
  return new StorageWriteRefusedError(
    'chat_storage_v2',
    'electron_main',
    'daemon_owned',
  );
}

export function assertChatStateConstructionAllowed(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  if (isAgentDaemonHostingRequired(rows)) throw chatStateConstructionRefusal();
  const split = splitChatWriterNamespace(rows);
  if (split !== undefined)
    throw new StorageWriteRefusedError(split, 'electron_main', 'daemon_owned');
}
