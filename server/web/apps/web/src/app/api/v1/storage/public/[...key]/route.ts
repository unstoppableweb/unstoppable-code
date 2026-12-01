import { v1Route } from '@/lib/observability/api-route';
import { handlePublicObjectGet } from '@/lib/object-storage/public-object-service';

// Public avatars and logos for the `local` and `s3` storage backends
// (CAN-7960), served without a session as the GCS public bucket is. Answers
// 404 on the `gcs` backend.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ key: string[] }>;
}

export const GET = v1Route(
  'storage/public/[...key]',
  async (_request: Request, { params }: RouteContext): Promise<Response> =>
    handlePublicObjectGet((await params).key),
);
