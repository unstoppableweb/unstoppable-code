import 'server-only';
import { z } from 'zod';
import {
  parseReleaseNotesEntry,
  parseReleaseVersion,
} from '@canopy/protocol/release-notes';
import type { ReleaseNote, Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';
import { parseReleaseNotesMutation, ReleaseNotesConflict } from './service';

export class ReleaseNotesAdminError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const revision = z.number().int().nonnegative();
const mutation = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('save'),
      expectedRevision: revision,
      version: z.string(),
      sourceSha: z.string(),
      entry: z.unknown(),
    })
    .strict(),
  z
    .object({
      operation: z.enum(['approve', 'hide', 'delete', 'restore']),
      expectedRevision: revision,
    })
    .strict(),
]);
export function parseAdminReleaseMutation(value: unknown) {
  const input = mutation.parse(value);
  if (input.operation !== 'save') return input;
  const validated = parseReleaseNotesMutation({
    operation: 'draft',
    version: input.version,
    sourceSha: input.sourceSha,
    entry: input.entry,
  });
  if (validated.operation !== 'draft') throw new Error('Invalid draft');
  return {
    ...validated,
    operation: 'save' as const,
    expectedRevision: input.expectedRevision,
  };
}
export function requireReleaseVersion(value: string) {
  const parsed = parseReleaseVersion(value);
  if (
    value.length > 64 ||
    !parsed ||
    parsed.rc !== null ||
    parsed.normalized !== value
  )
    throw new ReleaseNotesAdminError(
      400,
      'A canonical stable version is required',
    );
  return parsed;
}
function parseContent(value: string | null) {
  if (value === null) return null;
  const content: unknown = JSON.parse(value);
  return parseReleaseNotesEntry(content);
}
function summary(row: ReleaseNote) {
  return {
    version: row.version,
    revision: row.revision,
    draftSha: row.draftSha,
    approvedSha: row.approvedSha,
    shippedSha: row.shippedSha,
    releasedOn: row.releasedAt?.toISOString().slice(0, 10) ?? null,
    hidden: row.hidden,
    deleted: row.deletedAt !== null,
    published:
      !row.hidden &&
      !row.deletedAt &&
      !!row.approvedContent &&
      !!row.shippedSha &&
      !!row.releasedAt &&
      row.approvedSha === row.shippedSha,
    hasDraft: row.draftContent !== null,
    hasUnapprovedChanges:
      row.draftContent !== row.approvedContent ||
      row.draftSha !== row.approvedSha,
    updatedAt: row.updatedAt.toISOString(),
  };
}
export async function listAdminReleaseNotes(params: URLSearchParams) {
  const query = z
    .object({
      page: z.coerce.number().int().min(0).max(1000).default(0),
      version: z.string().max(64).default(''),
      deleted: z.enum(['true', 'false']).default('false'),
    })
    .strict()
    .parse(Object.fromEntries(params));
  const rows = await prisma.releaseNote.findMany({
    where: {
      ...(query.deleted === 'false' ? { deletedAt: null } : {}),
      ...(query.version ? { version: { startsWith: query.version } } : {}),
    },
    orderBy: [{ major: 'desc' }, { minor: 'desc' }, { patch: 'desc' }],
    skip: query.page * 25,
    take: 26,
  });
  return {
    entries: rows.slice(0, 25).map(summary),
    nextPage: rows.length > 25 ? query.page + 1 : null,
  };
}
export async function readAdminReleaseNotes(
  version: string,
  historyRevision?: string | null,
) {
  requireReleaseVersion(version);
  const row = await prisma.releaseNote.findUnique({ where: { version } });
  if (!row) throw new ReleaseNotesAdminError(404, 'Release notes not found');
  const history = await prisma.releaseNoteRevision.findMany({
    where: { releaseNoteId: row.id },
    orderBy: { revision: 'desc' },
    take: 20,
    select: {
      revision: true,
      operation: true,
      actor: true,
      workflowRun: true,
      createdAt: true,
    },
  });
  let historicalDraft = null;
  if (historyRevision) {
    const wanted = z.coerce.number().int().positive().parse(historyRevision);
    const previous = await prisma.releaseNoteRevision.findUnique({
      where: {
        releaseNoteId_revision: { releaseNoteId: row.id, revision: wanted },
      },
    });
    if (!previous) throw new ReleaseNotesAdminError(404, 'Revision not found');
    const raw: unknown = JSON.parse(previous.snapshot);
    const snapshot = z
      .object({
        draftContent: z.string().nullable().optional(),
        draftSha: z.string().nullable().optional(),
        approvedContent: z.string().nullable(),
        approvedSha: z.string().nullable(),
      })
      .parse(raw);
    historicalDraft = {
      entry: parseContent(snapshot.draftContent ?? snapshot.approvedContent),
      sourceSha: snapshot.draftSha ?? snapshot.approvedSha,
    };
  }
  return {
    ...summary(row),
    draft: parseContent(row.draftContent),
    approved: parseContent(row.approvedContent),
    history,
    historicalDraft,
  };
}

