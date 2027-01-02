export const WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY = 'repos/';

export function gitignoreTextHasReposEntry(text: string): boolean {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .includes(WORKSPACE_ROOT_GITIGNORE_REPOS_ENTRY);
}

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

export interface WorkspaceRootManifestMember {
  readonly id: string;
  readonly name: string;
  readonly source?: string;
  readonly manifestUrl?: string;
}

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

export interface WorkspaceRootReadPorts {
  gitignoreContainsReposEntry(root: string): Promise<boolean>;
  gitignoreExists(root: string): Promise<boolean>;
  configFileName(root: string): string;
  readConfig(root: string): Promise<unknown>;
  isInstructionReadable(
    root: string,
    name: 'AGENTS.md' | 'CLAUDE.md',
  ): Promise<boolean>;
}

export interface WorkspaceRootSettings<Manifest> {
  readonly sourceRepoPath?: string;
  readonly repairManifest: Manifest;
}

export interface WorkspaceRootRepairPorts<
  Manifest,
> extends WorkspaceRootReadPorts {
  readSettings(): Promise<WorkspaceRootSettings<Manifest>>;
  resolveReferenceRepoPath(sourceRepoPath: string): Promise<string>;
  readReferenceManifest(referenceRepoPath: string): Promise<Manifest | null>;
  writeRootFiles(
    root: string,
    manifest: Manifest,
    restore: boolean,
    referenceRepoPath: string,
  ): Promise<void>;
}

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
