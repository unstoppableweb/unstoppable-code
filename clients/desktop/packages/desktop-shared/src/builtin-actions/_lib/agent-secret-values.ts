import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { parseAgentSecretValuesEnv } from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import { stripAgentSecretValues } from '@canopy/execution-engine/lib/agent-secret-values-env';

export function takeAgentSecretValues(env: NodeJS.ProcessEnv): string[] {
  const values = parseAgentSecretValuesEnv(
    getBrandEnv(env, 'AGENT_SECRET_VALUES'),
  );
  stripAgentSecretValues(process.env);
  return values;
}
