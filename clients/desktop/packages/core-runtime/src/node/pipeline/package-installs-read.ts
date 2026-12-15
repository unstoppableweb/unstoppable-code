import { readFile, stat } from 'node:fs/promises';

/** The app's package install ledger's name under the data root (CAN-7590). */
export const PIPELINE_PACKAGE_INSTALLS_FILE_NAME =
  'pipeline-package-installs.json';

/**
 * Whether the app's package install ledger names a definition: `unknown`
 * when the ledger can't be read, changes while it is read, is malformed, or
 * is from a newer version.
 */
export type PipelinePackageInstallPresence = 'installed' | 'none' | 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The ledger file's identity, or null when there is none. */
async function fileIdentity(file: string): Promise<string | null> {
  try {
    const stats = await stat(file, { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The pipeline a ledger row installs, null for another kind's row (a skill's
 * or an automation's), or undefined for a row of no known shape.
 */
function installedPipeline(row: unknown): string | null | undefined {
  if (!isRecord(row)) return undefined;
  if (typeof row.localPipelineId === 'string') return row.localPipelineId;
  const owner = row.owner;
  if (!isRecord(owner) || typeof owner.kind !== 'string') return undefined;
  if (owner.kind !== 'pipeline') return null;
  return typeof owner.localPipelineId === 'string'
    ? owner.localPipelineId
    : undefined;
}

/**
 * Reads, never writes, the ledger Electron main keeps of package installs
 * (CAN-7590), so a daemon with no owner that pins copies can refuse
 * a package-installed source's copy it could not make whole. Main stays the
 * ledger's only writer and, when it serves copy pins, its only reader here.
 */
export async function readPipelinePackageInstallPresence(
  file: string,
  definitionId: string,
): Promise<PipelinePackageInstallPresence> {
  let raw: string;
  try {
    const before = await fileIdentity(file);
    if (before === null) return 'none';
    raw = await readFile(file, 'utf8');
    // A ledger main rewrote during the read is not trusted either way.
    if ((await fileIdentity(file)) !== before) return 'unknown';
  } catch {
    return 'unknown';
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return 'unknown';
  }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.records))
    return 'unknown';
  const installed = value.records.map(installedPipeline);
  // A row of no known shape could install this source, so none is trusted.
  if (installed.includes(undefined)) return 'unknown';
  return installed.includes(definitionId) ? 'installed' : 'none';
}
