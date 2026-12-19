// ---------------------------------------------------------------------------
// The Gmail trigger poll's helper turn (CAN-10503, Gmail Bots G3a): one
// Haiku turn that may call the claude.ai Gmail connector's search tool and
// nothing else. The connector's provider keeps the Google auth; Canopy never
// reads a Claude credential, and the turn runs only on the person's own
// Claude sign-in. The organization's model policy applies as for every
// helper: a blocked model checks nothing and no other model is tried.
//
// It keeps nothing of the mail: no session, no transcript, no retry. The
// caller's sink gets the raw events. Logs never carry mail text.
// G3b's reader (gmail-trigger-reader.ts) runs it; nothing calls the reader
// until G4 polls.
// ---------------------------------------------------------------------------

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { StructuredHelperOutcome } from '@canopy/core-runtime/node/agent/helpers';
import { runStructuredHelperThroughWorker } from '../helper-runs/helper-runs';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';

/** Haiku 5.5, the cheapest Claude model. No fallback model. */
export const GMAIL_TRIGGER_POLL_MODEL = 'haiku';

/** The one tool the poll may call, as Claude Code names it. */
export const GMAIL_SEARCH_THREADS_TOOL = 'mcp__claude_ai_Gmail__search_threads';

/**
 * The search is the run's last turn (CAN-10504): the CLI runs the call, then
 * stops at max turns, so the model never acts after it has read mail and an
 * idle poll is one model call. The reader takes Gmail's raw result from the
 * events, never the answer. Without a deny list ToolSearch loads the tool
 * first, which takes one more turn.
 */
export function gmailTriggerPollMaxTurns(
  disallowedTools: readonly string[],
): number {
  return disallowedTools.length === 0 ? 2 : 1;
}

/** Connecting the account's connectors first can take a while. */
const GMAIL_TRIGGER_POLL_TIMEOUT_MS = 90_000;

export interface GmailTriggerPollInput<T> {
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  isResult: (value: unknown) => value is T;
  /** From an earlier run's init event; empty when none is known. */
  disallowedTools: readonly string[];
  /** Every raw event of the run. */
  onEvent: (event: unknown) => void;
  /** The owner of the Bots the poll serves, for the model policy. */
  workOwner: WorkOwner | null;
  signal?: AbortSignal;
}

/**
 * Runs one poll turn. Throws `HelperPolicyBlockedError` when the model is
 * blocked, `HelperConnectorReadRouteError` off the person's own Claude
 * sign-in, and `ConnectorReadUnavailableError` when the tool isn't there.
 */
export async function runGmailTriggerPollHelper<T>(
  input: GmailTriggerPollInput<T>,
): Promise<StructuredHelperOutcome<T>> {
  // A fresh empty folder per run, removed after it: the turn loads no
  // project settings, and nothing it could leave there outlives the run.
  const cwd = await mkdtemp(join(tmpdir(), 'gmail-trigger-poll-'));
  try {
    return await runStructuredHelperThroughWorker({
      kind: 'gmail_trigger_poll',
      runnerKind: 'gmail_trigger_poll',
      label: 'Gmail Trigger Poll',
      model: GMAIL_TRIGGER_POLL_MODEL,
      workOwner: input.workOwner,
      cwd,
      systemPrompt: input.systemPrompt,
      userMessage: input.userMessage,
      schema: input.schema,
      maxTurns: gmailTriggerPollMaxTurns(input.disallowedTools),
      timeoutMs: GMAIL_TRIGGER_POLL_TIMEOUT_MS,
      localMemoryEnabled: await readLocalMemoryEnabledPreference(),
      // The host replaces this with the connector read's own routing.
      routing: { onDeviceOnly: false },
      policyRefusalMessage:
        "Your organization's model policy blocks the model that checks Gmail.",
      connectorRead: {
        tool: GMAIL_SEARCH_THREADS_TOOL,
        disallowedTools: input.disallowedTools,
        onEvent: input.onEvent,
      },
      isResult: input.isResult,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
