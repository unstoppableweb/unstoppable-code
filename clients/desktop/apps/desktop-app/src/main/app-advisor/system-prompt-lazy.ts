import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as SystemPrompt from './system-prompt';

let loaded: typeof SystemPrompt | null = null;

function isSystemPrompt(value: unknown): value is typeof SystemPrompt {
  return (
    typeof value === 'object' &&
    value !== null &&
    'APP_ADVISOR_SYSTEM_PROMPT' in value &&
    typeof value.APP_ADVISOR_SYSTEM_PROMPT === 'string'
  );
}

export function orchestratorPrompts(): typeof SystemPrompt {
  if (loaded) return loaded;
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'system-prompt'),
  );
  if (!isSystemPrompt(built))
    throw new Error('The Orchestrator prompt file is missing its text.');
  return (loaded = built);
}
