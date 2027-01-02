import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type {
  CanopyCloudAccountPublicState,
  DeepLinkResolveShareResponse,
  DeepLinkShareOpenEvent,
  PublicShareSnapshot,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type {
  CollectionConfig,
  InstallCollectionCapabilityPackageResult,
} from '@canopy/desktop-shared/types/collections';
import type { PipelinePackageReadiness } from '@canopy/execution-engine/types/pipeline';
import {
  linkRecordedError,
  recordedErrorOf,
  recordSurfacedError,
} from '@canopy/ui-shared/lib';
import {
  formatPipelinePackageInstalledStatus,
  formatPipelinePackageTransferLabel,
} from '@canopy/ui-shared/lib/pipeline-package-display';
import {
  CUSTOM_SKILL_SOURCE_ID,
  findInstalledSkillByContentHash,
  describeSharedSkillImportNotice,
  importSharedSkill,
  lookupInstalledSharedSkill,
  sharedSkillReceiptsEnforced,
  sharedSkillWriteFailureCode,
  type InstalledSharedSkillTarget,
} from '@/lib/sharedSkillImport';
import { extractIpcErrorMessage } from '@/lib/errors';
import { modelPresetErrorMessage } from '@/lib/modelPresetErrors';
import { shareInstallRefusalMessage } from '@canopy/ui-app/sharing';
import { findInstalledPipelineByContent } from '@/lib/publicShareInstallState';
import { findInstalledAutomationByOrigin } from '@/lib/publicAutomationInstallState';
import { buildSkillStarterPrompt } from '@/lib/publicShareExamplePrompt';
import { stageSkillStarterPrompt } from '@/lib/publicShareTryNowStaging';
import {
  insertSkillInvocation,
  watchShareChatTarget,
  type ShareChatInsertOutcome,
  type ShareChatTarget,
} from './shareChatTarget';
import {
  enablePluginInChat,
  watchPluginChatTarget,
  type PluginChatEnableOutcome,
} from './pluginChatTarget';
import { parseSkillSource } from '@/lib/skillFrontmatter';
import { formatUnresolvedCapabilitiesNotice } from '@/lib/unresolvedCapabilities';
import { tryParseAndValidateYaml } from '@/lib/pipeline-yaml';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  isConnectedNonGuest,
  useCloudConnectGateStore,
} from '@/stores/cloudConnectGateStore';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { readCanopyCloudAccountChangeReason } from '@/lib/canopyCloudAccountChange';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openInstalledResult } from './installReveal';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  findInstalledSharedPluginTarget,
  installSharedPluginRefWithOutcome,
} from '@/lib/publicSharePluginInstall';
import {
  isShareInstallEntity,
  shareInstallPluginAlreadyAvailableStatus,
  shareInstallPluginInstalledStatus,
} from '@canopy/ui-app/sharing/share-install-copy';
import { resolveSharedCollectionImport } from '@/lib/sharedCollectionImport';
import {
  summarizeSharedCollectionInstall,
  type SharedCollectionMemberFailure,
  type SharedCollectionUnavailableItem,
} from '@canopy/desktop-shared/lib/shared-import/shared-collection-import';
import { shareLandingErrorCopy } from './shareLandingErrorCopy';

const SKILLS_CHANGED_EVENT = 'canopy:skills-changed';

const PACKAGE_UPGRADE_REQUIRED_MESSAGE =
  'This shared workflow includes dependencies that this version cannot install. Update the desktop app to continue.';
const DEFINITION_ONLY_INSTALLED_STATUS =
  'Workflow definition installed without dependencies.';

type ResolveFailure = Extract<
  DeepLinkResolveShareResponse,
  { ok: false }
>['reason'];

function recoversWithAccount(reason: ResolveFailure): boolean {
  return reason === 'sign-in-required' || reason === 'not-a-member';
}

function accountIdentity(
  account: CanopyCloudAccountPublicState | null,
): string | null {
  if (account !== null && account.read !== undefined && account.read !== 'ok')
    return null;
  if (!isConnectedNonGuest(account)) return 'signed-out';
  return `${account?.account?.id ?? ''}:${account?.serverApiKeyId ?? ''}:${account?.updatedAt ?? ''}`;
}

export type PublicShareLandingPhase =
  | { phase: 'loading' }
  | {
      phase: 'error';
      reason: ResolveFailure;
      organization?: { id: string; name: string };
    }
  | { phase: 'ready'; snapshot: PublicShareSnapshot };

export interface PublicShareSkillReplacement {
  expectedLocalContentHash: string;
  expectedSourceContentHash: string;
  expectedSourcePackageDigest?: string;
  locallyEdited: boolean;
}

export type PublicShareInstalledTarget =
  | {
      entity: 'skill';
      sourceId: string;
      skillName: string;
      updateAvailable?: boolean;
      replacement?: PublicShareSkillReplacement;
    }
  | {
      entity: 'pipeline';
      pipelineId: string;
      packageDigest?: string;
      updateAvailable?: boolean;
    }
  | {
      entity: 'plugin';
      marketplaceId: string;
      pluginName: string;
      entryId: string;
    }
  | { entity: 'agent'; agentId: string }
  | { entity: 'workspace'; projectId: string }
  | { entity: 'collection'; collectionId: string }
  | {
      entity: 'automation';
      activityId: string;
      updateAvailable?: boolean;
    };

export interface PublicShareInstallResult {
  target: PublicShareInstalledTarget;
  status: string;
  partial: boolean;
  unavailable: SharedCollectionUnavailableItem[];
}

export interface PublicShareLanding {
  state: PublicShareLandingPhase;
  snapshot: PublicShareSnapshot | null;
  detecting: boolean;
  verificationError: string;
  needsRefresh: boolean;
  refresh: () => void;
  installed: PublicShareInstalledTarget | null;
  mayHaveOtherCopy: boolean;
  installing: boolean;
  installError: string;
  recordedInstallError: string;
  uninstalling: boolean;
  uninstallErrorRecorded: boolean;
  installProgress: string;
  installStatus: string;
  installUnavailable: SharedCollectionUnavailableItem[];
  agentReadiness: PipelinePackageReadiness | null;
  agentReadinessLoading: boolean;
  agentReviewLoading: boolean;
  workspaceReadiness: PipelinePackageReadiness | null;
  workspaceReadinessLoading: boolean;
  install: () => Promise<PublicShareInstallResult | null>;
  tryNow: (onNavigate?: () => void) => void;
  insertInChat: (
    installed: PublicShareInstalledTarget,
    target: ShareChatTarget,
  ) => Promise<ShareChatInsertOutcome>;
  turnOnInChat: (
    installed: PublicShareInstalledTarget,
    target: ShareChatTarget,
  ) => Promise<PluginChatEnableOutcome>;
  manage: (onNavigate?: () => void) => void;
  uninstall: () => Promise<boolean>;
  installReview: {
    entity: 'automation';
    externalId: string;
    staleActivity?: ScheduledActivity;
  } | null;
  openingInstallReview: boolean;
  closeInstallReview: () => void;
  completeInstallReview: (activityId: string) => void;
  retryResolve: () => void;
  signIn: () => void;
  switchAccount: () => void;
  switchOrganization: () => void;
}

const SKILL_COPY_MISSING_MESSAGE =
  'Your installed copy of this skill is missing. Restore it, then try again.';
const SKILL_COPY_UNVERIFIED_MESSAGE =
  'Your installed copy of this skill could not be checked. Try again.';
const AGENT_CHANGED_MESSAGE =
  'This model preset changed while you were reviewing it. Refresh and review it again.';

export interface InAppAgentRevision {
  readonly contentHash: string;
  readonly packageDigest?: string | null;
}

const inAppAgentRevisions = new Map<
  string,
  { revision: InAppAgentRevision; accountEpoch: number }
>();

export function openInAppAgentInstall(
  link: DeepLinkShareOpenEvent,
  revision: InAppAgentRevision | null,
): void {
  if (revision === null) inAppAgentRevisions.delete(link.externalId);
  else
    inAppAgentRevisions.set(link.externalId, {
      revision,
      accountEpoch: useWorkspaceContextStore.getState().accountEpoch,
    });
  useNavigationStore.getState().openShareInstall(link, 'in-app');
}

