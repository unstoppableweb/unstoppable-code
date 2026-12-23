import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import { w5IndexImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * CAN-9909 8a-H SC-5a: the daemon's read-only view of Electron main's code
 * review registry (lib/code-review-registry.ts, its only writer), for the
 * served-scope gate. The daemon serves a review scope only in the app-managed
 * root (`app-workspaces/code-review-chat`) and only for a key with its own
 * row. Any other answer refuses, so main stays the scope's one owner. As
 * memory/policy.ts does, the root follows `workspaces/index.json`; an index
 * that cannot establish the id's absence refuses, as main's reconciliation
 * does (`indexedSentinel`). A reconciliation main has not finished (a failed
 * qualification) refuses nothing (q-34): Code Review keeps using its routed
 * root, so the daemon warns once and reads the same registry there.
 */
export type DaemonCodeReviewScope =
  | {
      readonly served: true;
      readonly projectId: string;
      readonly worktreeId: string;
      /** Neither retiring nor detached: main still resolves it, and storage may be created. */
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

/** main's row shape (code-review-registry.ts `isCodeReviewTargetRef`). */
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

/** Whether main's namespace reconciliation still has work (code-review-namespace-reconciliation.ts). */
function reconciliationPending(dataRoot: string): boolean {
  return [
    join(dataRoot, 'code-review-chats'),
    join(dataRoot, '.code-review-namespace-custody', 'pending'),
  ].some((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

const warnedUnqualifiedRoots = new Set<string>();

/** One content-free warning per data root while main's reconciliation is unfinished. */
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
  // q-34: a failed qualification warns and continues on the routed root.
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
  // main refuses the whole file when any row is invalid (`parseRegistry`).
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
