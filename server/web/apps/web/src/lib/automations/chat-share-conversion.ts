/**
 * The web side of the one-off conversion of shared chat automations to
 * workflows (CAN-6455): exporting the stored chat documents, and writing the
 * workflow documents converted from them, or the originals back. The
 * conversion itself runs outside the web app
 * (`pnpm run automations:convert-shared-chat`), because it uses the desktop's
 * converter, which the web app may not import. The runbook is in
 * docs/planning/2026-11-11-shared-automation-conversion/.
 *
 * Three stores hold shared automation documents: team and organization shares
 * (`automations`), the snapshots public links pin (`automation_public_shares`),
 * and the curated catalog (`curated_automations`).
 *
 * A write replaces a document only while its row still holds the content hash
 * the record expects, so a document changed since is left alone. The new
 * document must parse, and be of the kind the write expects: a workflow when
 * converting, a chat action when restoring. A share's write records a
 * revision, as an update does. Nothing sends update notifications.
 *
 * A document with a capability package travels with that package
 * (`ChatSharePackage`): a converted one with the package rebuilt for its
 * workflow, a restored one with the package it had. The write stores the
 * package if it isn't stored already, linked to the files the server already
 * holds (nothing is copied or uploaded), keeps its creator, and links the share
 * or public link to it in the same transaction as the document. The package a
 * share leaves stays only while something else links it; a restore stores it
 * again from the backup. Curated entries don't take packages here.
 */
import type { Prisma } from '../../../generated/client';
import {
  computePipelinePackageDigest,
  isCapabilityPackageManifest,
  validatePipelinePackageManifest,
  type PipelinePackageManifestV1,
} from '@canopy/protocol/pipelines';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import { prisma } from '@/lib/prisma';
import { lockCapabilityBlobReferences } from '@/lib/capabilities/capability-blob-gc';
import { collectPipelinePackageBlobRequirements } from '@/lib/pipelines/pipeline-package-service';
import {
  parseSharedAutomation,
  type ParsedSharedAutomation,
} from './automation-parser';
import {
  validateCuratedAutomation,
  type ValidatedCuratedAutomation,
} from '@/lib/curated-automations/validate-curated-automation';

export const CHAT_SHARE_EXPORT_FORMAT = 'canopy-shared-chat-automations-export';
export const CHAT_SHARE_CONVERTED_FORMAT =
  'canopy-shared-chat-automations-converted';
export const CHAT_SHARE_BACKUP_FORMAT = 'canopy-shared-chat-automations-backup';

/** The chat action types a stored document may still have. */
export const CHAT_SHARE_ACTION_TYPES = [
  'worktree_prompt',
  'standalone_prompt',
  'app_advisor_prompt',
] as const;

export type ChatShareTable =
  | 'automation'
  | 'automation_public_share'
  | 'curated_automation';

/** A capability package as a write stores and links it. */
export interface ChatSharePackage {
  digest: string;
  pipelineContentHash: string;
  manifest: unknown;
  /** Who created it; a rebuilt package keeps its original's creator. */
  createdByUserId: number | null;
}

/** One stored chat document: its row, content hash and document. */
export interface ChatShareExportRecord {
  table: ChatShareTable;
  /** The share's or public link's external ID, or the curated key. */
  id: string;
  contentHash: string;
  automation: Prisma.JsonValue;
  /** The package the row links, for a share or public link that has one. */
  package?: ChatSharePackage;
}

/**
 * A document to write in place of the one with `expectedContentHash`: a
 * converted workflow, or, in a backup, the original it replaced.
 */
export interface ChatShareWriteRecord {
  table: ChatShareTable;
  id: string;
  expectedContentHash: string;
  automation: unknown;
  /** The package `automation` names, when it names one. */
  package?: ChatSharePackage;
}

/** What a write expects the new documents to be. */
export type ChatShareWriteKind = 'workflow' | 'chat';

export type ChatShareWriteOutcome =
  /** Written, or would be in a dry run. */
  | 'written'
  /** The row changed or went away since; left alone. */
  | 'changed'
  /** The new document doesn't parse, or is the wrong kind. */
  | 'invalid';

export interface ChatShareWriteResult {
  table: ChatShareTable;
  id: string;
  outcome: ChatShareWriteOutcome;
  /** Why a document is invalid. */
  detail?: string;
}

