// ---------------------------------------------------------------------------
// An agent's Slack tab (CAN-9847, CAN-9910): the Slack interest terms the
// agent contributes to the profile this computer shares (CAN-9803), and the
// removal of one. Served by core-daemon over `core.slack.interestTerms.list`
// and `core.slack.interestTerms.remove`.
//
// - Only while Slack is enabled (its flag and the person's listening
//   setting); otherwise `off`. While the flag is on and only listening is
//   off, `off` says Slack is `offered`, so the tab shows how to connect.
// - The terms are the latest profile built, without any text on the block
//   list, so a removal hides its term at once, before the next sync.
// - A removal names a term the agent lists now, by its text; anything else
//   is `notFound`, so a caller can only remove, never add, and only what it
//   was shown. The block list keeps the term's raw text.
// - An unreadable block list lists nothing and removes nothing.
// ---------------------------------------------------------------------------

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
  /** Slack is enabled: its flag and the person's listening setting. */
  listening(): Promise<boolean>;
  /** Slack's flag is on here, whatever the listening setting. */
  offered(): boolean;
  /** The block list's keys, or null when it can't be read. */
  readBlockList(): Promise<ReadonlySet<string> | null>;
  /** The latest profile built, building one when there is none yet. */
  terms(): Promise<readonly LocalSlackInterestTerm[]>;
  /** Puts a term on the block list; rejects when the list refuses it. */
  block(source: SlackInterestSource, text: string): Promise<void>;
}

/** The agent's source; the default Bot is the Orchestrator. */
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

/**
 * The agent's terms the block list leaves in (a removed text, for every
 * agent), each normalized text once: one Remove blocks every row of it.
 */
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
    terms: terms.map(
      (term): CoreSlackInterestListedTerm => ({
        text: term.text,
        kind: term.kind,
        origin: term.origin,
      }),
    ),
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
