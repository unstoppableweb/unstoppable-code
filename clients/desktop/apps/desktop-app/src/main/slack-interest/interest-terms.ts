// ---------------------------------------------------------------------------
// The Slack interest profile this computer shares (CAN-9803): derived terms
// that say what its owner works on, each with its kind and the agent it
// belongs to. The web matches untagged Slack posts against them, so a post
// about the owner's work can reach their agent.
//
// Only derived terms, only from sources that are connected: project and repo
// names (`name`), open pull request numbers (`id`) and titles (`phrase`),
// issues assigned to the owner in an active state (identifier `id`, title
// `phrase`), and the owner's custom Bots' names and descriptions (`phrase`,
// that Bot's). Never chat text, file contents or memory. Text the person
// removed (`block-list.ts`) is left out for every agent, since the web stores
// terms without one, and the profile holds at most
// `SLACK_INTEREST_PROFILE_MAX_TERMS`, identifiers first.
// ---------------------------------------------------------------------------

import {
  normalizeSlackInterestText,
  SLACK_INTEREST_PROFILE_MAX_TERMS,
  SLACK_INTEREST_TERM_MAX_LENGTH,
  type SlackInterestTerm,
  type SlackInterestTermKind,
} from '@canopy/protocol/canopy-core';
import type { SlackInterestTermOrigin } from '@canopy/protocol/remote-control/slack-interest-terms';

/** Which agent a term belongs to: the Orchestrator or one custom Bot. */
export type SlackInterestSource =
  | { readonly kind: 'orchestrator' }
  | { readonly kind: 'bot'; readonly botId: string };

/** One term as this computer keeps it: shared without its source or origin. */
export interface LocalSlackInterestTerm extends SlackInterestTerm {
  readonly source: SlackInterestSource;
  /** What it came from, shown in the agent's Slack tab (CAN-9847). */
  readonly origin: SlackInterestTermOrigin;
}

/**
 * Where the terms come from. A read answers nothing when its source isn't
 * connected, and rejects when it fails.
 */
export interface SlackInterestSources {
  projects(): Promise<
    readonly { readonly name: string; readonly repos: readonly string[] }[]
  >;
  /** Open pull requests, drafts included. */
  openPullRequests(): Promise<
    readonly { readonly number: number; readonly title: string }[]
  >;
  /** Issues assigned to the owner in an active state. */
  assignedIssues(): Promise<
    readonly { readonly identifier: string; readonly title: string }[]
  >;
  /** The owner's active custom Bots; none while Bots are off. */
  bots(): Promise<
    readonly {
      readonly botId: string;
      readonly name: string;
      readonly description: string | null;
    }[]
  >;
}

export const ORCHESTRATOR_SOURCE: SlackInterestSource = {
  kind: 'orchestrator',
};

/** How the block list names an agent: `orchestrator` or `bot:<botId>`. */
export function slackInterestAgentLabel(source: SlackInterestSource): string {
  return source.kind === 'bot' ? `bot:${source.botId}` : 'orchestrator';
}

/** The block list's key for an agent's label and a text, normalized now. */
export function slackInterestLabelKey(label: string, text: string): string {
  return `${label}\u0000${normalizeSlackInterestText(text)}`;
}

/** The block list's key for a term: its agent and its normalized text. */
export function slackInterestTermKey(
  source: SlackInterestSource,
  text: string,
): string {
  return slackInterestLabelKey(slackInterestAgentLabel(source), text);
}

/** A block-list key's normalized text, without its agent. */
export function slackInterestBlockedText(key: string): string {
  return key.slice(key.indexOf('\u0000') + 1);
}

/** A profile as built, with the sources that failed to read this time. */
export interface SlackInterestTermsBuild {
  readonly terms: readonly LocalSlackInterestTerm[];
  /** Sources that failed (not ones that aren't connected); their terms are missing. */
  readonly failedSources: readonly string[];
}

