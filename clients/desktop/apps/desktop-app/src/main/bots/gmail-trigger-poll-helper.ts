import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { StructuredHelperOutcome } from '@canopy/core-runtime/node/agent/helpers';
import { runPortableConnectorReadHelper } from '../lib/daemon-helper-request-route';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';

export const GMAIL_TRIGGER_POLL_MODEL = 'haiku';

export const GMAIL_SEARCH_THREADS_TOOL = 'mcp__claude_ai_Gmail__search_threads';

export function gmailTriggerPollMaxTurns(
  disallowedTools: readonly string[],
): number {
  return disallowedTools.length === 0 ? 2 : 1;
}

const GMAIL_TRIGGER_POLL_TIMEOUT_MS = 90_000;

export interface GmailTriggerPollInput<T> {
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  isResult: (value: unknown) => value is T;
  disallowedTools: readonly string[];
  onEvent: (event: unknown) => void;
  workOwner: WorkOwner | null;
  signal?: AbortSignal;
}

export async function runGmailTriggerPollHelper<T>(
  input: GmailTriggerPollInput<T>,
): Promise<StructuredHelperOutcome<T>> {
  return runPortableConnectorReadHelper(
    {
      kind: 'gmail_trigger_poll',
      label: 'Gmail Trigger Poll',
      model: GMAIL_TRIGGER_POLL_MODEL,
      workOwner: input.workOwner,
      systemPrompt: input.systemPrompt,
      userMessage: input.userMessage,
      schema: input.schema,
      maxTurns: gmailTriggerPollMaxTurns(input.disallowedTools),
      timeoutMs: GMAIL_TRIGGER_POLL_TIMEOUT_MS,
      localMemoryEnabled: await readLocalMemoryEnabledPreference(),
      routing: { onDeviceOnly: false },
      policyRefusalMessage:
        "Your organization's model policy blocks the model that checks Gmail.",
      connectorRead: {
        tool: GMAIL_SEARCH_THREADS_TOOL,
        disallowedTools: input.disallowedTools,
        onEvent: input.onEvent,
      },
    },
    input.isResult,
    input.signal,
  );
}
