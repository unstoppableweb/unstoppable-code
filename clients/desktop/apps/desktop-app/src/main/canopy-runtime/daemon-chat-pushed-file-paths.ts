import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { withinDeadline } from './daemon-chat-stored-attachments';
import { windowSpelledPath } from './data-root-spelling';

const DATA_ROOTS_DEADLINE_MS = 2_000;

export interface DataRootSpellings {
  readonly canonical: string;
  readonly display: string;
}

const loggedFailures = new Set<string>();

function failureKind(error: unknown): string {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  )
    return error.payload.kind;
  if (!(error instanceof Error)) return typeof error;
  return 'code' in error && typeof error.code === 'string'
    ? error.code
    : error.name;
}

export async function readDataRoots(
  readRoots: () => Promise<DataRootSpellings>,
  deadlineMs = DATA_ROOTS_DEADLINE_MS,
): Promise<DataRootSpellings | null> {
  try {
    const roots = await withinDeadline(readRoots, deadlineMs);
    loggedFailures.clear();
    return roots;
  } catch (error) {
    const kind = failureKind(error);
    if (!loggedFailures.has(kind)) {
      loggedFailures.add(kind);
      logMainProcessWarn(
        '[chat-files] File tabs may not open: the data folder lookup failed',
        { error: kind },
      );
    }
    return null;
  }
}

export function withPushedFilePaths(
  event: ChatStateChangedEvent,
  readRoots: () => Promise<DataRootSpellings>,
  deadlineMs = DATA_ROOTS_DEADLINE_MS,
): Promise<ChatStateChangedEvent> | undefined {
  const showsFile = event.changes.some(
    (change) =>
      (change.type === 'tab.upserted' && change.tab.filePath) ||
      (change.type === 'tab.metadata_patched' && change.patch.filePath),
  );
  if (!showsFile) return undefined;
  return readDataRoots(readRoots, deadlineMs).then((roots) => {
    if (!roots) return event;
    const { canonical, display } = roots;
    const spelled = <Fields extends { filePath?: string | null }>(
      fields: Fields,
    ): Fields =>
      fields.filePath
        ? {
            ...fields,
            filePath: windowSpelledPath(fields.filePath, canonical, display),
          }
        : fields;
    return {
      ...event,
      changes: event.changes.map((change) => {
        if (change.type === 'tab.upserted')
          return { ...change, tab: spelled(change.tab) };
        if (change.type === 'tab.metadata_patched')
          return { ...change, patch: spelled(change.patch) };
        return change;
      }),
    };
  });
}
