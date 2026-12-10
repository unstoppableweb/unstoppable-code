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
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
  fetchPinnedHttpGetResponse,
  type PinnedHttpAddress,
} from './pinned-http-fetch';
import { isNonPublicIpAddress } from './network-address';

const MAX_REDIRECTS = 5;
const MAX_IMAGE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Distinct image URLs held before the least recently used one is dropped.
 *
 * Sized for the working set, not arbitrarily: this cache was written for the
 * curated MCP catalog's few dozen logos, but plugin entries now resolve a
 * publisher avatar PER PLUGIN, which is ~181 distinct owners across a real
 * marketplace catalog. At the old 128 the set no longer fit, so simply
 * browsing evicted and refetched in a loop. Entries are base64 rasters of a
 * couple of KB, so 512 costs on the order of a megabyte and leaves headroom
 * for the catalog to grow.
 */
export const MAX_CACHE_ENTRIES = 512;
const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const cache = new Map<string, Promise<string | null>>();

/** Largest page read while looking for a site's icon links. */
const MAX_PAGE_BYTES = 256 * 1024;
/**
 * How long a miss is left alone before trying again: a day for a throttle,
 * a bot check or a refusal (429, 403, a challenge page), which may clear;
 * a week for a plain miss (no icon, a 404, not an image).
 */
const THROTTLED_RETRY_MS = 24 * 60 * 60 * 1000;
const MISS_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a stored image is used before it is fetched again. */
const IMAGE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** What a throttled miss writes to the disk cache. */
const THROTTLED_MARKER = '#retry';

/**
 * Set when the last fetch of a URL met a throttle or a bot check, so its
 * miss is kept only for a day. Read and cleared by `resolveUncached`.
 */
const throttledUrls = new Set<string>();

/**
 * Set when a server answered that a URL has no usable image (404, 410, not
 * an image, empty, too large, a page with no icon links). Only these misses
 * persist; no answer at all (DNS, timeout, a refused connection) or a server
 * error is tried again next launch. Read and cleared by `resolveUncached`.
 */
const answeredMissUrls = new Set<string>();

/** A status that means "nothing here" rather than "try again". */
function isAnsweredMissStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** A response that says "not now" rather than "nothing here". */
function isThrottleResponse(response: Response): boolean {
  if (response.status === 429 || response.status === 403) return true;
  if (response.status !== 503) return false;
  // A challenge page answers with HTML (Cloudflare and similar).
  return (
    response.headers
      .get('content-type')
      ?.toLowerCase()
      .includes('text/html') === true || response.headers.has('cf-mitigated')
  );
}

/**
 * Where resolved logos persist across launches. Set once by main at startup;
 * unset (tests, other hosts), the cache is memory-only.
 */
let diskCacheDir: string | undefined;

/**
 * Limits on the disk cache. Any caller can ask for a URL, so the number of
 * distinct entries is not bounded by the catalog: past either limit the
 * oldest-written entries are removed. Logos are a few KB, so the entry limit
 * is reached first in practice; the byte limit covers 1 MB images.
 */
export const MAX_DISK_CACHE_ENTRIES = 2048;
export const MAX_DISK_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Pruning runs off the response path, one scan at a time: the writes that
 * land during a scan share one follow-up scan, and two scans never evict
 * from the same listing.
 */
let diskCachePruneRunning = false;
let diskCachePruneWanted: string | undefined;

function scheduleDiskCachePrune(dir: string): void {
  diskCachePruneWanted = dir;
  if (diskCachePruneRunning) return;
  diskCachePruneRunning = true;
  void (async (): Promise<void> => {
    while (diskCachePruneWanted !== undefined) {
      const next = diskCachePruneWanted;
      diskCachePruneWanted = undefined;
      // A failed prune only leaves the cache larger until the next write.
      await pruneDiskCache(next).catch(() => undefined);
    }
    diskCachePruneRunning = false;
  })();
}

/**
 * Sets the disk cache directory and prunes it in the background, so a cache
 * left over the limits by an earlier unbounded version shrinks without
 * waiting for the next successful write.
 */
export function configureRemoteImageDiskCache(dir: string): void {
  diskCacheDir = dir;
  scheduleDiskCachePrune(dir);
}

async function pruneDiskCache(dir: string): Promise<void> {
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
  if (count <= MAX_DISK_CACHE_ENTRIES && bytes <= MAX_DISK_CACHE_BYTES) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of entries) {
    if (count <= MAX_DISK_CACHE_ENTRIES && bytes <= MAX_DISK_CACHE_BYTES) break;
    try {
      await rm(entry.file, { force: true });
    } catch {
      continue;
    }
    count -= 1;
    bytes -= entry.size;
  }
}

