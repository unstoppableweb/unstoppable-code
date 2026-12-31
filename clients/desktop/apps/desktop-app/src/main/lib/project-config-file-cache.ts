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

export async function readCachedCanopyJson(
  repoPath: string,
): Promise<CanopyJsonFile | null> {
  for (const candidate of getProjectConfigFileCandidates(repoPath)) {
    const read = await canopyJsonFiles.read(candidate);
    if (read.state === 'present') return read.value;
  }
  return null;
}

export async function readCachedConductorJson(
  repoPath: string,
): Promise<ConductorJsonScripts | null> {
  const read = await conductorJsonFiles.read(getConductorJsonPath(repoPath));
  return read.state === 'present' ? read.value : null;
}
