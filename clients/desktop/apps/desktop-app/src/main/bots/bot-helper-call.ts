import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { clampThinkingLevelForModel } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ProviderModelSelection } from '@canopy/protocol/preferences';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from '../lib/preferences-store';
import { avatarModelPreferences } from '@canopy/core-runtime/node/agent/helpers';
import {
  NoDispatchableModelError,
  resolveDefaultModelLaneForPreferences,
} from '../lib/default-model-lane-resolver';
import { readCodexAccountModelIds } from '../model-routing/codex-account-models';
import { getModelGatewayRequirementForOwner } from '../lib/model-gateway-state';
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
  task: BotHelperRequest<unknown>['task'],
  signal: AbortSignal,
): Promise<
  | (ProviderModelSelection & {
      workOwner: WorkOwner | undefined;
      onDeviceOnly?: boolean;
    })
  | undefined
> {
  const workOwner = await resolveHelperWorkOwner(SCOPE);
  const {
    branchNamingModel: model,
    branchNamingThinkingLevel: thinkingLevel,
    aiCreditsRoutingMode,
  } = await readPreferencesFile();
  if (task === 'avatar') {
    const preferences = await avatarModelPreferences(
      { model, thinkingLevel },
      readCodexAccountModelIds,
    );
    signal.throwIfAborted();
    if ('local' in preferences) {
      const gateway = await getModelGatewayRequirementForOwner(
        workOwner,
        'bot_avatar_generation',
      );
      if (gateway.kind === 'blocked')
        throw new Error('Couldn’t load AI gateway settings.');
      if (gateway.kind === 'enforced') return undefined;
      return (await isModelBlockedByStoredPolicy(model, workOwner))
        ? undefined
        : { ...preferences.local, workOwner, onDeviceOnly: true };
    }
    const choice = await resolveDefaultModelLaneForPreferences({
      ...preferences,
      ...SCOPE,
      ...(workOwner && { workOwner }),
      lastResolvedLane: undefined,
      ollamaPinned: false,
      helperRoutingMode: aiCreditsRoutingMode ?? 'off',
    });
    if (choice.outcome === 'resolved') {
      const { model } = choice.selection;
      return {
        model,
        thinkingLevel: clampThinkingLevelForModel('low', model),
        workOwner,
      };
    }
    if (choice.hasPolicyAllowedLane)
      throw new NoDispatchableModelError(choice.missing);
    return undefined;
  }
  return (await isModelBlockedByStoredPolicy(model, workOwner))
    ? undefined
    : { model, thinkingLevel, workOwner };
}

export async function checkBotHelperModel(
  signal: AbortSignal,
): Promise<'available' | 'policy_blocked'> {
  const admitted = await admitModel('shareFix', signal);
  if (!admitted) return 'policy_blocked';
  const { model, workOwner } = admitted;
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
  const admitted = await admitModel(request.task, abortController.signal);
  abortController.signal.throwIfAborted();
  if (!admitted) return 'policy_blocked';
  const { model, thinkingLevel, workOwner } = admitted;
  return runPortableHelper(
    {
      kind: BOT_HELPER_KIND[request.task],
      label: request.label,
      model,
      thinkingLevel,
      ...SCOPE,
      ...(workOwner && { workOwner }),
      systemPrompt: request.systemPrompt,
      userMessage: request.userMessage,
      schema: request.schema,
      maxTurns: 2,
      timeoutMs: request.timeoutMs,
      localMemoryEnabled: await readLocalMemoryEnabledPreference(),
      routing: {
        onDeviceOnly: admitted.onDeviceOnly ?? false,
        ...(request.task === 'avatar' && { preserveModelSelection: true }),
      },
    },
    request.isResult,
    abortController.signal,
  );
}
