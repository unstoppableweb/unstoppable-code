import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  resolve,
  sep,
} from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { ApprovalCheck } from '../../types';
import {
  recursiveForcedRemoveOperations,
  commandPathOperations,
} from '../../lib/approval-engine';
import {
  resolveExistingAncestorPath as resolvePath,
  isPathCaseInsensitiveAt,
} from './paths';

/** Links a dangling chain is followed through before it adds nothing. */
const MAX_LINK_HOPS = 8;
/** Missing or dangling folders one entry walks past before it stops. */
const MAX_DANGLING_DETOURS = 64;

/** A session's protected entries and where each pointed when built. */
interface SessionEntries {
  names: string[];
  startTargets: Map<string, string>;
}

/** One entry's walk: the check's shared folder lookups and its own budget. */
interface LinkWalk {
  realFolder: (folder: string) => Promise<string | undefined>;
  /** Whether another missing or dangling folder may be walked past. */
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
  // `~-` is derived from shell-maintained OLDPWD state, which can change
  // within a command chain. The approval layer cannot reproduce it safely.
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
  /** The same files by their own paths, followed on every check (CAN-8920). */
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

  /** Built once per session, like `canonicalProtectedFileWritePaths`. */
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

  /** The session's entries and where each pointed when they were built. */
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

  /**
   * The session's entries, built once, plus what each check finds now
   * (CAN-8920). Where each entry pointed at the session's start stays
   * protected. An entry that is a link now adds where it points; a glob or
   * missing entry adds nothing, and its own name still matches. Each original
   * path adds where it points and its name under the folder it sits in now,
   * so a link made or pointed elsewhere mid-session, at the file or at a
   * parent folder, is still protected.
   */
  async function withLinkTargets(
    entries: Promise<SessionEntries>,
    originalEntries: Promise<SessionEntries>,
  ): Promise<string[]> {
    const [session, originals] = await Promise.all([entries, originalEntries]);
    const { names } = session;
    const originalPaths = originals.names;
    // Scoped to this one check: originals share folders, and a folder may move.
    const folders = new Map<string, Promise<string | undefined>>();
    const realFolder = (folder: string): Promise<string | undefined> => {
      let resolved = folders.get(folder);
      if (resolved === undefined) {
        resolved = realpath(folder).catch(() => undefined);
        folders.set(folder, resolved);
      }
      return resolved;
    };
    // Each entry's own budget bounds dangling folder links that lead into
    // each other; the kernel refuses to write through such a loop (ELOOP),
    // so stopping adds nothing.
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
        // Where each pointed at the session's start stays protected, as before
        // CAN-8920: a running provider may still read it, say through a
        // workspace folder renamed or replaced under it.
        ...session.startTargets.values(),
        ...originals.startTargets.values(),
        ...added.flat(),
      ]),
    );
  }

  /**
   * `path`'s name under the folder a write to it would land in now: the
   * folder's real path or, past a dangling link on the way, where that
   * link's chain ends.
   */
  async function folderNames(path: string, walk: LinkWalk): Promise<string[]> {
    const folder = dirname(path);
    const name = basename(path);
    // A write can't pass through a missing folder's `.` or `..`.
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

  /**
   * Where `entry` points now. A dangling chain adds each link on the way and
   * the file a write through it would create, as named under its resolved
   * folder; a chain longer than `MAX_LINK_HOPS` adds nothing.
   */
  async function linkTargets(entry: string, walk: LinkWalk): Promise<string[]> {
    const target = await realpath(entry).catch(() => undefined);
    if (target !== undefined) return [target];
    const hops: string[] = [];
    let path = entry;
    for (let hop = 0; hop <= MAX_LINK_HOPS; hop += 1) {
      const next = await readlink(path).catch(() => undefined);
      if (next === undefined) return hops;
      if (hop === MAX_LINK_HOPS) return [];
      // Left unnormalised: native realpath follows each link before its `..`,
      // as the kernel does, where path.resolve would drop it by string.
      const raw = isAbsolute(next) ? next : `${dirname(path)}${sep}${next}`;
      const name = basename(raw);
      if (name === '.' || name === '..') return hops;
      const folder = await walk.realFolder(dirname(raw));
      // A missing folder: the file a write creating it would make.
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
      // Upload paths keep the case they were asked for, so rules need the drive's.
      return {
        check: approvalCheck,
        workspaceRoot: workspaceRootPath,
        pathCaseInsensitive: await pathCaseInsensitive(),
      };
    }
    if (approvalCheck.kind === 'tool') {
      // Only this branch may set `resolvedReadPath`; drop a caller's copy so
      // Auto never trusts a canonical path main did not resolve.
      const { toolName, readPath } = approvalCheck;
      if (readPath === undefined) {
        return {
          check: { kind: 'tool', toolName },
          workspaceRoot: workspaceRootPath,
        };
      }
      // A dangling or unreadable link leaves `resolvedReadPath` unset, so Auto
      // has no canonical target and the read prompts.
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
    const [resolvedPath, resolvedFolder, workspaceRoot, caseInsensitive] =
      await Promise.all([
        resolveExistingAncestorPath(approvalCheck.path),
        resolveExistingAncestorPath(dirname(approvalCheck.path)),
        canonicalWorkspaceRoot(),
        pathCaseInsensitive(),
      ]);
    const name = basename(approvalCheck.path);
    // Only this branch sets `resolvedNamePath`; a caller's copy is dropped.
    const writeCheck: ApprovalCheck = {
      kind: 'file-write',
      path: approvalCheck.path,
      ...(approvalCheck.isGrant === undefined
        ? {}
        : { isGrant: approvalCheck.isGrant }),
      ...(resolvedPath
        ? { resolvedPath }
        : approvalCheck.resolvedPath === undefined
          ? {}
          : { resolvedPath: approvalCheck.resolvedPath }),
      ...(resolvedFolder && name
        ? { resolvedNamePath: join(resolvedFolder, name) }
        : {}),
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
