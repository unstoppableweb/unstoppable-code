import { z } from 'zod';
import type {
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import { isPersistedChatMessageVisible } from '@canopy/agent-transcript/lib/message-sanitization';
import { CoreChatModelConfigSchema } from '@canopy/protocol/canopy-core';
import { codexSpeedFastMode } from '@canopy/protocol/codex-speed';
import { getModelCatalogProviderLabel } from '@canopy/protocol/models';
import { stableStringify } from '@canopy/protocol/plans';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import { isChatThinkingLevel } from '@canopy/protocol/thinking';
import {
  CHAT_ADDRESS_CHANGED_INSTRUCTION_ID,
  projectChatFork,
  type ChatForkProjectionInput,
} from './chat-fork-projection';
import { hasChatPersistentEffort } from './chat-persistent-effort';
import { closeOpenPersistedTurnTimers } from './persisted-chat-settle';

const CONTINUABLE_PROVIDERS = ['claude', 'codex'] as const;

export const CHAT_CONTINUATION_STALE_REASON =
  'This chat changed or its summary expired. Try continuing it again.';
export const CHAT_CONTINUATION_UNAVAILABLE_REASON =
  "This chat can't be continued on that model.";
export const CHAT_CONTINUATION_PENDING_PLAN_REASON =
  'Approve or reject the pending plan before continuing on another provider.';
export const CHAT_CONTINUATION_PLUGINS_REASON =
  'Could not check which plugins work on the other harness. Try continuing this chat again.';
export const CHAT_CONTINUATION_PERSISTENT_REASON =
  'Persistent effort cannot transfer to another provider.';

const MAX_INSTRUCTION_ID_LENGTH = 256;

const provider = z.enum(CONTINUABLE_PROVIDERS);
const thinkingLevel = z.string().refine(isChatThinkingLevel);

const seedSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  messages: z.array(z.unknown()).max(0),
  createdAt: z.string(),
  newChatStartedWatcherPending: z.boolean().optional(),
  model: z.string().min(1),
  providerType: provider,
  executionHarness: provider.optional(),
  thinkingLevel: thinkingLevel.optional(),
  modelConfig: CoreChatModelConfigSchema.extend({
    thinkingLevel: thinkingLevel.optional(),
  })
    .refine(
      ({ speed, fastMode }) =>
        speed === undefined ||
        fastMode === undefined ||
        fastMode === codexSpeedFastMode(speed),
    )
    .optional(),
  codexFastModeEnabled: z.boolean().optional(),
  planMode: z.boolean().optional(),
  proposalMode: z.enum(['optional', 'required']).optional(),
  deferredToolsAllowed: z.boolean().optional(),
  pluginSelections: z.record(z.string(), z.unknown()).optional(),
  aiCreditsRouting: z
    .strictObject({
      active: z.literal(true),
      scope: z.literal('persistent'),
      activatedAt: z.number().nonnegative(),
    })
    .optional(),
  subscriptionBillingOverride: z.boolean().optional(),
  usage: z
    .looseObject({ contextWindow: z.number().int().positive() })
    .optional(),
  pendingSystemInstructions: z.tuple([
    z.strictObject({
      id: z
        .string()
        .min(1)
        .max(MAX_INSTRUCTION_ID_LENGTH)
        .refine((id) => id !== CHAT_ADDRESS_CHANGED_INSTRUCTION_ID),
      text: z.string().refine((text) => text.trim().length > 0),
    }),
  ]),
  forkedFrom: z.strictObject({
    projectId: z.string(),
    worktreeId: z.string(),
    chatId: z.string(),
    atMessageId: z.string().optional(),
    continuedFromProvider: provider,
  }),
});

export type ChatContinuationSeed = z.output<typeof seedSchema>;

export function parseChatContinuationSeed(
  value: unknown,
  ids: { readonly sourceTabId: string; readonly targetTabId: string },
): { readonly seed: ChatContinuationSeed } | { readonly refused: string[] } {
  const parsed = seedSchema.safeParse(value);
  if (!parsed.success) {
    const fields = parsed.error.issues.flatMap((issue) =>
      issue.code === 'unrecognized_keys' && issue.path.length === 0
        ? issue.keys
        : [String(issue.path[0] ?? 'seedTab')],
    );
    return { refused: Array.from(new Set(fields)).sort() };
  }
  const seed = parsed.data;
  const refused = [
    ...(seed.id === ids.targetTabId ? [] : ['id']),
    ...(seed.forkedFrom.chatId === ids.sourceTabId ? [] : ['forkedFrom']),
    ...(seed.executionHarness === undefined ||
    seed.executionHarness === seed.providerType
      ? []
      : ['executionHarness']),
  ];
  return refused.length > 0 ? { refused } : { seed };
}