export function isClickedAgentRevision(
  link: DeepLinkShareOpenEvent,
  snapshot: PublicShareSnapshot,
): boolean {
  const clicked = inAppAgentRevisions.get(link.externalId);
  if (
    snapshot.entity !== 'agent' ||
    clicked === undefined ||
    clicked.accountEpoch !== useWorkspaceContextStore.getState().accountEpoch
  )
    return false;
  const { revision } = clicked;
  return (
    snapshot.contentHash === revision.contentHash &&
    (snapshot.package?.digest ?? null) === (revision.packageDigest ?? null) &&
    !(snapshot.package?.resources ?? []).some(
      ({ executableFiles }) => (executableFiles?.length ?? 0) > 0,
    )
  );
}

export function forgetClickedAgentRevision(link: DeepLinkShareOpenEvent): void {
  inAppAgentRevisions.delete(link.externalId);
}

class InstalledStateUnverifiedError extends Error {}

async function detectInstalled(
  snapshot: PublicShareSnapshot,
  audience?: DeepLinkShareOpenEvent['audience'],
  skillTarget?: InstalledSharedSkillTarget,
): Promise<PublicShareInstalledTarget | null> {
  if (
    skillTarget &&
    (snapshot.entity !== 'skill' ||
      snapshot.scopedShare !== true ||
      !sharedSkillReceiptsEnforced())
  )
    throw new InstalledStateUnverifiedError(SKILL_COPY_UNVERIFIED_MESSAGE);
  if (snapshot.entity === 'bot') return null;
  if (snapshot.entity === 'automation') {
    const { activities } = await window.api.automations.list();
    const scoped = audience === 'TEAM' || audience === 'ORGANIZATION';
    const sourceKind =
      snapshot.sourceKind === 'curated'
        ? 'curated'
        : scoped
          ? 'shared'
          : 'public';
    const found = findInstalledAutomationByOrigin(
      activities,
      {
        sourceKind,
        remoteId: snapshot.externalId,
      },
      snapshot.contentHash,
    );
    return found
      ? {
          entity: 'automation',
          activityId: found.activityId,
          updateAvailable: found.updateAvailable,
        }
      : null;
  }
  if (snapshot.entity === 'skill' && snapshot.scopedShare === true) {
    if (sharedSkillReceiptsEnforced()) {
      const lookup = {
        id: snapshot.sourceRemoteId ?? snapshot.externalId,
        rawSkill: snapshot.rawSkill,
        contentHash: snapshot.contentHash,
        ...(snapshot.distributionMode !== undefined
          ? { distributionMode: snapshot.distributionMode }
          : {}),
        ...(snapshot.package !== undefined
          ? { package: snapshot.package }
          : {}),
      };
      const found = skillTarget
        ? await lookupInstalledSharedSkill(lookup, skillTarget)
        : await lookupInstalledSharedSkill(lookup);
      if (found.status === 'absent') return null;
      if (found.status === 'missing-copy')
        throw new InstalledStateUnverifiedError(SKILL_COPY_MISSING_MESSAGE);
      if (found.status === 'unverified')
        throw new InstalledStateUnverifiedError(SKILL_COPY_UNVERIFIED_MESSAGE);
      return {
        entity: 'skill',
        sourceId: found.sourceId,
        skillName: found.skillName,
        ...(found.updateAvailable
          ? {
              updateAvailable: true,
              replacement: {
                expectedLocalContentHash: found.localContentHash,
                expectedSourceContentHash: found.sourceContentHash,
                ...(snapshot.package !== undefined
                  ? { expectedSourcePackageDigest: snapshot.package.digest }
                  : {}),
                locallyEdited: found.locallyEdited,
              },
            }
          : {}),
      };
    }
  }
  if (snapshot.entity === 'skill') {
    const found = await findInstalledSkillByContentHash(snapshot.contentHash);
    if (
      found &&
      snapshot.publisher &&
      snapshot.distributionMode === 'package'
    ) {
      const catalog = await window.skills.listMarketplace();
      if (
        !catalog.some(
          (skill) =>
            skill.externalId === snapshot.externalId &&
            skill.installedSkillName === found.skillName &&
            skill.installedPackageDigest === snapshot.package?.digest,
        )
      )
        return null;
    }
    return found
      ? {
          entity: 'skill',
          sourceId: found.sourceId,
          skillName: found.skillName,
        }
      : null;
  }
  if (snapshot.entity === 'plugin') {
    return findInstalledSharedPluginTarget(snapshot.ref);
  }
  if (snapshot.entity === 'workspace') {
    const projects = await window.api.chatProject
      .list()
      .catch((error: unknown) => {
        reportClientAppError(error);
        throw new InstalledStateUnverifiedError(
          'Could not check for an installed copy of this project. Try again.',
        );
      });
    const found = projects.projects.find(
      (project) =>
        project.installedFromTemplateExternalId === snapshot.externalId &&
        project.installedFromTemplateContentHash !== undefined,
    );
    return found ? { entity: 'workspace', projectId: found.id } : null;
  }
  if (snapshot.entity === 'agent') {
    if (snapshot.sourceRemoteId) {
      const { agents } = await window.agents.list();
      const found = agents.find(
        (agent) =>
          agent.importedFromRemoteId === snapshot.sourceRemoteId &&
          agent.remoteId === snapshot.sourceRemoteId &&
          agent.remoteContentHash === snapshot.contentHash &&
          agent.importedContentHash !== undefined &&
          agent.contentHash === agent.importedContentHash,
      );
      return found ? { entity: 'agent', agentId: found.id } : null;
    }
    const found = await window.agents.detectPublic({
      agent: snapshot.agent,
      externalId: snapshot.externalId,
      contentHash: snapshot.contentHash,
      ...(snapshot.package ? { package: snapshot.package } : {}),
    });
    return found ? { entity: 'agent', agentId: found.id } : null;
  }
  if (snapshot.entity === 'collection') {
    const index = await window.collections.loadIndex();
    for (const row of index) {
      const collection = await window.collections.loadCollection(row.id);
      const source = collection?.sharedSource;
      if (
        collection &&
        source?.remoteId === snapshot.externalId &&
        (source.contentHash === undefined ||
          source.contentHash === snapshot.contentHash)
      ) {
        return { entity: 'collection', collectionId: collection.id };
      }
    }
    return null;
  }
  const found = await findInstalledPipelineByContent(
    snapshot.rawPipeline,
    snapshot.distributionMode === 'package'
      ? snapshot.package?.digest
      : undefined,
    snapshot.externalId,
    snapshot.contentHash,
  );
  if (!found) return null;
  return {
    entity: 'pipeline',
    pipelineId: found.pipelineId,
    ...(found.installedPackageDigest
      ? { packageDigest: found.installedPackageDigest }
      : {}),
    ...(found.updateAvailable !== undefined
      ? { updateAvailable: found.updateAvailable }
      : {}),
  };
}

async function hasOtherLocalAgentCopy(
  snapshot: Extract<PublicShareSnapshot, { entity: 'agent' }>,
): Promise<boolean> {
  const { agents } = await window.agents.list();
  const remoteId = snapshot.sourceRemoteId;
  return agents.some((agent) =>
    remoteId !== undefined
      ? agent.importedFromRemoteId === remoteId || agent.remoteId === remoteId
      : agent.publicShareExternalId === snapshot.externalId,
  );
}

function referencesGitHubPackages(
  snapshot: Extract<PublicShareSnapshot, { entity: 'agent' }>,
): boolean {
  return snapshot.agent.plugins.some((ref) => {
    switch (ref.type) {
      case 'skill':
        return ref.source.type === 'github';
      case 'plugin':
      case 'claude_plugin':
        return ref.marketplace.type === 'github';
      case 'codex_plugin':
        return true;
    }
  });
}

async function detectInstalledState(
  snapshot: PublicShareSnapshot,
  audience?: DeepLinkShareOpenEvent['audience'],
  skillTarget?: InstalledSharedSkillTarget,
): Promise<{
  installed: PublicShareInstalledTarget | null;
  mayHaveOtherCopy: boolean;
}> {
  if (snapshot.entity !== 'agent') {
    return {
      installed: await detectInstalled(snapshot, audience, skillTarget),
      mayHaveOtherCopy: false,
    };
  }
  try {
    const installed = await detectInstalled(snapshot, audience, skillTarget);
    return {
      installed,
      mayHaveOtherCopy:
        installed === null &&
        (referencesGitHubPackages(snapshot) ||
          (await hasOtherLocalAgentCopy(snapshot))),
    };
  } catch (error) {
    reportClientAppError(error);
    return { installed: null, mayHaveOtherCopy: true };
  }
}

