import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';
import { CoreChatScopeSchema } from './scope';

const id = z.string().min(1).max(512);
const segmentId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const keyedMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});
const timestamp = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();

export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_MESSAGES = 20_000;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_TEXT_MAX_CHARS = 16 * 1024 * 1024;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_BLOCKS = 4096;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ATTACHMENTS = 64;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_DIFF_FILES = 20_000;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ROOTS = 20_000;
export const CORE_CHAT_TERMINAL_TRANSCRIPT_TURN_WINDOW_REVISION = 2;

const attachmentFileName = z
  .string()
  .regex(/^claude-terminal-[0-9a-f]{16}\.[a-z0-9]{1,8}$/);

const repositoryPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]/).includes('..'),
    'A turn diff path must be repository-relative.',
  );

const text = z.string().max(CORE_CHAT_TERMINAL_TRANSCRIPT_TEXT_MAX_CHARS);
const label = z.string().max(4096);

export const CoreChatTerminalTranscriptBlockSchema = z.discriminatedUnion(
  'type',
  [
    z.strictObject({ type: z.literal('text'), text }),
    z.strictObject({ type: z.literal('thinking'), text }),
    z.strictObject({
      type: z.literal('tool_use'),
      toolUseId: id,
      toolName: label,
      input: text,
    }),
    z.strictObject({
      type: z.literal('tool_result'),
      toolUseId: id,
      toolName: label,
      output: text,
      isError: z.boolean(),
    }),
    z.strictObject({
      type: z.literal('turn_timer'),
      completedAt: timestamp,
      startedAt: timestamp.optional(),
    }),
    z.strictObject({
      type: z.literal('compaction_info'),
      timestamp,
      provider: z.literal('claude'),
      interfaceMode: z.literal('claude-code'),
      sessionId: id.optional(),
      reason: label.optional(),
      summary: text.optional(),
      sourceEventId: id.optional(),
    }),
  ],
);

export const CoreChatTerminalTranscriptMessageSchema = z.strictObject({
  id,
  role: z.enum(['user', 'assistant', 'system']),
  timestamp,
  blocks: z
    .array(CoreChatTerminalTranscriptBlockSchema)
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_BLOCKS),
  claudeUuid: id.optional(),
  parentToolUseId: id.optional(),
  attachmentFileNames: z
    .array(attachmentFileName)
    .min(1)
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ATTACHMENTS)
    .optional(),
});
export type CoreChatTerminalTranscriptMessage = z.output<
  typeof CoreChatTerminalTranscriptMessageSchema
>;

export const CoreChatTerminalTranscriptTurnDiffSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        path: repositoryPath,
        status: z.enum([
          'added',
          'modified',
          'deleted',
          'renamed',
          'copied',
          'unmerged',
          'type-changed',
          'untracked',
          'unknown',
        ]),
        insertions: count,
        deletions: count,
        previousPath: repositoryPath.optional(),
        repoId: id.optional(),
        repoName: z.string().min(1).max(512).optional(),
        binary: z.boolean().optional(),
      }),
    )
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_DIFF_FILES),
  totalInsertions: count,
  totalDeletions: count,
  capturedAt: timestamp,
  treeRefs: z
    .array(
      z.strictObject({
        startTree: z.string().min(1).max(128),
        endTree: z.string().min(1).max(128),
        repoId: id.optional(),
        startHeadCommitSha: z.string().min(1).max(128).optional(),
      }),
    )
    .max(1024)
    .optional(),
});

export const CoreChatTerminalTranscriptImportParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId: segmentId,
  persist: z.boolean(),
  cursorAdvanced: z.boolean(),
  replayedFromStart: z.boolean(),
  messages: z
    .array(CoreChatTerminalTranscriptMessageSchema)
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_MESSAGES),
  detected: z
    .strictObject({
      model: z.string().min(1).max(256).optional(),
      planMode: z.boolean().optional(),
    })
    .optional(),
  turnDiff: CoreChatTerminalTranscriptTurnDiffSchema.optional(),
  fallbackTurnTimer: z
    .strictObject({
      id,
      startedAt: timestamp.optional(),
      completedAt: timestamp,
    })
    .optional(),
  turnWindow: z
    .strictObject({
      userMessageId: id.optional(),
      promptAt: timestamp.optional(),
      after: timestamp,
      until: timestamp,
    })
    .optional(),
  _meta: keyedMetadata,
});
export type CoreChatTerminalTranscriptImportParams = z.output<
  typeof CoreChatTerminalTranscriptImportParamsSchema
>;

export const CoreChatTerminalTranscriptImportResultSchema = z.strictObject({
  outcome: z.enum(['applied', 'unchanged', 'tabMissing', 'reconcile']),
  imported: z
    .array(
      z.strictObject({
        id,
        sourceId: id.optional(),
        kind: z.enum(['message', 'correlatedPrompt', 'fallbackTimer']),
      }),
    )
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_MESSAGES + 1),
  settingsSync: z
    .strictObject({
      model: z.string().min(1).max(256).optional(),
      planMode: z.boolean().optional(),
    })
    .optional(),
  turnDiff: z.enum(['none', 'matched', 'unmatched']),
  turnDiffUserMessageId: id.optional(),
  roots: z
    .array(
      z.strictObject({
        id,
        timestamp,
        turnCompleted: z.boolean(),
        visibleOutput: z.boolean(),
      }),
    )
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ROOTS),
});
export type CoreChatTerminalTranscriptImportResult = z.output<
  typeof CoreChatTerminalTranscriptImportResultSchema
>;

export const CORE_CHAT_TERMINAL_TRANSCRIPT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.terminalTranscript.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatTerminalTranscriptImportParamsSchema,
      result: CoreChatTerminalTranscriptImportResultSchema,
      error: keyedOperationErrorSchema([
        'core.chat.scope.deleting',
        'core.chat.terminalTranscript.hostNotReady',
        'core.chat.terminalTranscript.resultTooLarge',
        'core.chat.terminalTranscript.attachmentsUnavailable',
      ]),
    }),
  });
