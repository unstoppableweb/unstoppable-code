import { Buffer } from 'node:buffer';
import { lstat, realpath } from 'node:fs/promises';
import {
  basename,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  type CoreChatAttachmentPreviewErrorCode,
  type CoreChatAttachmentPreviewMediaType,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';

export interface AttachmentPreviewOpenedFile {
  readonly absolutePath: string;
  readonly fileHandle: FileHandle;
  readonly fileStat: Stats;
}

export type AttachmentPreviewOpenFile = (
  path: string,
  roots: { readonly paths: readonly string[] },
) => Promise<AttachmentPreviewOpenedFile>;

export type ChatAttachmentPreviewFailureReason =
  | 'not-attachment'
  | 'missing'
  | 'refused'
  | 'unsupported-type'
  | 'too-large'
  | 'cancelled'
  | 'unavailable';

export type ChatAttachmentPreviewDiagnosticStage =
  | 'attachment-root'
  | 'attachment-parent'
  | 'attachment-file'
  | 'excluded-root';

const MESSAGES: Readonly<Record<ChatAttachmentPreviewFailureReason, string>> = {
  'not-attachment': 'The message does not list this attachment.',
  missing: 'The attachment file is gone.',
  refused: 'The attachment file cannot be read.',
  'unsupported-type': 'The attachment is not a picture.',
  'too-large': 'The attachment picture is too large.',
  cancelled: 'The attachment read was cancelled.',
  unavailable: 'Chat state is unavailable for this attachment read.',
};

export class ChatAttachmentPreviewError extends Error {
  public constructor(
    public readonly reason: ChatAttachmentPreviewFailureReason,
  ) {
    super(MESSAGES[reason]);
    this.name = 'ChatAttachmentPreviewError';
  }
}

const ATTACHMENT_PREVIEW_ERRORS: Readonly<
  Record<
    ChatAttachmentPreviewFailureReason,
    {
      kind:
        | 'not_found'
        | 'failed_precondition'
        | 'resource_exhausted'
        | 'cancelled'
        | 'unavailable';
      code?: CoreChatAttachmentPreviewErrorCode;
    }
  >
> = {
  'not-attachment': {
    kind: 'not_found',
    code: 'core.chat.attachmentPreview.read.notAttachment',
  },
  missing: {
    kind: 'not_found',
    code: 'core.chat.attachmentPreview.read.missing',
  },
  refused: {
    kind: 'failed_precondition',
    code: 'core.chat.attachmentPreview.read.refused',
  },
  'unsupported-type': {
    kind: 'failed_precondition',
    code: 'core.chat.attachmentPreview.read.unsupportedType',
  },
  'too-large': {
    kind: 'resource_exhausted',
    code: 'core.chat.attachmentPreview.read.tooLarge',
  },
  cancelled: { kind: 'cancelled' },
  unavailable: { kind: 'unavailable' },
};

export function attachmentPreviewRefusal(
  error: ChatAttachmentPreviewError,
  cause: unknown = error,
): CanopyOperationError {
  const mapped = ATTACHMENT_PREVIEW_ERRORS[error.reason];
  return new CanopyOperationError(
    {
      kind: mapped.kind,
      ...(mapped.code === undefined ? {} : { code: mapped.code }),
      message: error.message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

export const ATTACHMENT_PREVIEW_READ_LIMIT = 4;
let attachmentPreviewReads = 0;

export function acquireAttachmentPreviewRead(): (() => void) | undefined {
  if (attachmentPreviewReads >= ATTACHMENT_PREVIEW_READ_LIMIT) return undefined;
  attachmentPreviewReads += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    attachmentPreviewReads -= 1;
  };
}

export interface ChatAttachmentPreviewTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly path: string;
}

export interface ChatAttachmentPreview {
  readonly mediaType: CoreChatAttachmentPreviewMediaType;
  readonly bytes: Uint8Array;
}

export interface AttachmentPreviewRootCandidate {
  readonly anchor: string;
  readonly root: string;
}

export interface ChatAttachmentPreviewSources {
  attachmentPaths(
    target: Omit<ChatAttachmentPreviewTarget, 'path'>,
  ): Promise<readonly string[] | undefined>;
  attachmentRoots(scope: {
    projectId: string;
    worktreeId: string;
  }): readonly AttachmentPreviewRootCandidate[];
  excludedRoots?(): readonly string[];
}

const PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
]);

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return (
    bytes.byteLength >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value)
  );
}

function ascii(text: string): number[] {
  return Array.from(text, (character) => character.charCodeAt(0));
}

