import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import {
  portableTranscriptRows,
  withoutTurnFiles as withoutTranscriptTurnFiles,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import {
  CORE_CHAT_ARCHIVED_TAB_FIELDS,
  CoreChatArchivedForkOriginSchema,
  CoreChatArchivedTabSchema,
  CoreChatTranscriptPageResultSchema,
  type CoreChatArchivedTab,
} from '@canopy/protocol/canopy-core';
import { createHash } from 'node:crypto';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

type TranscriptPage = Awaited<ReturnType<ChatStateV2Repository['page']>>;

// Keep the daemon projection equivalent to the desktop in-process read adapter.
export function portableDaemonTranscriptPage(
  page: TranscriptPage,
  primaryRaw: boolean,
): ReturnType<typeof CoreChatTranscriptPageResultSchema.parse> {
  const rows = portableTranscriptRows(page, primaryRaw);
  const projectMessage = (
    message: TranscriptPage['messages'][number],
  ): Record<string, unknown> => ({
    ...message,
    blocks: portableDaemonTranscriptBlocks(message.blocks),
  });
  const serialized = JSON.stringify(
    {
      ...page,
      turns: page.turns?.map(withoutTranscriptTurnFiles),
      messages: rows.messages.map(projectMessage),
      ...(rows.messageOrdinals
        ? { messageOrdinals: rows.messageOrdinals }
        : {}),
      latestHumanMessage:
        page.latestHumanMessage && !page.latestHumanMessage.hidden
          ? projectMessage(page.latestHumanMessage)
          : undefined,
    },
    (key: string, value: unknown): unknown =>
      HOST_PATH_FIELDS.includes(key) ? undefined : value,
  );
  return CoreChatTranscriptPageResultSchema.parse(JSON.parse(serialized));
}

/**
 * Child pages cross the renderer relay, whose replies are capped at 1 MiB.
 * The backend already keeps a page's rows within 768 KiB; this is the guard
 * on the whole result, so an oversized page fails here, not in the relay.
 */
export const DAEMON_CHILD_PAGE_RESULT_BYTES = 960_000;

const HOST_PATH_FIELDS = [
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
];

// Send only the generated image's root-relative identifiers. Never copy a
// reference supplied by a stored block or a path outside the image root.
function generatedImageParts(value: object): string[] | undefined {
  if (!('path' in value) || typeof value.path !== 'string') return undefined;
  const home = resolveCodexHomeFromEnvironment();
  if (!home || !isAbsolute(home) || !isAbsolute(value.path)) return undefined;
  const name = relative(join(home, 'generated_images'), value.path);
  if (!name || isAbsolute(name)) return undefined;
  const parts = name.split(sep);
  return parts.every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part))
    ? parts
    : undefined;
}

export function portableDaemonTranscriptBlocks(
  blocks: readonly unknown[],
): unknown[] {
  const project = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(project);
    if (typeof value !== 'object' || value === null) return value;
    const imageBlock = 'type' in value && value.type === 'image';
    const compactionBlock = 'type' in value && value.type === 'compaction_info';
    const projected = Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => {
          if (HOST_PATH_FIELDS.includes(key)) return false;
          if (imageBlock && (key === 'path' || key === 'generatedImageParts'))
            return false;
          if (compactionBlock && key === 'transcriptPath') return false;
          return true;
        })
        .map(([key, child]) => [
          key,
          key === 'displayPath' && typeof child === 'string'
            ? portableDisplayPath(child)
            : project(child),
        ]),
    );
    const parts = imageBlock ? generatedImageParts(value) : undefined;
    return parts ? { ...projected, generatedImageParts: parts } : projected;
  };
  return blocks.map(project);
}

function portableDisplayPath(path: string): string {
  return HOST_PATH_START.test(path) ? win32.basename(path) : path;
}

export const daemonEventTranscriptProjection = {
  imageParts: generatedImageParts,
  displayPath: portableDisplayPath,
  // The event already carries the rows. Project the window separately so
  // turn files and the sticky prompt use the same rules as a page read.
  window(value: Omit<TranscriptPage, 'messages'>): object {
    const { messages, ...window } = portableDaemonTranscriptPage(
      { ...value, messages: [] },
      false,
    );
    void messages;
    return window;
  },
};

const ARCHIVED_TRANSCRIPT_WINDOW_FIELDS = [
  'runTruncated',
  'view',
  'turnId',
  'messageOrdinals',
  'turns',
  'before',
  'totalMessages',
  'transcriptRevision',
  'latestHumanMessage',
  'turnEnds',
];

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function pickFields(
  source: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    fields.flatMap((field) =>
      source[field] === undefined ? [] : [[field, source[field]]],
    ),
  );
}

/**
 * Rows the archive reader never sees: hidden host-replay rows, and the MCP
 * activation recovery row (its record holds provider sessions and recovery
 * receipts, and the tab keeps the same record host-side).
 */
