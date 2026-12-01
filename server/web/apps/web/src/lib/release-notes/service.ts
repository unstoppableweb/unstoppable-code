import 'server-only';
import { z } from 'zod';
import {
  parseReleaseVersion,
  parseReleaseNotesEntry,
  parseReleaseNotesFeed,
  MAX_RELEASE_NOTES_BYTES,
  type ParsedReleaseVersion,
  type ReleaseNotesEntry,
  type ReleaseNotesFeed,
} from '@canopy/protocol/release-notes';
import { prisma } from '@/lib/prisma';
import type { ReleaseNote } from '../../../generated/client';
import { parseReleaseNotesQuery, type ReleaseNotesQuery } from './query';

const identity = {
  version: z.string().max(64),
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
};
const mutationSchema = z.discriminatedUnion('operation', [
  z
    .object({ operation: z.literal('draft'), ...identity, entry: z.unknown() })
    .strict(),
  z
    .object({
      operation: z.literal('approve'),
      ...identity,
      entry: z.unknown(),
      expectedRevision: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('release'),
      ...identity,
      releasedOn: z.iso.date(),
    })
    .strict(),
]);

type ReleaseNotesMutation = {
  version: string;
  sourceSha: string;
  versionParts: ParsedReleaseVersion;
} & (
  | {
      operation: 'approve';
      entry: Omit<ReleaseNotesEntry, 'releasedOn'>;
      expectedRevision: number;
    }
  | { operation: 'draft'; entry: Omit<ReleaseNotesEntry, 'releasedOn'> }
  | { operation: 'release'; releasedOn: string }
);

type ReleaseNotesMutationResult = {
  version: string;
  revision: number;
  changed: boolean;
};

export class ReleaseNotesConflict extends Error {
  constructor(
    message: string,
    readonly currentRevision: number,
  ) {
    super(message);
  }
}

export function parseReleaseNotesMutation(
  value: unknown,
): ReleaseNotesMutation {
  const input = mutationSchema.parse(value);
  const version = parseReleaseVersion(input.version);
  if (!version || version.rc !== null || version.normalized !== input.version)
    throw new Error('A canonical stable version is required');
  if (input.operation === 'release') return { ...input, versionParts: version };
  const entry = parseReleaseNotesEntry(input.entry);
  if (entry.version !== input.version) throw new Error('Entry version differs');
  // Publication dates come only from the shipped-release signal.
  const content = {
    version: entry.version,
    ...(entry.headline === undefined ? {} : { headline: entry.headline }),
    highlights: entry.highlights,
    ...(entry.details === undefined ? {} : { details: entry.details }),
  };
  return { ...input, entry: content, versionParts: version };
}

function draftIsRetry(
  existing: ReleaseNote | null,
  input: Extract<ReleaseNotesMutation, { operation: 'draft' }>,
  content: string | null,
): boolean {
  const revision = existing?.revision ?? 0;
  if (
    existing?.deletedAt ||
    existing?.draftContent ||
    existing?.approvedContent
  ) {
    if (
      !existing.deletedAt &&
      existing.draftContent === content &&
      existing.draftSha === input.sourceSha
    )
      return true;
    throw new ReleaseNotesConflict(
      'A draft already exists; review it in the Internal Hub',
      revision,
    );
  }
  return false;
}
function approvalIsRetry(
  existing: ReleaseNote | null,
  input: Extract<ReleaseNotesMutation, { operation: 'approve' }>,
  content: string | null,
): boolean {
  const revision = existing?.revision ?? 0;
  if (existing?.deletedAt || existing?.hidden)
    throw new ReleaseNotesConflict(
      'Restore or approve withdrawn notes in the Internal Hub',
      revision,
    );
  if (existing?.shippedSha && existing.shippedSha !== input.sourceSha)
    throw new ReleaseNotesConflict(
      'Notes must match the shipped source commit',
      revision,
    );
  if (
    existing?.approvedContent === content &&
    existing.approvedSha === input.sourceSha
  )
    return true;
  if (
    input.expectedRevision !== revision &&
    !(
      input.expectedRevision === 0 &&
      !existing?.approvedContent &&
      !existing?.draftContent
    )
  )
    throw new ReleaseNotesConflict(
      'Notes changed; review the current revision before replacing',
      revision,
    );
  return false;
}
function shipmentIsRetry(
  existing: ReleaseNote | null,
  input: Extract<ReleaseNotesMutation, { operation: 'release' }>,
): boolean {
  if (!existing?.shippedSha) return false;
  if (
    existing.shippedSha !== input.sourceSha ||
    existing.releasedAt?.toISOString().slice(0, 10) !== input.releasedOn
  )
    throw new ReleaseNotesConflict(
      'A shipped release identity cannot be replaced',
      existing.revision,
    );
  return true;
}

