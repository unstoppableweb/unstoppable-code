import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled;

/**
 * The API base is published before any user is known, so the rollout is
 * all-or-nothing per environment rather than targeted to a browser user.
 */
const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-backend-api-agent-prefix',
  anonymous: true,
};

export async function isBackendApiAgentPrefixEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(FLAG.key, ANONYMOUS_CONTEXT);
}