function hostOwnedRow(row: unknown): boolean {
  const record = plainRecord(row);
  if (!record) return false;
  if (record.hidden === true) return true;
  return (
    Array.isArray(record.blocks) &&
    record.blocks.some((block) => plainRecord(block)?.type === 'mcp_activation')
  );
}

/** Where a host path starts: POSIX, a drive, UNC (either separator) or a file URI. */
const HOST_PATH_START = /^(?:\/|[A-Za-z]:[\\/]|\\\\|file:\/\/)/;

/** The label an absolute attachment path in prompt text becomes. */
const ARCHIVED_PATH_LABEL = '[attachment]';

/**
 * The absolute path spellings a row's prompt text can hold: every file
 * reference's absolute display and absolute path, and the row's recorded
 * attachment paths, each in both separator families.
 */
function rowHostPaths(row: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string' || !HOST_PATH_START.test(value)) return;
    found.add(value);
    found.add(value.split('\\').join('/'));
    found.add(value.split('/').join('\\'));
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    const record = plainRecord(value);
    if (!record) return;
    for (const [key, child] of Object.entries(record)) {
      if (
        key === 'displayPath' ||
        key === 'absolutePath' ||
        key === 'attachmentPath'
      )
        add(child);
      else if (key === 'attachmentPaths' && Array.isArray(child))
        child.forEach(add);
      else visit(child);
    }
  };
  visit(row);
  return [...found].filter((path) => path.length > 1);
}

/**
 * Prompt text with each absolute path replaced by a portable label, longest
 * spelling first so an overlapping shorter name never splits a longer one.
 */
function withoutTextPaths(value: unknown, paths: readonly string[]): unknown {
  if (typeof value === 'string')
    return paths.reduce(
      (text, path) => text.split(path).join(ARCHIVED_PATH_LABEL),
      value,
    );
  if (Array.isArray(value))
    return value.map((child) => withoutTextPaths(child, paths));
  const record = plainRecord(value);
  if (!record) return value;
  return Object.fromEntries(
    Object.entries(record).map(([key, child]) => [
      key,
      withoutTextPaths(child, paths),
    ]),
  );
}

/**
 * One archived row's blocks without host data: file mentions keep neither
 * path nor a stale pill offset, a resume failure keeps neither its provider
 * session nor its raw recovery details, and a compaction keeps only its
 * banner fields.
 */
function portableArchivedBlock(block: unknown): unknown {
  const record = plainRecord(block);
  if (!record) return block;
  if (record.type === 'compaction_info') {
    delete record.sessionId;
    delete record.sourceEventId;
    delete record.transcriptPath;
  }
  if (record.sessionResumeFailure !== undefined) {
    delete record.sessionResumeFailure;
    delete record.providerErrorDetails;
  }
  if (record.type === 'file_references' && Array.isArray(record.references))
    record.references = record.references.map((reference: unknown) => {
      const fields = plainRecord(reference);
      if (!fields) return reference;
      delete fields.displayPath;
      delete fields.absolutePath;
      delete fields.textStart;
      return fields;
    });
  return record;
}

/**
 * Archived rows as transcript pages project them. Composer attachment pills
 * write their absolute path into the prompt text, so while the row still
 * knows those paths its text replaces them with a label; then file mentions
 * keep neither path (a `displayPath` can be absolute) and recovery data
 * stays home.
 */
function portableArchivedRows(rows: readonly unknown[]): unknown[] {
  return portableDaemonTranscriptBlocks(
    rows.map((row) => {
      const record = plainRecord(row);
      if (!record) return row;
      const paths = rowHostPaths(record).sort((a, b) => b.length - a.length);
      return paths.length > 0 ? withoutTextPaths(record, paths) : record;
    }),
  ).map((row) => {
    const record = plainRecord(row);
    if (!record || !Array.isArray(record.blocks)) return row;
    return { ...record, blocks: record.blocks.map(portableArchivedBlock) };
  });
}

/**
 * Terminal compaction rows fall back to `postcompact:<provider session>:…`
 * ids (claude-terminal-transcript-sync). Every such id, a derived one
 * included, becomes the same opaque token wherever it appears: row ids,
 * ordinal and turn-end keys, turn ids, final ids and the fork anchor.
 */
const SESSION_BEARING_ID = /^postcompact:\S*$/;

function withOpaqueSessionIds(value: unknown, chatId: string): unknown {
  const opaque = (id: string): string =>
    SESSION_BEARING_ID.test(id)
      ? `pc-${createHash('sha256').update(`canopy.chat.archive.id\0${chatId}\0${id}`).digest('hex')}`
      : id;
  const map = (child: unknown): unknown => {
    if (typeof child === 'string') return opaque(child);
    if (Array.isArray(child)) return child.map(map);
    const record = plainRecord(child);
    if (!record) return child;
    const entries = Object.entries(record);
    const mapped = Object.fromEntries(
      entries.map(([key, inner]) => [opaque(key), map(inner)]),
    );
    // A token that collides with an existing key is ambiguous: fail closed.
    if (Object.keys(mapped).length !== entries.length)
      throw new Error('Ambiguous archived id.');
    return mapped;
  };
  return map(value);
}

