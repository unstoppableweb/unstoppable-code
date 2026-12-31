import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-descriptor';

export interface TicketPerson {
  readonly name: string;
  readonly email: string | null;
}

export interface TicketDetails {
  readonly provider: string;
  readonly provider_label: string;
  readonly fetched_at: string;
  readonly ticket_id: string;
  readonly key_prefix: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly url: string;
  readonly status: string | null;
  readonly status_type: string | null;
  readonly priority: string | null;
  readonly assignee: TicketPerson | null;
  readonly creator: TicketPerson | null;
  readonly project: string | null;
  readonly parent_ticket_id: string | null;
  readonly labels: readonly string[];
  readonly branch_name: string | null;
  readonly due_date: string | null;
  readonly created_at: string | null;
  readonly updated_at: string | null;
}

export interface TicketTrackerSession {
  listKeyPrefixes(site?: string): Promise<readonly string[]>;
  readTicket(ticketId: string, site?: string): Promise<TicketDetails>;
  isConnectedSite?(site: string): boolean;
}

export interface TicketStepProvider {
  readonly descriptor: IssueTrackerProviderDescriptor;
  readonly readsLinkedSite?: boolean;
  readonly skippedUntilConnected?: boolean;
  readonly notConnected?: string;
  connectedAs?(credential: string): TicketStepProvider;
  openSession(credential: string): TicketTrackerSession;
}

export class IncompleteKeyPrefixesError extends Error {
  override readonly name = 'IncompleteKeyPrefixesError';
  constructor(
    readonly keyPrefixes: readonly string[],
    message: string,
  ) {
    super(message);
  }
}
