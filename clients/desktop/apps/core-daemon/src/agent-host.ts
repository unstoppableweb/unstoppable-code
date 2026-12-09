import type { RuntimeModule, RuntimeService } from '@canopy/core-runtime';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

export interface DaemonAgentHostOptions {
  readonly canonicalDataRoot: string;
  /** The rows that selected the host; its writes are admitted against these. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * The daemon's one operation service, the same instance `core.operation.*`
   * serves. A host is composed only where the daemon holds the ledger.
   */
  readonly operations: OperationServicePort;
}

/**
 * A composed agent host (CAN-6995 S6c). Construction does no I/O: the
 * service's start opens what the host needs, and its stop closes it. The
 * service is named `DAEMON_AGENT_HOST_SERVICE`, so peers read its health
 * under the same check as an unavailable host.
 */
export interface DaemonAgentHost {
  readonly service: RuntimeService;
  readonly modules?: readonly RuntimeModule[];
}

export type CreateDaemonAgentHost = (
  options: DaemonAgentHostOptions,
) => DaemonAgentHost;
