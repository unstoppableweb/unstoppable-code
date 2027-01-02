import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  resolve,
  sep,
} from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { ApprovalPathReading } from '@canopy/protocol/approval-policy';
import type { ApprovalCheck } from '../../types';
import {
  recursiveForcedRemoveOperations,
  commandPathOperations,
} from '../../lib/approval-engine';
import {
  agentPathSpellings,
  hasUnclearSpelling,
  resolveExistingAncestorPath as resolvePath,
  isPathCaseInsensitiveAt,
} from './paths';
import { projectRunFileReadings } from './project-run-file-links';

const MAX_LINK_HOPS = 8;
const MAX_DANGLING_DETOURS = 64;

interface SessionEntries {
  names: string[];
  startTargets: Map<string, string>;
}

interface LinkWalk {
  realFolder: (folder: string) => Promise<string | undefined>;
  detour: () => boolean;
}

export interface CanonicalApprovalCheck {
  check: ApprovalCheck;
  workspaceRoot?: string;
  pathCaseInsensitive?: boolean;
}

function expandDestructiveOperandTilde(
  operand: string,
  effectiveCwd: string,
): string | undefined {
  if (operand === '~' || operand.startsWith('~/')) {
    return join(homedir(), operand.slice(2));
  }
  if (operand === '~+' || operand.startsWith('~+/')) {
    return join(effectiveCwd, operand.slice(3));
  }
  if (operand === '~-' || operand.startsWith('~-/')) {
    return undefined;
  }
  if (operand.startsWith('~')) {
    const separatorIndex = operand.indexOf('/');
    const username = operand.slice(
      1,
      separatorIndex < 0 ? operand.length : separatorIndex,
    );
    let currentUsername: string;
    try {
      currentUsername = userInfo().username;
    } catch {
      return undefined;
    }
    if (username !== currentUsername) {
      return undefined;
    }
    const suffix = separatorIndex < 0 ? '' : operand.slice(separatorIndex + 1);
    return suffix ? join(homedir(), suffix) : homedir();
  }
  return operand;
}

