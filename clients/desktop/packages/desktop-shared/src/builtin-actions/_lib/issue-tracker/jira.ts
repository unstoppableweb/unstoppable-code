import {
  decodeJiraConnections,
  jiraRedactionForms,
} from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import {
  createJiraIssueTracker,
  JIRA_ISSUE_TRACKER,
  jiraProjectKeyOf,
} from '@canopy/protocol/canopy-core/core/integration/jira-issue-tracker';
import { deriveIssueBranchName } from '@canopy/protocol/issue-trackers/branch-name';
import {
  JiraRequestError,
  withConfirmedJiraToken,
  type JiraConnection,
  type JiraTransport,
} from '@canopy/core-runtime/node/jira/client';
import {
  listJiraProjectKeys,
  readJiraTicket,
  type JiraRequestScope,
  type JiraTicket,
} from '@canopy/core-runtime/node/jira/issue';
import {
  IncompleteKeyPrefixesError,
  type TicketDetails,
  type TicketStepProvider,
} from './provider';

type SiteResult<T> =
  | { readonly ok: true; readonly site: string; readonly value: T }
  | {
      readonly ok: false;
      readonly site: string;
      readonly error: JiraRequestError;
    };

function jiraTransport(): JiraTransport {
  const endpoint =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_JIRA_API_BASE_URL__ === 'string'
      ? __CANOPY_JIRA_API_BASE_URL__.trim()
      : '';
  return {
    send: globalThis.fetch,
    ...(endpoint === '' ? {} : { endpoint }),
  };
}

function savedConnections(credential: string): readonly JiraConnection[] {
  const connections = decodeJiraConnections(credential);
  if (connections === null)
    throw new Error(
      "the saved Jira connection can't be read. Connect the site again in Settings → Jira.",
    );
  return connections;
}

function describeFailure(site: string, error: JiraRequestError): string {
  const reason = `${site}: ${error.message}`;
  return error.kind === 'unauthorized'
    ? `${reason} Reconnect it in Settings → Jira.`
    : reason;
}

function scopesAt(
  scopes: readonly JiraRequestScope[],
  site: string,
): readonly JiraRequestScope[] {
  return scopes.filter(
    ({ connection }) =>
      connection.site === site || connection.linkHost === site,
  );
}

function atSite(
  scopes: readonly JiraRequestScope[],
  site: string | undefined,
): readonly JiraRequestScope[] {
  if (site === undefined) return scopes;
  const matching = scopesAt(scopes, site);
  if (matching.length === 0)
    throw new Error(`${site} isn't a connected Jira site.`);
  return matching;
}

function readSites<T>(
  scopes: readonly JiraRequestScope[],
  read: (scope: JiraRequestScope) => Promise<T>,
  isInconclusive: (value: T) => boolean,
): Promise<readonly SiteResult<T>[]> {
  return Promise.all(
    scopes.map(async (scope): Promise<SiteResult<T>> => {
      const { site } = scope.connection;
      try {
        return {
          ok: true,
          site,
          value: await withConfirmedJiraToken(
            scope.transport,
            scope.connection,
            () => read(scope),
            isInconclusive,
          ),
        };
      } catch (error) {
        if (error instanceof JiraRequestError)
          return { ok: false, site, error };
        throw error;
      }
    }),
  );
}

function ticketDetails({
  issue,
  assignee,
  creator,
  parentKey,
  labels,
  dueDate,
  createdAt,
}: JiraTicket): TicketDetails {
  return {
    provider: JIRA_ISSUE_TRACKER.id,
    provider_label: JIRA_ISSUE_TRACKER.label,
    fetched_at: new Date().toISOString(),
    ticket_id: issue.key,
    key_prefix: jiraProjectKeyOf(issue.key),
    title: issue.summary,
    description: issue.description,
    url: issue.url,
    status: issue.status,
    status_type: issue.statusType,
    priority: issue.priority,
    assignee,
    creator,
    project: issue.project,
    parent_ticket_id: parentKey,
    labels,
    branch_name: deriveIssueBranchName({
      identifier: issue.key,
      title: issue.summary,
    }),
    due_date: dueDate,
    created_at: createdAt,
    updated_at: issue.updatedAt || null,
  };
}

async function readTicket(
  scopes: readonly JiraRequestScope[],
  ticketId: string,
): Promise<TicketDetails> {
  const results = await readSites(
    scopes,
    (scope) => readJiraTicket(scope, ticketId),
    () => false,
  );
  const found = results.flatMap((result) => (result.ok ? [result] : []));
  const failures = results.flatMap((result) => (result.ok ? [] : [result]));
  const unanswered = failures.find(
    ({ error }) =>
      error.kind !== 'notFound' &&
      !(found.length > 0 && error.kind === 'forbidden'),
  );
  if (unanswered !== undefined) {
    const failure = describeFailure(unanswered.site, unanswered.error);
    throw new Error(
      found.length > 0
        ? `${ticketId} may be an issue on more than one site. ${failure} Or use a link to the issue instead of its key.`
        : failure,
    );
  }
  const [ticket, other] = found;
  if (ticket === undefined) throw new JiraRequestError('notFound');
  if (other !== undefined)
    throw new Error(
      `${ticketId} is an issue on ${found
        .map(({ site }) => site)
        .join(' and ')}. Use a link to the issue instead of its key.`,
    );
  return ticketDetails(ticket.value);
}

async function listKeyPrefixes(
  scopes: readonly JiraRequestScope[],
): Promise<readonly string[]> {
  const results = await readSites(
    scopes,
    listJiraProjectKeys,
    (keys) => keys.length === 0,
  );
  const keys = results.flatMap((result) => (result.ok ? result.value : []));
  const failures = results.flatMap((result) =>
    result.ok ? [] : [describeFailure(result.site, result.error)],
  );
  if (failures.length > 0)
    throw new IncompleteKeyPrefixesError(keys, failures.join(' '));
  return keys;
}

export const JIRA_TICKET_STEP_PROVIDER: TicketStepProvider = {
  descriptor: JIRA_ISSUE_TRACKER,
  readsLinkedSite: true,
  skippedUntilConnected: true,
  notConnected:
    "Jira issues can't be read because this run has no Jira connection",
  connectedAs: (credential) => ({
    ...JIRA_TICKET_STEP_PROVIDER,
    descriptor: createJiraIssueTracker(decodeJiraConnections(credential) ?? []),
  }),
  openSession: (credential) => {
    const connections = savedConnections(credential);
    const transport = jiraTransport();
    const redactionForms = jiraRedactionForms(connections);
    const scopes = connections.map((connection) => ({
      transport,
      connection,
      redactionForms,
    }));
    return {
      listKeyPrefixes: async (site) => listKeyPrefixes(atSite(scopes, site)),
      readTicket: async (ticketId, site) =>
        readTicket(atSite(scopes, site), ticketId),
      isConnectedSite: (site) => scopesAt(scopes, site).length > 0,
    };
  },
};
