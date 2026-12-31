import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_AGENT_SHARING_OPERATION_HOST_ERROR_REVISION,
  type CoreAgentSharingSerializedHostError,
} from '@canopy/protocol/canopy-core';

/** The daemon manifest's view this check needs; absent reads as revision 1. */
interface AgentSharingDaemonManifest {
  readonly schemaRevisions?: ReadonlyMap<string, number>;
}

/** The daemon's advertised `core.agentSharing.hostRequests` revision. */
export function agentSharingHostRequestsRevision(
  manifest: AgentSharingDaemonManifest | undefined,
): number {
  return manifest?.schemaRevisions?.get('core.agentSharing.hostRequests') ?? 1;
}

/**
 * Whether the daemon reads `operation` host errors (revision 3, CAN-10577).
 * An older daemon's strict `respond` schema would reject one, and the
 * request would then wait out the host timeout, so it gets `plain`.
 */
export function daemonReadsOperationHostErrors(
  manifest: AgentSharingDaemonManifest | undefined,
): boolean {
  return (
    agentSharingHostRequestsRevision(manifest) >=
    CORE_AGENT_SHARING_OPERATION_HOST_ERROR_REVISION
  );
}

/**
 * A host handler's typed outage (`unavailable`) or missing service
 * (`capability_unavailable`) as an `operation` host error (CAN-10577), so the
 * daemon can rebuild it and IPC presents it. Only `same_request` survives as
 * a retry; any other directive names this host's own request, so it becomes
 * `never`. Anything else is not one.
 */
export function operationHostError(
  error: unknown,
  writeSent: boolean,
): CoreAgentSharingSerializedHostError | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { kind, retry, message } = error.payload;
  if (kind !== 'unavailable' && kind !== 'capability_unavailable')
    return undefined;
  return {
    kind: 'operation',
    message,
    operationKind: kind,
    retry: retry.kind === 'same_request' ? 'same_request' : 'never',
    ...(writeSent ? { writeSent: true } : {}),
  };
}
