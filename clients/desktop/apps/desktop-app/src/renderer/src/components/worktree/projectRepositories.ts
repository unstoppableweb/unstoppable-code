import {
  WORKSPACE_ROOT_REPO_ID,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import type { ProjectRepository } from '@canopy/ui-shared/components';

/** Identify equivalent HTTPS/SSH GitHub addresses without displaying credentials. */
export function projectRepository(input: string): ProjectRepository | null {
  const url = normalizeRepositoryCloneUrl(input);
  if (!url || /[\s\\]/.test(url)) return null;
  // Keep SCP-style SSH logins for Git only. Exclude drive paths, helper
  // syntax (host::command), URL credentials and query strings.
  if (/^(?:[a-z]|https?|git|ssh|file):\/(?!\/)/i.test(url)) return null;
  const scp = /^(?:[\w.][\w.-]*@)?([\w][\w.-]*):\/?([^/:@?#][^@?#]*)$/.exec(
    url,
  );
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1].toLowerCase();
    path = scp[2];
  } else {
    if (!URL.canParse(url)) return null;
    const parsed = new URL(url);
    if (
      !['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol) ||
      parsed.password ||
      (parsed.username && parsed.protocol !== 'ssh:') ||
      parsed.search ||
      parsed.hash
    )
      return null;
    host = parsed.host.toLowerCase();
    path = parsed.pathname.slice(1);
  }
  path = path.replace(/\/$/, '').replace(/\.git$/, '');
  if (
    !path ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  const github = host === 'github.com' || host === 'www.github.com';
  if (github && !/^[\w-]+\/[\w.-]+$/.test(path)) return null;
  return {
    url,
    name: repositoryNameFromCloneUrl(url),
    github,
    fullName: github ? path : host + '/' + path,
  };
}

/** A workspace's own source repository cannot join a temporary worktree. */
export function canCombineProject(project: SidebarItem): boolean {
  return (
    project.type === 'single-repo' ||
    (project.type === 'multi-repo' &&
      project.repos.some((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID))
  );
}
