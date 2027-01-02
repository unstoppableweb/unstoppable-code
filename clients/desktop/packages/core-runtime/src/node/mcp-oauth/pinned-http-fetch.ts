import { request as httpRequest, type Agent } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { directAgentFor } from '../direct-agent';

interface PinnedRequestOptions {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  lookup: LookupFunction;
  autoSelectFamily: boolean;
  agent: Agent;
}

export interface PinnedHttpAddress {
  address: string;
  family: 4 | 6;
}

function requestPinnedHttpResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  method: 'GET' | 'POST' | 'DELETE',
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (addresses.length === 0) {
      reject(new Error('HTTP endpoint has no validated network address'));
      return;
    }
    const lookup: LookupFunction = (_hostname, options, callback): void => {
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address =
        addresses.find((candidate) => candidate.family === options.family) ??
        addresses[0];
      callback(null, address.address, address.family);
    };
    const requestOptions: PinnedRequestOptions = {
      method,
      headers,
      signal,
      lookup,
      autoSelectFamily: true,
      agent: directAgentFor(url),
    };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      requestOptions,
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item);
          } else if (value !== undefined) {
            responseHeaders.set(name, value);
          }
        }
        const status = incoming.statusCode ?? 500;
        const bodyless = status === 204 || status === 205 || status === 304;
        if (bodyless) incoming.on('error', reject).resume();
        const responseBody = bodyless
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller): void {
                incoming.on('data', (chunk: Buffer): void => {
                  controller.enqueue(chunk);
                });
                incoming.on('end', (): void => controller.close());
                incoming.on('error', (error): void => controller.error(error));
              },
              cancel(): void {
                incoming.destroy();
              },
            });
        resolve(
          new Response(responseBody, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

export function fetchPinnedHttpResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<Response> {
  return requestPinnedHttpResponse(
    url,
    addresses,
    'POST',
    headers,
    body,
    signal,
  );
}

export function fetchPinnedHttpGetResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return requestPinnedHttpResponse(
    url,
    addresses,
    'GET',
    headers,
    undefined,
    signal,
  );
}

export function fetchPinnedHttpDeleteResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return requestPinnedHttpResponse(
    url,
    addresses,
    'DELETE',
    headers,
    undefined,
    signal,
  );
}
