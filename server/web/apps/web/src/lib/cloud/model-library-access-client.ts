import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { readModelLibraryAccessField } from '@/lib/cloud/model-catalog-projection';
import { modelCatalogPath } from '@/lib/first-screen/first-screen-paths';

/**
 * One owner's model-library access, read fresh from the catalog route that
 * computes it: the account's own, or the organization's when `organizationId`
 * is given. Resolves `undefined` when the route predates the field and rejects
 * when the read fails, so a caller never mistakes "could not read" for
 * "still locked".
 */
export async function fetchOwnerModelLibraryAccess(
  organizationId?: string,
): Promise<ModelLibraryAccess | undefined> {
  const response = await fetchBackendUrl(
    modelCatalogPath(organizationId === undefined ? {} : { organizationId }),
    { cache: 'no-store', headers: { Accept: 'application/json' } },
  );
  if (!response.ok) {
    throw new Error(`Unexpected status ${response.status}`);
  }
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null)
    throw new Error('Invalid model catalog response');
  return 'modelLibrary' in body
    ? readModelLibraryAccessField(body.modelLibrary)
    : undefined;
}
