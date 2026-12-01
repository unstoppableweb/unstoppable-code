import 'server-only';
import { createHash } from 'node:crypto';
import type { MemoryEntryAppendParams } from '@canopy/protocol/canopy-core';
import {
  MemoryNoteSchema,
  encodeMemoryUlid,
} from '@canopy/protocol/memory-sync';
import { normalizeMemoryText } from '@canopy/memory-consolidation/text';
import { CORE_MEMORY_INSTRUCTION_DEFINITIONS as I } from '@canopy/protocol/canopy-core';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { Prisma } from '../../../generated/client';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withIdempotency } from '@/lib/web-core/idempotency';
import { refuse } from '@/lib/web-core/operations';
import { authorizedCloudWriteScope } from './cloud-write-admission';
import { cloudMemoryKind } from './cloud-memory-kind';
import { sha256Hex } from './crypto';
import { pushMemoryNotes } from './note-push-service';
import {
  loadMemoryScope,
  lockedMemoryScopeWriteRefusal,
} from './scope-service';
import { webMemoryDevice } from './web-device';
import { isMemoryOriginBlocked } from './settings-service';
import { consumeMemorySyncRateWindow } from './rate-window';

const APPEND = I['core.memory.entry.append'];
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

async function requireRateWindow(
  input: Parameters<typeof consumeMemorySyncRateWindow>[0],
): Promise<void> {
  const rate = await consumeMemorySyncRateWindow(input);
  if (rate.limited)
    throw refuse(
      'resource_exhausted',
      'Memory is being saved too often. Try again later.',
      {
        retry: { kind: 'same_idempotency_key', delayMs: rate.retryAfterMs },
      },
    );
}

/** Stable across a lost receipt/response. The note store also detects divergent bodies. */
function noteIdentity(
  session: WebCoreSession,
  params: MemoryEntryAppendParams,
): string {
  const bytes = createHash('sha256')
    .update(
      JSON.stringify([
        'cloud-memory-save-v1',
        session.principalId,
        params.scope.chatId,
        params._meta.idempotencyKey,
      ]),
    )
    .digest();
  return encodeMemoryUlid(bytes.readUIntBE(0, 6), bytes.subarray(6, 16));
}

export async function saveCloudMemory(
  session: WebCoreSession,
  params: MemoryEntryAppendParams,
): Promise<{ memory: MemoryEntryAppendParams['memory']; fileKey: string }> {
  const memory = cloudMemoryKind(params.memory);
  // Always authorize before replaying a receipt, including after consent withdrawal.
  const { admission, target } = await authorizedCloudWriteScope(
    session,
    params.scope,
    memory,
  );
  if (session.auth.kind !== 'agent-chat')
    throw refuse(
      'permission_denied',
      'Memory requires the calling cloud chat.',
    );
  const chat = await getOwnedChat(session.user.id, session.auth.chatId);
  if (
    chat === null ||
    chat.workspaceId !== params.scope.workspaceId ||
    (chat.taskId ?? chat.chatId) !== params.scope.worktreeId ||
    (chat.workspaceOwnerOrganization?.id ?? null) !== admission.organizationId
  )
    throw refuse(
      'permission_denied',
      'Memory requires the calling cloud scope.',
    );
  const noteId = noteIdentity(session, params);
  const body = normalizeMemoryText(params.content).trim();
  if (!body) throw refuse('invalid_argument', 'Memory must contain a fact.');
  const device = webMemoryDevice(session.user.externalId);
  const now = new Date();
  const note = MemoryNoteSchema.parse({
    noteId,
    kind: 'inbox',
    fileKey: `inbox/cloud-${noteId}.md`,
    body,
    contentHash: sha256Hex(body),
    createdAt: now.toISOString(),
    modifiedAt: now.toISOString(),
    device: { deviceId: device.deviceId, label: device.label },
    // The wire source is retained for desktop compatibility, but is never authority here.
    source: {
      provider: 'cloud',
      chatId: chat.chatId,
      sessionId: chat.coreAgentSessionId,
    },
    origin: {
      projectId:
        admission.project.kind === 'tracked'
          ? admission.project.projectId
          : null,
      organizationId: chat.workspaceOwnerOrganization?.externalId ?? null,
    },
  });
  return withIdempotency(
    session,
    { name: 'core.memory.entry.append', result: APPEND.result },
    params._meta.idempotencyKey,
    // Only client intent belongs in the digest: session replacement must replay the original provenance.
    { scope: params.scope, memory, content: params.content },
    async () => {
      await authorizedCloudWriteScope(session, params.scope, memory);
      // The push primitive relies on each host enforcing these shared windows.
      // Charge only a fresh attempt; an existing receipt replays without charge.
      await requireRateWindow({
        userId: session.user.id,
        bucket: 'DEVICE_WRITES',
        subjectId: device.deviceId,
      });
      await requireRateWindow({
        userId: session.user.id,
        bucket: 'SCOPE_NOTE_OPS',
        subjectId: target.externalId,
        cost: 1,
      });
      const response = await pushMemoryNotes({
        userId: session.user.id,
        scope: await loadMemoryScope(session.user.id, target.externalId),
        session: device,
        request: { ops: [{ op: 'put', note }] },
        beforeWrite: async (tx, locked) => {
          // The same lock order as cloud consolidation: scope, then settings.
          // A consent withdrawal cannot commit between this check and the note.
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "memory_sync_settings"
            WHERE "user_id" = ${session.user.id} FOR SHARE
          `);
          const current = await authorizedCloudWriteScope(
            session,
            params.scope,
            memory,
          );
          const consent = await tx.memorySyncSettings.findUnique({
            where: { userId: session.user.id },
            select: { cloudAgentUseAllowed: true },
          });
          if (
            current.target.externalId !== target.externalId ||
            current.admission.organizationId !== admission.organizationId ||
            JSON.stringify(current.admission.project) !==
              JSON.stringify(admission.project) ||
            consent?.cloudAgentUseAllowed !== true ||
            (target.kind === 'USER' &&
              note.origin.organizationId !== null &&
              (await isMemoryOriginBlocked(note.origin.organizationId, tx))) ||
            (await lockedMemoryScopeWriteRefusal(tx, locked))
          )
            throw refuse(
              'failed_precondition',
              'Memory saving is no longer allowed.',
            );
        },
      });
      const result = response.results[0];
      if (result === undefined)
        throw refuse('unavailable', 'Memory could not be saved.');
      if (result.outcome === 'rejected') {
        if (result.code === 'memory_note_divergent')
          throw refuse(
            'conflict',
            'The memory save key was used with other content.',
          );
        if (result.code === 'memory_quota_exceeded')
          throw refuse('resource_exhausted', 'Memory storage is full.');
        throw refuse(
          'failed_precondition',
          'Memory could not be saved under the current content or sync policy.',
        );
      }
      return {
        memory,
        fileKey: result.outcome === 'renamed' ? result.fileKey : note.fileKey,
      };
    },
    undefined,
    RECEIPT_RETENTION_MS,
  );
}
