import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '@canopy/protocol/pipelines';
import {
  PIPELINE_PACKAGE_GRANTS,
  type PipelinePackageInstallRecord,
  type CapabilityPackageInstallRecord,
  type PipelinePackageInstallsListParams,
  type PipelinePackageInstallsListResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';

import {
  isInstallLedger,
  parsePipelinePackageInstallRow,
  pipelinePackageInstallOwnerKey,
} from './records';
export {
  parsePipelinePackageInstallRow,
  pipelinePackageInstallOwnerKey,
  wireInstalledAt,
} from './records';

// A read never repairs or mutates the daemon-owned ledger.
export const PIPELINE_PACKAGE_INSTALLS_FILE_NAME =
  'pipeline-package-installs.json';

export function pipelinePackageInstallStorePath(dataRoot: string): string {
  return join(dataRoot, PIPELINE_PACKAGE_INSTALLS_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every readable row. A missing file, or one this build cannot parse at all
 * or from a newer version, reads as empty so package resolution keeps
 * working; rows of no known shape are skipped. Keyed by owner, last row wins.
 */
export async function readCapabilityPackageInstalls(
  dataRoot: string,
): Promise<CapabilityPackageInstallRecord[]> {
  let raw: string;
  try {
    raw = await readFile(pipelinePackageInstallStorePath(dataRoot), 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isInstallLedger(value)) return [];
  const byOwner = new Map<string, CapabilityPackageInstallRecord>();
  for (const row of value.records) {
    const record = parsePipelinePackageInstallRow(row);
    if (record)
      byOwner.set(pipelinePackageInstallOwnerKey(record.owner), record);
  }
  return Array.from(byOwner.values());
}

function parsePipelineOwnerId(value: Record<string, unknown>): string | null {
  if (isRecord(value.owner)) {
    if (
      value.owner.kind === 'pipeline' &&
      typeof value.owner.localPipelineId === 'string' &&
      value.owner.localPipelineId.length > 0
    ) {
      return value.owner.localPipelineId;
    }
    return null;
  }
  if (
    typeof value.localPipelineId === 'string' &&
    value.localPipelineId.length > 0
  ) {
    return value.localPipelineId;
  }
  return null;
}

function parsePipelineInstallRecord(
  value: unknown,
): PipelinePackageInstallRecord | null {
  if (!isRecord(value)) return null;
  const localPipelineId = parsePipelineOwnerId(value);
  if (
    localPipelineId === null ||
    localPipelineId.length > 512 ||
    (value.supportingFilesComplete !== undefined &&
      typeof value.supportingFilesComplete !== 'boolean') ||
    (value.originExternalId !== undefined &&
      (typeof value.originExternalId !== 'string' ||
        value.originExternalId.length === 0 ||
        value.originExternalId.length > 512)) ||
    (value.localContentHash !== undefined &&
      !isPipelineContentHash(value.localContentHash)) ||
    !isPipelineContentHash(value.pipelineContentHash) ||
    typeof value.installedAt !== 'string' ||
    Number.isNaN(Date.parse(value.installedAt))
  ) {
    return null;
  }
  const common = {
    localPipelineId,
    ...(typeof value.originExternalId === 'string'
      ? { originExternalId: value.originExternalId }
      : {}),
    pipelineContentHash: value.pipelineContentHash,
    installedAt: value.installedAt,
  };
  if (value.distributionMode === 'definition_only') {
    return value.packageDigest === undefined
      ? { ...common, distributionMode: 'definition_only' }
      : null;
  }
  if (
    (value.distributionMode === undefined ||
      value.distributionMode === 'package') &&
    isPipelinePackageDigest(value.packageDigest)
  ) {
    return {
      ...common,
      ...(value.distributionMode === 'package'
        ? { distributionMode: 'package' as const }
        : {}),
      packageDigest: value.packageDigest,
    };
  }
  return null;
}

/**
 * Reads all pipeline-owned install records from `<dataRoot>/pipeline-package-installs.json`.
 * Mirrors Electron main's `listPipelinePackageInstalls` (deduped by localPipelineId,
 * last writer wins; missing/unreadable/newer files degrade to empty without writing).
 */
export async function readPipelinePackageInstalls(
  dataRoot: string,
): Promise<PipelinePackageInstallRecord[]> {
  let raw: string;
  try {
    raw = await readFile(pipelinePackageInstallStorePath(dataRoot), 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return [];
    }
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isInstallLedger(value)) return [];
  const byPipelineId = new Map<string, PipelinePackageInstallRecord>();
  for (const entry of value.records) {
    const parsed = parsePipelineInstallRecord(entry);
    if (parsed !== null) {
      byPipelineId.set(parsed.localPipelineId, parsed);
    }
  }
  return Array.from(byPipelineId.values());
}

export function createCorePipelinePackageInstallHandlers(host: {
  readonly dataRoot: string;
}): {
  'core.pipeline.package.installs.list': (
    params: PipelinePackageInstallsListParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageInstallsListResult>;
} {
  return {
    'core.pipeline.package.installs.list': async (_params, context) => {
      if (!context.caller.grants.includes(PIPELINE_PACKAGE_GRANTS.read)) {
        throw new CanopyOperationError({
          kind: 'permission_denied',
          code: 'core.pipeline.callerRefused',
          message: 'Pipeline package install list requires package read grant.',
          retry: { kind: 'never' },
        });
      }
      return {
        installs: await readPipelinePackageInstalls(host.dataRoot),
      };
    },
  };
}

interface PackageInstallRecordSubset {
  owner: { kind: string; localId?: string };
  distributionMode?: string;
  packageDigest?: string;
  originExternalId?: string;
  localContentHash?: string;
}

/** Read-only Agent install lookup. */
export async function findPackageInstallByAgentId(
  dataRoot: string,
  localId: string,
): Promise<PackageInstallRecordSubset | null> {
  const storePath = pipelinePackageInstallStorePath(dataRoot);
  try {
    const raw = await readFile(storePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isInstallLedger(parsed)) return null;
    // CAN-9910: the daemon's ledger keeps the last valid row per owner, as its
    // writer does; a row it cannot parse never answers.
    if (parsed.version === 2) {
      let matched: PackageInstallRecordSubset | null = null;
      for (const entry of parsed.records) {
        const record = parsePipelinePackageInstallRow(entry);
        if (record?.owner.kind !== 'agent' || record.owner.localId !== localId)
          continue;
        matched = {
          owner: { kind: 'agent', localId },
          ...(record.distributionMode !== undefined && {
            distributionMode: record.distributionMode,
          }),
          ...(record.distributionMode !== 'definition_only' &&
            record.packageDigest !== undefined && {
              packageDigest: record.packageDigest,
            }),
          ...(record.originExternalId !== undefined && {
            originExternalId: record.originExternalId,
          }),
          ...(record.localContentHash !== undefined && {
            localContentHash: record.localContentHash,
          }),
        };
      }
      return matched;
    }
    for (const entry of parsed.records) {
      if (!isRecord(entry) || !isRecord(entry.owner)) continue;
      if (entry.owner.kind === 'agent' && entry.owner.localId === localId) {
        return {
          owner: { kind: 'agent', localId },
          ...(typeof entry.distributionMode === 'string'
            ? { distributionMode: entry.distributionMode }
            : {}),
          ...(typeof entry.packageDigest === 'string'
            ? { packageDigest: entry.packageDigest }
            : {}),
          ...(typeof entry.originExternalId === 'string'
            ? { originExternalId: entry.originExternalId }
            : {}),
          ...(typeof entry.localContentHash === 'string'
            ? { localContentHash: entry.localContentHash }
            : {}),
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}
