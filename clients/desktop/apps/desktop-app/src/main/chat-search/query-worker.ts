import { DatabaseSync } from 'node:sqlite';
import {
  connectExecutionHostChannel,
  type ConnectedExecutionHostChannel,
} from '@canopy/core-platform/execution-host/channel';
import type { ChatSearchQueryRequest } from '@canopy/desktop-shared/types';
import { queryChatSearchDatabase, type AgentChatSearchFilter } from './query';

const BUSY_TIMEOUT_MS = 5000;

export interface ChatSearchQueryWorkerRequest {
  dbPath: string;
  request: ChatSearchQueryRequest;
  now?: number;
  offset?: number;
  agent?: AgentChatSearchFilter;
}

export type ChatSearchQueryWorkerResponse =
  | { ok: true; results: ReturnType<typeof queryChatSearchDatabase> }
  | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isWorkerRequest(
  value: unknown,
): value is ChatSearchQueryWorkerRequest {
  return (
    isRecord(value) &&
    typeof value.dbPath === 'string' &&
    isRecord(value.request) &&
    typeof value.request.query === 'string' &&
    (value.request.limit === undefined ||
      typeof value.request.limit === 'number') &&
    (value.request.projectId === undefined ||
      typeof value.request.projectId === 'string') &&
    (value.now === undefined || typeof value.now === 'number') &&
    (value.offset === undefined || typeof value.offset === 'number') &&
    (value.agent === undefined ||
      (isRecord(value.agent) &&
        typeof value.agent.projectId === 'string' &&
        typeof value.agent.excludeChatId === 'string' &&
        (value.agent.documentId === undefined ||
          typeof value.agent.documentId === 'string') &&
        (value.agent.excerpt === undefined ||
          typeof value.agent.excerpt === 'boolean') &&
        (value.agent.committedOnly === undefined ||
          typeof value.agent.committedOnly === 'boolean')))
  );
}

/**
 * Opens the index read-only. The main process owns the file and is the only
 * writer, so this worker must never run schema initialization or the
 * delete-and-rebuild recovery in `openChatSearchDatabase()` — a transient lock
 * against the main process's live connection would otherwise destroy the user's
 * index and return a valid-but-empty in-memory database, silently reporting no
 * results. Every failure here becomes an explicit rejection that
 * `queryResponsive()` converts to a bounded empty response without projecting
 * the oversized page on Electron main.
 */
export function executeChatSearchQuery(
  request: ChatSearchQueryWorkerRequest,
): ChatSearchQueryWorkerResponse {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(request.dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    return {
      ok: true,
      results: queryChatSearchDatabase(
        db,
        request.request,
        request.now,
        request.offset,
        request.agent,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    db?.close();
  }
}

function respondOnce(
  channel: ConnectedExecutionHostChannel,
  payload: unknown,
): void {
  const response = isWorkerRequest(payload)
    ? executeChatSearchQuery(payload)
    : { ok: false as const, message: 'Malformed chat-search query request.' };
  try {
    channel.postMessage(response);
  } finally {
    channel.exit(0);
  }
}

const workerChannel = connectExecutionHostChannel();
if (workerChannel) {
  workerChannel.once('message', (event: unknown): void => {
    respondOnce(
      workerChannel,
      isRecord(event) && 'data' in event ? event.data : undefined,
    );
  });
}
