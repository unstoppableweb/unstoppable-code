import type { FirstScreenRead } from './first-screen-payload';

export function firstScreenResponse(read: FirstScreenRead): Response {
  return new Response(JSON.stringify(read.body), {
    status: read.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function firstScreenOrFetch(
  read: FirstScreenRead | undefined | PromiseLike<FirstScreenRead | undefined>,
  fetcher: () => Promise<Response>,
): Promise<Response> {
  const answered = await read;
  return answered === undefined ? fetcher() : firstScreenResponse(answered);
}
