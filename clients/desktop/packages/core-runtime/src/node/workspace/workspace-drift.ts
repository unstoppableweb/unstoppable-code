import { basename } from 'node:path';
import type {
  CanopyJsonReadVerdict,
  CanopyJsonScriptsView,
} from '../script/canopy-json-port';
import type { WorkspaceConfigFile } from './workspace-config-types';

/*
 * CAN-9910: whether a project's tracking still matches its source-controlled
 * manifest (`canopy.json`), moved from Electron main lib/workspace-drift.ts.
 * Pure over its inputs: the caller hands it the workspace config it already
 * read and the ports that resolve paths and read the manifest, so the daemon
 * and Electron main answer alike. It writes nothing and fetches nothing.
 */

export type WorkspaceDriftIssueCode =
  | 'missing-canopy-json'
  | 'invalid-canopy-json'
  | 'single-repo-has-repos'
  | 'multi-repo-missing-repos'
  | 'manifest-repo-missing-local-binding'
  | 'tracked-manifest-repo-missing-from-canopy'
  | 'manifest-repo-url-mismatch';

export interface WorkspaceDriftIssue {
  code: WorkspaceDriftIssueCode;
  message: string;
  blocking: boolean;
  repoId?: string;
}

export interface WorkspaceDriftReport {
  issues: WorkspaceDriftIssue[];
  targetRepoPath: string;
  targetCanopyJsonPath: string;
}

export interface WorkspaceDriftSummary {
  hasDrift: boolean;
  blockingIssueCount: number;
  warningIssueCount: number;
}

/** The config fields drift reads. */
export type WorkspaceDriftConfig = Pick<
  WorkspaceConfigFile,
  'type' | 'repoPath' | 'sourceRepoPath' | 'repos' | 'suppressedRepoIds'
>;

export interface WorkspaceDriftPorts {
  /** The product name the issue messages use. */
  readonly productName: string;
  readonly workspaceDir: (workspaceId: string) => string;
  /** The worktree's root checkout directory. */
  readonly worktreeRootDir: (workspaceId: string, worktreeId: string) => string;
  /** A single-repo project's reference checkout, else the configured path. */
  readonly projectReferenceRepoPath: (repoPath: string) => Promise<string>;
  /** A source-backed project's reference checkout, else the configured path. */
  readonly workspaceReferenceRepoPath: (
    sourceRepoPath: string,
  ) => Promise<string>;
  /** The directory's config file candidates, primary name first. */
  readonly configFileCandidates: (dirPath: string) => readonly string[];
  /** The first existing config file, parsed and validated. */
  readonly readConfigFile: (dirPath: string) => Promise<CanopyJsonReadVerdict>;
}

type ManifestRepo = { readonly id: string; readonly url?: string };

function manifestRepos(file: CanopyJsonScriptsView): readonly ManifestRepo[] {
  return file.repos ?? [];
}

/** desktop-shared's hasManifestRepos: the key is present, even when empty. */
function hasManifestRepos(file: CanopyJsonScriptsView): boolean {
  return Object.prototype.hasOwnProperty.call(file, 'repos');
}

async function driftTargetRepoPath(
  config: WorkspaceDriftConfig,
  workspaceId: string,
  worktreeId: string | undefined,
  ports: WorkspaceDriftPorts,
): Promise<string> {
  if (worktreeId) return ports.worktreeRootDir(workspaceId, worktreeId);
  if (config.type === 'single-repo' && config.repoPath)
    return ports.projectReferenceRepoPath(config.repoPath);
  if (config.sourceRepoPath)
    return ports.workspaceReferenceRepoPath(config.sourceRepoPath);
  throw new Error(
    `Workspace ${workspaceId} does not have a valid drift target`,
  );
}

function primaryConfigPath(
  ports: WorkspaceDriftPorts,
  dirPath: string,
): string {
  const [primary] = ports.configFileCandidates(dirPath);
  if (primary === undefined)
    throw new Error('No project config file name is configured');
  return primary;
}

