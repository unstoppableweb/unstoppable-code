import {
  normalizeSlackInterestText,
  slackInterestBlockListKey,
  SLACK_INTEREST_PROFILE_MAX_TERMS,
  SLACK_INTEREST_TERM_MAX_LENGTH,
  type CoreSlackInterestTermOrigin,
  type SlackInterestTerm,
  type SlackInterestTermKind,
} from '@canopy/protocol/canopy-core';

export type SlackInterestSource =
  | { readonly kind: 'orchestrator' }
  | { readonly kind: 'bot'; readonly botId: string };

export interface LocalSlackInterestTerm extends SlackInterestTerm {
  readonly source: SlackInterestSource;
  readonly origin: CoreSlackInterestTermOrigin;
}

export interface SlackInterestSources {
  projects(): Promise<
    readonly { readonly name: string; readonly repos: readonly string[] }[]
  >;
  openPullRequests(): Promise<
    readonly { readonly number: number; readonly title: string }[]
  >;
  assignedIssues(
    signal?: AbortSignal,
  ): Promise<
    readonly { readonly identifier: string; readonly title: string }[]
  >;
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

export function slackInterestAgentLabel(source: SlackInterestSource): string {
  return source.kind === 'bot' ? `bot:${source.botId}` : 'orchestrator';
}

export function slackInterestTermKey(
  source: SlackInterestSource,
  text: string,
): string {
  return slackInterestBlockListKey(slackInterestAgentLabel(source), text);
}

export function slackInterestBlockedText(key: string): string {
  return key.slice(key.indexOf('\u0000') + 1);
}

export interface SlackInterestTermsBuild {
  readonly terms: readonly LocalSlackInterestTerm[];
  readonly failedSources: readonly string[];
}

function cut(text: string): string {
  let kept = '';
  for (const character of text.trim().replace(/\s+/g, ' ')) {
    if (kept.length + character.length > SLACK_INTEREST_TERM_MAX_LENGTH) break;
    kept += character;
  }
  return kept;
}

const KIND_ORDER: readonly SlackInterestTermKind[] = ['id', 'name', 'phrase'];

export async function buildSlackInterestTerms(
  sources: SlackInterestSources,
  blocked: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<SlackInterestTermsBuild> {
  const failedSources: string[] = [];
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
    read(() => sources.assignedIssues(signal), 'issues'),
    read(() => sources.bots(), 'bots'),
  ]);
  const blockedTexts = new Set(Array.from(blocked, slackInterestBlockedText));
  const candidates: LocalSlackInterestTerm[] = [];
  const add = (
    text: string,
    kind: SlackInterestTermKind,
    origin: CoreSlackInterestTermOrigin,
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

export function sharedSlackInterestTerms(
  terms: readonly LocalSlackInterestTerm[],
): readonly SlackInterestTerm[] {
  return terms.map((term) => ({ text: term.text, kind: term.kind }));
}
