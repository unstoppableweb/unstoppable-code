import type {
  CoreHookSource,
  CoreScriptDefinition,
  CoreScriptSourceKind,
} from '@canopy/protocol/canopy-core';

export type ProjectLocalSource =
  | 'repository'
  | 'conductor'
  | 'project'
  | 'this-computer';

export interface ProjectLocalRow {
  readonly key: string;
  readonly testKey: string;
  readonly name: string;
  readonly repositoryKey: string | null;
  readonly source: ProjectLocalSource;
  readonly on: boolean;
  readonly detail: string | null;
  readonly configFile: string | null;
}

export interface ProjectLocalConfigFiles {
  readonly repository: string;
  readonly project: string;
}

export type ProjectLocalEditTarget =
  | { readonly kind: 'web'; readonly url: string }
  | { readonly kind: 'local' };

export interface ProjectLocalRepository {
  readonly key: string;
  readonly name: string;
  readonly configFile: string;
  readonly edit: ProjectLocalEditTarget | null;
}

export interface ProjectLocalSetup {
  readonly repositories: readonly ProjectLocalRepository[];
  readonly scripts: readonly ProjectLocalRow[];
  readonly hooks: readonly ProjectLocalRow[];
}

export interface ProjectLocalSetupPort {
  read(): Promise<ProjectLocalSetup | null>;
  editInRepository(repository: ProjectLocalRepository): Promise<void>;
}

export const PROJECT_LOCAL_SECTION_KINDS = ['script', 'hook'] as const;

export type ProjectLocalSectionKind =
  (typeof PROJECT_LOCAL_SECTION_KINDS)[number];

function sourceOfScript(kind: CoreScriptSourceKind): {
  readonly source: ProjectLocalSource;
  readonly on: boolean;
} | null {
  switch (kind) {
    case 'repo-canopy':
      return { source: 'repository', on: true };
    case 'repo-conductor':
    case 'workspace-conductor':
      return { source: 'conductor', on: true };
    case 'workspace-hook':
    case 'workspace-manifest':
      return { source: 'project', on: true };
    case 'workspace-manifest-disabled':
    case 'workspace-hook-disabled':
      return { source: 'project', on: false };
    case 'local-override':
      return { source: 'this-computer', on: true };
    case 'local-disabled':
      return { source: 'this-computer', on: false };
    case 'none':
      return null;
  }
}

function configFileOf(
  source: ProjectLocalSource,
  files: ProjectLocalConfigFiles,
): string | null {
  if (source === 'repository') return files.repository;
  if (source === 'project') return files.project;
  return null;
}

function testKeyOf(
  kind: ProjectLocalSectionKind,
  repositoryKey: string | null,
  name: string,
): string {
  const safe = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '-');
  return `${kind}-${safe(repositoryKey ?? 'project')}-${safe(name)}`;
}

export function projectLocalScriptRows(
  definitions: readonly CoreScriptDefinition[],
  repositoryKey: string | null,
  files: ProjectLocalConfigFiles,
  label: (name: string) => string = (name) => name,
): ProjectLocalRow[] {
  return definitions.flatMap((definition): ProjectLocalRow[] => {
    const origin = sourceOfScript(definition.source);
    if (origin === null) return [];
    return [
      {
        key: `script:${repositoryKey ?? ''}:${definition.name}`,
        testKey: testKeyOf('script', repositoryKey, definition.name),
        name: label(definition.name),
        repositoryKey,
        source: origin.source,
        on: origin.on && definition.state === 'enabled',
        detail: definition.state === 'enabled' ? definition.command : null,
        configFile: configFileOf(origin.source, files),
      },
    ];
  });
}

function hookActionSummary(source: CoreHookSource): string | null {
  if (source.actions === null || source.actions.length === 0) return null;
  const parts = source.actions.map((action) => {
    const value = (field: string): string | null => {
      const read: unknown = action[field];
      return typeof read === 'string' && read.trim() !== ''
        ? read.trim()
        : null;
    };
    switch (action.type) {
      case 'command':
        return value('command') ?? 'Command';
      case 'chat':
        return 'Starts a chat';
      case 'pipeline':
        return 'Runs a workflow';
    }
  });
  return parts.join(', ');
}

export function projectLocalHookRows(
  sources: readonly CoreHookSource[],
  repositoryKey: string | null,
  files: ProjectLocalConfigFiles,
  label: (triggerName: string) => string = (name) => name,
): ProjectLocalRow[] {
  return sources.flatMap((hook): ProjectLocalRow[] => {
    const origin = sourceOfScript(hook.origin);
    if (origin === null) return [];
    return [
      {
        key: `hook:${repositoryKey ?? ''}:${hook.triggerName}`,
        testKey: testKeyOf('hook', repositoryKey, hook.triggerName),
        name: label(hook.triggerName),
        repositoryKey,
        source: origin.source,
        on: origin.on && hook.actions !== null,
        detail: hookActionSummary(hook),
        configFile: configFileOf(origin.source, files),
      },
    ];
  });
}

const KNOWN_HOSTS = ['github.com', 'gitlab.com'] as const;
type KnownHost = (typeof KNOWN_HOSTS)[number];

function knownHost(host: string): KnownHost | null {
  const lower = host.toLowerCase();
  return KNOWN_HOSTS.find((candidate) => candidate === lower) ?? null;
}

function remoteParts(
  remoteUrl: string,
): { readonly host: string; readonly path: string } | null {
  const value = remoteUrl.trim();
  const scp =
    /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+):(?!\/)(.+)$/.exec(
      value,
    );
  if (scp?.[1] !== undefined && scp[2] !== undefined)
    return { host: scp[1], path: scp[2] };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!['https:', 'http:', 'ssh:', 'git+ssh:'].includes(url.protocol))
    return null;
  return { host: url.hostname, path: url.pathname };
}

export function repositoryFileUrl(
  remoteUrl: string,
  file: string,
): string | null {
  const parts = remoteParts(remoteUrl);
  if (parts === null) return null;
  const host = knownHost(parts.host);
  if (host === null) return null;
  const segments = parts.path
    .replace(/\.git\/?$/, '')
    .split('/')
    .filter((segment) => segment !== '');
  if (host === 'github.com' ? segments.length !== 2 : segments.length < 2)
    return null;
  if (segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment)))
    return null;
  const repository = segments.join('/');
  const encodedFile = file
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return host === 'github.com'
    ? `https://github.com/${repository}/blob/HEAD/${encodedFile}`
    : `https://gitlab.com/${repository}/-/blob/HEAD/${encodedFile}`;
}

export function activeProjectConfigFile(
  present: readonly string[],
  brandNames: readonly string[],
): string {
  const found = brandNames.find((name) => present.includes(name));
  const primary = brandNames[0];
  if (primary === undefined)
    throw new Error('The brand names no project config file');
  return found ?? primary;
}

export function projectLocalEditTarget(
  remoteUrl: string | null,
  hasCheckout: boolean,
  configFile: string,
): ProjectLocalEditTarget | null {
  const url =
    remoteUrl === null ? null : repositoryFileUrl(remoteUrl, configFile);
  if (url !== null) return { kind: 'web', url };
  return hasCheckout ? { kind: 'local' } : null;
}
