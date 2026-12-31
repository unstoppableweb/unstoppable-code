import type { WorkerGitDiffFile } from '@canopy/protocol/canopy-core';
import { WORKER_GIT_DIFF_MAX_PATCH_LENGTH } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { GitChangeSetRange } from './change-set';

export const GIT_CHANGE_SET_MAX_PATCHES = 20;

export interface GitPatchRead {
  readonly range: GitChangeSetRange;
  readonly paths: readonly string[];
}

export type GitUntrackedContent =
  | {
      readonly kind: 'file';
      readonly executable: boolean;
      readonly data: Uint8Array;
      readonly size: number;
    }
  | { readonly kind: 'symlink'; readonly target: string };

export interface GitPatchReader {
  readPatch(
    this: void,
    read: GitPatchRead,
    maxBytes: number,
  ): Promise<{ readonly data: Uint8Array; readonly truncated: boolean }>;
  readUntracked(
    this: void,
    path: string,
    maxBytes: number,
  ): Promise<GitUntrackedContent | null>;
}

function decode(data: Uint8Array, cut: boolean): string {
  return new TextDecoder('utf-8').decode(data, { stream: cut });
}

const C_ESCAPES: Readonly<Record<number, string>> = {
  0x07: '\\a',
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0b: '\\v',
  0x0c: '\\f',
  0x0d: '\\r',
  0x22: '\\"',
  0x5c: '\\\\',
};

export function gitQuotedPatchName(name: string): string {
  const bytes = new TextEncoder().encode(name);
  let quoted = false;
  let text = '';
  for (const byte of bytes) {
    const escape = C_ESCAPES[byte];
    if (escape !== undefined) {
      quoted = true;
      text += escape;
    } else if (byte < 0x20 || byte >= 0x7f) {
      quoted = true;
      text += `\\${byte.toString(8).padStart(3, '0')}`;
    } else text += String.fromCharCode(byte);
  }
  return quoted ? `"${text}"` : text;
}

function looksBinary(data: Uint8Array): boolean {
  return data.subarray(0, 8_000).includes(0);
}

export function untrackedFilePatch(
  path: string,
  content: GitUntrackedContent,
  maxBytes: number,
): { patch: string; truncated: boolean } | 'binary' {
  let mode: string;
  let text: string;
  let truncated = false;
  if (content.kind === 'symlink') {
    mode = '120000';
    text = content.target;
  } else {
    if (looksBinary(content.data)) return 'binary';
    mode = content.executable ? '100755' : '100644';
    const data = content.data.subarray(0, maxBytes);
    truncated = content.size > data.byteLength;
    text = decode(data, truncated);
  }
  const header = `${sectionHeader(path, path)}\nnew file mode ${mode}\n`;
  if (text === '') return { patch: header, truncated };
  const endsWithNewline = text.endsWith('\n');
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split('\n');
  const count = lines.length === 1 ? '1' : `1,${lines.length}`;
  return {
    patch:
      header +
      `--- /dev/null\n+++ ${gitQuotedPatchName(`b/${path}`)}${path.includes(' ') ? '\t' : ''}\n@@ -0,0 +${count} @@\n` +
      lines.map((line) => `+${line}\n`).join('') +
      (endsWithNewline || truncated ? '' : '\\ No newline at end of file\n'),
    truncated,
  };
}

function sections(patch: string): string[] {
  const starts: number[] = [];
  const header = /^diff --git /gm;
  for (let match = header.exec(patch); match; match = header.exec(patch))
    starts.push(match.index);
  return starts.map((start, index) =>
    patch.slice(start, starts[index + 1] ?? patch.length),
  );
}

function isBinarySection(section: string): boolean {
  return section
    .split('\n')
    .some(
      (line) => line.startsWith('Binary files ') || line === 'GIT binary patch',
    );
}

function sectionHeader(from: string, to: string): string {
  return `diff --git ${gitQuotedPatchName(`a/${from}`)} ${gitQuotedPatchName(`b/${to}`)}`;
}

function firstLine(section: string): string {
  const end = section.indexOf('\n');
  return end === -1 ? section : section.slice(0, end);
}

