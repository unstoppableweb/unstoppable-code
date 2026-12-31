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

/*
 * CAN-9909 Slice G: Electron main builds its chat state service only while
 * the compiled agent host rows keep chats in process (the predicate behind
 * selectAgentHostRoute, never a runtime opt-in); absent, offline and
 * partial rows stay in process. Platform-neutral: darwin, linux and win32
 * alike.
 *
 * CAN-6995: the two chat writer rows flip together. When exactly one of them
 * hands its namespace to the daemon, one chat writer would run in the daemon
 * while the other still writes from Electron main, so construction is refused
 * until both rows agree (both or neither). A row scoped by `legacyPlatforms`
 * is checked on every platform: a split on any one refuses on all.
 */

/**
 * The chat writer namespace a split flip hands to the daemon alone on some
 * platform, or undefined while both chat writer rows agree on every one.
 */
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

/** Whether this build's Electron main builds the chat state service. */
export function isChatStateConstructionAdmitted(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return (
    !isAgentDaemonHostingRequired(rows) &&
    splitChatWriterNamespace(rows) === undefined
  );
}

/**
 * Throws the typed writer refusal once the daemon hosts chats, or when only
 * one chat writer row is flipped (naming the row the daemon owns).
 */
export function assertChatStateConstructionAllowed(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  if (isAgentDaemonHostingRequired(rows))
    throw new StorageWriteRefusedError(
      'chat_storage_v2',
      'electron_main',
      'daemon_owned',
    );
  const split = splitChatWriterNamespace(rows);
  if (split !== undefined)
    throw new StorageWriteRefusedError(split, 'electron_main', 'daemon_owned');
}
