import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import { WORKSPACE_LABEL, WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import type {
  McpNeedsYouAccount,
  McpNeedsYouAccounts,
  ProjectSelection,
} from './mcp-needs-you-model';
import type { McpNeedsYouConnectFinish } from './mcp-needs-you-connect-finish';

export interface McpNeedsYouUseHereResult {
  readonly added: number;
  readonly skipped: number;
  readonly failed: number;
  readonly excluded: number;
  readonly unresolved: number;
  readonly stopped: boolean;
  readonly accountNeedsAttention: boolean;
  readonly signedOut?: boolean;
  readonly accountRemoved?: boolean;
  readonly notServedYet?: boolean;
  readonly noDestinations?: boolean;
}

export interface McpNeedsYouHost {
  readonly accounts: McpNeedsYouAccounts;
  readonly hasDeviceCopy?: (serverKey: string) => boolean;
  readonly catalogDesktopOnlyKeys?: ReadonlySet<string>;
  readonly selectsUsableAccount: (
    projectId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
    organizationId?: string,
  ) => ProjectSelection;
  readonly selectsUsableAccountInOrganization?: (
    organizationId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
  ) => ProjectSelection;
  readonly openConnect: (
    serverKey: string,
    desktopOnly?: { readonly isCurrent: () => boolean },
  ) => void | Promise<boolean | undefined>;
  readonly canConnect?: (serverKey: string, desktopOnly: boolean) => boolean;
  readonly connectorsLoaded?: boolean;
  readonly openAccount: (serverKey: string, connectionId: string) => void;
  readonly useHere?: (request: {
    readonly serverKey: string;
    readonly account: McpNeedsYouAccount;
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
    readonly isCurrent?: () => boolean;
  }) => Promise<McpNeedsYouUseHereResult>;
  readonly canSignIn?: (connectionId: string) => boolean;
  readonly signIn: (connectionId: string) => void;
  readonly addAnotherAccount: (serverKey: string) => void;
  readonly onRecommendationsChanged?: () => void;
  readonly connectFinish?: McpNeedsYouConnectFinish;
  readonly signedInHere?: (
    account: McpNeedsYouAccount,
    since: number,
  ) => boolean;
  readonly canUseHereIn?: (scope: RecommendedConnectorScopeEntry) => boolean;
  readonly useHereReady?: boolean;
  readonly signedOut?: boolean;
}

const PROJECT = WORKSPACE_LABEL.toLowerCase();
const PROJECTS = WORKSPACE_LABEL_PLURAL.toLowerCase();

function projects(count: number): string {
  return `${String(count)} ${count === 1 ? PROJECT : PROJECTS}`;
}

export function summarizeUseHere(result: McpNeedsYouUseHereResult): string {
  if (result.noDestinations === true)
    return `isn’t on yet: you have no ${PROJECTS} it’s recommended for here.`;
  const onlyExcluded =
    result.added === 0 &&
    result.skipped === 0 &&
    result.failed === 0 &&
    !result.stopped &&
    result.unresolved === 0;
  const parts =
    result.added > 0
      ? [`is on in ${projects(result.added)}.`]
      : result.skipped > 0
        ? [`already had one of your accounts in ${projects(result.skipped)}.`]
        : onlyExcluded
          ? [`isn’t recommended for those ${PROJECTS} any more.`]
          : ['isn’t on yet.'];
  if (result.added > 0 && result.skipped > 0)
    parts.push(`${projects(result.skipped)} already had one of your accounts.`);
  if (result.excluded > 0 && !onlyExcluded)
    parts.push(
      `Left out ${projects(result.excluded)} it isn’t recommended for any more.`,
    );
  if (result.unresolved > 0)
    parts.push(
      `${projects(result.unresolved)} ${result.unresolved === 1 ? 'has' : 'have'} an older account choice to check first.`,
    );
  if (result.failed > 0)
    parts.push(`Couldn’t turn it on in ${projects(result.failed)}.`);
  if (result.accountNeedsAttention)
    parts.push(
      'Your account needs attention first: open it to log in or turn it on.',
    );
  else if (result.accountRemoved)
    parts.push('That account isn’t connected any more. Connect it again.');
  else if (result.notServedYet)
    parts.push('Use here isn’t available yet. Try again in a few minutes.');
  else if (result.signedOut)
    parts.push('Stopped because you signed out. Log in again to finish.');
  else if (result.stopped)
    parts.push('Stopped because you signed out or switched accounts.');
  return parts.join(' ');
}