export function selectFilePatch(
  stdout: string,
  path: string,
  previousPath: string | null,
): string {
  if (previousPath === null) return stdout;
  const all = sections(stdout);
  const paired = all.filter(
    (section) => firstLine(section) === sectionHeader(previousPath, path),
  );
  if (paired.length > 0) return paired.join('');
  return all
    .filter((section) => firstLine(section) === sectionHeader(path, path))
    .join('');
}

function exhausted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'resource_exhausted',
    message: 'The comparison is too large for one result.',
    retry: { kind: 'after_refresh', resource: 'repository' },
  });
}

function internal(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Git could not read a patch.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

export async function withGitPatches(
  reader: GitPatchReader,
  range: GitChangeSetRange,
  listed: { files: WorkerGitDiffFile[]; truncated: boolean },
  paths: readonly string[],
  budget: number,
): Promise<{ files: WorkerGitDiffFile[]; truncated: boolean }> {
  const named = new Set(paths);
  const files = listed.files.filter(
    (file) =>
      named.has(file.path) ||
      (file.previousPath !== null && named.has(file.previousPath)),
  );
  const destinations = new Map<string, string[]>();
  for (const file of listed.files)
    if (file.previousPath !== null)
      destinations.set(file.previousPath, [
        ...(destinations.get(file.previousPath) ?? []),
        file.path,
      ]);
  let truncated = listed.truncated || files.length > GIT_CHANGE_SET_MAX_PATCHES;
  let total = 0;
  const result: WorkerGitDiffFile[] = [];
  for (const [index, file] of files.entries()) {
    if (index >= GIT_CHANGE_SET_MAX_PATCHES || file.binary === true) {
      result.push(file);
      continue;
    }
    const pathspecs =
      file.previousPath === null
        ? [file.path]
        : [file.previousPath, ...(destinations.get(file.previousPath) ?? [])];
    const patched = await patchFile(reader, range, file, pathspecs);
    truncated ||= patched.truncated;
    const { patch } = patched.file;
    total += patch === null ? 0 : Buffer.byteLength(JSON.stringify(patch));
    if (total > budget) throw exhausted();
    result.push(patched.file);
  }
  return { files: result, truncated };
}

async function patchFile(
  reader: GitPatchReader,
  range: GitChangeSetRange,
  file: WorkerGitDiffFile,
  pathspecs: readonly string[],
): Promise<{ file: WorkerGitDiffFile; truncated: boolean }> {
  let patched: { patch: string; truncated: boolean } | 'binary' | null;
  try {
    patched =
      file.status === 'untracked'
        ? await untrackedPatch(reader, file.path)
        : await trackedPatch(reader, range, file, pathspecs);
  } catch (error) {
    throw internal(error);
  }
  if (patched === null) return { file, truncated: false };
  if (patched === 'binary' || isBinarySection(patched.patch))
    return { file: { ...file, binary: true }, truncated: false };
  const patch = patched.patch.slice(0, WORKER_GIT_DIFF_MAX_PATCH_LENGTH);
  return {
    file: { ...file, patch: patch === '' ? null : patch },
    truncated: patched.truncated || patch.length < patched.patch.length,
  };
}

async function trackedPatch(
  reader: GitPatchReader,
  range: GitChangeSetRange,
  file: WorkerGitDiffFile,
  paths: readonly string[],
): Promise<{ patch: string; truncated: boolean }> {
  const { data, truncated } = await reader.readPatch(
    { range, paths },
    WORKER_GIT_DIFF_MAX_PATCH_LENGTH,
  );
  return {
    patch: selectFilePatch(
      decode(data, truncated),
      file.path,
      file.previousPath,
    ),
    truncated,
  };
}

async function untrackedPatch(
  reader: GitPatchReader,
  path: string,
): Promise<{ patch: string; truncated: boolean } | 'binary' | null> {
  const content = await reader.readUntracked(
    path,
    WORKER_GIT_DIFF_MAX_PATCH_LENGTH,
  );
  return content === null
    ? null
    : untrackedFilePatch(path, content, WORKER_GIT_DIFF_MAX_PATCH_LENGTH);
}
