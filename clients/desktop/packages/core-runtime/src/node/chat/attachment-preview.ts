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

/*
 * CAN-9199: the containment of a chat attachment preview, shared by Electron
 * main (PM 262, CAN-8364) and the daemon chat host, so both read under the
 * same rules. Each host injects how a proven file is opened.
 */

/** A regular file opened for reading, and its real path. */
export interface AttachmentPreviewOpenedFile {
  readonly absolutePath: string;
  readonly fileHandle: FileHandle;
  readonly fileStat: Stats;
}

/**
 * Opens `path`, a regular file inside one of `roots`, for reading: refuses a
 * file outside them, a non-regular file, and one that changed between the
 * lookup and the open (any Error). `absolutePath` is the opened file's real
 * path.
 */
export type AttachmentPreviewOpenFile = (
  path: string,
  roots: { readonly paths: readonly string[] },
) => Promise<AttachmentPreviewOpenedFile>;

/**
 * Why a chat attachment preview was refused. Host details (paths, error
 * text) never cross the portable boundary; only this reason does.
 */
export type ChatAttachmentPreviewFailureReason =
  | 'not-attachment'
  | 'missing'
  | 'refused'
  | 'unsupported-type'
  | 'too-large'
  /** The request was cancelled (its session ended). */
  | 'cancelled'
  /** The chat's scope is not loaded, so its record is not read. */
  | 'unavailable';

/** Where a host fault the read diagnoses happened. */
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

/** Each refusal's typed kind and code on the wire. */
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
  // A cold or draining scope: its record is not loaded for a phone's read.
  unavailable: { kind: 'unavailable' },
};

/**
 * A refusal as the typed error both hosts answer: a fixed message and code
 * only, since a filesystem message can carry a host path.
 */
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

/**
 * Attachment preview reads in flight in this process, across every caller
 * and every path that serves them (CAN-9199: Electron main's in-process read
 * and its daemon-bytes route take the same slots): each holds at most one
 * picture of up to 5 MiB and its base64 copy, so the memory they hold
 * together stays bounded. A read over the limit is answered retryable
 * unavailable at once, before it allocates anything.
 */
export const ATTACHMENT_PREVIEW_READ_LIMIT = 4;
let attachmentPreviewReads = 0;

/** One preview read slot and its idempotent release, or none when full. */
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
  /** Selects one of the message's stored `attachmentPaths`, byte for byte. */
  readonly path: string;
}

export interface ChatAttachmentPreview {
  readonly mediaType: CoreChatAttachmentPreviewMediaType;
  readonly bytes: Uint8Array;
}

/** One attachment folder and the trusted parent it must sit under. */
export interface AttachmentPreviewRootCandidate {
  readonly anchor: string;
  readonly root: string;
}

