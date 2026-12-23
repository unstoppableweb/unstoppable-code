/**
 * Main's one way to the Orchestrator's system prompt and Slack guidance
 * (`system-prompt.ts`): text with no state, built as `out/main/system-prompt.js`
 * and loaded with the first Orchestrator turn, so startup doesn't parse it.
 *
 * Use `import type` for `system-prompt.ts` elsewhere in main: a static import
 * puts the text back into main's bundle.
 */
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

/** The prompt texts; a load that throws keeps nothing, so the next call retries. */
export function orchestratorPrompts(): typeof SystemPrompt {
  if (loaded) return loaded;
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'system-prompt'),
  );
  if (!isSystemPrompt(built))
    throw new Error('The Orchestrator prompt file is missing its text.');
  return (loaded = built);
}
