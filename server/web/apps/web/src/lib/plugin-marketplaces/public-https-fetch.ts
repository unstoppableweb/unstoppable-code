import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export interface PublicHttpsAddress {
  address: string;
  family: number;
}

export interface PublicHttpsFetchDependencies {
  lookup(hostname: string): Promise<PublicHttpsAddress[]>;
  request(
    url: URL,
    addresses: PublicHttpsAddress[],
    signal: AbortSignal,
    init?: PublicHttpsRequestInit,
  ): Promise<Response>;
}

export interface PublicHttpsRequestInit {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
}

export interface PublicHttpsFetchOptions {
  maxBytes?: number;
  streamEventResponses?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  dependencies?: PublicHttpsFetchDependencies;
}

export class PublicHttpsFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicHttpsFetchError';
  }
}

const NON_PUBLIC_NETWORKS = new BlockList();
NON_PUBLIC_NETWORKS.addSubnet('0.0.0.0', 8, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('10.0.0.0', 8, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('100.64.0.0', 10, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('127.0.0.0', 8, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('169.254.0.0', 16, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('172.16.0.0', 12, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('192.0.0.0', 24, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('192.0.2.0', 24, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('192.88.99.0', 24, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('192.168.0.0', 16, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('198.18.0.0', 15, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('198.51.100.0', 24, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('203.0.113.0', 24, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('224.0.0.0', 4, 'ipv4');
NON_PUBLIC_NETWORKS.addSubnet('240.0.0.0', 4, 'ipv4');
NON_PUBLIC_NETWORKS.addAddress('::', 'ipv6');
NON_PUBLIC_NETWORKS.addAddress('::1', 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('64:ff9b:1::', 48, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('100::', 64, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('2001::', 23, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('fc00::', 7, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('fe80::', 10, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('ff00::', 8, 'ipv6');

function mappedIpv4Address(address: string): string | null {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mappedPrefix = /^(?:::ffff:|0:0:0:0:0:ffff:)/;
  if (!mappedPrefix.test(normalized)) return null;
  const suffix = normalized.replace(mappedPrefix, '');
  if (isIP(suffix) === 4) return suffix;
  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (match === null) return null;
  const high = Number.parseInt(match[1] ?? '', 16);
  const low = Number.parseInt(match[2] ?? '', 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

export function isNonPublicMarketplaceAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = mappedIpv4Address(normalized);
  if (mapped !== null) return NON_PUBLIC_NETWORKS.check(mapped, 'ipv4');
  const family = isIP(normalized);
  return (
    family === 0 ||
    (family === 4 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv4')) ||
    (family === 6 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv6'))
  );
}

async function defaultLookup(hostname: string): Promise<PublicHttpsAddress[]> {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

function cappedIncomingStream(
  incoming: IncomingMessage,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  let total = 0;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      incoming.on('data', (chunk: Buffer): void => {
        if (finished) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          finished = true;
          const error = new PublicHttpsFetchError(
            'Marketplace response exceeds size limit',
          );
          controller.error(error);
          incoming.destroy(error);
          return;
        }
        controller.enqueue(chunk);
        if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
      });
      incoming.on('end', (): void => {
        if (finished) return;
        finished = true;
        controller.close();
      });
      incoming.on('error', (error: Error): void => {
        if (finished) return;
        finished = true;
        controller.error(error);
      });
    },
    pull(): void {
      if (!finished) incoming.resume();
    },
    cancel(): void {
      finished = true;
      incoming.destroy();
    },
  });
}

function defaultRequest(
  url: URL,
  addresses: PublicHttpsAddress[],
  signal: AbortSignal,
  init?: PublicHttpsRequestInit,
  streamMaxBytes?: number,
  connectTimeoutMs?: number,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const lookup: LookupFunction = (_hostname, options, callback): void => {
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address =
        addresses.find((candidate) => candidate.family === options.family) ??
        addresses[0];
      if (address === undefined) {
        callback(
          new Error('Marketplace endpoint has no validated address'),
          '',
        );
        return;
      }
      callback(null, address.address, address.family);
    };
    const request = httpsRequest(
      url,
      {
        method: init?.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'canopy-web',
          ...init?.headers,
        },
        signal,
        lookup,
      },
      (incoming) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else if (value !== undefined) {
            headers.set(name, value);
          }
        }
        const body =
          streamMaxBytes !== undefined &&
          isEventStreamContentType(headers.get('content-type'))
            ? cappedIncomingStream(incoming, streamMaxBytes)
            : new ReadableStream<Uint8Array>({
                start(controller): void {
                  incoming.on('data', (chunk: Buffer): void => {
                    controller.enqueue(chunk);
                    if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
                  });
                  incoming.on('end', (): void => controller.close());
                  incoming.on('error', (error): void =>
                    controller.error(error),
                  );
                },
                pull(): void {
                  incoming.resume();
                },
                cancel(): void {
                  incoming.destroy();
                },
              });
        const status = incoming.statusCode ?? 500;
        resolve(
          new Response([204, 205, 304].includes(status) ? null : body, {
            status,
            statusText: incoming.statusMessage,
            headers,
          }),
        );
      },
    );
    request.on('error', reject);
    if (connectTimeoutMs !== undefined) {
      // TCP plus TLS handshake, like undici's connect timeout. A reused
      // keep-alive socket is already connected.
      request.once('socket', (socket): void => {
        if (!socket.connecting) return;
        const timer = setTimeout((): void => {
          request.destroy(
            Object.assign(new Error('Connect timeout'), {
              code: 'UND_ERR_CONNECT_TIMEOUT',
            }),
          );
        }, connectTimeoutMs);
        socket.once('secureConnect', (): void => clearTimeout(timer));
        request.once('close', (): void => clearTimeout(timer));
      });
    }
    if (init?.body instanceof ReadableStream) {
      const reader = init.body.getReader();
      const cancelBody = (): void => {
        void reader.cancel().catch((): void => {});
      };
      request.once('close', cancelBody);
      void (async (): Promise<void> => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!request.write(value)) await once(request, 'drain', { signal });
          }
          request.end();
        } catch {
          request.destroy(new Error('Upstream request body failed'));
        } finally {
          request.removeListener('close', cancelBody);
          await reader.cancel().catch((): void => {});
        }
      })();
    } else {
      request.end(init?.body);
    }
  });
}

const DEFAULT_DEPENDENCIES: PublicHttpsFetchDependencies = {
  lookup: defaultLookup,
  request: defaultRequest,
};

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('request aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new Error('request aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function validatedHttpsUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PublicHttpsFetchError('Marketplace URL is invalid');
  }
  if (
    url.protocol !== 'https:' ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new PublicHttpsFetchError(
      'Marketplace URL must use HTTPS without credentials',
    );
  }
  return url;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Preserve the deterministic validation error that rejected the response.
  }
}

async function readCappedBody(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await cancelResponseBody(response);
    throw new PublicHttpsFetchError('Marketplace response exceeds size limit');
  }
  if (response.body === null) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    total += result.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PublicHttpsFetchError(
        'Marketplace response exceeds size limit',
      );
    }
    chunks.push(result.value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

/** SSRF-safe, DNS-pinned HTTPS GET with redirect, timeout, and byte caps. */
export async function fetchPublicHttpsText(
  input: string,
  options: PublicHttpsFetchOptions = {},
): Promise<string> {
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 5000;
  const dependencies = options.dependencies ?? DEFAULT_DEPENDENCIES;
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', forwardAbort, { once: true });
  if (options.signal?.aborted === true) forwardAbort();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let url = validatedHttpsUrl(input);
  try {
    for (let redirects = 0; ; redirects += 1) {
      const addresses = await abortable(
        dependencies.lookup(url.hostname),
        controller.signal,
      );
      if (
        addresses.length === 0 ||
        addresses.some((entry) => isNonPublicMarketplaceAddress(entry.address))
      ) {
        throw new PublicHttpsFetchError(
          'Marketplace URL must resolve only to public IP addresses',
        );
      }
      const response = await dependencies.request(
        url,
        addresses,
        controller.signal,
      );
      if (response.status >= 300 && response.status < 400) {
        if (redirects >= maxRedirects) {
          await cancelResponseBody(response);
          throw new PublicHttpsFetchError(
            'Marketplace response exceeded redirect limit',
          );
        }
        const location = response.headers.get('location');
        if (location === null) {
          await cancelResponseBody(response);
          throw new PublicHttpsFetchError(
            'Marketplace redirect did not include a location',
          );
        }
        await cancelResponseBody(response);
        url = validatedHttpsUrl(new URL(location, url).toString());
        continue;
      }
      if (!response.ok) {
        await cancelResponseBody(response);
        throw new PublicHttpsFetchError(
          `Marketplace request failed with HTTP ${String(response.status)}`,
        );
      }
      return await readCappedBody(response, maxBytes);
    }
  } catch (error) {
    if (error instanceof PublicHttpsFetchError) throw error;
    if (controller.signal.aborted) {
      throw new PublicHttpsFetchError('Marketplace request timed out');
    }
    throw new PublicHttpsFetchError(
      `Marketplace request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', forwardAbort);
  }
}

/** Media types are case-insensitive and may carry parameters such as charset. */
export function isEventStreamContentType(value: string | null): boolean {
  return value?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream';
}

function cappedResponseStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  cleanup: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  let finished = false;
  let onAbort = (): void => undefined;
  const finish = (): void => {
    finished = true;
    signal.removeEventListener('abort', onAbort);
    cleanup();
  };
  const cancel = async (): Promise<void> => {
    try {
      await reader.cancel();
    } catch {
      return;
    } finally {
      reader.releaseLock();
    }
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        onAbort = (): void => {
          if (finished) return;
          finish();
          controller.error(new Error('request aborted'));
          void cancel();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      },
      async pull(controller): Promise<void> {
        try {
          const result = await reader.read();
          if (finished) return;
          if (result.done) {
            finish();
            reader.releaseLock();
            controller.close();
            return;
          }
          total += result.value.byteLength;
          if (total > maxBytes) {
            throw new PublicHttpsFetchError(
              'Marketplace response exceeds size limit',
            );
          }
          controller.enqueue(result.value);
        } catch (error) {
          if (finished) return;
          finish();
          controller.error(error);
          await cancel();
        }
      },
      async cancel(): Promise<void> {
        if (finished) return;
        finish();
        await cancel();
      },
    },
    { highWaterMark: 0 },
  );
}

/** Bounded DNS-pinned request. Redirects are returned, never followed with secrets. */
export async function fetchPublicHttpsResponse(
  input: string,
  init: PublicHttpsRequestInit = {},
  options: PublicHttpsFetchOptions = {},
): Promise<Response> {
  const url = validatedHttpsUrl(input);
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const dependencies = options.dependencies ?? DEFAULT_DEPENDENCIES;
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', forwardAbort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 30_000,
  );
  let streaming = false;
  const cleanup = (): void => {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', forwardAbort);
  };
  try {
    const addresses = await abortable(
      dependencies.lookup(url.hostname),
      controller.signal,
    );
    if (
      !addresses.length ||
      addresses.some((entry) => isNonPublicMarketplaceAddress(entry.address))
    ) {
      throw new PublicHttpsFetchError(
        'URL must resolve only to public IP addresses',
      );
    }
    const response = await abortable(
      options.dependencies
        ? dependencies.request(url, addresses, controller.signal, init)
        : defaultRequest(
            url,
            addresses,
            controller.signal,
            init,
            options.streamEventResponses ? maxBytes : undefined,
          ),
      controller.signal,
    );
    if (
      options.streamEventResponses &&
      isEventStreamContentType(response.headers.get('content-type')) &&
      response.body
    ) {
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) > maxBytes) {
        await cancelResponseBody(response);
        throw new PublicHttpsFetchError(
          'Marketplace response exceeds size limit',
        );
      }
      const body = cappedResponseStream(
        response.body,
        maxBytes,
        controller.signal,
        cleanup,
      );
      streaming = true;
      return new Response(body, {
        status: response.status,
        headers: response.headers,
      });
    }
    const body = await abortable(
      readCappedBody(response, options.maxBytes ?? 1024 * 1024),
      controller.signal,
    );
    return new Response(
      [204, 205, 304].includes(response.status) ? null : body,
      { status: response.status, headers: response.headers },
    );
  } finally {
    if (!streaming) cleanup();
  }
}

/** DNS-pinned streaming transport. No redirects or whole-response buffering.
 * The caller owns request limits; cancellation stays wired for the stream lifetime.
 */
export async function fetchPublicHttpsStream(
  input: string,
  init: PublicHttpsRequestInit,
  options: Pick<PublicHttpsFetchOptions, 'signal' | 'dependencies'> & {
    connectTimeoutMs?: number;
  } = {},
): Promise<Response> {
  const url = validatedHttpsUrl(input);
  const dependencies = options.dependencies ?? DEFAULT_DEPENDENCIES;
  const signal = options.signal ?? new AbortController().signal;
  const addresses = await abortable(dependencies.lookup(url.hostname), signal);
  if (
    !addresses.length ||
    addresses.some((entry): boolean =>
      isNonPublicMarketplaceAddress(entry.address),
    )
  ) {
    throw new PublicHttpsFetchError(
      'URL must resolve only to public IP addresses',
    );
  }
  return abortable(
    options.dependencies
      ? dependencies.request(url, addresses, signal, init)
      : defaultRequest(
          url,
          addresses,
          signal,
          init,
          undefined,
          options.connectTimeoutMs,
        ),
    signal,
  );
}
