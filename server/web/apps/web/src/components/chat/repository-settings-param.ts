import { isCanonicalUuid } from '@/lib/uuid';
import {
  sameOriginUrl,
  type AddProjectReturnLocation,
} from './add-project-param';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { stripGitHubCloudCallbackParams } from '@/lib/github/cloud-setup-outcome';

export const REPOSITORY_SETTINGS_PARAM = 'repositorySettings';

export function repositorySettingsReturnTo(
  workspaceId: string,
  location: AddProjectReturnLocation,
): string {
  const url = sameOriginUrl(location) ?? new URL(CHAT_PAGE, location.origin);
  stripGitHubCloudCallbackParams(url.searchParams);
  url.searchParams.set(REPOSITORY_SETTINGS_PARAM, workspaceId);
  return `${url.pathname}${url.search}`;
}

export interface ConsumedRepositorySettingsParam {
  readonly workspaceId: string | null;
  readonly cleanedUrl: string;
}

export function consumeRepositorySettingsParam(
  href: string,
): ConsumedRepositorySettingsParam | null {
  const url = new URL(href);
  if (!url.searchParams.has(REPOSITORY_SETTINGS_PARAM)) return null;
  const values = url.searchParams.getAll(REPOSITORY_SETTINGS_PARAM);
  const [value] = values;
  const workspaceId =
    values.length === 1 && value !== undefined && isCanonicalUuid(value)
      ? value
      : null;
  url.searchParams.delete(REPOSITORY_SETTINGS_PARAM);
  return {
    workspaceId,
    cleanedUrl: `${url.pathname}${url.search}${url.hash}`,
  };
}
