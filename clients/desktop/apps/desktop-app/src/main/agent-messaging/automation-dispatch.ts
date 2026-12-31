import type {
  ChatSendAutomationDispatch,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import type { PipelineSenderSource } from './sender-context';

export function automationDispatchRequestFields(
  block: ChatSendAutomationDispatch | undefined,
): Partial<ChatSendMessageRequest> {
  if (!block) return {};
  return {
    automationDispatch: block,
    initiationSource: 'automation',
    automationName: block.automationName,
    ...(block.packageOverlay ? { packageOverlay: block.packageOverlay } : {}),
    ...(block.presentation === 'background' ? { preserveActiveTab: true } : {}),
  };
}

const CREATION_SEED_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'providerType',
  'modelConfig',
  'planMode',
  'approvalMode',
  'pluginSelections',
  'interfaceMode',
]);

export function isCreationSeed(seed: unknown): boolean {
  if (typeof seed !== 'object' || seed === null || Array.isArray(seed))
    return false;
  const entries = Object.entries(seed);
  return (
    entries.every(([field]) => CREATION_SEED_FIELDS.has(field)) &&
    entries.some(([, value]) => value !== undefined && value !== null)
  );
}

export function withAutomationInitiation(
  block: ChatSendAutomationDispatch,
  source: PipelineSenderSource,
  target: 'bot' | 'project',
  createdChat: boolean,
): ChatSendAutomationDispatch {
  const rest: ChatSendAutomationDispatch = { ...block };
  delete rest.initiated;
  const automationId =
    source.kind === 'automation'
      ? source.automationId
      : source.automation?.automationId;
  if (automationId === undefined) return rest;
  const presentation =
    target === 'bot'
      ? source.kind !== 'automation'
        ? 'none'
        : createdChat
          ? 'focus'
          : 'open'
      : block.presentation === 'foreground'
        ? 'focus'
        : 'none';
  return {
    ...rest,
    initiated: {
      origin: {
        kind: 'automation',
        sourceId: automationId,
        ...(source.kind === 'automation'
          ? {}
          : { occurrenceKey: source.executionId }),
      },
      presentation,
    },
  };
}
