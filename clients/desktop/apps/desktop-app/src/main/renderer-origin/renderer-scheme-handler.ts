import { realpath as realpathCallback } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  RENDERER_SCHEME,
  RENDERER_SCHEME_HOST,
} from '@canopy/desktop-shared/lib/renderer-scheme';

export const RENDERER_STORAGE_BRIDGE_PAGE = 'storage-bridge.html';

const STORAGE_BRIDGE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>';

export interface RendererSchemeRequest {
  url: string;
  method: string;
}

export interface RendererSchemeHandlerOptions {
  rootDir: string;
  onError?: (error: unknown) => void;
}

const realpath = promisify(realpathCallback);

const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': HTML_CONTENT_TYPE,
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

export function rendererSchemeContentType(path: string): string {
  return (
    CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
  );
}

const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._~@+-]*$/;
const MAX_SEGMENTS = 16;

function notFound(): Response {
  return new Response(null, {
    status: 404,
    headers: { 'X-Content-Type-Options': 'nosniff' },
  });
}

function rawPath(url: string): string | null {
  const prefix = `${RENDERER_SCHEME}://${RENDERER_SCHEME_HOST}`;
  if (!url.toLowerCase().startsWith(prefix)) return null;
  const rest = url.slice(prefix.length);
  if (rest !== '' && !rest.startsWith('/')) return null;
  const end = rest.search(/[?#]/);
  return end === -1 ? rest : rest.slice(0, end);
}

export function rendererSchemeRequestSegments(url: string): string[] | null {
  const raw = rawPath(url);
  if (raw === null) return null;
  if (raw.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== `${RENDERER_SCHEME}:` ||
    parsed.hostname !== RENDERER_SCHEME_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }
  if (parsed.pathname !== raw) return null;
  const encodedSegments = raw.split('/').slice(1);
  if (encodedSegments.length === 0 || encodedSegments.length > MAX_SEGMENTS) {
    return null;
  }
  const segments: string[] = [];
  for (const encoded of encodedSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      return null;
    }
    if (!SAFE_SEGMENT.test(decoded)) return null;
    segments.push(decoded);
  }
  return segments;
}

function isInside(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot !== '' &&
    !fromRoot.startsWith(`..${sep}`) &&
    fromRoot !== '..' &&
    !isAbsolute(fromRoot)
  );
}

export function createRendererSchemeHandler(
  options: RendererSchemeHandlerOptions,
): (request: RendererSchemeRequest) => Promise<Response> {
  let realRoot: Promise<string | null> | null = null;
  const resolveRoot = (): Promise<string | null> => {
    realRoot ??= realpath(options.rootDir).catch(() => {
      realRoot = null;
      return null;
    });
    return realRoot;
  };

  return async (request) => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: { Allow: 'GET, HEAD' },
      });
    }
    const segments = rendererSchemeRequestSegments(request.url);
    if (segments === null) return notFound();

    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    };
    if (segments.length === 1 && segments[0] === RENDERER_STORAGE_BRIDGE_PAGE) {
      return new Response(method === 'HEAD' ? null : STORAGE_BRIDGE_HTML, {
        status: 200,
        headers: { ...headers, 'Content-Type': HTML_CONTENT_TYPE },
      });
    }

    const root = await resolveRoot();
    if (root === null) return notFound();
    const candidate = join(root, ...segments);
    if (!isInside(root, candidate)) return notFound();

    let target: string;
    try {
      target = await realpath(candidate);
      if (!isInside(root, target)) return notFound();
      if (!(await stat(target)).isFile()) return notFound();
    } catch {
      return notFound();
    }

    let body: Uint8Array<ArrayBuffer>;
    try {
      body = await readFile(target);
    } catch (error) {
      options.onError?.(error);
      return new Response(null, { status: 500, headers });
    }
    return new Response(method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        ...headers,
        'Content-Type': rendererSchemeContentType(target),
        'Content-Length': String(body.byteLength),
      },
    });
  };
}
