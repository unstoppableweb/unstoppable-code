import { parseSharedContainerObjectKey } from '@/lib/shared-containers/storage/shared-container-object-key';
import { isUploadObjectKey } from '@/lib/uploads/gcs-config';
import { ObjectStoreError } from './errors';
import { isValidObjectKey } from './keys';
import type { ObjectStoreName } from './port';
import type { TransferPayload } from './transfer-token';

type TransferOp = TransferPayload['op'];
type KeyRule = (key: string) => boolean;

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

export function isRelayTransferKey(
  store: ObjectStoreName,
  op: TransferOp,
  key: string,
): boolean {
  if (!isValidObjectKey(key)) return false;
  return RELAY_KEY_RULES[store][op]?.(key) === true;
}

export function assertRelayTransferKey(
  store: ObjectStoreName,
  op: TransferOp,
  key: string,
): void {
  if (!isRelayTransferKey(store, op, key)) {
    throw new ObjectStoreError(
      `The storage transfer relay does not serve this ${op === 'put' ? 'upload' : 'download'} in the ${store} store.`,
      { status: 400 },
    );
  }
}