export function sniffAttachmentPreviewMediaType(
  bytes: Uint8Array,
): CoreChatAttachmentPreviewMediaType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a')))
    return 'image/gif';
  if (
    startsWith(bytes, ascii('RIFF')) &&
    bytes.byteLength >= 12 &&
    ascii('WEBP').every((value, index) => bytes[8 + index] === value)
  )
    return 'image/webp';
  return null;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isGone(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const EXPECTED_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EACCES',
  'EPERM',
  'ENAMETOOLONG',
  'EINVAL',
]);

function isUnexpected(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && !EXPECTED_CODES.has(code);
}

export function isNetworkOrDevicePath(path: string): boolean {
  const windowsPath = path.replace(/\//g, '\\');
  return (
    windowsPath.startsWith('\\\\') ||
    windowsPath.startsWith('\\??\\') ||
    windowsPath.toUpperCase().startsWith('\\GLOBALROOT\\')
  );
}

export function within(path: string, root: string): boolean {
  const relation = relative(root, path);
  return (
    relation === '' ||
    (relation !== '..' &&
      !relation.startsWith(`..${sep}`) &&
      !isAbsolute(relation))
  );
}

type Report = (
  stage: ChatAttachmentPreviewDiagnosticStage,
  code: string,
) => void;

function failClosed(
  report: Report,
  stage: ChatAttachmentPreviewDiagnosticStage,
  code: string,
): never {
  report(stage, code);
  throw new ChatAttachmentPreviewError('refused');
}

function validatableFolder(path: string): boolean {
  return (
    isAbsolute(path) && !path.includes('\0') && !isNetworkOrDevicePath(path)
  );
}

interface AnchoredRoot {
  readonly declared: string;
  readonly real: string;
}

async function anchoredRoots(
  candidates: readonly AttachmentPreviewRootCandidate[],
  report: Report,
): Promise<AnchoredRoot[]> {
  const proven: AnchoredRoot[] = [];
  for (const { anchor, root } of candidates) {
    if (!validatableFolder(anchor) || !validatableFolder(root))
      failClosed(report, 'attachment-root', 'unvalidated-form');
    const below = relative(anchor, root);
    if (
      below === '' ||
      below === '..' ||
      below.startsWith(`..${sep}`) ||
      isAbsolute(below)
    )
      failClosed(report, 'attachment-root', 'outside-parent');
    let real: string;
    try {
      real = await realpath(anchor);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      failClosed(report, 'attachment-root', errorCode(error) ?? 'unknown');
    }
    let absent = false;
    for (const part of below.split(sep)) {
      real = join(real, part);
      let entry;
      try {
        entry = await lstat(real);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          absent = true;
          break;
        }
        failClosed(report, 'attachment-root', errorCode(error) ?? 'unknown');
      }
      if (entry.isSymbolicLink() || !entry.isDirectory())
        failClosed(report, 'attachment-root', 'untrusted-folder');
    }
    if (!absent) proven.push({ declared: root, real });
  }
  return proven;
}

async function excludedRoots(
  declared: readonly string[],
  report: Report,
): Promise<string[]> {
  const all: string[] = [];
  for (const excluded of declared) {
    if (!validatableFolder(excluded))
      failClosed(report, 'excluded-root', 'unvalidated-form');
    all.push(excluded);
    try {
      all.push(await realpath(excluded));
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      failClosed(report, 'excluded-root', errorCode(error) ?? 'unknown');
    }
  }
  return all;
}

function fileBrowserReadable(below: string): boolean {
  if (
    below === '' ||
    below.length > 4096 ||
    (sep === '/' && below.includes('\\'))
  )
    return false;
  const segments = below.split(sep);
  return (
    segments[0] !== '.git' &&
    !/^[A-Za-z]:/.test(segments[0] ?? '') &&
    segments.every(
      (segment) => segment !== '' && segment !== '.' && segment !== '..',
    )
  );
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ChatAttachmentPreviewError('cancelled');
}

