import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  WORKSPACE_ROOT_REPO_ID,
  type LocalRepoSelection,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  isHostedProjectGitHost,
  projectOriginEndpoint,
} from '@canopy/protocol/canopy-core';
import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import {
  projectRepositoryKey,
  type ProjectRepository,
} from '@canopy/ui-shared/components';

export function projectRepository(
  input: string,
  sanitizedOrigin = false,
): ProjectRepository | null {
  const url = normalizeRepositoryCloneUrl(input);
  if (!url || /[\s\\]/.test(url)) return null;
  if (/^(?:[a-z]|https?|git|ssh|file):\/(?!\/)/i.test(url)) return null;
  const scp = /^(?:([\w.][\w.-]*)@)?([\w][\w.-]*):(\/?)([^/:@?#][^@?#]*)$/.exec(
    url,
  );
  let host: string;
  let path: string;
  let relative = false;
  let login = '';
  if (scp) {
    login = scp[1] ?? '';
    host = scp[2].toLowerCase();
    relative = !scp[3];
    path = scp[4];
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
    if (parsed.protocol === 'ssh:') {
      if (/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(url)) return null;
      try {
        path = decodeURIComponent(path);
      } catch (cause) {
        reportClientAppError(cause);
        return null;
      }
      if (/[\s\\?#]/.test(path) || path.includes('\0')) return null;
      const hostname = parsed.hostname.toLowerCase();
      if (parsed.port === '22' && isHostedProjectGitHost(hostname))
        host = hostname;
      if (host === 'ssh.github.com:443') host = 'github.com';
      login = parsed.username;
      relative = path.startsWith('~');
    }
  }
  const hosted = isHostedProjectGitHost(host);
  const accountRelative = relative && !hosted;
  if (accountRelative) {
    path = path.replace(/^~\//, '');
    if (sanitizedOrigin) login = 'git';
    if (login) host = login + '@' + host;
  }
  path = path.replace(/\/$/, '');
  if (hosted) path = path.replace(/\.git$/, '');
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
    fullName: github ? path : host + (accountRelative ? '//' : '/') + path,
  };
}

export function canCombineProject(project: SidebarItem): boolean {
  return (
    project.type === 'single-repo' ||
    (project.type === 'multi-repo' &&
      project.repos.some((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID))
  );
}

export interface ProjectSourceFolder extends LocalRepoSelection {
  readonly git: boolean;
  readonly gitCheckFailed?: boolean;
  readonly repositoryKey?: string;
}

export function checkoutKey(folder: LocalRepoSelection): string {
  return folder.checkoutRoot ?? folder.path;
}

export async function resolveProjectFolder(
  picked: LocalRepoSelection,
  dropped: boolean,
  includeOrigin: boolean,
): Promise<LocalRepoSelection> {
  const resolved = dropped
    ? await window.api.addLocalRepo(picked.path, {
        allowNonGit: true,
        includeOrigin,
      })
    : picked;
  return resolved.checkoutRoot === undefined
    ? window.api.addLocalRepo(picked.path, { includeOrigin })
    : resolved;
}

export async function readProjectOrigin(
  local: LocalRepoSelection,
): Promise<ProjectSourceFolder> {
  const endpoint =
    local.origin === undefined
      ? projectOriginEndpoint(
          (await window.api.getRemoteUrl({ repoPath: local.path })).remoteUrl,
        )
      : local.origin;
  const source =
    endpoint?.kind === 'network' ? projectRepository(endpoint.url, true) : null;
  return {
    ...local,
    git: true,
    repositoryKey: source ? projectRepositoryKey(source) : undefined,
  };
}

export async function inspectProjectFolder(
  selected: LocalRepoSelection,
): Promise<ProjectSourceFolder> {
  const local = await window.api.addLocalRepo(selected.path, {
    includeOrigin: true,
  });
  return readProjectOrigin({ ...local, name: selected.name });
}
