import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { normalizeMemoryDocumentContent } from '@canopy/memory-consolidation/document-merge';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  MEMORY_SYNC_LIMITS,
  MemoryNoteSchema,
  encodeMemoryUlid,
  portableFileNameIdentity,
  type MemoryDeviceRef,
  type MemoryNote,
  type MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import {
  ensureOwnerOnlyMemoryDir,
  readMemoryFile,
  writeNewMemoryFile,
} from '@canopy/memory-store/memory-files';
import { freeNoteFileKey, readReplicaInboxNotes } from './first-enable';
import { splitWithinBudget } from './note-split';
import { renderPulledNote } from './note-records';
import { queueMemoryNoteOp, readQueuedMemoryNoteOps } from './outbox';
import {
  readMemorySyncState,
  writeMemorySyncState,
  type MemoryReplicaBinding,
} from './replica-files';

type ConflictEntry = MemorySyncStateFile['conflicts'][number];

export const CONFLICT_NOTE_BODY_MAX_BYTES = Math.min(
  MEMORY_SYNC_LIMITS.noteBodyMaxBytes,
  48 * 1024,
);
const CONFLICT_HUNK_OVER_BYTES = MEMORY_SYNC_LIMITS.noteBodyMaxBytes;
const CONTEXT_LINES = 3;
const MAX_CONFLICT_NOTES = 64;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function conflictEditHunk(current: string, ours: string): string {
  const before = current.split('\n');
  const after = ours.split('\n');
  let head = 0;
  while (
    head < before.length &&
    head < after.length &&
    before[head] === after[head]
  ) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const from = Math.max(0, head - CONTEXT_LINES);
  const removed = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);
  const leading = before.slice(from, head);
  const trailing = before.slice(
    before.length - tail,
    Math.min(before.length, before.length - tail + CONTEXT_LINES),
  );
  const oldCount = leading.length + removed.length + trailing.length;
  const newCount = leading.length + added.length + trailing.length;
  return [
    `@@ -${from + 1},${oldCount} +${from + 1},${newCount} @@`,
    ...leading.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...trailing.map((line) => ` ${line}`),
  ].join('\n');
}

const RESEAL_MARGIN_BYTES = 256;

export type MemoryConflictSide =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'not_text' };

export function conflictNoteBodies(input: {
  path: string;
  deviceLabel: string;
  ours: MemoryConflictSide;
  current: MemoryConflictSide;
}): string[] {
  const { path, deviceLabel } = input;
  if (input.ours.kind === 'deleted') {
    return [
      redactMemoryContent(
        `Deletion of ${path} made on ${deviceLabel} that conflicted with a newer version. The newer version was kept; remove the topic if it is no longer needed.`,
      ),
    ];
  }
  if (input.ours.kind === 'not_text') {
    return [
      redactMemoryContent(
        `Edit to ${path} made on ${deviceLabel} that conflicted with a newer version. The newer version was kept. The edit is not plain text, so it stays on ${deviceLabel} only; save it as UTF-8 text to sync it.`,
      ),
    ];
  }
  const ours = redactMemoryContent(
    normalizeMemoryDocumentContent(input.ours.text),
  );
  const current =
    input.current.kind === 'text'
      ? redactMemoryContent(normalizeMemoryDocumentContent(input.current.text))
      : null;
  const lead = redactMemoryContent(
    input.current.kind === 'deleted'
      ? `Edit to ${path} made on ${deviceLabel} after another computer deleted it. The deletion was kept.`
      : `Edit to ${path} made on ${deviceLabel} that conflicted with a newer version.`,
  );
  const whole = `${lead}\n\n${ours}`;
  if (utf8Bytes(whole) <= CONFLICT_NOTE_BODY_MAX_BYTES) {
    return [redactMemoryContent(whole)];
  }
  const detail =
    current === null || utf8Bytes(ours) <= CONFLICT_HUNK_OVER_BYTES
      ? { lead, text: ours }
      : {
          lead: `${lead} It is too large for one note, so these are the lines where it differs from the version in use.`,
          text: conflictEditHunk(current, ours),
        };
  const single = `${detail.lead}\n\n${detail.text}`;
  if (utf8Bytes(single) <= CONFLICT_NOTE_BODY_MAX_BYTES) {
    return [redactMemoryContent(single)];
  }
  const label = (index: number, count: number): string =>
    `${detail.lead} Part ${index} of ${count}.\n\n`;
  const room =
    CONFLICT_NOTE_BODY_MAX_BYTES -
    utf8Bytes(label(MAX_CONFLICT_NOTES, 99)) -
    RESEAL_MARGIN_BYTES;
  const pieces = splitWithinBudget(detail.text, room).slice(
    0,
    MAX_CONFLICT_NOTES,
  );
  return pieces.map((piece, index) =>
    redactMemoryContent(`${label(index + 1, pieces.length)}${piece}`),
  );
}

