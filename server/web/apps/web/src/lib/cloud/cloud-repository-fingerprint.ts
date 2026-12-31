import { createHash } from 'node:crypto';
import {
  canonicalCloudRepositoryRequest,
  type CloudRepositoryCreateRequest,
} from './cloud-repository-contracts';

export function fingerprintCloudRepositoryRequest(
  request: CloudRepositoryCreateRequest,
): string {
  return createHash('sha256')
    .update(canonicalCloudRepositoryRequest(request), 'utf8')
    .digest('hex');
}
