import type { PersistedChatMessage } from '@canopy/agent-transcript';
import { isPersistedChatMessage } from '@canopy/agent-transcript/lib/transcript-search';
import type {
  CoreChatTranscriptPageParams,
  CoreChatTranscriptPageResult,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import { getDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { DiscoveryError } from '../errors';
import {
  TASK_CHAT_READ_DEADLINE_MS,
  withChatReadDeadline,
} from '../runtime-state';
import { readOptions } from '../sources';
import type { ChatReadContext } from '../chat-target';

export const RAW_PAGE_BUDGET = 20;

/** The turn fields transcript readers use; anything else is not read. */
const ReadTurnSchema = z.object({
  id: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  complete: z.boolean(),
  finalMessageIds: z.array(z.string()),
  continuations: z
    .record(
      z.string(),
      z.object({
        complete: z.boolean(),
        finalMessageIds: z.array(z.string()),
      }),
    )
    .optional(),
});
export type ReadTurn = z.output<typeof ReadTurnSchema>;

/**
 * CAN-10128: one transcript page as readers read it, converted from the
 * canonical `core.chat.transcript.page` result. A raw page holds its whole raw
 * window, with a hidden gap row for each row the host kept to itself.
 */
export interface ReadPage {
  messages: PersistedChatMessage[];
  turns?: ReadTurn[];
  /** Ordinal exclusive upper bound for the next older page. */
  before?: number;
  totalMessages: number;
  transcriptRevision: number;
  messageOrdinals?: Record<string, number>;
}

export type TranscriptReadPageParams = {
  before?: number;
  view?: 'turns';
  turnId?: string;
};

/**
 * Reads one authorized chat through the core dispatcher, pinning every page
 * after the first response to that transcript revision.
 */
export class TranscriptReader {
  private pinnedRevision: number | undefined;

  public constructor(
    private readonly context: Pick<ChatReadContext, 'scope'>,
    revision?: number,
  ) {
    this.pinnedRevision = revision;
  }

  /** The pinned numeric revision, available after construction or first read. */
  public get revision(): number {
    if (this.pinnedRevision === undefined) {
      throw new DiscoveryError(
        'execution_failed',
        'Chat transcript revision is not available before its first read.',
      );
    }
    return this.pinnedRevision;
  }

  public async readPage(params: TranscriptReadPageParams): Promise<ReadPage> {
    if (params.turnId !== undefined && params.view !== 'turns') {
      throw new DiscoveryError(
        'invalid_payload',
        'Turn paging requires the turn view.',
      );
    }

    const expectedRevision = this.pinnedRevision;
    let page: ReadPage;
    try {
      page = await this.queryPage(params, expectedRevision);
    } catch {
      if (expectedRevision === undefined) {
        throw readFailed();
      }

      const latestRevision = await this.probeLatestRevision();
      if (latestRevision !== expectedRevision) {
        throw revisionChanged();
      }
      throw readFailed();
    }

    if (
      expectedRevision !== undefined &&
      page.transcriptRevision !== expectedRevision
    ) {
      throw revisionChanged();
    }

    if (expectedRevision === undefined) {
      this.pinnedRevision = page.transcriptRevision;
    }
    return page;
  }

  /** Rechecks the pinned revision without consuming a raw-page scan budget. */
  public async verifyRevision(): Promise<void> {
    const expectedRevision = this.pinnedRevision;
    if (expectedRevision === undefined) return;

    const latestRevision = await this.probeLatestRevision();
    if (latestRevision !== expectedRevision) {
      throw revisionChanged();
    }
  }

  private async queryPage(
    params: TranscriptReadPageParams,
    revision: number | undefined,
  ): Promise<ReadPage> {
    const request: CoreChatTranscriptPageParams = {
      scope: this.context.scope,
      ...(params.before !== undefined ? { before: params.before } : {}),
      ...(params.view !== undefined ? { view: params.view } : {}),
      ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
      ...(revision !== undefined ? { transcriptRevision: revision } : {}),
    };
    // CAN-10128: through the dispatcher's route, so the read works where the
    // daemon agent host serves chat state; the compatibility projection
    // refuses there.
    const result = await withChatReadDeadline(
      getDesktopCanopyRuntime().query('core.chat.transcript.page', request, {
        ...readOptions('core.chat.read'),
        signal: AbortSignal.timeout(TASK_CHAT_READ_DEADLINE_MS),
      }),
    );
    return readerPage(result, params);
  }

  private async probeLatestRevision(): Promise<number> {
    try {
      const page = await this.queryPage({ view: 'turns' }, undefined);
      return page.transcriptRevision;
    } catch {
      throw readFailed();
    }
  }
}

/**
 * Maps ordinals, asked newest-first, to canonical turns. A turn-view page
 * holds at most 100 turns, fewer rows than a raw page, so it pages backwards
 * only when an ordinal falls below the loaded window. Windows never overlap,
 * so the turn reads cover no more rows than the raw scan they follow.
 */
export function turnLookup(
  reader: TranscriptReader,
  before: number | undefined,
): (ordinal: number) => Promise<string | undefined> {
  let turns: ReadTurn[] | undefined;
  let floor = 0;
  let next = before;
  return async (ordinal) => {
    while (turns === undefined || (ordinal < floor && next !== undefined)) {
      const page = await reader.readPage({ before: next, view: 'turns' });
      if (
        page.before !== undefined &&
        next !== undefined &&
        page.before >= next
      ) {
        throw new DiscoveryError(
          'execution_failed',
          'Transcript page could not be read or did not advance.',
        );
      }
      turns = page.turns ?? [];
      floor = page.before ?? 0;
      next = page.before;
    }
    return turns.find((turn) => turn.start <= ordinal && ordinal < turn.end)
      ?.id;
  };
}

/**
 * CAN-10128: the one conversion of a canonical page for readers, validated
 * at read time; anything unexpected is unreadable, never guessed.
 */
function readerPage(
  result: CoreChatTranscriptPageResult,
  params: TranscriptReadPageParams,
): ReadPage {
  const turns =
    result.turns === undefined
      ? undefined
      : z.array(ReadTurnSchema).safeParse(result.turns);
  if (turns?.success === false) throw readFailed();
  const messages = result.messages.map(readerMessage);
  const ordinals = result.messageOrdinals;
  return {
    messages:
      params.view === 'turns'
        ? withTurnViewGaps(messages, ordinals)
        : rawWindow(
            messages,
            ordinals,
            result.before ?? 0,
            params.before ?? result.totalMessages,
          ),
    ...(turns ? { turns: turns.data } : {}),
    ...(result.before !== undefined ? { before: result.before } : {}),
    totalMessages: result.totalMessages,
    transcriptRevision: result.transcriptRevision,
    ...(ordinals ? { messageOrdinals: ordinals } : {}),
  };
}

/**
 * A raw page re-expanded to its whole window `[start, end)`. A page that
 * already fills it keeps its positions; otherwise every row needs its raw
 * ordinal, in order and inside the window, and every gap a named ordinal.
 * A short page without ordinals (an older host) is unreadable.
 */
function rawWindow(
  messages: PersistedChatMessage[],
  ordinals: Record<string, number> | undefined,
  start: number,
  end: number,
): PersistedChatMessage[] {
  if (messages.length === end - start) return messages;
  // Every slot needs a named ordinal, so a window wider than the map is
  // unreadable before anything is allocated for it.
  if (
    !ordinals ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    end < start ||
    end - start > Object.keys(ordinals).length
  )
    throw readFailed();
  const window: Array<PersistedChatMessage | undefined> = new Array<
    PersistedChatMessage | undefined
  >(end - start).fill(undefined);
  let previous = start - 1;
  for (const message of messages) {
    const ordinal = ordinals[message.id];
    if (
      ordinal === undefined ||
      ordinal <= previous ||
      ordinal >= end ||
      window[ordinal - start] !== undefined
    )
      throw readFailed();
    window[ordinal - start] = message;
    previous = ordinal;
  }
  for (const [id, ordinal] of Object.entries(ordinals))
    if (
      ordinal >= start &&
      ordinal < end &&
      window[ordinal - start] === undefined
    )
      window[ordinal - start] = gapRow(id);
  return window.map((message) => {
    if (!message) throw readFailed();
    return message;
  });
}

/**
 * A turn-view page keeps hidden rows' ids in its ordinals; each becomes a
 * hidden gap row, so a turn naming one skips it as it did in process.
 */
function withTurnViewGaps(
  messages: PersistedChatMessage[],
  ordinals: Record<string, number> | undefined,
): PersistedChatMessage[] {
  const present = new Set(messages.map((message) => message.id));
  return [
    ...messages,
    ...Object.keys(ordinals ?? {})
      .filter((id) => !present.has(id))
      .map(gapRow),
  ];
}

/** A row the host kept to itself; every reader skips hidden rows. */
function gapRow(id: string): PersistedChatMessage {
  return { id, role: 'system', blocks: [], timestamp: 0, hidden: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A canonical row as readers dereference it: the persisted shape, a text
 * block's text, and file references whose stripped host path reads as empty.
 */
function readerMessage(value: unknown): PersistedChatMessage {
  if (!isRecord(value) || !Array.isArray(value.blocks)) throw readFailed();
  const message = { ...value, blocks: value.blocks.map(readerBlock) };
  if (!isPersistedChatMessage(message)) throw readFailed();
  return message;
}

function readerBlock(block: unknown): unknown {
  if (!isRecord(block)) throw readFailed();
  if (block.type === 'text' && typeof block.text !== 'string')
    throw readFailed();
  if (block.type !== 'file_references') return block;
  const { references } = block;
  if (!Array.isArray(references)) throw readFailed();
  return {
    ...block,
    references: references.map((reference: unknown) => {
      if (
        !isRecord(reference) ||
        (reference.displayPath !== undefined &&
          typeof reference.displayPath !== 'string')
      )
        throw readFailed();
      return typeof reference.absolutePath === 'string'
        ? reference
        : { ...reference, absolutePath: '' };
    }),
  };
}

function readFailed(): DiscoveryError {
  return new DiscoveryError(
    'execution_failed',
    'Chat transcript could not be read.',
  );
}

function revisionChanged(): DiscoveryError {
  return new DiscoveryError(
    'cursor_context_changed',
    'Chat transcript changed while it was being read.',
  );
}
