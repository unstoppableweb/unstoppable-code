import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  normalizeSlackInterestText,
  type CoreSlackInterestAgent,
  type CoreSlackInterestListedTerm,
  type CoreSlackInterestTermsListResult,
  type CoreSlackInterestTermsRemoveResult,
} from '@canopy/protocol/canopy-core';
import {
  ORCHESTRATOR_SOURCE,
  slackInterestBlockedText,
  type LocalSlackInterestTerm,
  type SlackInterestSource,
} from './interest-terms';

export interface SlackInterestTabDeps {
  listening(): Promise<boolean>;
  offered(): boolean;
  readBlockList(): Promise<ReadonlySet<string> | null>;
  terms(): Promise<readonly LocalSlackInterestTerm[]>;
  block(source: SlackInterestSource, text: string): Promise<void>;
}

function sourceOf(agent: CoreSlackInterestAgent): SlackInterestSource {
  return agent.kind === 'bot' && agent.botId !== APP_ADVISOR_BOT_ID
    ? { kind: 'bot', botId: agent.botId }
    : ORCHESTRATOR_SOURCE;
}

function belongsTo(
  term: LocalSlackInterestTerm,
  source: SlackInterestSource,
): boolean {
  return source.kind === 'bot'
    ? term.source.kind === 'bot' && term.source.botId === source.botId
    : term.source.kind === 'orchestrator';
}

async function agentTerms(
  deps: SlackInterestTabDeps,
  source: SlackInterestSource,
  blocked: ReadonlySet<string>,
): Promise<readonly LocalSlackInterestTerm[]> {
  const hidden = new Set(Array.from(blocked, slackInterestBlockedText));
  const kept: LocalSlackInterestTerm[] = [];
  for (const term of await deps.terms()) {
    const text = normalizeSlackInterestText(term.text);
    if (!belongsTo(term, source) || hidden.has(text)) continue;
    hidden.add(text);
    kept.push(term);
  }
  return kept;
}

export async function listSlackInterestTabTerms(
  deps: SlackInterestTabDeps,
  agent: CoreSlackInterestAgent,
): Promise<CoreSlackInterestTermsListResult> {
  if (!(await deps.listening()))
    return deps.offered() ? { state: 'off', offered: true } : { state: 'off' };
  const blocked = await deps.readBlockList();
  if (!(await deps.listening()))
    return deps.offered() ? { state: 'off', offered: true } : { state: 'off' };
  if (blocked === null) return { state: 'unreadable' };
  const terms = await agentTerms(deps, sourceOf(agent), blocked);
  if (!(await deps.listening()))
    return deps.offered() ? { state: 'off', offered: true } : { state: 'off' };
  return {
    state: 'terms',
    terms: terms.map((term): CoreSlackInterestListedTerm => ({
      text: term.text,
      kind: term.kind,
      origin: term.origin,
    })),
  };
}

export async function removeSlackInterestTabTerm(
  deps: SlackInterestTabDeps,
  agent: CoreSlackInterestAgent,
  text: string,
): Promise<CoreSlackInterestTermsRemoveResult> {
  if (!(await deps.listening())) return { outcome: 'off' };
  const blocked = await deps.readBlockList();
  if (!(await deps.listening())) return { outcome: 'off' };
  if (blocked === null) return { outcome: 'refused' };
  const source = sourceOf(agent);
  const listed = (await agentTerms(deps, source, blocked)).find(
    (term) => term.text === text,
  );
  if (!(await deps.listening())) return { outcome: 'off' };
  if (listed === undefined) return { outcome: 'notFound' };
  try {
    await deps.block(source, listed.text);
  } catch {
    return { outcome: 'refused' };
  }
  return { outcome: 'removed' };
}
