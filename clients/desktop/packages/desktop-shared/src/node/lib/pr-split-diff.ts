import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import type {
  DiffFileEntry,
  DiffHunk,
  FileChangeKind,
  PrDiffSnapshot,
  SplitPlanChild,
} from '../../types/github';
import { getGitExecutableCommand } from '../../lib/git-executable';

const PREVIEW_MAX_CHARS = 400;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024 * 64;

export interface GitRunner {
  run(args: string[], cwd: string): Promise<string>;
}

const execFileAsync = promisify(execFile);

const defaultGitRunner: GitRunner = {
  async run(args: string[], cwd: string): Promise<string> {
    const { stdout } = await execFileAsync(
      getGitExecutableCommand(process.env),
      args,
      {
        cwd,
        env: getEnhancedEnv({ environment: { runtime: 'canopy' } }),
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        windowsHide: process.platform === 'win32',
      },
    );
    return stdout;
  },
};

interface HunkHeaderRange {
  oldStart: number;
  oldCount: number;
  oldCountExplicit: boolean;
  newStart: number;
  newCount: number;
  newCountExplicit: boolean;
  context: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function parseHunkHeader(header: string): HunkHeaderRange | null {
  const match = HUNK_HEADER_RE.exec(header);
  if (!match) {
    return null;
  }
  const [, oldStartStr, oldCountStr, newStartStr, newCountStr, context] = match;
  return {
    oldStart: Number.parseInt(oldStartStr, 10),
    oldCount: oldCountStr === undefined ? 1 : Number.parseInt(oldCountStr, 10),
    oldCountExplicit: oldCountStr !== undefined,
    newStart: Number.parseInt(newStartStr, 10),
    newCount: newCountStr === undefined ? 1 : Number.parseInt(newCountStr, 10),
    newCountExplicit: newCountStr !== undefined,
    context: context ?? '',
  };
}

function isCoreChangeLine(line: string): boolean {
  if (line.startsWith('\\')) {
    return false;
  }
  return line.startsWith('+') || line.startsWith('-');
}

export function computeHunkIdentity(bodyLines: string[]): string {
  const coreLines = bodyLines.filter(isCoreChangeLine);
  return createHash('sha256').update(coreLines.join('\n')).digest('hex');
}

function extractCoreLines(bodyLines: string[]): string[] {
  const core: string[] = [];
  let lastWasCore = false;
  for (const line of bodyLines) {
    if (isCoreChangeLine(line)) {
      core.push(line);
      lastWasCore = true;
    } else if (line.startsWith('\\') && lastWasCore) {
      core.push(line);
      lastWasCore = false;
    } else {
      lastWasCore = false;
    }
  }
  return core;
}

function buildPreview(header: string, bodyLines: string[]): string {
  const text = [header, ...bodyLines].join('\n');
  return text.length > PREVIEW_MAX_CHARS
    ? text.slice(0, PREVIEW_MAX_CHARS)
    : text;
}

interface RawHunk {
  header: string;
  bodyLines: string[];
}

function additionsAndDeletions(bodyLines: string[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of bodyLines) {
    if (line.startsWith('\\')) {
      continue;
    }
    if (line.startsWith('+')) {
      additions += 1;
    } else if (line.startsWith('-')) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

function finalizeHunks(rawHunks: RawHunk[], file: string): DiffHunk[] {
  const occurrenceCounts = new Map<string, number>();
  return rawHunks.map((raw, hunkIndex) => {
    const contentHash = computeHunkIdentity(raw.bodyLines);
    const occurrenceIndex = occurrenceCounts.get(contentHash) ?? 0;
    occurrenceCounts.set(contentHash, occurrenceIndex + 1);
    const { additions, deletions } = additionsAndDeletions(raw.bodyLines);
    const hunk: DiffHunk = {
      file,
      hunkIndex,
      header: raw.header,
      contentHash,
      coreLines: extractCoreLines(raw.bodyLines),
      occurrenceIndex,
      additions,
      deletions,
      preview: buildPreview(raw.header, raw.bodyLines),
    };
    return hunk;
  });
}

interface FileSection {
  headerLine: string;
  lines: string[];
}

function splitIntoFileSections(diffText: string): FileSection[] {
  const lines = diffText.split('\n');
  const sections: FileSection[] = [];
  let current: FileSection | null = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) {
        sections.push(current);
      }
      current = { headerLine: line, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) {
    sections.push(current);
  }
  return sections;
}

const DIFF_GIT_RE = /^diff --git a\/(.+) b\/(.+)$/;

function pathsFromDiffGit(headerLine: string): {
  aPath: string;
  bPath: string;
} {
  const match = DIFF_GIT_RE.exec(headerLine);
  if (match) {
    return { aPath: match[1], bPath: match[2] };
  }
  return { aPath: '', bPath: '' };
}

function parseFileSection(section: FileSection): DiffFileEntry {
  const { aPath, bPath } = pathsFromDiffGit(section.headerLine);

  let kind: FileChangeKind = 'modified';
  let isBinary = false;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let path = bPath;
  let oldPath: string | undefined;

  const rawHunks: RawHunk[] = [];
  let currentHunk: RawHunk | null = null;

  for (const line of section.lines) {
    if (line.startsWith('@@')) {
      const parsed = parseHunkHeader(line);
      if (parsed) {
        if (currentHunk) {
          rawHunks.push(currentHunk);
        }
        currentHunk = { header: line, bodyLines: [] };
        continue;
      }
    }

    if (currentHunk) {
      if (
        line.startsWith(' ') ||
        line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith('\\')
      ) {
        currentHunk.bodyLines.push(line);
        continue;
      }
      rawHunks.push(currentHunk);
      currentHunk = null;
    }

    if (line.startsWith('new file mode ')) {
      kind = 'added';
    } else if (line.startsWith('deleted file mode ')) {
      kind = 'deleted';
    } else if (line.startsWith('rename from ')) {
      kind = 'renamed';
      renameFrom = line.slice('rename from '.length);
    } else if (line.startsWith('rename to ')) {
      kind = 'renamed';
      renameTo = line.slice('rename to '.length);
    } else if (line.startsWith('copy from ')) {
      renameFrom = line.slice('copy from '.length);
    } else if (line.startsWith('copy to ')) {
      renameTo = line.slice('copy to '.length);
    } else if (
      line.startsWith('Binary files ') ||
      line === 'GIT binary patch'
    ) {
      isBinary = true;
    } else if (line.startsWith('--- ')) {
      const value = line.slice('--- '.length);
      if (value !== '/dev/null' && value.startsWith('a/')) {
        oldPath = value.slice('a/'.length);
      }
    } else if (line.startsWith('+++ ')) {
      const value = line.slice('+++ '.length);
      if (value !== '/dev/null' && value.startsWith('b/')) {
        path = value.slice('b/'.length);
      }
    }
  }

  if (currentHunk) {
    rawHunks.push(currentHunk);
  }

  if (kind === 'renamed') {
    oldPath = renameFrom ?? oldPath ?? (aPath || undefined);
    if (renameTo) {
      path = renameTo;
    }
  } else if (oldPath === path) {
    oldPath = undefined;
  }

  if (isBinary) {
    return {
      path,
      oldPath: kind === 'renamed' ? oldPath : undefined,
      kind,
      isBinary: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  const hunks = finalizeHunks(rawHunks, path);
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    additions += hunk.additions;
    deletions += hunk.deletions;
  }

  return {
    path,
    oldPath: kind === 'renamed' ? oldPath : undefined,
    kind,
    isBinary: false,
    additions,
    deletions,
    hunks,
  };
}

export function parseUnifiedDiff(diffText: string): DiffFileEntry[] {
  if (!diffText.trim()) {
    return [];
  }
  return splitIntoFileSections(diffText).map(parseFileSection);
}

export interface HunkRun {
  header: string;
  bodyLines: string[];
  ownerHunkIndex: number;
}

export type RunMatchResult =
  | { ok: true; runs: HunkRun[] }
  | {
      ok: false;
      reason: 'unmatched-run' | 'ambiguous-run';
      detail: string;
      file: string;
      runHeader: string;
    };

function coreSequence(bodyLines: string[]): string[] {
  return bodyLines.filter(isCoreChangeLine);
}

function findContiguous(
  haystack: string[],
  needle: string[],
  fromOffset: number,
): number {
  if (needle.length === 0) {
    return fromOffset <= haystack.length ? fromOffset : -1;
  }
  const lastStart = haystack.length - needle.length;
  for (let start = fromOffset; start <= lastStart; start += 1) {
    let matched = true;
    for (let i = 0; i < needle.length; i += 1) {
      if (haystack[start + i] !== needle[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return start;
    }
  }
  return -1;
}

export function matchRunsToOriginalHunks(
  recomputedFileDiffU0: DiffFileEntry,
  originalFile: DiffFileEntry,
): RunMatchResult {
  const file = originalFile.path;
  const originalCoreSequences = originalFile.hunks.map((h) =>
    coreSequence(h.coreLines),
  );

  let cursorHunk = 0;
  let cursorOffset = 0;

  const runs: HunkRun[] = [];

  for (const runHunk of recomputedFileDiffU0.hunks) {
    const runBody = runHunk.coreLines;
    const runCore = coreSequence(runBody);

    let matched = false;
    for (
      let hunkIdx = cursorHunk;
      hunkIdx < originalCoreSequences.length;
      hunkIdx += 1
    ) {
      const startOffset = hunkIdx === cursorHunk ? cursorOffset : 0;
      const original = originalCoreSequences[hunkIdx];
      const at = findContiguous(original, runCore, startOffset);
      if (at !== -1) {
        runs.push({
          header: runHunk.header,
          bodyLines: runBody,
          ownerHunkIndex: hunkIdx,
        });
        cursorHunk = hunkIdx;
        cursorOffset = at + runCore.length;
        matched = true;
        break;
      }
    }

    if (!matched) {
      if (spansTwoOriginalHunks(originalCoreSequences, runCore, cursorHunk)) {
        return {
          ok: false,
          reason: 'ambiguous-run',
          detail: `Recomputed run ${runHunk.header} spans two original hunks in ${file}`,
          file,
          runHeader: runHunk.header,
        };
      }
      return {
        ok: false,
        reason: 'unmatched-run',
        detail: `Recomputed run ${runHunk.header} matched no original hunk in ${file}`,
        file,
        runHeader: runHunk.header,
      };
    }
  }

  return { ok: true, runs };
}

function spansTwoOriginalHunks(
  originalCoreSequences: string[][],
  runCore: string[],
  fromHunk: number,
): boolean {
  if (runCore.length < 2) {
    return false;
  }
  for (
    let hunkIdx = fromHunk;
    hunkIdx < originalCoreSequences.length - 1;
    hunkIdx += 1
  ) {
    const first = originalCoreSequences[hunkIdx];
    const second = originalCoreSequences[hunkIdx + 1];
    for (let split = 1; split < runCore.length; split += 1) {
      const prefix = runCore.slice(0, split);
      const suffix = runCore.slice(split);
      if (
        endsWithSequence(first, prefix) &&
        startsWithSequence(second, suffix)
      ) {
        return true;
      }
    }
  }
  return false;
}

function endsWithSequence(haystack: string[], suffix: string[]): boolean {
  if (suffix.length > haystack.length) {
    return false;
  }
  const offset = haystack.length - suffix.length;
  for (let i = 0; i < suffix.length; i += 1) {
    if (haystack[offset + i] !== suffix[i]) {
      return false;
    }
  }
  return true;
}

function startsWithSequence(haystack: string[], prefix: string[]): boolean {
  if (prefix.length > haystack.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (haystack[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

export function buildPatchFromRuns(
  path: string,
  oldPath: string | undefined,
  selected: HunkRun[],
): string {
  const lines: string[] = [];
  lines.push(`--- a/${oldPath ?? path}`);
  lines.push(`+++ b/${path}`);

  let cumulativeDelta = 0;
  for (const run of selected) {
    const parsed = parseHunkHeader(run.header);
    if (!parsed) {
      lines.push(run.header);
      for (const body of run.bodyLines) {
        lines.push(body);
      }
      continue;
    }

    const { additions, deletions } = additionsAndDeletions(run.bodyLines);

    let newStart: number;
    if (parsed.newCount === 0) {
      newStart = parsed.oldStart + cumulativeDelta - 1;
    } else if (parsed.oldCount === 0) {
      newStart = parsed.oldStart + cumulativeDelta + 1;
    } else {
      newStart = parsed.oldStart + cumulativeDelta;
    }

    const oldRange = formatRange(
      parsed.oldStart,
      parsed.oldCount,
      parsed.oldCountExplicit,
    );
    const newRange = formatRange(
      newStart,
      parsed.newCount,
      parsed.newCountExplicit,
    );
    const context = parsed.context;
    lines.push(`@@ -${oldRange} +${newRange} @@${context}`);
    for (const body of run.bodyLines) {
      lines.push(body);
    }

    cumulativeDelta += additions - deletions;
  }

  return `${lines.join('\n')}\n`;
}

function formatRange(start: number, count: number, explicit: boolean): string {
  if (count === 1 && !explicit) {
    return `${start}`;
  }
  return `${start},${count}`;
}

export interface CarveFilePlan {
  wholeFiles: { path: string; kind: FileChangeKind; oldPath?: string }[];
  hunkFiles: { path: string; ownedHunkIndices: number[] }[];
}

export function planChildCarve(
  child: SplitPlanChild,
  snapshot: PrDiffSnapshot,
): CarveFilePlan {
  const byPath = new Map<string, DiffFileEntry>();
  for (const file of snapshot.files) {
    byPath.set(file.path, file);
  }

  const wholeFiles: CarveFilePlan['wholeFiles'] = [];
  const hunkFiles: CarveFilePlan['hunkFiles'] = [];

  for (const change of child.changes) {
    const entry = byPath.get(change.file);
    const kind: FileChangeKind = entry?.kind ?? 'modified';
    const oldPath = entry?.oldPath;
    const isBinary = entry?.isBinary ?? false;

    if (change.hunks === 'all' || isBinary || kind !== 'modified') {
      wholeFiles.push({ path: change.file, kind, oldPath });
      continue;
    }

    hunkFiles.push({
      path: change.file,
      ownedHunkIndices: [...change.hunks],
    });
  }

  return { wholeFiles, hunkFiles };
}

interface GitRunnerOption {
  run: (args: string[], cwd?: string) => Promise<string>;
}

function resolveRunner(options?: {
  run?: GitRunnerOption['run'];
}): (args: string[], cwd: string) => Promise<string> {
  if (options?.run) {
    const provided = options.run;
    return (args: string[], cwd: string): Promise<string> =>
      provided(args, cwd);
  }
  return (args: string[], cwd: string): Promise<string> =>
    defaultGitRunner.run(args, cwd);
}

export async function computeChildBaseDiffU0(
  repoPath: string,
  childBaseRef: string,
  headSha: string,
  paths: string[],
  options?: { run?: GitRunnerOption['run'] },
): Promise<DiffFileEntry[]> {
  const run = resolveRunner(options);
  const output = await run(
    [
      'diff',
      '--no-renames',
      '--unified=0',
      childBaseRef,
      headSha,
      '--',
      ...paths,
    ],
    repoPath,
  );
  return parseUnifiedDiff(output);
}
