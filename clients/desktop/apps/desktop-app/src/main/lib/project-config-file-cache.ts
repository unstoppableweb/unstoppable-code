import {
  getProjectConfigFileCandidates,
  parseCanopyJson,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import type { CanopyJsonFile } from '@canopy/desktop-shared/types';
import { recordMetadataRead } from '@canopy/desktop-shared/node/work-counters';
import {
  getConductorJsonPath,
  parseConductorJson,
  type ConductorJsonScripts,
} from './conductor-json';
import { createStatIdentityFileCache } from './stat-identity-file-cache';

/**
 * CAN-6933: parsed project config files (canopy.json candidates and
 * conductor.json), keyed by the identity of the file they came from; see
 * `createStatIdentityFileCache` for the identity and invalidation rules.
 */
const canopyJsonFiles = createStatIdentityFileCache<CanopyJsonFile>({
  parse: parseCanopyJson,
  onStat: () => recordMetadataRead('config.stat.project-config'),
  onRead: () => recordMetadataRead('config.read.project-config'),
});
const conductorJsonFiles =
  createStatIdentityFileCache<ConductorJsonScripts | null>({
    parse: (raw) => parseConductorJson(raw),
    onStat: () => recordMetadataRead('config.stat.conductor'),
    onRead: () => recordMetadataRead('config.read.conductor'),
  });

/**
 * The first existing canopy.json candidate for `repoPath`, parsed, as
 * `readCanopyJson` reads it. Candidates are checked in order on every call,
 * so a newly added higher-priority file wins at once.
 */
export async function readCachedCanopyJson(
  repoPath: string,
): Promise<CanopyJsonFile | null> {
  for (const candidate of getProjectConfigFileCandidates(repoPath)) {
    const read = await canopyJsonFiles.read(candidate);
    if (read.state === 'present') return read.value;
  }
  return null;
}

/** conductor.json for `repoPath`, parsed, as `readConductorJson` reads it. */
export async function readCachedConductorJson(
  repoPath: string,
): Promise<ConductorJsonScripts | null> {
  const read = await conductorJsonFiles.read(getConductorJsonPath(repoPath));
  return read.state === 'present' ? read.value : null;
}

export function __resetProjectConfigFileCacheForTests(): void {
  canopyJsonFiles.clear();
  conductorJsonFiles.clear();
}
