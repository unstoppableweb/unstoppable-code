import { randomBytes } from 'node:crypto';
import type { VisualImageMediaType } from './visual-preview-types';

export const VISUAL_IMAGE_SCHEME = 'canopy-visual-image';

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
  readonly pageUrl: string;
  readonly close: () => void;
}

export class VisualImageScheme {
  private readonly open = new Map<string, OpenImage>();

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

  allows(url: string, contentsId: number | undefined): boolean {
    const target = this.resolve(url);
    return target !== null && target.image.contentsId === contentsId;
  }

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