export function continuationSourceProvider(
  source: Pick<PersistedChatTab, 'model' | 'providerType'>,
  providerForModel: ChatForkProjectionInput['providerForModel'],
): PersistedChatTab['providerType'] | undefined {
  return (
    source.providerType ??
    (source.model ? providerForModel(source.model) : 'claude')
  );
}

const PLUGIN_SELECTION_LISTS = [
  'collectionIds',
  'skillRefs',
  'pluginRefs',
  'mcpServerRefs',
  'mcpHttpAuthPreferences',
  'unresolvedCapabilities',
] as const;

function hasSelections(selections: ChatTabPluginSelections): boolean {
  return PLUGIN_SELECTION_LISTS.some(
    (list) => (selections[list]?.length ?? 0) > 0,
  );
}

function keptPluginSelections(
  source: PersistedChatTab['pluginSelections'],
  requested: Record<string, unknown> | undefined,
  normalize: (value: unknown) => ChatTabPluginSelections,
): ChatTabPluginSelections | undefined {
  if (source === undefined || requested === undefined) return undefined;
  const kept = normalize(source);
  const wanted = normalize(requested);
  for (const list of PLUGIN_SELECTION_LISTS) {
    const entries: readonly unknown[] | undefined = kept[list];
    if (entries === undefined) continue;
    const requestedEntries: readonly unknown[] = wanted[list] ?? [];
    const keys = new Set(
      requestedEntries.map((entry) => stableStringify(entry)),
    );
    Reflect.set(
      kept,
      list,
      entries.filter((entry) => keys.has(stableStringify(entry))),
    );
  }
  return hasSelections(kept) ? kept : undefined;
}

function continuedTitle(
  title: string,
  source: PersistedChatTab,
  provider: ChatContinuationSeed['providerType'],
): string {
  if (
    source.forkedFrom?.continuedFromProvider === undefined ||
    source.providerType === undefined ||
    source.customTitle?.trim() ||
    source.description?.trim()
  )
    return title;
  const added = `${getModelCatalogProviderLabel(provider)}: `;
  const earlier = `${getModelCatalogProviderLabel(source.providerType)}: `;
  const label = title.slice(added.length + earlier.length).trim();
  return title.startsWith(`${added}${earlier}`) && label
    ? `${added}${label}`
    : title;
}

function withoutCodexSettings(tab: PersistedChatTab): PersistedChatTab {
  const next = { ...tab };
  delete next.codexFastModeEnabled;
  delete next.retainedCodexSpeed;
  const modelConfig = { ...next.modelConfig };
  delete modelConfig.contextWindow;
  delete modelConfig.speed;
  delete modelConfig.fastMode;
  if (Object.keys(modelConfig).length > 0) next.modelConfig = modelConfig;
  else delete next.modelConfig;
  return next;
}

function unusedUsage(
  model: string,
  contextWindow: number,
): NonNullable<PersistedChatTab['usage']> {
  return {
    contextTokens: 0,
    contextWindow,
    maxOutputTokens: 0,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    durationMs: 0,
    durationApiMs: 0,
    numTurns: 0,
    model,
  };
}

function sanitizeInstructionText(text: string): string {
  return text.replace(
    /<\/system_instruction>/gi,
    '[reserved-delimiter-removed]',
  );
}

export interface ChatContinuationProjectionInput extends ChatForkProjectionInput {
  readonly atMessageId: string;
  readonly seed: ChatContinuationSeed;
  readonly normalizePluginSelections: (
    value: unknown,
  ) => ChatTabPluginSelections;
}

