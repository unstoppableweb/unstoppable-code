import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  LINEAR_WORKSPACE_SLUG_PATTERN,
  linearTeamKeyOf,
} from '../../../reference-previews';

export const LINEAR_ISSUE_TRACKER_PROVIDER_ID = 'linear';

export const ISSUE_TRACKER_CONNECTIONS_MAX = 16;

export function issueTrackerCredentialEnvSuffix(providerId: string): string {
  return `${providerId.toUpperCase().replace(/-/g, '_')}_API_KEY`;
}

export interface IssueTrackerLink {
  readonly identifier: string;
  readonly site: string;
}

export interface IssueTrackerProviderDescriptor {
  readonly id: string;
  readonly label: string;
  isIssueIdentifier(value: string): boolean;
  keyPrefixOf(identifier: string): string | null;
  parseLink(url: string): IssueTrackerLink | null;
}

const LINEAR_ISSUE_LINK_PATTERN =
  /^(?:https?:\/\/)?(?:www\.)?linear\.app\/([^/\s?#]+)\/issue\/([^/\s?#]+)/i;

export const LINEAR_ISSUE_TRACKER: IssueTrackerProviderDescriptor = {
  id: LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  label: 'Linear',
  isIssueIdentifier: (value) => LINEAR_ISSUE_IDENTIFIER_PATTERN.test(value),
  keyPrefixOf: (identifier) =>
    LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier)
      ? linearTeamKeyOf(identifier)
      : null,
  parseLink: (url) => {
    const match = LINEAR_ISSUE_LINK_PATTERN.exec(url.trim());
    const site = match?.[1]?.toLowerCase();
    const identifier = match?.[2]?.toUpperCase();
    if (
      site === undefined ||
      identifier === undefined ||
      !LINEAR_WORKSPACE_SLUG_PATTERN.test(site) ||
      !LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier)
    )
      return null;
    return { identifier, site };
  },
};
