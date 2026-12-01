// The same-origin wake proof a web core call must carry before it wakes (and
// bills) a cloud sandbox, as the REST routes require it: the header the
// browser client sets on every waking call, which a cross-site page cannot.
// The connection alone is never proof.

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

/** The REST routes' 403 for a waking call without the wake proof. */
export function requireWakeProof(session: WebCoreSession): void {
  if (!hasWakeProof(session))
    throw refuse('permission_denied', WAKE_PROOF_MESSAGE, {
      details: { reason: 'wake_proof_required' },
    });
}
