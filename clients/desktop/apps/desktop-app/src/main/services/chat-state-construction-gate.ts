import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

/*
 * CAN-9909 Slice G: Electron main builds its chat state service only while
 * the compiled agent host rows keep chats in process (the predicate behind
 * selectAgentHostRoute, never a runtime opt-in); absent, partial and offline
 * rows stay in process. Platform-neutral: darwin, linux and win32 alike.
 */

/** Whether this build's Electron main builds the chat state service. */
export function isChatStateConstructionAdmitted(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return !isAgentDaemonHostingRequired(rows);
}

/** Throws the typed writer refusal once the daemon hosts chats. */
export function assertChatStateConstructionAllowed(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): void {
  if (!isChatStateConstructionAdmitted(rows))
    throw new StorageWriteRefusedError(
      'chat_storage_v2',
      'electron_main',
      'daemon_owned',
    );
}
