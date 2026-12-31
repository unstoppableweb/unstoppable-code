import { IdentifierValidationError } from '../../identifiers';

type WarnFn = (message: string, context?: unknown) => void;

let _getArchivesFilePath:
  | ((projectId: string, worktreeId: string) => string)
  | undefined;
let _warn: WarnFn | undefined;

export function configureArchiveSourceKey(
  getArchivesFilePath: (projectId: string, worktreeId: string) => string,
  warn: WarnFn,
): void {
  _getArchivesFilePath = getArchivesFilePath;
  _warn = warn;
}

/**
 * The archive file key for one chat scope, or `undefined` when a stored scope
 * id fails the id check (CAN-7346). Only that entry is skipped and logged; the
 * index pass and other callers carry on.
 */
export function chatArchiveSourceKey(
  projectId: string,
  worktreeId: string,
): string | undefined {
  // In daemon contexts, call configureArchiveSourceKey once during daemon
  // startup before any index pass. The desktop stub in
  // apps/desktop-app/src/main/chat-search/archive-source-key.ts does this at
  // module-import time.
  if (_getArchivesFilePath === undefined)
    throw new Error('configureArchiveSourceKey not called');
  try {
    return _getArchivesFilePath(projectId, worktreeId);
  } catch (error) {
    if (!(error instanceof IdentifierValidationError)) throw error;
    _warn?.('[chat-search] Skipped a chat scope with an invalid id', {
      reason: 'chat-search-archive-scope-id-invalid',
      projectId,
    });
    return undefined;
  }
}
