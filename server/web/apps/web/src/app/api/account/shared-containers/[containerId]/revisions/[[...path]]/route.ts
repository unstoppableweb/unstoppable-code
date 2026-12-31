import { accountRoute } from '@/lib/observability/api-route';
import { sharedContainerRetiredResponse } from '@/lib/shared-containers/retired';

const handle = accountRoute(
  'shared-containers/[containerId]/revisions/[[...path]]',
  async (): Promise<Response> => sharedContainerRetiredResponse(),
);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
