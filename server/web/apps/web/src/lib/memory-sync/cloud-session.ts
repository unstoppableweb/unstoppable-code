import { createHash } from 'node:crypto';
import {
  LOCAL_MEMORY_MORE_MARKER,
  clipAtBoundaries,
  type BoundaryClip,
} from '@canopy/memory-consolidation/boundary-truncation';
import { fitMemoryIndex } from '@canopy/memory-consolidation/memory-index';
import {
  LOCAL_MEMORY_RECALL_BUDGET,
  renderLocalMemoryRecall,
} from '@canopy/memory-consolidation/recall';
import { normalizeMemoryText } from '@canopy/memory-consolidation/text';
import {
  CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  validateCapabilityBundle,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  MEMORY_INDEX_PATH,
  MemoryCloudSessionPayloadSchema,
  type MemoryCloudSessionFile,
  type MemoryCloudSessionPayload,
} from '@canopy/protocol/memory-sync';
import { digestCapabilityBundle } from '@/lib/capabilities/capability-blob-sync';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type { SessionCapabilityBundle } from '@/lib/agentic-core/types';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  MEMORY_DOCUMENT_VERSION_SELECT,
  memoryDocument,
} from './document-store';
import { MEMORY_NOTE_RECORD_SELECT, memoryNoteRecord } from './note-records';
import { memoryScopeCursor } from './scope-store';
import { resolveCloudMemoryGate } from './cloud-memory-gate';
import {
  CLOUD_MEMORY_SCOPE_SELECT,
  type CloudMemoryAdmission,
  type CloudMemoryScopeRow,
} from './cloud-memory-policy';

/*
 * The memory a cloud session receives (CAN-5193, contract section 24.1):
 * the `<local_memory>` block the desktop would inject, rendered by the same
 * renderer from the synced user and project scopes, and those scopes'
 * current documents as content-addressed files Agentic Core materializes
 * under `.canopy/memory/` (CAN-5194). The person's choices apply as they do
 * on a device: sync off sends nothing, a device-only scope stays out, and a
 * private-memory project keeps both its own and the user's memory away from
 * its chats. Not wired into chat creation yet: storing the payload in the
 * capability bundle row would keep memory in plaintext (D12), so delivery
 * waits for CAN-5640.
 */

const logger = loggerFor('memory-sync-cloud-session');

const UPLOAD_CONCURRENCY = 4;

interface ScopeMemory {
  readonly scope: MemoryCloudSessionPayload['scopes'][number];
  readonly documents: readonly { path: string; content: string }[];
  readonly index: BoundaryClip;
  readonly recentNotes: readonly string[];
}

export interface MemoryCloudSession {
  readonly payload: MemoryCloudSessionPayload;
  /** Each file's bytes by SHA-256, uploaded to Core before the bundle. */
  readonly contents: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
}

const EMPTY_INDEX: BoundaryClip = { text: '', truncated: false };

/** A note's text without a leading front matter block, as the desktop reads it. */
function noteText(body: string): string {
  const lines = normalizeMemoryText(body).split('\n');
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return (end >= 0 ? lines.slice(end + 1) : lines).join('\n').trim();
}

