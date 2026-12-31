import { BRAND } from '@canopy/brand/current';
import type {
  SharedRunCreateRequest,
  SharedRunRef,
  SharedRunUnshareResult,
} from '@canopy/protocol/runs';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;
const RUNS_CAPABILITY = 'runs-crud-v1';

export async function createSharedRun(
  request: SharedRunCreateRequest,
): Promise<SharedRunRef> {
  await assertCanopyCloudCapability(RUNS_CAPABILITY);
  return requestCanopyCloudJson<SharedRunRef>(`${API_PREFIX}/runs`, {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

/**
 * Unshare (hard-delete) a shared run by the desktop's authoritative
 * `clientLocalRunId`. The web route resolves the row via the
 * `(createdByUserId, clientLocalRunId)` unique, so the client never depends on
 * a locally-stored `externalId` that may be stale.
 *
 * Idempotent by design: the web route returns a uniform 404 for both "no such
 * grant" and "not authorized" so run existence is never leaked. Because the
 * desktop persists `SharedRunMetadata` locally, the Cloud row can legitimately
 * already be gone (unshared from another device, admin-deleted, or a
 * double-click race). We map that 404 onto `{ unshared: false }` — an
 * already-absent no-op — so callers can always converge the local "Shared"
 * indicator instead of surfacing a hard error and leaving it stuck.
 */
export async function unshareSharedRunByClientLocalId(
  clientLocalRunId: string,
): Promise<SharedRunUnshareResult> {
  await assertCanopyCloudCapability(RUNS_CAPABILITY);
  try {
    return await requestCanopyCloudJson<SharedRunUnshareResult>(
      `${API_PREFIX}/runs/${encodeURIComponent(clientLocalRunId)}`,
      { method: 'DELETE' },
    );
  } catch (error) {
    if (error instanceof CanopyCloudClientError && error.status === 404) {
      return { unshared: false };
    }
    throw error;
  }
}
