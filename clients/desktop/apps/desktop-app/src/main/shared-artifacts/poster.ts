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
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_POSTER_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPES,
  type SharedArtifactPosterMediaType,
} from '@canopy/protocol/shared-artifacts';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { VisualImageMediaType } from '../browser/visual-preview-types';
import type { PreparedSharedArtifact } from './prepare';

type MdastRoot = ReturnType<typeof fromMarkdown>;
type MdastNodes = MdastRoot | MdastRoot['children'][number];

export interface SharedArtifactPosterCapture {
  readonly mediaType: SharedArtifactPosterMediaType;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export type CaptureSharedArtifactPoster = (
  prepared: PreparedSharedArtifact,
) => Promise<SharedArtifactPosterCapture | null>;

export const SHARED_ARTIFACT_POSTER_VIEWPORT = {
  width: 1280,
  height: 800,
} as const;
const SCREEN_SIZES = [
  { width: 640, height: 400 },
  { width: 480, height: 300 },
  { width: 320, height: 200 },
] as const;
const STILL_SIZES = [
  { width: 640, height: 640 },
  { width: 480, height: 480 },
  { width: 320, height: 320 },
] as const;
export const SHARED_ARTIFACT_POSTER_DEADLINE_MS = 5_000;
const MAX_MARKDOWN_POSTER_CHARS = 32 * 1024;

const POSTER_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-shared-artifact-posters',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_VISUAL_GRANTS.render],
};

async function screenPoster(html: string): Promise<Uint8Array | null> {
  const { getActiveDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  const result = await getActiveDesktopRuntime().query(
    'worker.visual.render',
    {
      scope: {},
      mode: 'firstScreen',
      prepared: { html },
      appearance: 'light',
      viewport: SHARED_ARTIFACT_POSTER_VIEWPORT,
      sizes: SCREEN_SIZES.map((size) => ({ ...size })),
      maxBytes: MAX_SHARED_ARTIFACT_POSTER_BYTES,
      deadlineMs: SHARED_ARTIFACT_POSTER_DEADLINE_MS,
    },
    { caller: POSTER_CALLER },
  );
  if (
    result.mode !== 'firstScreen' ||
    result.status !== 'ok' ||
    result.png === null
  )
    return null;
  return new Uint8Array(Buffer.from(result.png.base64, 'base64'));
}

async function imagePoster(
  mediaType: VisualImageMediaType,
  bytes: Buffer,
): Promise<Uint8Array | null> {
  const { getActiveDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  const result = await getActiveDesktopRuntime().query(
    'worker.visual.render',
    {
      scope: {},
      mode: 'image',
      image: {
        mediaType,
        base64: bytes.toString('base64'),
      },
      sizes: STILL_SIZES.map((size) => ({ ...size })),
      maxBytes: MAX_SHARED_ARTIFACT_POSTER_BYTES,
      deadlineMs: SHARED_ARTIFACT_POSTER_DEADLINE_MS,
    },
    { caller: POSTER_CALLER },
  );
  if (result.mode !== 'image' || result.status !== 'ok' || result.png === null)
    return null;
  return new Uint8Array(Buffer.from(result.png.base64, 'base64'));
}

async function pdfThumbnail(path: string): Promise<Uint8Array | null> {
  const { encodePngWithin } = await import('../browser/visual-preview-service');
  const image = await nativeImage.createThumbnailFromPath(path, STILL_SIZES[0]);
  return image.isEmpty()
    ? null
    : encodePngWithin(image, STILL_SIZES, MAX_SHARED_ARTIFACT_POSTER_BYTES);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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

async function pdfPoster(bytes: Buffer): Promise<Uint8Array | null> {
  const directory = await mkdtemp(join(tmpdir(), 'canopy-artifact-poster-'));
  try {
    const path = join(directory, 'artifact.pdf');
    await writeFile(path, bytes, { mode: 0o600 });
    return await withinDeadline(
      pdfThumbnail(path),
      SHARED_ARTIFACT_POSTER_DEADLINE_MS,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function renderPoster(
  prepared: PreparedSharedArtifact,
): Promise<Uint8Array | null> {
  switch (prepared.kind) {
    case 'html':
      return screenPoster(prepared.bytes.toString('utf8'));
    case 'site':
      return prepared.posterHtml === undefined
        ? null
        : screenPoster(prepared.posterHtml);
    case 'markdown':
      return screenPoster(
        markdownPosterDocument(prepared.bytes.toString('utf8')),
      );
    case 'image': {
      const mediaType = SHARED_ARTIFACT_MEDIA_TYPES.image.find(
        (type) => type === prepared.mediaType,
      );
      if (mediaType === undefined) return null;
      return imagePoster(mediaType, prepared.bytes);
    }
    case 'pdf':
      return pdfPoster(prepared.bytes);
  }
}

export const captureSharedArtifactPoster: CaptureSharedArtifactPoster = async (
  prepared,
) => {
  let png: Uint8Array | null;
  try {
    png = await withinDeadline(
      renderPoster(prepared),
      SHARED_ARTIFACT_POSTER_DEADLINE_MS,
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
