import type { DigestListItem } from './digest-list';

export function isDigestWorkInFlight(
  digests: readonly Pick<DigestListItem, 'status'>[],
): boolean {
  return digests.some(
    (digest) => digest.status === 'PENDING' || digest.status === 'GENERATING',
  );
}
