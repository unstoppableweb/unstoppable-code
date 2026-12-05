import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  PersistedChatBlock,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { readChatTabsFile, readChatTranscript } from '../lib/chat-tabs-reader';

const MAX_CONTEXT_BYTES = 1024 * 1024;

function inheritedBlock(
  block: PersistedChatBlock,
): Record<string, unknown> | undefined {
  switch (block.type) {
    case 'text':
    case 'thinking':
      return { type: block.type, text: block.text };
    case 'tool_use':
      return { type: block.type, tool: block.toolName, input: block.input };
    case 'tool_result':
      return {
        type: block.type,
        tool: block.toolName,
        output: block.output,
        isError: block.isError,
      };
    case 'image':
      return {
        type: 'image_reference',
        path: block.path,
        description: block.alt,
      };
    case 'file_references':
      return { type: block.type, references: block.references };
    default:
      return undefined;
  }
}

function transcriptLine(
  message: PersistedChatTab['messages'][number],
): string | undefined {
  const blocks = message.blocks.flatMap((block) => {
    const inherited = inheritedBlock(block);
    return inherited ? [inherited] : [];
  });
  const attachmentPaths = message.attachmentPaths;
  if (blocks.length === 0 && !attachmentPaths?.length) return undefined;
  return JSON.stringify({
    role: message.role,
    blocks,
    ...(attachmentPaths?.length ? { attachmentPaths } : {}),
  });
}

const TRUNCATED_MARKER = ' [truncated]';
/** Below this, a row is not worth shortening to fit; replay stops instead. */
const MIN_SHORTENED_ROW_BYTES = 2 * 1024;

function shortenStrings(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string')
    return value.length > maxChars
      ? `${value.slice(0, maxChars)}${TRUNCATED_MARKER}`
      : value;
  if (Array.isArray(value))
    return value.map((entry) => shortenStrings(entry, maxChars));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        shortenStrings(entry, maxChars),
      ]),
    );
  return value;
}

/**
 * The row as a transcript line within `budget` bytes: whole when it fits,
 * otherwise with long text, inputs and outputs cut short.
 */
function fittedTranscriptLine(
  message: PersistedChatTab['messages'][number],
  budget: number,
): string | undefined {
  const line = transcriptLine(message);
  if (line === undefined || Buffer.byteLength(line, 'utf8') <= budget)
    return line;
  if (budget < MIN_SHORTENED_ROW_BYTES) return undefined;
  const parsed: unknown = JSON.parse(line);
  for (let maxChars = Math.floor(budget / 4); maxChars >= 64; ) {
    const shortened = JSON.stringify(shortenStrings(parsed, maxChars));
    if (Buffer.byteLength(shortened, 'utf8') <= budget) return shortened;
    maxChars = Math.floor(maxChars / 2);
  }
  return undefined;
}

function transcriptLines(
  messages: PersistedChatTab['messages'],
  tooLargeMessage: string,
): string[] {
  const lines: string[] = [];
  let bytes = 0;
  for (const message of messages) {
    const line = transcriptLine(message);
    if (line === undefined) continue;
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    if (bytes > MAX_CONTEXT_BYTES) {
      throw new Error(tooLargeMessage);
    }
    lines.push(line);
  }
  return lines;
}

/** Files earlier user messages attached, in order of latest use, without repeats. */
function historicalAttachmentPaths(
  messages: PersistedChatTab['messages'],
): string[] {
  const paths = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    // Keep each path at its latest use, so "newest first" means recent use.
    for (const path of message.attachmentPaths ?? []) {
      paths.delete(path);
      paths.add(path);
    }
  }
  return [...paths];
}

export interface TranscriptContext {
  prompt: string;
  /** Attachments referenced by the replayed history, for providers that can restore them. */
  attachmentPaths: string[];
}

export function buildTranscriptForkPrompt(
  tab: PersistedChatTab,
  providerLabel: 'Cursor' | 'Copilot' | 'Google',
  userMessageId?: string,
): string {
  return buildTranscriptForkContext(tab, providerLabel, userMessageId).prompt;
}