export async function readChatAttachmentPreview(
  sources: ChatAttachmentPreviewSources,
  target: ChatAttachmentPreviewTarget,
  options: {
    readonly openFile: AttachmentPreviewOpenFile;
    readonly signal?: AbortSignal;
    readonly diagnose?: (
      stage: ChatAttachmentPreviewDiagnosticStage,
      code: string,
    ) => void;
    readonly afterLeafCheck?: () => Promise<void>;
    readonly afterOpen?: () => Promise<void>;
  },
): Promise<ChatAttachmentPreview> {
  const { signal } = options;
  const report = (
    stage: ChatAttachmentPreviewDiagnosticStage,
    code: string,
  ): void => {
    try {
      options.diagnose?.(stage, code);
    } catch {}
  };
  const diagnose = (
    stage: ChatAttachmentPreviewDiagnosticStage,
    error: unknown,
  ): void => {
    const code = errorCode(error);
    if (code === undefined || !isUnexpected(error)) return;
    report(stage, code);
  };
  throwIfCancelled(signal);
  const listed = await sources.attachmentPaths({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    messageId: target.messageId,
  });
  throwIfCancelled(signal);
  const path = listed?.find((candidate) => candidate === target.path);
  if (path === undefined)
    throw new ChatAttachmentPreviewError('not-attachment');
  if (!isAbsolute(path) || path.includes('\0') || isNetworkOrDevicePath(path))
    throw new ChatAttachmentPreviewError('refused');

  const roots = await anchoredRoots(
    sources.attachmentRoots({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    }),
    report,
  );
  const exclusions = await excludedRoots(
    sources.excludedRoots?.() ?? [],
    report,
  );
  throwIfCancelled(signal);
  if (resolve(path) !== path) throw new ChatAttachmentPreviewError('refused');
  let below: string | undefined;
  let home: AnchoredRoot | undefined;
  for (const root of roots) {
    for (const base of [root.declared, root.real]) {
      if (below !== undefined || !within(path, base)) continue;
      below = relative(base, path);
      home = root;
    }
  }
  if (
    below === undefined ||
    home === undefined ||
    !fileBrowserReadable(below) ||
    exclusions.some((excluded) => within(path, excluded))
  )
    throw new ChatAttachmentPreviewError('refused');

  const parts = below.split(sep);
  const name = parts.pop() ?? '';
  let parent = home.real;
  let parentStat;
  try {
    for (const part of parts) {
      parent = join(parent, part);
      const entry = await lstat(parent);
      if (entry.isSymbolicLink() || !entry.isDirectory())
        throw new ChatAttachmentPreviewError('refused');
    }
    parentStat = await lstat(parent);
  } catch (error) {
    if (error instanceof ChatAttachmentPreviewError) throw error;
    diagnose('attachment-parent', error);
    throw new ChatAttachmentPreviewError('refused');
  }
  if (
    parentStat.isSymbolicLink() ||
    !parentStat.isDirectory() ||
    exclusions.some((excluded) => within(parent, excluded))
  )
    throw new ChatAttachmentPreviewError('refused');
  throwIfCancelled(signal);
  if (!PREVIEW_EXTENSIONS.has(extname(name).toLowerCase()))
    throw new ChatAttachmentPreviewError('unsupported-type');

  const proven = join(parent, name);
  if (basename(proven) !== name)
    throw new ChatAttachmentPreviewError('refused');
  let leaf;
  try {
    leaf = await lstat(proven);
  } catch (error) {
    diagnose('attachment-file', error);
    throw new ChatAttachmentPreviewError(isGone(error) ? 'missing' : 'refused');
  }
  if (!leaf.isFile()) throw new ChatAttachmentPreviewError('refused');
  throwIfCancelled(signal);
  await options.afterLeafCheck?.();

  let opened;
  try {
    opened = await options.openFile(proven, { paths: [home.real] });
  } catch (error) {
    diagnose('attachment-file', error);
    throw new ChatAttachmentPreviewError(isGone(error) ? 'missing' : 'refused');
  }
  try {
    await options.afterOpen?.();
    if (
      !opened.fileStat.isFile() ||
      opened.fileStat.dev !== leaf.dev ||
      opened.fileStat.ino !== leaf.ino ||
      opened.absolutePath !== proven
    )
      throw new ChatAttachmentPreviewError('refused');
    let parentAgain;
    try {
      parentAgain = await lstat(parent);
    } catch {
      throw new ChatAttachmentPreviewError('refused');
    }
    if (
      parentAgain.isSymbolicLink() ||
      !parentAgain.isDirectory() ||
      parentAgain.dev !== parentStat.dev ||
      parentAgain.ino !== parentStat.ino
    )
      throw new ChatAttachmentPreviewError('refused');
    if (exclusions.some((excluded) => within(opened.absolutePath, excluded)))
      throw new ChatAttachmentPreviewError('refused');
    throwIfCancelled(signal);
    const size = opened.fileStat.size;
    if (size > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES)
      throw new ChatAttachmentPreviewError('too-large');
    if (size === 0) throw new ChatAttachmentPreviewError('unsupported-type');
    const buffer = Buffer.allocUnsafe(size + 1);
    let filled = 0;
    while (filled < buffer.byteLength) {
      const { bytesRead } = await opened.fileHandle.read(
        buffer,
        filled,
        buffer.byteLength - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
      throwIfCancelled(signal);
    }
    if (filled > size)
      throw new ChatAttachmentPreviewError(
        size === CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES
          ? 'too-large'
          : 'refused',
      );
    if (filled === 0) throw new ChatAttachmentPreviewError('unsupported-type');
    const bytes = buffer.subarray(0, filled);
    const mediaType = sniffAttachmentPreviewMediaType(bytes);
    if (mediaType === null)
      throw new ChatAttachmentPreviewError('unsupported-type');
    return { mediaType, bytes };
  } finally {
    await opened.fileHandle.close();
  }
}
