// ---------------------------------------------------------------------------
// A Slack session's relevance check, served on this computer (CAN-9803,
// CAN-9910): how relevant an untagged Slack post is to this computer's owner,
// from the background helper model against the daemon's own interest profile.
// The web asks only the computers whose owners' profiles matched the post,
// and gives the reply to the most relevant one, or to nobody.
//
// No score (`null`), so this computer never answers the post, while Slack
// listening is off, when a new Orchestrator chat would start on a harness
// that can't hold an ambient turn (only Claude can, CAN-9801), before
// core-daemon has built its profile, or when the helper model can't score.
// The post is data for the score only; nothing is stored or logged.
// ---------------------------------------------------------------------------

import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  HOSTED_SLACK_RELEVANCE_TEXT_MAX,
  type HostedSlackRelevanceReply,
} from '@canopy/protocol/remote-control/channels';
import {
  getExecutionHarnessForModel,
  getProviderForModel,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../lib/preferences-store';
import { readCurrentSlackInterestTermsOnDaemon } from './terms-route';

/** The relevance check's one field, or null when the request isn't one. */
function postTextOf(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return null;
  const text: unknown = Reflect.get(request, 'text');
  return typeof text === 'string' &&
    text.length >= 1 &&
    text.length <= HOSTED_SLACK_RELEVANCE_TEXT_MAX
    ? text
    : null;
}

/**
 * Whether a new Orchestrator chat starts on Claude, the only harness whose
 * tools the ambient gates hold (CAN-9801): the model a chat that names none
 * starts on, as the chat service resolves it.
 */
async function newOrchestratorChatTakesAmbient(): Promise<boolean> {
  const preferences = await readPreferencesFile();
  const { resolveBotChatStartSelection } =
    await import('../agents/agent-default-model');
  const { model } = await resolveBotChatStartSelection(
    preferences,
    APP_ADVISOR_PROJECT_ID,
  );
  const harness =
    getExecutionHarnessForModel(model) ??
    (getProviderForModel(model) === 'codex' ? 'codex' : 'claude');
  return harness === 'claude';
}

export async function serveSlackRelevance(
  request: unknown,
): Promise<HostedSlackRelevanceReply> {
  const text = postTextOf(request);
  if (text === null) throw new Error('A relevance check takes { text }.');
  const { listening, terms } = await readCurrentSlackInterestTermsOnDaemon();
  if (!listening || !(await newOrchestratorChatTakesAmbient()))
    return { score: null };
  // No profile built yet (the first minute after start): no score, rather
  // than a build that couldn't finish inside the web's window.
  if (terms === null || terms.length === 0) return { score: null };
  const { scoreSlackRelevance } =
    await import('../bots/slack-relevance-triage');
  return { score: await scoreSlackRelevance(text, terms) };
}
