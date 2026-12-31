import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type FileReference,
  type RepoFileIndex,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isPluginMentionReference } from '@canopy/desktop-shared/lib/plugin-mention';

type AbsolutePathStyle = 'posix' | 'win32';

interface ParsedAbsolutePath {
  style: AbsolutePathStyle;
  root: string;
  segments: string[];
}

function normalizePathSeparators(
  pathValue: string,
  style: AbsolutePathStyle,
): string {
  if (style === 'posix') {
    return pathValue;
  }
  return pathValue.split('/').join('\\');
}

function parsePosixAbsolutePath(pathValue: string): ParsedAbsolutePath | null {
  if (!pathValue.startsWith('/')) {
    return null;
  }
  return {
    style: 'posix',
    root: '/',
    segments: pathValue.split('/').filter(Boolean),
  };
}

function parseWindowsAbsolutePath(
  pathValue: string,
): ParsedAbsolutePath | null {
  const normalized = normalizePathSeparators(pathValue, 'win32');
  const driveLetterMatch = /^([A-Za-z]:)\\?(.*)$/.exec(normalized);
  if (driveLetterMatch) {
    const [, driveLetter, remainder] = driveLetterMatch;
    if (!normalized.startsWith(`${driveLetter}\\`)) {
      return null;
    }
    return {
      style: 'win32',
      root: `${driveLetter.toUpperCase()}\\`,
      segments: remainder.split('\\').filter(Boolean),
    };
  }

  if (!normalized.startsWith('\\\\')) {
    return null;
  }
  const uncSegments = normalized.slice(2).split('\\').filter(Boolean);
  if (uncSegments.length < 2) {
    return null;
  }
  return {
    style: 'win32',
    root: `\\\\${uncSegments[0]}\\${uncSegments[1]}\\`,
    segments: uncSegments.slice(2),
  };
}

function parseAbsolutePath(pathValue: string): ParsedAbsolutePath | null {
  return (
    parsePosixAbsolutePath(pathValue) ?? parseWindowsAbsolutePath(pathValue)
  );
}

