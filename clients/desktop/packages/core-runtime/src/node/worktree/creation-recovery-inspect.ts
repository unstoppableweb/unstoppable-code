import * as nodePath from 'node:path';
import { memberCheckoutSweep } from '../workspace/member-checkouts';
import type { WorkspaceConfigFile } from '../workspace/workspace-config-types';

export interface CreationRecovery {
  workspaceId: string;
  worktreeId?: string;
  operationId?: string;
  phase: string;
  checkoutPath: string;
  repositoryPath: string;
  branchName: string;
}

export interface CreationRecoveryIssue {
  code: 'recovery-required';
  title: string;
  message: string;
  repoName: string;
  fixPrompt: null;
  recovery: CreationRecovery;
}

export interface CreationRecoveryRow {
  readonly uuid: string;
  readonly branchName: string;
  readonly includedRepoIds?: readonly string[];
  readonly creation?: {
    readonly state: string;
    readonly operationId?: string;
    readonly phase?: string;
    readonly checkouts: readonly {
      readonly repositoryPath: string;
      readonly checkoutPath: string;
    }[];
  };
}

/** Host facts the inspection reads. None of them writes. */
export interface CreationRecoveryInspectPorts<
  Row extends CreationRecoveryRow = CreationRecoveryRow,
> {
  /** The worktree list, read without persisting any cleanup. */
  readWorktrees(
    workspaceId: string,
  ): Promise<{ authority: string; worktrees: readonly Row[] }>;
  worktreeDir(workspaceId: string, worktreeId: string): string;
  rootRepoDir(workspaceId: string, worktreeId: string): string;
  repoDir(workspaceId: string, worktreeId: string, repoId: string): string;
  worktreesRootDir(workspaceId: string): string;
  projectReferenceRepoPath(repoPath: string): Promise<string>;
  workspaceReferenceRepoPath(sourceRepoPath: string): Promise<string>;
  canonicalizePossiblyMissingPath(path: string): Promise<string>;
  listRegisteredWorktreePaths(repositoryPath: string): Promise<Set<string>>;
  listCheckedOutBranches(repositoryPath: string): Promise<Map<string, string>>;
  /** Path rules of the host platform; defaults to this process's. */
  readonly path?: Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve'>;
}

function issue(recovery: CreationRecovery): CreationRecoveryIssue {
  return {
    code: 'recovery-required',
    title: 'Recover interrupted worktree creation',
    message:
      recovery.phase === 'reserved'
        ? `${recovery.branchName}: ${recovery.checkoutPath}. Creation stopped before Git ran, so this checkout may not exist. Review this path before creating another worktree. Any files there have been kept.`
        : `${recovery.branchName}: ${recovery.checkoutPath}. Review this checkout before creating another worktree. Its files and Git registration have been kept.`,
    repoName: recovery.repositoryPath,
    // This issue reports evidence only; recovery requires an explicit decision.
    fixPrompt: null,
    recovery,
  };
}

/** Read-only D3/B4 diagnostics. Never adopts, resumes or removes a checkout. */
export async function inspectWorktreeCreationRecoveryWith<
  Row extends CreationRecoveryRow,