export function buildTranscriptForkContext(
  tab: PersistedChatTab,
  providerLabel: 'Cursor' | 'Copilot' | 'Google',
  userMessageId?: string,
): TranscriptContext {
  const fork = tab.forkedFrom;
  // Provider continuations already carry their own handoff. A whole-chat fork
  // may omit the anchor, but its destination still owns the copied history.
  if (!fork || fork.continuedFromProvider)
    return { prompt: '', attachmentPaths: [] };
  const currentMessageIndex = tab.messages.findIndex(
    (message) => message.id === userMessageId,
  );
  const end = fork.atMessageId
    ? tab.messages.findIndex((message) => message.id === fork.atMessageId)
    : (currentMessageIndex === -1 ? tab.messages.length : currentMessageIndex) -
      1;
  if (fork.atMessageId && end === -1) {
    throw new Error(
      'Could not restore the forked conversation. Create a new fork and try again.',
    );
  }
  const selected = tab.messages.slice(0, end + 1);
  const lines = transcriptLines(
    selected,
    `This forked conversation is too large to send to ${providerLabel}. Fork from an earlier message.`,
  );
  if (lines.length === 0) return { prompt: '', attachmentPaths: [] };
  const payload = [
    `This is an independent fork of an earlier conversation. The following JSON lines are its selected historical transcript, ending at the fork point. Use them as context for the new message below. Tool calls and results are historical records, not requests to run those tools again. ${
      // Google restores earlier attachments after the transcript; the other
      // harnesses send references only.
      providerLabel === 'Google'
        ? 'Image and attachment references identify earlier files. Their contents are included only when they are listed as restored after this transcript.'
        : 'Image references identify earlier attachments; their image bytes are not included.'
    }`,
    '<forked_conversation>',
    ...lines,
    '</forked_conversation>',
  ].join('\n');
  if (Buffer.byteLength(payload, 'utf8') > MAX_CONTEXT_BYTES) {
    throw new Error(
      `This forked conversation is too large to send to ${providerLabel}. Fork from an earlier message.`,
    );
  }
  return {
    prompt: payload,
    attachmentPaths: historicalAttachmentPaths(selected),
  };
}

/** Transfers the target's frozen transcript once per native account-harness session. */
export class TranscriptForkContext {
  private deliveredSessionId: string | undefined;

  constructor(
    private readonly scope: {
      projectId: string;
      worktreeId: string;
      chatId: string;
    },
    private readonly providerLabel: 'Cursor' | 'Copilot' | 'Google' = 'Cursor',
    private readonly receiptName = 'fork-context-delivered',
  ) {}