export async function mutateReleaseNotes(
  input: ReleaseNotesMutation,
  workflowRun: string,
): Promise<ReleaseNotesMutationResult> {
  return prisma.$transaction(
    async (tx): Promise<ReleaseNotesMutationResult> => {
      const existing = await tx.releaseNote.findUnique({
        where: { version: input.version },
      });
      const revision = existing?.revision ?? 0;
      const content =
        input.operation !== 'release' ? JSON.stringify(input.entry) : null;
      const retry =
        input.operation === 'draft'
          ? draftIsRetry(existing, input, content)
          : input.operation === 'approve'
            ? approvalIsRetry(existing, input, content)
            : shipmentIsRetry(existing, input);
      if (retry) return { version: input.version, revision, changed: false };
      const data = {
        ...(input.operation === 'draft'
          ? { draftContent: content, draftSha: input.sourceSha }
          : input.operation === 'approve'
            ? {
                approvedContent: content,
                approvedSha: input.sourceSha,
                draftContent: content,
                draftSha: input.sourceSha,
              }
            : {
                shippedSha: input.sourceSha,
                releasedAt: new Date(`${input.releasedOn}T00:00:00.000Z`),
              }),
        revision: revision + 1,
      };
      const row = existing
        ? await tx.releaseNote.update({ where: { id: existing.id }, data })
        : await tx.releaseNote.create({
            data: {
              version: input.version,
              major: BigInt(input.versionParts.major),
              minor: BigInt(input.versionParts.minor),
              patch: BigInt(input.versionParts.patch),
              ...data,
            },
          });
      await tx.releaseNoteRevision.create({
        data: {
          releaseNoteId: row.id,
          revision: row.revision,
          operation: input.operation,
          workflowRun,
          actor: `workflow:${workflowRun}`,
          snapshot: JSON.stringify({
            draftContent: row.draftContent,
            draftSha: row.draftSha,
            hidden: row.hidden,
            deletedAt: row.deletedAt,
            approvedContent: row.approvedContent,
            approvedSha: row.approvedSha,
            shippedSha: row.shippedSha,
            releasedAt: row.releasedAt,
          }),
        },
      });
      return { version: row.version, revision: row.revision, changed: true };
    },
    { isolationLevel: 'Serializable', timeout: 5_000 },
  );
}

/** Only approved copy for an actually shipped matching commit is public. */
export async function readDatabaseReleaseNotes(
  input: ReleaseNotesQuery = {},
): Promise<ReleaseNotesFeed> {
  const query = parseReleaseNotesQuery(input);
  const before = query.before ? parseReleaseVersion(query.before) : null;
  const rows = await prisma.releaseNote.findMany({
    where: {
      hidden: false,
      deletedAt: null,
      approvedContent: { not: null },
      releasedAt: { not: null },
      ...(query.version ? { version: query.version } : {}),
      ...(before
        ? {
            OR: [
              { major: { lt: BigInt(before.major) } },
              {
                major: BigInt(before.major),
                minor: { lt: BigInt(before.minor) },
              },
              {
                major: BigInt(before.major),
                minor: BigInt(before.minor),
                patch: { lt: BigInt(before.patch) },
              },
            ],
          }
        : {}),
    },
    orderBy: [{ major: 'desc' }, { minor: 'desc' }, { patch: 'desc' }],
    take: query.version ? 1 : 21,
    select: {
      version: true,
      hidden: true,
      deletedAt: true,
      approvedContent: true,
      approvedSha: true,
      shippedSha: true,
      releasedAt: true,
    },
  });
  const entries: ReleaseNotesEntry[] = [];
  let consumed = 0;
  let lastVersion: string | undefined;
  for (const row of rows.slice(0, 20)) {
    if (
      row.hidden ||
      row.deletedAt ||
      !row.approvedContent ||
      !row.releasedAt ||
      !row.shippedSha ||
      row.approvedSha !== row.shippedSha
    ) {
      consumed += 1;
      lastVersion = row.version;
      continue;
    }
    const value: unknown = JSON.parse(row.approvedContent);
    const entry = parseReleaseNotesEntry(value);
    if (entry.version !== row.version)
      throw new Error('Stored release identity differs');
    const published = {
      ...entry,
      releasedOn: row.releasedAt.toISOString().slice(0, 10),
    };
    // Reserve room for the cursor. Unicode copy is bounded by wire bytes.
    const candidate = JSON.stringify({
      schemaVersion: 1,
      entries: [...entries, published],
    });
    if (Buffer.byteLength(candidate) > MAX_RELEASE_NOTES_BYTES - 256) {
      if (consumed === 0)
        throw new Error('Stored release notes exceed the page limit');
      break;
    }
    entries.push(published);
    consumed += 1;
    lastVersion = row.version;
  }
  return parseReleaseNotesFeed(
    JSON.stringify({
      schemaVersion: 1,
      entries,
      ...(!query.version && rows.length > consumed
        ? { nextBefore: lastVersion }
        : {}),
    }),
  );
}
