import { brandText } from '@/lib/brand';
import type { ShareGateContext } from '@/hooks/useShareAccess';

const SIGN_IN_TITLE = 'Log in to share';

function buildContext(thing: string): ShareGateContext {
  return {
    title: SIGN_IN_TITLE,
    description: `Log in to your ${brandText.appName} Cloud account to share this ${thing} with your team.`,
  };
}

export const SHARE_PLAN_GATE_CONTEXT = buildContext('plan');
export const SHARE_PIPELINE_GATE_CONTEXT = buildContext('pipeline');
export const SHARE_SKILL_GATE_CONTEXT = buildContext('skill');
export const SHARE_COLLECTION_GATE_CONTEXT = buildContext('collection');

export const SHARE_PLUGIN_GATE_CONTEXT: ShareGateContext = {
  title: 'Log in to share plugins',
  description: 'Connect your account to create a public plugin link.',
};
