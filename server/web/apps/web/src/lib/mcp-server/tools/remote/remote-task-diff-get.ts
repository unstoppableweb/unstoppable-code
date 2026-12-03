import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskDiffGetInput,
  HostTaskDiffGetResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { resolveConnectedContentTarget } from './content-target';
import {
  type DiffFile,
  type DiffResult,
} from '@canopy/protocol/portable-tasks';
import type { RemoteControlDiffPayload } from '@canopy/protocol/remote-control/shell';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import type { ToolServiceOutcome } from '../../define-tool';
import type {
  HostedChangedFile,
  HostedChangedFiles,
} from '../../remotes/direct/hosted-host-operations';
import {
  toolError,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import { readDirectHost } from './direct-reads';
import {
  desktopRpcMetadata,
  openDirectSession,
  type RemoteReadTarget,
} from './target';
import { remoteNotFound } from './projection';

const SUCCESS_TEXT = 'Loaded diff.';
const MAX_DIFF_FILES = 200;
const MAX_PATCH_BYTES = 32_768;
const MAX_PATH_BYTES = 1_024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const CONTROL_CHARACTERS_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/gu;

type RemoteDiffGetInput = HostTaskDiffGetInput;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(value: string): boolean {
  return (
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !/^[A-Za-z]:/u.test(value) &&
    !CONTROL_CHARACTERS.test(value) &&
    !value.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

function isDiffHeaderPath(value: string): boolean {
  if (value === '/dev/null') return true;
  if (/\s/u.test(value) || value.includes('"')) return false;
  if (value.startsWith('a/')) return isSafeRelativePath(value.slice(2));
  if (value.startsWith('b/')) return isSafeRelativePath(value.slice(2));
  return false;
}

/** Reject path-bearing headers that cannot be unambiguously projected. */
function hasSafePatchHeaders(patch: string): boolean {
  let inHunk = false;
  let oldLinesRemaining = 0;
  let newLinesRemaining = 0;
  for (const rawLine of patch.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const startsGitHeader =
      line === 'diff --git' ||
      line.startsWith('diff --git ') ||
      line.startsWith('diff --git\t');
    if (startsGitHeader) {
      if (inHunk) return false;
      if (!line.startsWith('diff --git ')) return false;
      const paths = line.slice('diff --git '.length).split(' ');
      if (
        paths.length !== 2 ||
        paths.some((path) => path.length === 0 || !isDiffHeaderPath(path))
      ) {
        return false;
      }
      inHunk = false;
      continue;
    }

    if (inHunk) {
      if (line.startsWith('\\')) continue;
      const marker = line[0];
      if (marker === ' ') {
        oldLinesRemaining -= 1;
        newLinesRemaining -= 1;
      } else if (marker === '-') {
        oldLinesRemaining -= 1;
      } else if (marker === '+') {
        newLinesRemaining -= 1;
      } else {
        return false;
      }
      if (oldLinesRemaining < 0 || newLinesRemaining < 0) return false;
      if (oldLinesRemaining === 0 && newLinesRemaining === 0) {
        inHunk = false;
      }
      continue;
    }

    if (line.startsWith('@@')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
      if (hunk === null) return false;
      oldLinesRemaining = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLinesRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (
        !Number.isSafeInteger(oldLinesRemaining) ||
        !Number.isSafeInteger(newLinesRemaining)
      ) {
        return false;
      }
      inHunk = oldLinesRemaining > 0 || newLinesRemaining > 0;
      continue;
    }

    if (line.startsWith('---')) {
      if (!line.startsWith('--- ')) return false;
      const path = line.slice('--- '.length);
      if (!isDiffHeaderPath(path)) return false;
    } else if (line.startsWith('+++')) {
      if (!line.startsWith('+++ ')) return false;
      const path = line.slice('+++ '.length);
      if (!isDiffHeaderPath(path)) return false;
    }
  }
  // The desktop trims the patch's trailing whitespace, which drops blank
  // context lines from the end of the final hunk; those count equally against
  // both sides, so an equal shortfall is that trim, not a header problem.
  return !inHunk || oldLinesRemaining === newLinesRemaining;
}

function boundedString(value: string, max: number): string {
  let result = '';
  for (const character of value) {
    if (result.length + character.length > max) break;
    result += character;
  }
  return result;
}

function projectStatus(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const cleaned = value.replace(CONTROL_CHARACTERS_GLOBAL, '').trim();
  const bounded = boundedString(cleaned, 32);
  return /^[A-Za-z0-9!? _-]{1,32}$/u.test(bounded) ? bounded : 'unknown';
}

function nonnegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function projectFiles(diff: RemoteControlDiffPayload): {
  files: DiffFile[];
  filesTruncated: boolean;
} {
  const rawDiff: Record<string, unknown> = record(diff) ? diff : {};
  const files: DiffFile[] = [];
  let filesTruncated = rawDiff.filesTruncated === true;
  const sourceFiles = Array.isArray(diff.files) ? diff.files : [];

  for (const sourceFile of sourceFiles) {
    if (!record(sourceFile)) {
      filesTruncated = true;
      continue;
    }
    const path = sourceFile.filePath;
    if (typeof path !== 'string' || !isSafeRelativePath(path)) {
      filesTruncated = true;
      continue;
    }

    const suppliedPreviousPaths = [
      sourceFile.renamedFrom,
      sourceFile.previousPath,
    ];
    if (
      suppliedPreviousPaths.some(
        (previousPath) =>
          previousPath !== undefined &&
          previousPath !== null &&
          (typeof previousPath !== 'string' ||
            !isSafeRelativePath(previousPath)),
      )
    ) {
      filesTruncated = true;
      continue;
    }

    const previousPath =
      typeof sourceFile.previousPath === 'string'
        ? sourceFile.previousPath
        : typeof sourceFile.renamedFrom === 'string'
          ? sourceFile.renamedFrom
          : null;
    if (files.length >= MAX_DIFF_FILES) {
      filesTruncated = true;
      continue;
    }
    files.push({
      path,
      previousPath,
      status: projectStatus(sourceFile.status),
      insertions: nonnegativeInteger(sourceFile.insertions),
      deletions: nonnegativeInteger(sourceFile.deletions),
    });
  }

  return { files, filesTruncated };
}

function utf8Prefix(
  value: string,
  maxBytes: number,
): {
  value: string;
  truncated: boolean;
} {
  let prefix = '';
  let byteLength = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (byteLength + characterBytes > maxBytes) {
      return { value: prefix, truncated: true };
    }
    prefix += character;
    byteLength += characterBytes;
  }
  return { value: prefix, truncated: false };
}

/** Builds the caller's final response, so fitting measures what is returned. */
type DiffResponse = (output: DiffResult) => McpToolResult;

function outputFitsToolResult(
  output: DiffResult,
  respond: DiffResponse,
): boolean {
  return !respond(output).isError;
}

function longestFittingPatch(
  output: DiffResult,
  patchCharacters: readonly string[],
  respond: DiffResponse,
): DiffResult | null {
  let low = 0;
  let high = patchCharacters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate: DiffResult = {
      ...output,
      patch: patchCharacters.slice(0, middle).join(''),
      patchTruncated: output.patchTruncated || middle < patchCharacters.length,
    };
    if (outputFitsToolResult(candidate, respond)) low = middle;
    else high = middle - 1;
  }
  const candidate: DiffResult = {
    ...output,
    patch: patchCharacters.slice(0, low).join(''),
    patchTruncated: output.patchTruncated || low < patchCharacters.length,
  };
  return outputFitsToolResult(candidate, respond) ? candidate : null;
}

/** Reserve the actual serialized MCP envelope, including JSON escaping. */
function fitToolResult(
  output: DiffResult,
  respond: DiffResponse,
): DiffResult | null {
  if (outputFitsToolResult(output, respond)) return output;

  const patchCharacters = Array.from(output.patch);
  const patchFit = longestFittingPatch(output, patchCharacters, respond);
  if (patchFit !== null) return patchFit;

  const withoutPatch: DiffResult = {
    ...output,
    patch: '',
    patchTruncated: output.patchTruncated || output.patch.length > 0,
  };
  let low = 0;
  let high = withoutPatch.files.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate: DiffResult = {
      ...withoutPatch,
      files: withoutPatch.files.slice(0, middle),
      filesTruncated: true,
    };
    if (outputFitsToolResult(candidate, respond)) low = middle;
    else high = middle - 1;
  }
  const boundedRoster: DiffResult = {
    ...withoutPatch,
    files: withoutPatch.files.slice(0, low),
    filesTruncated: output.filesTruncated || low < output.files.length,
  };
  if (!outputFitsToolResult(boundedRoster, respond)) return null;
  return (
    longestFittingPatch(boundedRoster, patchCharacters, respond) ??
    boundedRoster
  );
}

