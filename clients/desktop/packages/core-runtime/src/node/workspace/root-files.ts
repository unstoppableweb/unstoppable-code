/*
 * A multi-repository worktree root's managed files (CAN-10303): `.gitignore`
 * naming `repos/`, the project config file and the instruction files. Core
 * decides what is missing and how a repair restores it; the host reads and
 * writes through these ports, so the desktop and the daemon validate and
 * repair a root the same way. Paths are the host's.
 */

/** Member repositories live under `repos/` and are never tracked. */
export const WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY = 'repos/';

/** Whether `.gitignore` text names `repos/` on a line of its own. */
export function gitignoreTextHasReposEntry(text: string): boolean {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .includes(WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY);
}

/**
 * `.gitignore` text with `repos/` appended in the file's own line ending, or
 * `null` when it already names it. `existing` is `''` for an absent file.
 */
export function gitignoreTextWithReposEntry(existing: string): string | null {
  const lines = existing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.includes(WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY)) return null;
  const entry = WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY;
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  if (existing.length === 0) return `${entry}${eol}`;
  return existing.endsWith('\n')
    ? `${existing}${entry}${eol}`
    : `${existing}${eol}${entry}${eol}`;
}

/** A configured member, as the repair manifest reads it. */
export interface WorkspaceRootManifestMember {
  readonly id: string;
  readonly name: string;
  readonly source?: string;
  readonly manifestUrl?: string;
}

/**
 * The project config a repair writes when the reference has none: every
 * member the manifest declared, by id, name and URL.
 */
export function workspaceRootRepairManifest(
  repos: readonly WorkspaceRootManifestMember[],
): { version: 1; repos: { id: string; name: string; url: string }[] } {
  const manifestRepos: { id: string; name: string; url: string }[] = [];
  for (const repo of repos) {
    if (repo.source !== 'manifest' || !repo.manifestUrl) continue;
    manifestRepos.push({ id: repo.id, name: repo.name, url: repo.manifestUrl });
  }
  return { version: 1, repos: manifestRepos };
}

/** A finding about a worktree root, as the repair dialog lists it. */
export interface WorkspaceRootIssue {
  readonly code:
    | 'missing-gitignore'
    | 'invalid-gitignore'
    | 'missing-canopy-json'
    | 'invalid-canopy-json'
    | 'missing-claude-md'
    | 'invalid-agents-md';
  readonly message: string;
  readonly blocking: boolean;
}

/** The reads validation needs at one root directory. */
export interface WorkspaceRootReadPorts {
  /** Whether `.gitignore` names `repos/`. */
  gitignoreContainsReposEntry(root: string): Promise<boolean>;
  /** Whether `.gitignore` exists. */
  gitignoreExists(root: string): Promise<boolean>;
  /** The brand's project config file name (CAN-9604). */
  configFileName(root: string): string;
  /** The config, `null` when absent; throws when it is invalid. */
  readConfig(root: string): Promise<unknown>;
  /** Whether an instruction file reads; a failure reads as false. */
  isInstructionReadable(
    root: string,
    name: 'AGENTS.md' | 'CLAUDE.md',
  ): Promise<boolean>;
}

/** The workspace settings a repair reads. */
export interface WorkspaceRootSettings<Manifest> {
  readonly sourceRepoPath?: string;
  /** The manifest a repair writes when the reference has none. */
  readonly repairManifest: Manifest;
}

/** The reads and writes a repair needs. */
export interface WorkspaceRootRepairPorts<
  Manifest,
> extends WorkspaceRootReadPorts {
  readSettings(): Promise<WorkspaceRootSettings<Manifest>>;
  /** The source repository's reference checkout. */
  resolveReferenceRepoPath(sourceRepoPath: string): Promise<string>;
  /** The reference's config, or `null` when absent or unreadable. */
  readReferenceManifest(referenceRepoPath: string): Promise<Manifest | null>;
  /**
   * Writes the root's files: `.gitignore`'s `repos/` entry, the config, and
   * the instruction files restored from the reference when `restore`.
   */
  writeRootFiles(
    root: string,
    manifest: Manifest,
    restore: boolean,
    referenceRepoPath: string,
  ): Promise<void>;
}

/** What is missing or invalid at `root`. */
export async function validateWorkspaceRoot(
  ports: WorkspaceRootReadPorts,
  root: string,
): Promise<WorkspaceRootIssue[]> {
  const issues: WorkspaceRootIssue[] = [];

  if (!(await ports.gitignoreContainsReposEntry(root))) {
    issues.push({
      code: (await ports.gitignoreExists(root))
        ? 'invalid-gitignore'
        : 'missing-gitignore',
      message: '.gitignore must include "repos/" for nested project repos',
      blocking: true,
    });
  }

  const configFile = ports.configFileName(root);
  try {
    const manifest = await ports.readConfig(root);
    if (manifest === null) {
      issues.push({
        code: 'missing-canopy-json',
        message: `${configFile} is missing from the project root`,
        blocking: true,
      });
    }
  } catch (error) {
    issues.push({
      code: 'invalid-canopy-json',
      message:
        error instanceof Error ? error.message : `${configFile} is invalid`,
      blocking: true,
    });
  }

  const [hasAgentsMd, hasClaudeMd] = await Promise.all([
    ports.isInstructionReadable(root, 'AGENTS.md'),
    ports.isInstructionReadable(root, 'CLAUDE.md'),
  ]);
  if (!hasAgentsMd && !hasClaudeMd) {
    issues.push({
      code: 'missing-claude-md',
      message: 'AGENTS.md is missing from the project root',
      blocking: false,
    });
  }

  if (!hasAgentsMd) {
    issues.push({
      code: 'invalid-agents-md',
      message: 'AGENTS.md must mirror CLAUDE.md',
      blocking: false,
    });
  }

  return issues;
}

/**
 * Rewrites `root`'s managed files from the source repository's reference
 * (its config, else the settings' repair manifest), then validates again.
 */
export async function repairWorkspaceRoot<Manifest>(
  ports: WorkspaceRootRepairPorts<Manifest>,
  root: string,
  restore: boolean,
): Promise<WorkspaceRootIssue[]> {
  const settings = await ports.readSettings();
  if (!settings.sourceRepoPath) {
    throw new Error('Project does not have a source repository');
  }
  const referenceRepoPath = await ports.resolveReferenceRepoPath(
    settings.sourceRepoPath,
  );
  const manifest =
    (await ports.readReferenceManifest(referenceRepoPath)) ??
    settings.repairManifest;
  await ports.writeRootFiles(root, manifest, restore, referenceRepoPath);
  return validateWorkspaceRoot(ports, root);
}
