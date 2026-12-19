/**
 * Daemon-only `<data>/skills` writer facade (CAN-9911).
 *
 * Prepared as the single admitted daemon writer facade for the `skills`
 * namespace once `storage-ownership.yaml` flips `transitionOwner` to `daemon`.
 * Interface packages never import it; `apps/core-daemon/src/skill-store-host.ts`
 * is its sole production consumer.
 */
export { CloudCopyConsentStore } from './cloud-copy-consents';
export type { CloudCopyConsent } from './cloud-copy-consents';
export { runSkillMutation } from './skill-mutations';
export {
  assertNoPendingUninstall,
  checkUpdates,
  clearSkillRemoteMetadataByRemoteId,
  installSkills,
  installSkillsReporting,
  removeSkillForContext,
  saveCustomSkill,
  updateSkill,
  writeRawSkill,
  writeRawSkillForContext,
  writeSkillRemoteMetadata,
} from './skill-service';
export type { SkillInstallOutcome } from './skill-service';
