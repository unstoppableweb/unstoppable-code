import { v1Route } from '@/lib/observability/api-route';
import {
  handleStorageTransferGet,
  handleStorageTransferPut,
} from '@/lib/object-storage/transfer-service';

// Server-relayed uploads and downloads for the `local` and `s3` storage
// backends (CAN-7960). No session: the signed `token` query parameter is the
// gate, and it is verified before any body byte is read. A verified token for
// a key no issuer produces answers the same 404 as a forged one (CAN-8151,
// `transfer-key-policy.ts`). Answers 404 on
// the `gcs` backend, whose clients use GCS signed URLs. This path is excluded
// from the proxy matcher so large bodies stream through unbuffered.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const PUT = v1Route('storage/transfers', (request: Request) =>
  handleStorageTransferPut(request),
);

export const GET = v1Route('storage/transfers', (request: Request) =>
  handleStorageTransferGet(request),
);
