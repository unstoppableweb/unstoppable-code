// ---------------------------------------------------------------------------
// One structured helper call for a Bot task (CAN-9946 avatar, CAN-10030 share
// fix, CAN-10625 New Bot job) on this computer's small-tasks helper model:
// `preferences.branchNamingModel`, its organization policy check,
// report-only, no tools, no MCP, no project settings. Nothing here writes.
//
// Each task keeps its own prompt, schema and reply check. Every kind is in
// `HELPER_DAEMON_KINDS` (CAN-9909 H): core-daemon runs them, except on an
// account proxy, model gateway or AI Credits route for avatar and share fix.
// New Bot jobs use the same daemon path on every billing route.
// Main reads the inputs only it holds (preferences, work owner, policy,
// whether a route can pay) and sends the rest as plain data; the reply's
// answers are checked here.
// ---------------------------------------------------------------------------

import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from '../lib/preferences-store';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { runPortableHelper } from '../lib/daemon-helper-request-route';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';

const SCOPE = { workspaceId: APP_ADVISOR_PROJECT_ID } as const;

const BOT_HELPER_KIND = {
  avatar: 'bot_avatar_generation',
  shareFix: 'bot_share_fix',
  jobSuggestion: 'bot_job_suggestion',
} as const;

export interface BotHelperRequest<T> {
  readonly task: keyof typeof BOT_HELPER_KIND;
  readonly label: string;
  readonly systemPrompt: string;
  readonly userMessage: string;
  readonly schema: Record<string, JsonValue>;
  readonly isResult: (value: unknown) => value is T;
  readonly timeoutMs: number;
}

/** The route's work owner, or `policy_blocked` when policy refuses the model. */
async function admitModel(
  model: string,
): Promise<
  | { readonly workOwner: Awaited<ReturnType<typeof resolveHelperWorkOwner>> }
  | 'policy_blocked'
> {
  const workOwner = await resolveHelperWorkOwner(SCOPE);
  return (await isModelBlockedByStoredPolicy(model, workOwner))
    ? 'policy_blocked'
    : { workOwner };
}

/** Whether a model can be used; resolves the route and sends nothing. */
export async function checkBotHelperModel(
  signal: AbortSignal,
): Promise<'available' | 'policy_blocked'> {
  const model = (await readPreferencesFile()).branchNamingModel;
  const admitted = await admitModel(model);
  if (admitted === 'policy_blocked') return admitted;
  const { workOwner } = admitted;
  const invocation = await resolveHelperInvocation(model, undefined, {
    signal,
    ...SCOPE,
    ...(workOwner === undefined ? {} : { workOwner }),
  });
  invocation.dispose?.();
  return 'available';
}

/**
 * The model call, on core-daemon or on main's own route: the checked reply,
 * `null` without one, or `policy_blocked`. Throws on no billing source,
 * abort, a daemon that cannot run it, or provider failure.
 */
export async function runBotHelper<T>(
  request: BotHelperRequest<T>,
  abortController: AbortController,
): Promise<T | null | 'policy_blocked'> {
  const preferences = await readPreferencesFile();
  const model = preferences.branchNamingModel;
  const admitted = await admitModel(model);
  if (admitted === 'policy_blocked') return admitted;
  const { workOwner } = admitted;
  return runPortableHelper(
    {
      kind: BOT_HELPER_KIND[request.task],
      label: request.label,
      model,
      thinkingLevel: preferences.branchNamingThinkingLevel,
      ...SCOPE,
      ...(workOwner && { workOwner }),
      systemPrompt: request.systemPrompt,
      userMessage: request.userMessage,
      schema: request.schema,
      maxTurns: 2,
      timeoutMs: request.timeoutMs,
      localMemoryEnabled: await readLocalMemoryEnabledPreference(),
      routing: { onDeviceOnly: false },
    },
    request.isResult,
    abortController.signal,
  );
}
