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

export async function runBotHelper<T>(
  request: BotHelperRequest<T>,
  abortController: AbortController,
): Promise<T | null | 'policy_blocked'> {
  abortController.signal.throwIfAborted();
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
