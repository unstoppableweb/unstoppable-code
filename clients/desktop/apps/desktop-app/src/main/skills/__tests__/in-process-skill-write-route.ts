import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import type * as CloudCopyConsentsModule from '@canopy/core-runtime/node/catalog/skill-store/cloud-copy-consents';
import type * as PackageMaterializerModule from '@canopy/core-runtime/node/catalog/skill-store/package-materializer';
import type * as SkillMutationsModule from '@canopy/core-runtime/node/catalog/skill-store/skill-mutations';
import type * as PublishGatesModule from '../skill-package-publish-gates';
import type * as SkillLinkLogModule from '@canopy/core-runtime/node/catalog/skill-store/skill-link-log';
import type * as SkillPathsModule from '@canopy/core-runtime/node/catalog/skill-store/paths';
import type * as CoreSkillServiceModule from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import type {
  SaveCustomSkillRequest,
  WriteRawSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type * as DaemonSkillWriteRouteModule from '../../lib/daemon-skill-write-route';

export function inProcessSkillWriteRouteModule(
  loadActual: typeof jest.requireActual = jest.requireActual,
): Pick<
  typeof DaemonSkillWriteRouteModule,
  | 'DAEMON_SKILL_WRITE_PLATFORMS'
  | 'selectDaemonSkillWrites'
  | 'installSkillsInDaemon'
  | 'installSkillsReportingInDaemon'
  | 'removeSkillInDaemon'
  | 'saveCustomSkillInDaemon'
  | 'writeRawSkillInDaemon'
  | 'writeDirectRawSkillInDaemon'
  | 'writeSkillRemoteMetadataInDaemon'
  | 'clearSkillRemoteMetadataByRemoteIdInDaemon'
  | 'setCloudCopyConsentInDaemon'
  | 'writeOrgSkillCopyInDaemon'
  | 'removeOrgSkillCopyInDaemon'
  | 'materializeSkillPackageInDaemon'
  | 'rollbackSkillPackageInDaemon'
  | 'resetDaemonSkillWriteBridgeForTests'
> {
  loadActual('../skill-service-host');
  const coreSkillService = loadActual<typeof CoreSkillServiceModule>(
    '@canopy/core-runtime/node/catalog/skill-store/skill-service',
  );
  const { CloudCopyConsentStore } = loadActual<typeof CloudCopyConsentsModule>(
    '@canopy/core-runtime/node/catalog/skill-store/cloud-copy-consents',
  );
  const {
    materializeSkillPackage,
    materializeSkillPackageUnlocked,
    rollbackMaterializedSkillPackage,
    rollbackMaterializedSkillPackageUnlocked,
  } = loadActual<typeof PackageMaterializerModule>(
    '@canopy/core-runtime/node/catalog/skill-store/package-materializer',
  );
  const {
    claimSkillStoreMaintenance,
    skillMutationHeld,
    skillMutationPending,
  } = loadActual<typeof SkillMutationsModule>(
    '@canopy/core-runtime/node/catalog/skill-store/skill-mutations',
  );
  const callerHoldsQueue = (): boolean =>
    skillMutationPending() || skillMutationHeld();
  claimSkillStoreMaintenance();
  const { getSkillDir, getSkillsRootDir } = loadActual<typeof SkillPathsModule>(
    '@canopy/core-runtime/node/catalog/skill-store/paths',
  );

  return {
    DAEMON_SKILL_WRITE_PLATFORMS: { darwin: true, linux: true, win32: true },
    selectDaemonSkillWrites: (): boolean => true,
    installSkillsInDaemon: (
      source: string,
      skillNames: string[],
      abort?: {
        readonly signal?: AbortSignal;
        readonly beforeCommit?: () => void;
      },
    ) => coreSkillService.installSkills(source, skillNames, abort),
    installSkillsReportingInDaemon: (
      source: string,
      skillNames: readonly string[],
      options?: { readonly keepExisting?: boolean },
    ) => coreSkillService.installSkillsReporting(source, skillNames, options),
    removeSkillInDaemon: (
      sourceId: string,
      skillName: string,
      context?: WorkspaceContext,
      recheck?: () => Promise<void>,
    ) =>
      coreSkillService.removeSkillForContext(
        sourceId,
        skillName,
        context,
        recheck,
      ),
    saveCustomSkillInDaemon: (payload: SaveCustomSkillRequest) =>
      coreSkillService.saveCustomSkill(payload),
    writeRawSkillInDaemon: (input: WriteRawSkillRequest) =>
      coreSkillService.writeRawSkillForContext(input),
    writeDirectRawSkillInDaemon: (input: WriteRawSkillRequest) => {
      const written = coreSkillService.writeRawSkill(input);
      return Promise.resolve({
        skillId: written.skillId,
        skillName: written.skillName,
      });
    },
    writeSkillRemoteMetadataInDaemon: (
      localId: string,
      remote: ShareRemoteMetadata,
      linkSince?: number,
      options?: { replaceOnly?: boolean },
    ) =>
      coreSkillService.writeSkillRemoteMetadata(
        localId,
        remote,
        linkSince === undefined
          ? undefined
          : loadActual<typeof SkillLinkLogModule>(
              '@canopy/core-runtime/node/catalog/skill-store/skill-link-log',
            ).skillLinkCursorAtStamp(linkSince),
        options,
      ),
    clearSkillRemoteMetadataByRemoteIdInDaemon: (remoteId: string) =>
      coreSkillService.clearSkillRemoteMetadataByRemoteId(remoteId),
    setCloudCopyConsentInDaemon: (
      localId: string,
      consent: CloudCopyConsentsModule.CloudCopyConsent,
    ) => {
      CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir()).set(
        localId,
        consent,
      );
      return Promise.resolve();
    },
    writeOrgSkillCopyInDaemon: async (
      organizationId: string,
      skillName: string,
      rawSkill: string,
    ) => {
      const dir = getSkillDir(`org:${organizationId}`, skillName);
      await fs.mkdir(dir, { recursive: true });
      await writeFileAtomically(path.join(dir, 'SKILL.md'), rawSkill, {
        durable: true,
        encoding: 'utf8',
      });
    },
    removeOrgSkillCopyInDaemon: async (
      organizationId: string,
      skillName: string,
    ) => {
      const dir = getSkillDir(`org:${organizationId}`, skillName);
      await fs.rm(dir, { recursive: true, force: true });
    },
    materializeSkillPackageInDaemon: (
      input: PackageMaterializerModule.MaterializeSkillPackageInput & {
        readonly publishGateId: string | null;
      },
      signal?: AbortSignal,
      deadlineAtMs?: number,
    ): Promise<PackageMaterializerModule.MaterializeSkillPackageResult> => {
      const { publishGateId, ...rest } = input;
      const gated: PackageMaterializerModule.MaterializeSkillPackageInput = {
        ...rest,
        ...(signal && { signal }),
        ...(publishGateId !== null && {
          beforePublish: (folders) =>
            loadActual<typeof PublishGatesModule>(
              '../skill-package-publish-gates',
            ).approvePackagePublish(publishGateId, folders),
        }),
        checkLive: (): void => {
          signal?.throwIfAborted();
          if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs)
            throw new Error('The package install deadline passed.');
        },
      };
      return callerHoldsQueue()
        ? materializeSkillPackageUnlocked(gated)
        : materializeSkillPackage(gated);
    },
    rollbackSkillPackageInDaemon: async (
      rollbackToken: string,
    ): Promise<boolean> =>
      (
        await (callerHoldsQueue()
          ? rollbackMaterializedSkillPackageUnlocked(rollbackToken)
          : rollbackMaterializedSkillPackage(rollbackToken))
      ).rolledBack,
    resetDaemonSkillWriteBridgeForTests: (): void => undefined,
  };
}
