export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

export function readIdempotencyKey(request: Request): string | undefined {
  return request.headers.get(IDEMPOTENCY_KEY_HEADER) ?? undefined;
}
