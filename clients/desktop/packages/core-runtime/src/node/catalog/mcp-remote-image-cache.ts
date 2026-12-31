import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { join } from 'node:path';

interface PinnedHttpAddress {
  address: string;
  family: 4 | 6;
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
NON_PUBLIC_NETWORKS.addSubnet('::', 96, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('64:ff9b::', 96, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('64:ff9b:1::', 48, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('100::', 64, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('2001::', 23, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('2002::', 16, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('fc00::', 7, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('fe80::', 10, 'ipv6');
NON_PUBLIC_NETWORKS.addSubnet('ff00::', 8, 'ipv6');

function mappedIpv4Address(address: string): string | null {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mappedPrefix = /^(?:::ffff:|0:0:0:0:0:ffff:)/;
  if (!mappedPrefix.test(normalized)) return null;
  const suffix = normalized.replace(mappedPrefix, '');
  if (isIP(suffix) === 4) return suffix;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (!hexMatch) return null;
  const high = Number.parseInt(hexMatch[1], 16);
  const low = Number.parseInt(hexMatch[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * True for an address outside the public internet (loopback, private,
 * link-local, carrier-grade NAT, documentation, multicast, reserved,
 * IPv4-mapped forms of those). Also used by the core daemon's allowlisted
 * HTTPS client (CAN-9907).
 */
export function isNonPublicIpAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mappedIpv4 = mappedIpv4Address(normalized);
  if (mappedIpv4) return NON_PUBLIC_NETWORKS.check(mappedIpv4, 'ipv4');
  const family = isIP(normalized);
  return (
    (family === 4 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv4')) ||
    (family === 6 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv6'))
  );
}

function fetchPinnedHttpGetResponse(
  url: URL,
  addresses: PinnedHttpAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (addresses.length === 0) {
      reject(new Error('HTTP endpoint has no validated network address'));
      return;
    }
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address =
        addresses.find((candidate) => candidate.family === options.family) ??
        addresses[0];
      callback(null, address.address, address.family);
    };
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: 'GET',
        headers,
        signal,
        lookup: pinnedLookup,
      },
      (incoming) => {
        try {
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
                  incoming.on('error', (error): void =>
                    controller.error(error),
                  );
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
        } catch (error) {
          incoming.destroy();
          reject(
            error instanceof Error
              ? error
              : new Error('Invalid remote HTTP response'),
          );
        }
      },
    );
    request.on('error', reject);
    request.end();
  });
}

const MAX_REDIRECTS = 5;
const MAX_IMAGE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CACHE_ENTRIES = 512;
const MAX_DISK_CACHE_ENTRIES = 2048;
const MAX_DISK_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_BYTES = 256 * 1024;
const THROTTLED_RETRY_MS = 24 * 60 * 60 * 1000;
const MISS_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const IMAGE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const THROTTLED_MARKER = '#retry';
const HEAD_SCAN_BUDGET_MS = 20;
const MAX_ICON_LINK_TAGS = 64;
const MAX_PAGE_ICON_HREFS = 4;

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const TOUCH_ICON_RELS = new Set([
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
]);
const HEAD_ELEMENTS = new Set([
  'html',
  'head',
  'meta',
  'link',
  'base',
  'script',
  'style',
  'title',
  'noscript',
  'template',
]);
const RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'title',
  'noscript',
  'template',
]);
const ICON_LINK_ATTRIBUTES: ReadonlySet<string> = new Set([
  'rel',
  'href',
  'type',
]);

function isAnsweredMissStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function isThrottleResponse(response: Response): boolean {
  if (response.status === 429 || response.status === 403) return true;
  if (response.status !== 503) return false;
  return (
    response.headers
      .get('content-type')
      ?.toLowerCase()
      .includes('text/html') === true || response.headers.has('cf-mitigated')
  );
}

function isHtmlSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

function asciiLowercase(text: string): string {
  let lower = '';
  let copiedTo = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0x41 && code <= 0x5a) {
      lower += text.slice(copiedTo, index) + String.fromCharCode(code + 32);
      copiedTo = index + 1;
    }
  }
  return lower + text.slice(copiedTo);
}

function endsTagName(lower: string, index: number): boolean {
  if (index >= lower.length) return true;
  const code = lower.charCodeAt(index);
  return isHtmlSpace(code) || code === 0x2f || code === 0x3e;
}

function tagNameEnd(lower: string, from: number): number {
  let index = from;
  while (index < lower.length) {
    const code = lower.charCodeAt(index);
    if (isHtmlSpace(code) || code === 0x2f || code === 0x3e) break;
    index += 1;
  }
  return index;
}

function readStartTag(
  text: string,
  lower: string,
  from: number,
  wanted: ReadonlySet<string> | undefined,
): { end: number; attributes: Map<string, string> } | undefined {
  const attributes = new Map<string, string>();
  let index = from;
  while (index < lower.length) {
    let code = lower.charCodeAt(index);
    if (isHtmlSpace(code) || code === 0x2f) {
      index += 1;
      continue;
    }
    if (code === 0x3e) return { end: index, attributes };
    const nameStart = index;
    index += 1;
    while (index < lower.length) {
      code = lower.charCodeAt(index);
      if (isHtmlSpace(code) || code === 0x2f || code === 0x3e || code === 0x3d)
        break;
      index += 1;
    }
    const name = lower.slice(nameStart, index);
    while (index < lower.length && isHtmlSpace(lower.charCodeAt(index)))
      index += 1;
    let value = '';
    if (lower.charCodeAt(index) === 0x3d) {
      index += 1;
      while (index < lower.length && isHtmlSpace(lower.charCodeAt(index)))
        index += 1;
      const quote = lower[index];
      if (quote === '"' || quote === "'") {
        const close = lower.indexOf(quote, index + 1);
        if (close === -1) return undefined;
        value = text.slice(index + 1, close);
        index = close + 1;
      } else {
        const valueStart = index;
        while (index < lower.length) {
          code = lower.charCodeAt(index);
          if (isHtmlSpace(code) || code === 0x3e) break;
          index += 1;
        }
        value = text.slice(valueStart, index);
      }
    }
    if (wanted?.has(name) === true && !attributes.has(name))
      attributes.set(name, value);
  }
  return undefined;
}

function iconLinkHref(
  attributes: ReadonlyMap<string, string>,
  base: URL,
): { href: string; touch: boolean } | undefined {
  const rels = (attributes.get('rel') ?? '')
    .toLowerCase()
    .split(/[\t\n\f\r ]+/);
  const touch = rels.some((rel) => TOUCH_ICON_RELS.has(rel));
  if (!touch && !rels.includes('icon')) return undefined;
  if ((attributes.get('type') ?? '').trim().toLowerCase() === 'image/svg+xml')
    return undefined;
  const raw = (attributes.get('href') ?? '').trim().split('&amp;').join('&');
  if (raw === '' || raw.slice(0, 5).toLowerCase() === 'data:') return undefined;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.pathname.toLowerCase().endsWith('.svg')) return undefined;
  return { href: url.toString(), touch };
}

function scanHeadIconLinks(html: string, base: URL): string[] {
  const text =
    html.length > MAX_PAGE_BYTES ? html.slice(0, MAX_PAGE_BYTES) : html;
  const lower = asciiLowercase(text);
  const deadline = performance.now() + HEAD_SCAN_BUDGET_MS;
  const touch: string[] = [];
  const other: string[] = [];
  let linkTags = 0;
  let index = 0;
  while (
    index < lower.length &&
    linkTags < MAX_ICON_LINK_TAGS &&
    touch.length < MAX_PAGE_ICON_HREFS &&
    performance.now() <= deadline
  ) {
    const open = lower.indexOf('<', index);
    if (open === -1) break;
    if (lower.startsWith('<!--', open)) {
      if (lower.startsWith('>', open + 4)) {
        index = open + 5;
        continue;
      }
      if (lower.startsWith('->', open + 4)) {
        index = open + 6;
        continue;
      }
      const close = lower.indexOf('-->', open + 4);
      if (close === -1) break;
      index = close + 3;
      continue;
    }
    const next = lower.charCodeAt(open + 1);
    if (next === 0x2f || next === 0x21 || next === 0x3f) {
      if (next === 0x2f) {
        const name = lower.slice(open + 2, tagNameEnd(lower, open + 2));
        if (name === 'head' || name === 'body' || name === 'html') break;
      }
      const close = lower.indexOf('>', open + 2);
      if (close === -1) break;
      index = close + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      index = open + 1;
      continue;
    }
    const nameEnd = tagNameEnd(lower, open + 1);
    const name = lower.slice(open + 1, nameEnd);
    if (!HEAD_ELEMENTS.has(name)) break;
    const isLink = name === 'link';
    const tag = readStartTag(
      text,
      lower,
      nameEnd,
      isLink ? ICON_LINK_ATTRIBUTES : undefined,
    );
    if (!tag) break;
    index = tag.end + 1;
    if (isLink) {
      linkTags += 1;
      const icon = iconLinkHref(tag.attributes, base);
      const list = icon?.touch === true ? touch : other;
      if (
        icon &&
        list.length < MAX_PAGE_ICON_HREFS &&
        !list.includes(icon.href)
      )
        list.push(icon.href);
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const end = `</${name}`;
      let close = lower.indexOf(end, index);
      while (close !== -1 && !endsTagName(lower, close + end.length))
        close = lower.indexOf(end, close + end.length);
      if (close === -1) break;
      index = close;
    }
  }
  return [...touch, ...other].slice(0, MAX_PAGE_ICON_HREFS);
}

function isSiteIconRequest(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

export interface CoreRemoteImageCache {
  resolve(url: string, enhanced?: boolean): Promise<string | null>;
}

export interface CoreRemoteImageCacheOptions {
  readonly diskCacheDir?: string;
}

/**
 * Instance-scoped SSRF-hardened remote image resolver for core-daemon.
 * Enforces public-only IP pinning on every hop, content-type allowlist,
 * 1 MiB image cap, 256 KiB HTML head cap, and bounded LRU + disk cache.
 */
export function createCoreRemoteImageCache(
  options: CoreRemoteImageCacheOptions = {},
): CoreRemoteImageCache {
  const { diskCacheDir } = options;
  const cache = new Map<string, Promise<string | null>>();
  const throttledUrls = new Set<string>();
  const answeredMissUrls = new Set<string>();
  let diskCachePruneRunning = false;
  let diskCachePruneWanted: string | undefined;

  const pruneDiskCache = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const entries: { file: string; size: number; mtimeMs: number }[] = [];
    for (const name of names) {
      if (!name.endsWith('.txt')) continue;
      const file = join(dir, name);
      try {
        const { size, mtimeMs } = await stat(file);
        entries.push({ file, size, mtimeMs });
      } catch {
        // Removed meanwhile.
      }
    }
    let count = entries.length;
    let bytes = entries.reduce((total, entry) => total + entry.size, 0);
    if (count <= MAX_DISK_CACHE_ENTRIES && bytes <= MAX_DISK_CACHE_BYTES)
      return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (count <= MAX_DISK_CACHE_ENTRIES && bytes <= MAX_DISK_CACHE_BYTES)
        break;
      try {
        await rm(entry.file, { force: true });
      } catch {
        continue;
      }
      count -= 1;
      bytes -= entry.size;
    }
  };

  const scheduleDiskCachePrune = (dir: string): void => {
    diskCachePruneWanted = dir;
    if (diskCachePruneRunning) return;
    diskCachePruneRunning = true;
    void (async (): Promise<void> => {
      while (diskCachePruneWanted !== undefined) {
        const next = diskCachePruneWanted;
        diskCachePruneWanted = undefined;
        await pruneDiskCache(next).catch(() => undefined);
      }
      diskCachePruneRunning = false;
    })();
  };

  const diskCachePath = (rawUrl: string): string | undefined => {
    if (diskCacheDir === undefined) return undefined;
    const key = createHash('sha256').update(rawUrl).digest('hex');
    return join(diskCacheDir, `${key}.txt`);
  };

  const readDiskCache = async (
    rawUrl: string,
  ): Promise<{ image: string | null; fresh: boolean } | undefined> => {
    const file = diskCachePath(rawUrl);
    if (file === undefined) return undefined;
    try {
      const text = await readFile(file, 'utf8');
      const { mtimeMs } = await stat(file);
      const age = Date.now() - mtimeMs;
      if (text.startsWith('data:image/'))
        return { image: text, fresh: age < IMAGE_REFRESH_MS };
      const ttl =
        text === THROTTLED_MARKER ? THROTTLED_RETRY_MS : MISS_RETRY_MS;
      return age < ttl ? { image: null, fresh: true } : undefined;
    } catch {
      return undefined;
    }
  };

  const writeDiskCache = async (
    rawUrl: string,
    value: string | null,
    throttled: boolean,
  ): Promise<void> => {
    const file = diskCachePath(rawUrl);
    if (file === undefined || diskCacheDir === undefined) return;
    try {
      await mkdir(diskCacheDir, { recursive: true });
      await writeFile(
        file,
        value ?? (throttled ? THROTTLED_MARKER : ''),
        'utf8',
      );
    } catch {
      return;
    }
    scheduleDiskCachePrune(diskCacheDir);
  };

  const resolvePublicTarget = async (
    rawUrl: string,
  ): Promise<{ url: URL; addresses: PinnedHttpAddress[] } | null> => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return null;
    }
    const resolved = await lookup(url.hostname, { all: true, verbatim: true });
    if (
      resolved.length === 0 ||
      resolved.some(
        ({ address }) => isIP(address) === 0 || isNonPublicIpAddress(address),
      )
    ) {
      return null;
    }
    return {
      url,
      addresses: resolved.map(({ address, family }) => ({
        address,
        family: family === 6 ? 6 : 4,
      })),
    };
  };

  const fetchRemoteImage = async (
    rawUrl: string,
    acceptIcons = false,
  ): Promise<string | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      let nextUrl = rawUrl;
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        const target = await resolvePublicTarget(nextUrl);
        if (!target) return null;
        const response = await fetchPinnedHttpGetResponse(
          target.url,
          target.addresses,
          {
            Accept: acceptIcons
              ? 'image/png,image/jpeg,image/gif,image/webp,image/avif,image/x-icon'
              : 'image/png,image/jpeg,image/gif,image/webp,image/avif',
          },
          controller.signal,
        );
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => undefined);
          if (!location || redirects === MAX_REDIRECTS) {
            answeredMissUrls.add(rawUrl);
            return null;
          }
          try {
            nextUrl = new URL(location, target.url).toString();
          } catch {
            answeredMissUrls.add(rawUrl);
            return null;
          }
          continue;
        }
        if (!response.ok) {
          if (isThrottleResponse(response)) throttledUrls.add(rawUrl);
          else if (isAnsweredMissStatus(response.status))
            answeredMissUrls.add(rawUrl);
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const contentType = response.headers
          .get('content-type')
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase();
        const contentLength = Number(response.headers.get('content-length'));
        if (
          !contentType ||
          !ALLOWED_IMAGE_TYPES.has(contentType) ||
          (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES)
        ) {
          answeredMissUrls.add(rawUrl);
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        if (!response.body) {
          answeredMissUrls.add(rawUrl);
          return null;
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_IMAGE_BYTES) {
            answeredMissUrls.add(rawUrl);
            await reader.cancel().catch(() => undefined);
            return null;
          }
          chunks.push(value);
        }
        if (totalBytes === 0) {
          answeredMissUrls.add(rawUrl);
          return null;
        }
        return `data:${contentType};base64,${Buffer.concat(
          chunks.map((chunk) => Buffer.from(chunk)),
          totalBytes,
        ).toString('base64')}`;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const fetchPageHead = async (
    rawUrl: string,
  ): Promise<{ html: string; url: URL } | null> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      let nextUrl = rawUrl;
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        const target = await resolvePublicTarget(nextUrl);
        if (!target) return null;
        const response = await fetchPinnedHttpGetResponse(
          target.url,
          target.addresses,
          { Accept: 'text/html' },
          controller.signal,
        );
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => undefined);
          if (!location || redirects === MAX_REDIRECTS) {
            answeredMissUrls.add(rawUrl);
            return null;
          }
          try {
            nextUrl = new URL(location, target.url).toString();
          } catch {
            answeredMissUrls.add(rawUrl);
            return null;
          }
          continue;
        }
        if (!response.ok || !response.body) {
          if (isThrottleResponse(response)) throttledUrls.add(rawUrl);
          else if (!response.ok && isAnsweredMissStatus(response.status))
            answeredMissUrls.add(rawUrl);
          await response.body?.cancel().catch(() => undefined);
          return null;
        }
        const contentType = response.headers
          .get('content-type')
          ?.split(';', 1)[0]
          ?.trim()
          .toLowerCase();
        if (
          contentType !== 'text/html' &&
          contentType !== 'application/xhtml+xml'
        ) {
          answeredMissUrls.add(rawUrl);
          await response.body.cancel().catch(() => undefined);
          return null;
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (total < MAX_PAGE_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          chunks.push(value);
        }
        await reader.cancel().catch(() => undefined);
        return {
          html: Buffer.concat(
            chunks.map((chunk) => Buffer.from(chunk)),
          ).toString('utf8'),
          url: target.url,
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  const fetchSiteIcon = async (rawUrl: string): Promise<string | null> => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }
    const origin = url.origin;
    const page = `${origin}/`;
    const tried: string[] = [];
    const attempt = async (candidate: string): Promise<string | null> => {
      tried.push(candidate);
      return fetchRemoteImage(candidate, true);
    };
    let pageAnswered = false;
    const result = await (async (): Promise<string | null> => {
      for (const candidate of [`${origin}/apple-touch-icon.png`, rawUrl]) {
        const image = await attempt(candidate);
        if (image) return image;
      }
      tried.push(page);
      const fetched = await fetchPageHead(page);
      if (!fetched) return null;
      pageAnswered = true;
      for (const href of scanHeadIconLinks(fetched.html, fetched.url)) {
        if (tried.includes(href)) continue;
        const image = await attempt(href);
        if (image) return image;
      }
      return null;
    })();
    const everyTryAnswered = tried.every(
      (candidate) =>
        answeredMissUrls.has(candidate) || (candidate === page && pageAnswered),
    );
    for (const candidate of tried) answeredMissUrls.delete(candidate);
    if (result === null && everyTryAnswered) answeredMissUrls.add(rawUrl);
    if (
      result === null &&
      tried.some((candidate) => throttledUrls.has(candidate))
    )
      throttledUrls.add(rawUrl);
    for (const candidate of tried)
      if (candidate !== rawUrl) throttledUrls.delete(candidate);
    return result;
  };

  const resolveUncached = async (
    rawUrl: string,
    enhanced: boolean,
  ): Promise<string | null> => {
    if (!enhanced) {
      const image = await fetchRemoteImage(rawUrl);
      throttledUrls.delete(rawUrl);
      answeredMissUrls.delete(rawUrl);
      return image;
    }
    const stored = await readDiskCache(rawUrl);
    if (stored?.fresh === true) return stored.image;
    const image = isSiteIconRequest(rawUrl)
      ? await fetchSiteIcon(rawUrl)
      : await fetchRemoteImage(rawUrl, true);
    const throttled = throttledUrls.delete(rawUrl);
    const answered = answeredMissUrls.delete(rawUrl);
    if (image === null && !throttled && !answered && stored?.image)
      return stored.image;
    if (image !== null || throttled || answered)
      await writeDiskCache(rawUrl, image, throttled);
    return image;
  };

  return {
    resolve(rawUrl: string, enhanced = false): Promise<string | null> {
      if (!rawUrl) return Promise.resolve(null);
      const key = `${enhanced ? 'e' : 'p'}:${rawUrl}`;
      const existing = cache.get(key);
      if (existing) {
        cache.delete(key);
        cache.set(key, existing);
        return existing;
      }
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const leastRecentlyUsed = cache.keys().next().value;
        if (leastRecentlyUsed !== undefined) cache.delete(leastRecentlyUsed);
      }
      const pending = resolveUncached(rawUrl, enhanced);
      cache.set(key, pending);
      if (enhanced)
        void pending.then((image) => {
          if (image === null && cache.get(key) === pending) cache.delete(key);
        });
      return pending;
    },
  };
}