/** A turn summary without deliverable files, a continuation's included. */
function withoutTurnFiles(
  summary: Record<string, unknown>,
): Record<string, unknown> {
  delete summary.files;
  const continuations = plainRecord(summary.continuations);
  if (continuations)
    summary.continuations = Object.fromEntries(
      Object.entries(continuations).map(([id, continuation]) => {
        const fields = plainRecord(continuation);
        if (fields) delete fields.files;
        return [id, fields ?? continuation];
      }),
    );
  return summary;
}

/** The archived tab's page window, projected as transcript pages are. */
function portableArchivedTranscriptWindow(
  value: unknown,
  hiddenIds: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const source = plainRecord(value);
  if (!source) return undefined;
  const window = pickFields(source, ARCHIVED_TRANSCRIPT_WINDOW_FIELDS);
  // Hidden rows are host-only: their ids leave the turn list and ordinals.
  if (Array.isArray(window.turns))
    window.turns = window.turns.flatMap((turn: unknown): unknown[] => {
      const summary = plainRecord(turn);
      if (!summary) return [turn];
      if (typeof summary.id === 'string' && hiddenIds.has(summary.id))
        return [];
      return [withoutTurnFiles(summary)];
    });
  const ordinals = plainRecord(window.messageOrdinals);
  if (ordinals)
    window.messageOrdinals = Object.fromEntries(
      Object.entries(ordinals).filter(([id]) => !hiddenIds.has(id)),
    );
  if (window.latestHumanMessage !== undefined) {
    if (hostOwnedRow(window.latestHumanMessage))
      delete window.latestHumanMessage;
    else
      window.latestHumanMessage = portableArchivedRows([
        window.latestHumanMessage,
      ])[0];
  }
  return window;
}

/**
 * An archived tab for `core.chat.archive.get` (CAN-9199 S39): only the
 * allowlisted tab fields, visible messages with host paths stripped as on
 * transcript pages (file mention paths too), no MCP activation recovery
 * rows, the page window without turn or continuation files, and a fork
 * origin without a hidden anchor. Returns
 * `undefined` when the stored tab does not fit the wire shape.
 */
export function portableDaemonArchivedTab(
  tab: object,
): CoreChatArchivedTab | undefined {
  const source: unknown = JSON.parse(JSON.stringify(tab));
  const stored = plainRecord(source) ?? {};
  const portable = pickFields(stored, CORE_CHAT_ARCHIVED_TAB_FIELDS);
  // A file tab's description repeats its host path.
  if (portable.kind === 'file') delete portable.description;
  const hiddenIds = new Set<string>();
  const visibleIds = new Set<string>();
  const window = plainRecord(portable.transcriptWindow);
  const storedRows: unknown[] = Array.isArray(portable.messages)
    ? portable.messages
    : [];
  for (const row of [...storedRows, window?.latestHumanMessage]) {
    const record = plainRecord(row);
    if (typeof record?.id !== 'string') continue;
    (hostOwnedRow(record) ? hiddenIds : visibleIds).add(record.id);
  }
  if (Array.isArray(portable.messages))
    portable.messages = portableArchivedRows(
      portable.messages.filter((row) => !hostOwnedRow(row)),
    );
  // The fork anchor names a row: only one this read shows stays (a page
  // read cannot tell an older row's visibility), and an origin whose ids are
  // not portable tokens is not shown at all.
  const forkedFrom = plainRecord(portable.forkedFrom);
  if (forkedFrom) {
    const anchor = forkedFrom.atMessageId;
    if (
      typeof anchor === 'string' &&
      (hiddenIds.has(anchor) || !visibleIds.has(anchor))
    )
      delete forkedFrom.atMessageId;
    portable.forkedFrom = forkedFrom;
  }
  if (portable.transcriptWindow !== undefined)
    portable.transcriptWindow = portableArchivedTranscriptWindow(
      portable.transcriptWindow,
      hiddenIds,
    );
  let opaque: Record<string, unknown>;
  try {
    opaque =
      plainRecord(withOpaqueSessionIds(portable, String(stored.id))) ?? {};
  } catch {
    return undefined;
  }
  if (opaque.forkedFrom !== undefined) {
    const origin = CoreChatArchivedForkOriginSchema.safeParse(
      opaque.forkedFrom,
    );
    if (origin.success) opaque.forkedFrom = origin.data;
    else delete opaque.forkedFrom;
  }
  const parsed = CoreChatArchivedTabSchema.safeParse(opaque);
  return parsed.success ? parsed.data : undefined;
}
