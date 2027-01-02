import { buildHostAttachmentPrompt } from '@canopy/core-runtime/node/chat/host-attachment-prompt';
import { CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION } from '@canopy/protocol/canopy-core';
import type {
  ChatAttachmentPromptContext,
  FileReference,
  PendingSystemInstruction,
} from '@canopy/desktop-shared/types';
import { formatPendingSystemInstructionBlock } from '@canopy/desktop-shared/lib/pending-system-instructions';
import {
  isExternalAgentSent,
  type AgentSentInfo,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';

export interface BuildSubmittedMessageTextOptions {
  text: string;
  fileReferences?: FileReference[];
  attachmentPaths?: string[];
  attachmentPromptContexts?: ChatAttachmentPromptContext[];
  attachmentBaseDir?: string;
  cwd?: string;
  inputMode?: 'typed' | 'voice';
  agentSent?: AgentSentInfo;
  pendingSystemInstructions?: PendingSystemInstruction[];
}

const VOICE_SYSTEM_INSTRUCTION = CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION;

export { inlineFileReferenceOffsets } from '@canopy/core-runtime/node/chat/host-attachment-prompt';

function externalAgentSystemInstruction(sender: ExternalAgentSender): string {
  const name = sender.clientName
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `<system_instruction>This message was sent by an external agent, ${JSON.stringify(name)} (connection ID ${sender.connectionId}), on the user's behalf through MCP. The user did not type it.</system_instruction>`;
}

export function buildSubmittedMessageText(
  options: BuildSubmittedMessageTextOptions,
): string {
  let submittedText = buildHostAttachmentPrompt(options);

  if (options.inputMode === 'voice') {
    submittedText = [VOICE_SYSTEM_INSTRUCTION, '', submittedText].join('\n');
  }

  if (options.agentSent && isExternalAgentSent(options.agentSent)) {
    submittedText = [
      externalAgentSystemInstruction(options.agentSent),
      '',
      submittedText,
    ].join('\n');
  }

  return prependPendingSystemInstructions(
    submittedText,
    options.pendingSystemInstructions,
  );
}

function prependPendingSystemInstructions(
  text: string,
  instructions: PendingSystemInstruction[] | undefined,
): string {
  const pendingInstructionBlock =
    formatPendingSystemInstructionBlock(instructions);
  return pendingInstructionBlock
    ? [pendingInstructionBlock, '', text].join('\n')
    : text;
}
