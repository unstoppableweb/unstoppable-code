import 'server-only';
import { LINEAR_GRAPHQL_URL, type LinearFetch } from './oauth';

export type GraphqlResult =
  | { readonly kind: 'data'; readonly data: unknown }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unreachable' };

export async function postLinearGraphql(
  fetchImpl: LinearFetch,
  accessToken: string,
  request: { readonly query: string; readonly variables: unknown },
  timeoutMs: number,
): Promise<GraphqlResult> {
  try {
    const response = await fetchImpl(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 429 || response.status >= 500)
      return { kind: 'unreachable' };
    const body: unknown = await response.json().catch(() => null);
    if (isRateLimited(body)) return { kind: 'unreachable' };
    if (!response.ok) return { kind: 'refused' };
    const data: unknown =
      typeof body === 'object' && body !== null
        ? Reflect.get(body, 'data')
        : null;
    return typeof data === 'object' && data !== null
      ? { kind: 'data', data }
      : { kind: 'refused' };
  } catch {
    return { kind: 'unreachable' };
  }
}

function isRateLimited(body: unknown): boolean {
  const errors: unknown =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'errors')
      : null;
  return (
    Array.isArray(errors) &&
    errors.some((error: unknown) => {
      const extensions: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'extensions')
          : null;
      return (
        typeof extensions === 'object' &&
        extensions !== null &&
        Reflect.get(extensions, 'code') === 'RATELIMITED'
      );
    })
  );
}
