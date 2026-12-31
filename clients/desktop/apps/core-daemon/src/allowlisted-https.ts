import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isNonPublicIpAddress } from '@canopy/core-runtime/node/catalog/mcp-remote-image-cache';
import type {
  DaemonAutomaticCallId,
  DaemonEgressPolicy,
} from './egress-policy';

export const ALLOWLISTED_HTTPS_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface PinnedHttpsResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: AsyncIterable<Uint8Array>;
  destroy(): void;
}

export type PinnedHttpsGet = (
  url: URL,
  addresses: readonly PinnedAddress[],
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
) => Promise<PinnedHttpsResponse>;

export type HostLookup = (
  hostname: string,
) => Promise<readonly { address: string; family: number }[]>;

export interface AllowlistedHttpsClientOptions {
  readonly policy: DaemonEgressPolicy;
  readonly callId: DaemonAutomaticCallId;
  readonly allowedHosts: readonly string[];
  readonly userAgent: string;
  readonly timeoutMs?: number;
  readonly lookup?: HostLookup;
  readonly get?: PinnedHttpsGet;
}

export interface AllowlistedHttpsRequest {
  readonly url: string;
  readonly accept?: string;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
  readonly authorization?: string;
}

export type AllowlistedHttpsFailure =
  | 'unavailable'
  | 'refused'
  | 'nonPublicAddress'
  | 'tooLarge'
  | 'timeout'
  | 'network';

export type AllowlistedHttpsResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly url: string;
      readonly headers: IncomingHttpHeaders;
      readonly body: Buffer;
    }
  | { readonly ok: false; readonly reason: AllowlistedHttpsFailure };

export interface AllowlistedHttpsClient {
  get(request: AllowlistedHttpsRequest): Promise<AllowlistedHttpsResult>;
}

class RequestFailure extends Error {
  constructor(readonly reason: AllowlistedHttpsFailure) {
    super(reason);
  }
}

function checkedTarget(raw: string, allowed: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RequestFailure('refused');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    !allowed.has(url.hostname)
  )
    throw new RequestFailure('refused');
  return url;
}

const defaultLookup: HostLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

function untilAborted<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new RequestFailure('network'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RequestFailure('network'));
    signal.addEventListener('abort', onAbort, { once: true });
    let started: Promise<T>;
    try {
      started = start();
    } catch (error) {
      started = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    started.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function boundedInteger(value: number, fallback: number, max: number): number {
  return Number.isFinite(value)
    ? Math.min(Math.max(0, Math.floor(value)), max)
    : fallback;
}

async function publicAddresses(
  hostname: string,
  lookup: HostLookup,
  signal: AbortSignal,
): Promise<PinnedAddress[]> {
  let resolved: readonly { address: string; family: number }[];
  try {
    resolved = await untilAborted(() => lookup(hostname), signal);
  } catch {
    throw new RequestFailure('network');
  }
  if (
    resolved.length === 0 ||
    resolved.some(
      ({ address }) => isIP(address) === 0 || isNonPublicIpAddress(address),
    )
  )
    throw new RequestFailure('nonPublicAddress');
  return resolved.map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));
}

export const pinnedHttpsGet: PinnedHttpsGet = (
  url,
  addresses,
  headers,
  signal,
) =>
  new Promise((resolve, reject) => {
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(null, [...addresses]);
        return;
      }
      const address =
        addresses.find((candidate) => candidate.family === options.family) ??
        addresses[0];
      callback(null, address.address, address.family);
    };
    const request = httpsRequest(
      url,
      {
        method: 'GET',
        headers,
        signal,
        lookup: pinnedLookup,
        agent: false,
      },
      (incoming) => {
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.headers,
          body: incoming,
          destroy: () => incoming.destroy(),
        });
      },
    );
    request.on('error', reject);
    request.end();
  });

async function readCapped(
  response: PinnedHttpsResponse,
  maxBytes: number,
): Promise<Buffer> {
  const declared = Number(response.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.destroy();
    throw new RequestFailure('tooLarge');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      response.destroy();
      throw new RequestFailure('tooLarge');
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

export function createAllowlistedHttpsClient(
  options: AllowlistedHttpsClientOptions,
): AllowlistedHttpsClient {
  const allowed = new Set<string>();
  for (const host of options.allowedHosts) {
    if (!HOSTNAME.test(host))
      throw new TypeError(`Not an allowlistable hostname: ${host}`);
    allowed.add(host);
  }
  if (allowed.size === 0) throw new TypeError('No allowed hosts.');
  const timeoutMs = Math.max(
    1,
    boundedInteger(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
  );
  const lookup = options.lookup ?? defaultLookup;
  const get = options.get ?? pinnedHttpsGet;
  const { policy, callId, userAgent } = options;

  return {
    async get(request): Promise<AllowlistedHttpsResult> {
      if (!policy.allowsAutomaticDaemonCall(callId))
        return { ok: false, reason: 'unavailable' };
      const maxBytes = boundedInteger(request.maxBytes, 0, MAX_BODY_BYTES);
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const forwardAbort = (): void => controller.abort();
      if (request.signal?.aborted) controller.abort();
      request.signal?.addEventListener('abort', forwardAbort, { once: true });
      const headers: Record<string, string> = {
        'User-Agent': userAgent,
        ...(request.accept !== undefined && { Accept: request.accept }),
      };
      try {
        let url = checkedTarget(request.url, allowed);
        const credentialHost = url.hostname;
        if (
          request.authorization !== undefined &&
          !/^[\x20-\x7e]+$/.test(request.authorization)
        )
          throw new RequestFailure('refused');
        let authorization = request.authorization;
        for (let hop = 0; ; hop += 1) {
          const addresses = await publicAddresses(
            url.hostname,
            lookup,
            controller.signal,
          );
          const response = await get(
            url,
            addresses,
            authorization !== undefined
              ? { ...headers, Authorization: authorization }
              : headers,
            controller.signal,
          );
          if (!REDIRECT_STATUSES.has(response.status)) {
            const body = await readCapped(response, maxBytes);
            return {
              ok: true,
              status: response.status,
              url: url.toString(),
              headers: response.headers,
              body,
            };
          }
          response.destroy();
          const location = response.headers.location;
          if (!location || hop >= ALLOWLISTED_HTTPS_MAX_REDIRECTS)
            throw new RequestFailure('refused');
          let next: string;
          try {
            next = new URL(location, url).toString();
          } catch {
            throw new RequestFailure('refused');
          }
          const nextUrl = checkedTarget(next, allowed);
          if (nextUrl.hostname !== credentialHost) authorization = undefined;
          url = nextUrl;
        }
      } catch (error) {
        if (timedOut) return { ok: false, reason: 'timeout' };
        return {
          ok: false,
          reason: error instanceof RequestFailure ? error.reason : 'network',
        };
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', forwardAbort);
      }
    },
  };
}
