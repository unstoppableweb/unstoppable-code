import type {
  CoreMessageSender,
  CoreModelContextItem,
} from '@/lib/agentic-core/types';
import {
  cloudTurnSenderNote,
  coreAcceptedSender,
  type CloudTurnSender,
} from '@/lib/cloud/cloud-agent-sender';
import {
  CLOUD_AGENT_SENDER_CONTEXT_KIND,
  CLOUD_HIDDEN_CONTEXT_MAX_CHARS,
  type CloudHiddenContextItem,
} from '@/lib/cloud/cloud-hidden-context';

const INSTRUCTION_ITEMS_MAX = 8;

export function coreHiddenContextItems(
  items: readonly CloudHiddenContextItem[] | undefined,
): CoreModelContextItem[] {
  if (items === undefined || items.length === 0) return [];
  for (const item of items) {
    if (item.modelContent.length > CLOUD_HIDDEN_CONTEXT_MAX_CHARS) {
      throw new Error(`Hidden context ${item.kind} exceeds Core's bound`);
    }
  }
  const instructions = items.filter(
    (item) => item.placement === 'instruction',
  ).length;
  if (instructions > INSTRUCTION_ITEMS_MAX) {
    throw new Error('Too many instruction-placed hidden context items');
  }
  return items.map((item) => ({
    kind: item.kind,
    modelContent: item.modelContent,
    ...(item.placement === 'instruction'
      ? { placement: 'instruction' as const }
      : {}),
    ...(item.placement === 'instruction' && item.instructionOnly === true
      ? { instructionOnly: true as const }
      : {}),
  }));
}

export function coreTurnSender(
  sender: CloudTurnSender | undefined,
  target: { readonly projectId: string; readonly acceptedInputId: string },
): {
  readonly sender?: CoreMessageSender;
  readonly hiddenContext: readonly CloudHiddenContextItem[];
} {
  if (sender === undefined) return { hiddenContext: [] };
  const accepted = coreAcceptedSender(sender);
  return {
    ...(accepted === undefined ? {} : { sender: accepted }),
    hiddenContext: [
      {
        kind: CLOUD_AGENT_SENDER_CONTEXT_KIND,
        modelContent: cloudTurnSenderNote(sender, target),
        placement: 'instruction',
        instructionOnly: true,
      },
    ],
  };
}
