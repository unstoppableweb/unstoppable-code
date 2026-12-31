import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_AGENT_SHARING_OPERATION_HOST_ERROR_REVISION,
  type CoreAgentSharingSerializedHostError,
} from '@canopy/protocol/canopy-core';

interface AgentSharingDaemonManifest {
  readonly schemaRevisions?: ReadonlyMap<string, number>;
}

export function agentSharingHostRequestsRevision(
  manifest: AgentSharingDaemonManifest | undefined,
): number {
  return manifest?.schemaRevisions?.get('core.agentSharing.hostRequests') ?? 1;
}

export function daemonReadsOperationHostErrors(
  manifest: AgentSharingDaemonManifest | undefined,
): boolean {
  return (
    agentSharingHostRequestsRevision(manifest) >=
    CORE_AGENT_SHARING_OPERATION_HOST_ERROR_REVISION
  );
}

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
