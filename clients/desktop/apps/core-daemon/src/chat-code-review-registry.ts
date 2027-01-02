import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import { w5IndexImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

export type DaemonCodeReviewScope =
  | {
      readonly served: true;
      readonly projectId: string;
      readonly worktreeId: string;
      readonly live: boolean;
    }
  | {
      readonly served: false;
      readonly reason: 'indexed' | 'unqualified' | 'unregistered';
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function isRow(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const incarnation = own(value, 'incarnation');
  const state = own(value, 'state');
  const detached = own(value, 'detached');
  return (
    typeof own(value, 'projectId') === 'string' &&
    typeof own(value, 'worktreeId') === 'string' &&
    (incarnation === undefined ||
      (typeof incarnation === 'string' && incarnation.length > 0)) &&
    (state === undefined || state === 'active' || state === 'retiring') &&
    (detached === undefined || detached === true)
  );
}

function reconciliationPending(dataRoot: string): boolean {
  return [
    join(dataRoot, 'code-review-chats'),
    join(dataRoot, '.code-review-namespace-custody', 'pending'),
  ].some((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

const warnedUnqualifiedRoots = new Set<string>();

function warnUnqualifiedOnce(dataRoot: string): void {
  if (warnedUnqualifiedRoots.has(dataRoot)) return;
  warnedUnqualifiedRoots.add(dataRoot);
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message: 'Code Review chats are served on their routed root while namespace qualification is unfinished.' })}\n`,
  );
}

export function readDaemonCodeReviewScope(
  dataRoot: string,
  scopeKey: string,
  readSync: (filePath: string) => W5FileRead,
): DaemonCodeReviewScope {
  const index = readWorkspaceIndex(
    readSync(w5IndexImagePath(join(dataRoot, 'workspaces'))),
    () => undefined,
  );
  if (
    (index.authority !== 'absent' && index.authority !== 'ok') ||
    index.rawEntriesById.has(CODE_REVIEW_CHAT_PROJECT_ID)
  )
    return { served: false, reason: 'indexed' };
  let pending: boolean;
  try {
    pending = reconciliationPending(dataRoot);
  } catch {
    pending = true;
  }
  if (pending) warnUnqualifiedOnce(dataRoot);
  const read = readSync(
    join(
      dataRoot,
      'app-workspaces',
      CODE_REVIEW_CHAT_PROJECT_ID,
      'chats',
      'registry.json',
    ),
  );
  if (read.state === 'absent') return { served: false, reason: 'unregistered' };
  if (read.state !== 'present') return { served: false, reason: 'unqualified' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.raw);
  } catch {
    return { served: false, reason: 'unqualified' };
  }
  const targets = isRecord(parsed) ? own(parsed, 'targets') : undefined;
  if (
    !isRecord(parsed) ||
    own(parsed, 'version') !== 1 ||
    !isRecord(targets) ||
    !Object.values(targets).every(isRow)
  )
    return { served: false, reason: 'unqualified' };
  const row = own(targets, scopeKey);
  if (!isRow(row)) return { served: false, reason: 'unregistered' };
  return {
    served: true,
    projectId: row.projectId as string,
    worktreeId: row.worktreeId as string,
    live: row.state !== 'retiring' && row.detached !== true,
  };
}
