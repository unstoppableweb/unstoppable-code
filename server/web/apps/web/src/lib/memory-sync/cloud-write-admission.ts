import 'server-only';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse } from '@/lib/web-core/operations';
import { cloudReadAdmission } from './cloud-read-context';
import {
  type CloudMemoryAdmission,
  type CloudMemoryScopeRow,
} from './cloud-memory-policy';

import { resolveCloudMemoryGate } from './cloud-memory-gate';

export async function authorizedCloudWriteScopes(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): Promise<{
  admission: CloudMemoryAdmission;
  scopes: readonly CloudMemoryScopeRow[];
}> {
  const admission = await cloudReadAdmission(session, scope);
  if (admission.ownerUserId !== session.user.id)
    throw refuse('permission_denied', 'Memory requires the calling account.');
  const decision = await resolveCloudMemoryGate('writes', admission);
  if (decision.kind !== 'allowed' || decision.scopes.length === 0)
    throw refuse(
      decision.kind === 'none' && decision.reason === 'disabled'
        ? 'capability_unavailable'
        : 'failed_precondition',
      'Cloud memory is unavailable for this admission.',
      { code: 'core.memory.scopeUnavailable' },
    );
  return { admission, scopes: decision.scopes };
}

export async function authorizedCloudWriteScope(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
  memory: 'user' | 'workspace',
): Promise<{
  admission: CloudMemoryAdmission;
  target: CloudMemoryScopeRow;
}> {
  const { admission, scopes } = await authorizedCloudWriteScopes(
    session,
    scope,
  );
  const target = scopes.find(
    (row) => row.kind === (memory === 'user' ? 'USER' : 'PROJECT'),
  );
  if (target === undefined)
    throw refuse('failed_precondition', 'This memory scope is unavailable.', {
      code: 'core.memory.scopeUnavailable',
    });
  return { admission, target };
}