/**
 * At most `SLACK_INTEREST_TERM_MAX_LENGTH` UTF-16 code units, as the
 * protocol's schemas count, never splitting a character (CAN-9847).
 */
function cut(text: string): string {
  let kept = '';
  for (const character of text.trim().replace(/\s+/g, ' ')) {
    if (kept.length + character.length > SLACK_INTEREST_TERM_MAX_LENGTH) break;
    kept += character;
  }
  return kept;
}

/** The order kinds fill the cap in: identifiers first. */
const KIND_ORDER: readonly SlackInterestTermKind[] = ['id', 'name', 'phrase'];

/**
 * The profile: every source's terms, without blocked text, each distinct
 * agent, kind and normalized text once, identifiers first, at most
 * `SLACK_INTEREST_PROFILE_MAX_TERMS`. `blocked` holds block-list keys.
 */
export async function buildSlackInterestTerms(
  sources: SlackInterestSources,
  blocked: ReadonlySet<string>,
): Promise<SlackInterestTermsBuild> {
  const failedSources: string[] = [];
  /** Settles a read; a source that fails or isn't connected adds nothing. */
  const read = async <T>(
    load: () => Promise<readonly T[]>,
    source: string,
  ): Promise<readonly T[]> => {
    try {
      return await load();
    } catch {
      failedSources.push(source);
      return [];
    }
  };
  const [projects, pullRequests, issues, bots] = await Promise.all([
    read(() => sources.projects(), 'projects'),
    read(() => sources.openPullRequests(), 'pull_requests'),
    read(() => sources.assignedIssues(), 'issues'),
    read(() => sources.bots(), 'bots'),
  ]);
  const blockedTexts = new Set(Array.from(blocked, slackInterestBlockedText));
  const candidates: LocalSlackInterestTerm[] = [];
  const add = (
    text: string,
    kind: SlackInterestTermKind,
    origin: SlackInterestTermOrigin,
    source: SlackInterestSource = ORCHESTRATOR_SOURCE,
  ): void => {
    const term = cut(text);
    if (normalizeSlackInterestText(term) === '') return;
    candidates.push({ text: term, kind, source, origin });
  };
  for (const pullRequest of pullRequests) {
    if (Number.isSafeInteger(pullRequest.number) && pullRequest.number > 0)
      add(`#${pullRequest.number}`, 'id', 'pullRequest');
  }
  for (const issue of issues) add(issue.identifier, 'id', 'issue');
  for (const project of projects) {
    add(project.name, 'name', 'project');
    for (const repo of project.repos) add(repo, 'name', 'repo');
  }
  for (const pullRequest of pullRequests)
    add(pullRequest.title, 'phrase', 'pullRequest');
  for (const issue of issues) add(issue.title, 'phrase', 'issue');
  for (const bot of bots) {
    const source: SlackInterestSource = { kind: 'bot', botId: bot.botId };
    add(bot.name, 'phrase', 'botName', source);
    if (bot.description !== null)
      add(bot.description, 'phrase', 'botDescription', source);
  }

  const seen = new Set<string>();
  const kept: LocalSlackInterestTerm[] = [];
  for (const kind of KIND_ORDER) {
    for (const term of candidates) {
      if (term.kind !== kind) continue;
      const key = slackInterestTermKey(term.source, term.text);
      if (
        blockedTexts.has(slackInterestBlockedText(key)) ||
        seen.has(`${kind}\u0000${key}`)
      )
        continue;
      seen.add(`${kind}\u0000${key}`);
      kept.push(term);
      if (kept.length === SLACK_INTEREST_PROFILE_MAX_TERMS)
        return { terms: kept, failedSources };
    }
  }
  return { terms: kept, failedSources };
}

/** The terms as the web stores them: text and kind, without their agent. */
export function sharedSlackInterestTerms(
  terms: readonly LocalSlackInterestTerm[],
): readonly SlackInterestTerm[] {
  return terms.map((term) => ({ text: term.text, kind: term.kind }));
}