function multiRepositoryUnsupported(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'capability_missing',
      'Diffs for projects with several repositories are not available yet.',
    ),
  };
}

type DirectDiffSource = DiffResult['diffSource'];

function refusedByComputer(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    // Not a listed path (CAN-8720), or an ignored file (CAN-8685).
    (error.code === 'input.not_accepted' ||
      error.code === 'input.remote_ignored_file_refused')
  );
}

/** The roster `readDiff` lists for a source; combined lets uncommitted win. */
function directRoster(
  files: HostedChangedFiles,
  source: DirectDiffSource,
): HostedChangedFile[] {
  if (source === 'uncommitted') return [...files.uncommitted];
  if (source === 'committed') return [...files.committed];
  const merged = new Map<string, HostedChangedFile>();
  for (const file of files.committed) merged.set(file.path, file);
  for (const file of files.uncommitted) merged.set(file.path, file);
  return Array.from(merged.values()).sort((left, right) =>
    left.path.localeCompare(right.path),
  );
}

/**
 * A direct remote's worktree diff, composed from the computer's changed-file
 * list (`activity:changed-files`) and one file's diff at a time
 * (`activity:file-diff` through `diff.read`), with the same bounds the Portal
 * read applies: at most {@link MAX_DIFF_FILES} files and
 * {@link MAX_PATCH_BYTES} of patch. File patches are read in roster order
 * only until the patch bound is reached, and a file whose patch headers
 * cannot be projected safely is left out and marks the patch truncated.
 */