export function conflictNoteId(entry: ConflictEntry, index: number): string {
  const seed = createHash('sha256')
    .update(`${entry.path}\0${entry.oursFile}\0${index}`, 'utf8')
    .digest()
    .subarray(0, 10);
  return encodeMemoryUlid(Math.max(0, Date.parse(entry.detectedAt)), seed);
}

export async function readMemoryConflictSide(
  path: string,
  scopeDir: string,
): Promise<MemoryConflictSide> {
  const content = await readMemoryFile(path, scopeDir);
  if (content === null) return { kind: 'deleted' };
  if (content.text === null) return { kind: 'not_text' };
  return { kind: 'text', text: content.text };
}

function noteFileKey(
  entry: ConflictEntry,
  index: number,
  count: number,
): string {
  const stamp = entry.detectedAt.slice(0, 19).replace(/:/g, '-');
  const stem = entry.path
    .replace(/^topics\//, '')
    .replace(/\.md$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const part = count > 1 ? `-part-${index + 1}` : '';
  return `inbox/${stamp}-merged-${stem || 'memory'}${part}.md`;
}

export async function queueConflictNotes(
  scopeDir: string,
  binding: MemoryReplicaBinding,
  device: MemoryDeviceRef,
  now: Date,
): Promise<number> {
  const state = await readMemorySyncState(scopeDir);
  if (
    state === undefined ||
    state === null ||
    state.binding.scopeId !== binding.scopeId ||
    !state.conflicts.some((entry) => entry.autoNotesQueued !== true)
  ) {
    return 0;
  }
  let queued = 0;
  for (let index = 0; index < state.conflicts.length; index += 1) {
    const entry = state.conflicts[index];
    if (entry === undefined || entry.autoNotesQueued === true) continue;
    const ours: MemoryConflictSide =
      entry.oursDeleted === true
        ? { kind: 'deleted' }
        : await readMemoryConflictSide(
            join(scopeDir, entry.oursFile),
            scopeDir,
          );
    if (entry.oursDeleted !== true && ours.kind === 'deleted') continue;
    const bodies = conflictNoteBodies({
      path: entry.path,
      deviceLabel: device.label,
      ours,
      current: await readMemoryConflictSide(
        join(scopeDir, entry.path),
        scopeDir,
      ),
    });
    const ids = bodies.map(
      (_body, part) => entry.autoNoteIds?.[part] ?? conflictNoteId(entry, part),
    );
    const recorded = { ...entry, autoNoteIds: ids };
    state.conflicts[index] = recorded;
    await writeMemorySyncState(scopeDir, state);
    const outbox = new Set(
      (await readQueuedMemoryNoteOps(scopeDir, binding)).map(({ op }) =>
        op.op === 'tombstone' ? op.noteId : op.note.noteId,
      ),
    );
    const disk = await readReplicaInboxNotes(scopeDir);
    const settled = new Set([
      ...outbox,
      ...disk.noteIds,
      ...state.localOnlyNoteIds,
    ]);
    for (const [part, body] of bodies.entries()) {
      const noteId = ids[part];
      if (noteId === undefined || settled.has(noteId)) continue;
      const fileKey = freeNoteFileKey(
        noteFileKey(entry, part, bodies.length),
        noteId,
        disk.names,
      );
      const parsed = MemoryNoteSchema.safeParse({
        noteId,
        kind: 'inbox',
        fileKey,
        body,
        contentHash: sha256(body),
        createdAt: entry.detectedAt,
        modifiedAt: entry.detectedAt,
        device,
        source: null,
        origin: { projectId: null, organizationId: null },
      });
      if (!parsed.success) continue;
      const note: MemoryNote = parsed.data;
      await queueMemoryNoteOp(
        scopeDir,
        binding,
        { op: 'put', note },
        now,
        null,
      );
      await ensureOwnerOnlyMemoryDir(scopeDir, join(scopeDir, 'inbox'));
      await writeNewMemoryFile(
        scopeDir,
        join(scopeDir, fileKey),
        renderPulledNote(note),
      );
      disk.names.add(portableFileNameIdentity(fileKey));
      settled.add(noteId);
      queued += 1;
    }
    state.conflicts[index] = { ...recorded, autoNotesQueued: true };
    await writeMemorySyncState(scopeDir, state);
  }
  return queued;
}