type AdminMutation = ReturnType<typeof parseAdminReleaseMutation>;
function savedDraft(
  row: ReleaseNote | null,
  input: Extract<AdminMutation, { operation: 'save' }>,
): Prisma.ReleaseNoteUpdateInput {
  if (row?.shippedSha && row.shippedSha !== input.sourceSha)
    throw new ReleaseNotesAdminError(
      409,
      'The source commit must match the shipped release',
    );
  return {
    draftContent: JSON.stringify(input.entry),
    draftSha: input.sourceSha,
  };
}
function approvedDraft(row: ReleaseNote | null): Prisma.ReleaseNoteUpdateInput {
  if (!row?.draftContent || !row.draftSha)
    throw new ReleaseNotesAdminError(409, 'Save a draft before approving');
  if (row.shippedSha && row.shippedSha !== row.draftSha)
    throw new ReleaseNotesAdminError(
      409,
      'The draft must match the shipped source commit',
    );
  parseContent(row.draftContent);
  return {
    approvedContent: row.draftContent,
    approvedSha: row.draftSha,
    hidden: false,
  };
}
function adminChanges(
  row: ReleaseNote | null,
  input: AdminMutation,
): Prisma.ReleaseNoteUpdateInput {
  switch (input.operation) {
    case 'save':
      return savedDraft(row, input);
    case 'approve':
      return approvedDraft(row);
    case 'hide':
      return { hidden: true };
    case 'delete':
      return { deletedAt: new Date(), hidden: true };
    case 'restore':
      return { deletedAt: null, hidden: true };
  }
}

export async function mutateAdminReleaseNotes(
  version: string,
  input: ReturnType<typeof parseAdminReleaseMutation>,
  actor: string,
) {
  const parts = requireReleaseVersion(version);
  if (input.operation === 'save' && input.version !== version)
    throw new ReleaseNotesAdminError(400, 'Entry version differs');
  await prisma.$transaction(
    async (tx) => {
      const row = await tx.releaseNote.findUnique({ where: { version } });
      const current = row?.revision ?? 0;
      if (input.expectedRevision !== current)
        throw new ReleaseNotesConflict(
          'Notes changed; reload before saving',
          current,
        );
      if (!row && input.operation !== 'save')
        throw new ReleaseNotesAdminError(404, 'Release notes not found');
      if (row?.deletedAt && input.operation !== 'restore')
        throw new ReleaseNotesAdminError(
          409,
          'Restore deleted notes before editing',
        );
      const data: Prisma.ReleaseNoteUpdateInput = { revision: current + 1 };
      Object.assign(data, adminChanges(row, input));
      const saved = row
        ? await tx.releaseNote.update({ where: { id: row.id }, data })
        : await tx.releaseNote.create({
            data: {
              version,
              major: BigInt(parts.major),
              minor: BigInt(parts.minor),
              patch: BigInt(parts.patch),
              draftContent:
                input.operation === 'save' ? JSON.stringify(input.entry) : null,
              draftSha: input.operation === 'save' ? input.sourceSha : null,
              revision: 1,
            },
          });
      await tx.releaseNoteRevision.create({
        data: {
          releaseNoteId: saved.id,
          revision: saved.revision,
          operation: input.operation,
          actor: `admin:${actor}`,
          workflowRun: 'admin',
          snapshot: JSON.stringify({
            draftContent: saved.draftContent,
            draftSha: saved.draftSha,
            approvedContent: saved.approvedContent,
            approvedSha: saved.approvedSha,
            shippedSha: saved.shippedSha,
            releasedAt: saved.releasedAt,
            hidden: saved.hidden,
            deletedAt: saved.deletedAt,
          }),
        },
      });
    },
    { isolationLevel: 'Serializable', timeout: 5000 },
  );
  return readAdminReleaseNotes(version);
}
