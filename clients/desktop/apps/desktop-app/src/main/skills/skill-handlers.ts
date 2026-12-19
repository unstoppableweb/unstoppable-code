import {
  annotateSharedSkillInstalls,
  assertStoredSkillContext,
  filterStoredSkillContexts,
  getSharedSkillWithInstallState,
} from './skill-install-context';
import {
  toShareOperationResult,
  withShareStage,
} from '../sharing/share-operation-result';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import type {
  AnalyzeSkillCapabilityPackageRequest,
  CommitSkillCapabilityPackageRequest,
  InstallSkillCapabilityPackageRequest,
  CreateSharedSkillRequest,
  DeleteSharedSkillRequest,
  ListSharedSkillsRequest,
  SaveCustomSkillRequest,
  RecordSkillShareOriginRequest,
  SkillUpdateProgress,
  UpdateSharedSkillRequest,
  WriteRawSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { IpcMainInvokeEvent } from 'electron';
import { BrowserWindow } from 'electron';
import {
  analyzeSkillCapabilityPackage,
  cancelPackageAnalysis,
  createSubjectCapabilityPackage,
} from '../pipelines/pipeline-package-service';
import { installSkillCapabilityPackage } from './skill-package-install';
import { analyzeSkillFromDisk } from './analyze-skill-package';
import {
  getSkillDependencyReadiness,
  normalizeSkillDependencyReadinessRequest,
} from './skill-dependency-readiness';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { cloudCopyAudience } from '../cloud-copy/audience';
import { registerIpcHandler } from '../ipc/register';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import * as service from './skill-service';
import { skillLinkGeneration } from './skill-link-log';
import {
  checkSkillUpdatesThroughCore,
  fetchAvailableSkillsThroughCore,
  installSkillsThroughCore,
  listSkillFilesThroughCore,
  readSkillFileThroughCore,
  removeSkillThroughCore,
  saveCustomSkillThroughCore,
  updateSkillThroughCore,
} from '../canopy-runtime/skill-catalog-dispatch';
import {
  listDesktopPublisherSkills,
  overlayPublisherSkillInstalls,
} from './publisher-marketplace';
import { listPublisherSkills } from '../canopy-cloud/publisher-skill-catalog';
import { insertCapabilityPackageInstallIfAbsent } from '../pipelines/pipeline-package-install-store';
import { getPipelinePackageInstallStorePath } from '../lib/paths';
import { sendToWebContents } from '../lib/web-contents-send';

const SKILLS_CAPABILITY = 'skills-crud-v1';

async function assertSkillsSupported(
  credentials?: CanopyCloudCredentialContext,
): Promise<void> {
  if (credentials) {
    await assertCanopyCloudCapability(SKILLS_CAPABILITY, credentials);
  } else {
    await assertCanopyCloudCapability(SKILLS_CAPABILITY);
  }
}

async function resolveSkillShareCredentials(): Promise<{
  credentialContext: CanopyCloudCredentialContext;
  accountId: string;
}> {
  const credentialContext = await resolveCanopyCloudCredentialContext();
  const accountId = credentialContext.account?.id.trim();
  if (!accountId) {
    throw new Error('The connected account could not be identified.');
  }
  return { credentialContext, accountId };
}

/*
 * The window's skill calls a shared import makes, as owners, so App Advisor's
 * imports in Electron main make the same ones (CAN-6003).
 */

export async function loadSkillsForCaller(): Promise<
  ReturnType<typeof service.loadSkills>
> {
  const result = service.loadSkills();
  if (result.success && result.data)
    return {
      ...result,
      data: await annotateSharedSkillInstalls(
        await filterStoredSkillContexts(result.data),
      ),
    };
  return result;
}

export async function writeRawSkillForCaller(
  input: WriteRawSkillRequest,
): Promise<Awaited<ReturnType<typeof service.writeRawSkillForContext>>> {
  const result = await service.writeRawSkillForContext(input);
  refreshInvocableInventoryAfterMutation('skills:write-raw');
  return result;
}

export async function getSharedSkillForCaller(
  skillId: string,
): Promise<Awaited<ReturnType<typeof getSharedSkillWithInstallState>>> {
  await assertSkillsSupported();
  return getSharedSkillWithInstallState(skillId);
}

export async function installSkillPackageForCaller(
  request: InstallSkillCapabilityPackageRequest,
): Promise<Awaited<ReturnType<typeof installSkillCapabilityPackage>>> {
  // A public share's package endpoints are anonymous, exactly like a
  // public pipeline or automation package, so a signed-out recipient of a
  // public link gets the whole skill. Only an owned team or organization
  // package needs the account and its skills capability.
  if (request.publicShare !== true) await assertSkillsSupported();
  const result = await installSkillCapabilityPackage(request);
  refreshInvocableInventoryAfterMutation('skills:package-install');
  return result;
}

export async function recordSkillShareOriginForCaller(
  request: RecordSkillShareOriginRequest,
): Promise<void> {
  const storePath = getPipelinePackageInstallStorePath();
  const owner = { kind: 'skill' as const, localId: request.localId };
  await insertCapabilityPackageInstallIfAbsent(storePath, {
    owner,
    originExternalId: request.originExternalId,
    pipelineContentHash: request.contentHash,
    distributionMode: 'definition_only',
    installedAt: new Date().toISOString(),
  });
}

export function registerSkillHandlers(): void {
  // CAN-9911: main's own windows read the public rows from core-daemon.
  registerIpcHandler(SKILLS_CHANNELS.MARKETPLACE_LIST, async (event) =>
    (await ownWindow(event))
      ? overlayPublisherSkillInstalls(
          await (
            await import('../lib/daemon-skill-catalog-route')
          ).listWindowPublisherSkills(listPublisherSkills),
        )
      : listDesktopPublisherSkills(),
  );
  const progressFor = (
    event: IpcMainInvokeEvent,
  ): ((progress: SkillUpdateProgress) => void) => {
    return (progress) => {
      sendToWebContents(
        event.sender,
        SKILLS_CHANNELS.UPDATE_PROGRESS,
        progress,
      );
    };
  };

  async function ownWindow(event: IpcMainInvokeEvent): Promise<boolean> {
    if (!event?.sender || !event.senderFrame) return false;
    const { isRemoteBridgeSender } =
      await import('../remote-control/host/bridge-window');
    return (
      event.senderFrame === event.sender.mainFrame &&
      !event.sender.isDestroyed() &&
      !isRemoteBridgeSender(event.sender) &&
      !!BrowserWindow.fromWebContents(event.sender)
    );
  }
  registerIpcHandler(SKILLS_CHANNELS.LOAD, async (event) =>
    (await ownWindow(event))
      ? (await import('../lib/daemon-skill-catalog-route')).loadWindowSkills(
          loadSkillsForCaller,
        )
      : loadSkillsForCaller(),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.FETCH_AVAILABLE,
    (_event, source: string) => fetchAvailableSkillsThroughCore(source),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.INSTALL,
    (_event, source: string, skillNames: string[]) =>
      installSkillsThroughCore(source, skillNames),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.REMOVE,
    async (_event, sourceId: string, skillName: string) => {
      const result = await removeSkillThroughCore(sourceId, skillName);
      // Removed for every harness, so its install record goes (CAN-6817).
      if (result.success) {
        const { forgetItemHarnessInstalls } =
          await import('../plugins/harness-install-runtime');
        await forgetItemHarnessInstalls({ kind: 'skill', sourceId, skillName });
      }
      return result;
    },
  );
  registerIpcHandler(
    SKILLS_CHANNELS.UPDATE,
    (_event, sourceId: string, skillName: string) =>
      updateSkillThroughCore(sourceId, skillName),
  );
  registerIpcHandler(SKILLS_CHANNELS.CHECK_UPDATES, (event) =>
    checkSkillUpdatesThroughCore(progressFor(event)),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.READ_CONTENT,
    async (event, sourceId: string, skillName: string) => {
      const inProcess = async (): Promise<
        ReturnType<typeof service.readSkillContent>
      > => {
        await assertStoredSkillContext(`${sourceId}/${skillName}`);
        return service.readSkillContent(sourceId, skillName);
      };
      return (await ownWindow(event))
        ? (await import('../lib/daemon-skill-catalog-route')).readWindowSkill(
            { sourceId, skillName },
            inProcess,
          )
        : inProcess();
    },
  );
  registerIpcHandler(
    SKILLS_CHANNELS.LIST_FILES,
    (_event, sourceId: string, skillName: string) =>
      listSkillFilesThroughCore(sourceId, skillName),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.READ_FILE,
    (_event, sourceId: string, skillName: string, filePath: string) =>
      readSkillFileThroughCore(sourceId, skillName, filePath),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SAVE_CUSTOM,
    (_event, payload: SaveCustomSkillRequest) =>
      saveCustomSkillThroughCore(payload),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.READ_RAW,
    async (event, skillId: string) =>
      (await ownWindow(event))
        ? (
            await import('../lib/daemon-skill-catalog-route')
          ).readWindowRawSkill(skillId, () => service.readRawSkill(skillId))
        : service.readRawSkill(skillId),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.WRITE_RAW,
    (_event, input: WriteRawSkillRequest) => writeRawSkillForCaller(input),
  );
  // CAN-9911 S2: through core-daemon; main keeps the checks and fallback.
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_LIST,
    async (event, request: ListSharedSkillsRequest) =>
      (
        await import('../lib/daemon-skill-shared-route')
      ).listSharedSkillsViaDaemon(event, request),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_GET,
    async (event, skillId: string) =>
      (
        await import('../lib/daemon-skill-shared-route')
      ).getSharedSkillViaDaemon(event, skillId),
  );
  // CAN-10540: create and update through core-daemon; main keeps the access
  // stage, its checks before the send, the fallback and the local link.
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_CREATE,
    (event, request: CreateSharedSkillRequest) =>
      toShareOperationResult(async () => {
        // Before the skill is read by name, so its link follows a rename.
        const linkSince = skillLinkGeneration();
        const credentials = await withShareStage('access', async () => {
          const resolved = request.sourceSkillId
            ? await resolveSkillShareCredentials()
            : undefined;
          await assertSkillsSupported(resolved?.credentialContext);
          return resolved;
        });
        const detail = await (
          await import('../lib/daemon-skill-shared-route')
        ).createSharedSkillViaDaemon(event, request, credentials);
        // A cloud that predates the create's audience precondition can answer
        // a share that named its audience with an identical skill shared more
        // widely; it is never linked, and fails as the cloud would (CAN-7037).
        if (
          request.expectedAudience !== undefined &&
          cloudCopyAudience({
            shareScope: detail.shareScope,
            public: detail.publicShare !== null,
          }) !== request.expectedAudience
        )
          throw new CanopyCloudClientError(
            'http-error',
            'This skill is already in your cloud account, shared with more people than this share would be.',
            409,
            'audience_changed',
          );
        const { sourceSkillId } = request;
        if (sourceSkillId && credentials && detail.canUpdate) {
          // Skill creation is content-addressed and can return an older,
          // deduplicated row. A failed local write therefore cannot safely
          // compensate by deleting the returned remote id; the share landed.
          await withShareStage('finish', () =>
            service.writeSkillRemoteMetadata(
              sourceSkillId,
              {
                accountId: credentials.accountId,
                remoteId: detail.id,
                contentHash: detail.contentHash,
                shareScope: detail.shareScope,
                sharedAt: detail.updatedAt,
              },
              linkSince,
            ),
          );
        }
        return detail;
      }),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_UPDATE,
    (event, request: UpdateSharedSkillRequest) =>
      toShareOperationResult(async () => {
        const linkSince = skillLinkGeneration();
        const credentials = await withShareStage('access', async () => {
          const resolved = request.sourceSkillId
            ? await resolveSkillShareCredentials()
            : undefined;
          await assertSkillsSupported(resolved?.credentialContext);
          return resolved;
        });
        const detail = await (
          await import('../lib/daemon-skill-shared-route')
        ).updateSharedSkillViaDaemon(event, request, credentials);
        const { sourceSkillId } = request;
        if (sourceSkillId && credentials) {
          // The update has landed; only storing its local link can fail here.
          await withShareStage('finish', () =>
            service.writeSkillRemoteMetadata(
              sourceSkillId,
              {
                accountId: credentials.accountId,
                remoteId: detail.id,
                contentHash: detail.contentHash,
                shareScope: detail.shareScope,
                sharedAt: detail.updatedAt,
              },
              linkSince,
            ),
          );
        }
        return detail;
      }),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_DELETE,
    // CAN-10540: through core-daemon; main keeps the checks, the fallback and
    // its installed copies' links.
    async (event, request: DeleteSharedSkillRequest) => {
      await (
        await import('../lib/daemon-skill-shared-route')
      ).deleteSharedSkillViaDaemon(event, request.skillId);
      await service.clearSkillRemoteMetadataByRemoteId(request.skillId);
    },
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_PUBLISH_PUBLIC,
    async (event, skillId: string) =>
      (
        await import('../lib/daemon-skill-shared-route')
      ).publishSkillPublicShareViaDaemon(event, skillId),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.SHARED_REVOKE_PUBLIC,
    async (event, skillId: string) =>
      (
        await import('../lib/daemon-skill-shared-route')
      ).revokeSkillPublicShareViaDaemon(event, skillId),
  );

  // ---- Capability package -------------------------------------------------
  //
  // Analysis is local work over the skill folder and the invocable inventory,
  // so it deliberately does NOT assert the cloud capability: a publisher can
  // review what would travel before deciding to share. The commit uploads
  // blobs and does assert it.
  // The analysis reads the named skill's SKILL.md itself; the renderer's
  // copy must be that same file (CAN-6403).
  registerIpcHandler(
    SKILLS_CHANNELS.PACKAGE_ANALYZE,
    (_event, request: AnalyzeSkillCapabilityPackageRequest) =>
      analyzeSkillFromDisk(request, {
        readRawSkill: service.readRawSkill,
        analyze: analyzeSkillCapabilityPackage,
      }),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.PACKAGE_CANCEL_ANALYSIS,
    (_event, analysisId: string) => cancelPackageAnalysis(analysisId),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.PACKAGE_INSTALL,
    (_event, request: InstallSkillCapabilityPackageRequest) =>
      installSkillPackageForCaller(request),
  );
  // Local-only, like analysis: a recipient sees what a shared skill needs on
  // this machine before deciding to install it, signed in or not.
  registerIpcHandler(
    SKILLS_CHANNELS.DEPENDENCY_READINESS,
    async (event, request: unknown) => {
      const normalized = normalizeSkillDependencyReadinessRequest(request);
      return (await ownWindow(event))
        ? (
            await import('../lib/daemon-skill-catalog-route')
          ).readWindowSkillDependencies(normalized, () =>
            getSkillDependencyReadiness(normalized),
          )
        : getSkillDependencyReadiness(normalized);
    },
  );
  registerIpcHandler(
    SKILLS_CHANNELS.PACKAGE_COMMIT,
    (event, request: CommitSkillCapabilityPackageRequest) =>
      toShareOperationResult(async () => {
        await assertSkillsSupported();
        return createSubjectCapabilityPackage(request, () =>
          BrowserWindow.fromWebContents(event.sender),
        );
      }, 'prepare'),
  );
  registerIpcHandler(
    SKILLS_CHANNELS.RECORD_SHARE_ORIGIN,
    (_event, request: RecordSkillShareOriginRequest) =>
      recordSkillShareOriginForCaller(request),
  );
}
