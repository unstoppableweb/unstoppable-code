import { trustedCloudReadAdmission } from './cloud-read-context';
import 'server-only';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse } from '@/lib/web-core/operations';
import {
  type CloudMemoryScopeRow,
  type CloudMemoryAdmission,
  type CloudMemoryReadAuthorization,
} from './cloud-memory-policy';
import { sha256Hex } from './crypto';
import { resolveCloudMemoryGate } from './cloud-memory-gate';

export async function authorizedCloudReadAdmission(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): Promise<{
  admission: CloudMemoryAdmission;
  scopes: readonly CloudMemoryScopeRow[];
  authorization: CloudMemoryReadAuthorization;
  binding: string;
}> {
  const admission = await trustedCloudReadAdmission(session, scope);
  if (admission.ownerUserId !== session.user.id)
    throw refuse('permission_denied', 'Memory requires the calling account.');
  const decision = await resolveCloudMemoryGate('reads', admission);
  if (decision.kind !== 'allowed' || decision.scopes.length === 0)
    throw refuse(
      decision.kind === 'none' && decision.reason === 'disabled'
        ? 'capability_unavailable'
        : 'failed_precondition',
      'Cloud memory is unavailable for this admission.',
      { code: 'core.memory.scopeUnavailable' },
    );
  const binding = sha256Hex(
    JSON.stringify([
      session.principalId,
      session.auth,
      scope,
      admission.fence,
      decision.settingsId,
      decision.consentRevision,
      decision.scopes.map((row) => [
        row.id,
        row.externalId,
        row.revision,
        String(row.changeSeq),
        row.feedGeneration,
      ]),
    ]),
  );
  return {
    admission,
    scopes: decision.scopes,
    authorization: decision,
    binding,
  };
}