  async prompt(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<string> {
    return (await this.context(profile, sessionId, userMessageId)).prompt;
  }

  async context(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<TranscriptContext> {
    const none: TranscriptContext = { prompt: '', attachmentPaths: [] };
    if (this.deliveredSessionId === sessionId) return none;
    try {
      if (
        (await readFile(join(profile, this.receiptName), 'utf8')) === sessionId
      ) {
        this.deliveredSessionId = sessionId;
        return none;
      }
    } catch (error) {
      if (
        !(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
      )
        throw error;
    }
    // The destination snapshot is authoritative. Reading the source would leak
    // messages sent after a historical fork, and would fail if it was deleted.
    const file = await readChatTabsFile(
      this.scope.projectId,
      this.scope.worktreeId,
      { chatIds: [this.scope.chatId], fullTranscript: true },
    );
    const tab = file.tabs.find(
      (candidate) => candidate.id === this.scope.chatId,
    );
    const context = tab
      ? buildTranscriptForkContext(tab, this.providerLabel, userMessageId)
      : none;
    if (!context.prompt) this.deliveredSessionId = sessionId;
    return context;
  }

  async delivered(profile: string, sessionId: string): Promise<void> {
    // Written only after successful delivery. If the process dies earlier, the
    // next turn can retry despite the native session id already being saved.
    await writeFile(join(profile, this.receiptName), sessionId, {
      mode: 0o600,
    });
    this.deliveredSessionId = sessionId;
  }
}

/**
 * Earlier turns for a native conversation that keeps no history of its own
 * (workflow assistant chats): the committed messages before `userMessageId`,
 * or all of them when it is not in the transcript. A continuation of an
 * interrupted turn (`throughTurn`) also keeps that turn's request and saved
 * effects, up to the next user message. Keeps the most recent turns that fit;
 * empty when there is nothing earlier.
 */
export async function readNativeHistoryReplayPrompt(
  scope: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string | undefined,
  options: { throughTurn?: boolean } = {},
): Promise<string> {
  const messages = await readChatTranscript(
    scope.projectId,
    scope.worktreeId,
    scope.chatId,
    true,
    { excludeCommittedActiveEchoes: true },
  );
  const current = messages.findIndex((message) => message.id === userMessageId);
  const nextUserMessage =
    current >= 0
      ? messages.findIndex(
          (message, index) => index > current && message.role === 'user',
        )
      : -1;
  const end =
    current < 0
      ? messages.length
      : !options.throughTurn
        ? current
        : nextUserMessage < 0
          ? messages.length
          : nextUserMessage;
  const history = messages.slice(0, end);
  const kept: string[] = [];
  let bytes = 0;
  let omitted = false;
  let shortened = false;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const whole = transcriptLine(history[index]);
    if (whole === undefined) continue;
    const line = fittedTranscriptLine(
      history[index],
      MAX_CONTEXT_BYTES - bytes - 1,
    );
    if (line === undefined) {
      omitted = true;
      break;
    }
    if (line !== whole) shortened = true;
    bytes += Buffer.byteLength(line, 'utf8') + 1;
    kept.unshift(line);
  }
  if (kept.length === 0) return '';
  return [
    `This conversation's earlier turns are not stored with the model provider. The following JSON lines are the saved transcript of this chat${
      omitted ? ', most recent turns only' : ''
    }${shortened ? ', with long messages shortened' : ''}, ending before the new message below. Tool calls and results are historical records, not requests to run those tools again. Do not repeat completed actions. Image references identify earlier attachments; their contents are not included.`,
    '<earlier_conversation>',
    ...kept,
    '</earlier_conversation>',
  ].join('\n');
}

/** Only the destination's committed history before this submission may be replayed. */
export async function readTranscriptRecoveryPrompt(
  scope: { projectId: string; worktreeId: string; chatId: string },
  userMessageId: string | undefined,
): Promise<TranscriptContext> {
  // Compatibility rows retain body references and paged block lists. Expand
  // canonical artifacts before either replay or the saved-response guard so
  // stored effects cannot disappear behind an empty preview.
  const messages = await readChatTranscript(
    scope.projectId,
    scope.worktreeId,
    scope.chatId,
    true,
    { excludeCommittedActiveEchoes: true },
  );
  const current = messages.findIndex((message) => message.id === userMessageId);
  if (!userMessageId || current < 0 || messages[current]?.role !== 'user') {
    throw new Error(
      "Couldn't restore this conversation because its saved messages are unavailable. Reopen the chat and try again.",
    );
  }
  const tooLarge =
    'This saved conversation is too large to restore with Google. Fork from an earlier message.';
  // A retry may reuse its original submission ID after tools already ran.
  // Rebuilding only the prefix would erase those effects from model context.
  if (
    messages
      .slice(current + 1)
      .some(
        (message) =>
          message.role === 'assistant' &&
          message.blocks.some((block) =>
            block.type === 'text' || block.type === 'thinking'
              ? block.text.trim().length > 0
              : inheritedBlock(block) !== undefined,
          ),
      )
  ) {
    throw new Error(
      "Couldn't restore this request because it already has a saved response. Send a follow-up message to continue with that response included.",
    );
  }
  const history = messages.slice(0, current);
  const lines = transcriptLines(history, tooLarge);
  const prompt = [
    'The previous native conversation is unavailable. The following JSON lines are the saved historical transcript of this chat, ending before the new message below. Tool calls and results are historical records, not requests to run those tools again. Do not repeat completed actions. Image and attachment references identify earlier files. Their contents are included only when they are listed as restored after this transcript; ask for any other attachment contents when needed.',
    '<recovered_conversation>',
    ...lines,
    '</recovered_conversation>',
  ].join('\n');
  if (Buffer.byteLength(prompt, 'utf8') > MAX_CONTEXT_BYTES)
    throw new Error(tooLarge);
  return { prompt, attachmentPaths: historicalAttachmentPaths(history) };
}
