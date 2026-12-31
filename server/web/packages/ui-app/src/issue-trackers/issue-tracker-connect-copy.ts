import type { IssueTrackerConnectRefusal } from '@canopy/protocol/canopy-core';

export type IssueTrackerConnectField = 'site' | 'account' | 'secret';

export interface IssueTrackerConnectProblem {
  readonly field: IssueTrackerConnectField | null;
  readonly message: string;
}

export function issueTrackerConnectProblem(
  label: string,
  reason: IssueTrackerConnectRefusal,
): IssueTrackerConnectProblem {
  switch (reason) {
    case 'invalid-site':
      return {
        field: 'site',
        message:
          "Enter the site's atlassian.net address, like your-company.atlassian.net",
      };
    case 'site-not-found':
      return {
        field: 'site',
        message: `No ${label} site at this address. Check the spelling.`,
      };
    case 'invalid-account':
      return {
        field: 'account',
        message: 'Enter the email address of your Atlassian account',
      };
    case 'invalid-secret':
      return {
        field: 'secret',
        message: 'Paste the whole API token, without spaces or line breaks',
      };
    case 'unauthorized':
      return {
        field: null,
        message: `${label} didn't accept this email and API token. Check both, or create a new token without scopes.`,
      };
    case 'forbidden':
      return {
        field: null,
        message: `This account can't open this ${label} site. Ask a site admin for access, or use another account.`,
      };
    case 'rate-limited':
      return {
        field: null,
        message: `${label} is limiting requests. Wait a minute, then try again.`,
      };
    case 'unreachable':
      return {
        field: null,
        message: `Couldn't reach this ${label} site. Check your connection, then try again.`,
      };
    case 'too-many-sites':
      return {
        field: null,
        message:
          "You've connected as many sites as you can. Disconnect one, then try again.",
      };
  }
}
