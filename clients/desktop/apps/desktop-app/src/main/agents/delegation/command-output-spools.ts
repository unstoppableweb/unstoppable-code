import type { CodexDelegationCommandSpoolsContract } from '@canopy/core-runtime/node/agent/providers/codex';
import { createDaemonCommandSpools } from '../../canopy-runtime/daemon-command-spool-route';

/** The spool owner the Codex host port hands each delegated run. */
export type DelegationCommandSpools = CodexDelegationCommandSpoolsContract;

/**
 * Default desktop owner for one delegated run generation. core-daemon is the
 * spools' single writer (CAN-9909): this owner keeps them there and never
 * writes the spool directory, failing closed while the daemon is down.
 * Construction sends nothing.
 */
export function createDefaultCommandOutputSpools(): DelegationCommandSpools {
  return createDaemonCommandSpools();
}
