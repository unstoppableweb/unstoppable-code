import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeImage } from 'electron';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  WORKER_VISUAL_GRANTS,
  WORKER_VISUAL_LIMITS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  type SharedArtifactPosterMediaType,
} from '@canopy/protocol/shared-artifacts';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { VisualFirstScreenRequest } from '../browser/visual-preview-types';
import type { PreparedSharedArtifact } from './prepare';

// mdast's own types, through the parser desktop-app declares.
type MdastRoot = ReturnType<typeof fromMarkdown>;
type MdastNodes = MdastRoot | MdastRoot['children'][number];

/**
 * Artifact posters (CAN-8231, docs/shared-artifacts.md): a still image of an
 * artifact, captured in main at publish time from the bytes being published,
 * for gallery tiles. HTML, a site's entry page and Markdown render off-screen
 * through `worker.visual.render` (the visual preview service's window on
 * desktop), under the viewer's sandbox rules (the agent visual frame's CSP
 * and the preview session's network policy, so nothing is fetched), and the
 * first screen is captured. Images are scaled
 * down; a PDF's first page comes from the system thumbnailer.
 *
 * Capture never fails a publish: every failure, timeout or busy renderer
 * answers null and the artifact keeps its kind's placeholder.
 */

export interface SharedArtifactPosterCapture {
  readonly mediaType: SharedArtifactPosterMediaType;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export type CaptureSharedArtifactPoster = (
  prepared: PreparedSharedArtifact,
) => Promise<SharedArtifactPosterCapture | null>;

/** The CSS viewport a page's first screen is rendered at (16:10). */
export const SHARED_ARTIFACT_POSTER_VIEWPORT = {
  width: 1280,
  height: 800,
} as const;
/** Encoded sizes for a screen, tried largest first under the byte cap. */
const SCREEN_SIZES = [
  { width: 640, height: 400 },
  { width: 480, height: 300 },
  { width: 320, height: 200 },
] as const;
/** An image or PDF page keeps its aspect within these. */
const STILL_SIZES = [
  { width: 640, height: 640 },
  { width: 480, height: 480 },
  { width: 320, height: 320 },
] as const;
/** The whole capture, including a wait for a free preview slot. */
export const SHARED_ARTIFACT_POSTER_DEADLINE_MS = 5_000;
/**
 * Markdown past this is not parsed for the poster: the first screen never
 * needs it, and parsing runs on main's thread.
 */
const MAX_MARKDOWN_POSTER_CHARS = 32 * 1024;

export interface SharedArtifactPosterDeps {
  readonly firstScreen: (
    request: VisualFirstScreenRequest,
  ) => Promise<{ readonly png: Uint8Array | null }>;
  /** PNG or JPEG bytes scaled within `sizes`, or null for another format. */
  readonly encodeRaster: (
    bytes: Buffer,
    sizes: VisualFirstScreenRequest['sizes'],
    maxBytes: number,
  ) => Promise<Uint8Array | null>;
  /** A PDF file's first page within `sizes`, or null where unsupported. */
  readonly pdfThumbnail: (
    path: string,
    sizes: VisualFirstScreenRequest['sizes'],
    maxBytes: number,
  ) => Promise<Uint8Array | null>;
}

/**
 * Poster capture acts as its own principal with only the render grant, so
 * it reaches `worker.visual.render` and nothing else.
 */
const POSTER_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-shared-artifact-posters',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_VISUAL_GRANTS.render],
};