function isPackageSnapshot(snapshot: PublicShareSnapshot): snapshot is Extract<
  PublicShareSnapshot,
  { entity: 'pipeline' }
> & {
  distributionMode: 'package';
} {
  return (
    snapshot.entity === 'pipeline' && snapshot.distributionMode === 'package'
  );
}

export interface PublicShareLandingOptions {
  skillTarget?: InstalledSharedSkillTarget;
  reportHandoffEvents?: boolean;
  onAutoNavigate?: () => void;
}

export function usePublicShareLanding(
  link: DeepLinkShareOpenEvent,
  options?: PublicShareLandingOptions,
): PublicShareLanding {
  const contextGeneration = useWorkspaceContextStore(
    (store) => store.appliedGeneration,
  );
  const reviewGenerationRef = useRef(0);
  const [state, setState] = useState<PublicShareLandingPhase>({
    phase: 'loading',
  });
  const [detecting, setDetecting] = useState(false);
  const [verificationError, setVerificationError] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const [installed, setInstalledState] =
    useState<PublicShareInstalledTarget | null>(null);
  const [mayHaveOtherCopy, setMayHaveOtherCopy] = useState(false);
  const installedRef = useRef<PublicShareInstalledTarget | null>(null);
  const setInstalled = useCallback(
    (target: PublicShareInstalledTarget | null): void => {
      installedRef.current = target;
      setInstalledState(target);
    },
    [],
  );
  const [installing, setInstalling] = useState(false);
  const installInFlightRef = useRef(false);
  const refresh = useCallback((): void => {
    if (installInFlightRef.current) return;
    setRefreshCount((count) => count + 1);
  }, []);
  const insertInFlightRef = useRef(false);
  const consumedInsertRef = useRef<PublicShareInstalledTarget | null>(null);
  const [installError, setInstallError] = useState('');
  const [recordedInstallError, setRecordedInstallError] = useState('');
  const [uninstalling, setUninstalling] = useState(false);
  const [uninstallErrorRecorded, setUninstallErrorRecorded] = useState(false);
  const uninstallInFlightRef = useRef(false);
  const [installProgress, setInstallProgress] = useState('');
  const [installStatus, setInstallStatus] = useState('');
  const [installUnavailable, setInstallUnavailable] = useState<
    SharedCollectionUnavailableItem[]
  >([]);
  const [agentReadiness, setAgentReadiness] =
    useState<PipelinePackageReadiness | null>(null);
  const [agentReadinessLoading, setAgentReadinessLoading] = useState(false);
  const [agentReviewLoading, setAgentReviewLoading] = useState(false);
  const reviewedSharedAgentRef = useRef<{
    agentId: string;
    reviewed: Promise<
      Awaited<ReturnType<typeof window.agents.inspectImport>>['agent']
    >;
  } | null>(null);
  const [workspaceReadiness, setWorkspaceReadiness] =
    useState<PipelinePackageReadiness | null>(null);
  const [workspaceReadinessLoading, setWorkspaceReadinessLoading] =
    useState(false);
  const [installReview, setInstallReview] = useState<{
    entity: 'automation';
    externalId: string;
    staleActivity?: ScheduledActivity;
  } | null>(null);
  const [resolveAttempt, setResolveAttempt] = useState(0);
  const resolvingRef = useRef(true);
  const [watchingAccount, setWatchingAccount] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  const reportHandoffEvents = options?.reportHandoffEvents === true;
  const reportHandoff = useCallback(
    (
      event: Parameters<typeof window.api.deepLinkReportHandoffEvent>[0],
    ): void => {
      if (!reportHandoffEvents) return;
      try {
        void window.api
          .deepLinkReportHandoffEvent(event)
          .catch(() => undefined);
      } catch {}
    },
    [reportHandoffEvents],
  );

  const resolveRequest = useMemo(
    () => ({
      entity: link.entity,
      externalId: link.externalId,
      ...(link.automationSource !== undefined
        ? { automationSource: link.automationSource }
        : {}),
      ...(link.audience !== undefined ? { audience: link.audience } : {}),
      ...(link.packageVersion !== undefined
        ? { packageVersion: link.packageVersion }
        : {}),
      ...(link.expectedPipelineContentHash !== undefined
        ? { expectedPipelineContentHash: link.expectedPipelineContentHash }
        : {}),
      ...(link.expectedDistributionMode !== undefined
        ? { expectedDistributionMode: link.expectedDistributionMode }
        : {}),
      ...(link.expectedPackageDigest !== undefined
        ? { expectedPackageDigest: link.expectedPackageDigest }
        : {}),
      ...(link.expectedCollectionContentHash !== undefined
        ? {
            expectedCollectionContentHash: link.expectedCollectionContentHash,
          }
        : {}),
      ...(link.expectedWorkspaceTemplateContentHash !== undefined
        ? {
            expectedWorkspaceTemplateContentHash:
              link.expectedWorkspaceTemplateContentHash,
          }
        : {}),
      ...(link.expectedAutomationContentHash !== undefined
        ? {
            expectedAutomationContentHash: link.expectedAutomationContentHash,
          }
        : {}),
    }),
    [
      link.audience,
      link.automationSource,
      link.entity,
      link.externalId,
      link.packageVersion,
      link.expectedCollectionContentHash,
      link.expectedPipelineContentHash,
      link.expectedDistributionMode,
      link.expectedPackageDigest,
      link.expectedWorkspaceTemplateContentHash,
      link.expectedAutomationContentHash,
    ],
  );
  const skillTargetSourceId = options?.skillTarget?.sourceId;
  const skillTargetName = options?.skillTarget?.skillName;
  const recovery = useMemo(
    (): {
      request: typeof resolveRequest;
      skillTarget: InstalledSharedSkillTarget | undefined;
      active: boolean;
      watching: boolean;
      identity: string | null;
      read: number;
      revision: number;
    } => ({
      request: resolveRequest,
      skillTarget:
        skillTargetSourceId !== undefined && skillTargetName !== undefined
          ? { sourceId: skillTargetSourceId, skillName: skillTargetName }
          : undefined,
      active: true,
      watching: false,
      identity: null,
      read: 0,
      revision: 0,
    }),
    [resolveRequest, skillTargetSourceId, skillTargetName],
  );
  useEffect(() => {
    recovery.active = true;
    setWatchingAccount(false);
    return (): void => {
      recovery.active = false;
    };
  }, [recovery]);

  useEffect(() => {
    const recheck = (): void => {
      if (installInFlightRef.current || uninstallInFlightRef.current) return;
      setRefreshCount((count) => count + 1);
    };
    window.addEventListener(SKILLS_CHANGED_EVENT, recheck);
    return (): void =>
      window.removeEventListener(SKILLS_CHANGED_EVENT, recheck);
  }, []);

  useEffect(() => {
    reviewGenerationRef.current += 1;
    let cancelled = false;
    const revision = recovery.revision;
    const isCurrent = (): boolean =>
      !cancelled && recovery.active && revision === recovery.revision;
    resolvingRef.current = true;
    setState({ phase: 'loading' });
    setInstalled(null);
    setMayHaveOtherCopy(false);
    setDetecting(false);
    setVerificationError('');
    setNeedsRefresh(false);
    setInstallError('');
    setRecordedInstallError('');
    setUninstallErrorRecorded(false);
    setInstallProgress('');
    setInstallStatus('');
    setInstallUnavailable([]);
    setAgentReadiness(null);
    setAgentReadinessLoading(false);
    reviewedSharedAgentRef.current = null;
    setAgentReviewLoading(false);
    setWorkspaceReadiness(null);
    setWorkspaceReadinessLoading(false);
    void window.api
      .deepLinkResolveShare(recovery.request)
      .then(async (result): Promise<void> => {
        if (!isCurrent()) return;
        resolvingRef.current = false;
        if (!result.ok) {
          setState(
            result.reason === 'context-mismatch'
              ? {
                  phase: 'error',
                  reason: result.reason,
                  organization: result.organization,
                }
              : { phase: 'error', reason: result.reason },
          );
          recovery.watching = recoversWithAccount(result.reason);
          setWatchingAccount(recovery.watching);
          return;
        }
        recovery.watching = false;
        setWatchingAccount(false);
        setState({ phase: 'ready', snapshot: result.snapshot });
        if (
          result.snapshot.entity === 'agent' &&
          result.snapshot.sourceRemoteId
        ) {
          const agentId = result.snapshot.sourceRemoteId;
          const reviewed = window.agents
            .inspectImport(agentId)
            .then((review) => review.agent);
          reviewedSharedAgentRef.current = { agentId, reviewed };
          setAgentReviewLoading(true);
          void reviewed
            .catch(() => undefined)
            .finally(() => {
              if (isCurrent()) setAgentReviewLoading(false);
            });
        }
        if (
          result.snapshot.entity === 'agent' &&
          result.snapshot.distributionMode === 'package' &&
          result.snapshot.package
        ) {
          const agentSnapshot = result.snapshot;
          const agentPackage = agentSnapshot.package;
          if (!agentPackage) return;
          setAgentReadinessLoading(true);
          void window.agents
            .inspectPublic({
              agent: agentSnapshot.agent,
              externalId: agentSnapshot.externalId,
              contentHash: agentSnapshot.contentHash,
              package: agentPackage,
            })
            .then((readiness) => {
              if (isCurrent()) setAgentReadiness(readiness);
            })
            .catch(() => {
              if (!isCurrent()) return;
              setAgentReadiness({
                status: 'ready',
                distributionMode: 'package',
                requirements: agentPackage.environmentRequirements.map(
                  (requirement) => ({
                    ...requirement,
                    status: 'unknown' as const,
                    detail: 'Availability could not be verified automatically.',
                  }),
                ),
                includedResources: agentPackage.resources.map(
                  ({ id, displayName, kind, executableFiles }) => ({
                    id,
                    displayName,
                    kind,
                    ...(executableFiles ? { executableFiles } : {}),
                  }),
                ),
              });
            })
            .finally(() => {
              if (isCurrent()) setAgentReadinessLoading(false);
            });
        }
        if (result.snapshot.entity === 'workspace') {
          const packages = [
            ...(result.snapshot.package ? [result.snapshot.package] : []),
            ...(result.snapshot.skillPackages ?? []).map(
              (entry) => entry.package,
            ),
          ];
          if (packages.length > 0) {
            setWorkspaceReadinessLoading(true);
            void window.api.chatProject
              .inspectTemplateCapabilityPackages({ packages })
              .then((readiness) => {
                if (isCurrent()) setWorkspaceReadiness(readiness);
              })
              .catch(() => {
                if (!isCurrent()) return;
                setWorkspaceReadiness({
                  status: 'ready',
                  distributionMode: 'package',
                  requirements: packages
                    .flatMap((item) => item.environmentRequirements)
                    .map((requirement) => ({
                      ...requirement,
                      status: 'unknown' as const,
                      detail:
                        'Availability could not be verified automatically.',
                    })),
                });
              })
              .finally(() => {
                if (isCurrent()) setWorkspaceReadinessLoading(false);
              });
          }
        }
        const detection = reviewGenerationRef.current;
        const isCurrentDetection = (): boolean =>
          isCurrent() && detection === reviewGenerationRef.current;
        setDetecting(true);
        try {
          const found = await detectInstalledState(
            result.snapshot,
            recovery.request.audience,
            recovery.skillTarget,
          );
          if (isCurrentDetection()) {
            setInstalled(found.installed);
            setMayHaveOtherCopy(found.mayHaveOtherCopy);
          }
        } catch (error) {
          if (
            isCurrentDetection() &&
            error instanceof InstalledStateUnverifiedError
          )
            setVerificationError(error.message);
        } finally {
          if (isCurrentDetection()) setDetecting(false);
        }
      })
      .catch((): void => {
        if (isCurrent()) {
          resolvingRef.current = false;
          recovery.watching = false;
          setWatchingAccount(false);
          setState({ phase: 'error', reason: 'cloud-unreachable' });
        }
      });
    return (): void => {
      cancelled = true;
      reviewGenerationRef.current += 1;
    };
  }, [refreshCount, resolveAttempt, recovery, setInstalled]);

  const snapshot = state.phase === 'ready' ? state.snapshot : null;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const detectedContextRef = useRef(contextGeneration);
  const contextDetectPendingRef = useRef(false);
  const contextDetectDeferredRef = useRef(false);
  useEffect(() => {
    if (detectedContextRef.current !== contextGeneration) {
      detectedContextRef.current = contextGeneration;
      contextDetectPendingRef.current = true;
    }
    if (!contextDetectPendingRef.current) return;
    if (installInFlightRef.current || uninstallInFlightRef.current) {
      contextDetectDeferredRef.current = true;
      return;
    }
    contextDetectPendingRef.current = false;
    const deferred = contextDetectDeferredRef.current;
    contextDetectDeferredRef.current = false;
    reviewGenerationRef.current += 1;
    const reviewed = snapshotRef.current;
    if (reviewed === null) {
      resolvingRef.current = true;
      setResolveAttempt((attempt) => attempt + 1);
      return;
    }
    const generation = reviewGenerationRef.current;
    const isCurrent = (): boolean =>
      recovery.active && generation === reviewGenerationRef.current;
    setVerificationError('');
    if (!deferred) {
      setInstallError('');
      setRecordedInstallError('');
      setInstallUnavailable([]);
    }
    setDetecting(true);
    void detectInstalledState(
      reviewed,
      recovery.request.audience,
      recovery.skillTarget,
    )
      .then((found): void => {
        if (!isCurrent()) return;
        setInstalled(found.installed);
        setMayHaveOtherCopy(found.mayHaveOtherCopy);
      })
      .catch((error: unknown): void => {
        if (isCurrent() && error instanceof InstalledStateUnverifiedError)
          setVerificationError(error.message);
      })
      .finally((): void => {
        if (isCurrent()) setDetecting(false);
      });
  }, [contextGeneration, installing, uninstalling, recovery, setInstalled]);

  const retryResolve = useCallback((): void => {
    if (!mountedRef.current || resolvingRef.current) return;
    resolvingRef.current = true;
    setResolveAttempt((attempt) => attempt + 1);
  }, []);

  const reresolveIfAccountChanged = useCallback(
    (event?: Event): void => {
      if (!recovery.active || !recovery.watching) return;
      if (
        event &&
        readCanopyCloudAccountChangeReason(event) === 'same-account-refresh'
      )
        return;
      const read = ++recovery.read;
      void window.api
        .loadCanopyCloudAccount()
        .then((account) => accountIdentity(account))
        .catch((): null => null)
        .then((identity): void => {
          if (
            !recovery.active ||
            !recovery.watching ||
            read !== recovery.read ||
            identity === null
          )
            return;
          if (identity === recovery.identity) return;
          recovery.identity = identity;
          recovery.revision += 1;
          resolvingRef.current = true;
          setResolveAttempt((attempt) => attempt + 1);
        });
    },
    [recovery],
  );

  useEffect(() => {
    if (!watchingAccount || !recovery.watching) return undefined;
    let active = true;
    const read = ++recovery.read;
    void window.api
      .loadCanopyCloudAccount()
      .then((account): void => {
        const identity = accountIdentity(account);
        if (
          active &&
          recovery.active &&
          read === recovery.read &&
          identity !== null &&
          recovery.identity === null
        )
          recovery.identity = identity;
      })
      .catch(() => undefined);
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      reresolveIfAccountChanged,
    );
    return (): void => {
      active = false;
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        reresolveIfAccountChanged,
      );
    };
  }, [watchingAccount, recovery, reresolveIfAccountChanged]);

  const landingEntity = isShareInstallEntity(link.entity)
    ? link.entity
    : 'workspace';
  const signIn = useCallback((): void => {
    void window.api
      .loadCanopyCloudAccount()
      .catch((): null => null)
      .then((account): void => {
        if (!mountedRef.current || !recovery.active) return;
        if (isConnectedNonGuest(account)) {
          openCloudAccountSettings();
          return;
        }
        useCloudConnectGateStore.getState().requestConnect(
          {
            subtitle: shareLandingErrorCopy('sign-in-required', landingEntity),
          },
          reresolveIfAccountChanged,
        );
      });
  }, [landingEntity, recovery, reresolveIfAccountChanged]);

  const switchAccount = useCallback((): void => {
    if (recovery.active) openCloudAccountSettings();
  }, [recovery]);

  const switchingOrganizationRef = useRef(false);
  useEffect(() => {
    switchingOrganizationRef.current = false;
  }, [recovery]);
  const offeredOrganizationId =
    state.phase === 'error' ? state.organization?.id : undefined;
  const switchOrganization = useCallback((): void => {
    if (
      !recovery.active ||
      offeredOrganizationId === undefined ||
      switchingOrganizationRef.current
    )
      return;
    switchingOrganizationRef.current = true;
    const store = useWorkspaceContextStore.getState();
    const generation = store.appliedGeneration;
    void store
      .setContext({
        kind: 'organization',
        organizationId: offeredOrganizationId,
      })
      .catch((error: unknown): void => {
        reportClientAppError(error);
      })
      .finally((): void => {
        switchingOrganizationRef.current = false;
        if (
          recovery.active &&
          useWorkspaceContextStore.getState().appliedGeneration === generation
        )
          retryResolve();
      });
  }, [offeredOrganizationId, recovery, retryResolve]);

  useEffect(() => {
    const subscribe = window.pipelines.onPackageProgress?.bind(
      window.pipelines,
    );
    if (!subscribe) return undefined;
    return subscribe((event) => {
      if (event.completed === undefined || event.total === undefined) return;
      setInstallProgress(
        formatPipelinePackageTransferLabel(event.completed, event.total),
      );
    });
  }, []);

  const install =
    useCallback(async (): Promise<PublicShareInstallResult | null> => {
      if (!snapshot || detecting || installInFlightRef.current) return null;
      const reviewGeneration = reviewGenerationRef.current;
      const accountEpoch = useWorkspaceContextStore.getState().accountEpoch;
      const installAccountChanged = (): boolean =>
        snapshot.entity === 'workspace' &&
        useWorkspaceContextStore.getState().accountEpoch !== accountEpoch;
      if (verificationError !== '' || needsRefresh) return null;
      if (snapshot.entity === 'bot') {
        setInstallError("Shared Bots can't be added in this version yet.");
        return null;
      }
      if (snapshot.entity === 'automation') {
        setInstallError('');
        setRecordedInstallError('');
        const installedAutomation = installedRef.current;
        let staleActivity: ScheduledActivity | undefined;
        if (
          installedAutomation?.entity === 'automation' &&
          installedAutomation.updateAvailable === true
        ) {
          let activities: ScheduledActivity[];
          try {
            ({ activities } = await window.api.automations.list());
          } catch (error) {
            setInstallError(
              error instanceof Error
                ? error.message
                : 'Failed to install this share.',
            );
            return null;
          }
          staleActivity = activities.find(
            (activity) => activity.id === installedAutomation.activityId,
          );
        }
        setInstallReview({
          entity: 'automation',
          externalId: snapshot.externalId,
          ...(staleActivity ? { staleActivity } : {}),
        });
        return null;
      }
      installInFlightRef.current = true;
      setInstalling(true);
      let landed: PublicShareInstalledTarget | null = null;
      let landedStatus = '';
      let landedPartial = false;
      let landedUnavailable: SharedCollectionUnavailableItem[] = [];
      const succeed = (target: PublicShareInstalledTarget): void => {
        landed = target;
        setInstalled(target);
      };
      const reportStatus = (status: string, partial = false): void => {
        landedStatus = status;
        landedPartial = partial;
        setInstallStatus(status);
      };
      setInstallError('');
      setRecordedInstallError('');
      setInstallUnavailable([]);
      const reconcileFailedPackageValidation = async (): Promise<void> => {
        const current = installedRef.current;
        let validated: PublicShareInstalledTarget | null = null;
        if (
          current?.entity === 'pipeline' &&
          current.updateAvailable === true &&
          current.packageDigest
        ) {
          try {
            const readiness = await window.pipelines.getPackageReadiness({
              pipeline: current.pipelineId,
            });
            const installs = await window.pipelines.listPackageInstalls();
            const record = installs.data?.find(
              (candidate) =>
                candidate.localPipelineId === current.pipelineId &&
                candidate.originExternalId === link.externalId &&
                candidate.packageDigest === current.packageDigest,
            );
            if (
              readiness.success &&
              readiness.data?.distributionMode === 'package' &&
              readiness.data.status !== 'invalid' &&
              installs.success &&
              record
            ) {
              validated = current;
            }
          } catch {}
        }
        setInstalled(validated);
        setInstallStatus('');
      };
      try {
        if (snapshot.entity === 'plugin') {
          const { target, outcome } = await installSharedPluginRefWithOutcome(
            snapshot.ref,
          );
          succeed(target);
          if (target.entity === 'plugin' && snapshot.marketplaceOrigin !== '') {
            reportStatus(
              outcome === 'installed'
                ? shareInstallPluginInstalledStatus(snapshot.marketplaceOrigin)
                : shareInstallPluginAlreadyAvailableStatus(
                    snapshot.marketplaceOrigin,
                    { installAttempted: true },
                  ),
            );
          }
          reportHandoff({
            entity: 'plugin',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else if (snapshot.entity === 'collection') {
          const refreshed = await window.api.deepLinkResolveShare({
            entity: 'collection',
            externalId: snapshot.externalId,
            ...(link.audience ? { audience: link.audience } : {}),
            expectedCollectionContentHash: snapshot.contentHash,
            expectedDistributionMode: snapshot.package
              ? 'package'
              : 'definition_only',
            ...(snapshot.package
              ? { expectedPackageDigest: snapshot.package.digest }
              : {}),
          });
          if (!refreshed.ok || refreshed.snapshot.entity !== 'collection') {
            throw new Error(
              'The shared collection changed or is no longer available. Open the link again.',
            );
          }
          const verified = refreshed.snapshot;
          const fromPublicShare =
            link.audience !== 'TEAM' && link.audience !== 'ORGANIZATION';
          const source = {
            remoteId: snapshot.externalId,
            fetchedAt: new Date().toISOString(),
            ...(fromPublicShare
              ? { fromPublicShare, contentHash: verified.contentHash }
              : {}),
          };
          let saved: CollectionConfig;
          let packageInstall:
            | InstallCollectionCapabilityPackageResult
            | undefined;
          if (verified.package) {
            const installedPackage =
              await window.collections.installCapabilityPackage({
                collectionId: snapshot.externalId,
                createCollection: {
                  name: verified.collection.name,
                  description: verified.collection.description,
                  sharedSource: source,
                },
                packageRef: {
                  version: verified.package.version,
                  digest: verified.package.digest,
                },
                fromPublicShare,
              });
            saved = installedPackage.collection;
            packageInstall = installedPackage;
          } else {
            saved = await window.collections.saveCollection({
              name: verified.collection.name,
              description: verified.collection.description,
              skills: [],
              plugins: [],
              mcpServers: [],
              sharedSource: source,
            });
          }
          let failures: SharedCollectionMemberFailure[] | undefined;
          try {
            const resolved = await resolveSharedCollectionImport({
              collection: verified.collection,
              customSkills: verified.customSkills.map((skill) => ({
                ...skill,
                fromPublicShare,
                ...(fromPublicShare
                  ? {
                      publicCollection: {
                        externalId: verified.externalId,
                        contentHash: verified.contentHash,
                      },
                    }
                  : {}),
              })),
            });
            const skills = new Map(
              saved.skills.map((skill) => [
                `${skill.sourceId}/${skill.skillName}`,
                skill,
              ]),
            );
            for (const skill of resolved.skills)
              skills.set(`${skill.sourceId}/${skill.skillName}`, skill);
            saved = await window.collections.saveCollection({
              ...saved,
              skills: Array.from(skills.values()),
              plugins: resolved.plugins,
            });
            failures = resolved.failures;
            for (const failure of resolved.failures) {
              if (failure.error === undefined) continue;
              if (recordedErrorOf(failure.error))
                linkRecordedError(failure.error, 'shared-collection-import');
              else
                recordSurfacedError({
                  chokePoint: 'notice',
                  surface: 'inline',
                  identifier: 'shared-collection-import',
                  error: failure.error,
                });
            }
          } catch {}
          const summary = summarizeSharedCollectionInstall({
            items: verified.collection.items,
            ...(failures ? { failures } : {}),
            ...(packageInstall ? { packageInstall } : {}),
          });
          succeed({ entity: 'collection', collectionId: saved.id });
          if (reviewGeneration === reviewGenerationRef.current) {
            landedUnavailable = summary.unavailable;
            setInstallUnavailable(summary.unavailable);
          }
          reportStatus(summary.status, summary.unavailable.length > 0);
          reportHandoff({
            entity: 'collection',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else if (snapshot.entity === 'workspace') {
          const created = await window.api.chatProject.createFromTemplate({
            seed: 'shared',
            sourceTemplate: {
              externalId: snapshot.externalId,
              contentHash: snapshot.contentHash,
              ...(snapshot.package ? { package: snapshot.package } : {}),
              ...(snapshot.skillPackages
                ? { skillPackages: snapshot.skillPackages }
                : {}),
            },
          });
          if (installAccountChanged()) return null;
          await Promise.all([
            useStandaloneChatStore.getState().loadChatProjects(),
            useProjectsStore.getState().loadProjects({ silent: true }),
          ]);
          if (installAccountChanged()) return null;
          succeed({
            entity: 'workspace',
            projectId: created.project.id,
          });
          reportStatus(
            created.unresolvedRefs.length > 0
              ? formatUnresolvedCapabilitiesNotice(
                  created.unresolvedRefs.length,
                )
              : '',
            created.unresolvedRefs.length > 0,
          );
          reportHandoff({
            entity: 'workspace',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else if (snapshot.entity === 'agent') {
          let imported: Awaited<ReturnType<typeof window.agents.importPublic>>;
          if (snapshot.sourceRemoteId) {
            const agentId = snapshot.sourceRemoteId;
            const pending = reviewedSharedAgentRef.current;
            reviewedSharedAgentRef.current = null;
            const reviewedAgent =
              pending !== null && pending.agentId === agentId
                ? await pending.reviewed.catch(
                    async () =>
                      (await window.agents.inspectImport(agentId)).agent,
                  )
                : (await window.agents.inspectImport(agentId)).agent;
            if (
              reviewedAgent.contentHash !== snapshot.contentHash ||
              reviewedAgent.package?.digest !== snapshot.package?.digest
            ) {
              setNeedsRefresh(true);
              setInstallError(AGENT_CHANGED_MESSAGE);
              return null;
            }
            const response = await window.agents.importShared({
              agentId,
              installMissing: true,
              reviewedAgent,
            });
            imported = response.agent;
            if (response.idChanged) {
              reportStatus(
                `Model preset installed as ${response.finalId} because ${response.requestedId} already exists locally.`,
                true,
              );
            }
          } else {
            imported = await window.agents.importPublic({
              agent: snapshot.agent,
              externalId: snapshot.externalId,
              contentHash: snapshot.contentHash,
              ...(snapshot.package ? { package: snapshot.package } : {}),
              installMissing: true,
            });
          }
          succeed({ entity: 'agent', agentId: imported.id });
          reportHandoff({
            entity: 'agent',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else if (snapshot.entity === 'skill') {
          const current = installedRef.current;
          const replacement =
            current?.entity === 'skill' && current.updateAvailable === true
              ? current.replacement
              : undefined;
          if (
            current?.entity === 'skill' &&
            current.updateAvailable === true &&
            replacement === undefined
          ) {
            setNeedsRefresh(true);
            setInstallError(SKILL_COPY_UNVERIFIED_MESSAGE);
            return null;
          }
          const outcome = replacement ? 'updated' : 'installed';
          const imported = await importSharedSkill({
            ...(snapshot.sourceRemoteId
              ? { sourceRemoteId: snapshot.sourceRemoteId }
              : {}),
            name: snapshot.name,
            rawSkill: snapshot.rawSkill,
            contentHash: snapshot.contentHash,
            id: link.externalId,
            fromPublicShare: snapshot.scopedShare !== true,
            ...(snapshot.distributionMode !== undefined
              ? { distributionMode: snapshot.distributionMode }
              : {}),
            ...(snapshot.package !== undefined
              ? { package: snapshot.package }
              : {}),
            ...(current?.entity === 'skill' && replacement
              ? {
                  replaceInstalled: {
                    skillName: current.skillName,
                    expectedLocalContentHash:
                      replacement.expectedLocalContentHash,
                    expectedSourceContentHash:
                      replacement.expectedSourceContentHash,
                    ...(replacement.expectedSourcePackageDigest !== undefined
                      ? {
                          expectedSourcePackageDigest:
                            replacement.expectedSourcePackageDigest,
                        }
                      : {}),
                  },
                }
              : {}),
          });
          if (reviewGeneration !== reviewGenerationRef.current) {
            window.dispatchEvent(new Event(SKILLS_CHANGED_EVENT));
            return null;
          }
          if (snapshot.publisher && imported.packageInstallError) {
            setInstalled(null);
            reportStatus('');
            setInstallError(
              describeSharedSkillImportNotice(imported) ??
                imported.packageInstallError,
            );
            window.dispatchEvent(new Event(SKILLS_CHANGED_EVENT));
            return null;
          }
          let landedSkill: PublicShareInstalledTarget = {
            entity: 'skill',
            sourceId: CUSTOM_SKILL_SOURCE_ID,
            skillName: imported.skillName,
          };
          let verificationFailed = false;
          if (snapshot.scopedShare === true && sharedSkillReceiptsEnforced()) {
            try {
              const reloaded = await detectInstalled(
                snapshot,
                link.audience,
                recovery.skillTarget,
              );
              if (reviewGeneration !== reviewGenerationRef.current) return null;
              if (
                reloaded?.entity !== 'skill' ||
                reloaded.skillName !== imported.skillName
              )
                throw new InstalledStateUnverifiedError(
                  SKILL_COPY_UNVERIFIED_MESSAGE,
                );
              landedSkill = reloaded;
            } catch {
              if (reviewGeneration !== reviewGenerationRef.current) return null;
              verificationFailed = true;
              landedSkill = { ...landedSkill, updateAvailable: true };
              setVerificationError(SKILL_COPY_UNVERIFIED_MESSAGE);
              setNeedsRefresh(true);
            }
          }
          succeed(landedSkill);
          reportStatus(
            verificationFailed
              ? `Skill ${outcome}. The installed copy could not be checked. Try again.`
              : (describeSharedSkillImportNotice(imported, outcome) ?? ''),
            verificationFailed ||
              imported.subscriptionWarning !== undefined ||
              imported.packageInstallError !== undefined ||
              imported.packageInstall?.supportingFilesComplete === false ||
              (imported.packageInstall?.uninstalledResourceLabels.length ?? 0) >
                0,
          );
          window.dispatchEvent(new Event(SKILLS_CHANGED_EVENT));
          reportHandoff({
            entity: 'skill',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else if (isPackageSnapshot(snapshot)) {
          const installPackageShare =
            window.pipelines.installPackageShare?.bind(window.pipelines);
          if (!installPackageShare || !snapshot.package) {
            await reconcileFailedPackageValidation();
            setInstallError(PACKAGE_UPGRADE_REQUIRED_MESSAGE);
            return null;
          }
          const result = await installPackageShare({
            externalId: snapshot.externalId,
            expectedPipelineContentHash: snapshot.contentHash,
            expectedDistributionMode: 'package',
            expectedPackageDigest: snapshot.package.digest,
          });
          if (
            !result.success ||
            !result.data ||
            result.data.distributionMode !== 'package'
          ) {
            await reconcileFailedPackageValidation();
            setInstallError(
              result.error ?? 'Failed to install this shared workflow.',
            );
            return null;
          }
          succeed({
            entity: 'pipeline',
            pipelineId: result.data.localPipelineId,
            packageDigest: result.data.packageDigest,
            updateAvailable: false,
          });
          reportStatus(
            formatPipelinePackageInstalledStatus(result.data.resourceCount),
          );
          reportHandoff({
            entity: 'pipeline',
            externalId: link.externalId,
            eventType: 'INSTALLED',
            audience: link.audience,
          });
        } else {
          const installDefinitionOnlyShare =
            window.pipelines.installPackageShare?.bind(window.pipelines);
          if (installDefinitionOnlyShare) {
            const result = await installDefinitionOnlyShare({
              externalId: snapshot.externalId,
              expectedPipelineContentHash: snapshot.contentHash,
              expectedDistributionMode: 'definition_only',
            });
            if (
              !result.success ||
              !result.data ||
              result.data.distributionMode !== 'definition_only'
            ) {
              setInstallError(
                result.error ?? 'Failed to install this shared workflow.',
              );
              return null;
            }
            succeed({
              entity: 'pipeline',
              pipelineId: result.data.localPipelineId,
            });
            reportStatus(DEFINITION_ONLY_INSTALLED_STATUS);
            reportHandoff({
              entity: 'pipeline',
              externalId: link.externalId,
              eventType: 'INSTALLED',
              audience: link.audience,
            });
          } else {
            const parsed = tryParseAndValidateYaml(snapshot.rawPipeline);
            if (!parsed.success) {
              setInstallError(
                `This workflow could not be parsed: ${parsed.error}`,
              );
              return null;
            }
            const result = await window.pipelines.save({
              ...(snapshot.sourceRemoteId
                ? {
                    sourceRemoteId: snapshot.sourceRemoteId,
                    expectedRemoteVersion: snapshot.contentHash,
                  }
                : {}),
              name: parsed.pipeline.name,
              description: parsed.pipeline.description ?? snapshot.description,
              icon: parsed.pipeline.icon ?? '',
              content: parsed.pipeline,
            });
            if (!result.success || !result.data) {
              setInstallError(result.error ?? 'Failed to save the workflow.');
              return null;
            }
            succeed({ entity: 'pipeline', pipelineId: result.data.id });
            reportStatus(DEFINITION_ONLY_INSTALLED_STATUS);
            reportHandoff({
              entity: 'pipeline',
              externalId: link.externalId,
              eventType: 'INSTALLED',
              audience: link.audience,
            });
          }
        }
      } catch (error) {
        if (
          reviewGeneration !== reviewGenerationRef.current ||
          installAccountChanged()
        )
          return null;
        if (isPackageSnapshot(snapshot)) {
          await reconcileFailedPackageValidation();
        }
        const skillFailure =
          snapshot.entity === 'skill'
            ? sharedSkillWriteFailureCode(error)
            : null;
        if (skillFailure !== null) {
          setNeedsRefresh(true);
          setInstallError(extractIpcErrorMessage(error));
        } else {
          const raw =
            error instanceof Error
              ? error.message
              : 'Failed to install this share.';
          const message =
            shareInstallRefusalMessage(resolveClientAppError(error)) ??
            (snapshot.entity === 'agent' ? modelPresetErrorMessage(raw) : raw);
          linkRecordedError(error, 'public-share-install');
          setRecordedInstallError(
            recordedErrorOf(error) !== undefined ? message : '',
          );
          setInstallError(message);
        }
      } finally {
        installInFlightRef.current = false;
        setInstalling(false);
        setInstallProgress('');
      }
      if (landed === null) return null;
      return {
        target: landed,
        status: landedStatus,
        partial: landedPartial,
        unavailable: landedUnavailable,
      };
    }, [
      snapshot,
      detecting,
      verificationError,
      needsRefresh,
      link.externalId,
      link.audience,
      setInstalled,
      reportHandoff,
      recovery,
    ]);

  const [autoReview, setAutoReview] = useState<'idle' | 'opening' | 'settled'>(
    'idle',
  );
  useEffect(() => {
    setAutoReview('idle');
  }, [link.entity, link.externalId]);
  const automationReviewable =
    snapshot?.entity === 'automation' && state.phase === 'ready';
  const autoReviewEligible =
    automationReviewable &&
    !detecting &&
    (installed === null ||
      (installed.entity === 'automation' &&
        installed.updateAvailable === true));
  useEffect(() => {
    if (!autoReviewEligible || autoReview !== 'idle') return;
    setAutoReview('opening');
    install()
      .catch((error: unknown) => {
        setInstallError(
          error instanceof Error
            ? error.message
            : 'Failed to open the install review.',
        );
      })
      .finally(() => {
        setAutoReview('settled');
      });
  }, [autoReviewEligible, autoReview, install]);
  const openingInstallReview =
    installReview === null &&
    automationReviewable &&
    (detecting || (autoReviewEligible && autoReview !== 'settled'));

  const tryNow = useCallback(
    (onNavigate?: () => void): void => {
      if (
        !snapshot ||
        snapshot.entity === 'bot' ||
        !installed ||
        installInFlightRef.current ||
        installedRef.current !== installed
      ) {
        return;
      }
      reportHandoff({
        entity: snapshot.entity,
        externalId: link.externalId,
        eventType: 'TRY_NOW',
        audience: link.audience,
      });
      if (installed.entity === 'automation') {
        useNavigationStore
          .getState()
          .openAutomationEdit({ activityId: installed.activityId });
      } else if (installed.entity === 'plugin') {
        useNavigationStore.getState().openPluginsNavigation({
          kind: 'entry-detail',
          entryId: installed.entryId,
        });
      } else if (installed.entity === 'agent') {
        useNavigationStore
          .getState()
          .openAgentReveal({ agentId: installed.agentId, mode: 'edit' });
      } else if (installed.entity === 'workspace') {
        openInstalledResult(installed);
      } else if (installed.entity === 'collection') {
        useNavigationStore.getState().navigate('plugins');
      } else if (installed.entity === 'skill') {
        if (snapshot.entity !== 'skill') return;
        stageSkillStarterPrompt(
          buildSkillStarterPrompt({
            name: snapshot.name,
            description: snapshot.description ?? '',
            frontmatter: parseSkillSource(snapshot.rawSkill).frontmatter,
          }),
        );
      } else {
        const worktree = useChatStore.getState().selectedWorktree;
        if (worktree) {
          useNavigationStore.getState().openPipelineDispatch({
            pipelineId: installed.pipelineId,
            projectId: worktree.projectId,
            worktreeId: worktree.worktreeId,
          });
        } else {
          useNavigationStore
            .getState()
            .openPipelineEdit({ pipelineId: installed.pipelineId });
        }
      }
      onNavigate?.();
    },
    [snapshot, installed, link.externalId, link.audience, reportHandoff],
  );

  const insertInChat = useCallback(
    async (
      target: PublicShareInstalledTarget,
      chat: ShareChatTarget,
    ): Promise<ShareChatInsertOutcome> => {
      if (
        target.entity !== 'skill' ||
        snapshot?.entity !== 'skill' ||
        installInFlightRef.current ||
        insertInFlightRef.current ||
        consumedInsertRef.current === target ||
        installedRef.current !== target
      )
        return 'stale';
      insertInFlightRef.current = true;
      let current = true;
      const pending = useNavigationStore.getState().pendingShareInstall;
      const stop = watchShareChatTarget(chat, (): void => {
        current = false;
      });
      const stopReview = useNavigationStore.subscribe((state): void => {
        if (state.pendingShareInstall !== pending) current = false;
      });
      try {
        const found = await detectInstalled(
          snapshot,
          link.audience,
          recovery.skillTarget,
        );
        if (
          !current ||
          installedRef.current !== target ||
          useNavigationStore.getState().pendingShareInstall !== pending ||
          found?.entity !== 'skill' ||
          found.sourceId !== target.sourceId ||
          found.skillName !== target.skillName
        )
          return 'stale';
        const outcome = insertSkillInvocation(chat, target.skillName);
        if (outcome === 'inserted') {
          consumedInsertRef.current = target;
          reportHandoff({
            entity: 'skill',
            externalId: link.externalId,
            eventType: 'TRY_NOW',
            audience: link.audience,
          });
        }
        return outcome;
      } catch {
        return 'stale';
      } finally {
        stop();
        stopReview();
        insertInFlightRef.current = false;
      }
    },
    [snapshot, link.externalId, link.audience, reportHandoff, recovery],
  );

  const turnOnInChat = useCallback(
    async (
      target: PublicShareInstalledTarget,
      chat: ShareChatTarget,
    ): Promise<PluginChatEnableOutcome> => {
      if (
        target.entity !== 'plugin' ||
        snapshot?.entity !== 'plugin' ||
        installInFlightRef.current ||
        insertInFlightRef.current ||
        installedRef.current !== target
      )
        return 'stale';
      insertInFlightRef.current = true;
      let current = true;
      const pending = useNavigationStore.getState().pendingShareInstall;
      const stop = watchPluginChatTarget(chat, (): void => {
        current = false;
      });
      const stopReview = useNavigationStore.subscribe((state): void => {
        if (state.pendingShareInstall !== pending) current = false;
      });
      try {
        const found = await detectInstalled(
          snapshot,
          link.audience,
          recovery.skillTarget,
        );
        if (
          !current ||
          installedRef.current !== target ||
          useNavigationStore.getState().pendingShareInstall !== pending
        )
          return 'stale';
        if (
          found?.entity !== 'plugin' ||
          found.marketplaceId !== target.marketplaceId ||
          found.pluginName !== target.pluginName
        )
          return 'failed';
        const outcome = await enablePluginInChat(chat, target);
        if (outcome === 'enabled') {
          reportHandoff({
            entity: 'plugin',
            externalId: link.externalId,
            eventType: 'TRY_NOW',
            audience: link.audience,
          });
        }
        return outcome;
      } catch (error) {
        reportClientAppError(error);
        return 'failed';
      } finally {
        stop();
        stopReview();
        insertInFlightRef.current = false;
      }
    },
    [snapshot, link.externalId, link.audience, reportHandoff, recovery],
  );

  const autoTriedRef = useRef(false);
  useEffect(() => {
    autoTriedRef.current = false;
  }, [link.entity, link.externalId]);
  const onAutoNavigate = options?.onAutoNavigate;
  useEffect(() => {
    if (
      link.intent !== 'try' ||
      link.entity === 'agent' ||
      link.entity === 'workspace' ||
      link.entity === 'collection' ||
      !onAutoNavigate ||
      autoTriedRef.current ||
      state.phase !== 'ready' ||
      detecting ||
      !installed
    ) {
      return;
    }
    autoTriedRef.current = true;
    tryNow(onAutoNavigate);
  }, [
    link.entity,
    link.intent,
    onAutoNavigate,
    state.phase,
    detecting,
    installed,
    tryNow,
  ]);

  const manage = useCallback(
    (onNavigate?: () => void): void => {
      if (
        !installed ||
        installInFlightRef.current ||
        installedRef.current !== installed
      ) {
        return;
      }
      const navigation = useNavigationStore.getState();
      if (installed.entity === 'automation') {
        navigation.openAutomationEdit({ activityId: installed.activityId });
      } else if (installed.entity === 'agent') {
        navigation.openAgentReveal({
          agentId: installed.agentId,
          mode: 'highlight',
        });
      } else if (installed.entity === 'workspace') {
        openInstalledResult(installed);
      } else if (installed.entity === 'collection') {
        navigation.navigate('plugins');
      } else if (installed.entity === 'skill') {
        navigation.openSkillViewer({
          kind: 'installed',
          sourceId: installed.sourceId,
          skillName: installed.skillName,
        });
      } else if (installed.entity === 'pipeline') {
        navigation.openPipelineEdit({ pipelineId: installed.pipelineId });
      } else if (installed.entity === 'plugin') {
        navigation.openPluginsNavigation({
          kind: 'entry-detail',
          entryId: installed.entryId,
        });
      }
      onNavigate?.();
    },
    [installed],
  );

  const uninstall = useCallback(async (): Promise<boolean> => {
    if (
      !installed ||
      uninstalling ||
      uninstallInFlightRef.current ||
      installInFlightRef.current ||
      installedRef.current !== installed
    ) {
      return false;
    }
    if (installed.entity === 'plugin') return false;
    if (installed.entity === 'workspace') return false;
    const reviewGeneration = reviewGenerationRef.current;
    uninstallInFlightRef.current = true;
    setUninstalling(true);
    setInstallError('');
    setRecordedInstallError('');
    setUninstallErrorRecorded(false);
    const fail = (message: string): false => {
      setRecordedInstallError(message);
      setInstallError(message);
      return false;
    };
    try {
      if (installed.entity === 'skill') {
        const result = await window.skills.removeSkill(
          installed.sourceId,
          installed.skillName,
        );
        if (!result.success)
          return fail(result.error ?? 'Failed to uninstall the skill.');
        window.dispatchEvent(new Event(SKILLS_CHANGED_EVENT));
      } else if (installed.entity === 'automation') {
        const result = await window.api.automations.delete({
          id: installed.activityId,
          workflow: true,
        });
        if (!result.ok)
          return fail(result.error || 'Failed to remove the workflow.');
      } else if (installed.entity === 'agent') {
        if (snapshot?.entity !== 'agent') return false;
        if (snapshot.sourceRemoteId) {
          await window.agents.delete({
            id: installed.agentId,
            importedShare: {
              remoteId: snapshot.sourceRemoteId,
              contentHash: snapshot.contentHash,
            },
          });
        } else {
          await window.agents.uninstallPublic({
            agentId: installed.agentId,
            externalId: snapshot.externalId,
            contentHash: snapshot.contentHash,
          });
        }
      } else if (installed.entity === 'collection') {
        await window.collections.deleteCollection(installed.collectionId);
      } else {
        const result = await window.pipelines.delete(installed.pipelineId);
        if (!result.success)
          return fail(result.error ?? 'Failed to uninstall the workflow.');
      }
      if (reviewGeneration !== reviewGenerationRef.current) return false;
      if (
        snapshot?.entity === 'skill' &&
        snapshot.scopedShare === true &&
        sharedSkillReceiptsEnforced()
      ) {
        if (
          installed.entity === 'skill' &&
          recovery.skillTarget?.sourceId === installed.sourceId &&
          recovery.skillTarget.skillName === installed.skillName
        )
          recovery.skillTarget = undefined;
        const remaining = await detectInstalled(
          snapshot,
          link.audience,
          recovery.skillTarget,
        );
        if (reviewGeneration !== reviewGenerationRef.current) return false;
        setInstalled(remaining);
      } else {
        setInstalled(null);
      }
      setInstallUnavailable([]);
      return true;
    } catch (error) {
      if (reviewGeneration !== reviewGenerationRef.current) return false;
      if (error instanceof InstalledStateUnverifiedError)
        setVerificationError(error.message);
      setUninstallErrorRecorded(
        toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
      );
      return fail(
        error instanceof Error
          ? installed.entity === 'agent'
            ? modelPresetErrorMessage(error.message)
            : error.message
          : 'Failed to uninstall this share.',
      );
    } finally {
      uninstallInFlightRef.current = false;
      setUninstalling(false);
    }
  }, [
    installed,
    uninstalling,
    setInstalled,
    snapshot,
    link.audience,
    recovery,
  ]);

  const closeInstallReview = useCallback((): void => {
    setInstallReview(null);
  }, []);

  const completeInstallReview = useCallback(
    (activityId: string): void => {
      setInstallReview(null);
      setInstalled({ entity: 'automation', activityId });
      if (link.automationSource === undefined) {
        reportHandoff({
          entity: 'automation',
          externalId: link.externalId,
          eventType: 'INSTALLED',
          audience: link.audience,
        });
      }
    },
    [
      link.audience,
      link.automationSource,
      link.externalId,
      setInstalled,
      reportHandoff,
    ],
  );

  return {
    state,
    snapshot,
    detecting,
    verificationError,
    needsRefresh,
    refresh,
    installed,
    mayHaveOtherCopy,
    installing,
    installError,
    recordedInstallError,
    uninstalling,
    uninstallErrorRecorded,
    installProgress,
    installStatus,
    installUnavailable,
    agentReadiness,
    agentReadinessLoading,
    agentReviewLoading,
    workspaceReadiness,
    workspaceReadinessLoading,
    install,
    tryNow,
    insertInChat,
    turnOnInChat,
    manage,
    uninstall,
    installReview,
    openingInstallReview,
    closeInstallReview,
    completeInstallReview,
    retryResolve,
    signIn,
    switchAccount,
    switchOrganization,
  };
}
