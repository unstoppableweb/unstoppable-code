import './skill-service-host';

export {
  fetchAvailable,
  fingerprintInstalledSkillForCloudCopy,
  listSkillFiles,
  loadSkills,
  parseRawSkillIdentity,
  readInstalledSkillForCloudCopy,
  readRawSkill,
  readSkillContent,
  readSkillFile,
} from '@canopy/core-runtime/node/catalog/skill-store/skill-service';

import type { WriteRawSkillRequest } from '@canopy/desktop-shared/types/skills';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  clearSkillRemoteMetadataByRemoteIdInDaemon,
  installSkillsInDaemon,
  installSkillsReportingInDaemon,
  removeSkillInDaemon,
  writeDirectRawSkillInDaemon,
  writeRawSkillInDaemon,
  writeSkillRemoteMetadataInDaemon,
} from '../lib/daemon-skill-write-route';
import { skillLinkStamp } from './skill-link-log';

export function installSkills(
  source: string,
  skillNames: string[],
  abort?: Parameters<typeof installSkillsInDaemon>[2],
): ReturnType<typeof installSkillsInDaemon> {
  return installSkillsInDaemon(source, skillNames, abort);
}

export function installSkillsReporting(
  source: string,
  skillNames: readonly string[],
  options: { readonly keepExisting?: boolean } = {},
): ReturnType<typeof installSkillsReportingInDaemon> {
  return installSkillsReportingInDaemon(source, skillNames, options);
}

export function removeSkillForContext(
  sourceId: string,
  skillName: string,
  context?: WorkspaceContext,
  recheck?: () => Promise<void>,
): ReturnType<typeof removeSkillInDaemon> {
  return removeSkillInDaemon(sourceId, skillName, context, recheck);
}

export function writeRawSkillForContext(
  input: WriteRawSkillRequest,
): ReturnType<typeof writeRawSkillInDaemon> {
  return writeRawSkillInDaemon(input);
}

export async function writeRawSkill(
  input: WriteRawSkillRequest,
): Promise<{ skillId: string; skillName: string }> {
  return writeDirectRawSkillInDaemon(input);
}

export function writeSkillRemoteMetadata(
  localId: string,
  remote: ShareRemoteMetadata,
  since = skillLinkStamp(),
  options: { replaceOnly?: boolean } = {},
): Promise<void> {
  return writeSkillRemoteMetadataInDaemon(localId, remote, since, options);
}

export function clearSkillRemoteMetadataByRemoteId(
  remoteId: string,
): Promise<number> {
  return clearSkillRemoteMetadataByRemoteIdInDaemon(remoteId);
}
