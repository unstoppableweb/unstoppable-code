import type { CapabilityBundleFileTreeEntry } from '@canopy/protocol';
import { isSafePipelinePackagePath } from '@canopy/protocol/pipelines';

export const LISTING_README_MAX_BYTES = 64 * 1024;
export const PLUGIN_LOGO_MAX_BYTES = 512 * 1024;

export interface MarketplaceListingMetadata {
  tryNowPrompt?: string | null;
  homepage: string | null;
  logoUrl: string | null;
  logoPath: string | null;
  authorName: string | null;
  readme: string | null;
  readmeTruncated: boolean;
}

export const EMPTY_LISTING_METADATA: MarketplaceListingMetadata = {
  tryNowPrompt: null,
  homepage: null,
  logoUrl: null,
  logoPath: null,
  authorName: null,
  readme: null,
  readmeTruncated: false,
};

export function boundedDisplayText(
  value: unknown,
  limit: number,
): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || /[\u0000-\u001f\u007f]/u.test(text)) return null;
  return Array.from(text).slice(0, limit).join('');
}

/** Listing URLs are display-only. No caller fetches manifest URLs. */
export function publicHttpsUrl(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    /[\s\\${}]/u.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.href.length > 2048
    )
      return null;
    if (
      [...url.searchParams.keys()].some((key) =>
        /(?:token|secret|password|api.?key|auth|signature|credential|session)/iu.test(
          key,
        ),
      ) ||
      /(?:token|secret|password|api.?key|auth|signature|credential|session)=/iu.test(
        url.hash,
      )
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function boundedUtf8Text(
  bytes: Uint8Array,
  limit: number,
): { text: string; truncated: boolean } | null {
  try {
    // Validate the entire input, including bytes beyond the display cap.
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let end = Math.min(bytes.byteLength, limit);
    while (end < bytes.byteLength && end > 0 && (bytes[end] & 0xc0) === 0x80)
      end -= 1;
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(0, end),
      ),
      truncated: end < bytes.byteLength,
    };
  } catch {
    return null;
  }
}

export function safeComponentPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    isSafePipelinePackagePath(value) &&
    !/[\u0000-\u001f\u007f%?#]/u.test(value)
  );
}

export function logoContentType(path: string): string | null {
  if (!safeComponentPath(path) || !path.startsWith('assets/')) return null;
  switch (path.split('.').pop()?.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    default:
      return null;
  }
}

/** SVG is deliberately limited to static geometry, with no active/resource tags. */
function safeSvg(content: Uint8Array): boolean {
  const decoded = boundedUtf8Text(content, PLUGIN_LOGO_MAX_BYTES);
  if (!decoded || decoded.truncated) return false;
  const source = decoded.text.trim();
  if (!/^<svg(?:\s|>)/u.test(source) || !/<\/svg>$/u.test(source)) return false;
  if (/<!|<\?|&|\\|\b(?:href|src|style|on[a-z]+)\s*=|url\s*\(/iu.test(source))
    return false;
  const allowed = new Set([
    'svg',
    'g',
    'path',
    'circle',
    'ellipse',
    'rect',
    'line',
    'polyline',
    'polygon',
    'defs',
    'linearGradient',
    'radialGradient',
    'stop',
    'clipPath',
    'mask',
    'title',
    'desc',
  ]);
  for (const tag of source.matchAll(/<\/?([\w:-]+)/gu)) {
    if (!allowed.has(tag[1])) return false;
  }
  return true;
}

export function validLogoBytes(path: string, bytes: Uint8Array): boolean {
  if (!bytes.byteLength || bytes.byteLength > PLUGIN_LOGO_MAX_BYTES)
    return false;
  const buffer = Buffer.from(bytes);
  switch (logoContentType(path)) {
    case 'image/png':
      return (
        buffer.length >= 24 &&
        buffer
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        buffer.toString('ascii', 12, 16) === 'IHDR'
      );
    case 'image/jpeg':
      return (
        buffer.length >= 4 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff &&
        buffer[buffer.length - 2] === 0xff &&
        buffer[buffer.length - 1] === 0xd9
      );
    case 'image/gif':
      return (
        buffer.length >= 13 &&
        ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))
      );
    case 'image/webp':
      return (
        buffer.length >= 20 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
      );
    case 'image/svg+xml':
      return safeSvg(bytes);
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

export function extractListingMetadata(
  manifest: Readonly<Record<string, unknown>>,
  files: ReadonlyMap<string, Buffer>,
  trees: readonly CapabilityBundleFileTreeEntry[],
): MarketplaceListingMetadata {
  const ui = record(manifest.interface);
  const author = record(manifest.author);
  const rawLogo = typeof ui.logo === 'string' ? ui.logo : manifest.logo;
  const path = typeof rawLogo === 'string' ? rawLogo.replace(/^\.\//u, '') : '';
  const logo = files.get(path);
  const readme = files.get('README.md');
  const decoded = readme
    ? boundedUtf8Text(readme, LISTING_README_MAX_BYTES)
    : null;
  const prompt =
    typeof manifest.tryNowPrompt === 'string'
      ? manifest.tryNowPrompt.trim()
      : null;
  return {
    tryNowPrompt: prompt && prompt.length <= 2000 ? prompt : null,
    homepage:
      [manifest.homepage, ui.websiteURL, ui.websiteUrl, ui.homepage]
        .map(publicHttpsUrl)
        .find(Boolean) ?? null,
    logoUrl:
      [ui.logoUrl, manifest.logoUrl, rawLogo]
        .map(publicHttpsUrl)
        .find(Boolean) ?? null,
    logoPath:
      logo &&
      trees.some(
        (entry) => entry.path === path && entry.size === logo.byteLength,
      ) &&
      validLogoBytes(path, logo)
        ? path
        : null,
    authorName:
      boundedDisplayText(ui.developerName, 128) ??
      boundedDisplayText(author.name, 128),
    readme: decoded?.text.trim() ? decoded.text : null,
    readmeTruncated: !!decoded?.text.trim() && decoded.truncated,
  };
}
