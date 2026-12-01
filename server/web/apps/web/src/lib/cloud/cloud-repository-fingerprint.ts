// ---------------------------------------------------------------------------
// Repository create request fingerprint (REG-3021). Server-only (node:crypto).
//
// The SHA-256 hex digest of `canonicalCloudRepositoryRequest`: 64 characters,
// stored on the creation attempt beside its idempotency key. A retry carrying
// the same key must match the stored fingerprint; a changed request under the
// same key is an idempotency conflict, never a silent second create. A leaf
// module so the attempt store and the orchestration service can both use it
// without importing each other.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  canonicalCloudRepositoryRequest,
  type CloudRepositoryCreateRequest,
} from './cloud-repository-contracts';

/** Pass only a request returned by `parseCloudRepositoryCreateRequest`. */
export function fingerprintCloudRepositoryRequest(
  request: CloudRepositoryCreateRequest,
): string {
  return createHash('sha256')
    .update(canonicalCloudRepositoryRequest(request), 'utf8')
    .digest('hex');
}
