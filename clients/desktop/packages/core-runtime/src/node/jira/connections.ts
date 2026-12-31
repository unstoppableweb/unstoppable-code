import {
  ISSUE_TRACKER_CONNECTIONS_MAX,
  JIRA_CLOUD_SITE_PATTERN,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  decodeJiraConnections,
  encodeJiraConnections,
  isJiraCredentialShape,
  isNewerJiraConnectionsDocument,
  jiraCloudSiteOf,
  type CoreIntegrationIssueTrackerConnectionConnectResult,
  type CoreIntegrationIssueTrackerCredentialPresenceResult,
  type IssueTrackerConnectRefusal,
  type IssueTrackerSiteConnection,
  type JiraConnection,
} from '@canopy/protocol/canopy-core';
import type { IssueTrackerConnections } from '../issue-tracker/connections-module';
import {
  credentialMutationSettled,
  credentialStorageRefused,
} from '../vault/credential-module';
import {
  JIRA_CONNECTIONS_FAMILY_ROW,
  VAULT_FAMILY_EXECUTION_PURPOSE,
} from '../vault/families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
  type VaultFamilyAuthority,
  type VaultFamilyAuthorityOptions,
} from '../vault/github-credential-authority';
import { VAULT_FAMILY_OWNED_PUT_GENERATION } from '../vault/repository/family-custody';
import {
  JiraRequestError,
  readJiraAccount,
  readJiraLinkHost,
  type JiraFailureKind,
  type JiraTransport,
} from './client';
import type { JiraConnectionsResolution } from './issue-tracker-provider';

const CHECK_TIMEOUT_MS = 10_000;

const CONNECT_REFUSALS: Readonly<
  Record<JiraFailureKind, IssueTrackerConnectRefusal>
> = {
  notConnected: 'unauthorized',
  credentialStale: 'unreachable',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'site-not-found',
  rateLimited: 'rate-limited',
  unreachable: 'unreachable',
  deadlineExceeded: 'unreachable',
};

export function createJiraConnectionsAuthority(
  options: Omit<
    VaultFamilyAuthorityOptions,
    'fences' | 'legacyGeneration' | 'reportsDamage'
  >,
): VaultFamilyAuthority {
  return createVaultFamilyAuthority({
    ...options,
    reportsDamage: true,
    legacyGeneration: () => Promise.resolve(VAULT_FAMILY_OWNED_PUT_GENERATION),
  });
}

export interface JiraConnectionsStore extends IssueTrackerConnections {
  readonly resolve: () => Promise<JiraConnectionsResolution>;
  readonly presence: () => Promise<CoreIntegrationIssueTrackerCredentialPresenceResult>;
}

