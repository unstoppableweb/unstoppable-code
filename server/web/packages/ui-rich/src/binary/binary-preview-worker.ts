import {
  BinaryPreviewRefusal,
  type BinaryPreviewDefect,
  type BinaryPreviewRequest,
  type BinaryPreviewResponse,
  type BinaryPreviewResult,
} from './binary-preview-protocol';
import type { OpenedArchive } from './archive-reader';
import type { SqliteDatabase } from './sqlite-reader';

export interface BinaryPreviewWorkerScope {
  onmessage: ((event: MessageEvent<BinaryPreviewRequest>) => void) | null;
  postMessage(message: BinaryPreviewResponse): void;
}

function defectOf(error: unknown): BinaryPreviewDefect {
  if (!(error instanceof Error)) return {};
  try {
    const name: unknown = Reflect.get(error, 'name');
    const code: unknown = Reflect.get(error, 'code');
    return {
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof code === 'string' ? { code } : {}),
    };
  } catch {
    return {};
  }
}

export function installBinaryPreviewWorker(
  scope: BinaryPreviewWorkerScope,
): void {
  let database: SqliteDatabase | null = null;
  let archive: OpenedArchive | null = null;
  const handle = async (
    request: BinaryPreviewRequest,
  ): Promise<BinaryPreviewResult> => {
    if (request.type === 'open') {
      database?.close();
      database = null;
      archive = null;
      if (request.kind === 'archive') {
        const { openArchive } = await import('./archive-reader');
        const opened = await openArchive(request.bytes, request.name);
        archive = opened;
        return {
          kind: 'archive',
          format: opened.format,
          entries: opened.entries,
        };
      }
      const { openSqliteDatabase } = await import('./sqlite-reader');
      const opened = await openSqliteDatabase(request.bytes);
      database = opened;
      return {
        kind: 'sqlite',
        tables: opened.tables,
        tableCount: opened.tableCount,
      };
    }
    if (request.type === 'entry') {
      if (archive === null) throw new BinaryPreviewRefusal('unavailable');
      const entry = archive.entries[request.index];
      if (entry === undefined) throw new BinaryPreviewRefusal('unavailable');
      const bytes = await archive.readEntry(request.index);
      const { archiveEntryPreview } = await import('./archive-entry-preview');
      return {
        kind: 'entry',
        index: request.index,
        preview: archiveEntryPreview(entry.path, bytes),
      };
    }
    if (database === null) throw new BinaryPreviewRefusal('unavailable');
    return database.readRows(request.table, request.page);
  };
  const respond = async (request: BinaryPreviewRequest): Promise<void> => {
    try {
      const result = await handle(request);
      scope.postMessage({ id: request.id, ok: true, result });
    } catch (error) {
      scope.postMessage({
        id: request.id,
        ok: false,
        refusal: error instanceof BinaryPreviewRefusal ? error.code : null,
        defect: error instanceof BinaryPreviewRefusal ? {} : defectOf(error),
      });
    }
  };
  let queue: Promise<void> = Promise.resolve();
  scope.onmessage = (event: MessageEvent<BinaryPreviewRequest>): void => {
    const request = event.data;
    queue = queue.then(() => respond(request));
  };
}
