import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';

/*
 * CAN-6995 S7a: where a desktop, Portal or CLI chat command runs. It reads the
 * same compiled ownership table as the daemon's agent host selection, so the
 * two sides never disagree: the daemon composes the chat host only when every
 * agent host namespace admits the daemon, and clients route there only then.
 * A partial flip stays in process, where admission refuses each daemon-owned
 * row before writing. Never a runtime opt-in.
 */

export type AgentHostRoute = 'daemon' | 'in_process';

export function selectAgentHostRoute(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): AgentHostRoute {
  return isAgentDaemonHostingRequired(rows) ? 'daemon' : 'in_process';
}
