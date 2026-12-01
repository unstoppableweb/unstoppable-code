import type { FirstScreenRead } from './first-screen-payload';

/**
 * A first-screen read as the `Response` the browser's own fetch would have
 * produced, so the code that consumes it stays the same.
 */
export function firstScreenResponse(read: FirstScreenRead): Response {
  // Not `Response.json`: Safari added it only in 17.
  return new Response(JSON.stringify(read.body), {
    status: read.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * `fetcher`'s response, unless a fresh first-screen read answers it already.
 * `read` may still be on its way (see `takeFirstScreen`): the request waits
 * for it rather than asking the network a second time. Use it for a surface's
 * first request only.
 */
export async function firstScreenOrFetch(
  read: FirstScreenRead | undefined | PromiseLike<FirstScreenRead | undefined>,
  fetcher: () => Promise<Response>,
): Promise<Response> {
  const answered = await read;
  return answered === undefined ? fetcher() : firstScreenResponse(answered);
}
