import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';
import { WORKSPACE_LABEL, WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import type {
  McpNeedsYouAccount,
  McpNeedsYouAccounts,
  ProjectSelection,
} from './mcp-needs-you-model';
import type { McpNeedsYouConnectFinish } from './mcp-needs-you-connect-finish';

/** What a Use here wrote, project by project. */
export interface McpNeedsYouUseHereResult {
  /** Projects it turned the account on in. */
  readonly added: number;
  /** Projects where one of the member's accounts was already selected. */
  readonly skipped: number;
  readonly failed: number;
  /**
   * Projects no longer recommended there (switched off, served another way)
   * or no longer that organization project, left alone.
   */
  readonly excluded: number;
  /** Projects with an older account choice it couldn't resolve, left alone. */
  readonly unresolved: number;
  /** The run stopped early, so the remaining projects were left. */
  readonly stopped: boolean;
  /** It stopped because the account was turned off or needs signing in. */
  readonly accountNeedsAttention: boolean;
  /** It stopped because the member signed out. */
  readonly signedOut?: boolean;
  /** It stopped because the account isn't connected any more. */
  readonly accountRemoved?: boolean;
  /**
   * It stopped because the server it reached doesn't serve Use here yet
   * (a deploy still rolling out); a later try can finish.
   */
  readonly notServedYet?: boolean;
  /**
   * Nothing to turn it on in: the member has no projects the recommendation
   * covers here yet. The recommendation still stands.
   */
  readonly noDestinations?: boolean;
}

export interface McpNeedsYouHost {
  readonly accounts: McpNeedsYouAccounts;
  /** The current inventory shows a device install. It doesn't prove sign-in. */
  readonly hasDeviceCopy?: (serverKey: string) => boolean;
  /** Restrictions from the catalog snapshot used by the connection detail. */
  readonly catalogDesktopOnlyKeys?: ReadonlySet<string>;
  /**
   * Whether the member's own defaults for the project select one of
   * `usableConnectionIds` (usable after the server's account check) for the
   * server; see {@link ProjectSelection}.
   */
  readonly selectsUsableAccount: (
    projectId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
    /** The recommendation's organization; the project must belong to it. */
    organizationId?: string,
  ) => ProjectSelection;
  /**
   * The same for an organization recommendation: whether every project of
   * that organization the host tracks selects a usable account. Absent
   * where the host tracks no organization projects.
   */
  readonly selectsUsableAccountInOrganization?: (
    organizationId: string,
    serverKey: string,
    usableConnectionIds: ReadonlySet<string>,
  ) => ProjectSelection;
  /** A false result leaves a retry on the row. A superseded open settles without one. */
  readonly openConnect: (
    serverKey: string,
    desktopOnly?: { readonly isCurrent: () => boolean },
  ) => void | Promise<boolean | undefined>;
  /**
   * Whether `openConnect` would open something now, such as once the
   * catalog has loaded the server. Absent means always.
   */
  readonly canConnect?: (serverKey: string, desktopOnly: boolean) => boolean;
  /**
   * Whether the connector catalog `canConnect` checks has loaded. Once it
   * has, a false `canConnect` means this app doesn't offer the connector,
   * which a row says instead of leaving Connect disabled. Absent: unknown.
   */
  readonly connectorsLoaded?: boolean;
  /** Always opens an account in `accounts`; any other may do nothing. */
  readonly openAccount: (serverKey: string, connectionId: string) => void;
  /**
   * Turns `account` on in every project the scopes cover, in one step, never
   * replacing a choice. Absent where the host can't write project defaults;
   * Use here then opens the account instead.
   */
  readonly useHere?: (request: {
    readonly serverKey: string;
    readonly account: McpNeedsYouAccount;
    readonly scopes: readonly RecommendedConnectorScopeEntry[];
    /**
     * Whether the action that asked is still the latest: checked after each
     * awaited read and just before each write, so a superseded run writes
     * nothing more.
     */
    readonly isCurrent?: () => boolean;
  }) => Promise<McpNeedsYouUseHereResult>;
  /**
   * Whether `signIn` would start now, such as once the catalog confirms the
   * account's connector. Absent means always.
   */
  readonly canSignIn?: (connectionId: string) => boolean;
  /**
   * For an account in `accounts`, starts its sign-in, or opens the account
   * where one can't start: never nothing. The server can ask for a sign-in
   * this list doesn't show a need for, such as a pending, disconnected or
   * stale connection.
   */
  readonly signIn: (connectionId: string) => void;
  readonly addAnotherAccount: (serverKey: string) => void;
  /** Called when a Not now or Undo lands, for hosts that keep their own reads. */
  readonly onRecommendationsChanged?: () => void;
  /**
   * Connect finishes the setup (phase 04d): present where the host can Use
   * here, kept by the host's page so it outlives this section.
   */
  readonly connectFinish?: McpNeedsYouConnectFinish;
  /**
   * Whether this page's own sign-in connected `account` at or after `since`
   * (epoch ms). Without it a Connect never finishes the setup by itself:
   * the row offers Use here once the account connects.
   */
  readonly signedInHere?: (
    account: McpNeedsYouAccount,
    since: number,
  ) => boolean;
  /** Whether `useHere` can write a scope; absent means every scope. */
  readonly canUseHereIn?: (scope: RecommendedConnectorScopeEntry) => boolean;
  /** False while `useHere`'s destinations are still loading. */
  readonly useHereReady?: boolean;
  /**
   * The member signed out, where the host's session outlives it (desktop):
   * a Connect's pending setup and its last result end with the account.
   */
  readonly signedOut?: boolean;
}

const PROJECT = WORKSPACE_LABEL.toLowerCase();
const PROJECTS = WORKSPACE_LABEL_PLURAL.toLowerCase();

function projects(count: number): string {
  return `${String(count)} ${count === 1 ? PROJECT : PROJECTS}`;
}

/** What a Use here did, after the connector's name. */
export function summarizeUseHere(result: McpNeedsYouUseHereResult): string {
  if (result.noDestinations === true)
    return `isn’t on yet: you have no ${PROJECTS} it’s recommended for here.`;
  // "Already on" only for projects confirmed to have one of their accounts.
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
        ? // Chosen, not necessarily usable: an expired choice is kept too.
          [`already had one of your accounts in ${projects(result.skipped)}.`]
        : onlyExcluded
          ? [`isn’t recommended for those ${PROJECTS} any more.`]
          : ['isn’t on yet.'];
  if (result.added > 0 && result.skipped > 0)
    parts.push(`${projects(result.skipped)} already had one of your accounts.`);
  // Projects no longer recommended are counted whenever something else
  // happened too; alone, the first sentence already says so.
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
