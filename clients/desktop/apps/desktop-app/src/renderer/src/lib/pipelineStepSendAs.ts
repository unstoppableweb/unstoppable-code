import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  Pipeline,
  PipelineInputValue,
  PipelinePluginCollectionPreference,
  PipelinePluginDefault,
  PipelinePluginDefaultPreviewItem,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import { isShareablePluginRef } from '@canopy/protocol/plugins';
import {
  BOT_PRIMARY_CHAT_ALIAS,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { getPipelinePluginDefaultKey } from '@canopy/execution-engine/pipelines/plugin-collections';
import {
  keepsLiteralSendText,
  parseSendAgentMessageTextReferences,
} from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { resolveKnownInputTemplate } from '@canopy/execution-engine/pipelines/expression-evaluator';
import { parseJsonInputValue } from './pipelineTriggerInputs';

const SEND_AGENT_MESSAGE_USES = 'builtin/send-agent-message';

const SEND_AS_COLLECTION_ID = 'send_as';

const SEND_AS_TEMPLATE_LIMITS = {
  maxLength: 64 * 1024,
  maxExpressions: 64,
  maxExpressionLength: 512,
};

export type StepSendAsSource =
  | { readonly kind: 'collection'; readonly collectionId: string }
  | {
      readonly kind: 'selections';
      readonly selections: ChatTabPluginSelections;
    }
  | { readonly kind: 'none' };

export interface StepSendAsChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface StepSendAsTarget {
  readonly projectId?: string;
  readonly chat?: StepSendAsChat;
  readonly newBotChat?: string;
  readonly unresolved?: true;
}

function stepText(step: Step, key: string): string | undefined {
  const value = step.with?.[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function resolvedText(
  step: Step,
  key: string,
  inputValues: Readonly<Record<string, PipelineInputValue>>,
  absentInputs: readonly string[] = [],
): { value?: string; unresolved?: true } {
  const value = stepText(step, key);
  if (value === undefined) return {};
  const resolved = resolveKnownInputTemplate(
    value,
    inputValues,
    absentInputs,
    SEND_AS_TEMPLATE_LIMITS,
  );
  return resolved.complete
    ? { value: resolved.text.trim() || undefined }
    : { unresolved: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stepSendAsSource(
  step: Step,
  pipeline: Pipeline,
  inputValues: Readonly<Record<string, PipelineInputValue>> = {},
  scheduled = false,
  absentInputs: readonly string[] = [],
): StepSendAsSource | undefined {
  if (step.uses !== SEND_AGENT_MESSAGE_USES || step.run !== undefined)
    return undefined;
  const namedCollection = resolvedText(
    step,
    'plugin_collection_id',
    inputValues,
    absentInputs,
  );
  if (namedCollection.unresolved) return undefined;
  const collectionId = namedCollection.value;
  const selections = stepText(step, 'plugin_selections');
  if (
    !scheduled &&
    resolvedText(step, 'bot_id', inputValues).value !== undefined &&
    resolvedText(step, 'chat_id', inputValues).value !== undefined &&
    collectionId === undefined &&
    selections === undefined
  )
    return undefined;
  if (collectionId !== undefined) {
    if (selections !== undefined) return undefined;
    const id = collectionId.trim();
    return (pipeline.plugin_collections ?? []).some(
      (collection) => collection.id.trim() === id,
    )
      ? { kind: 'collection', collectionId: id }
      : undefined;
  }
  if (selections !== undefined) {
    if (selections.includes('${{')) return undefined;
    const parsed = parseJsonInputValue(selections);
    return isRecord(parsed)
      ? { kind: 'selections', selections: normalizePluginSelections(parsed) }
      : undefined;
  }
  return { kind: 'none' };
}

export function stepSendAsTarget(
  step: Step,
  inputValues: Readonly<Record<string, PipelineInputValue>> = {},
  absentInputs: readonly string[] = [],
): StepSendAsTarget {
  if (step.uses !== SEND_AGENT_MESSAGE_USES) return {};
  const target = (key: string): ReturnType<typeof resolvedText> =>
    resolvedText(step, key, inputValues, absentInputs);
  const botTarget = target('bot_id');
  const bot = botTarget.value !== undefined;
  const project = bot
    ? { value: APP_ADVISOR_PROJECT_ID }
    : target('project_id');
  const chat = target('chat_id');
  const worktree = target('task_id');
  if (
    botTarget.unresolved ||
    project.unresolved ||
    chat.unresolved ||
    (worktree.unresolved && chat.value !== undefined)
  )
    return { unresolved: true };
  const { value: projectId } = project;
  const { value: chatId } = chat;
  const { value: worktreeId } = worktree;
  const replaceEmptyChat = step.with?.replace_empty_chat;
  if (
    bot &&
    (chatId === BOT_PRIMARY_CHAT_ALIAS ||
      (chatId === undefined &&
        (worktreeId === BOT_PRIMARY_SCOPE_ID || worktree.unresolved) &&
        replaceEmptyChat !== true &&
        replaceEmptyChat !== 'true'))
  )
    return { unresolved: true };
  return {
    ...(botTarget.value !== undefined && chatId === undefined
      ? { newBotChat: botTarget.value }
      : {}),
    ...(projectId !== undefined && !bot ? { projectId } : {}),
    ...(projectId !== undefined &&
    chatId !== undefined &&
    worktreeId !== undefined
      ? { chat: { projectId, worktreeId, chatId } }
      : {}),
  };
}

export function stepSendAsPlugins(
  step: Step,
  inputValues: Readonly<Record<string, PipelineInputValue>> = {},
  absentInputs: readonly string[] = [],
): {
  portable: PipelinePluginDefault[];
  installed: ChatTabPluginSelections['pluginRefs'];
  unresolved?: true;
} {
  if (step.uses !== SEND_AGENT_MESSAGE_USES)
    return { portable: [], installed: [] };
  const resolve = (
    key: string,
    literal = false,
  ): { text: string | undefined; complete: boolean } => {
    const text = stepText(step, key);
    if (text === undefined) return { text, complete: true };
    if (literal)
      return {
        text,
        complete: text.length <= SEND_AS_TEMPLATE_LIMITS.maxLength,
      };
    return resolveKnownInputTemplate(
      text,
      inputValues,
      absentInputs,
      SEND_AS_TEMPLATE_LIMITS,
    );
  };
  const declared = resolve('plugins');
  const collection = resolve('plugin_collection_id');
  const computedSelections = stepText(step, 'plugin_selections')?.includes(
    '${{',
  );
  const parsed =
    declared.complete && declared.text !== undefined
      ? parseJsonInputValue(declared.text)
      : undefined;
  const literal = keepsLiteralSendText(step.with?.literal_text);
  const references = resolve('text_references', literal);
  let referencesComplete = references.complete;
  let decoded:
    | ReturnType<typeof parseSendAgentMessageTextReferences>
    | undefined;
  if (
    references.complete &&
    references.text !== undefined &&
    !/^\s*\[\s*\]\s*$/.test(references.text)
  ) {
    const text = resolve('text', literal);
    const textFile = resolve('text_file');
    referencesComplete = text.complete && textFile.complete;
    if (referencesComplete)
      decoded = parseSendAgentMessageTextReferences({
        text: text.text,
        text_file: textFile.text,
        text_references: references.text,
      });
  }
  const plugins = decoded?.ok
    ? (decoded.value ?? []).flatMap((ref) =>
        ref.kind === 'plugin' ? [ref.plugin] : [],
      )
    : [];
  const seen = new Set<string>();
  const candidates = [
    ...(Array.isArray(parsed) ? parsed : []),
    ...plugins.flatMap((plugin) =>
      plugin.kind === 'portable' ? [plugin.ref] : [],
    ),
  ];
  const portable = candidates.flatMap((item): PipelinePluginDefault[] => {
    if (!isShareablePluginRef(item)) return [];
    const key = getPipelinePluginDefaultKey(item);
    if (seen.has(key)) return [];
    seen.add(key);
    return [item];
  });
  const installed = plugins.flatMap((plugin) =>
    plugin.kind === 'installed'
      ? [{ marketplaceId: plugin.marketplaceId, pluginName: plugin.pluginName }]
      : [],
  );
  return {
    portable,
    installed,
    ...(!declared.complete ||
    !collection.complete ||
    computedSelections ||
    (references.text !== undefined && !referencesComplete)
      ? { unresolved: true }
      : {}),
  };
}

export function pluginCollectionUsers(
  pipeline: Pipeline,
  collectionId: string,
): number {
  const steps = Object.values(pipeline.jobs).flatMap((job) =>
    job.steps.filter(
      (step) => stepText(step, 'plugin_collection_id')?.trim() === collectionId,
    ),
  ).length;
  const aliases = (pipeline.model_aliases ?? []).filter(
    (alias) =>
      alias.defaults !== undefined &&
      'plugin_collection_id' in alias.defaults &&
      alias.defaults.plugin_collection_id?.trim() === collectionId,
  ).length;
  return steps + aliases;
}

export function matchedDefaultPlugins(
  collectionId: string,
  previewItems: readonly PipelinePluginDefaultPreviewItem[],
  disabledDefaultKeys: readonly string[] = [],
): ChatTabPluginSelections['pluginRefs'] {
  const disabled = new Set(disabledDefaultKeys);
  return previewItems.flatMap((item) => {
    if (
      item.collectionId !== collectionId ||
      item.kind !== 'plugin' ||
      item.matchState !== 'matched' ||
      item.matchedCatalogKey === undefined ||
      (!item.required &&
        (disabled.has(item.defaultKey) || !item.enabledByDefault))
    )
      return [];
    const split = item.matchedCatalogKey.lastIndexOf('/');
    return split > 0
      ? [
          {
            marketplaceId: item.matchedCatalogKey.slice(0, split),
            pluginName: item.matchedCatalogKey.slice(split + 1),
          },
        ]
      : [];
  });
}

const EMPTY_SELECTIONS: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

export function emptyCollectionPreference(): PipelinePluginCollectionPreference {
  return { disabledDefaultKeys: [], extraSelections: EMPTY_SELECTIONS };
}

export function stepSendAsSelections(
  source: StepSendAsSource,
  preference: PipelinePluginCollectionPreference | undefined,
  previewItems: readonly PipelinePluginDefaultPreviewItem[],
): ChatTabPluginSelections {
  switch (source.kind) {
    case 'selections':
      return source.selections;
    case 'none':
      return EMPTY_SELECTIONS;
    case 'collection': {
      const extra = preference?.extraSelections ?? EMPTY_SELECTIONS;
      return {
        ...extra,
        pluginRefs: [
          ...extra.pluginRefs,
          ...matchedDefaultPlugins(
            source.collectionId,
            previewItems,
            preference?.disabledDefaultKeys,
          ),
        ],
      };
    }
  }
}

export function withStepPluginSelections(
  step: Step,
  selections: ChatTabPluginSelections,
): Step {
  return {
    ...step,
    with: { ...step.with, plugin_selections: JSON.stringify(selections) },
  };
}

export function withStepSendAsCollection(
  pipeline: Pipeline,
  jobId: string,
  stepIndex: number,
  reserved: readonly string[] = [],
): { pipeline: Pipeline; collectionId: string } | undefined {
  const job = pipeline.jobs[jobId];
  const step = job?.steps[stepIndex];
  if (!job || !step) return undefined;
  const taken = new Set([
    ...(pipeline.plugin_collections ?? []).map((collection) => collection.id),
    ...reserved,
  ]);
  let collectionId = SEND_AS_COLLECTION_ID;
  for (let n = 2; taken.has(collectionId); n += 1)
    collectionId = `${SEND_AS_COLLECTION_ID}_${n}`;
  const steps = [...job.steps];
  steps[stepIndex] = {
    ...step,
    with: { ...step.with, plugin_collection_id: collectionId },
  };
  return {
    collectionId,
    pipeline: {
      ...pipeline,
      plugin_collections: [
        ...(pipeline.plugin_collections ?? []),
        { id: collectionId, name: 'Send as', defaults: [] },
      ],
      jobs: { ...pipeline.jobs, [jobId]: { ...job, steps } },
    },
  };
}
