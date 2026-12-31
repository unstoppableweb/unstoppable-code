import type { PersistedVisualReference } from '@canopy/agent-transcript/types';
import type { ChatCoreMutation } from '@canopy/agent-transcript/chat-state/types';
import type { ChatPickupVerdict } from './chat-input-delivery-state';

export type ProviderEventIngestOutcome =
  | 'applied'
  | 'activity-only'
  | 'not-applied';

export const PROVIDER_EVENT_ADMISSION_MAX_TOOLS = 64;
export const PROVIDER_EVENT_ADMISSION_MAX_BYTES = 65_536;
export const PRIMARY_TOOL_CORRELATION_MAX_ENTRIES = 256;
export const PRIMARY_TOOL_CORRELATION_MAX_BYTES = 262_144;

export interface CanonicalBlockAddress {
  readonly rowId: string;
  readonly blockOrdinal: number;
}

export interface ToolOccurrenceAdmission {
  readonly sourceToken: string;
  readonly occurrenceId: string;
  readonly call?: CanonicalBlockAddress;
  readonly result?: CanonicalBlockAddress & {
    readonly needsRead: boolean;
    readonly visual?: PersistedVisualReference;
  };
}

export function withCommittedToolVisuals(
  tools: readonly ToolOccurrenceAdmission[],
  chatId: string,
  mutations: readonly ChatCoreMutation[],
): ToolOccurrenceAdmission[] {
  return tools.map((tool) => {
    const result = tool.result;
    if (!result) return tool;
    const row = mutations.find(
      (mutation) =>
        mutation.type === 'message.upserted' &&
        mutation.chatId === chatId &&
        mutation.message.id === result.rowId,
    );
    if (row?.type !== 'message.upserted' || row.message.blocksRef) return tool;
    const block = row.message.blocks[result.blockOrdinal];
    return block?.type === 'tool_result' && block.visualRef
      ? { ...tool, result: { ...result, visual: block.visualRef } }
      : tool;
  });
}

export interface ProviderEventAdmission {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly mutationId: string;
  readonly turnUserMessageId?: string;
  readonly revision: number;
  readonly tools: readonly ToolOccurrenceAdmission[];
}

export interface CommittedChatTurnCancellation {
  readonly userMessageId: string;
  readonly executionTurnId?: string;
  readonly endedAt: number;
}

export type ProviderEventIngestResult =
  | {
      readonly outcome: 'applied';
      readonly admission?: ProviderEventAdmission;
      readonly pickup?: ChatPickupVerdict;
      readonly cancellation?: CommittedChatTurnCancellation;
      readonly newChatStartedAt?: string;
    }
  | {
      readonly outcome: Exclude<ProviderEventIngestOutcome, 'applied'>;
      readonly pickup?: ChatPickupVerdict;
      readonly cancellation?: CommittedChatTurnCancellation;
    };

export function isProviderEventDeliverable(
  result: ProviderEventIngestResult,
): boolean {
  return result.outcome !== 'not-applied';
}
