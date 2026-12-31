import {
  STORAGE_OWNERSHIP,
  evaluateAdmittedWriter,
  type StorageOwnershipRow,
} from '../../storage';
import { PREFERENCES_NAMESPACE_ID } from './family';

/*
 * Whether the ownership rows make the daemon document the preferences row's
 * writer (CAN-8106). Outside the writer module, so presence and interface
 * code can ask without importing a preferences writer (CAN-5722 F1c2).
 */

/** The daemon document's writer claim on the preferences row. */
export const DAEMON_PREFERENCES_CLAIM = {
  namespace: PREFERENCES_NAMESPACE_ID,
  writer: 'daemon',
  module: 'packages/core-runtime/src/node/preferences/daemon-document.ts',
} as const;

/** Whether `ownership` makes the daemon document the preferences row's writer. */
export function isDaemonPreferencesWriter(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return evaluateAdmittedWriter(
    DAEMON_PREFERENCES_CLAIM.namespace,
    DAEMON_PREFERENCES_CLAIM.writer,
    DAEMON_PREFERENCES_CLAIM.module,
    ownership,
  ).allowed;
}
