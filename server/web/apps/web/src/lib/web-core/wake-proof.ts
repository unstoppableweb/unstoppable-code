import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse } from '@/lib/web-core/operations';

export const WAKE_PROOF_MESSAGE =
  'This change wakes the worktree, so it needs same-origin request proof.';

export function hasWakeProof(session: WebCoreSession): boolean {
  return (
    session.request.headers.get(CLOUD_SESSION_WAKE_HEADER) ===
    CLOUD_SESSION_WAKE_HEADER_VALUE
  );
}

export function requireWakeProof(session: WebCoreSession): void {
  if (!hasWakeProof(session))
    throw refuse('permission_denied', WAKE_PROOF_MESSAGE, {
      details: { reason: 'wake_proof_required' },
    });
}
