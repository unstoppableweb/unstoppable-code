/**
 * Pure-Node startup cleanup for stale session-transfer staging artifacts in
 * `os.tmpdir()`.
 *
 * Extracted from `session-transfer.ts` so plain-Node entry points can run this
 * one-shot sweep without pulling the full session-transfer dependency graph
 * (which transitively reaches `node-pty`, `@anthropic-ai/claude-agent-sdk`,
 * and Electron UI modules).
 */

import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const STAGED_IMPORT_PREFIX = 'canopy-session-import-';
export const SESSION_EXPORT_PREFIX = 'canopy-session-export-';

function sessionTransferArtifactOwnerPid(name: string): number | null {
  const prefix = [STAGED_IMPORT_PREFIX, SESSION_EXPORT_PREFIX].find((value) =>
    name.startsWith(value),
  );
  if (!prefix) {
    return null;
  }
  const ownerMatch = /^(\d+)-/.exec(name.slice(prefix.length));
  if (!ownerMatch) {
    return null;
  }
  const ownerPid = Number(ownerMatch[1]);
  return Number.isSafeInteger(ownerPid) && ownerPid > 0 ? ownerPid : null;
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ESRCH'
    );
  }
}

export async function discardStaleSessionImportArtifacts(
  tempRoot: string = tmpdir(),
): Promise<void> {
  const entries = await readdir(tempRoot, { withFileTypes: true });
  const staleArtifactNames = entries
    .filter(
      (entry) =>
        (entry.name.startsWith(STAGED_IMPORT_PREFIX) &&
          (entry.name.endsWith('.tar.gz') || !entry.name.includes('.'))) ||
        (entry.isDirectory() && entry.name.startsWith(SESSION_EXPORT_PREFIX)),
    )
    .filter((entry) => {
      const ownerPid = sessionTransferArtifactOwnerPid(entry.name);
      return ownerPid === null || !isProcessAlive(ownerPid);
    })
    .map((entry) => entry.name);
  await Promise.allSettled(
    staleArtifactNames.map((name) =>
      rm(join(tempRoot, name), { recursive: true, force: true }),
    ),
  );
}
