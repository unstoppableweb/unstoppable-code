import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeMemoryDocumentContent } from '@canopy/memory-consolidation/document-merge';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  MEMORY_INDEX_PATH,
  MEMORY_SYNC_LIMITS,
  isMemoryDocumentPath,
  memoryDocumentContentRefusal,
  memoryDocumentIdentity,
  memorySyncJsonBytes,
  type MemoryDocumentChange,
} from '@canopy/protocol/memory-sync';
import { withMemoryWriteLock } from '../edit-coordination';
import {
  isMemoryMarkdownFileName,
  isNodeError,
  readMemoryFile,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import { readMemorySyncState, sha256Hex } from './replica-files';

export type MemoryReplicaEditRefusal =
  | 'name'
  | 'too_large'
  | 'not_text'
  | 'secret'
  | 'topic_limit';

export interface MemoryReplicaEdits {
  changes: MemoryDocumentChange[];
  refused: Array<{ path: string; reason: MemoryReplicaEditRefusal }>;
  deferred: number;
}

export interface MemoryCommitBudget {
  maxChanges: number;
  maxBytes: number;
  maxTopics: number;
}

const COMMIT_BUDGET: MemoryCommitBudget = {
  maxChanges: MEMORY_SYNC_LIMITS.commitChangesMax,
  maxBytes: MEMORY_SYNC_LIMITS.commitRequestMaxBytes,
  maxTopics: MEMORY_SYNC_LIMITS.topicDocumentsPerScopeMax,
};

const COMMIT_ENVELOPE_BYTES = 1024;

export interface MemoryCommitCandidate {
  change: MemoryDocumentChange;
  topics: -1 | 0 | 1;
}

export function fitMemoryCommit(
  candidates: readonly MemoryCommitCandidate[],
  baseTopics: number,
  budget: MemoryCommitBudget = COMMIT_BUDGET,
): MemoryReplicaEdits {
  const fitted: MemoryReplicaEdits = { changes: [], refused: [], deferred: 0 };
  let bytes = COMMIT_ENVELOPE_BYTES;
  let topics = baseTopics;
  for (const { change, topics: added } of candidates) {
    const size = memorySyncJsonBytes(change) + 1;
    if (COMMIT_ENVELOPE_BYTES + size > budget.maxBytes) {
      fitted.refused.push({ path: change.path, reason: 'too_large' });
    } else if (added > 0 && topics + added > budget.maxTopics) {
      fitted.refused.push({ path: change.path, reason: 'topic_limit' });
    } else if (
      fitted.changes.length >= budget.maxChanges ||
      bytes + size > budget.maxBytes
    ) {
      fitted.deferred += 1;
    } else {
      fitted.changes.push(change);
      bytes += size;
      topics += added;
    }
  }
  return fitted;
}

async function liveDocumentPaths(scopeDir: string): Promise<string[]> {
  const paths =
    (await readMemoryFile(join(scopeDir, MEMORY_INDEX_PATH), scopeDir)) === null
      ? []
      : [MEMORY_INDEX_PATH];
  try {
    await assertMemoryAccessContained(scopeDir, join(scopeDir, 'topics'));
    for (const entry of await readdir(join(scopeDir, 'topics'), {
      withFileTypes: true,
    })) {
      if (entry.isFile() && isMemoryMarkdownFileName(entry.name)) {
        paths.push(`topics/${entry.name}`);
      }
    }
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) throw error;
  }
  return paths;
}

const INDEX_IDENTITY = memoryDocumentIdentity(MEMORY_INDEX_PATH);

async function readNormalized(
  scopeDir: string,
  path: string,
): Promise<{ text: string | null } | null> {
  const file = await readMemoryFile(join(scopeDir, path), scopeDir);
  if (file === null) return null;
  return {
    text: file.text === null ? null : normalizeMemoryDocumentContent(file.text),
  };
}

function documentRefusal(content: string): MemoryReplicaEditRefusal | null {
  const outside = memoryDocumentContentRefusal(content);
  if (outside !== null) return outside;
  return redactMemoryContent(content) === content ? null : 'secret';
}

export function collectReplicaEdits(
  scopeDir: string,
): Promise<MemoryReplicaEdits> {
  return withMemoryWriteLock(scopeDir, async () => {
    const refused: MemoryReplicaEdits['refused'] = [];
    const state = await readMemorySyncState(scopeDir);
    if (state === undefined || state === null) {
      return { changes: [], refused, deferred: 0 };
    }
    const base = new Map<string, { path: string; hashes: Set<string> }>();
    for (const [path, document] of Object.entries(state.baseDocuments)) {
      const identity = memoryDocumentIdentity(path);
      const known = base.get(identity) ?? { path, hashes: new Set() };
      known.hashes.add(document.contentHash);
      base.set(identity, known);
    }
    const deletes: MemoryCommitCandidate[] = [];
    const edits: MemoryCommitCandidate[] = [];
    const created: MemoryCommitCandidate[] = [];
    let respellings = 0;
    const seen = new Set<string>();
    const changed = new Set<string>();
    for (const path of (await liveDocumentPaths(scopeDir)).sort()) {
      const identity = memoryDocumentIdentity(path);
      seen.add(identity);
      if (!isMemoryDocumentPath(path)) {
        refused.push({ path, reason: 'name' });
        continue;
      }
      const read = await readNormalized(scopeDir, path);
      if (read === null) continue;
      const { text: content } = read;
      if (content === null) {
        refused.push({ path, reason: 'not_text' });
        continue;
      }
      const contentHash = sha256Hex(content);
      if (base.get(identity)?.hashes.has(contentHash)) continue;
      if (changed.has(identity)) {
        respellings += 1;
        continue;
      }
      const reason = documentRefusal(content);
      if (reason !== null) {
        refused.push({ path, reason });
        continue;
      }
      const change: MemoryDocumentChange = {
        op: 'put',
        path,
        content,
        contentHash,
      };
      if (base.has(identity) || identity === INDEX_IDENTITY) {
        edits.push({ change, topics: 0 });
      } else {
        created.push({ change, topics: 1 });
      }
      changed.add(identity);
    }
    for (const [identity, document] of base) {
      if (!seen.has(identity)) {
        deletes.push({
          change: { op: 'delete', path: document.path },
          topics: identity === INDEX_IDENTITY ? 0 : -1,
        });
      }
    }
    const baseTopics = [...base.keys()].filter(
      (identity) => identity !== INDEX_IDENTITY,
    ).length;
    const fitted = fitMemoryCommit(
      [...deletes, ...edits, ...created],
      baseTopics,
    );
    return {
      changes: fitted.changes,
      refused: [...refused, ...fitted.refused],
      deferred: fitted.deferred + respellings,
    };
  });
}
