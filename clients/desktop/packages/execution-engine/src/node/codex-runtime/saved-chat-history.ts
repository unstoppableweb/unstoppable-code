import type {
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/agent-transcript';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { ATTACHED_FILES_LINE_PREFIX } from '@canopy/protocol/automated-turn-messages';
import type { TranscriptItem } from './transcript-budget';
import type { JsonValue } from './generated/serde_json/JsonValue';

export type SavedChatPage = Pick<
  TranscriptPage,
  'messages' | 'before' | 'transcriptRevision'
>;

export interface CodexChatFacts {
  readonly savedPage: (
    before?: number,
    transcriptRevision?: number,
  ) => Promise<SavedChatPage>;
  readonly messageId: string | undefined;
  readonly prompt: string;
  readonly mayStillRun: () => Promise<boolean>;
  readonly ranLastTurn: boolean;
}

export interface FilesLeftOut {
  readonly text: string;
  readonly names: readonly string[];
  readonly count: number;
}

const MAX_SAVED_PAGES = 400;
const SAVED_PAGE_TIMEOUT_MS = 15_000;

function withinTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Reading the saved messages took too long.')),
        SAVED_PAGE_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

const isRootMessage = (message: PersistedChatMessage): boolean =>
  !message.parentBlockId && !message.parentToolUseId;

export class SavedChatHistory {
  private rows: PersistedChatMessage[] = [];
  private oldest: Pick<SavedChatPage, 'before' | 'transcriptRevision'> | null =
    null;
  private pages = 0;

  public constructor(private readonly facts: CodexChatFacts) {}

  private async readBack(): Promise<boolean> {
    if (this.oldest && !this.oldest.before) return false;
    if (this.facts.messageId === undefined || this.pages >= MAX_SAVED_PAGES)
      throw new Error('The saved messages could not be read back.');
    const page = await withinTime(
      this.facts.savedPage(
        this.oldest?.before,
        this.oldest?.transcriptRevision,
      ),
    );
    if (page.before && this.oldest?.before && page.before >= this.oldest.before)
      throw new Error('The saved messages could not be read back.');
    this.pages += 1;
    this.rows = [...page.messages, ...this.rows];
    this.oldest = page;
    return true;
  }

  private earlier(): PersistedChatMessage[] {
    const own = this.rows.findIndex(({ id }) => id === this.facts.messageId);
    return own < 0 ? this.rows : this.rows.slice(0, own);
  }

  private async findOwn(): Promise<void> {
    const { messageId } = this.facts;
    while (!this.rows.some(({ id }) => id === messageId))
      if (!(await this.readBack())) return;
  }

  public async *backwards(): AsyncGenerator<PersistedChatMessage> {
    await this.findOwn();
    for (let seen = 0; ;) {
      const rows = this.earlier();
      for (; seen < rows.length; seen += 1) {
        const row = rows[rows.length - 1 - seen];
        if (row) yield row;
      }
      if (!(await this.readBack())) return;
    }
  }

  public async all(): Promise<readonly PersistedChatMessage[]> {
    let more = true;
    while (more) more = await this.readBack();
    return this.earlier();
  }
}

export function savedMessageTexts(message: PersistedChatMessage): string[] {
  return message.blocks.flatMap((block) =>
    block.type === 'text' && block.text.trim() ? [block.text.trim()] : [],
  );
}

export function promptCarries(
  prompt: string,
  message: PersistedChatMessage,
): boolean {
  const text = savedMessageTexts(message).join('\n\n');
  return text !== '' && `\n\n${prompt}\n\n`.includes(`\n\n${text}\n\n`);
}

function filesOf(message: PersistedChatMessage): {
  readonly given: string[];
  readonly names: string[];
  readonly count: number;
} {
  const given = [...(message.attachmentPaths ?? [])];
  const names: string[] = [];
  for (const block of message.blocks) {
    if (block.type !== 'file_references') continue;
    for (const { absolutePath, displayPath } of block.references) {
      if (absolutePath || /[\\/]/.test(displayPath))
        given.push(absolutePath || displayPath);
      else if (displayPath) names.push(displayPath);
    }
  }
  const stated: unknown = Reflect.get(message, 'attachmentCount');
  const unnamed =
    typeof stated === 'number'
      ? Math.max(0, stated - (message.attachmentPaths?.length ?? 0))
      : 0;
  return { given, names, count: names.length + unnamed };
}

export function unansweredSeedItems(
  messages: readonly PersistedChatMessage[],
): { readonly items: JsonValue[]; readonly filesLeftOut: FilesLeftOut[] } {
  const filesLeftOut: FilesLeftOut[] = [];
  const items = messages.map((message): JsonValue => {
    const text = savedMessageTexts(message).join('\n\n');
    const { given, names, count } = filesOf(message);
    const missing = count === 0 && !text && given.length === 0 ? 1 : count;
    if (missing > 0) filesLeftOut.push({ text, names, count: missing });
    return {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: [
            text,
            given.length > 0 ? `Attached files: ${given.join(', ')}` : '',
            missing > 0
              ? `(${missing} attached ${missing === 1 ? 'file is' : 'files are'} not included${names.length > 0 ? `: ${names.join(', ')}` : ''}.)`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
    };
  });
  return { items, filesLeftOut };
}

export function filesLeftOutNotice(
  leftOut: readonly FilesLeftOut[],
): string | null {
  if (leftOut.length === 0) return null;
  return leftOut
    .map(({ text, names, count }) => {
      const files = names.length === count ? names.join(', ') : '';
      const which =
        files || (count === 1 ? 'The file' : `The ${String(count)} files`);
      const start = text.length > 60 ? `${text.slice(0, 60).trimEnd()}…` : text;
      const message = start
        ? `your earlier message “${start}”`
        : 'an earlier message without text';
      return `${which} attached to ${message} ${count === 1 ? "wasn't" : "weren't"} passed on to Codex. Attach ${count === 1 ? 'it' : 'them'} again if Codex needs ${count === 1 ? 'it' : 'them'}.`;
    })
    .join('\n');
}

export function splitUnanswered(messages: readonly PersistedChatMessage[]): {
  readonly answered: readonly PersistedChatMessage[];
  readonly unanswered: readonly PersistedChatMessage[];
} {
  const lastAnswer = messages
    .map((message) => message.role === 'assistant' && isRootMessage(message))
    .lastIndexOf(true);
  return {
    answered: messages.slice(0, lastAnswer + 1),
    unanswered: messages
      .slice(lastAnswer + 1)
      .filter((message) => message.role === 'user' && isRootMessage(message)),
  };
}

function textForBlock(block: PersistedChatBlock): string | null {
  if (block.type === 'text') return block.text;
  if (block.type === 'file_references') {
    const paths = block.references.map((reference) => reference.displayPath);
    return paths.length > 0
      ? `${ATTACHED_FILES_LINE_PREFIX} ${paths.join(', ')}`
      : null;
  }
  return null;
}

export function persistedMessagesToCodexSeedItems(
  messages: readonly PersistedChatMessage[],
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const message of messages) {
    if (message.parentBlockId || message.parentToolUseId) continue;

    const pendingText: string[] = [];
    const flushText = (): void => {
      const text = pendingText.splice(0).join('\n\n');
      if (!text) return;
      const role = message.role === 'system' ? 'developer' : message.role;
      items.push({
        type: 'message',
        role,
        content: [
          {
            type: role === 'assistant' ? 'output_text' : 'input_text',
            text,
          },
        ],
      });
    };

    for (const block of message.blocks) {
      const text = textForBlock(block);
      if (text?.trim()) {
        pendingText.push(text);
        continue;
      }
      if (block.type === 'tool_use') {
        flushText();
        items.push({
          type: 'function_call',
          name: block.toolName,
          arguments: block.input,
          call_id: block.toolUseId,
        });
      } else if (block.type === 'tool_result') {
        flushText();
        items.push({
          type: 'function_call_output',
          call_id: block.toolUseId,
          output: block.output,
        });
      }
    }
    flushText();
  }
  return items;
}