function equalPathPart(
  left: string,
  right: string,
  style: AbsolutePathStyle,
): boolean {
  if (style === 'win32') {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function buildAbsolutePath(parsedPath: ParsedAbsolutePath): string {
  if (parsedPath.segments.length === 0) {
    return parsedPath.root;
  }
  const separator = parsedPath.style === 'posix' ? '/' : '\\';
  return `${parsedPath.root}${parsedPath.segments.join(separator)}`;
}

function getParentDirectory(pathValue: string): string {
  const parsedPath = parseAbsolutePath(pathValue);
  if (!parsedPath) {
    return '.';
  }
  if (parsedPath.segments.length === 0) {
    return parsedPath.root;
  }
  return buildAbsolutePath({
    ...parsedPath,
    segments: parsedPath.segments.slice(0, -1),
  });
}

export function formatFileReferencePath(
  absolutePath: string,
  cwd: string | undefined,
): string {
  if (!cwd) {
    return absolutePath;
  }
  const absoluteFilePath = parseAbsolutePath(absolutePath);
  const absoluteCwd = parseAbsolutePath(cwd);
  if (!absoluteFilePath || !absoluteCwd) {
    return absolutePath;
  }
  if (absoluteFilePath.style !== absoluteCwd.style) {
    return absolutePath;
  }
  if (
    !equalPathPart(
      absoluteFilePath.root,
      absoluteCwd.root,
      absoluteFilePath.style,
    )
  ) {
    return absolutePath;
  }
  if (absoluteFilePath.segments.length <= absoluteCwd.segments.length) {
    return absolutePath;
  }
  const isInsideCwd = absoluteCwd.segments.every((segment, index) =>
    equalPathPart(
      segment,
      absoluteFilePath.segments[index] ?? '',
      absoluteFilePath.style,
    ),
  );
  if (!isInsideCwd) {
    return absolutePath;
  }
  const separator = absoluteFilePath.style === 'posix' ? '/' : '\\';
  return absoluteFilePath.segments
    .slice(absoluteCwd.segments.length)
    .join(separator);
}

export function getCwdFromFileIndex(
  repos: RepoFileIndex[],
  selectedRepoId: string | undefined,
): string | undefined {
  if (selectedRepoId && selectedRepoId !== WORKSPACE_ROOT_REPO_ID) {
    return repos.find((repo) => repo.repoId === selectedRepoId)?.absolutePath;
  }
  const workspaceRoot = repos.find(
    (repo) => repo.rootKind === 'workspace-root',
  );
  if (workspaceRoot) return workspaceRoot.absolutePath;
  const gitRepo = repos.find((repo) => repo.rootKind === 'git-repo');
  if (gitRepo) return gitRepo.absolutePath;
  const managedWorkspaceRoot = repos.find(
    (repo) =>
      repo.rootKind === 'standalone' &&
      (repo.repoId === COWORK_WORKSPACE_FILE_ROOT_ID ||
        isBotProjectId(repo.repoId)),
  );
  if (managedWorkspaceRoot) return managedWorkspaceRoot.absolutePath;
  const standaloneRoot = repos.find(
    (repo) => repo.rootKind === 'standalone' || repo.rootKind === 'attachments',
  );
  if (standaloneRoot) return getParentDirectory(standaloneRoot.absolutePath);
  return undefined;
}

export interface RewrittenFileReferences {
  text: string;
  fileReferences: FileReference[];
}

export function rewriteFileReferencesForTargetCwd(
  fileReferences: FileReference[],
  targetCwd: string,
): FileReference[] {
  const parsedTarget = parseAbsolutePath(targetCwd);
  if (!parsedTarget) {
    return fileReferences;
  }
  return fileReferences.map((reference) => {
    const parsedFile = parseAbsolutePath(reference.absolutePath);
    if (!parsedFile || parsedFile.style !== parsedTarget.style) {
      return reference;
    }

    const insideTarget =
      equalPathPart(parsedFile.root, parsedTarget.root, parsedFile.style) &&
      parsedFile.segments.length >= parsedTarget.segments.length &&
      parsedTarget.segments.every((segment, index) =>
        equalPathPart(
          segment,
          parsedFile.segments[index] ?? '',
          parsedFile.style,
        ),
      );
    if (insideTarget) {
      return reference;
    }

    if (reference.repoName) {
      return reference;
    }
    if (parseAbsolutePath(reference.displayPath)) {
      return reference;
    }

    const separator = parsedFile.style === 'posix' ? '/' : '\\';
    const displaySegments = normalizePathSeparators(
      reference.displayPath,
      parsedFile.style,
    )
      .split(separator)
      .filter(Boolean);
    if (
      displaySegments.length === 0 ||
      displaySegments.length > parsedFile.segments.length ||
      displaySegments.some((segment) => segment === '.' || segment === '..')
    ) {
      return reference;
    }
    const absoluteTail = parsedFile.segments.slice(-displaySegments.length);
    const suffixMatches = displaySegments.every((segment, index) =>
      equalPathPart(segment, absoluteTail[index] ?? '', parsedFile.style),
    );
    if (!suffixMatches) {
      return reference;
    }

    return {
      ...reference,
      absolutePath: buildAbsolutePath({
        ...parsedTarget,
        segments: [...parsedTarget.segments, ...displaySegments],
      }),
    };
  });
}

function isInsideRoot(
  parsedFile: ParsedAbsolutePath,
  parsedRoot: ParsedAbsolutePath,
): boolean {
  return (
    parsedFile.style === parsedRoot.style &&
    equalPathPart(parsedFile.root, parsedRoot.root, parsedFile.style) &&
    parsedFile.segments.length >= parsedRoot.segments.length &&
    parsedRoot.segments.every((segment, index) =>
      equalPathPart(
        segment,
        parsedFile.segments[index] ?? '',
        parsedFile.style,
      ),
    )
  );
}

export function rewriteFilePathRoot(
  filePath: string,
  rewrites: readonly { readonly fromRoot: string; readonly toRoot: string }[],
): string {
  const parsedFile = parseAbsolutePath(filePath);
  if (!parsedFile || parsedFile.segments.includes('..')) return filePath;
  const [match] = rewrites
    .flatMap(({ fromRoot, toRoot }) => {
      const from = parseAbsolutePath(fromRoot);
      const to = parseAbsolutePath(toRoot);
      return from && to && isInsideRoot(parsedFile, from) ? [{ from, to }] : [];
    })
    .sort((a, b) => b.from.segments.length - a.from.segments.length);
  if (!match) return filePath;
  return buildAbsolutePath({
    ...match.to,
    segments: [
      ...match.to.segments,
      ...parsedFile.segments.slice(match.from.segments.length),
    ],
  });
}

export function rewriteFileReferencesAcrossRepoRoots(
  fileReferences: FileReference[],
  sourceRepos: readonly RepoFileIndex[],
  targetRepos: readonly RepoFileIndex[],
): FileReference[] {
  if (sourceRepos.length === 0 || targetRepos.length === 0) {
    return fileReferences;
  }
  const parsedSources = sourceRepos
    .map((repo) => ({ repo, parsed: parseAbsolutePath(repo.absolutePath) }))
    .filter(
      (entry): entry is { repo: RepoFileIndex; parsed: ParsedAbsolutePath } =>
        entry.parsed !== null,
    );
  const parsedTargets = targetRepos
    .map((repo) => ({ repo, parsed: parseAbsolutePath(repo.absolutePath) }))
    .filter(
      (entry): entry is { repo: RepoFileIndex; parsed: ParsedAbsolutePath } =>
        entry.parsed !== null,
    );
  if (parsedSources.length === 0 || parsedTargets.length === 0) {
    return fileReferences;
  }

  return fileReferences.map((reference) => {
    const parsedFile = parseAbsolutePath(reference.absolutePath);
    if (!parsedFile) {
      return reference;
    }
    if (parsedTargets.some(({ parsed }) => isInsideRoot(parsedFile, parsed))) {
      return reference;
    }
    const sourceMatch = parsedSources
      .filter(({ parsed }) => isInsideRoot(parsedFile, parsed))
      .sort((a, b) => b.parsed.segments.length - a.parsed.segments.length)[0];
    if (!sourceMatch) {
      return reference;
    }
    const targetMatch = parsedTargets.find(
      ({ repo }) => repo.repoId === sourceMatch.repo.repoId,
    );
    if (!targetMatch) {
      return reference;
    }
    return {
      ...reference,
      absolutePath: buildAbsolutePath({
        ...targetMatch.parsed,
        segments: [
          ...targetMatch.parsed.segments,
          ...parsedFile.segments.slice(sourceMatch.parsed.segments.length),
        ],
      }),
    };
  });
}

export function rewriteFileReferencesForCwd(
  text: string,
  fileReferences: FileReference[],
  cwd: string | undefined,
): RewrittenFileReferences {
  if (!cwd || fileReferences.length === 0) {
    return { text, fileReferences };
  }
  let rewrittenText = text;
  let cursor = 0;
  const rewrittenReferences: FileReference[] = [];
  for (const reference of fileReferences) {
    if (isPluginMentionReference(reference)) {
      rewrittenReferences.push(reference);
      continue;
    }
    const newPath = formatFileReferencePath(reference.absolutePath, cwd);
    const idx = rewrittenText.indexOf(reference.displayPath, cursor);
    if (idx === -1) {
      rewrittenReferences.push({ ...reference, displayPath: newPath });
      continue;
    }
    if (newPath !== reference.displayPath) {
      rewrittenText =
        rewrittenText.slice(0, idx) +
        newPath +
        rewrittenText.slice(idx + reference.displayPath.length);
    }
    cursor = idx + newPath.length;
    rewrittenReferences.push({ ...reference, displayPath: newPath });
  }
  return { text: rewrittenText, fileReferences: rewrittenReferences };
}