function diskCachePath(rawUrl: string): string | undefined {
  if (diskCacheDir === undefined) return undefined;
  const key = createHash('sha256').update(rawUrl).digest('hex');
  return join(diskCacheDir, `${key}.txt`);
}

/**
 * A disk hit: a stored image (`fresh` while inside its refresh window), a
 * recent miss (`image: null`), or `undefined` when nothing usable is
 * stored. Any read failure is a miss of the disk only.
 */
async function readDiskCache(
  rawUrl: string,
): Promise<{ image: string | null; fresh: boolean } | undefined> {
  const file = diskCachePath(rawUrl);
  if (file === undefined) return undefined;
  try {
    const text = await readFile(file, 'utf8');
    const { mtimeMs } = await stat(file);
    const age = Date.now() - mtimeMs;
    if (text.startsWith('data:image/'))
      return { image: text, fresh: age < IMAGE_REFRESH_MS };
    const ttl = text === THROTTLED_MARKER ? THROTTLED_RETRY_MS : MISS_RETRY_MS;
    return age < ttl ? { image: null, fresh: true } : undefined;
  } catch {
    return undefined;
  }
}

async function writeDiskCache(
  rawUrl: string,
  value: string | null,
  throttled: boolean,
): Promise<void> {
  const file = diskCachePath(rawUrl);
  if (file === undefined || diskCacheDir === undefined) return;
  try {
    await mkdir(diskCacheDir, { recursive: true });
    await writeFile(file, value ?? (throttled ? THROTTLED_MARKER : ''), 'utf8');
  } catch {
    // A logo that cannot be cached is still shown this session.
    return;
  }
  // The image is returned at once; the prune catches up behind it.
  scheduleDiskCachePrune(diskCacheDir);
}

async function resolvePublicTarget(
  rawUrl: string,
): Promise<{ url: URL; addresses: PinnedHttpAddress[] } | null> {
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
}

async function fetchRemoteImage(
  rawUrl: string,
  /** New Customize also accepts .ico, for site icons. */
  acceptIcons = false,
): Promise<string | null> {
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
}

/**
 * Reads a public page's start as text, for its icon links, following a
 * bounded chain of redirects (each hop validated and pinned like an image
 * fetch). Returns the page and its final URL, which icon links resolve
 * against.
 */
async function fetchPageHead(
  rawUrl: string,
): Promise<{ html: string; url: URL } | null> {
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
      // Only an HTML page is read; anything else answered that it has no
      // icon links.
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
        html: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
          'utf8',
        ),
        url: target.url,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** How long one page head scan runs before it keeps what it found. */
const HEAD_SCAN_BUDGET_MS = 20;
/** `<link>` tags read from one page head. */
const MAX_ICON_LINK_TAGS = 64;
/** Icon hrefs a page head contributes; the caller tries them in order. */
const MAX_PAGE_ICON_HREFS = 4;
const TOUCH_ICON_RELS = new Set([
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
]);
/**
 * The elements a page head holds. Any other start tag means the body has
 * begun, whether or not the page wrote `<body>`, so the scan ends there.
 */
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
/**
 * Head elements whose content is text up to their own end tag. A `<link>`
 * inside one is not a link.
 */
const RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'title',
  'noscript',
  'template',
]);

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

/**
 * Lowercases A-Z only, so every offset matches the original text. A plain
 * loop: no regular expression runs over the page.
 */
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

/** Whether a tag name ends at `index`: a space, `/`, `>` or the text's end. */
function endsTagName(lower: string, index: number): boolean {
  if (index >= lower.length) return true;
  const code = lower.charCodeAt(index);
  return isHtmlSpace(code) || code === 0x2f || code === 0x3e;
}

/** The end of the tag name that starts at `from`. */
function tagNameEnd(lower: string, from: number): number {
  let index = from;
  while (index < lower.length) {
    const code = lower.charCodeAt(index);
    if (isHtmlSpace(code) || code === 0x2f || code === 0x3e) break;
    index += 1;
  }
  return index;
}

/**
 * Reads a start tag's attributes from `from` (just past its name) to its
 * `>`, in one forward pass; quoted values may hold `>`. Keeps the first value
 * of each attribute named in `wanted`, taken from the original text. Returns
 * undefined when the tag never closes.
 */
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
    // A leading `=` belongs to the name, so every step consumes a character.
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