async function readScopeMemory(
  row: CloudMemoryScopeRow,
  env: EncryptionEnv | undefined,
): Promise<ScopeMemory> {
  return prisma.$transaction(
    async (tx) => {
      const head = await tx.memoryScope.findUniqueOrThrow({
        where: { id: row.id },
        select: CLOUD_MEMORY_SCOPE_SELECT,
      });
      const [versions, notes] = await Promise.all([
        tx.memoryDocumentVersion.findMany({
          where: { memoryScopeId: head.id, revisionRemoved: null },
          orderBy: { pathIdentity: 'asc' },
          select: MEMORY_DOCUMENT_VERSION_SELECT,
        }),
        tx.memoryNote.findMany({
          where: { memoryScopeId: head.id, state: 'PENDING', kind: 'INBOX' },
          orderBy: [{ noteModifiedAt: 'desc' }, { id: 'desc' }],
          take: LOCAL_MEMORY_RECALL_BUDGET.recentNotesPerScope,
          select: MEMORY_NOTE_RECORD_SELECT,
        }),
      ]);
      const documents = versions.map((version) => {
        const document = memoryDocument(head.externalId, version, env);
        return { path: document.path, content: document.content };
      });
      const index = documents.find(
        (document) => document.path === MEMORY_INDEX_PATH,
      );
      const indexText =
        index === undefined ? '' : normalizeMemoryText(index.content);
      const recentNotes = notes.flatMap((row) => {
        const text = noteText(memoryNoteRecord(head.externalId, row, env).body);
        if (!text) return [];
        const clipped = clipAtBoundaries(
          text,
          { maxChars: LOCAL_MEMORY_RECALL_BUDGET.recentNoteChars },
          { marker: LOCAL_MEMORY_MORE_MARKER, sentences: true },
        ).text;
        return clipped ? [clipped] : [];
      });
      return {
        scope: {
          scopeId: head.externalId,
          kind: head.kind === 'USER' ? 'user' : 'project',
          projectId: head.projectExternalId,
          revision: head.revision,
          cursor: memoryScopeCursor(
            head.externalId,
            head.feedGeneration,
            head.changeSeq,
          ),
        },
        documents,
        index: indexText ? fitMemoryIndex(indexText) : EMPTY_INDEX,
        recentNotes,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

/**
 * The memory payload for an admitted owner turn. Null when nothing may be sent or the
 * scopes hold nothing.
 */
export async function buildMemoryCloudSessionPayload(input: {
  readonly admission: CloudMemoryAdmission;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}): Promise<MemoryCloudSession | null> {
  const decision = await resolveCloudMemoryGate(
    'delivery',
    input.admission,
    input.env,
  );
  if (decision.kind === 'none') return null;
  const rows = decision.scopes;
  if (rows.length === 0) return null;
  const scopes = await Promise.all(
    rows.map((row) => readScopeMemory(row, input.env)),
  );
  const user = scopes.find((scope) => scope.scope.kind === 'user');
  const project = scopes.find((scope) => scope.scope.kind === 'project');
  const rendered = renderLocalMemoryRecall({
    userIndex: user?.index ?? EMPTY_INDEX,
    workspaceIndex: project?.index ?? EMPTY_INDEX,
    recentNotes: [
      ...(user?.recentNotes ?? []),
      ...(project?.recentNotes ?? []),
    ],
  });
  const contents = new Map<string, Uint8Array<ArrayBuffer>>();
  const files: MemoryCloudSessionFile[] = scopes.flatMap((scope) =>
    scope.documents.map((document) => {
      const bytes = new Uint8Array(Buffer.from(document.content, 'utf8'));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      contents.set(sha256, bytes);
      return {
        path: `${scope.scope.kind}/${document.path}`,
        sha256,
        size: bytes.byteLength,
      };
    }),
  );
  if (files.length === 0 && rendered === undefined) return null;
  const payload = MemoryCloudSessionPayloadSchema.safeParse({
    schemaVersion: 1,
    renderedAt: (input.now ?? new Date()).toISOString(),
    renderedBlock: rendered?.block ?? '',
    scopes: scopes.map((scope) => scope.scope),
    files,
  });
  if (!payload.success) {
    logger.warn('memory_sync.cloud_session.payload_refused', {
      files: files.length,
      issueCount: payload.error.issues.length,
    });
    return null;
  }
  return { payload: payload.data, contents };
}

/**
 * The capability bundle with the session's memory attached: every memory
 * file uploaded to the session's context account, the payload at `memory`
 * and its files as the one `.canopy/memory` tree. When an upload fails or
 * the result would not validate, the bundle goes out without memory.
 */
export async function attachMemoryToCapabilityBundle(input: {
  readonly admission: CloudMemoryAdmission;
  readonly accountId: string;
  readonly bundle: SessionCapabilityBundle;
  readonly memory: MemoryCloudSession;
  readonly facade: Pick<CoreFacade, 'uploadCapabilityBlob'>;
}): Promise<SessionCapabilityBundle> {
  const decision = await resolveCloudMemoryGate('delivery', input.admission);
  const cleanBundle = withoutCloudMemory(input.bundle);
  if (decision.kind === 'none' || input.memory.payload.scopes.length === 0)
    return cleanBundle;
  if (
    input.memory.payload.scopes.some(
      (scope) =>
        !decision.scopes.some(
          (allowed) =>
            allowed.externalId === scope.scopeId &&
            allowed.revision === scope.revision &&
            (allowed.kind === 'USER' ? 'user' : 'project') === scope.kind &&
            allowed.projectExternalId === scope.projectId,
        ),
    )
  )
    return cleanBundle;
  const uploads = [...input.memory.contents];
  try {
    for (
      let offset = 0;
      offset < uploads.length;
      offset += UPLOAD_CONCURRENCY
    ) {
      await Promise.all(
        uploads
          .slice(offset, offset + UPLOAD_CONCURRENCY)
          .map(([sha256, bytes]) =>
            input.facade.uploadCapabilityBlob(input.accountId, sha256, bytes),
          ),
      );
    }
  } catch {
    logger.warn('memory_sync.cloud_session.upload_failed', {
      files: uploads.length,
    });
    return cleanBundle;
  }
  const current = await resolveCloudMemoryGate('delivery', input.admission);
  if (
    current.kind !== 'allowed' ||
    current.scopes.length !== decision.scopes.length ||
    current.scopes.some(
      (row, index) =>
        row.externalId !== decision.scopes[index]?.externalId ||
        row.revision !== decision.scopes[index]?.revision ||
        row.changeSeq !== decision.scopes[index]?.changeSeq ||
        row.feedGeneration !== decision.scopes[index]?.feedGeneration,
    )
  )
    return cleanBundle;
  const { files } = input.memory.payload;
  const otherTrees = (input.bundle.payload.fileTrees ?? []).filter(
    (tree) => tree.root !== CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  );
  const fileTrees =
    files.length === 0
      ? otherTrees
      : [
          ...otherTrees,
          {
            root: CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
            entries: files.map((file) => ({ ...file })),
          },
        ];
  const payload: CapabilityBundleV1 = {
    ...input.bundle.payload,
    fileTrees: fileTrees.length === 0 ? undefined : fileTrees,
    memory: {
      ...input.memory.payload,
      scopes: input.memory.payload.scopes.map((scope) => ({ ...scope })),
      files: files.map((file) => ({ ...file })),
    },
  };
  const problems = validateCapabilityBundle(payload);
  if (problems.length > 0) {
    logger.warn('memory_sync.cloud_session.bundle_refused', {
      problemCount: problems.length,
    });
    return cleanBundle;
  }
  return { digest: digestCapabilityBundle(payload), payload };
}

/** Remove only the structured memory projection; provider/HOME cleanup is a separate admission prerequisite. */
function withoutCloudMemory(
  bundle: SessionCapabilityBundle,
): SessionCapabilityBundle {
  const { fileTrees, ...rest } = bundle.payload;
  const trees = fileTrees?.filter(
    (tree) => tree.root !== CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  );
  const payload: CapabilityBundleV1 = {
    ...rest,
    ...(trees?.length ? { fileTrees: trees } : {}),
  };
  delete payload.memory;
  return { digest: digestCapabilityBundle(payload), payload };
}