export function createApprovalCanonicalizer(
  workspaceRootPath: string,
  protectedPaths: () => Promise<string[]>,
  resolveExistingAncestorPathFrom = resolvePath,
  pathCaseInsensitiveAt = isPathCaseInsensitiveAt,
  writeOnlyPaths: () => Promise<string[]> = () => Promise.resolve([]),
  originals: {
    fileWrite: () => string[];
    writeOnly: () => string[];
  } = { fileWrite: () => [], writeOnly: () => [] },
): {
  canonicalizeCheck: (check: ApprovalCheck) => Promise<CanonicalApprovalCheck>;
  canonicalProtectedFileWritePaths: () => Promise<string[]>;
  canonicalProtectedFileWriteOnlyPaths: () => Promise<string[]>;
} {
  let canonicalWorkspaceRootPromise: Promise<string | undefined> | undefined;
  let canonicalProtectedRootsPromise: Promise<string[]> | undefined;
  let canonicalProtectedFileWritePathsPromise:
    | Promise<SessionEntries>
    | undefined;
  let canonicalProtectedFileWriteOnlyPathsPromise:
    | Promise<SessionEntries>
    | undefined;
  let fileWriteOriginals: Promise<SessionEntries> | undefined;
  let writeOnlyOriginals: Promise<SessionEntries> | undefined;
  let pathCaseInsensitivePromise: Promise<boolean> | undefined;

  function resolveExistingAncestorPath(
    inputPath: string,
    basePath = workspaceRootPath,
  ): Promise<string | undefined> {
    return resolveExistingAncestorPathFrom(inputPath, basePath);
  }

  function canonicalWorkspaceRoot(): Promise<string | undefined> {
    canonicalWorkspaceRootPromise ??=
      resolveExistingAncestorPath(workspaceRootPath);
    return canonicalWorkspaceRootPromise;
  }

  function canonicalProtectedRoots(): Promise<string[]> {
    canonicalProtectedRootsPromise ??= Promise.all([
      realpath(parse(resolve(workspaceRootPath)).root).catch(() => undefined),
      realpath(homedir()).catch(() => undefined),
    ]).then((roots) =>
      Array.from(
        new Set(roots.filter((root): root is string => root !== undefined)),
      ),
    );
    return canonicalProtectedRootsPromise;
  }

  function canonicalProtectedFileWritePaths(): Promise<string[]> {
    canonicalProtectedFileWritePathsPromise ??=
      sessionEntries(protectedPaths());
    fileWriteOriginals ??= sessionEntries(
      Promise.resolve().then(originals.fileWrite),
    );
    return withLinkTargets(
      canonicalProtectedFileWritePathsPromise,
      fileWriteOriginals,
    );
  }

  function canonicalProtectedFileWriteOnlyPaths(): Promise<string[]> {
    canonicalProtectedFileWriteOnlyPathsPromise ??=
      sessionEntries(writeOnlyPaths());
    writeOnlyOriginals ??= sessionEntries(
      Promise.resolve().then(originals.writeOnly),
    );
    return withLinkTargets(
      canonicalProtectedFileWriteOnlyPathsPromise,
      writeOnlyOriginals,
    );
  }

  async function sessionEntries(
    entries: Promise<string[]>,
  ): Promise<SessionEntries> {
    const names = await entries;
    const targets = await Promise.all(
      names.map((name) => realpath(name).catch(() => undefined)),
    );
    const startTargets = new Map<string, string>();
    names.forEach((name, index) => {
      const target = targets[index];
      if (target !== undefined && target !== name) {
        startTargets.set(name, target);
      }
    });
    return { names, startTargets };
  }

  async function withLinkTargets(
    entries: Promise<SessionEntries>,
    originalEntries: Promise<SessionEntries>,
  ): Promise<string[]> {
    const [session, originals] = await Promise.all([entries, originalEntries]);
    const { names } = session;
    const originalPaths = originals.names;
    const folders = new Map<string, Promise<string | undefined>>();
    const realFolder = (folder: string): Promise<string | undefined> => {
      let resolved = folders.get(folder);
      if (resolved === undefined) {
        resolved = realpath(folder).catch(() => undefined);
        folders.set(folder, resolved);
      }
      return resolved;
    };
    const walk = (): LinkWalk => {
      let detours = MAX_DANGLING_DETOURS;
      return { realFolder, detour: () => (detours -= 1) >= 0 };
    };
    const added = await Promise.all([
      ...names.map(async (name): Promise<string[]> => {
        const stats = await lstat(name).catch(() => undefined);
        return stats?.isSymbolicLink() === true
          ? linkTargets(name, walk())
          : [];
      }),
      ...originalPaths.map(async (path) => {
        const entryWalk = walk();
        return [
          ...(await folderNames(path, entryWalk)),
          ...(await linkTargets(path, entryWalk)),
        ];
      }),
    ]);
    return Array.from(
      new Set([
        ...names,
        ...originalPaths,
        ...session.startTargets.values(),
        ...originals.startTargets.values(),
        ...added.flat(),
      ]),
    );
  }

  async function folderNames(path: string, walk: LinkWalk): Promise<string[]> {
    const folder = dirname(path);
    const name = basename(path);
    if (folder === path || name === '.' || name === '..') return [];
    const real = await walk.realFolder(folder);
    const landing =
      real !== undefined
        ? [real]
        : walk.detour()
          ? await linkTargets(folder, walk)
          : [];
    const folders =
      landing.length > 0 ? landing : await folderNames(folder, walk);
    return folders.map((resolved) => join(resolved, name));
  }

  async function linkTargets(entry: string, walk: LinkWalk): Promise<string[]> {
    const target = await realpath(entry).catch(() => undefined);
    if (target !== undefined) return [target];
    const hops: string[] = [];
    let path = entry;
    for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
      const next = await readlink(path).catch(() => undefined);
      if (next === undefined) return hops;
      if (hop === MAX_LINK_HOPS) return [];
      const raw = isAbsolute(next) ? next : `${dirname(path)}${sep}${next}`;
      const name = basename(raw);
      if (name === '.' || name === '..') return hops;
      const folder = await walk.realFolder(dirname(raw));
      if (folder === undefined) {
        return walk.detour()
          ? [...hops, ...(await folderNames(raw, walk))]
          : hops;
      }
      path = join(folder, name);
      hops.push(path);
    }
    return [];
  }

  function pathCaseInsensitive(): Promise<boolean> {
    pathCaseInsensitivePromise ??= canonicalWorkspaceRoot().then(
      pathCaseInsensitiveAt,
    );
    return pathCaseInsensitivePromise;
  }

  async function pathReading(
    path: string,
    folder = workspaceRootPath,
  ): Promise<ApprovalPathReading> {
    const [resolvedPath, resolvedFolder] = await Promise.all([
      resolveExistingAncestorPath(path, folder),
      resolveExistingAncestorPath(dirname(path), folder),
    ]);
    const name = basename(path);
    return {
      path,
      ...(resolvedPath ? { resolvedPath } : {}),
      ...(resolvedFolder && name
        ? { resolvedNamePath: join(resolvedFolder, name) }
        : {}),
    };
  }

  function pathReadings(path: string): Promise<ApprovalPathReading[]> {
    return Promise.all(
      agentPathSpellings(path).map((each) => pathReading(each)),
    );
  }

  async function stepwiseReading(
    path: string,
    folder: string,
  ): Promise<ApprovalPathReading> {
    const { root } = parse(path);
    let current = await resolveExistingAncestorPath(root || folder);
    const separator = hostOperatingSystem() === 'win32' ? /[\\/]/ : sep;
    for (const segment of path.slice(root.length).split(separator)) {
      if (current === undefined) return { path };
      current = await resolveExistingAncestorPath(segment, current);
    }
    return { path, ...(current ? { resolvedPath: current } : {}) };
  }

  async function readReadings(
    path: string | null,
    folder = workspaceRootPath,
  ): Promise<ApprovalPathReading[]> {
    if (path === null) return [{ path: '' }];
    return Promise.all(
      agentPathSpellings(path).flatMap((spelling) => [
        pathReading(spelling, folder),
        ...(normalize(spelling) === spelling
          ? []
          : [stepwiseReading(spelling, folder)]),
      ]),
    );
  }

  async function canonicalizeCheck(
    approvalCheck: ApprovalCheck,
  ): Promise<CanonicalApprovalCheck> {
    if (approvalCheck.kind === 'command') {
      const caseInsensitive = await pathCaseInsensitive();
      const platformCheck: ApprovalCheck = {
        ...approvalCheck,
        shellPlatform: hostOperatingSystem() === 'win32' ? 'windows' : 'posix',
      };
      const pathOperations = commandPathOperations(approvalCheck.command);
      const destructiveOperations = recursiveForcedRemoveOperations(
        approvalCheck.command,
      );
      const operations = [...pathOperations, ...destructiveOperations];
      if (operations.length === 0) {
        return {
          check: platformCheck,
          workspaceRoot: workspaceRootPath,
          pathCaseInsensitive: caseInsensitive,
        };
      }
      const initialCwd = approvalCheck.cwd ?? workspaceRootPath;
      const operandPaths: string[] = [];
      let cwdResolutionFailed = false;
      for (const operation of operations) {
        let effectiveCwd = initialCwd;
        for (const cwdChange of operation.cwdChanges) {
          const nextCwd = await resolveExistingAncestorPath(
            cwdChange,
            effectiveCwd,
          );
          if (!nextCwd) {
            cwdResolutionFailed = true;
            break;
          }
          effectiveCwd = nextCwd;
        }
        cwdResolutionFailed ||= operation.cwdResolutionFailed;
        for (const operand of operation.operands) {
          const expandedOperand = expandDestructiveOperandTilde(
            operand,
            effectiveCwd,
          );
          if (expandedOperand === undefined) {
            cwdResolutionFailed = true;
            continue;
          }
          operandPaths.push(resolve(effectiveCwd, expandedOperand));
        }
      }
      const [resolvedPaths, protectedRoots] = await Promise.all([
        Promise.all(
          operandPaths.map((operand) => resolveExistingAncestorPath(operand)),
        ),
        destructiveOperations.length > 0
          ? canonicalProtectedRoots()
          : Promise.resolve([]),
      ]);
      const pathResolutionFailed =
        cwdResolutionFailed ||
        destructiveOperations.some(
          (operation) => operation.pathResolutionFailed,
        ) ||
        resolvedPaths.some((path) => path === undefined);
      return {
        check: {
          ...platformCheck,
          resolvedPaths: resolvedPaths.filter(
            (path): path is string => path !== undefined,
          ),
          protectedRoots,
          ...(pathResolutionFailed ? { pathResolutionFailed: true } : {}),
        },
        workspaceRoot: workspaceRootPath,
        pathCaseInsensitive: caseInsensitive,
      };
    }
    if (approvalCheck.kind === 'browser-upload') {
      return {
        check: approvalCheck,
        workspaceRoot: workspaceRootPath,
        pathCaseInsensitive: await pathCaseInsensitive(),
      };
    }
    if (approvalCheck.kind === 'tool') {
      const { toolName, readPath } = approvalCheck;
      const unclearReadPath =
        approvalCheck.unclearReadPath === undefined &&
        readPath !== undefined &&
        hasUnclearSpelling(readPath)
          ? readPath
          : approvalCheck.unclearReadPath;
      if (unclearReadPath !== undefined) {
        const [readings, caseInsensitive] = await Promise.all([
          readReadings(unclearReadPath, approvalCheck.readFolder),
          pathCaseInsensitive(),
        ]);
        return {
          check: { kind: 'tool', toolName, unclearReadPath, readings },
          workspaceRoot: workspaceRootPath,
          pathCaseInsensitive: caseInsensitive,
        };
      }
      if (readPath === undefined) {
        return {
          check: { kind: 'tool', toolName },
          workspaceRoot: workspaceRootPath,
        };
      }
      const [resolvedReadPath, workspaceRoot, caseInsensitive] =
        await Promise.all([
          resolveExistingAncestorPath(readPath),
          canonicalWorkspaceRoot(),
          pathCaseInsensitive(),
        ]);
      return {
        check: {
          kind: 'tool',
          toolName,
          readPath,
          ...(resolvedReadPath ? { resolvedReadPath } : {}),
        },
        ...(resolvedReadPath && workspaceRoot
          ? { workspaceRoot, pathCaseInsensitive: caseInsensitive }
          : {}),
      };
    }
    if (approvalCheck.kind !== 'file-write') {
      return { check: approvalCheck, workspaceRoot: workspaceRootPath };
    }
    const [written, workspaceRoot, caseInsensitive] = await Promise.all([
      pathReadings(approvalCheck.path),
      canonicalWorkspaceRoot(),
      pathCaseInsensitive(),
    ]);
    const readings = [
      ...written,
      ...(workspaceRoot
        ? await projectRunFileReadings(workspaceRoot, written, {
            isGrant: approvalCheck.isGrant === true,
            caseInsensitive,
          })
        : []),
    ];
    const isGrant =
      approvalCheck.isGrant === undefined
        ? {}
        : { isGrant: approvalCheck.isGrant };
    const [{ resolvedPath, resolvedNamePath }] = readings;
    if (readings.length > 1) {
      const everyResolved = readings.every(
        (reading) => reading.resolvedPath !== undefined,
      );
      return {
        check: {
          kind: 'file-write',
          path: approvalCheck.path,
          ...isGrant,
          ...(everyResolved ? { resolvedPath, resolvedNamePath } : {}),
          readings,
        },
        ...(workspaceRoot
          ? { workspaceRoot, pathCaseInsensitive: caseInsensitive }
          : {}),
      };
    }
    const writeCheck: ApprovalCheck = {
      kind: 'file-write',
      path: approvalCheck.path,
      ...isGrant,
      ...(resolvedPath
        ? { resolvedPath }
        : approvalCheck.resolvedPath === undefined
          ? {}
          : { resolvedPath: approvalCheck.resolvedPath }),
      ...(resolvedNamePath ? { resolvedNamePath } : {}),
    };
    return {
      check: writeCheck,
      ...(resolvedPath && workspaceRoot ? { workspaceRoot } : {}),
      ...(resolvedPath && workspaceRoot
        ? { pathCaseInsensitive: caseInsensitive }
        : {}),
    };
  }

  return {
    canonicalizeCheck,
    canonicalProtectedFileWritePaths,
    canonicalProtectedFileWriteOnlyPaths,
  };
}
