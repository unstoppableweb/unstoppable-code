export const SHARED_CONTAINER_RETIRED_CODE = 'shared_container_retired';

export function sharedContainerRetiredResponse(): Response {
  return Response.json(
    { code: SHARED_CONTAINER_RETIRED_CODE },
    { status: 410, headers: { 'cache-control': 'no-store' } },
  );
}
