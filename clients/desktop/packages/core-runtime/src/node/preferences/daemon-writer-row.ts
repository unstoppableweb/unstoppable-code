import {
  STORAGE_OWNERSHIP,
  evaluateAdmittedWriter,
  type StorageOwnershipRow,
} from '../../storage';
import { PREFERENCES_NAMESPACE_ID } from './family';

export const DAEMON_PREFERENCES_CLAIM = {
  namespace: PREFERENCES_NAMESPACE_ID,
  writer: 'daemon',
  module: 'packages/core-runtime/src/node/preferences/daemon-document.ts',
} as const;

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
