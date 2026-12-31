const CLOUD_UNAUTHORIZED_CODE = 'unauthorized';

export function canopyApiRefusal(
  refusal: { readonly status: number; readonly error: string },
  headers?: HeadersInit,
): Response {
  const { status, error } = refusal;
  return Response.json(
    status === 401 ? { error, code: CLOUD_UNAUTHORIZED_CODE } : { error },
    { status, headers },
  );
}
