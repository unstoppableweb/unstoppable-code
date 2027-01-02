import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  LINEAR_ISSUE_TRACKER,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  issueTrackerCredentialEnvSuffix,
} from '@canopy/protocol/canopy-core/core/integration/issue-tracker-descriptor';
import {
  fetchLinearTicketDetails,
  isLinearClientLike,
  type LinearTicketDetails,
} from '../../read-linear-ticket/runner';
import { createLinearClient } from '../linear-client';
import type {
  TicketDetails,
  TicketPerson,
  TicketStepProvider,
} from './provider';

const TEAM_PAGE_SIZE = 250;
const MAX_TEAM_PAGES = 20;

interface LinearTeamConnectionLike {
  nodes: { key: string }[];
  pageInfo?: {
    hasNextPage?: boolean;
    endCursor?: string | null;
  };
}

export interface LinearTeamListClientLike {
  teams(variables?: {
    first?: number;
    after?: string;
  }): Promise<LinearTeamConnectionLike>;
}

export function isLinearTeamListClientLike(
  value: unknown,
): value is LinearTeamListClientLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'teams' in value &&
    typeof value.teams === 'function'
  );
}

export function readLinearApiKey(env: NodeJS.ProcessEnv): string {
  return (
    getBrandEnv(
      env,
      issueTrackerCredentialEnvSuffix(LINEAR_ISSUE_TRACKER_PROVIDER_ID),
    )?.trim() ?? ''
  );
}

export async function fetchLinearTeamPrefixes(
  client: LinearTeamListClientLike,
): Promise<string[]> {
  const prefixes = new Set<string>();
  let after: string | undefined;

  for (let page = 0; page < MAX_TEAM_PAGES; page++) {
    const payload = await client.teams({ first: TEAM_PAGE_SIZE, after });
    for (const team of payload.nodes) {
      const key = typeof team.key === 'string' ? team.key.trim() : '';
      if (key.length > 0) {
        prefixes.add(key.toUpperCase());
      }
    }

    if (!payload.pageInfo?.hasNextPage || !payload.pageInfo.endCursor) {
      break;
    }
    after = payload.pageInfo.endCursor;
  }

  return Array.from(prefixes).sort((left, right) => left.localeCompare(right));
}

function linearPerson(
  person: LinearTicketDetails['assignee'],
): TicketPerson | null {
  if (!person) return null;
  return {
    name: person.display_name || person.name,
    email: person.email || null,
  };
}

export function linearTicketDetails(
  details: LinearTicketDetails,
): TicketDetails {
  return {
    provider: LINEAR_ISSUE_TRACKER.id,
    provider_label: LINEAR_ISSUE_TRACKER.label,
    fetched_at: details.fetched_at,
    ticket_id: details.ticket_id,
    key_prefix:
      details.team?.key ?? LINEAR_ISSUE_TRACKER.keyPrefixOf(details.ticket_id),
    title: details.title,
    description: details.description,
    url: details.url,
    status: details.status?.name ?? null,
    status_type: details.status?.type ?? null,
    priority: details.priority_label,
    assignee: linearPerson(details.assignee),
    creator: linearPerson(details.creator),
    project: details.project?.name ?? null,
    parent_ticket_id: details.parent?.ticket_id ?? null,
    labels: details.labels.map((label) => label.name),
    branch_name: details.branch_name || null,
    due_date: details.due_date,
    created_at: details.created_at,
    updated_at: details.updated_at,
  };
}

export const LINEAR_TICKET_STEP_PROVIDER: TicketStepProvider = {
  descriptor: LINEAR_ISSUE_TRACKER,
  openSession: (apiKey) => {
    let client: unknown = null;
    const linearClient = (): unknown => {
      client ??= createLinearClient(apiKey);
      return client;
    };
    return {
      listKeyPrefixes: async () => {
        const teamClient = linearClient();
        if (!isLinearTeamListClientLike(teamClient)) {
          throw new Error('Linear client cannot list teams');
        }
        return fetchLinearTeamPrefixes(teamClient);
      },
      readTicket: async (ticketId) => {
        const issueClient = linearClient();
        if (!isLinearClientLike(issueClient)) {
          throw new Error('Linear client is unavailable');
        }
        return linearTicketDetails(
          await fetchLinearTicketDetails(issueClient, ticketId),
        );
      },
    };
  },
};
