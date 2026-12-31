import fs from 'node:fs';
import { runWithActionEnvironment } from '../_lib/action-env';
import {
  NO_KEY_PREFIXES,
  readKeyPrefixes,
  type KeyPrefixes,
} from '../_lib/issue-tracker/key-prefixes';
import type {
  TicketDetails,
  TicketStepProvider,
} from '../_lib/issue-tracker/provider';
import {
  connectedTicketProviders,
  DEFAULT_TICKET_STEP_DEPENDENCIES,
  describeTicketKeyInTrackers,
  openConsultedTicketTrackers,
  openTicketTracker,
  resolveTicketTrackers,
  ticketKeyPattern,
  ticketTrackerUnavailable,
  type TicketStepDependencies,
  type TicketTracker,
} from '../_lib/issue-tracker/resolve';
import { setOutput, writeOutputFile } from '../_lib/output';
import { errorLine } from '../_lib/single-line';

const TEXT_PART_REGEX = /[^\s<>()[\]"'`*,;|]+/g;
const MARKDOWN_LINK_REGEX = /\[([^[\]\n]*)\]\(<?([^\s()<>]+)/g;
const URL_SCHEME_REGEX = /https?:\/\//i;
const HOST_REGEX = /(?<![a-z0-9.-])(?:[a-z0-9-]+\.)+[a-z]+\//i;
const DEFAULT_MAX_TICKETS = 3;

interface TicketCandidate {
  id: string;
  prefix: string;
  extractionSources: string[];
}

interface DetectedTicket {
  readonly candidate: TicketCandidate;
  readonly linkedSites: Map<string, Set<string>>;
  hasBareKey: boolean;
}

interface ValidatedTicket extends TicketCandidate {
  provider: string;
  site?: string;
}

interface InvalidTicketCandidate extends TicketCandidate {
  reason: 'invalid_prefix' | 'prefix_validation_unavailable';
}

interface TicketFetchError {
  provider: string;
  ticket_id: string;
  error: string;
}

interface TrackerContext extends KeyPrefixes {
  provider: string;
  label: string;
  hasCredential: boolean;
  unavailable: string | null;
}

interface TicketContext {
  trackers: TrackerContext[];
  detectedTicketIds: string[];
  ticketSources: ValidatedTicket[];
  candidateTicketIds: string[];
  candidateTicketSources: TicketCandidate[];
  invalidTicketCandidates: InvalidTicketCandidate[];
  validKeyPrefixes: string[];
  hasCredential: boolean;
  keyPrefixesFetched: boolean;
  tickets: TicketDetails[];
  missingTicketIds: string[];
  ticketFetchErrors: TicketFetchError[];
  truncated: boolean;
}

interface TicketInTrackers {
  readonly ticketId: string;
  readonly description: string;
}

interface TrackerPrefixes {
  readonly consulted: boolean;
  readonly tracker: TicketTracker;
  readonly context: TrackerContext;
  readonly linkedSites: ReadonlyMap<string, KeyPrefixes>;
}

interface TicketPlace {
  readonly site: string | undefined;
  readonly isLinked: boolean;
  readonly keys: KeyPrefixes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(filePath: string, fallback: unknown): unknown {
  if (!filePath || !fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function normalizeTicketId(candidate: string): string {
  const [prefix = '', number = ''] = candidate.split('-');
  return `${prefix.toUpperCase()}-${String(Number.parseInt(number, 10))}`;
}

interface TicketLink {
  readonly providerId: string;
  readonly site: string;
}

interface TicketMention {
  readonly key: string;
  readonly link: TicketLink | null;
}

function linkStart(part: string): number {
  const scheme = part.search(URL_SCHEME_REGEX);
  return Math.max(scheme === -1 ? part.search(HOST_REGEX) : scheme, 0);
}

function withoutLinkLabels(
  text: string,
  providers: readonly TicketStepProvider[],
  keyPattern: RegExp,
): string {
  return text.replace(
    MARKDOWN_LINK_REGEX,
    (link: string, label: string, url: string) => {
      const linked = providers
        .map(({ descriptor }) => descriptor.parseLink(url)?.identifier)
        .find((identifier) => identifier !== undefined)
        ?.toUpperCase();
      return linked === undefined
        ? link
        : `${label.replace(keyPattern, (key) =>
            key.toUpperCase() === linked ? '' : key,
          )} ${url}`;
    },
  );
}

function readTicketMentions(
  source: string,
  providers: readonly TicketStepProvider[],
): TicketMention[] {
  const keyPattern = ticketKeyPattern(providers);
  const text = withoutLinkLabels(source, providers, keyPattern);
  return Array.from(text.matchAll(TEXT_PART_REGEX)).flatMap(([part]) => {
    const start = linkStart(part);
    const mentions = Array.from(part.matchAll(keyPattern), (match) => {
      const [key] = match;
      const url = part.slice(start, match.index + key.length);
      const [link] = providers.flatMap(({ descriptor }): TicketLink[] => {
        const parsed = descriptor.parseLink(url);
        return parsed?.identifier.toUpperCase() === key.toUpperCase()
          ? [{ providerId: descriptor.id, site: parsed.site }]
          : [];
      });
      return {
        key,
        link: link ?? null,
        isBeforeLink: match.index < start,
      };
    });
    return mentions.some(({ link }) => link !== null)
      ? mentions.filter(
          ({ link, isBeforeLink }) => link !== null || isBeforeLink,
        )
      : mentions;
  });
}

function detectTickets(args: {
  currentBranch: string;
  prJsonFile: string;
  providers: readonly TicketStepProvider[];
}): DetectedTicket[] {
  const prLookup = readJson(args.prJsonFile.trim(), {});
  const pr = isRecord(prLookup) && isRecord(prLookup.pr) ? prLookup.pr : null;
  const sources = {
    branch: args.currentBranch,
    title: pr && typeof pr.title === 'string' ? pr.title : '',
    description: pr && typeof pr.body === 'string' ? pr.body : '',
  };

  const detected = new Map<string, DetectedTicket>();
  for (const [sourceName, text] of Object.entries(sources)) {
    for (const { key, link } of readTicketMentions(text, args.providers)) {
      const id = normalizeTicketId(key);
      const ticket = detected.get(id) ?? {
        candidate: {
          id,
          prefix: id.split('-')[0] ?? '',
          extractionSources: [],
        },
        linkedSites: new Map<string, Set<string>>(),
        hasBareKey: false,
      };
      detected.set(id, ticket);
      if (!ticket.candidate.extractionSources.includes(sourceName)) {
        ticket.candidate.extractionSources.push(sourceName);
      }
      if (link === null) ticket.hasBareKey = true;
      else
        ticket.linkedSites.set(
          link.providerId,
          (ticket.linkedSites.get(link.providerId) ?? new Set()).add(link.site),
        );
    }
  }

  return [...detected.values()];
}

function parseMaxTickets(rawValue: string | undefined): number {
  const parsed = Number.parseInt(rawValue ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_TICKETS;
  }
  return Math.min(parsed, 10);
}

async function readTrackerPrefixes(
  tracker: TicketTracker,
  consulted: boolean,
  detected: readonly DetectedTicket[],
): Promise<TrackerPrefixes> {
  const { descriptor, readsLinkedSite } = tracker.provider;
  const { session } = tracker;
  const readLinkedSites = async (
    sites: readonly string[],
  ): Promise<ReadonlyMap<string, KeyPrefixes>> =>
    new Map(
      await Promise.all(
        sites.map(async (site): Promise<[string, KeyPrefixes]> => [
          site,
          session?.isConnectedSite?.(site) === true
            ? await readKeyPrefixes(session, site)
            : NO_KEY_PREFIXES,
        ]),
      ),
    );
  const linked =
    readsLinkedSite === true
      ? [
          ...new Set(
            detected.flatMap(({ linkedSites }) => [
              ...(linkedSites.get(descriptor.id) ?? []),
            ]),
          ),
        ].filter((site) => isReadableSite(tracker, site))
      : [];
  const isReadWithOwn = (site: string): boolean =>
    consulted &&
    (tracker.site === undefined
      ? session?.isConnectedSite?.(site) === true
      : tracker.site === site);
  const readsOwn = consulted || readsLinkedSite !== true;
  const [ownSites, linkedSites] = await Promise.all([
    session === null || !readsOwn
      ? null
      : readKeyPrefixes(session, consulted ? tracker.site : undefined),
    readLinkedSites(linked.filter((site) => !isReadWithOwn(site))),
  ]);
  const reads = [...(ownSites ? [ownSites] : []), ...linkedSites.values()];
  const own = ownSites ?? {
    keyPrefixesFetched:
      reads.length > 0 && reads.every((read) => read.keyPrefixesFetched),
    keyPrefixes: [...new Set(reads.flatMap((read) => read.keyPrefixes))],
  };
  return {
    consulted,
    tracker,
    linkedSites,
    context: {
      provider: descriptor.id,
      label: descriptor.label,
      hasCredential: session !== null || tracker.openFailure !== null,
      unavailable:
        tracker.openFailure === null ? null : ticketTrackerUnavailable(tracker),
      ...own,
      keyPrefixesError:
        reads.find((read) => read.keyPrefixesError !== null)
          ?.keyPrefixesError ?? null,
    },
  };
}

function placesToRead(
  { candidate, hasBareKey, linkedSites }: DetectedTicket,
  { consulted, context, linkedSites: linkedKeys, tracker }: TrackerPrefixes,
): readonly TicketPlace[] {
  const { descriptor, readsLinkedSite } = tracker.provider;
  if (!descriptor.isIssueIdentifier(candidate.id)) return [];
  const sites = [...(linkedSites.get(descriptor.id) ?? [])];
  const own: TicketPlace = {
    site: tracker.site,
    isLinked: false,
    keys: context,
  };
  if (sites.length === 0) return hasBareKey && consulted ? [own] : [];
  if (readsLinkedSite !== true) return [own];
  const linked = sites
    .filter((site) => isReadableSite(tracker, site))
    .map((site): TicketPlace => ({
      site,
      isLinked: true,
      keys: linkedKeys.get(site) ?? context,
    }));
  return linked.length === 0 && hasBareKey && consulted ? [own] : linked;
}

function isReadableSite({ session }: TicketTracker, site: string): boolean {
  return session?.isConnectedSite?.(site) !== false;
}

function unconnectedLinkedSites(
  { linkedSites }: DetectedTicket,
  tracker: TicketTracker,
): readonly string[] {
  const { descriptor, readsLinkedSite } = tracker.provider;
  return readsLinkedSite === true
    ? [...(linkedSites.get(descriptor.id) ?? [])].filter(
        (site) => !isReadableSite(tracker, site),
      )
    : [];
}

function mayHoldTicket(
  { keys, isLinked }: TicketPlace,
  { candidate }: DetectedTicket,
  { session }: TicketTracker,
): boolean {
  return (
    keys.keyPrefixes.includes(candidate.prefix) ||
    (isLinked && session !== null && !keys.keyPrefixesFetched)
  );
}

function buildSummary(
  context: TicketContext,
  inMoreThanOneTracker: readonly TicketInTrackers[],
  missingTickets: readonly ValidatedTicket[],
): string {
  const ambiguousIds = new Set(
    inMoreThanOneTracker.map((entry) => entry.ticketId),
  );
  const trackerLabels = new Map(
    context.trackers.map((tracker) => [tracker.provider, tracker.label]),
  );
  const markTicket = (ticketId: string, provider: string): string =>
    ambiguousIds.has(ticketId)
      ? `${ticketId} (${trackerLabels.get(provider) ?? provider})`
      : ticketId;
  const summaryLines = [
    '# Ticket Context',
    '',
    `- Trackers: ${
      context.trackers.length > 0
        ? context.trackers.map((tracker) => tracker.label).join(', ')
        : '(none)'
    }`,
    `- Validated tickets: ${
      context.ticketSources.length > 0
        ? context.ticketSources
            .map((source) => markTicket(source.id, source.provider))
            .join(', ')
        : '(none)'
    }`,
    `- Fetched ticket details: ${String(context.tickets.length)}`,
  ];

  if (context.trackers.length === 0) {
    summaryLines.push(
      '- Note: ticket context was skipped because no issue tracker this project reads from is available to this step.',
    );
  } else if (!context.hasCredential) {
    summaryLines.push(
      '- Note: ticket context was skipped because no issue tracker credential is available.',
    );
  }
  for (const tracker of context.trackers) {
    if (tracker.unavailable) {
      summaryLines.push(`- Note: ${tracker.unavailable}`);
    }
    if (tracker.keyPrefixesError) {
      summaryLines.push(
        `- Note: ${tracker.label} key prefix validation failed: ${tracker.keyPrefixesError}`,
      );
    }
  }
  if (context.invalidTicketCandidates.length > 0) {
    summaryLines.push(
      `- Rejected ticket-shaped candidates: ${context.invalidTicketCandidates
        .map((candidate) => candidate.id)
        .join(', ')}`,
    );
  }
  for (const entry of inMoreThanOneTracker) {
    summaryLines.push(`- Note: ${entry.description}.`);
  }
  if (context.truncated) {
    summaryLines.push(
      '- Note: only the first validated tickets were fetched by this run.',
    );
  }
  if (missingTickets.length > 0) {
    summaryLines.push(
      `- Missing details: ${missingTickets
        .map((ticket) => markTicket(ticket.id, ticket.provider))
        .join(', ')}`,
    );
  }
  if (context.ticketFetchErrors.length > 0) {
    summaryLines.push(
      `- Ticket fetch errors: ${context.ticketFetchErrors
        .map(
          (entry) =>
            `${markTicket(entry.ticket_id, entry.provider)}: ${entry.error}`,
        )
        .join('; ')}`,
    );
  }

  if (context.tickets.length > 0) {
    summaryLines.push('', '## Tickets');
    for (const ticket of context.tickets) {
      summaryLines.push(
        '',
        `### ${markTicket(ticket.ticket_id, ticket.provider)}: ${ticket.title || '(untitled)'}`,
        '',
        `- Tracker: ${ticket.provider_label}`,
        `- URL: ${ticket.url}`,
        `- Status: ${ticket.status ?? '(unknown)'}`,
        `- Priority: ${ticket.priority ?? '(none)'}`,
        `- Project: ${ticket.project ?? '(none)'}`,
        `- Assignee: ${ticket.assignee?.name ?? '(unassigned)'}`,
        `- Labels: ${ticket.labels.length > 0 ? ticket.labels.join(', ') : '(none)'}`,
        `- Branch name: ${ticket.branch_name ?? '(none)'}`,
        '',
        '#### Description',
        '',
        ticket.description && ticket.description.trim().length > 0
          ? ticket.description
          : '(empty)',
      );
    }
  }

  return `${summaryLines.join('\n')}\n`;
}

function setContextOutputs(context: TicketContext): void {
  setOutput(
    'providers_json',
    JSON.stringify(context.trackers.map((tracker) => tracker.provider)),
  );
  setOutput(
    'detected_ticket_ids_json',
    JSON.stringify(context.detectedTicketIds),
  );
  setOutput('ticket_sources_json', JSON.stringify(context.ticketSources));
  setOutput('ticket_count', String(context.ticketSources.length));
  setOutput('has_credential', context.hasCredential ? 'true' : 'false');
  setOutput(
    'key_prefixes_fetched',
    context.keyPrefixesFetched ? 'true' : 'false',
  );
  setOutput(
    'valid_key_prefixes_json',
    JSON.stringify(context.validKeyPrefixes),
  );
  setOutput(
    'candidate_ticket_ids_json',
    JSON.stringify(context.candidateTicketIds),
  );
  setOutput(
    'invalid_ticket_candidates_json',
    JSON.stringify(context.invalidTicketCandidates),
  );
}

export async function runFindTicketsAction(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: TicketStepDependencies = DEFAULT_TICKET_STEP_DEPENDENCIES,
): Promise<void> {
  await runWithActionEnvironment(env, async () => {
    const providers = connectedTicketProviders(dependencies.providers, env);
    const detected = detectTickets({
      currentBranch: env.INPUT_CURRENT_BRANCH ?? '',
      prJsonFile: env.INPUT_PR_JSON_FILE ?? '',
      providers,
    });
    const onlyLinks =
      detected.length > 0 && detected.every(({ hasBareKey }) => !hasBareKey);
    const consulted = onlyLinks
      ? []
      : await openConsultedTicketTrackers(dependencies, env);
    const candidates = detected.map(({ candidate }) => candidate);
    const linkedOnly = providers.filter(
      ({ descriptor }) =>
        detected.some(({ linkedSites }) => linkedSites.has(descriptor.id)) &&
        !consulted.some(
          ({ provider }) => provider.descriptor.id === descriptor.id,
        ),
    );
    const maxTickets = parseMaxTickets(env.INPUT_MAX_TICKETS);
    const trackers = await Promise.all([
      ...consulted.map((tracker) =>
        readTrackerPrefixes(tracker, true, detected),
      ),
      ...linkedOnly.map((provider) =>
        readTrackerPrefixes(openTicketTracker(provider, env), false, detected),
      ),
    ]);
    const keyPrefixesFetched = trackers.some(
      ({ context }) => context.keyPrefixesFetched,
    );

    const validated: { ticket: ValidatedTicket; tracker: TicketTracker }[] = [];
    const invalidTicketCandidates: InvalidTicketCandidate[] = [];
    const inMoreThanOneTracker: TicketInTrackers[] = [];
    const ticketFetchErrors: TicketFetchError[] = [];
    for (const ticket of detected) {
      const { candidate } = ticket;
      const unconnected = trackers.flatMap(({ tracker }) =>
        unconnectedLinkedSites(ticket, tracker).map(
          (site): TicketFetchError => ({
            provider: tracker.provider.descriptor.id,
            ticket_id: candidate.id,
            error: `${site} isn't a connected ${tracker.provider.descriptor.label} site.`,
          }),
        ),
      );
      ticketFetchErrors.push(...unconnected);
      const recognizing = trackers
        .map((entry) => ({
          tracker: entry.tracker,
          places: placesToRead(ticket, entry),
        }))
        .filter(({ places }) => places.length > 0);
      const placesOf = new Map(
        recognizing.map(({ tracker, places }) => [
          tracker,
          places.filter((place) => mayHoldTicket(place, ticket, tracker)),
        ]),
      );
      const resolved = resolveTicketTrackers(
        candidate.id,
        [...placesOf].flatMap(([tracker, places]) =>
          places.length > 0 ? [tracker] : [],
        ),
        'find',
      );
      if (resolved.length === 0) {
        if (unconnected.length > 0) continue;
        const validationUnavailable =
          recognizing.length > 0
            ? recognizing.some(({ places }) =>
                places.some(({ keys }) => !keys.keyPrefixesFetched),
              )
            : !keyPrefixesFetched;
        invalidTicketCandidates.push({
          ...candidate,
          reason: validationUnavailable
            ? 'prefix_validation_unavailable'
            : 'invalid_prefix',
        });
        continue;
      }
      if (resolved.length > 1) {
        inMoreThanOneTracker.push({
          ticketId: candidate.id,
          description: `${describeTicketKeyInTrackers(candidate.id, resolved)}, so ${
            resolved.length === 2 ? 'both' : 'all'
          } are included`,
        });
      }
      for (const tracker of resolved) {
        const { descriptor, readsLinkedSite } = tracker.provider;
        for (const { site } of placesOf.get(tracker) ?? [])
          validated.push({
            ticket: {
              ...candidate,
              provider: descriptor.id,
              ...(readsLinkedSite && site !== undefined ? { site } : {}),
            },
            tracker,
          });
      }
    }
    const detectedTicketIds = [
      ...new Set(validated.map(({ ticket }) => ticket.id)),
    ];

    const tickets: TicketDetails[] = [];
    const missingTickets: ValidatedTicket[] = [];
    const fetchedIds = new Set(detectedTicketIds.slice(0, maxTickets));
    for (const { ticket, tracker } of validated) {
      if (!fetchedIds.has(ticket.id)) {
        missingTickets.push(ticket);
        continue;
      }
      try {
        if (tracker.session === null) {
          throw new Error(ticketTrackerUnavailable(tracker));
        }
        tickets.push(await tracker.session.readTicket(ticket.id, ticket.site));
      } catch (error: unknown) {
        ticketFetchErrors.push({
          provider: ticket.provider,
          ticket_id: ticket.id,
          error: errorLine(error),
        });
      }
    }

    const context: TicketContext = {
      trackers: trackers.map(({ context: trackerContext }) => trackerContext),
      detectedTicketIds,
      ticketSources: validated.map(({ ticket }) => ticket),
      candidateTicketIds: candidates.map((candidate) => candidate.id),
      candidateTicketSources: candidates,
      invalidTicketCandidates,
      validKeyPrefixes: [
        ...new Set(trackers.flatMap(({ context: c }) => c.keyPrefixes)),
      ].sort((left, right) => left.localeCompare(right)),
      hasCredential: trackers.some(({ context: c }) => c.hasCredential),
      keyPrefixesFetched,
      tickets,
      missingTicketIds: [...new Set(missingTickets.map((ticket) => ticket.id))],
      ticketFetchErrors,
      truncated: detectedTicketIds.length > maxTickets,
    };

    writeOutputFile(
      'ticket_context_file',
      'ticket-context.json',
      `${JSON.stringify(context, null, 2)}\n`,
    );
    writeOutputFile(
      'ticket_summary_file',
      'ticket-context.md',
      buildSummary(context, inMoreThanOneTracker, missingTickets),
    );
    setContextOutputs(context);
  });
}
