import { brandEnvName, getBrandEnv } from '@canopy/execution-engine/brand/env';
import { issueTrackerCredentialEnvSuffix } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-descriptor';
import {
  issueTrackerInEffectConsults,
  issueTrackerInEffectSite,
  type IssueTrackerInEffectLookup,
} from '@canopy/core-runtime/node/issue-tracker/provider';
import {
  ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX,
  issueTrackerInEffectFromEnv,
} from '@canopy/core-runtime/node/issue-tracker/run-env';
import { errorLine } from '../single-line';
import { JIRA_TICKET_STEP_PROVIDER } from './jira';
import { LINEAR_TICKET_STEP_PROVIDER } from './linear';
import type { TicketStepProvider, TicketTrackerSession } from './provider';

export interface TicketStepDependencies {
  readonly providers: readonly TicketStepProvider[];
  readonly trackerInEffect?: IssueTrackerInEffectLookup;
}

export const DEFAULT_TICKET_STEP_DEPENDENCIES: TicketStepDependencies = {
  providers: [LINEAR_TICKET_STEP_PROVIDER, JIRA_TICKET_STEP_PROVIDER],
};

export interface TicketTracker {
  readonly provider: TicketStepProvider;
  readonly session: TicketTrackerSession | null;
  readonly openFailure: string | null;
  readonly site?: string;
}

const TICKET_KEY_SOURCE = String.raw`\b([A-Za-z][A-Za-z0-9]*-\d+)\b`;
const UNDERSCORE_TICKET_KEY_SOURCE = String.raw`\b([A-Za-z][A-Za-z0-9_]*-\d+)\b`;

export function ticketKeyPattern(
  providers: readonly TicketStepProvider[],
): RegExp {
  const allowsUnderscore = providers.some(({ descriptor }) =>
    descriptor.isIssueIdentifier('A_B-1'),
  );
  return new RegExp(
    allowsUnderscore ? UNDERSCORE_TICKET_KEY_SOURCE : TICKET_KEY_SOURCE,
    'g',
  );
}

function ticketStepCredentialName(providerId: string): string {
  return brandEnvName(issueTrackerCredentialEnvSuffix(providerId));
}

function runProjectId(env: NodeJS.ProcessEnv): string | null {
  return getBrandEnv(env, 'PROJECT_ID')?.trim() || null;
}

function ticketStepCredential(
  provider: TicketStepProvider,
  env: NodeJS.ProcessEnv,
): string {
  return (
    getBrandEnv(
      env,
      issueTrackerCredentialEnvSuffix(provider.descriptor.id),
    )?.trim() ?? ''
  );
}

export function connectedTicketProviders(
  providers: readonly TicketStepProvider[],
  env: NodeJS.ProcessEnv,
): readonly TicketStepProvider[] {
  return providers.flatMap((provider) => {
    const credential = ticketStepCredential(provider, env);
    if (credential === '')
      return provider.skippedUntilConnected ? [] : [provider];
    return [provider.connectedAs?.(credential) ?? provider];
  });
}

export function openTicketTracker(
  provider: TicketStepProvider,
  env: NodeJS.ProcessEnv,
): TicketTracker {
  const credential = ticketStepCredential(provider, env);
  if (!credential) return { provider, session: null, openFailure: null };
  try {
    return {
      provider,
      session: provider.openSession(credential),
      openFailure: null,
    };
  } catch (error: unknown) {
    return {
      provider,
      session: null,
      openFailure: errorLine(error),
    };
  }
}

export function ticketTrackerUnavailable(tracker: TicketTracker): string {
  const { descriptor, notConnected } = tracker.provider;
  const { id, label } = descriptor;
  return tracker.openFailure === null
    ? (notConnected ??
        `${ticketStepCredentialName(id)} is required to read ${label} tickets`)
    : `${label} is unavailable: ${tracker.openFailure}`;
}

