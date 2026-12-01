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

/** Core's per-turn bound on instruction-placed items. */
const INSTRUCTION_ITEMS_MAX = 8;

/**
 * The Core items for a turn's hidden context, each with the placement it
 * asks for. The Core post decides what Core receives: instruction placement
 * only for a Core that advertises `context-item-placement` (any other Core
 * does not get an instruction-only item at all), and for a retried request
 * the placement Core already holds.
 */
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

/**
 * What a turn another agent sent asks Core for: the sender, unless Core
 * would refuse it, and the hidden note naming it, as an instruction-only
 * item (after the user's text it would read as part of the message). The
 * Core post decides what Core receives: the sender only for a Core that
 * advertises `message-sender`, the note only for one that advertises
 * `context-item-placement`, and for a retried request what Core already
 * holds. A Core with neither gets the turn as before; the transcript still
 * reads an external agent from its provenance row. The note names the
 * sender by ids alone, so a retry builds the same note; a calling chat's
 * labels can change between attempts, so a replay re-posts the ones Core
 * accepted (`replayedCoreSender`).
 */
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