/** Where the read looks up the record and the folders it may serve from. */
export interface ChatAttachmentPreviewSources {
  /**
   * The stored `attachmentPaths` of one message of a live chat, or undefined
   * when the chat or the message does not exist in that scope.
   */
  attachmentPaths(
    target: Omit<ChatAttachmentPreviewTarget, 'path'>,
  ): Promise<readonly string[] | undefined>;
  /**
   * Every folder the scope's chats store attachments in, each with the
   * folder it must be reached from through real directories (its trusted
   * parent: the registered Work Entry folder, or the workspace's data
   * folder).
   */
  attachmentRoots(scope: {
    projectId: string;
    worktreeId: string;
  }): readonly AttachmentPreviewRootCandidate[];
  /**
   * Folders no preview may read from, even inside an attachment folder:
   * the shared Bot attachments folder (the Orchestrator home's), where no
   * record says which chat a file belongs to.
   */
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

/** The picture's type from its own signature, never from its name. */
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

/**
 * Errors a listed file or a folder can give in normal use: gone, a link
 * loop, no permission, or one of the open's own refusals (a plain Error, no
 * code). Anything else is a host fault worth a diagnostic.
 */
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

/** Refuses the whole read after a diagnostic naming the stage and a code. */
function failClosed(
  report: Report,
  stage: ChatAttachmentPreviewDiagnosticStage,
  code: string,
): never {
  report(stage, code);
  throw new ChatAttachmentPreviewError('refused');
}

/** A folder form this check validates: absolute, local, no device prefix. */
function validatableFolder(path: string): boolean {
  return (
    isAbsolute(path) && !path.includes('\0') && !isNetworkOrDevicePath(path)
  );
}

interface AnchoredRoot {
  /** The folder as the host names it. */
  readonly declared: string;
  /** Its parent's real path joined with the proven directories below it. */
  readonly real: string;
}

/**
 * The scope's folders that exist, each proven to be reached from its
 * trusted parent's real path through real directories, none a link. A
 * candidate that is absent (ENOENT at its parent or any folder below) is
 * optional and skipped quietly. Any other failure (a folder form that can't
 * be validated, a folder outside its parent, a link or a non-directory on
 * the way, an error other than absent) refuses the whole read with a
 * diagnostic of stage and code only.
 */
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

/**
 * The folders no preview reads, as declared and as resolved. Absent ones
 * hold nothing; any other failure to resolve one refuses the read, since a
 * file in it could not be told apart.
 */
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

/**
 * Whether a path below an attachment folder is one the scoped file read
 * (`file:read-content` with a workspace target) also reaches through that
 * folder's file-browser root, so a preview never serves what that read
 * would not. As strict as `isSafeFilesystemRelativePath` in
 * `@canopy/core-runtime` (no empty, `.` or `..` segment, no drive prefix,
 * at most 4096 characters), stricter on `\\` in a name (refused), and
 * never under a top-level `.git`, which alone leaves the folder's root
 * unlisted (`hasVisibleRootEntries`).
 */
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

/**
 * Reads one picture a live chat's message carries, for a paired phone
 * (PM 262, CAN-8364). Reads only. The file is served only when:
 *
 * 1. the scope's chat has the message and the message's stored
 *    `attachmentPaths` lists `target.path` exactly (the record's value is the
 *    one read; the request only selects it). The record shows that this
 *    committed message lists the path, not where the file came from: sends
 *    check attachment paths only lexically, so membership is proven below;
 * 2. every attachment folder of the scope is proven first: each is reached
 *    from its trusted parent's real path through real directories, none a
 *    link. An absent folder is skipped; any other failure (a folder form
 *    that can't be validated, a folder outside its parent, a link on the
 *    way, an error other than absent) refuses the read, and so does an
 *    excluded folder that fails to resolve;
 * 3. the listed path is absolute, local and already normal (no `.` or `..`
 *    segment, no trailing separator), names a file below a proven folder and
 *    lies outside every excluded one: a path anywhere else is `refused`
 *    before anything about it is looked up;
 * 4. its parent is proven before any status that depends on the file: every
 *    directory from the proven folder's real path down to the file's parent
 *    is a real directory, not a link, and the parent's real path is outside
 *    the excluded folders. A parent that is a link, not a directory, absent
 *    or fails to resolve is `refused`, whether or not the file exists;
 * 5. the file, looked up in that proven parent, is named as a PNG, JPEG,
 *    GIF or WebP picture and is itself a regular file, not a link (gone:
 *    `missing`);
 * 6. after the open, the descriptor is the file the lookup saw (same device
 *    and inode, a regular file), the opened file's real path is exactly the
 *    proven path (so no directory on the way had become a link), and the
 *    parent still has the device and inode it had when proven;
 * 7. it is at most {@link CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES}, by its
 *    opened size and by what is read; and
 * 8. its signature is one of those picture types.
 *
 * What this guarantees is path membership at read time: the bytes served are
 * the current bytes of the file at a path the record lists, inside the
 * scope's proven folder. The checks are a sequence of lookups and one open,
 * not one atomic walk (the host has no descriptor-relative open here), so a
 * directory swapped away and back between two checks is not seen; every
 * state each check saw was inside the proven folder. Named-folder
 * containment says nothing about which volume holds the file.
 *
 * The read stops with `cancelled` once `signal` aborts, checked between
 * every step. Anything else throws a {@link ChatAttachmentPreviewError}.
 * `diagnose` hears host faults (a folder or parent that failed to resolve or
 * prove, a listed file that failed for a reason other than being gone or
 * refused) by stage and code only; never a path.
 */
export async function readChatAttachmentPreview(
  sources: ChatAttachmentPreviewSources,
  target: ChatAttachmentPreviewTarget,
  options: {
    /** How the proven file is opened on this host. */
    readonly openFile: AttachmentPreviewOpenFile;
    readonly signal?: AbortSignal;
    readonly diagnose?: (
      stage: ChatAttachmentPreviewDiagnosticStage,
      code: string,
    ) => void;
    /**
     * Runs after the listed file's identity is taken and before it is
     * opened; tests change the file here to prove the open checks it.
     */
    readonly afterLeafCheck?: () => Promise<void>;
    /**
     * Runs after the file is opened and before its parent's identity is
     * checked again; tests change the parent here to prove it is checked.
     */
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
    } catch {
      // The answer does not depend on diagnostics.
    }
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

  // Every folder is proven before anything about the path is told: a
  // folder that failed to resolve, or is not reached from its trusted parent
  // through real directories, refuses the whole read.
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
  // Lexically outside every proven folder (as declared or as resolved), or
  // inside an excluded one, or not already normal: refused before any
  // lookup of the path itself.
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

  // The selected file's parent, proven before any status that depends on
  // the file: walked from the proven folder's real path through real
  // directories, none a link. Absent or failing to resolve is indeterminate
  // and refused like a link, so whether the file exists is never told.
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

  // The file, looked up in the proven parent rather than through the
  // listed spelling.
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
    // The descriptor is the file the lookup saw (same device and inode,
    // still regular), its real path is the proven path itself, and the
    // parent is still the directory proven above.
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
    // The opened file's real path, too, stays out of excluded folders.
    if (exclusions.some((excluded) => within(opened.absolutePath, excluded)))
      throw new ChatAttachmentPreviewError('refused');
    throwIfCancelled(signal);
    const size = opened.fileStat.size;
    if (size > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES)
      throw new ChatAttachmentPreviewError('too-large');
    if (size === 0) throw new ChatAttachmentPreviewError('unsupported-type');
    // The opened size plus one byte, so a file that grew after the stat is
    // caught without allocating the full limit for every picture.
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