const BATCH_SIZE = 200;

function inputJson(value: unknown): Prisma.InputJsonValue {
  const normalized: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return normalized;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PACKAGE_SELECT = {
  digest: true,
  pipelineContentHash: true,
  manifest: true,
  createdByUserId: true,
} as const;

type StoredPackage = {
  digest: string;
  pipelineContentHash: string;
  manifest: Prisma.JsonValue;
  createdByUserId: number | null;
};

function exportedPackage(
  link: { package: StoredPackage } | null,
): { package: ChatSharePackage } | Record<string, never> {
  return link
    ? {
        package: {
          digest: link.package.digest,
          pipelineContentHash: link.package.pipelineContentHash,
          manifest: link.package.manifest,
          createdByUserId: link.package.createdByUserId,
        },
      }
    : {};
}

/** Every stored chat document, in stable order. Reads only. */
export async function exportChatShareRecords(): Promise<
  ChatShareExportRecord[]
> {
  const records: ChatShareExportRecord[] = [];
  const actionType = { in: [...CHAT_SHARE_ACTION_TYPES] };
  for (let cursor = 0; ; ) {
    const rows = await prisma.automation.findMany({
      where: { id: { gt: cursor }, actionType },
      select: {
        id: true,
        externalId: true,
        contentHash: true,
        rawAutomation: true,
        packageLink: { select: { package: { select: PACKAGE_SELECT } } },
      },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    const last = rows.at(-1);
    if (last === undefined) break;
    for (const row of rows)
      records.push({
        table: 'automation',
        id: row.externalId,
        contentHash: row.contentHash,
        automation: row.rawAutomation,
        ...exportedPackage(row.packageLink),
      });
    cursor = last.id;
  }
  for (let cursor = 0; ; ) {
    const rows = await prisma.automationPublicShare.findMany({
      where: { id: { gt: cursor }, pinnedActionType: actionType },
      select: {
        id: true,
        externalId: true,
        pinnedContentHash: true,
        pinnedAutomation: true,
        packageLink: { select: { package: { select: PACKAGE_SELECT } } },
      },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    const last = rows.at(-1);
    if (last === undefined) break;
    for (const row of rows)
      records.push({
        table: 'automation_public_share',
        id: row.externalId,
        contentHash: row.pinnedContentHash,
        automation: row.pinnedAutomation,
        ...exportedPackage(row.packageLink),
      });
    cursor = last.id;
  }
  const curated = await prisma.curatedAutomation.findMany({
    where: { actionType },
    select: { key: true, contentHash: true, rawAutomation: true },
    orderBy: { key: 'asc' },
  });
  for (const row of curated)
    records.push({
      table: 'curated_automation',
      id: row.key,
      contentHash: row.contentHash,
      automation: row.rawAutomation,
    });
  return records;
}

function isKind(actionType: string, kind: ChatShareWriteKind): boolean {
  return (actionType === 'worktree_pipeline') === (kind === 'workflow');
}

function kindError(kind: ChatShareWriteKind): string {
  return kind === 'workflow'
    ? 'The new document is not a workflow.'
    : 'The restored document is not a chat automation.';
}

/** A share or public-link document parsed, or why it can't be written. */
function parsedDocument(
  automation: unknown,
  kind: ChatShareWriteKind,
): ParsedSharedAutomation | string {
  let parsed: ParsedSharedAutomation;
  try {
    parsed = parseSharedAutomation(automation);
  } catch (error) {
    return errorText(error);
  }
  return isKind(parsed.actionType, kind) ? parsed : kindError(kind);
}

/** A curated document validated, or why it can't be written. */
async function validatedCurated(
  automation: unknown,
  kind: ChatShareWriteKind,
): Promise<ValidatedCuratedAutomation | string> {
  let metadata: ValidatedCuratedAutomation;
  try {
    metadata = await validateCuratedAutomation(automation);
  } catch (error) {
    return errorText(error);
  }
  return isKind(metadata.actionType, kind) ? metadata : kindError(kind);
}

/**
 * The package `record` brings, checked against itself and the document that
 * names it, or why it can't be written. `null` when neither names one.
 */
async function checkedPackage(
  record: ChatShareWriteRecord,
  document: SharedAutomationDocument,
): Promise<
  | { package: ChatSharePackage; manifest: PipelinePackageManifestV1 }
  | null
  | string
> {
  const named = document.capabilityPackage?.digest;
  const brought = record.package;
  if (brought === undefined)
    return named === undefined
      ? null
      : 'The document names a package the record does not bring.';
  if (named !== brought.digest)
    return 'The record brings a package the document does not name.';
  if (!isCapabilityPackageManifest(brought.manifest)) {
    const validated = validatePipelinePackageManifest(brought.manifest);
    return `The package manifest is invalid: ${
      validated.ok ? 'unknown' : validated.errors.join('; ')
    }`;
  }
  const manifest = brought.manifest;
  if ((await computePipelinePackageDigest(manifest)) !== brought.digest)
    return 'The package manifest does not match its digest.';
  if (manifest.pipelineContentHash !== brought.pipelineContentHash)
    return 'The package content hash does not match its manifest.';
  return { package: brought, manifest };
}

/** The files a package needs that the server doesn't hold, by hash. */
async function missingBlobs(
  db: Pick<Prisma.TransactionClient, 'capabilityBlob'>,
  manifest: PipelinePackageManifestV1,
): Promise<{ missing: string[]; ids: number[] }> {
  const requirements = collectPipelinePackageBlobRequirements(manifest);
  const blobs = await db.capabilityBlob.findMany({
    where: { sha256: { in: [...requirements.keys()] } },
    select: { id: true, sha256: true, size: true },
  });
  const byHash = new Map(blobs.map((blob) => [blob.sha256, blob]));
  const missing: string[] = [];
  const ids: number[] = [];
  for (const [hash, size] of requirements) {
    const blob = byHash.get(hash);
    if (blob?.size === size) ids.push(blob.id);
    else missing.push(hash);
  }
  return { missing, ids };
}

class MissingPackageFilesError extends Error {}

/** Attempts per record when its transaction loses a deadlock. */
const WRITE_ATTEMPTS = 3;

/**
 * Whether `error` is a transaction Postgres aborted for a deadlock or a
 * serialization failure. Storing a package takes the blob-reference lock
 * before the package row, while the package collector deletes package rows
 * before taking it, so a write can lose a deadlock to the collector.
 */
function isTransactionConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'P2034') return true;
  return /\b(40P01|40001)\b|deadlock detected|could not serialize/i.test(
    error.message,
  );
}

/**
 * Stores the package unless it is stored already, linked to the files the
 * server holds, and returns its row. Holds the blob-reference lock, so the
 * orphan collector can't remove a file between the check and the link.
 */
async function ensurePackage(
  tx: Prisma.TransactionClient,
  checked: { package: ChatSharePackage; manifest: PipelinePackageManifestV1 },
): Promise<number> {
  await lockCapabilityBlobReferences(tx);
  const { missing, ids } = await missingBlobs(tx, checked.manifest);
  if (missing.length > 0)
    throw new MissingPackageFilesError(
      `The server is missing ${String(missing.length)} of the package's files.`,
    );
  const row = await tx.pipelinePackage.upsert({
    where: { digest: checked.package.digest },
    create: {
      digest: checked.package.digest,
      version: checked.manifest.version,
      pipelineContentHash: checked.manifest.pipelineContentHash,
      manifest: inputJson(checked.manifest),
      createdByUserId: checked.package.createdByUserId,
    },
    update: {},
    select: { id: true },
  });
  await tx.pipelinePackageBlob.createMany({
    data: ids.map((blobId) => ({ packageId: row.id, blobId })),
    skipDuplicates: true,
  });
  return row.id;
}

/** Why the package can't be written now, read-only, or `null`. */
async function packageProblem(
  checked: { manifest: PipelinePackageManifestV1 } | null,
): Promise<string | null> {
  if (checked === null) return null;
  const { missing } = await missingBlobs(prisma, checked.manifest);
  return missing.length > 0
    ? `The server is missing ${String(missing.length)} of the package's files.`
    : null;
}

function outcome(
  record: ChatShareWriteRecord,
  result: ChatShareWriteOutcome,
  detail?: string,
): ChatShareWriteResult {
  return {
    table: record.table,
    id: record.id,
    outcome: result,
    ...(detail !== undefined ? { detail } : {}),
  };
}

async function writeShare(
  record: ChatShareWriteRecord,
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult> {
  const parsed = parsedDocument(record.automation, kind);
  if (typeof parsed === 'string') return outcome(record, 'invalid', parsed);
  const checked = await checkedPackage(record, parsed.automation);
  if (typeof checked === 'string') return outcome(record, 'invalid', checked);
  const row = await prisma.automation.findUnique({
    where: { externalId: record.id },
    select: { id: true, contentHash: true },
  });
  if (!row || row.contentHash !== record.expectedContentHash)
    return outcome(record, 'changed');
  const problem = await packageProblem(checked);
  if (problem !== null) return outcome(record, 'invalid', problem);
  if (!write) return outcome(record, 'written');
  const written = await prisma.$transaction(async (tx) => {
    const updated = await tx.automation.updateMany({
      where: { id: row.id, contentHash: record.expectedContentHash },
      data: {
        name: parsed.automation.name,
        description: parsed.automation.description,
        rawAutomation: inputJson(parsed.automation),
        contentHash: parsed.contentHash,
        triggerKind: parsed.triggerKind,
        actionType: parsed.actionType,
      },
    });
    if (updated.count === 0) return false;
    if (checked !== null) {
      const packageId = await ensurePackage(tx, checked);
      await tx.automationPackageLink.upsert({
        where: { automationId: row.id },
        create: { automationId: row.id, packageId },
        update: { packageId },
      });
    }
    // As an update records it; no person saved this one.
    await tx.automationRevision.create({
      data: {
        automationId: row.id,
        savedByUserId: null,
        action: 'UPDATE',
        oldAutomationHash: record.expectedContentHash,
        newAutomationHash: parsed.contentHash,
      },
    });
    return true;
  });
  return outcome(record, written ? 'written' : 'changed');
}

async function writePublicShare(
  record: ChatShareWriteRecord,
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult> {
  const parsed = parsedDocument(record.automation, kind);
  if (typeof parsed === 'string') return outcome(record, 'invalid', parsed);
  const checked = await checkedPackage(record, parsed.automation);
  if (typeof checked === 'string') return outcome(record, 'invalid', checked);
  const where = {
    externalId: record.id,
    pinnedContentHash: record.expectedContentHash,
  };
  if ((await prisma.automationPublicShare.count({ where })) === 0)
    return outcome(record, 'changed');
  const problem = await packageProblem(checked);
  if (problem !== null) return outcome(record, 'invalid', problem);
  if (!write) return outcome(record, 'written');
  const written = await prisma.$transaction(async (tx) => {
    const row = await tx.automationPublicShare.findFirst({
      where,
      select: { id: true },
    });
    if (row === null) return false;
    const updated = await tx.automationPublicShare.updateMany({
      where: { id: row.id, pinnedContentHash: record.expectedContentHash },
      data: {
        pinnedAutomation: inputJson(parsed.automation),
        pinnedContentHash: parsed.contentHash,
        pinnedName: parsed.automation.name,
        pinnedDescription: parsed.automation.description,
        pinnedTriggerKind: parsed.triggerKind,
        pinnedActionType: parsed.actionType,
      },
    });
    if (updated.count === 0) return false;
    if (checked !== null) {
      const packageId = await ensurePackage(tx, checked);
      await tx.automationPublicSharePackageLink.upsert({
        where: { publicShareId: row.id },
        create: { publicShareId: row.id, packageId },
        update: { packageId },
      });
    }
    return true;
  });
  return outcome(record, written ? 'written' : 'changed');
}

async function writeCurated(
  record: ChatShareWriteRecord,
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult> {
  if (record.package !== undefined)
    return outcome(
      record,
      'invalid',
      'Curated entries do not take packages here.',
    );
  const metadata = await validatedCurated(record.automation, kind);
  if (typeof metadata === 'string') return outcome(record, 'invalid', metadata);
  const where = { key: record.id, contentHash: record.expectedContentHash };
  // The catalog fields the document decides; the ones an admin sets stay.
  const matched = write
    ? (
        await prisma.curatedAutomation.updateMany({
          where,
          data: {
            rawAutomation: inputJson(metadata.automation),
            contentHash: metadata.contentHash,
            contentSizeBytes: metadata.contentSizeBytes,
            actionType: metadata.actionType,
            pipelineSource: metadata.pipelineSource,
            pluginCount: metadata.pluginCount,
            revision: { increment: 1 },
          },
        })
      ).count
    : await prisma.curatedAutomation.count({ where });
  return outcome(record, matched > 0 ? 'written' : 'changed');
}

function writeRecord(
  record: ChatShareWriteRecord,
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult> {
  switch (record.table) {
    case 'automation':
      return writeShare(record, kind, write);
    case 'automation_public_share':
      return writePublicShare(record, kind, write);
    case 'curated_automation':
      return writeCurated(record, kind, write);
  }
}

/**
 * Writes a record, again from the start when its transaction lost a deadlock:
 * the rollback undid it, and the content-hash guard makes another attempt
 * safe.
 */
async function writeRecordWithRetry(
  record: ChatShareWriteRecord,
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await writeRecord(record, kind, write);
    } catch (error) {
      if (attempt >= WRITE_ATTEMPTS || !isTransactionConflict(error))
        throw error;
    }
  }
}

/**
 * Checks each record and, with `write`, writes it. A dry run reads only, and
 * reports what a write would do now.
 */
export async function writeChatShareRecords(
  records: readonly ChatShareWriteRecord[],
  kind: ChatShareWriteKind,
  write: boolean,
): Promise<ChatShareWriteResult[]> {
  const results: ChatShareWriteResult[] = [];
  for (const record of records) {
    try {
      results.push(await writeRecordWithRetry(record, kind, write));
    } catch (error) {
      // A file went missing after the check; the transaction rolled back.
      if (!(error instanceof MissingPackageFilesError)) throw error;
      results.push(outcome(record, 'invalid', error.message));
    }
  }
  return results;
}

/** The document a record's row holds now, with its content hash. */
async function currentDocument(record: ChatShareWriteRecord): Promise<{
  contentHash: string;
  automation: Prisma.JsonValue;
  package?: ChatSharePackage;
} | null> {
  switch (record.table) {
    case 'automation': {
      const row = await prisma.automation.findUnique({
        where: { externalId: record.id },
        select: {
          contentHash: true,
          rawAutomation: true,
          packageLink: { select: { package: { select: PACKAGE_SELECT } } },
        },
      });
      return (
        row && {
          contentHash: row.contentHash,
          automation: row.rawAutomation,
          ...exportedPackage(row.packageLink),
        }
      );
    }
    case 'automation_public_share': {
      const row = await prisma.automationPublicShare.findUnique({
        where: { externalId: record.id },
        select: {
          pinnedContentHash: true,
          pinnedAutomation: true,
          packageLink: { select: { package: { select: PACKAGE_SELECT } } },
        },
      });
      return (
        row && {
          contentHash: row.pinnedContentHash,
          automation: row.pinnedAutomation,
          ...exportedPackage(row.packageLink),
        }
      );
    }
    case 'curated_automation': {
      const row = await prisma.curatedAutomation.findUnique({
        where: { key: record.id },
        select: { contentHash: true, rawAutomation: true },
      });
      return (
        row && { contentHash: row.contentHash, automation: row.rawAutomation }
      );
    }
  }
}

/**
 * The backup a conversion write needs first: for each record a write would
 * replace, the document it holds now, and the package it links, to be written
 * back over the converted one. Writing the backup with kind `chat` restores
 * the originals, each only while its row still holds the converted document,
 * and stores the original package again if nothing kept it meanwhile.
 */
export async function backupChatShareRecords(
  records: readonly ChatShareWriteRecord[],
): Promise<ChatShareWriteRecord[]> {
  const backup: ChatShareWriteRecord[] = [];
  for (const record of records) {
    const parsed = parsedDocument(record.automation, 'workflow');
    if (typeof parsed === 'string') continue;
    const current = await currentDocument(record);
    if (!current || current.contentHash !== record.expectedContentHash)
      continue;
    backup.push({
      table: record.table,
      id: record.id,
      expectedContentHash: parsed.contentHash,
      automation: current.automation,
      ...(current.package !== undefined ? { package: current.package } : {}),
    });
  }
  return backup;
}