/** The project's drift issues against the manifest it is tracked from. */
export async function computeWorkspaceDriftIssues(
  config: WorkspaceDriftConfig,
  workspaceId: string,
  worktreeId: string | undefined,
  ports: WorkspaceDriftPorts,
): Promise<WorkspaceDriftReport> {
  const { productName } = ports;
  // Local combinations have no source-controlled root manifest to drift from.
  if (config.type === 'multi-repo' && !config.sourceRepoPath) {
    const targetRepoPath = worktreeId
      ? ports.worktreeRootDir(workspaceId, worktreeId)
      : ports.workspaceDir(workspaceId);
    return {
      issues: [],
      targetRepoPath,
      targetCanopyJsonPath: primaryConfigPath(ports, targetRepoPath),
    };
  }
  const targetRepoPath = await driftTargetRepoPath(
    config,
    workspaceId,
    worktreeId,
    ports,
  );
  const verdict = await ports.readConfigFile(targetRepoPath);
  // The file read is the first that exists among the brand's names, so name
  // that one; the primary name only when none exists yet.
  const targetCanopyJsonPath =
    verdict.kind !== 'missing' && verdict.path !== ''
      ? verdict.path
      : primaryConfigPath(ports, targetRepoPath);
  const configFile = basename(targetCanopyJsonPath);
  const report = (issues: WorkspaceDriftIssue[]): WorkspaceDriftReport => ({
    issues,
    targetRepoPath,
    targetCanopyJsonPath,
  });

  if (verdict.kind === 'invalid')
    return report([
      {
        code: 'invalid-canopy-json',
        message: verdict.message || `${configFile} is invalid`,
        blocking: true,
      },
    ]);

  if (verdict.kind === 'missing')
    // Single-repo projects don't need the file, so its absence isn't an issue.
    return report(
      config.type === 'single-repo'
        ? []
        : [
            {
              code: 'missing-canopy-json',
              message: `${configFile} is missing from this project root.`,
              blocking: true,
            },
          ],
    );

  const manifest = verdict.file;
  if (config.type === 'single-repo')
    return report(
      hasManifestRepos(manifest)
        ? [
            {
              code: 'single-repo-has-repos',
              message: `This project is tracked as single-repo, but ${configFile} lists repos.`,
              blocking: true,
            },
          ]
        : [],
    );

  if (!hasManifestRepos(manifest))
    return report([
      {
        code: 'multi-repo-missing-repos',
        message: `This project is tracked as multi-repo, but ${configFile} lists no repos.`,
        blocking: true,
      },
    ]);

  const issues: WorkspaceDriftIssue[] = [];
  const suppressedRepoIds = new Set(config.suppressedRepoIds ?? []);
  const trackedManifestRepos = new Map<
    string,
    WorkspaceDriftConfig['repos'][number]
  >();
  for (const repo of config.repos) {
    if (suppressedRepoIds.has(repo.id)) continue;
    if (repo.source === 'local' || !repo.manifestUrl) continue;
    trackedManifestRepos.set(repo.id, repo);
  }

  const repos = manifestRepos(manifest);
  const manifestRepoIds = new Set(repos.map((repo) => repo.id));
  for (const manifestRepo of repos) {
    if (suppressedRepoIds.has(manifestRepo.id)) continue;
    const trackedRepo = trackedManifestRepos.get(manifestRepo.id);
    if (!trackedRepo) {
      issues.push({
        code: 'manifest-repo-missing-local-binding',
        message: `${configFile} includes repo "${manifestRepo.id}", but ${productName} has no tracked local binding for it.`,
        blocking: true,
        repoId: manifestRepo.id,
      });
      continue;
    }
    if (trackedRepo.manifestUrl !== manifestRepo.url)
      issues.push({
        code: 'manifest-repo-url-mismatch',
        message: `Repo "${manifestRepo.id}" has a different URL in ${configFile} than in ${productName} tracking.`,
        blocking: true,
        repoId: manifestRepo.id,
      });
  }

  for (const trackedRepo of trackedManifestRepos.values()) {
    if (manifestRepoIds.has(trackedRepo.id)) continue;
    issues.push({
      code: 'tracked-manifest-repo-missing-from-canopy',
      message: `${productName} tracks repo "${trackedRepo.id}" from the project manifest, but ${configFile} does not include it.`,
      blocking: true,
      repoId: trackedRepo.id,
    });
  }

  return report(issues);
}

/** The counts the drift badge shows. */
export function summarizeWorkspaceDrift(
  report: Pick<WorkspaceDriftReport, 'issues'>,
): WorkspaceDriftSummary {
  const blockingIssueCount = report.issues.filter(
    (issue) => issue.blocking,
  ).length;
  return {
    hasDrift: report.issues.length > 0,
    blockingIssueCount,
    warningIssueCount: report.issues.length - blockingIssueCount,
  };
}
