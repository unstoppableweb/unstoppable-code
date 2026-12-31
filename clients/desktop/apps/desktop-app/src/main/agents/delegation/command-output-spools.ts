import type { CodexDelegationCommandSpoolsContract } from '@canopy/core-runtime/node/agent/providers/codex';
import { createDaemonCommandSpools } from '../../canopy-runtime/daemon-command-spool-route';

export type DelegationCommandSpools = CodexDelegationCommandSpoolsContract;

export function createDefaultCommandOutputSpools(): DelegationCommandSpools {
  return createDaemonCommandSpools();
}