const DEFAULT_DEPS: SharedArtifactPosterDeps = {
  // The page renders through the worker's render operation (the visual
  // preview service's sandboxed window on desktop); the runtime loads only
  // when a poster is captured.
  firstScreen: async (request) => {
    const { getActiveDesktopRuntime } =
      await import('../canopy-runtime/desktop-runtime');
    const result = await getActiveDesktopRuntime().query(
      'worker.visual.render',
      {
        scope: {},
        mode: 'firstScreen',
        prepared: { html: request.html },
        appearance: request.appearance,
        viewport: request.viewport,
        sizes: request.sizes.map((size) => ({ ...size })),
        maxBytes: request.maxBytes,
        deadlineMs: request.deadlineMs,
      },
      { caller: POSTER_CALLER },
    );
    if (
      result.mode !== 'firstScreen' ||
      result.status !== 'ok' ||
      result.png === null
    )
      return { png: null };
    return { png: new Uint8Array(Buffer.from(result.png.base64, 'base64')) };
  },
  encodeRaster: async (bytes, sizes, maxBytes) => {
    const { encodePngWithin } =
      await import('../browser/visual-preview-service');
    const image = nativeImage.createFromBuffer(bytes);
    return image.isEmpty() ? null : encodePngWithin(image, sizes, maxBytes);
  },
  pdfThumbnail: async (path, sizes, maxBytes) => {
    const { encodePngWithin } =
      await import('../browser/visual-preview-service');
    const largest = sizes[0];
    if (largest === undefined) return null;
    // macOS and Windows only; elsewhere it rejects and the tile keeps its
    // placeholder.
    const image = await nativeImage.createThumbnailFromPath(path, largest);
    return image.isEmpty() ? null : encodePngWithin(image, sizes, maxBytes);
  },
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Markdown as inert HTML for its poster: every node's text is escaped, raw
 * HTML shows as text, links are plain text and images are their alt text,
 * so nothing loads and nothing runs.
 *
 * Deliberately approximate: this is not the viewer's Markdown renderer and
 * doesn't try to match it. It covers the nodes a first screen usually shows
 * with a fixed light style, and any other node falls back to its children's
 * text. A tile only needs to look like the document at a glance; matching
 * the viewer exactly would mean running its renderer, and its raw HTML,
 * here (CAN-8238).
 */
export function markdownPosterDocument(markdown: string): string {
  const source =
    markdown.length > MAX_MARKDOWN_POSTER_CHARS
      ? markdown.slice(
          0,
          Math.max(
            markdown.lastIndexOf('\n', MAX_MARKDOWN_POSTER_CHARS),
            MAX_MARKDOWN_POSTER_CHARS / 2,
          ),
        )
      : markdown;
  const tree: MdastRoot = fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const body = renderMarkdownNodes(tree.children);
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:40px 56px;font:16px/1.6 system-ui,-apple-system,sans-serif;color:#1f2328;background:#fff}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.2em 0 .5em}h1{font-size:2em}h2{font-size:1.5em}h3{font-size:1.25em}
p,ul,ol,blockquote,pre,table{margin:0 0 1em}code{font:.9em ui-monospace,monospace;background:#f2f3f5;padding:.1em .3em;border-radius:4px}
pre{background:#f2f3f5;padding:12px 16px;border-radius:6px;overflow:hidden}pre code{background:none;padding:0}
blockquote{border-left:4px solid #d0d7de;padding-left:1em;color:#57606a}table{border-collapse:collapse}th,td{border:1px solid #d0d7de;padding:4px 10px}
hr{border:0;border-top:1px solid #d0d7de;margin:1.5em 0}a{color:#0969da}
</style><body>${body}</body>`;
}

function renderMarkdownNodes(nodes: readonly MdastNodes[]): string {
  return nodes.map(renderMarkdownNode).join('');
}

function renderMarkdownNode(node: MdastNodes): string {
  switch (node.type) {
    case 'heading':
      return `<h${String(node.depth)}>${renderMarkdownNodes(node.children)}</h${String(node.depth)}>`;
    case 'paragraph':
      return `<p>${renderMarkdownNodes(node.children)}</p>`;
    case 'text':
      return escapeHtml(node.value);
    case 'emphasis':
      return `<em>${renderMarkdownNodes(node.children)}</em>`;
    case 'strong':
      return `<strong>${renderMarkdownNodes(node.children)}</strong>`;
    case 'delete':
      return `<del>${renderMarkdownNodes(node.children)}</del>`;
    case 'inlineCode':
      return `<code>${escapeHtml(node.value)}</code>`;
    case 'code':
      return `<pre><code>${escapeHtml(node.value)}</code></pre>`;
    case 'html':
      return escapeHtml(node.value);
    case 'break':
      return '<br>';
    case 'thematicBreak':
      return '<hr>';
    case 'blockquote':
      return `<blockquote>${renderMarkdownNodes(node.children)}</blockquote>`;
    case 'list': {
      const tag = node.ordered === true ? 'ol' : 'ul';
      return `<${tag}>${renderMarkdownNodes(node.children)}</${tag}>`;
    }
    case 'listItem':
      return `<li>${renderMarkdownNodes(node.children)}</li>`;
    case 'link':
    case 'linkReference':
      return `<a>${renderMarkdownNodes(node.children)}</a>`;
    case 'image':
    case 'imageReference':
      return node.alt ? `<em>${escapeHtml(node.alt)}</em>` : '';
    case 'table':
      return `<table>${renderMarkdownNodes(node.children)}</table>`;
    case 'tableRow':
      return `<tr>${renderMarkdownNodes(node.children)}</tr>`;
    case 'tableCell':
      return `<td>${renderMarkdownNodes(node.children)}</td>`;
    default:
      return 'children' in node ? renderMarkdownNodes(node.children) : '';
  }
}

/**
 * An image of any accepted type, centered and contained in the viewport, or
 * null when the document would be longer than `worker.visual.render`
 * accepts (`WORKER_VISUAL_LIMITS.firstScreenMaxChars`), which is checked
 * before the string is built. Base64 holds no character an attribute needs
 * escaped, and the media type is the prepared, allowlisted one, so only the
 * type is escaped: the data URL can be about 11 MB, built on main's thread.
 */
export function imagePosterDocument(
  prepared: Pick<PreparedSharedArtifact, 'mediaType' | 'bytes'>,
): string | null {
  const head = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#f4f4f5}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;object-fit:contain}</style><body><img alt="" src="data:${escapeHtml(prepared.mediaType)};base64,`;
  const tail = '"></body>';
  const base64Length = Math.ceil(prepared.bytes.byteLength / 3) * 4;
  if (
    head.length + base64Length + tail.length >
    WORKER_VISUAL_LIMITS.firstScreenMaxChars
  )
    return null;
  return `${head}${prepared.bytes.toString('base64')}${tail}`;
}

/**
 * Raster images up to this many pixels a side are scaled in main; larger
 * ones, or ones whose header can't be read, are decoded in the sandboxed
 * render instead, so main never holds a decompressed image bigger than about
 * 26 MB (2560 × 2560 × 4).
 */
export const MAX_MAIN_RASTER_SIDE = 2560;

/** A PNG's IHDR or a JPEG's first SOF size, from the header alone, or null. */
export function rasterSize(
  bytes: Buffer,
): { width: number; height: number } | null {
  if (
    bytes.byteLength >= 24 &&
    bytes.readUInt32BE(0) === 0x89504e47 &&
    bytes.toString('latin1', 12, 16) === 'IHDR'
  )
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    return null;
  let offset = 2;
  while (offset + 9 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    // Fill bytes between markers.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    const isFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isFrame)
      return {
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7),
      };
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

/** Whether main may decode this PNG or JPEG itself. */
function fitsMainRaster(bytes: Buffer): boolean {
  const size = rasterSize(bytes);
  return (
    size !== null &&
    size.width >= 1 &&
    size.height >= 1 &&
    size.width <= MAX_MAIN_RASTER_SIDE &&
    size.height <= MAX_MAIN_RASTER_SIDE
  );
}

/** `work`, or null once `deadlineMs` passes; a timer never keeps it alive. */
async function withinDeadline<T>(
  work: Promise<T | null>,
  deadlineMs: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function screenPoster(
  deps: SharedArtifactPosterDeps,
  html: string,
): Promise<Uint8Array | null> {
  const { png } = await deps.firstScreen({
    html,
    viewport: SHARED_ARTIFACT_POSTER_VIEWPORT,
    // One look for every viewer: a poster is the page as it first renders.
    appearance: 'light',
    sizes: SCREEN_SIZES,
    maxBytes: MAX_SHARED_ARTIFACT_POSTER_BYTES,
    deadlineMs: SHARED_ARTIFACT_POSTER_DEADLINE_MS,
  });
  return png;
}

async function pdfPoster(
  deps: SharedArtifactPosterDeps,
  bytes: Buffer,
  deadlineMs: number,
): Promise<Uint8Array | null> {
  // The system thumbnailer reads a file; a private temporary copy of the
  // bytes being published, removed straight after.
  const directory = await mkdtemp(join(tmpdir(), 'canopy-artifact-poster-'));
  try {
    const path = join(directory, 'artifact.pdf');
    await writeFile(path, bytes, { mode: 0o600 });
    // Bounded here too, so the temporary copy is removed on time even when
    // the thumbnailer never answers.
    return await withinDeadline(
      deps.pdfThumbnail(path, STILL_SIZES, MAX_SHARED_ARTIFACT_POSTER_BYTES),
      deadlineMs,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function renderPoster(
  deps: SharedArtifactPosterDeps,
  prepared: PreparedSharedArtifact,
  deadlineMs: number,
): Promise<Uint8Array | null> {
  switch (prepared.kind) {
    case 'html':
      return screenPoster(deps, prepared.bytes.toString('utf8'));
    case 'site':
      return prepared.posterHtml === undefined
        ? null
        : screenPoster(deps, prepared.posterHtml);
    case 'markdown':
      return screenPoster(
        deps,
        markdownPosterDocument(prepared.bytes.toString('utf8')),
      );
    case 'image': {
      if (
        (prepared.mediaType === 'image/png' ||
          prepared.mediaType === 'image/jpeg') &&
        fitsMainRaster(prepared.bytes)
      )
        return deps.encodeRaster(
          prepared.bytes,
          STILL_SIZES,
          MAX_SHARED_ARTIFACT_POSTER_BYTES,
        );
      // GIF, WebP, SVG and large PNG or JPEG render in the sandboxed frame,
      // as the viewer shows them, so the offscreen renderer decodes them, not
      // main; an SVG's scripts don't run inside an <img>.
      const document = imagePosterDocument(prepared);
      return document === null ? null : screenPoster(deps, document);
    }
    case 'pdf':
      return pdfPoster(deps, prepared.bytes, deadlineMs);
  }
}

export function createSharedArtifactPosterCapture(
  deps: SharedArtifactPosterDeps = DEFAULT_DEPS,
  deadlineMs: number = SHARED_ARTIFACT_POSTER_DEADLINE_MS,
): CaptureSharedArtifactPoster {
  return async (prepared) => {
    let png: Uint8Array | null;
    try {
      // Every kind is bounded, not only the render: a hung system
      // thumbnailer never holds a publish.
      png = await withinDeadline(
        renderPoster(deps, prepared, deadlineMs),
        deadlineMs,
      );
    } catch {
      return null;
    }
    if (
      png === null ||
      png.byteLength < 1 ||
      png.byteLength > MAX_SHARED_ARTIFACT_POSTER_BYTES
    )
      return null;
    return {
      mediaType: 'image/png',
      bytes: png,
      sha256: createHash('sha256').update(png).digest('hex'),
    };
  };
}

/** Captures `prepared`'s poster, or null; never rejects. */
export const captureSharedArtifactPoster = createSharedArtifactPosterCapture();
