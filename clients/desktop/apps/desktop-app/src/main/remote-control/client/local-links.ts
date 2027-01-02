import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { pairedLoopbackHost } from './web-preview/destination';

const LOCAL_LINK_CHANNELS = new Set<string>([
  IPC_CHANNELS.browserOpenLink,
  IPC_CHANNELS.browserOpenExternal,
]);

export function linkUrlForLocalOpen(
  channel: string,
  args: ReadonlyArray<unknown>,
): string | null {
  if (!LOCAL_LINK_CHANNELS.has(channel)) return null;
  const request = args[0];
  if (
    typeof request !== 'object' ||
    request === null ||
    !('url' in request) ||
    typeof request.url !== 'string'
  ) {
    return null;
  }
  try {
    const protocol = new URL(request.url).protocol;
    return protocol === 'http:' || protocol === 'https:' ? request.url : null;
  } catch {
    return null;
  }
}

export function previewUrlForLink(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname;
  if (pairedLoopbackHost(host) === null) return null;
  if (host === '0.0.0.0' || host === '[::]') parsed.hostname = 'localhost';
  return parsed.toString();
}
