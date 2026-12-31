import { BRAND } from '@canopy/brand/current';
import type {
  SharedRunCreateRequest,
  SharedRunRef,
} from '@canopy/protocol/runs';
import {
  assertCanopyCloudCapability,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
} from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;
const RUNS_CAPABILITY = 'runs-crud-v1';

export async function createSharedRun(
  request: SharedRunCreateRequest,
  sharerAccountId: string,
): Promise<SharedRunRef> {
  await assertCanopyCloudCapability(RUNS_CAPABILITY);
  const credentialContext = await resolveCanopyCloudCredentialContext();
  if (credentialContext.account?.id !== sharerAccountId)
    throw new Error('The signed-in account changed while sharing.');
  return requestCanopyCloudJson<SharedRunRef>(`${API_PREFIX}/runs`, {
    method: 'POST',
    body: JSON.stringify(request),
    credentialContext,
  });
}
