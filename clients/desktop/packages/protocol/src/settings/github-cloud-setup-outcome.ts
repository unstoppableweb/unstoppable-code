import {
  isGitHubCloudConnectIntent,
  type GitHubCloudConnectIntent,
} from './account-github';
import {
  GITHUB_CLOUD_ERROR_CODES,
  type GitHubCloudErrorCode,
} from './github-cloud-errors';

export const GITHUB_CLOUD_SETUP_OUTCOME_PARAM = 'github_cloud';
export const GITHUB_CLOUD_SETUP_REASON_PARAM = 'github_cloud_reason';
export const GITHUB_CLOUD_LINK_INTENT_PARAM = 'github_cloud_intent';

const BETTER_AUTH_ERROR_PARAM = 'error';
const BETTER_AUTH_ERROR_DESCRIPTION_PARAM = 'error_description';
const BETTER_AUTH_LINKED_TO_ANOTHER_USER =
  'account_already_linked_to_different_user';

const NAMESPACED_PARAMS = [
  GITHUB_CLOUD_SETUP_OUTCOME_PARAM,
  GITHUB_CLOUD_SETUP_REASON_PARAM,
  GITHUB_CLOUD_LINK_INTENT_PARAM,
] as const;

export const GITHUB_CLOUD_SETUP_OUTCOMES = [
  'connected',
  'requested',
  'unavailable',
  'error',
] as const;
export type GitHubCloudSetupOutcome =
  (typeof GITHUB_CLOUD_SETUP_OUTCOMES)[number];

export const GITHUB_CLOUD_LINK_OUTCOMES = ['linked', 'link_error'] as const;
export type GitHubCloudLinkOutcome =
  (typeof GITHUB_CLOUD_LINK_OUTCOMES)[number];

export const GITHUB_CLOUD_SETUP_INTERNAL_ERROR = 'internal_error';

export const GITHUB_CLOUD_SETUP_ERROR_REASONS = [
  ...GITHUB_CLOUD_ERROR_CODES,
  GITHUB_CLOUD_SETUP_INTERNAL_ERROR,
] as const;
export type GitHubCloudSetupErrorReason =
  | GitHubCloudErrorCode
  | typeof GITHUB_CLOUD_SETUP_INTERNAL_ERROR;

export type GitHubCloudSetupResult =
  | { outcome: Exclude<GitHubCloudSetupOutcome, 'error'> }
  | { outcome: 'error'; reason: GitHubCloudSetupErrorReason };

export type GitHubCloudLinkError = 'identity-linked-elsewhere' | 'link-failed';

export type GitHubCloudLinkMarker =
  | { outcome: 'linked'; intent: GitHubCloudConnectIntent }
  | { outcome: 'link_error' };

export type GitHubCloudLinkResult =
  | { outcome: 'linked'; intent: GitHubCloudConnectIntent }
  | { outcome: 'link_error'; linkError: GitHubCloudLinkError };

export type GitHubCloudCallbackResult =
  | GitHubCloudSetupResult
  | GitHubCloudLinkResult;

export function isGitHubCloudSetupErrorReason(
  value: unknown,
): value is GitHubCloudSetupErrorReason {
  return GITHUB_CLOUD_SETUP_ERROR_REASONS.some((reason) => reason === value);
}

function deleteNamespacedParams(params: URLSearchParams): void {
  for (const name of NAMESPACED_PARAMS) params.delete(name);
}

export function writeGitHubCloudSetupResult(
  params: URLSearchParams,
  result: GitHubCloudSetupResult,
): void {
  deleteNamespacedParams(params);
  params.set(GITHUB_CLOUD_SETUP_OUTCOME_PARAM, result.outcome);
  if (result.outcome === 'error') {
    params.set(GITHUB_CLOUD_SETUP_REASON_PARAM, result.reason);
  }
}

export function writeGitHubCloudLinkMarker(
  params: URLSearchParams,
  marker: GitHubCloudLinkMarker,
): void {
  deleteNamespacedParams(params);
  params.set(GITHUB_CLOUD_SETUP_OUTCOME_PARAM, marker.outcome);
  if (marker.outcome === 'linked' && marker.intent !== 'connect') {
    params.set(GITHUB_CLOUD_LINK_INTENT_PARAM, marker.intent);
  }
}

function lastValue(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length > 0 ? values[values.length - 1] : null;
}

export function readGitHubCloudSetupResult(
  params: URLSearchParams,
): GitHubCloudCallbackResult | null {
  const outcome = params.get(GITHUB_CLOUD_SETUP_OUTCOME_PARAM);
  switch (outcome) {
    case 'connected':
    case 'requested':
    case 'unavailable':
      return { outcome };
    case 'error': {
      const reason = params.get(GITHUB_CLOUD_SETUP_REASON_PARAM);
      return {
        outcome,
        reason: isGitHubCloudSetupErrorReason(reason)
          ? reason
          : GITHUB_CLOUD_SETUP_INTERNAL_ERROR,
      };
    }
    case 'linked': {
      const intent = params.get(GITHUB_CLOUD_LINK_INTENT_PARAM);
      return {
        outcome,
        intent: isGitHubCloudConnectIntent(intent) ? intent : 'connect',
      };
    }
    case 'link_error':
      return {
        outcome,
        linkError:
          lastValue(params, BETTER_AUTH_ERROR_PARAM) ===
          BETTER_AUTH_LINKED_TO_ANOTHER_USER
            ? 'identity-linked-elsewhere'
            : 'link-failed',
      };
    default:
      return null;
  }
}

function deleteLastValue(params: URLSearchParams, name: string): void {
  const entries: Array<[string, string]> = [];
  params.forEach((value, key) => {
    entries.push([key, value]);
  });
  const index = entries.map(([key]) => key).lastIndexOf(name);
  if (index < 0) return;
  entries.splice(index, 1);
  entries
    .map(([key]) => key)
    .concat(name)
    .forEach((key) => params.delete(key));
  entries.forEach(([key, value]) => params.append(key, value));
}

export function stripGitHubCloudCallbackParams(
  params: URLSearchParams,
): boolean {
  const present = NAMESPACED_PARAMS.some((name) => params.has(name));
  if (!present) return false;
  if (params.get(GITHUB_CLOUD_SETUP_OUTCOME_PARAM) === 'link_error') {
    deleteLastValue(params, BETTER_AUTH_ERROR_PARAM);
    deleteLastValue(params, BETTER_AUTH_ERROR_DESCRIPTION_PARAM);
  }
  deleteNamespacedParams(params);
  return true;
}