>(
  ports: CreationRecoveryInspectPorts<Row>,
  workspaceId: string,
  config: Pick<
    WorkspaceConfigFile,
    'type' | 'repoPath' | 'repos' | 'sourceRepoPath'
  >,
  rows?: readonly Row[],
): Promise<CreationRecoveryIssue[]> {
  if (config.type === 'cowork') return [];
  const { isAbsolute, relative, resolve } = ports.path ?? nodePath;
  let registryComplete = true;
  if (!rows) {
    const read = await ports.readWorktrees(workspaceId);
    // Partial rows still contain authoritative recovery metadata. They only
    // cannot prove that an unlisted checkout is orphaned.
    registryComplete = read.authority === 'ok' || read.authority === 'absent';
    rows = read.worktrees;
  }
  const issues = rows.flatMap((row) =>
    row.creation?.state === 'recovery-required'
      ? (row.creation.checkouts.length
          ? row.creation.checkouts
          : [
              {
                repositoryPath:
                  config.sourceRepoPath ??
                  ports.rootRepoDir(workspaceId, row.uuid),
                checkoutPath: ports.rootRepoDir(workspaceId, row.uuid),
              },
            ]
        ).map((checkout) =>
          issue({
            workspaceId,
            worktreeId: row.uuid,
            operationId: row.creation?.operationId,
            phase: row.creation?.phase ?? 'reserved',
            branchName: row.branchName,
            ...checkout,
          }),
        )
      : [],
  );
  if (!registryComplete) return issues;
  const canonicalPaths = new Map<string, Promise<string | null>>();
  function canonicalPath(path: string): Promise<string | null> {
    const absolute = resolve(path);
    let result = canonicalPaths.get(absolute);
    if (!result) {
      result = ports
        .canonicalizePossiblyMissingPath(absolute)
        .catch(() => null);
      canonicalPaths.set(absolute, result);
    }
    return result;
  }
  const repositories =
    config.type === 'single-repo'
      ? config.repoPath
        ? [await ports.projectReferenceRepoPath(config.repoPath)]
        : []
      : [
          ...(config.sourceRepoPath
            ? [await ports.workspaceReferenceRepoPath(config.sourceRepoPath)]
            : []),
          ...config.repos.map((repo) => repo.repoPath),
        ];
  const ownedPaths = new Set(
    await Promise.all(
      rows
        .flatMap((row) => [
          ports.worktreeDir(workspaceId, row.uuid),
          ports.rootRepoDir(workspaceId, row.uuid),
          // Creation only checks out the selected child repositories; a missing
          // scope means every configured repository, and [] is root-only. A
          // shared repository's checkout may sit at its owner's or a member's folder.
          ...memberCheckoutSweep(
            config.repos,
            row.includedRepoIds ?? config.repos.map((repo) => repo.id),
          ).map((repo) => ports.repoDir(workspaceId, row.uuid, repo.id)),
          ...(row.creation?.checkouts.map(
            (checkout) => checkout.checkoutPath,
          ) ?? []),
        ])
        .map(canonicalPath),
    ),
  );
  const root = await canonicalPath(ports.worktreesRootDir(workspaceId));
  // Unresolved ownership cannot prove an orphan. Missing paths still resolve
  // through their existing ancestors, including macOS /var aliases.
  if (root === null || ownedPaths.has(null)) return issues;
  for (const repositoryPath of Array.from(new Set(repositories))) {
    // An unreadable repository cannot prove a checkout is orphaned. Keep the
    // persisted diagnostics and continue scanning the other repositories.
    const listing = await Promise.all([
      ports.listRegisteredWorktreePaths(repositoryPath),
      ports.listCheckedOutBranches(repositoryPath),
    ]).catch(() => null);
    if (!listing) continue;
    const [registered, branches] = listing;
    const branchByPath = new Map(
      await Promise.all(
        Array.from(
          branches,
          async ([branch, path]) =>
            [await canonicalPath(path), branch] as const,
        ),
      ),
    );
    for (const checkoutPath of Array.from(registered)) {
      const canonicalCheckout = await canonicalPath(checkoutPath);
      if (canonicalCheckout === null) continue;
      const child = relative(root, canonicalCheckout);
      if (
        !child ||
        child === '..' ||
        child.startsWith('../') ||
        child.startsWith('..\\') ||
        isAbsolute(child) ||
        ownedPaths.has(canonicalCheckout)
      )
        continue;
      issues.push(
        issue({
          workspaceId,
          phase: 'orphan-checkout',
          repositoryPath,
          checkoutPath,
          branchName: branchByPath.get(canonicalCheckout) ?? 'HEAD',
        }),
      );
    }
  }
  return issues;
}
