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

function postTextOf(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return null;
  const text: unknown = Reflect.get(request, 'text');
  return typeof text === 'string' &&
    text.length >= 1 &&
    text.length <= HOSTED_SLACK_RELEVANCE_TEXT_MAX
    ? text
    : null;
}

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
  if (terms === null || terms.length === 0) return { score: null };
  const { scoreSlackRelevance } =
    await import('../bots/slack-relevance-triage');
  return { score: await scoreSlackRelevance(text, terms) };
}
