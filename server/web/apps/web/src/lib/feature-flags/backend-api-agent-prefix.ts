import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.backendApiAgentPrefixEnabled;

const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-backend-api-agent-prefix',
  anonymous: true,
};

export async function isBackendApiAgentPrefixEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(FLAG.key, ANONYMOUS_CONTEXT);
}