const ICON_LINK_ATTRIBUTES: ReadonlySet<string> = new Set([
  'rel',
  'href',
  'type',
]);

/** A `<link>` tag's raster icon href, resolved, or undefined. */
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
  // `data:` icons (`href="data:,"` declares none) are never fetched or kept.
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

/**
 * The raster icon hrefs a page's head declares, apple-touch-icon first.
 *
 * The page is untrusted, so this is the only code that reads it (CAN-9832):
 * one forward pass over at most `MAX_PAGE_BYTES` characters, with no regular
 * expression over the page, so its cost is linear whatever the input. It
 * stops at the end of the head, at the first tag, comment or quoted value
 * that never closes, after `MAX_ICON_LINK_TAGS` links, and when
 * `HEAD_SCAN_BUDGET_MS` has passed (checked between tags), keeping what it
 * found.
 */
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
      // `<!-->` and `<!--->` are complete, empty comments.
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
      // An end tag, a doctype or a processing instruction.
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
      // A `<` in text.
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
      // Each list holds at most four hrefs, so the repeat check is cheap.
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
      // Only `</name` followed by a space, `/` or `>` closes it; each search
      // starts past the last, so the skip stays linear.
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

/**
 * A site's icon (Sergii's Customize QA, logo step 4): a request for a site's
 * `/favicon.ico` tries its apple-touch-icon first, then the favicon, then
 * the raster icons its home page's head declares (`scanHeadIconLinks`).
 * Every fetch goes through the same public-address and size checks; any
 * failure is quiet.
 */
async function fetchSiteIcon(rawUrl: string): Promise<string | null> {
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
  // The whole miss is an answered one only when every try was answered;
  // a home page that loaded is an answer, whatever icons it declares.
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
      // The page may declare an icon this lookup already tried.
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
  // Each try's own marker goes, the requested URL's included (its favicon
  // try may have set it); only a miss every try answered persists.
  for (const candidate of tried) answeredMissUrls.delete(candidate);
  if (result === null && everyTryAnswered) answeredMissUrls.add(rawUrl);
  // A throttle on any try (DeepWiki answers 429) makes the whole miss a
  // retry-later one.
  if (
    result === null &&
    tried.some((candidate) => throttledUrls.has(candidate))
  )
    throttledUrls.add(rawUrl);
  for (const candidate of tried)
    if (candidate !== rawUrl) throttledUrls.delete(candidate);
  return result;
}

function isSiteIconRequest(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname === '/favicon.ico';
  } catch {
    return false;
  }
}

/**
 * Customize's resolution: a disk cache across launches and site icons.
 * Without it, a logo resolves with one fetch, kept in memory for the session.
 */
async function resolveUncached(
  rawUrl: string,
  enhanced: boolean,
): Promise<string | null> {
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
  // An expired image is refetched; when the refetch gets no answer the
  // stored image keeps showing (and is tried again next time).
  if (image === null && !throttled && !answered && stored?.image)
    return stored.image;
  // An image, a throttle or a server's "nothing here" persists; no answer
  // (offline, a timeout, a server error) is tried again next launch.
  if (image !== null || throttled || answered)
    await writeDiskCache(rawUrl, image, throttled);
  return image;
}

/** Resolve and cache an untrusted remote image as a renderer-safe data URL. */
export function resolveRemoteImageDataUrl(
  rawUrl: unknown,
  /** The caller asked for Customize's resolution (disk cache, site icons). */
  requestedEnhanced = false,
): Promise<string | null> {
  if (typeof rawUrl !== 'string' || !rawUrl) return Promise.resolve(null);
  return resolveCached(rawUrl, requestedEnhanced);
}

function resolveCached(
  rawUrl: string,
  enhanced: boolean,
): Promise<string | null> {
  // Each mode keeps its own entries, so a plain request never serves a
  // result only Customize's resolution found.
  const key = `${enhanced ? 'e' : 'p'}:${rawUrl}`;
  const existing = cache.get(key);
  if (existing) {
    // Re-insert to mark this key most recently used. A Map iterates in
    // insertion order, so without the delete the eviction below is FIFO: a
    // logo visible on every frame would be dropped purely for having been
    // requested early, then refetched, then dropped again.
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
  // Customize's resolution keeps no miss in memory: the next request reads the disk
  // entry, whose retry deadline then applies within a long session too.
  if (enhanced)
    void pending.then((image) => {
      if (image === null && cache.get(key) === pending) cache.delete(key);
    });
  return pending;
}
