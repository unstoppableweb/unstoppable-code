import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { stripGitHubCloudCallbackParams } from '@/lib/github/cloud-setup-outcome';

export const ADD_PROJECT_PARAM = 'addProject';

export const ADD_PROJECT_SOURCES = [
  'cowork',
  'github',
  'url',
  'create-new',
] as const;
export type AddProjectSource = (typeof ADD_PROJECT_SOURCES)[number];

export const DEFAULT_ADD_PROJECT_SOURCE: AddProjectSource = 'cowork';

export function isAddProjectSource(value: unknown): value is AddProjectSource {
  return ADD_PROJECT_SOURCES.some((source) => source === value);
}

export function cloudGitUserKey({
  accountKey,
  cloudAgentsEnabled,
  cloudGitEnabled,
}: {
  readonly accountKey: string | undefined;
  readonly cloudAgentsEnabled: boolean;
  readonly cloudGitEnabled: boolean;
}): string | undefined {
  if (!cloudAgentsEnabled || !cloudGitEnabled) return undefined;
  return accountKey === '' ? undefined : accountKey;
}

export interface AddProjectCloudGit {
  readonly userId: string;
  readonly initialSource: AddProjectSource;
  readonly returnTo: string;
}

export type AddProjectParam =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'source'; readonly source: AddProjectSource };

export function readAddProjectParam(params: URLSearchParams): AddProjectParam {
  if (!params.has(ADD_PROJECT_PARAM)) return { kind: 'absent' };
  const values = params.getAll(ADD_PROJECT_PARAM);
  const [value] = values;
  return values.length === 1 && isAddProjectSource(value)
    ? { kind: 'source', source: value }
    : { kind: 'invalid' };
}

export interface ConsumedAddProjectParam {
  readonly source: AddProjectSource | null;
  readonly cleanedUrl: string;
}

export function consumeAddProjectParam(
  href: string,
): ConsumedAddProjectParam | null {
  const url = new URL(href);
  const param = readAddProjectParam(url.searchParams);
  if (param.kind === 'absent') return null;
  url.searchParams.delete(ADD_PROJECT_PARAM);
  return {
    source: param.kind === 'source' ? param.source : null,
    cleanedUrl: `${url.pathname}${url.search}${url.hash}`,
  };
}

export interface AddProjectReturnLocation {
  readonly origin: string;
  readonly pathname: string;
  readonly search: string;
}

export function addProjectReturnTo(
  source: AddProjectSource,
  location: AddProjectReturnLocation,
): string {
  const url = sameOriginUrl(location) ?? new URL(CHAT_PAGE, location.origin);
  stripGitHubCloudCallbackParams(url.searchParams);
  url.searchParams.set(ADD_PROJECT_PARAM, source);
  return `${url.pathname}${url.search}`;
}

export function sameOriginUrl(location: AddProjectReturnLocation): URL | null {
  if (location.pathname.startsWith('//')) return null;
  try {
    const url = new URL(
      `${location.pathname}${location.search}`,
      location.origin,
    );
    return url.origin === location.origin ? url : null;
  } catch {
    return null;
  }
}
