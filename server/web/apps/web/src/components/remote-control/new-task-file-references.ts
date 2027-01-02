import type { SerializedFileReference } from '@canopy/ui-rich/types';
import type { RemoteControlFileRootEntity } from './remote-control-types';
import { WORKSPACE_ROOT_REPO_ID } from './remote-control-chat-selectors';
import type { RemoteControlChatFileReference } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import { remoteFileReferencesForMessage } from '@/lib/remote-control/remote-file-references';
import { RetryableNewTaskDeliveryError } from '@/lib/remote-control/new-task-attachment-stager';
import { UnsupportedOperationError } from '@canopy/ipc-canopy-client';

export interface RemoteControlReferenceScope {
  projectId: string;
  worktreeId: string;
}

function isReboundReference(
  value: unknown,
): value is RemoteControlChatFileReference {
  return (
    typeof value === 'object' &&
    value !== null &&
    'referenceId' in value &&
    typeof value.referenceId === 'string' &&
    value.referenceId.length > 0 &&
    'displayPath' in value &&
    typeof value.displayPath === 'string' &&
    (!('repoName' in value) || typeof value.repoName === 'string') &&
    (!('kind' in value) || typeof value.kind === 'string') &&
    (!('textStart' in value) ||
      (typeof value.textStart === 'number' &&
        Number.isInteger(value.textStart) &&
        value.textStart >= 0))
  );
}

export async function rebindNewTaskFileReferences(input: {
  text: string;
  fileReferences: readonly SerializedFileReference[];
  source?: RemoteControlReferenceScope;
  destination: RemoteControlReferenceScope;
  sendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
}): Promise<{
  text: string;
  fileReferences: RemoteControlChatFileReference[];
}> {
  if (input.fileReferences.length === 0)
    return { text: input.text, fileReferences: [] };
  if (!input.source)
    throw new Error(
      'The source of these file references is unavailable. Select the files again.',
    );
  const response = await input
    .sendCommand({
      type: 'portal.editor.list_file_mentions',
      target: {
        workspaceLocalId: input.destination.projectId,
        worktreeLocalId: input.destination.worktreeId,
      },
      payload: {
        ...input.destination,
        rebind: {
          sourceProjectId: input.source.projectId,
          sourceWorktreeId: input.source.worktreeId,
          fileReferences: remoteFileReferencesForMessage(input.fileReferences),
        },
      },
    })
    .catch((error: unknown) => {
      if (
        !(error instanceof Error) ||
        error instanceof UnsupportedOperationError
      )
        throw error;
      throw new RetryableNewTaskDeliveryError(error.message, { cause: error });
    });
  if (response.error) throw new Error(response.error);
  const references = response.result?.fileReferences;
  if (
    !Array.isArray(references) ||
    !references.every(isReboundReference) ||
    references.length !== input.fileReferences.length ||
    !references.every((reference, index) => {
      const original = input.fileReferences[index];
      return (
        original !== undefined &&
        reference.displayPath === original.displayPath &&
        reference.kind === original.kind &&
        reference.textStart === original.textStart
      );
    })
  )
    throw new Error(
      'The desktop has not confirmed these file references. Your draft has not been sent.',
    );
  return {
    text: input.text,
    fileReferences: references.map((reference) => ({
      displayPath: reference.displayPath,
      referenceId: reference.referenceId,
      ...(reference.repoName !== undefined
        ? { repoName: reference.repoName }
        : {}),
      ...(reference.kind !== undefined ? { kind: reference.kind } : {}),
      ...(reference.textStart !== undefined
        ? { textStart: reference.textStart }
        : {}),
    })),
  };
}

type AbsolutePathStyle = 'posix' | 'win32';

interface ParsedAbsolutePath {
  style: AbsolutePathStyle;
  root: string;
  segments: string[];
}

export interface RewrittenNewTaskDraft {
  text: string;
  fileReferences: SerializedFileReference[];
}

function normalizeSeparators(value: string, style: AbsolutePathStyle): string {
  return style === 'posix'
    ? value.split('\\').join('/')
    : value.split('/').join('\\');
}

function parseAbsolutePath(value: string): ParsedAbsolutePath | null {
  if (value.startsWith('/')) {
    return {
      style: 'posix',
      root: '/',
      segments: value.split('/').filter(Boolean),
    };
  }
  const normalized = normalizeSeparators(value, 'win32');
  const drive = /^([A-Za-z]:)\\(.*)$/.exec(normalized);
  if (drive) {
    return {
      style: 'win32',
      root: `${drive[1].toUpperCase()}\\`,
      segments: drive[2].split('\\').filter(Boolean),
    };
  }
  if (!normalized.startsWith('\\\\')) return null;
  const segments = normalized.slice(2).split('\\').filter(Boolean);
  if (segments.length < 2) return null;
  return {
    style: 'win32',
    root: `\\\\${segments[0]}\\${segments[1]}\\`,
    segments: segments.slice(2),
  };
}

