// Which keys the storage transfer relay serves (CAN-8151). A verified token is
// not enough: the relay serves a key only when one of the token issuers can
// produce it, and the relay signers refuse to mint a target for any other key,
// so the same rule decides both what may be signed and what is served.
//
// The issuers, and the key each produces, which must stay inside this rule:
//
// - `shared-containers` PUT: `createSharedContainerUploadTargets`,
//   `staged/<anchor>/<uuid>/<uuid>/<uuid>`.
// - `shared-containers` GET: `createSharedContainerDownloadTargets`,
//   `revisions/<anchor>/<uuid>/<uuid>/<uuid>`.
// - `private` PUT: the avatar, organization logo, organization member avatar
//   and feedback diagnostics issuers in `uploads/gcs-storage.ts`
//   (`isUploadObjectKey`).
//
// Nothing else is served: not `private` downloads, not `public` or
// `transcripts`, and not shared artifacts (`artifacts/<uuid>`), which are
// never handed a storage URL.

import { parseSharedContainerObjectKey } from '@/lib/shared-containers/storage/shared-container-object-key';
import { isUploadObjectKey } from '@/lib/uploads/gcs-config';
import { ObjectStoreError } from './errors';
import { isValidObjectKey } from './keys';
import type { ObjectStoreName } from './port';
import type { TransferPayload } from './transfer-token';

type TransferOp = TransferPayload['op'];
type KeyRule = (key: string) => boolean;

// Every store is listed, so a new store does not compile without a decision.
// A store or operation with no rule is refused.
const RELAY_KEY_RULES: Record<
  ObjectStoreName,
  Partial<Record<TransferOp, KeyRule>>
> = {
  private: { put: isUploadObjectKey },
  public: {},
  'shared-containers': {
    put: (key) => parseSharedContainerObjectKey(key)?.root === 'staged',
    get: (key) => parseSharedContainerObjectKey(key)?.root === 'revisions',
  },
  transcripts: {},
};

/**
 * Whether the relay serves `op` on `key` in `store`. Callers pass a store and
 * operation the token schema has already narrowed to its closed enums.
 */
export function isRelayTransferKey(
  store: ObjectStoreName,
  op: TransferOp,
  key: string,
): boolean {
  if (!isValidObjectKey(key)) return false;
  return RELAY_KEY_RULES[store][op]?.(key) === true;
}

/** Throws `ObjectStoreError` (status 400), as `assertValidObjectKey` does. */
export function assertRelayTransferKey(
  store: ObjectStoreName,
  op: TransferOp,
  key: string,
): void {
  if (!isRelayTransferKey(store, op, key)) {
    // Names the store and operation, never the key: keys hold user and
    // organization ids.
    throw new ObjectStoreError(
      `The storage transfer relay does not serve this ${op === 'put' ? 'upload' : 'download'} in the ${store} store.`,
      { status: 400 },
    );
  }
}
