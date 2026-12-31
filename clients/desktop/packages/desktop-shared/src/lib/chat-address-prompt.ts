import { formatChatAddress as formatAddress } from '@canopy/execution-engine/lib/canopy-tool-prompt/chat-address';
import type { PendingSystemInstruction } from '../types';
import { sanitizeSystemInstructionText } from './pending-system-instructions';
import type { ProjectChatAddress } from './project-discovery';
import type { BotChatAddress } from './bot-discovery';

export { chatAddressPrompt } from '@canopy/execution-engine/lib/canopy-tool-prompt/chat-address';

export const CHAT_ADDRESS_CHANGED_INSTRUCTION_ID = 'chat-address-changed';

export function rootChatAddressPrompt(
  address: ProjectChatAddress | BotChatAddress,
): string {
  return `The root chat you work for has the address: ${formatAddress(address)}.`;
}

export function withChatAddressChangedInstruction(
  instructions: PendingSystemInstruction[] | undefined,
  current: ProjectChatAddress | BotChatAddress,
  previous: ProjectChatAddress | BotChatAddress,
): PendingSystemInstruction[] {
  const retained = (instructions ?? []).filter(
    (instruction) => instruction.id !== CHAT_ADDRESS_CHANGED_INSTRUCTION_ID,
  );
  if (formatAddress(current) === formatAddress(previous)) return retained;
  return [
    ...retained,
    {
      id: CHAT_ADDRESS_CHANGED_INSTRUCTION_ID,
      text: sanitizeSystemInstructionText(
        `This chat has a new address: ${formatAddress(current)}. These IDs replace any address for this chat shown earlier in this conversation. The chat it came from has the address ${formatAddress(previous)}; use that only to refer to that chat.`,
      ),
    },
  ];
}
