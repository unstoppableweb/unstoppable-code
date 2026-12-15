/**
 * Binds the skill service's host ports (CAN-10017 B' PR2): resource lanes,
 * install receipts, the shared-item ledger, risk checks, failure reports and
 * cloud reads stay Electron main's (Ruling 14:18 Q2). Each resolves its
 * module at call time, so a test's mock of these modules still applies.
 */
import {
  configureSkillStoreHost,
  type SkillStoreHostPorts,
} from '@canopy/core-runtime/node/catalog/skill-store/host';
import * as sharedItems from '../canopy-cloud/shared-item-subscriptions';
import * as installFailures from '../lib/install-failure-reporting';
import * as cloudCopy from './installed-skill-cloud-copy';
import * as lanes from './resource-lanes';
import * as risk from './risk';
import * as installContext from './skill-install-context';
import './skill-store-host';
import type { SkillStoreHostPortName } from './skill-store-host';

/** Every port the store binding leaves; a missing one fails to compile. */
const skillServiceHostPorts: Omit<SkillStoreHostPorts, SkillStoreHostPortName> =
  {
    fetchRiskAssessment: (source, names) =>
      risk.fetchRiskAssessment(source, names),
    reportInstallFailure: (error, source) =>
      installFailures.reportInstallFailure(error, source),
    isInstalledSkillSourceId: (sourceId) =>
      cloudCopy.isInstalledSkillSourceId(sourceId),
    // Loaded on first use, as the write core loaded them before it moved.
    getSharedSkill: async (skillId) =>
      (await import('./canopy-server-client')).getSharedSkill(skillId),
    getPublicSkillShareSnapshot: async (externalId) =>
      (
        await import('../canopy-cloud/public-share-client')
      ).getPublicSkillShareSnapshot(externalId),
    getPublicCollectionShareSnapshot: async (externalId) =>
      (
        await import('../canopy-cloud/public-share-client')
      ).getPublicCollectionShareSnapshot(externalId),
    skillResourceContextEnabled: () => lanes.skillResourceContextEnabled(),
    skillContextSnapshot: () => lanes.skillContextSnapshot(),
    assertSkillContextSnapshot: (snapshot) =>
      lanes.assertSkillContextSnapshot(snapshot),
    assertStoredSkillContext: (...args) =>
      installContext.assertStoredSkillContext(...args),
    getSharedSkillInstallIds: (remoteId, primaryOnly) =>
      installContext.getSharedSkillInstallIds(remoteId, primaryOnly),
    recordSharedSkillInstall: (...args) =>
      installContext.recordSharedSkillInstall(...args),
    prepareSkillUninstall: async (localId, context) =>
      (await import('./skill-install-context')).prepareSkillUninstall(
        localId,
        context,
      ),
    recordSkillRemoval: (binding, localId) =>
      installContext.recordSkillRemoval(binding, localId),
    hasSkillInstallReceipt: (localId) =>
      installContext.hasSkillInstallReceipt(localId),
    isSkillOriginPlan: (value) => installContext.isSkillOriginPlan(value),
    planSkillInstallOriginCopy: (source, destination) =>
      installContext.planSkillInstallOriginCopy(source, destination),
    skillOriginBinding: (plan) => installContext.skillOriginBinding(plan),
    skillOriginSnapshot: (localId) =>
      installContext.skillOriginSnapshot(localId),
    applySkillInstallOriginCopy: (plan) =>
      installContext.applySkillInstallOriginCopy(plan),
    undoSkillInstallOriginCopy: (plan) =>
      installContext.undoSkillInstallOriginCopy(plan),
    recordSharedItemInstall: (input) =>
      sharedItems.recordSharedItemInstall(input),
    recordSharedItemLocalUninstallDurably: (input) =>
      sharedItems.recordSharedItemLocalUninstallDurably(input),
  };

configureSkillStoreHost(skillServiceHostPorts);
