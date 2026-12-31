import { extname } from 'node:path';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import {
  MODEL_ROUTING_MAX_PROMPT_CHARACTERS,
  truncateAutoModelRoutingRecentMessages,
  type AutoModelRoutingRecentMessage,
  type AutoModelRoutingRequestV1,
} from '@canopy/protocol/model-routing';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

export interface AutoRouteRequest {
  readonly userMessageId: string;
  readonly text: string;
  readonly model?: string;
  readonly executionHarness?: string;
  readonly planMode?: boolean;
  readonly approvalMode?: PersistedChatTab['approvalMode'];
  readonly codexProposalMode?: 'optional' | 'required';
  readonly thinkingLevel?: ThinkingLevel | 'persistent';
  readonly modelConfig?: Pick<AgentModelConfig, 'thinkingLevel'>;
  readonly fileReferences?: readonly { readonly absolutePath: string }[];
  readonly attachmentPaths?: readonly string[];
  readonly attachmentPromptContexts?: readonly {
    readonly attachmentPath: string;
  }[];
}

export type AutoRouteWorkspace = 'single-repo' | 'multi-repo' | 'cowork';

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.heic',
  '.svg',
]);
const DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
]);

export function autoRouteThinkingLevel(
  request: Pick<AutoRouteRequest, 'modelConfig' | 'thinkingLevel'>,
): ThinkingLevel | undefined {
  const level = request.modelConfig?.thinkingLevel ?? request.thinkingLevel;
  return level === 'persistent' ? undefined : level;
}

function messageText(
  message: PersistedChatTab['messages'][number],
): string | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const text = message.blocks
    .filter(
      (block): block is Extract<typeof block, { type: 'text' }> =>
        block.type === 'text',
    )
    .map((block) => block.text)
    .join('\n')
    .trim();
  return text.length > 0 ? text : null;
}

function recentMessages(
  tab: Pick<PersistedChatTab, 'messages'>,
  currentUserMessageId: string,
): AutoModelRoutingRecentMessage[] {
  return truncateAutoModelRoutingRecentMessages(
    tab.messages
      .filter((message) => message.id !== currentUserMessageId)
      .flatMap((message) => {
        const text = messageText(message);
        return text && (message.role === 'user' || message.role === 'assistant')
          ? [{ role: message.role, text }]
          : [];
      }),
  );
}

export function buildAutoRoutingState(input: {
  readonly request: AutoRouteRequest;
  readonly tab: Pick<PersistedChatTab, 'messages'>;
  readonly workspace: AutoRouteWorkspace;
  readonly fast: boolean;
}): AutoModelRoutingRequestV1['state'] {
  const { request, tab } = input;
  const paths = new Set([
    ...(request.fileReferences?.map((reference) => reference.absolutePath) ??
      []),
    ...(request.attachmentPaths ?? []),
    ...(request.attachmentPromptContexts?.map(
      (context) => context.attachmentPath,
    ) ?? []),
  ]);
  const attachmentCounts = { files: 0, images: 0, documents: 0 };
  for (const path of Array.from(paths)) {
    const extension = extname(path).toLowerCase();
    if (IMAGE_EXTENSIONS.has(extension)) attachmentCounts.images += 1;
    else if (DOCUMENT_EXTENSIONS.has(extension))
      attachmentCounts.documents += 1;
    else attachmentCounts.files += 1;
  }
  const thinkingLevel = autoRouteThinkingLevel(request);
  return {
    prompt: request.text.slice(0, MODEL_ROUTING_MAX_PROMPT_CHARACTERS),
    recentMessages: recentMessages(tab, request.userMessageId),
    attachmentCounts,
    mode: {
      task: request.planMode === true ? 'plan' : 'execute',
      ...(request.approvalMode ? { approval: request.approvalMode } : {}),
      ...(request.codexProposalMode
        ? { proposal: request.codexProposalMode }
        : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      fast: input.fast,
      workspace: input.workspace,
    },
  };
}