function equalPart(
  left: string,
  right: string,
  style: AbsolutePathStyle,
): boolean {
  return style === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isInside(file: ParsedAbsolutePath, root: ParsedAbsolutePath): boolean {
  return (
    file.style === root.style &&
    equalPart(file.root, root.root, file.style) &&
    file.segments.length >= root.segments.length &&
    root.segments.every((segment, index) =>
      equalPart(segment, file.segments[index] ?? '', file.style),
    )
  );
}

function buildAbsolutePath(path: ParsedAbsolutePath): string {
  const separator = path.style === 'posix' ? '/' : '\\';
  return path.segments.length > 0
    ? `${path.root}${path.segments.join(separator)}`
    : path.root;
}

function parsedRoots(roots: readonly RemoteControlFileRootEntity[]): Array<{
  root: RemoteControlFileRootEntity;
  parsed: ParsedAbsolutePath;
}> {
  return roots.flatMap((root) => {
    const parsed = parseAbsolutePath(root.absolutePath);
    return parsed ? [{ root, parsed }] : [];
  });
}

function mapReferenceAcrossRoots(
  reference: SerializedFileReference,
  sourceRoots: readonly RemoteControlFileRootEntity[],
  targetRoots: readonly RemoteControlFileRootEntity[],
): SerializedFileReference {
  const file = parseAbsolutePath(reference.absolutePath);
  if (!file) return reference;
  const targets = parsedRoots(targetRoots);
  if (targets.some(({ parsed }) => isInside(file, parsed))) return reference;
  const source = parsedRoots(sourceRoots)
    .filter(({ parsed }) => isInside(file, parsed))
    .sort((a, b) => b.parsed.segments.length - a.parsed.segments.length)[0];
  if (!source) return reference;
  const target = targets.find(
    ({ root }) => root.localId === source.root.localId,
  );
  if (!target) return reference;
  return {
    ...reference,
    absolutePath: buildAbsolutePath({
      ...target.parsed,
      segments: [
        ...target.parsed.segments,
        ...file.segments.slice(source.parsed.segments.length),
      ],
    }),
  };
}

function targetCwd(
  roots: readonly RemoteControlFileRootEntity[],
): string | undefined {
  return (
    roots.find((root) => root.localId === WORKSPACE_ROOT_REPO_ID) ??
    roots.find((root) => root.label.toLowerCase() !== 'attachments') ??
    roots[0]
  )?.absolutePath;
}

function formatForCwd(absolutePath: string, cwd: string): string {
  const file = parseAbsolutePath(absolutePath);
  const root = parseAbsolutePath(cwd);
  if (!file || !root || !isInside(file, root)) return absolutePath;
  if (file.segments.length <= root.segments.length) return absolutePath;
  const separator = file.style === 'posix' ? '/' : '\\';
  return file.segments.slice(root.segments.length).join(separator);
}

export function rewriteNewTaskFileReferences(input: {
  text: string;
  fileReferences: readonly SerializedFileReference[];
  sourceRoots: readonly RemoteControlFileRootEntity[];
  targetRoots: readonly RemoteControlFileRootEntity[];
}): RewrittenNewTaskDraft {
  if (input.fileReferences.length === 0 || input.targetRoots.length === 0) {
    return { text: input.text, fileReferences: [...input.fileReferences] };
  }
  const cwd = targetCwd(input.targetRoots);
  const mapped = input.fileReferences.map((reference) =>
    mapReferenceAcrossRoots(reference, input.sourceRoots, input.targetRoots),
  );
  if (!cwd) return { text: input.text, fileReferences: mapped };

  let text = input.text;
  let cursor = 0;
  const fileReferences = mapped.map((reference) => {
    const parsedReference = parseAbsolutePath(reference.absolutePath);
    const isMappedToTarget =
      parsedReference !== null &&
      parsedRoots(input.targetRoots).some(({ parsed }) =>
        isInside(parsedReference, parsed),
      );
    const displayPath = isMappedToTarget
      ? formatForCwd(reference.absolutePath, cwd)
      : reference.displayPath;
    const match = text.indexOf(reference.displayPath, cursor);
    if (match >= 0) {
      text = `${text.slice(0, match)}${displayPath}${text.slice(
        match + reference.displayPath.length,
      )}`;
      cursor = match + displayPath.length;
    }
    return { ...reference, displayPath };
  });
  return { text, fileReferences };
}
