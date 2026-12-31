import { v1Route } from '@/lib/observability/api-route';
import {
  handleStorageTransferGet,
  handleStorageTransferPut,
} from '@/lib/object-storage/transfer-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const PUT = v1Route('storage/transfers', (request: Request) =>
  handleStorageTransferPut(request),
);

export const GET = v1Route('storage/transfers', (request: Request) =>
  handleStorageTransferGet(request),
);
