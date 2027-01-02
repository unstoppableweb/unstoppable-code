import { readdir, rm, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { resolveCodexHomeWithoutSpawn } from '@canopy/core-runtime/node/agent/providers/codex';
import { getObservabilityService } from '../observability';

const CODEX_MARKETPLACE_ARTIFACT_MIN_AGE_MS = 60 * 60 * 1000;

const CODEX_MARKETPLACE_STAGING_DIR_RE =
  /^marketplace-(?:add|upgrade)-[A-Za-z0-9]{6}$/;
const CODEX_MARKETPLACE_BACKUP_DIR_RE = /^marketplace-backup-[A-Za-z0-9]{6}$/;
const CODEX_MARKETPLACE_STAGING_PREFIX_RE = /^marketplace-(?:add|upgrade)-/;
const CODEX_MARKETPLACE_BACKUP_PREFIX_RE = /^marketplace-backup-/;

function isSafeSweepRoot(codexHome: string): boolean {
  if (!codexHome || !path.isAbsolute(codexHome)) {
    return false;
  }
  const normalized = path.normalize(codexHome);
  return path.dirname(normalized) !== normalized;
}

async function sweepDirectory(
  directory: string,
  matches: (name: string) => boolean,
  prefixMatches: (name: string) => boolean,
  nowMs: number,
): Promise<{ removed: number; unmatched: number }> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { removed: 0, unmatched: 0 };
  }

  let removed = 0;
  let unmatched = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!matches(entry.name)) {
      if (prefixMatches(entry.name)) {
        unmatched += 1;
      }
      continue;
    }
    const target = path.join(directory, entry.name);
    try {
      const metadata = await stat(target);
      if (nowMs - metadata.mtimeMs < CODEX_MARKETPLACE_ARTIFACT_MIN_AGE_MS) {
        continue;
      }
      await rm(target, { recursive: true, force: true });
      removed += 1;
    } catch {}
  }
  return { removed, unmatched };
}

export async function sweepCodexMarketplaceStaging(): Promise<{
  removed: number;
}> {
  const nowMs = Date.now();
  try {
    const codexHome = await resolveCodexHomeWithoutSpawn();
    if (!isSafeSweepRoot(codexHome)) {
      return { removed: 0 };
    }
    const marketplacesRoot = path.join(codexHome, '.tmp', 'marketplaces');
    const [stagingRemoved, backupRemoved] = await Promise.all([
      sweepDirectory(
        path.join(marketplacesRoot, '.staging'),
        (name) => CODEX_MARKETPLACE_STAGING_DIR_RE.test(name),
        (name) => CODEX_MARKETPLACE_STAGING_PREFIX_RE.test(name),
        nowMs,
      ),
      sweepDirectory(
        marketplacesRoot,
        (name) => CODEX_MARKETPLACE_BACKUP_DIR_RE.test(name),
        (name) => CODEX_MARKETPLACE_BACKUP_PREFIX_RE.test(name),
        nowMs,
      ),
    ]);
    const removed = stagingRemoved.removed + backupRemoved.removed;
    const unmatched = stagingRemoved.unmatched + backupRemoved.unmatched;
    if (removed === 0 && unmatched === 0) {
      return { removed };
    }
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'codex_marketplace_staging_swept',
      sweptRemoved: removed,
      sweptStagingRemoved: stagingRemoved.removed,
      sweptBackupRemoved: backupRemoved.removed,
      sweptUnmatched: unmatched,
    });
    return { removed };
  } catch {
    return { removed: 0 };
  }
}