async function directDiffGet(
  input: RemoteDiffGetInput,
  target: RemoteReadTarget,
  localWorktreeId: string,
  respond: DiffResponse,
): Promise<ToolServiceOutcome<DiffResult>> {
  const worktree = {
    projectId: target.localWorkspaceId,
    worktreeId: localWorktreeId,
  };
  const read = await readDirectHost(
    () => openDirectSession(target.remote),
    async (session) => {
      const snapshot = await session.client.query('session.snapshot', {
        workspaceLocalId: target.localWorkspaceId,
      });
      const workspace = snapshot.workspaces.find(
        (candidate) => candidate.localId === target.localWorkspaceId,
      );
      if (workspace?.type === 'multi-repo') return null;
      const roster = directRoster(
        await session.host.changedFiles(worktree),
        input.diffSource,
      );
      const patches: string[] = [];
      let patchBytes = 0;
      let patchTruncated = false;
      for (const file of roster.slice(0, MAX_DIFF_FILES)) {
        if (patchBytes >= MAX_PATCH_BYTES) {
          patchTruncated = true;
          break;
        }
        if (file.binary === true) continue;
        // A file the computer refuses to show remotely (CAN-8720) is left
        // out and marks the patch truncated; any other failure still fails.
        const diff = await session.client
          .query('diff.read', {
            workspaceId: target.localWorkspaceId,
            worktreeId: localWorktreeId,
            path: file.path,
            source: input.diffSource,
            ...(file.repoId === undefined ? {} : { repoId: file.repoId }),
          })
          .catch((error: unknown) => {
            if (refusedByComputer(error)) return null;
            throw error;
          });
        if (diff === null) {
          patchTruncated = true;
          continue;
        }
        if (diff.oversized === true) patchTruncated = true;
        const patch = diff.patch ?? '';
        if (patch.length === 0) continue;
        if (!hasSafePatchHeaders(patch)) {
          patchTruncated = true;
          continue;
        }
        patches.push(patch);
        patchBytes += Buffer.byteLength(patch, 'utf8');
      }
      return { roster, patch: patches.join(''), patchTruncated };
    },
  );
  if (!read.ok) return read;
  if (read.value === null) return multiRepositoryUnsupported();
  const repliedAt = new Date();
  const { roster, patch, patchTruncated } = read.value;
  const projectedFiles = projectFiles({
    workspaceLocalId: target.localWorkspaceId,
    worktreeLocalId: localWorktreeId,
    files: roster.map((file) => ({
      filePath: file.path,
      status: file.status,
      insertions: file.insertions,
      deletions: file.deletions,
      ...(file.previousPath === undefined
        ? {}
        : { previousPath: file.previousPath }),
    })),
  });
  const boundedPatch = utf8Prefix(patch, MAX_PATCH_BYTES);
  const output: DiffResult = {
    projectId: target.projectId,
    worktreeId: target.worktreeId ?? input.taskId,
    diffSource: input.diffSource,
    files: projectedFiles.files,
    filesTruncated: projectedFiles.filesTruncated,
    patch: boundedPatch.value,
    patchTruncated: patchTruncated || boundedPatch.truncated,
    rangeLabel: null,
    ...desktopRpcMetadata(null, repliedAt),
  };
  const boundedOutput = fitToolResult(output, respond);
  if (boundedOutput === null) {
    return {
      ok: false,
      error: toolError(
        'resource_exhausted',
        'The diff result is larger than this server returns in one call.',
      ),
    };
  }
  return { ok: true, output: boundedOutput, text: SUCCESS_TEXT };
}

async function runDiffGet(
  input: RemoteDiffGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  respond: DiffResponse = (output) => toolSuccessResult(output, SUCCESS_TEXT),
): Promise<ToolServiceOutcome<DiffResult>> {
  try {
    const resolved = await resolveConnectedContentTarget(
      context,
      input,
      remote,
      true,
    );
    if (!resolved.ok) return resolved;
    const { target } = resolved;
    const localWorktreeId = target.localWorktreeId;
    if (localWorktreeId === null) return remoteNotFound();
    return await directDiffGet(input, target, localWorktreeId, respond);
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'The diff could not be loaded.'),
    };
  }
}

export const connectedTaskDiffGetRoute: ConnectedHostRoute<
  HostTaskDiffGetInput,
  HostTaskDiffGetResult
> = {
  connected: async (input, context, remote) => {
    const project = (output: DiffResult): HostTaskDiffGetResult => ({
      ...output,
      host: input.host,
      files: output.files.map((file) => ({ ...file, host: input.host })),
      ...projectContentMetadata(output),
    });
    const outcome = await runDiffGet(input, context, remote, (output) =>
      toolSuccessResult(project(output), SUCCESS_TEXT),
    );
    if (!outcome.ok) return outcome;
    return { ok: true, output: project(outcome.output), text: outcome.text };
  },
};
