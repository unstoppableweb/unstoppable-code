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
  SkillUpdateProgress,
  WriteRawSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type * as DaemonSkillWriteRouteModule from '../../lib/daemon-skill-write-route';

/**
 * Test-only stand-in for `lib/daemon-skill-write-route` (CAN-9911).
 *
 * Mirrors `collections/__tests__/in-process-collection-store.ts`: desktop
 * goldens whose subject is lock semantics or secret refusal run without a
 * live daemon socket, so they back the daemon write route's exports with the
 * daemon's own `core-runtime` skill-store modules in process. Resolves the
 * core-runtime modules lazily via `jest.requireActual` inside each factory
 * invocation so `jest.isolateModules` worlds share one module graph with
 * test spies on `lock-file` and `skill-service`.
 */
export function inProcessSkillWriteRouteModule(
  loadActual: typeof jest.requireActual = jest.requireActual,
): Pick<
  typeof DaemonSkillWriteRouteModule,
  | 'DAEMON_SKILL_WRITE_PLATFORMS'
  | 'selectDaemonSkillWrites'
  | 'installSkillsInDaemon'
  | 'installSkillsReportingInDaemon'
  | 'updateSkillInDaemon'
  | 'removeSkillInDaemon'
  | 'saveCustomSkillInDaemon'
  | 'checkSkillUpdatesInDaemon'
  | 'writeRawSkillInDaemon'
  | 'writeDirectRawSkillInDaemon'
  | 'writeSkillRemoteMetadataInDaemon'
  | 'clearSkillRemoteMetadataByRemoteIdInDaemon'
  | 'setCloudCopyConsentInDaemon'
  | 'clearCloudCopyConsentInDaemon'
  | 'writeOrgSkillCopyInDaemon'
  | 'removeOrgSkillCopyInDaemon'
  | 'materializeSkillPackageInDaemon'
  | 'rollbackSkillPackageInDaemon'
  | 'removeMaterializedSkillFolderInDaemon'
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
    removeMaterializedSkillFolderInStore,
    removeMaterializedSkillFolderInStoreUnlocked,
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
  // In process, main's queue and the stand-in's are one: a caller inside its
  // own turn (or behind another) takes the unlocked entry, as before.
  const callerHoldsQueue = (): boolean =>
    skillMutationPending() || skillMutationHeld();
  // The stand-in plays core-daemon, the store's owner: it recovers and migrates.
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
    updateSkillInDaemon: (
      sourceId: string,
      skillName: string,
      abort?: {
        readonly signal?: AbortSignal;
        readonly beforeCommit?: () => void;
      },
    ) => coreSkillService.updateSkill(sourceId, skillName, abort),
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
    checkSkillUpdatesInDaemon: (
      onProgress?: (progress: SkillUpdateProgress) => void,
      abort?: {
        readonly signal?: AbortSignal;
        readonly beforeCommit?: () => void;
      },
    ) => coreSkillService.checkUpdates(onProgress, abort),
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
        // As the daemon does: map main's host stamp into the store's log.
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
    clearCloudCopyConsentInDaemon: (remoteId: string) => {
      CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir()).clearByRemoteId(
        remoteId,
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
      // As the daemon does: main's gate approves before any file is copied.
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
    removeMaterializedSkillFolderInDaemon: (
      localName: string,
      files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>,
    ) =>
      callerHoldsQueue()
        ? removeMaterializedSkillFolderInStoreUnlocked(localName, files)
        : removeMaterializedSkillFolderInStore(localName, files),
    resetDaemonSkillWriteBridgeForTests: (): void => undefined,
  };
}
