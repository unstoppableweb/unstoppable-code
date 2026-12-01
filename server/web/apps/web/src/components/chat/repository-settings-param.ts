/**
 * The `repositorySettings` query parameter (REG-3021): how the page a GitHub
 * round-trip started from the Repository settings tab lands back on that tab.
 *
 * Reconnect and Install leave the page for GitHub, and the connection
 * controller can only finish a GitHub callback while one is mounted on the
 * page it returns to. The tab mounts one only while its project's setup
 * failed on a connection or access problem, so the return path carries the
 * project: the page opens its settings on the Repository tab, and that tab's
 * controller then consumes the callback. Same contract as `addProject`
 * (`add-project-param.ts`): browser-safe and pure; the value is a handoff,
 * never trusted state (only a canonical project id means anything); and the
 * page removes it once it has acted on it. Only this parameter is removed:
 * the `github_cloud*` family and `addProject` belong to their own consumers.
 */

import { isCanonicalUuid } from '@/lib/uuid';
import {
  sameOriginUrl,
  type AddProjectReturnLocation,
} from './add-project-param';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import { stripGitHubCloudCallbackParams } from '@/lib/github/cloud-setup-outcome';

export const REPOSITORY_SETTINGS_PARAM = 'repositorySettings';

/**
 * A same-origin `returnTo` for the GitHub round-trip that reopens the
 * Repository tab of `workspaceId`: the current pathname and query with
 * `repositorySettings=<workspaceId>` set in place of any earlier value. The
 * fragment is dropped and the GitHub for cloud result parameters are never
 * carried forward (the next round-trip writes its own). A pathname that would
 * read as another host (`//host/…`) falls back to the bare chat page.
 */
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
  /** The project to open, or `null` when the value was not a project id. */
  readonly workspaceId: string | null;
  /** The address to replace the current one with; only the parameter is gone. */
  readonly cleanedUrl: string;
}

/**
 * Reads and removes `repositorySettings` from a full URL; `null` when the URL
 * carries none. Exactly one canonical project id opens something: an empty,
 * repeated or malformed value is consumed and opens nothing.
 */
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
