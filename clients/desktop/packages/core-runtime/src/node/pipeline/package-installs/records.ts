import {
  isPipelineContentHash,
  isPipelinePackageDigest,
} from '@canopy/protocol/pipelines';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecord,
} from '@canopy/protocol/canopy-core';
/** The longest `installedAt` the wire carries verbatim. */
export const PIPELINE_PACKAGE_INSTALL_MAX_INSTALLED_AT_LENGTH = 256;

/**
 * The `installedAt` the wire carries: a parseable legacy value past the
 * wire's bound travels as its ISO form, so a row is matched in that form.
 */
export function wireInstalledAt(installedAt: string): string {
  return installedAt.length > PIPELINE_PACKAGE_INSTALL_MAX_INSTALLED_AT_LENGTH
    ? new Date(Date.parse(installedAt)).toISOString()
    : installedAt;
}

const OWNER_KINDS_WITH_LOCAL_ID = [
  'skill',
  'agent',
  'collection',
  'blueprint',
  'shared-container',
] as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only a tagged daemon ledger is ours at version 2. */
export function isInstallLedger(
  value: unknown,
): value is { version: 1 | 2; records: unknown[]; receipts?: unknown } {
  return (
    isRecord(value) &&
    (value.version === 1 ||
      (value.version === 2 && value.writer === 'core-daemon')) &&
    Array.isArray(value.records)
  );
}

export function parseOwner(
  value: unknown,
): CapabilityPackageInstallOwner | null {
  if (!isRecord(value)) return null;
  if (
    value.kind === 'pipeline' &&
    typeof value.localPipelineId === 'string' &&
    value.localPipelineId.length > 0
  ) {
    return { kind: 'pipeline', localPipelineId: value.localPipelineId };
  }
  if (
    value.kind === 'automation' &&
    typeof value.localAutomationId === 'string' &&
    value.localAutomationId.length > 0
  ) {
    return { kind: 'automation', localAutomationId: value.localAutomationId };
  }
  for (const kind of OWNER_KINDS_WITH_LOCAL_ID) {
    if (
      value.kind === kind &&
      typeof value.localId === 'string' &&
      value.localId.length > 0
    ) {
      return { kind, localId: value.localId };
    }
  }
  return null;
}

/**
 * Normalizes one ledger row, or null for a row of no known shape. Rows from
 * before owners carry a top-level `localPipelineId`.
 */
export function parsePipelinePackageInstallRow(
  value: unknown,
): CapabilityPackageInstallRecord | null {
  if (!isRecord(value)) return null;
  const owner =
    parseOwner(value.owner) ??
    (typeof value.localPipelineId === 'string' &&
    value.localPipelineId.length > 0
      ? { kind: 'pipeline' as const, localPipelineId: value.localPipelineId }
      : null);
  if (
    owner === null ||
    (value.supportingFilesComplete !== undefined &&
      typeof value.supportingFilesComplete !== 'boolean') ||
    (value.originExternalId !== undefined &&
      (typeof value.originExternalId !== 'string' ||
        value.originExternalId.length === 0)) ||
    (value.localContentHash !== undefined &&
      !isPipelineContentHash(value.localContentHash)) ||
    !isPipelineContentHash(value.pipelineContentHash) ||
    typeof value.installedAt !== 'string' ||
    Number.isNaN(Date.parse(value.installedAt))
  ) {
    return null;
  }
  const common = {
    owner,
    ...(typeof value.originExternalId === 'string'
      ? { originExternalId: value.originExternalId }
      : {}),
    ...(typeof value.localContentHash === 'string'
      ? { localContentHash: value.localContentHash }
      : {}),
    pipelineContentHash: value.pipelineContentHash,
    installedAt: value.installedAt,
    ...(typeof value.supportingFilesComplete === 'boolean'
      ? { supportingFilesComplete: value.supportingFilesComplete }
      : {}),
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
 * Namespaced by kind, so a skill and an Agent sharing a local id stay two
 * independent rows.
 */
export function pipelinePackageInstallOwnerKey(
  owner: CapabilityPackageInstallOwner,
): string {
  if (owner.kind === 'pipeline') return `pipeline:${owner.localPipelineId}`;
  if (owner.kind === 'automation')
    return `automation:${owner.localAutomationId}`;
  return `${owner.kind}:${owner.localId}`;
}
