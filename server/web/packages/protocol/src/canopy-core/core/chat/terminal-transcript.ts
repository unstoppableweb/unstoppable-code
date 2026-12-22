import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { keyedOperationErrorSchema } from '../shared';
import { CoreChatScopeSchema } from './scope';

/*
 * CAN-6995 (boss ruling, push 12 item 4c): a Claude Code terminal chat's
 * transcript import, committed by core-daemon. Under the daemon agent host
 * route Electron main never reads or writes chat storage, so its transcript
 * sync parses the terminal's JSONL as before and sends only what it parsed;
 * core-daemon reads the chat in full from its own repository, correlates the
 * imported prompts with the chat's retained terminal input, drops a replayed
 * prefix, settles, appends, and answers with ids and outcomes only.
 *
 * Only the launching desktop's proven peer calls it. No params or result
 * carry a host path: an extracted attachment is named by file name only and
 * the daemon resolves it under the scope's own attachments root, every block
 * is a closed shape with no host-path field, and a turn diff carries
 * repository-relative paths only.
 */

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

/** The most transcript messages one import carries: a full replay included. */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_MESSAGES = 20_000;
/** The most characters of one block's text, tool input or output. */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_TEXT_MAX_CHARS = 16 * 1024 * 1024;
/** The most blocks one imported message holds. */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_BLOCKS = 4096;
/** The most attachments one imported prompt names. */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ATTACHMENTS = 64;
/** The most files one turn diff lists. */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_DIFF_FILES = 20_000;
/**
 * The most root turns a result lists. A chat with more refuses with
 * `core.chat.terminalTranscript.resultTooLarge` before anything is written;
 * a result is never truncated.
 */
export const CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_ROOTS = 20_000;

/** A file the sync wrote under the scope's attachments root, by name. */
const attachmentFileName = z
  .string()
  .regex(/^claude-terminal-[0-9a-f]{16}\.[a-z0-9]{1,8}$/);

/** A repository-relative path: never absolute, never a drive or UNC path. */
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

/**
 * The blocks a terminal transcript projects, each closed: a field outside
 * them (a host path among them) fails the schema.
 */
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
  /** Inline attachments the sync extracted, by file name only. */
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
  /**
   * False for a sync that only reads (a Claude worker's): the daemon answers
   * as it would, writes nothing, and never asks for a reconcile.
   */
  persist: z.boolean(),
  /**
   * The sync's cursor had read past the transcript's start, so a missing or
   * empty chat means the import must start over (`outcome: reconcile`).
   */
  cursorAdvanced: z.boolean(),
  /** The messages come from a read of the transcript from its start. */
  replayedFromStart: z.boolean(),
  messages: z
    .array(CoreChatTerminalTranscriptMessageSchema)
    .max(CORE_CHAT_TERMINAL_TRANSCRIPT_MAX_MESSAGES),
  /** Settings the terminal changed, as the transcript showed them. */
  detected: z
    .strictObject({
      model: z.string().min(1).max(256).optional(),
      planMode: z.boolean().optional(),
    })
    .optional(),
  turnDiff: CoreChatTerminalTranscriptTurnDiffSchema.optional(),
  /** The turn timer to add when the transcript recorded none. */
  fallbackTurnTimer: z
    .strictObject({
      id,
      startedAt: timestamp.optional(),
      completedAt: timestamp,
    })
    .optional(),
  _meta: keyedMetadata,
});
export type CoreChatTerminalTranscriptImportParams = z.output<
  typeof CoreChatTerminalTranscriptImportParamsSchema
>;

export const CoreChatTerminalTranscriptImportResultSchema = z.strictObject({
  /**
   * `applied`: committed. `unchanged`: nothing to commit (or `persist` was
   * false). `tabMissing`: the chat is not in the scope; nothing written.
   * `reconcile`: the chat is missing or empty while the cursor had advanced;
   * re-send the import read from the transcript's start. Nothing written.
   */
  outcome: z.enum(['applied', 'unchanged', 'tabMissing', 'reconcile']),
  /** The imported messages in commit order, by id. */
  imported: z
    .array(
      z.strictObject({
        id,
        /** The parsed message's id, when correlation gave it another one. */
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
  /** The chat's root turns after the import, for watcher delivery. */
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
