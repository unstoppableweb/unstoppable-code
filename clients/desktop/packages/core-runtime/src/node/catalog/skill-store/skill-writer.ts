/**
 * Daemon-only `<data>/skills` writer facade (CAN-9911).
 *
 * `storage-ownership.yaml`'s `skills` row names this module as the source of
 * its single writer, core-daemon (`currentWriters: [daemon]`,
 * `transitionOwner: daemon`), as for the other daemon sole-writer rows.
 * Interface packages never import it; `apps/core-daemon/src/skill-store-host.ts`
 * is its sole production consumer (check:daemon-writer-boundary).
 */
export { CloudCopyConsentStore } from './cloud-copy-consents';
export type { CloudCopyConsent } from './cloud-copy-consents';
export {
  materializeSkillPackage,
  removeMaterializedSkillFolderInStore,
  rollbackMaterializedSkillPackage,
} from './package-materializer';
export type {
  MaterializeSkillPackageInput,
  MaterializeSkillPackageResult,
  MaterializedReservedFolder,
  MaterializePublishFolder,
  PackageMaterializeEntry,
  PackageMaterializeResource,
  PackageMaterializeTree,
} from './package-materializer';
export {
  claimSkillStoreMaintenance,
  runSkillMutation,
} from './skill-mutations';
export { skillLinkCursorAtStamp } from './skill-link-log';
export {
  assertNoPendingUninstall,
  checkUpdates,
  clearSkillRemoteMetadataByRemoteId,
  installSkills,
  installSkillsReporting,
  loadSkills,
  readRawSkill,
  recoverSkillStore,
  removeSkillForContext,
  saveCustomSkill,
  updateSkill,
  writeRawSkill,
  writeRawSkillForContext,
  writeSkillRemoteMetadata,
} from './skill-service';
export type { SkillInstallOutcome } from './skill-service';
