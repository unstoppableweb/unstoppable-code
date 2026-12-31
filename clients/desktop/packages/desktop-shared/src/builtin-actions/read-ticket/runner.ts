import { runWithActionEnvironment } from '../_lib/action-env';
import { narrowByKeyPrefix } from '../_lib/issue-tracker/key-prefixes';
import type { TicketDetails } from '../_lib/issue-tracker/provider';
import {
  connectedTicketProviders,
  DEFAULT_TICKET_STEP_DEPENDENCIES,
  describeUnopenedTicketTrackers,
  describeUnreadableTicketKey,
  openConsultedTicketTrackers,
  openTicketTracker,
  resolveTicketTrackers,
  ticketKeyPattern,
  ticketTrackerUnavailable,
  type TicketStepDependencies,
  type TicketTracker,
} from '../_lib/issue-tracker/resolve';
import { setOutput, writeOutputFile } from '../_lib/output';
import { toSingleLine } from '../_lib/single-line';

interface TicketReference {
  readonly tracker: TicketTracker;
  readonly ticketId: string;
  readonly site?: string;
  readonly note: string | null;
}

function linkedTicket(
  input: string,
  dependencies: TicketStepDependencies,
  env: NodeJS.ProcessEnv,
): TicketReference | null {
  const connected = connectedTicketProviders(dependencies.providers, env);
  const notConnected = dependencies.providers.filter(
    ({ descriptor }) =>
      !connected.some((provider) => provider.descriptor.id === descriptor.id),
  );
  for (const provider of [...connected, ...notConnected]) {
    const link = provider.descriptor.parseLink(input);
    if (link === null) continue;
    return {
      tracker: openTicketTracker(provider, env),
      ticketId: link.identifier,
      site: link.site,
      note: null,
    };
  }
  return null;
}

async function keyedTicket(
  input: string,
  consulted: readonly TicketTracker[],
): Promise<TicketReference> {
  const [ticketId] = Array.from(
    input.matchAll(ticketKeyPattern(consulted.map(({ provider }) => provider))),
    ([key]) => key.toUpperCase(),
  );
  if (ticketId === undefined) {
    throw new Error(
      'ticket_id must contain a ticket id like TEAM-123 or a link to a ticket',
    );
  }
  const matching = consulted.filter((tracker) =>
    tracker.provider.descriptor.isIssueIdentifier(ticketId),
  );
  const connected = matching.filter((tracker) => tracker.session !== null);
  if (connected.length === 0 && matching.length > 0) {
    throw new Error(describeUnreadableTicketKey(ticketId, matching));
  }
  const { trackers, unanswered } = await narrowByKeyPrefix(ticketId, connected);
  const [tracker] = resolveTicketTrackers(
    ticketId,
    trackers,
    'read',
    unanswered,
  );
  if (tracker === undefined) {
    throw new Error(
      `${ticketId} is not a ticket id any issue tracker this project reads from recognizes`,
    );
  }
  return {
    tracker,
    ticketId,
    site: tracker.site,
    note: describeUnopenedTicketTrackers(ticketId, tracker, matching),
  };
}

function renderSummary(details: TicketDetails, note: string | null): string {
  return [
    '# Ticket',
    '',
    `- Tracker: ${details.provider_label}`,
    `- Ticket: ${details.ticket_id}`,
    `- Title: ${details.title}`,
    `- URL: ${details.url}`,
    `- Status: ${details.status ?? '(none)'}`,
    `- Status type: ${details.status_type ?? '(none)'}`,
    `- Priority: ${details.priority ?? '(none)'}`,
    `- Assignee: ${details.assignee?.name ?? '(unassigned)'}`,
    `- Creator: ${details.creator?.name ?? '(unknown)'}`,
    `- Project: ${details.project ?? '(none)'}`,
    `- Parent: ${details.parent_ticket_id ?? '(none)'}`,
    `- Labels: ${details.labels.length > 0 ? details.labels.join(', ') : '(none)'}`,
    `- Branch name: ${details.branch_name ?? '(none)'}`,
    `- Due date: ${details.due_date ?? '(none)'}`,
    `- Created at: ${details.created_at ?? '(unknown)'}`,
    `- Updated at: ${details.updated_at ?? '(unknown)'}`,
    ...(note === null ? [] : [`- Note: ${note}`]),
    '',
    '## Description',
    details.description && details.description.trim().length > 0
      ? details.description
      : '(empty)',
    '',
  ].join('\n');
}

function setTicketOutputs(details: TicketDetails): void {
  setOutput('provider', details.provider);
  setOutput('ticket_id', details.ticket_id);
  setOutput('key_prefix', details.key_prefix ?? '');
  setOutput('title', toSingleLine(details.title));
  setOutput('description', toSingleLine(details.description));
  setOutput('url', details.url);
  setOutput('status', details.status ?? '');
  setOutput('status_type', details.status_type ?? '');
  setOutput('priority', details.priority ?? '');
  setOutput('assignee', details.assignee?.name ?? '');
  setOutput('assignee_email', details.assignee?.email ?? '');
  setOutput('creator', details.creator?.name ?? '');
  setOutput('project', details.project ?? '');
  setOutput('parent_ticket_id', details.parent_ticket_id ?? '');
  setOutput('branch_name', details.branch_name ?? '');
  setOutput('due_date', details.due_date ?? '');
  setOutput('created_at', details.created_at ?? '');
  setOutput('updated_at', details.updated_at ?? '');
  setOutput('labels', JSON.stringify(details.labels));
  setOutput('details_json', JSON.stringify(details));
}

export async function runReadTicketAction(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: TicketStepDependencies = DEFAULT_TICKET_STEP_DEPENDENCIES,
): Promise<void> {
  await runWithActionEnvironment(env, async () => {
    const input = (env.INPUT_TICKET_ID ?? '').trim();
    if (!input) {
      throw new Error('ticket_id is required');
    }
    const { tracker, ticketId, site, note } =
      linkedTicket(input, dependencies, env) ??
      (await keyedTicket(
        input,
        await openConsultedTicketTrackers(dependencies, env),
      ));
    if (tracker.session === null) {
      throw new Error(ticketTrackerUnavailable(tracker));
    }
    if (note !== null) process.stderr.write(`${note}\n`);
    const details = await tracker.session.readTicket(ticketId, site);

    writeOutputFile(
      'details_json_file',
      'ticket-details.json',
      `${JSON.stringify(details, null, 2)}\n`,
    );
    writeOutputFile(
      'summary_file',
      'ticket-summary.md',
      renderSummary(details, note),
    );
    setTicketOutputs(details);
  });
}