export async function openConsultedTicketTrackers(
  dependencies: TicketStepDependencies,
  env: NodeJS.ProcessEnv,
): Promise<readonly TicketTracker[]> {
  const inEffect = dependencies.trackerInEffect
    ? await dependencies.trackerInEffect({ projectId: runProjectId(env) })
    : issueTrackerInEffectFromEnv(
        getBrandEnv(env, ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX),
      );
  const site = issueTrackerInEffectSite(inEffect);
  const providers =
    inEffect.kind === 'automatic'
      ? connectedTicketProviders(dependencies.providers, env)
      : dependencies.providers;
  return providers
    .filter((provider) =>
      issueTrackerInEffectConsults(inEffect, provider.descriptor.id),
    )
    .map((provider) => ({
      ...openTicketTracker(provider, env),
      ...(site === undefined ? {} : { site }),
    }));
}

export type TicketKeyUse = 'read' | 'find';

function joinTrackerLabels(matching: readonly TicketTracker[]): string {
  const labels = matching.map((tracker) => tracker.provider.descriptor.label);
  const last = labels.pop() ?? '';
  return labels.length === 0 ? last : `${labels.join(', ')} or ${last}`;
}

function joinUnavailableReasons(trackers: readonly TicketTracker[]): string {
  return trackers
    .map((tracker) =>
      ticketTrackerUnavailable(tracker).replace(/(?<!\.)\.$/, ''),
    )
    .join('; ');
}

export function describeTicketKeyInTrackers(
  ticketId: string,
  matching: readonly TicketTracker[],
): string {
  return `${ticketId} could be a ticket in ${joinTrackerLabels(matching)}`;
}

export function describeUnreadableTicketKey(
  ticketId: string,
  matching: readonly TicketTracker[],
): string {
  const ordered = [
    ...matching.filter((tracker) => tracker.openFailure !== null),
    ...matching.filter((tracker) => tracker.openFailure === null),
  ];
  const [only] = ordered;
  if (only !== undefined && ordered.length === 1)
    return ticketTrackerUnavailable(only);
  return `${describeTicketKeyInTrackers(ticketId, ordered)}, and ${
    ordered.length === 2 ? 'neither' : 'none of them'
  } can be read: ${joinUnavailableReasons(ordered)}`;
}

export function describeUnopenedTicketTrackers(
  ticketId: string,
  read: TicketTracker,
  matching: readonly TicketTracker[],
): string | null {
  const failed = matching.filter((tracker) => tracker.openFailure !== null);
  if (failed.length === 0) return null;
  return `${describeTicketKeyInTrackers(ticketId, [read, ...failed])}, and only ${
    read.provider.descriptor.label
  } is available: ${joinUnavailableReasons(failed)}.`;
}

export class AmbiguousTicketKeyError extends Error {
  override readonly name = 'AmbiguousTicketKeyError';
  constructor(
    readonly ticketId: string,
    matching: readonly TicketTracker[],
    unanswered: readonly string[] = [],
  ) {
    super(
      [
        describeTicketKeyInTrackers(ticketId, matching),
        ...unanswered,
        'Use a link to the ticket instead of its id',
      ]
        .map((sentence) => sentence.replace(/\.?$/, '.'))
        .join(' '),
    );
  }
}

export function decideBetweenMatchingTicketTrackers(
  ticketId: string,
  matching: readonly TicketTracker[],
  use: TicketKeyUse,
  unanswered: readonly string[] = [],
): readonly TicketTracker[] {
  if (use === 'find') return matching;
  throw new AmbiguousTicketKeyError(ticketId, matching, unanswered);
}

export function resolveTicketTrackers(
  ticketId: string,
  matching: readonly TicketTracker[],
  use: TicketKeyUse,
  unanswered: readonly string[] = [],
): readonly TicketTracker[] {
  if (matching.length <= 1) return matching;
  return decideBetweenMatchingTicketTrackers(
    ticketId,
    matching,
    use,
    unanswered,
  );
}