export function createJiraConnectionsStore(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly authority: Pick<VaultFamilyAuthority, 'resolve' | 'set' | 'clear'>;
  readonly transport: JiraTransport;
  readonly isGuardedEgress?: boolean;
}): JiraConnectionsStore {
  const { authority, transport } = options;
  const mayAskJira = (input: {
    readonly requireGuardedEgress?: boolean;
  }): boolean =>
    input.requireGuardedEgress !== true || options.isGuardedEgress === true;
  let tail: Promise<unknown> = Promise.resolve();
  let started = 0;
  let everySiteChanged = 0;
  const siteChanged = new Map<string, number>();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const operation = tail.then(run);
    tail = operation.catch(() => undefined);
    return operation;
  };

  const resolve = async (): Promise<JiraConnectionsResolution> => {
    const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
    if (resolved.kind === 'absent') return { kind: 'absent' };
    if (resolved.kind === 'blocked')
      return resolved.damaged === true ||
        resolved.reason === 'unconfirmed' ||
        resolved.fenceReadFailure === 'parse_failed'
        ? { kind: 'blocked', unreadable: true }
        : { kind: 'blocked' };
    try {
      const text = Buffer.from(resolved.material).toString('utf8');
      const connections = decodeJiraConnections(text);
      return connections === null
        ? isNewerJiraConnectionsDocument(text)
          ? { kind: 'blocked' }
          : { kind: 'blocked', unreadable: true }
        : {
            kind: 'ok',
            connections,
            admit: (use) => resolved.admit(use),
          };
    } finally {
      resolved.material.fill(0);
    }
  };

  const change = <T>(
    apply: (current: readonly JiraConnection[]) => {
      readonly next: readonly JiraConnection[];
      readonly value: T;
    },
    settled: (value: T) => void,
  ): Promise<T> =>
    inTurn(async () => {
      const resolved = await resolve();
      if (resolved.kind !== 'ok' && resolved.kind !== 'absent')
        throw credentialStorageRefused('storageUnavailable');
      const current = resolved.kind === 'ok' ? resolved.connections : [];
      const { next, value } = apply(current);
      if (next === current) {
        settled(value);
        return value;
      }
      if (next.length === 0) {
        credentialMutationSettled(await authority.clear(), false);
        settled(value);
        return value;
      }
      const text = encodeJiraConnections(next);
      const material = Buffer.from(text, 'utf8');
      try {
        if (material.byteLength > JIRA_CONNECTIONS_FAMILY_ROW.maxBytes)
          throw credentialStorageRefused('writeFailed');
        credentialMutationSettled(
          await authority.set({
            source: options.identity,
            legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
            material,
          }),
          true,
        );
      } finally {
        material.fill(0);
      }
      settled(value);
      return value;
    });

  const stateOf = async (
    connection: JiraConnection,
    resolved: Extract<JiraConnectionsResolution, { readonly kind: 'ok' }>,
    signal: AbortSignal,
  ): Promise<IssueTrackerSiteConnection['state']> => {
    try {
      await readJiraAccount(transport, connection, {
        signal,
        deadlineAtMs: Date.now() + CHECK_TIMEOUT_MS,
        admit: async (send) => {
          const admitted = await resolved.admit(send);
          if (admitted.kind === 'admitted') return admitted.value;
          throw new JiraRequestError('unreachable');
        },
      });
      return 'connected';
    } catch (error) {
      if (!(error instanceof JiraRequestError)) throw error;
      return error.kind === 'unauthorized' || error.kind === 'forbidden'
        ? 'reconnect'
        : 'unreachable';
    }
  };

  return {
    providerId: JIRA_ISSUE_TRACKER_PROVIDER_ID,
    resolve,
    presence: async () => {
      const resolved = await resolve();
      if (resolved.kind === 'ok')
        return {
          state: 'stored',
          custody: 'owned',
          connections: resolved.connections.map(({ site }) => ({
            providerId: JIRA_ISSUE_TRACKER_PROVIDER_ID,
            site,
          })),
        };
      return {
        state: resolved.kind === 'absent' ? 'absent' : 'unreadable',
        custody: 'owned',
        connections: [],
      };
    },
    list: async (input, { signal }) => {
      const resolved = await resolve();
      if (resolved.kind !== 'ok')
        return {
          state:
            resolved.kind === 'absent'
              ? 'absent'
              : resolved.kind === 'blocked' && resolved.unreadable
                ? 'unreadable'
                : 'unavailable',
          connections: [],
        };
      return {
        state: 'stored',
        connections: await Promise.all(
          resolved.connections.map(async (connection) => ({
            site: connection.site,
            linkHost: connection.linkHost,
            account: connection.email,
            state: mayAskJira(input)
              ? await stateOf(connection, resolved, signal)
              : 'unreachable',
          })),
        ),
      };
    },
    connect: async (
      input,
      { signal },
    ): Promise<CoreIntegrationIssueTrackerConnectionConnectResult> => {
      const refused = (
        reason: IssueTrackerConnectRefusal,
      ): CoreIntegrationIssueTrackerConnectionConnectResult => ({
        status: 'refused',
        reason,
      });
      const site = jiraCloudSiteOf(input.site);
      if (site === null) return refused('invalid-site');
      const candidate: JiraConnection = {
        site,
        email: input.account.trim(),
        token: input.secret.trim(),
        linkHost: null,
      };
      const shape = isJiraCredentialShape(candidate);
      if (!shape.email) return refused('invalid-account');
      if (!shape.token) return refused('invalid-secret');
      if (!mayAskJira(input)) return refused('unreachable');
      const order = ++started;
      let connection: JiraConnection;
      try {
        const request = {
          signal,
          deadlineAtMs: Date.now() + 2 * CHECK_TIMEOUT_MS,
        };
        const linkHost = await readJiraLinkHost(transport, candidate, request);
        await readJiraAccount(transport, candidate, request);
        connection = { ...candidate, linkHost };
      } catch (error) {
        if (error instanceof JiraRequestError)
          return refused(CONNECT_REFUSALS[error.kind]);
        throw error;
      }
      const saved = await change(
        (current) => {
          if (order < Math.max(everySiteChanged, siteChanged.get(site) ?? 0))
            throw credentialStorageRefused('writeFailed');
          const known = current.some((entry) => entry.site === site);
          if (!known && current.length >= ISSUE_TRACKER_CONNECTIONS_MAX)
            return { next: current, value: false };
          return {
            next: known
              ? current.map((entry) =>
                  entry.site === site ? connection : entry,
                )
              : [...current, connection],
            value: true,
          };
        },
        (changed) => {
          if (changed) siteChanged.set(site, order);
        },
      );
      return saved ? { status: 'connected', site } : refused('too-many-sites');
    },
    disconnect: async (site) => {
      const order = ++started;
      if (site === null) {
        await inTurn(async () => {
          credentialMutationSettled(await authority.clear(), false);
          everySiteChanged = order;
        });
        return { remaining: 0 };
      }
      if (!JIRA_CLOUD_SITE_PATTERN.test(site))
        throw credentialStorageRefused('removeFailed');
      const remaining = await change(
        (current) => {
          const next = current.filter((entry) => entry.site !== site);
          return {
            next: next.length === current.length ? current : next,
            value: next.length,
          };
        },
        () => siteChanged.set(site, order),
      );
      return { remaining };
    },
  };
}