export function projectChatContinuation(
  input: ChatContinuationProjectionInput,
):
  | { readonly tab: PersistedChatTab }
  | {
      readonly refused: string;
      readonly unnamedPlugins?: ChatTabPluginSelections;
    }
  | undefined {
  const { scope, source, seed, atMessageId, now } = input;
  const atIndex = source.messages.findIndex(({ id }) => id === atMessageId);
  if (atIndex < 0) return undefined;
  if (
    source.messages
      .slice(atIndex + 1)
      .some((_, offset) =>
        isPersistedChatMessageVisible(source.messages, atIndex + 1 + offset),
      )
  )
    return { refused: CHAT_CONTINUATION_STALE_REASON };
  const sourceProvider = continuationSourceProvider(
    source,
    input.providerForModel,
  );
  if (
    seed.forkedFrom.continuedFromProvider !== sourceProvider ||
    seed.providerType === sourceProvider
  )
    return { refused: CHAT_CONTINUATION_UNAVAILABLE_REASON };
  if (source.pendingPlanExit)
    return { refused: CHAT_CONTINUATION_PENDING_PLAN_REASON };
  if (seed.pluginSelections === undefined && source.pluginSelections) {
    const unnamedPlugins = input.normalizePluginSelections(
      source.pluginSelections,
    );
    if (hasSelections(unnamedPlugins))
      return { refused: CHAT_CONTINUATION_PLUGINS_REASON, unnamedPlugins };
  }

  const base = withoutCodexSettings(source);
  delete base.modelSelectionMode;
  delete base.sdkSessionId;
  delete base.globalInstructionsSnapshot;
  delete base.providerSwitchSeedPending;
  if (hasChatPersistentEffort(source)) {
    delete base.thinkingLevel;
    delete base.modelConfig;
  }
  delete base.pluginSelections;
  const pluginSelections = keptPluginSelections(
    source.pluginSelections,
    seed.pluginSelections,
    input.normalizePluginSelections,
  );
  const pending = source.pendingSystemInstructions ?? [];
  const [handoff] = seed.pendingSystemInstructions;
  const deferredToolsAllowed =
    source.deferredToolsAllowed === false
      ? false
      : (seed.deferredToolsAllowed ?? source.deferredToolsAllowed);
  const merged: PersistedChatTab = {
    ...base,
    messages: source.messages.slice(atIndex),
    model: seed.model,
    providerType: seed.providerType,
    executionHarness: seed.providerType,
    ...(seed.thinkingLevel !== undefined && {
      thinkingLevel: seed.thinkingLevel,
    }),
    ...(seed.modelConfig !== undefined && {
      modelConfig: seed.modelConfig,
    }),
    ...(seed.codexFastModeEnabled !== undefined && {
      codexFastModeEnabled: seed.codexFastModeEnabled,
    }),
    ...(seed.planMode === true && { planMode: true }),
    ...(seed.proposalMode === 'required' && {
      proposalMode: seed.proposalMode,
    }),
    ...(deferredToolsAllowed !== undefined && { deferredToolsAllowed }),
    ...(pluginSelections !== undefined && { pluginSelections }),
    ...(seed.aiCreditsRouting !== undefined && {
      aiCreditsRouting: seed.aiCreditsRouting,
    }),
    ...(seed.subscriptionBillingOverride !== undefined && {
      subscriptionBillingOverride: seed.subscriptionBillingOverride,
    }),
    ...(seed.usage !== undefined && {
      usage: unusedUsage(seed.model, seed.usage.contextWindow),
    }),
    pendingSystemInstructions: [
      ...pending,
      {
        id: pending.some(({ id }) => id === handoff.id)
          ? input.createId()
          : handoff.id,
        text: sanitizeInstructionText(handoff.text),
      },
    ],
  };
  const tab = projectChatFork({
    ...input,
    source:
      seed.providerType === 'codex' ? merged : withoutCodexSettings(merged),
  });
  if (tab === undefined) return undefined;
  if (hasChatPersistentEffort(tab))
    return { refused: CHAT_CONTINUATION_PERSISTENT_REASON };
  const messages: PersistedChatMessage[] = closeOpenPersistedTurnTimers(
    structuredClone(source.messages.slice(0, atIndex + 1)),
    now,
  );
  return {
    tab: {
      ...tab,
      title: continuedTitle(seed.title, source, seed.providerType),
      messages,
      forkedFrom: {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: source.id,
        atMessageId,
        continuedFromProvider: sourceProvider,
      },
    },
  };
}
