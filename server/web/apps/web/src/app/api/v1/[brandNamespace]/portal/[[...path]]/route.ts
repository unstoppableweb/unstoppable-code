import { v1Route } from '@/lib/observability/api-route';
import { portalRetiredResponse } from '@/lib/portal/retired';

const handle = v1Route(
  '[brandNamespace]/portal/[[...path]]',
  async (): Promise<Response> => portalRetiredResponse(),
);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
export const OPTIONS = handle;
