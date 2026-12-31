import { v1Route } from '@/lib/observability/api-route';
import { handlePublicObjectGet } from '@/lib/object-storage/public-object-service';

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
