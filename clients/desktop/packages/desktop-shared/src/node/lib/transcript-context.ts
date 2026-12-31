import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  inheritedBlock,
  MAX_CONTEXT_BYTES,
  transcriptLine,
} from '@canopy/core-runtime/node/agent/native-history-replay';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';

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

function historicalAttachmentPaths(
  messages: PersistedChatTab['messages'],
): string[] {
  const paths = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    for (const path of message.attachmentPaths ?? []) {
      paths.delete(path);
      paths.add(path);
    }
  }
  return [...paths];
}

export type TranscriptProviderLabel = 'Cursor' | 'Copilot' | 'Google';

export interface TranscriptContext {
  prompt: string;
  attachmentPaths: string[];
}

export function buildTranscriptForkPrompt(
  tab: PersistedChatTab,
  providerLabel: TranscriptProviderLabel,
  userMessageId?: string,
): string {
  return buildTranscriptForkContext(tab, providerLabel, userMessageId).prompt;
}

export function buildTranscriptForkContext(
  tab: PersistedChatTab,
  providerLabel: TranscriptProviderLabel,
  userMessageId?: string,
): TranscriptContext {
  const fork = tab.forkedFrom;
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

export interface TranscriptForkReader {
  tab(): Promise<PersistedChatTab | undefined>;
  fullTab(): Promise<PersistedChatTab | undefined>;
}

export class TranscriptForkContextFrom {
  private deliveredSessionId: string | undefined;

  constructor(
    private readonly reader: TranscriptForkReader,
    private readonly providerLabel: TranscriptProviderLabel,
    private readonly receiptName: string,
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
      if (!(
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ))
        throw error;
    }
    const fork = (await this.reader.tab())?.forkedFrom;
    if (!fork || fork.continuedFromProvider) {
      this.deliveredSessionId = sessionId;
      return none;
    }
    const tab = await this.reader.fullTab();
    const context = tab
      ? buildTranscriptForkContext(tab, this.providerLabel, userMessageId)
      : none;
    if (!context.prompt) this.deliveredSessionId = sessionId;
    return context;
  }

  async delivered(profile: string, sessionId: string): Promise<void> {
    await writeFile(join(profile, this.receiptName), sessionId, {
      mode: 0o600,
    });
    this.deliveredSessionId = sessionId;
  }
}

export function transcriptRecoveryContext(
  messages: PersistedChatTab['messages'],
  userMessageId: string | undefined,
): TranscriptContext {
  const current = messages.findIndex((message) => message.id === userMessageId);
  if (!userMessageId || current < 0 || messages[current]?.role !== 'user') {
    throw new Error(
      "Couldn't restore this conversation because its saved messages are unavailable. Reopen the chat and try again.",
    );
  }
  const tooLarge =
    'This saved conversation is too large to restore with Google. Fork from an earlier message.';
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
