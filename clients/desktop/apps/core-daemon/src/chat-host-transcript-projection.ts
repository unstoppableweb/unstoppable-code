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
import { workflowAttachmentNames } from './chat-host-workflow-scopes';

type TranscriptPage = Awaited<ReturnType<ChatStateV2Repository['page']>>;

export function portableDaemonTranscriptPage(
  page: TranscriptPage,
  primaryRaw: boolean,
  forDesktop = false,
): ReturnType<typeof CoreChatTranscriptPageResultSchema.parse> {
  const rows = portableTranscriptRows(page, primaryRaw);
  const projectMessage = (
    message: TranscriptPage['messages'][number],
  ): Record<string, unknown> => {
    const names = workflowAttachmentNames(message.attachmentPaths);
    return {
      ...message,
      scopedCaller: forDesktop ? message.scopedCaller : undefined,
      writtenByPerson: undefined,
      voiceHandoff: undefined,
      continuesAutomated: undefined,
      ...(names.length > 0 && { workflowAttachments: names }),
      blocks: portableDaemonTranscriptBlocks(message.blocks),
    };
  };
  const serialized = JSON.stringify(
    {
      ...page,
      turns: page.turns?.map(withoutTranscriptTurnFiles),
      messages: rows.messages.map(projectMessage),
      ...(rows.messageOrdinals
        ? { messageOrdinals: rows.messageOrdinals }
        : {}),
      ...(rows.hiddenUserMessages
        ? { hiddenUserMessages: rows.hiddenUserMessages }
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

export const DAEMON_CHILD_PAGE_RESULT_BYTES = 960_000;

const HOST_PATH_FIELDS = [
  'absolutePath',
  'attachmentPath',
  'attachmentPaths',
  'attachmentPromptContexts',
];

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

function hostOwnedRow(row: unknown): boolean {
  const record = plainRecord(row);
  if (!record) return false;
  if (record.hidden === true) return true;
  return (
    Array.isArray(record.blocks) &&
    record.blocks.some((block) => plainRecord(block)?.type === 'mcp_activation')
  );
}

const HOST_PATH_START = /^(?:\/|[A-Za-z]:[\\/]|\\\\|file:\/\/)/;

const ARCHIVED_PATH_LABEL = '[attachment]';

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
    const portable = {
      ...record,
      blocks: record.blocks.map(portableArchivedBlock),
    };
    Reflect.deleteProperty(portable, 'scopedCaller');
    Reflect.deleteProperty(portable, 'writtenByPerson');
    Reflect.deleteProperty(portable, 'voiceHandoff');
    Reflect.deleteProperty(portable, 'continuesAutomated');
    return portable;
  });
}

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
    if (Object.keys(mapped).length !== entries.length)
      throw new Error('Ambiguous archived id.');
    return mapped;
  };
  return map(value);
}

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

function portableArchivedTranscriptWindow(
  value: unknown,
  hiddenIds: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const source = plainRecord(value);
  if (!source) return undefined;
  const window = pickFields(source, ARCHIVED_TRANSCRIPT_WINDOW_FIELDS);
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

export function portableDaemonArchivedTab(
  tab: object,
): CoreChatArchivedTab | undefined {
  const source: unknown = JSON.parse(JSON.stringify(tab));
  const stored = plainRecord(source) ?? {};
  const portable = pickFields(stored, CORE_CHAT_ARCHIVED_TAB_FIELDS);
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
  const forkedFrom = plainRecord(portable.forkedFrom);
  if (forkedFrom) {
    delete forkedFrom.handoffSummary;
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
