import type { FileViewMode } from '@canopy/app-state';
import type { RemoteControlFilePreview } from '@canopy/protocol/remote-control/shell';
import {
  DOCX_MEDIA_TYPE,
  XLSX_MEDIA_TYPE,
} from '@canopy/protocol/cloud-attachments';
import {
  decodedPreviewKind,
  VIDEO_PREVIEW_EXTENSIONS,
} from '@canopy/protocol/document-preview';

export type FileRenderKind =
  | 'markdown'
  | 'html'
  | 'image'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'video'
  | 'sqlite'
  | 'archive'
  | 'code';

export type RichDocumentRenderKind = Extract<
  FileRenderKind,
  'pdf' | 'docx' | 'xlsx' | 'pptx' | 'video' | 'sqlite' | 'archive'
>;

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'mdx',
]);
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm']);
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
]);
const PDF_EXTENSIONS: ReadonlySet<string> = new Set(['pdf']);
const DOCX_EXTENSIONS: ReadonlySet<string> = new Set(['docx']);
const XLSX_EXTENSIONS: ReadonlySet<string> = new Set(['xlsx']);
const PPTX_EXTENSIONS: ReadonlySet<string> = new Set(['pptx']);

const RICH_DOCUMENT_KINDS: ReadonlySet<FileRenderKind> =
  new Set<FileRenderKind>([
    'pdf',
    'docx',
    'xlsx',
    'pptx',
    'video',
    'sqlite',
    'archive',
  ]);

const MEDIA_TYPE_RENDER_KINDS: ReadonlyMap<string, RichDocumentRenderKind> =
  new Map([
    ['application/pdf', 'pdf'],
    [DOCX_MEDIA_TYPE, 'docx'],
    [XLSX_MEDIA_TYPE, 'xlsx'],
    [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'pptx',
    ],
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['application/vnd.sqlite3', 'sqlite'],
    ['application/x-sqlite3', 'sqlite'],
    ['application/zip', 'archive'],
    ['application/x-zip-compressed', 'archive'],
    ['application/x-tar', 'archive'],
    ['application/gzip', 'archive'],
    ['application/x-gzip', 'archive'],
  ]);

const PLAIN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['txt', 'text']);

export function isProseFilePath(path: string): boolean {
  const extension = fileExtension(path);
  return (
    MARKDOWN_EXTENSIONS.has(extension) || PLAIN_TEXT_EXTENSIONS.has(extension)
  );
}

export function fileExtension(path: string): string {
  const queryIndex = path.search(/[?#]/);
  const clean = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function isRichDocumentRenderKind(
  kind: FileRenderKind,
): kind is RichDocumentRenderKind {
  return RICH_DOCUMENT_KINDS.has(kind);
}

export function fileRenderKindForMediaType(
  mediaType: string | undefined,
  filename?: string,
): RichDocumentRenderKind | undefined {
  if (mediaType === undefined) return undefined;
  const normalized = mediaType.split(';')[0].trim().toLowerCase();
  if (normalized === 'application/octet-stream' && filename !== undefined) {
    const kind = resolveFileRenderKind({ path: filename });
    return isRichDocumentRenderKind(kind) ? kind : undefined;
  }
  return MEDIA_TYPE_RENDER_KINDS.get(normalized);
}

export function resolveFileRenderKind(
  preview: Pick<RemoteControlFilePreview, 'path' | 'language'>,
): FileRenderKind {
  const decoded = decodedPreviewKind(preview.path);
  if (decoded !== null) return decoded;
  const extension = fileExtension(preview.path);
  if (MARKDOWN_EXTENSIONS.has(extension) || preview.language === 'markdown') {
    return 'markdown';
  }
  if (HTML_EXTENSIONS.has(extension) || preview.language === 'html') {
    return 'html';
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return 'image';
  }
  if (PDF_EXTENSIONS.has(extension)) {
    return 'pdf';
  }
  if (DOCX_EXTENSIONS.has(extension)) {
    return 'docx';
  }
  if (XLSX_EXTENSIONS.has(extension)) {
    return 'xlsx';
  }
  if (PPTX_EXTENSIONS.has(extension)) {
    return 'pptx';
  }
  if (VIDEO_PREVIEW_EXTENSIONS.has(extension)) {
    return 'video';
  }
  return 'code';
}

function lastPathSegment(path: string): string {
  return path.slice(
    Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1,
  );
}

export function isNotebookPath(path: string): boolean {
  return fileExtension(lastPathSegment(path)) === 'ipynb';
}

export function defaultFileViewMode(path: string): FileViewMode | undefined {
  const name = lastPathSegment(path);
  const kind = resolveFileRenderKind({ path: name });
  if (kind === 'markdown' || kind === 'html') return 'preview';
  if (fileExtension(name) === 'csv') return 'table';
  if (isNotebookPath(name)) return 'preview';
  return undefined;
}
