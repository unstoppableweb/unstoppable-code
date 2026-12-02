import { randomBytes } from 'node:crypto';
import type { VisualImageMediaType } from './visual-preview-types';

/**
 * The scheme that hands an image to the render that scales it (CAN-8322),
 * so main never builds a document or data URL from its bytes and never
 * decodes them. Only the visual preview session handles it, and its policy
 * lets a request through only from the one render each image was opened
 * for, to that image's two URLs:
 *
 * - `canopy-visual-image://<token>/`, an inert page holding one `<img>`
 *   (`default-src 'none'; img-src 'self'`, so it loads nothing else and runs
 *   no script of its own), and
 * - `canopy-visual-image://<token>/image`, the bytes as they are, with
 *   their declared type and `nosniff`.
 *
 * The token is 128 random bits, live only while that render runs.
 */
export const VISUAL_IMAGE_SCHEME = 'canopy-visual-image';

/**
 * `standard` only: each token is its own origin, so the page and its image
 * share one and the render's canvas may read the image it draws. Not
 * granted: `secure`, `supportFetchAPI`, `corsEnabled`, `bypassCSP`,
 * `allowServiceWorkers`, `stream` and `codeCache`.
 */
export const VISUAL_IMAGE_SCHEME_PRIVILEGES = {
  scheme: VISUAL_IMAGE_SCHEME,
  privileges: { standard: true },
} as const;

const PAGE =
  '<!doctype html><meta charset="utf-8"><title>Image</title><img alt="" src="/image">';
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; img-src 'self'",
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

interface OpenImage {
  readonly contentsId: number;
  readonly mediaType: VisualImageMediaType;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface OpenedVisualImage {
  /** The page to load in the render. */
  readonly pageUrl: string;
  /** Stops serving the image; safe to call more than once. */
  readonly close: () => void;
}

export class VisualImageScheme {
  private readonly open = new Map<string, OpenImage>();

  /** Serves `image` to the web contents `contentsId` alone until closed. */
  serve(
    contentsId: number,
    image: {
      mediaType: VisualImageMediaType;
      bytes: Uint8Array<ArrayBuffer>;
    },
  ): OpenedVisualImage {
    const token = randomBytes(16).toString('hex');
    this.open.set(token, {
      contentsId,
      mediaType: image.mediaType,
      bytes: image.bytes,
    });
    return {
      pageUrl: `${VISUAL_IMAGE_SCHEME}://${token}/`,
      close: (): void => {
        this.open.delete(token);
      },
    };
  }

  /** Whether `url` is an open image's page or bytes, requested by its render. */
  allows(url: string, contentsId: number | undefined): boolean {
    const target = this.resolve(url);
    return target !== null && target.image.contentsId === contentsId;
  }

  /** The session's handler; anything but an open image's URLs is a 404. */
  handle(request: Request): Response {
    const target = this.resolve(request.url);
    if (target === null || request.method !== 'GET')
      return new Response(null, { status: 404 });
    if (target.part === 'page')
      return new Response(PAGE, { headers: PAGE_HEADERS });
    return new Response(target.image.bytes, {
      headers: {
        'content-type': target.image.mediaType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  private resolve(
    url: string,
  ): { image: OpenImage; part: 'page' | 'image' } | null {
    const prefix = `${VISUAL_IMAGE_SCHEME}://`;
    if (!url.startsWith(prefix)) return null;
    const rest = url.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    const image = this.open.get(rest.slice(0, slash));
    if (image === undefined) return null;
    const path = rest.slice(slash);
    if (path === '/') return { image, part: 'page' };
    if (path === '/image') return { image, part: 'image' };
    return null;
  }
}
