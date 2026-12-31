// CAN-9911: core-daemon is the sole writer of `<data>/skills`. Reads stay on
// core-runtime's read exports; every write export forwards fail-closed to
// core-daemon over main's pinned proven peer.
import './skill-service-host';

export {
  assertNoUninstallRecord,
  assertNoUninstallRecord as assertNoPendingUninstall,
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
export type { SkillInstallOutcome } from '@canopy/core-runtime/node/catalog/skill-store/skill-service';

import type {
  SaveCustomSkillRequest,
  SkillUpdateProgress,
  WriteRawSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  checkSkillUpdatesInDaemon,
  clearSkillRemoteMetadataByRemoteIdInDaemon,
  installSkillsInDaemon,
  installSkillsReportingInDaemon,
  removeSkillInDaemon,
  saveCustomSkillInDaemon,
  updateSkillInDaemon,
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

export function updateSkill(
  sourceId: string,
  skillName: string,
  abort?: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  },
): ReturnType<typeof updateSkillInDaemon> {
  return updateSkillInDaemon(sourceId, skillName, abort);
}

export function removeSkillForContext(
  sourceId: string,
  skillName: string,
  context?: WorkspaceContext,
  recheck?: () => Promise<void>,
): ReturnType<typeof removeSkillInDaemon> {
  return removeSkillInDaemon(sourceId, skillName, context, recheck);
}

export function saveCustomSkill(
  payload: SaveCustomSkillRequest,
): ReturnType<typeof saveCustomSkillInDaemon> {
  return saveCustomSkillInDaemon(payload);
}

export function checkUpdates(
  onProgress?: (progress: SkillUpdateProgress) => void,
  abort?: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  },
): ReturnType<typeof checkSkillUpdatesInDaemon> {
  return checkSkillUpdatesInDaemon(onProgress, abort);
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
