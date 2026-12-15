import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { AppErrorSchema, toAppError } from '@canopy/protocol/app-errors';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import { Fieldset, CodeBlock } from '@canopy/ui-shared/components';
import {
  resolveAutomationSharedAgent,
  type ResolvedAutomationAgent,
} from '@canopy/desktop-shared/lib/automation-agent';
import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  installedPackageWorkflowActivity,
  sharedAutomationActivity,
} from '@/lib/workflows/stored-automation-activity';
import { unwrapShareOperationResult } from '@/lib/sharing/share-operation-result';
import { modelPresetErrorMessage } from '@/lib/modelPresetErrors';
import { Notice } from '@canopy/ui-shared';
import {
  Stack,
  FormField,
  TextArea,
  Heading,
} from '@canopy/ui-shared/components';
import { AutomationTargetRequirementLine } from '@canopy/ui-shared/components/AutomationDefinitionSummary';
import { CHAT_LABEL } from '@canopy/protocol';
import { CHAT_AUTOMATION_JOB } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { sharedWorkflowForm } from '@canopy/desktop-shared/lib/shared-chat-automation-conversion';
import type { AutomationSessionTargetKind } from '@canopy/desktop-shared/lib/automation-target';
import {
  resolveAutomationTargetRequirement,
  type AutomationPipelineResolution,
} from '@canopy/pipeline-interop/automation-target';
import { emptyPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  AUTOMATION_SHARE_BLOCK_MESSAGES,
  AUTOMATION_RUN_CONDITION_SHARE_WARNING_MESSAGES,
  AUTOMATION_RUN_CONDITION_SHARE_WARNING_SHORT_LABELS,
  AUTOMATION_SHARE_NOTICE_MESSAGES,
  automationShareContentKey,
  buildSharedAutomationDocument,
  detectRunConditionShareWarnings,
  type AutomationShareBlockReason,
  type BuildSharedAutomationDocumentOptions,
} from '@canopy/desktop-shared/lib/automation-sharing';
import type {
  AutomationPipelineDependency,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { actionTypeTakesPipelineDependencies } from './form/automationFormState';
import type { ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import { hasAnySelections } from '@canopy/desktop-shared/types';
import {
  SHARED_AUTOMATION_PIPELINE_DEPENDENCIES_API_VERSION,
  SHARED_AUTOMATION_PIPELINE_DEPENDENCIES_CAPABILITY,
  SHARED_AUTOMATION_PIPELINE_TARGET_API_VERSION,
  SHARED_AUTOMATION_PIPELINE_TARGET_CAPABILITY,
  SHARED_AUTOMATION_RUN_CONDITION_API_VERSION,
  SHARED_AUTOMATION_RUN_CONDITION_CAPABILITY,
  sharedRunConditionHasHiddenCharacters,
  SHARED_AUTOMATION_TARGET_REQUIREMENT_API_VERSION,
  SHARED_AUTOMATION_TARGET_REQUIREMENT_CAPABILITY,
  MAX_SHARED_AUTOMATION_DESCRIPTION_BYTES,
  automationSharePath,
  isSharedAutomationContentHash,
  type SharedAutomationDetail,
  type TargetContext,
} from '@canopy/protocol/automations';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackagePackagedPipeline,
  PipelineShareInstallPin,
} from '@canopy/protocol/pipelines';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import {
  CapabilityPackageAnalysisError,
  ShareCheckbox,
  ShareConflictError,
  SharePublicLinkRefusedError,
  classifyShareFailure,
  deriveExistingShare,
  existingShareLoadFailure,
  shareOwnerFields,
  type CapabilityPackageAddablePipeline,
  type CapabilityPackageSharePort,
  type ShareAudienceChange,
  type ShareDialogLink,
  type ShareResourceDialogState,
  type ShareResourceExtraOptionsContext,
  type ShareResourceOutcome,
  type ShareResourceScope,
  type ShareResourceShareInput,
} from '@canopy/ui-app/sharing';
import { DesktopShareResourceDialog } from '@/components/shared/share/DesktopShareResourceDialog';
import { useUnifiedTableData } from '@/hooks/useUnifiedTableData';
import {
  automationAgentPluginsMatch,
  deriveShareablePluginsLenient,
} from '@/lib/agentSharing';
import {
  hashPipelineDocumentYaml,
  loadAutomationPipelineDocument,
  serializePipelineDocument,
  type AutomationPipelineWorktree,
} from '@/lib/pipelineDocument';
import {
  AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT,
  createShareLinkResolver,
  resolveSharedAutomationUrl,
} from '@/lib/share-links';
import { readSharedResourceErrorStatus } from '@/lib/sharedResourceErrors';
import { canManagePublicLink } from '@/components/shared/share/canManagePublicLink';
import { automationUnpublishedChanges } from '@/lib/sharing/unpublished-changes';
import { sha256Hex } from '@/lib/sharing/content-hash';
import {
  pipelineResolutionFromRaw,
  resolveAutomationPipelineScopes,
  resolveSessionTargetKind,
} from '@/lib/automationTargets';

const AUTOMATIONS_CRUD_CAPABILITY = 'automations-crud-v1';

/**
 * Main's reason for a failed included-files check, the only diagnostic the
 * author sees. Stable builds send the error code's catalog copy instead
 * ("Something went wrong. Reload…"), which would contradict Try again, so
 * that and an empty message give no reason and the dialog shows its generic
 * failure alone.
 */
function analysisFailureReason(error: unknown): string {
  const reason = extractIpcErrorMessage(error);
  if (reason === 'Unknown error') return '';
  const appError = AppErrorSchema.safeParse(resolveClientAppError(error));
  if (!appError.success) return reason;
  const { title, description } = appError.data.copy;
  const catalogCopy = description ? `${title} ${description}` : title;
  return reason === catalogCopy ? '' : reason;
}

/** Runs the included-files check, keeping main's reason on a failure. */
function analyzeWithFailureReason(
  request: Parameters<
    typeof window.api.automations.analyzeCapabilityPackage
  >[0],
): Promise<PipelinePackageAnalysisSummary> {
  return window.api.automations
    .analyzeCapabilityPackage(request)
    .catch((error: unknown) => {
      throw new CapabilityPackageAnalysisError(analysisFailureReason(error));
    });
}

const SHARE_SCOPES: readonly ShareResourceScope[] = [
  'team',
  'organization',
  'public',
];
const automationLinks = createShareLinkResolver(
  automationSharePath,
  resolveSharedAutomationUrl,
  'automation',
);
// What a recipient keeps after an audience change removes their access
// (CAN-8296). A scope change in the cloud can't reach their devices.
const NARROWED_ACCESS_NOTE =
  "People who lost access can't install this automation or get updates from this share. Copies they already installed aren't removed, but runs that depend on shared content still require access to that content.";
const SHARE_RELOAD_MESSAGE =
  'Close and reopen this panel to review the shared automation before changing who has access.';
const SHARE_MISSING_MESSAGE = 'This shared automation was not found.';
const INSTALLED_ANALYSIS_EXPIRES_AT = '9999-12-31T23:59:59.999Z';
const DESCRIPTION_TOO_LONG_ERROR =
  'Description is too long. Shorten it to 4 KiB or less.';
const TARGET_NARROWING_LABEL = 'Recipients can run it in';
const TARGET_NARROWING_CHOICES: readonly {
  context: TargetContext;
  label: string;
  testId: string;
}[] = [
  {
    context: 'cowork',
    label: `${CHAT_LABEL} projects`,
    testId: 'share-automation-target-cowork',
  },
  {
    context: 'worktree',
    label: 'Code projects',
    testId: 'share-automation-target-worktree',
  },
];
/** Block reasons that only mean a target fact is still being resolved. */
const MODEL_PRESET_SHARE_BLOCK_MESSAGES: Partial<
  Record<AutomationShareBlockReason, string>
> = {
  agent_model_required:
    'Choose a model for this preset before sharing the automation.',
  local_agent_unavailable:
    'This automation uses a local-only or unavailable model preset. Choose a shared or organization model preset and a model before sharing.',
};

const TARGET_RESOLUTION_REASONS = new Set([
  'session_target_unresolved',
  'pipeline_target_unresolved',
]);

interface ShareAutomationModalProps {
  activity: ScheduledActivity;
  onClose: () => void;
  onOpenAccountSettings: () => void;
  onShared: (detail: SharedAutomationDetail) => void;
}

/**
 * The packaged pipelines that ship: the analysis also lists name-matched
 * suggestions the author left out, which are not in the manifest.
 */
function shippedPackagedPipelines(
  analysis: PipelinePackageAnalysisSummary | null | undefined,
): PipelinePackagePackagedPipeline[] {
  const resources = analysis?.manifest?.resources ?? [];
  return (analysis?.packagedPipelines ?? []).filter((pipeline) =>
    resources.some((resource) => resource.id === pipeline.resourceId),
  );
}

function isReferenceOnlyBuiltIn(ref: ShareablePluginRef): boolean {
  const source = ref.type === 'skill' ? ref.source : ref.marketplace;
  return source.type === 'builtin' || source.type === 'codex-builtin';
}

/** Automation snapshot/package binding around the common share dialog. */
export function ShareAutomationModal({
  activity: listed,
  onClose,
  onOpenAccountSettings,
  onShared,
}: ShareAutomationModalProps): JSX.Element {
  const { account: cloudAccount } = useCanopyCloudAccountState();
  // The shared projection preserves Agent routes and installed chat packages.
  const chatProjection = useMemo(
    () => sharedAutomationActivity(listed),
    [listed],
  );
  // CAN-6455: behind the flag, a packaged install shares the workflow it runs,
  // with the installed package rebuilt for that workflow, once the server
  // takes the v6 documents a workflow's global target needs.
  const serverAcceptsPipelineTarget =
    cloudAccount?.capabilities.includes(
      SHARED_AUTOMATION_PIPELINE_TARGET_CAPABILITY,
    ) === true;
  const installedWorkflow = useMemo(
    () =>
      serverAcceptsPipelineTarget
        ? installedPackageWorkflowActivity(listed)
        : null,
    [listed, serverAcceptsPipelineTarget],
  );
  const activity = installedWorkflow ?? chatProjection;
  useCurrentUiStateReporter('sharing.automationDialog', {
    open: true,
    activityId: activity.id,
  });
  const api = window.api.automations;
  const [description, setDescription] = useState('');
  // On by default, except when the command may hold a secret: then the
  // sharer opts in before it leaves this machine.
  const [includeRunCondition, setIncludeRunCondition] = useState(
    () =>
      !detectRunConditionShareWarnings(
        activity.ifCommand?.trim() ?? '',
      ).includes('possible_secret'),
  );
  // The dialog replaces its whole form (options included) when the server
  // lacks the required capability, so a v4 default would leave no way back to
  // v3. Without the capability the command stays private, as before v4. This
  // fails closed: until a conclusive account read shows the capability (or if
  // that read fails), the command stays private too.
  const serverAcceptsRunCondition =
    cloudAccount?.capabilities.includes(
      SHARED_AUTOMATION_RUN_CONDITION_CAPABILITY,
    ) === true;
  // v4 validation rejects hidden characters, so such a command stays private
  // rather than failing the whole share.
  const runConditionShareable = !sharedRunConditionHasHiddenCharacters(
    activity.ifCommand?.trim() ?? '',
  );
  const includesRunCondition =
    includeRunCondition && serverAcceptsRunCondition && runConditionShareable;
  // Pipelines travel only in v5 documents. A server whose account read shows
  // it can't publish them gets the pre-v5 shape instead: the action pipeline
  // inline and no prompt dependencies. Until a conclusive read, pipelines are
  // analyzed as usual.
  const serverRejectsPipelineDependencies =
    cloudAccount !== null &&
    !cloudAccount.capabilities.includes(
      SHARED_AUTOMATION_PIPELINE_DEPENDENCIES_CAPABILITY,
    );
  const [remoteDetail, setRemoteDetail] =
    useState<SharedAutomationDetail | null>(null);
  const [remoteLink, setRemoteLink] = useState<ShareDialogLink | null>(null);
  const [remoteMissing, setRemoteMissing] = useState(false);
  // Compared with the hash main kept when the share landed (CAN-8242). Both
  // hash the automation as listed, before the share projection.
  const [localContentHash, setLocalContentHash] = useState<string | null>(null);
  const contentKey = useMemo(() => automationShareContentKey(listed), [listed]);
  useEffect(() => {
    let cancelled = false;
    setLocalContentHash(null);
    void sha256Hex(contentKey).then(
      (hash) => {
        if (!cancelled) setLocalContentHash(hash);
      },
      // Without a hash the fact stays unknown: no label, and Publish update
      // stays offered, as before CAN-8242.
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [contentKey]);
  const [descriptionLoading, setDescriptionLoading] = useState(
    activity.remote !== undefined,
  );
  const createdRemoteId = useRef<string | undefined>(undefined);
  const pendingShared = useRef<SharedAutomationDetail | null>(null);
  const pendingPublic = useRef<{
    id: string;
    expectedContentHash?: string;
  } | null>(null);
  const hydratedDraft = useRef<string | null>(null);
  const { rows, loading: catalogLoading } = useUnifiedTableData({
    includeCollections: true,
    includeMcp: false,
  });
  const selectedModel =
    'model' in activity.action ? activity.action.model : undefined;
  const [sharedAgent, setSharedAgent] = useState<ResolvedAutomationAgent>();
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentError, setAgentError] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    setSharedAgent(undefined);
    setAgentError(undefined);
    setAgentLoading(true);
    if (catalogLoading) return;
    void resolveAutomationSharedAgent(selectedModel, {
      ...window.agents,
      pluginsMatch: (local, detail) =>
        automationAgentPluginsMatch(local, detail, rows),
    })
      .then((agent) => {
        if (!cancelled) setSharedAgent(agent);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const failure = toAppError(resolveClientAppError(error));
        if (failure)
          setAgentError(
            error instanceof Error
              ? modelPresetErrorMessage(error.message)
              : "Couldn't check the shared model preset. Refresh it in Model presets before sharing this automation.",
          );
      })
      .finally(() => {
        if (!cancelled) setAgentLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [selectedModel, rows, catalogLoading]);

  const pluginSelections =
    'pluginSelections' in activity.action
      ? activity.action.pluginSelections
      : undefined;
  const installedCapabilityPackage = activity.installedFrom?.capabilityPackage;
  const needsPluginResolution =
    pluginSelections !== undefined && hasAnySelections(pluginSelections);
  const promptText =
    'prompt' in activity.action && activity.action.prompt.trim().length > 0
      ? activity.action.prompt
      : undefined;
  const pipelineAction =
    activity.action.type === 'worktree_pipeline' ? activity.action : null;
  const needsCuratedKey = pipelineAction?.pipelineSource === 'curated';
  const [curatedPipelineKey, setCuratedPipelineKey] = useState<
    string | undefined
  >();
  const [pipelineIndexLoaded, setPipelineIndexLoaded] =
    useState(!needsCuratedKey);
  const needsSharedPipelinePin =
    pipelineAction?.pipelineSource === 'shared' &&
    pipelineAction.sharedPipeline?.remoteId !== undefined;
  const [sharedPipelineInstallPin, setSharedPipelineInstallPin] =
    useState<PipelineShareInstallPin | null>(
      pipelineAction?.sharedPipeline?.installPin ?? null,
    );
  const [sharedPipelinePinError, setSharedPipelinePinError] = useState<
    string | null
  >(null);
  const [bundledPipeline, setBundledPipeline] = useState<{
    rawPipeline: string;
    contentHash: string;
  } | null>(null);
  const [resolvedPipelineWorktree, setResolvedPipelineWorktree] =
    useState<AutomationPipelineWorktree | null>(null);
  const [pipelineLoading, setPipelineLoading] = useState(
    needsSharedPipelinePin,
  );
  // CAN-3734: a session prompt shares into the destination its bound project
  // implies, so the project's kind must be resolved before building.
  const sessionAction =
    activity.action.type === 'worktree_session_prompt' ? activity.action : null;
  const [sessionTargetKind, setSessionTargetKind] = useState<
    AutomationSessionTargetKind | undefined
  >();
  const [sessionTargetLoading, setSessionTargetLoading] = useState(
    sessionAction !== null,
  );
  // Pipelines whose bytes are not otherwise loaded (curated, bundled, legacy)
  // still need verified scopes before publication.
  const needsPipelineScopes =
    pipelineAction !== null &&
    pipelineAction.pipelineSource !== 'user' &&
    pipelineAction.pipelineSource !== 'project' &&
    pipelineAction.pipelineSource !== 'shared';
  const [pipelineScopes, setPipelineScopes] = useState<
    AutomationPipelineResolution | undefined
  >();
  const [pipelineScopesLoading, setPipelineScopesLoading] =
    useState(needsPipelineScopes);
  const [declaredTargetContexts, setDeclaredTargetContexts] = useState<
    TargetContext[] | undefined
  >(activity.targetRequirement?.contexts);
  // Public shares carry no file assets, so the analysis must know when the
  // automation is public. Only that distinction re-runs it; the panel checks
  // a public analysis itself before sharing to anyone with the link.
  const [publicAudience, setPublicAudience] = useState(false);
  const handleDialogStateChange = useCallback(
    (state: ShareResourceDialogState): void => {
      setPublicAudience(state.audience === 'public');
    },
    [],
  );
  // The last analysis main returned, so the document version (and the
  // capability the server needs for it) follows its packaged pipelines.
  const [latestAnalysis, setLatestAnalysis] =
    useState<PipelinePackageAnalysisSummary | null>(null);
  // The stored pipeline list plus pipelines added from this dialog, which
  // are saved with the automation before the analysis runs again.
  const storedPipelineDependencies = activity.dependencies?.pipelines;
  const [addedPipelineDependencies, setAddedPipelineDependencies] = useState<
    AutomationPipelineDependency[]
  >([]);
  const pipelineDependencies = useMemo(() => {
    const merged = [...(storedPipelineDependencies ?? [])];
    for (const added of addedPipelineDependencies) {
      if (
        !merged.some(
          (entry) =>
            entry.pipelineId === added.pipelineId &&
            entry.source === added.source,
        )
      )
        merged.push(added);
    }
    return merged;
  }, [addedPipelineDependencies, storedPipelineDependencies]);
  const offersPipelineAdd =
    installedCapabilityPackage === undefined &&
    !serverRejectsPipelineDependencies &&
    actionTypeTakesPipelineDependencies(activity.action.type);
  const [addablePipelines, setAddablePipelines] = useState<
    CapabilityPackageAddablePipeline[]
  >([]);
  useEffect(() => {
    const listPipelines = window.pipelines?.list?.bind(window.pipelines);
    if (!offersPipelineAdd || !listPipelines) return undefined;
    let cancelled = false;
    void listPipelines()
      .then((result) => {
        if (cancelled) return;
        // A user pipeline's package key is its id.
        setAddablePipelines(
          (result.data ?? [])
            .filter((pipeline) => pipeline.source === 'user')
            .map((pipeline) => ({
              id: pipeline.id,
              key: pipeline.id,
              name: pipeline.name,
            })),
        );
      })
      .catch(() => {
        if (!cancelled) setAddablePipelines([]);
      });
    return (): void => {
      cancelled = true;
    };
  }, [offersPipelineAdd]);
  const addPipelineDependency = useCallback(
    async (pipelineId: string): Promise<void> => {
      const added: AutomationPipelineDependency = {
        pipelineId,
        source: 'user',
      };
      const persisted = await api.update({
        id: activity.id,
        dependencies: { pipelines: [...pipelineDependencies, added] },
      });
      if (!persisted.ok) throw new Error(persisted.error);
      setAddedPipelineDependencies((previous) => [...previous, added]);
    },
    [activity.id, api, pipelineDependencies],
  );
  const pipelineAdd = useMemo(
    () =>
      offersPipelineAdd
        ? { options: addablePipelines, onAdd: addPipelineDependency }
        : undefined,
    [addPipelineDependency, addablePipelines, offersPipelineAdd],
  );

  const listedRemoteId = activity.remote?.remoteId;
  const getLinkedRemoteId = useCallback(
    (): string | undefined => listedRemoteId ?? createdRemoteId.current,
    [listedRemoteId],
  );
  const loadExistingShare = useCallback(
    async (assertCurrent?: () => void) => {
      const remoteId = getLinkedRemoteId();
      if (remoteId === undefined) {
        setDescriptionLoading(false);
        assertCurrent?.();
        setRemoteDetail(null);
        assertCurrent?.();
        setRemoteLink(null);
        assertCurrent?.();
        setRemoteMissing(false);
        return { status: 'ready' } as const;
      }
      setDescriptionLoading(true);
      assertCurrent?.();
      setRemoteDetail(null);
      assertCurrent?.();
      setRemoteLink(null);
      try {
        const detail = await api.getShared(remoteId);
        assertCurrent?.();
        setRemoteDetail(detail);
        const refreshedLink =
          pendingPublic.current?.id === detail.id
            ? null
            : await automationLinks.linkFromDetail(detail);

        assertCurrent?.();

        setRemoteLink(refreshedLink);
        if (hydratedDraft.current !== detail.id) {
          hydratedDraft.current = detail.id;
          setDescription(detail.automation.description);
          if (
            activity.targetRequirement === undefined &&
            !activity.targetRequirementCleared
          )
            setDeclaredTargetContexts(
              detail.automation.targetRequirement?.contexts,
            );
        }
        assertCurrent?.();
        setRemoteMissing(false);
        return { status: 'ready' } as const;
      } catch (error: unknown) {
        assertCurrent?.();
        reportClientAppError(error);
        setRemoteDetail(null);
        setRemoteMissing(readSharedResourceErrorStatus(error) === 404);
        return existingShareLoadFailure('automation', error);
      } finally {
        assertCurrent?.();
        setDescriptionLoading(false);
      }
    },
    [
      getLinkedRemoteId,
      activity.targetRequirement,
      activity.targetRequirementCleared,
      api,
    ],
  );

  const readBackShare = useCallback(
    async (id: string, assertAllowed?: () => void, resolveLink = true) => {
      assertAllowed?.();
      const detail = await api.getShared(id).catch((error: unknown) => {
        assertAllowed?.();
        reportClientAppError(error);
        setRemoteMissing(readSharedResourceErrorStatus(error) === 404);
        return null;
      });
      assertAllowed?.();
      const link =
        detail && resolveLink
          ? await automationLinks
              .linkFromDetail(detail)
              .catch((error: unknown) => {
                reportClientAppError(error);
                return null;
              })
          : null;
      assertAllowed?.();
      setRemoteDetail(detail);
      setRemoteLink(link);
      if (detail) setRemoteMissing(false);
      return detail;
    },
    [api],
  );

  const reconcileUpdateFailure = useCallback(
    async (
      id: string,
      error: unknown,
      assertAllowed?: () => void,
    ): Promise<unknown> => {
      await readBackShare(id, assertAllowed);
      if (
        readSharedResourceErrorStatus(error) === 409 ||
        classifyShareFailure(error)?.kind === 'conflict'
      )
        return new ShareConflictError();
      return error;
    },
    [readBackShare],
  );

  useEffect(() => {
    if (!needsCuratedKey || !pipelineAction) {
      setPipelineIndexLoaded(true);
      return undefined;
    }
    let cancelled = false;
    setPipelineIndexLoaded(false);
    void window.pipelines
      .list()
      .then((result) => {
        if (cancelled) return;
        const match = result.data?.find(
          (entry) => entry.id === pipelineAction.pipelineId,
        );
        setCuratedPipelineKey(
          match?.curatedOrigin?.key ?? match?.curatedKey ?? undefined,
        );
      })
      .finally(() => {
        if (!cancelled) setPipelineIndexLoaded(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, [needsCuratedKey, pipelineAction]);

  useEffect(() => {
    const remoteId = pipelineAction?.sharedPipeline?.remoteId;
    if (!needsSharedPipelinePin || !remoteId) return undefined;
    let cancelled = false;
    setPipelineLoading(true);
    setSharedPipelinePinError(null);
    void api
      .resolveSharedPipelineInstallPin({ remoteId })
      .then(async (resolved) => {
        const contentHash = await hashPipelineDocumentYaml(
          resolved.rawPipeline,
        );
        if (cancelled) return;
        setSharedPipelineInstallPin(resolved.installPin);
        setBundledPipeline(
          contentHash
            ? { rawPipeline: resolved.rawPipeline, contentHash }
            : null,
        );
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSharedPipelinePinError(
          error instanceof Error
            ? error.message
            : 'The shared workflow version could not be pinned.',
        );
      })
      .finally(() => {
        if (!cancelled) setPipelineLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [api, needsSharedPipelinePin, pipelineAction]);

  const needsLocalPipelineContent =
    pipelineAction?.pipelineSource === 'user' ||
    pipelineAction?.pipelineSource === 'project';
  useEffect(() => {
    if (!needsLocalPipelineContent || !pipelineAction) return undefined;
    let cancelled = false;
    setPipelineLoading(true);
    void loadAutomationPipelineDocument(pipelineAction)
      .then(async (result) => {
        if (!result.data || cancelled) return;
        const rawPipeline =
          result.data.rawContent ??
          serializePipelineDocument(result.data.content);
        const contentHash = await hashPipelineDocumentYaml(rawPipeline);
        if (cancelled) return;
        setResolvedPipelineWorktree(result.worktree ?? null);
        setBundledPipeline(contentHash ? { rawPipeline, contentHash } : null);
      })
      .finally(() => {
        if (!cancelled) setPipelineLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [needsLocalPipelineContent, pipelineAction]);

  useEffect(() => {
    if (!sessionAction) {
      setSessionTargetLoading(false);
      return undefined;
    }
    let cancelled = false;
    setSessionTargetLoading(true);
    void resolveSessionTargetKind(sessionAction)
      .then((kind) => {
        if (!cancelled) setSessionTargetKind(kind);
      })
      .finally(() => {
        if (!cancelled) setSessionTargetLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [sessionAction]);

  useEffect(() => {
    if (!needsPipelineScopes || !pipelineAction) {
      setPipelineScopesLoading(false);
      return undefined;
    }
    let cancelled = false;
    setPipelineScopesLoading(true);
    void resolveAutomationPipelineScopes(pipelineAction)
      .then((resolution) => {
        if (!cancelled) setPipelineScopes(resolution);
      })
      .finally(() => {
        if (!cancelled) setPipelineScopesLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [needsPipelineScopes, pipelineAction]);

  // Contexts the selected pipeline supports on its own, before any author
  // narrowing; drives the narrowing control and the "Runs in" line.
  const pipelineTargetContexts = useMemo((): TargetContext[] | undefined => {
    if (!pipelineAction) return undefined;
    const resolution = bundledPipeline
      ? pipelineResolutionFromRaw(bundledPipeline.rawPipeline)
      : pipelineScopes;
    // Checked against the action's destination, as the shared document is.
    const resolved = resolveAutomationTargetRequirement(
      'worktree_pipeline',
      activity.installedFrom ? activity.targetRequirement : undefined,
      resolution,
      pipelineAction.target?.kind,
    );
    return resolved.status === 'resolved' ? resolved.contexts : undefined;
  }, [
    activity.installedFrom,
    activity.targetRequirement,
    bundledPipeline,
    pipelineAction,
    pipelineScopes,
  ]);

  const packageWorktree = useMemo(():
    | { projectId: string; worktreeId: string; repoId?: string }
    | undefined => {
    if (activity.action.type === 'worktree_session_prompt') {
      return {
        projectId: activity.action.workspaceId,
        worktreeId: activity.action.worktreeId,
      };
    }
    if (activity.action.type !== 'worktree_pipeline') return undefined;
    return (
      resolvedPipelineWorktree ??
      (activity.action.baseWorktreeId && activity.action.workspaceId
        ? {
            projectId: activity.action.workspaceId,
            worktreeId: activity.action.baseWorktreeId,
            ...(activity.action.repoId
              ? { repoId: activity.action.repoId }
              : {}),
          }
        : undefined)
    );
  }, [activity.action, resolvedPipelineWorktree]);

  const waitingOnData =
    agentLoading ||
    descriptionLoading ||
    (needsPluginResolution && catalogLoading) ||
    !pipelineIndexLoaded ||
    pipelineLoading ||
    sessionTargetLoading ||
    pipelineScopesLoading;
  const resolvedPlugins = useMemo(
    () =>
      needsPluginResolution && pluginSelections
        ? deriveShareablePluginsLenient(pluginSelections, rows, {
            packageLocalCapabilities: true,
          })
        : undefined,
    [needsPluginResolution, pluginSelections, rows],
  );
  const baseBuildOptions = useMemo((): BuildSharedAutomationDocumentOptions => {
    return {
      description,
      resolvedAgent: sharedAgent,
      includeRunCondition: includesRunCondition,
      ...(sessionTargetKind ? { sessionTargetKind } : {}),
      ...(declaredTargetContexts ? { declaredTargetContexts } : {}),
      ...(pipelineScopes ? { pipelineResolution: pipelineScopes } : {}),
      ...(resolvedPlugins ? { resolvedPlugins } : {}),
      ...(curatedPipelineKey ? { curatedPipelineKey } : {}),
      ...(sharedPipelineInstallPin ? { sharedPipelineInstallPin } : {}),
      ...(bundledPipeline
        ? {
            pipelineRawContent: bundledPipeline.rawPipeline,
            pipelineContentHash: bundledPipeline.contentHash,
          }
        : {}),
    };
  }, [
    bundledPipeline,
    curatedPipelineKey,
    declaredTargetContexts,
    description,
    sharedAgent,
    includesRunCondition,
    pipelineScopes,
    resolvedPlugins,
    sessionTargetKind,
    sharedPipelineInstallPin,
  ]);
  const runConditionCommand = activity.ifCommand?.trim() ?? '';
  const runConditionWarnings = useMemo(
    () =>
      runConditionCommand
        ? detectRunConditionShareWarnings(runConditionCommand)
        : [],
    [runConditionCommand],
  );
  const firstRunConditionWarning = runConditionWarnings[0];
  const runConditionMaySecret = firstRunConditionWarning === 'possible_secret';
  const runConditionCollapsedHint = !includesRunCondition
    ? runConditionMaySecret
      ? 'May contain a secret, kept private'
      : 'Run condition kept private'
    : firstRunConditionWarning
      ? AUTOMATION_RUN_CONDITION_SHARE_WARNING_SHORT_LABELS[
          firstRunConditionWarning
        ]
      : null;
  const buildResult = useMemo(() => {
    const built = buildSharedAutomationDocument(activity, baseBuildOptions);
    return !built.ok && agentError ? { ...built, detail: agentError } : built;
  }, [activity, baseBuildOptions, agentError]);
  const descriptionError =
    new TextEncoder().encode(description).length >
    MAX_SHARED_AUTOMATION_DESCRIPTION_BYTES
      ? DESCRIPTION_TOO_LONG_ERROR
      : null;
  const packageContentKey = useMemo(
    () => JSON.stringify({ name: activity.name, action: activity.action }),
    [activity.action, activity.name],
  );
  const packagePort = useMemo((): CapabilityPackageSharePort | null => {
    if (waitingOnData) return null;
    if (installedCapabilityPackage) {
      const installedAnalysis: PipelinePackageAnalysisSummary = {
        analysisId: `installed:${installedCapabilityPackage.digest}`,
        state: 'ready',
        pipelineContentHash: '0'.repeat(64),
        blockers: [],
        // Main holds no analysis for an installed package, so this review
        // never expires; an expired one would send Share into a recheck loop.
        expiresAt: INSTALLED_ANALYSIS_EXPIRES_AT,
        manifest: {
          version: 1,
          pipelineContentHash: '0'.repeat(64),
          resources: [
            {
              id: 'installed-capability-package',
              kind: 'pipeline_action',
              displayName: 'Installed capability package',
              sourceLabel: 'installed share',
              sourceVisibility: 'private',
              invocationKeys: [],
              dependencyResourceIds: [],
              trees: [],
            },
          ],
          bindings: [
            // Rebuilt for the workflow, the package binds its send step.
            installedWorkflow
              ? {
                  jobId: CHAT_AUTOMATION_JOB,
                  stepId: 'send',
                  resourceIds: ['installed-capability-package'],
                }
              : {
                  jobId: 'automation',
                  stepId: 'action',
                  resourceIds: ['installed-capability-package'],
                },
          ],
          environmentRequirements: [],
          totalFiles: 0,
          totalBytes: 0,
        },
      };
      return { analyze: () => Promise.resolve(installedAnalysis) };
    }
    return {
      analyze: async ({
        dismissedInvocations,
        dismissedReferences,
        pipelineSelections,
        audience,
      }): Promise<PipelinePackageAnalysisSummary> => {
        const summary = await analyzeWithFailureReason({
          rawContent: packageContentKey,
          activityId: activity.id,
          selections: pluginSelections ?? emptyPluginSelections(),
          ...(promptText ? { promptText } : {}),
          ...(packageWorktree ? { worktree: packageWorktree } : {}),
          ...(bundledPipeline
            ? { pipelineContent: bundledPipeline.rawPipeline }
            : {}),
          ...(dismissedInvocations !== undefined
            ? { dismissedInvocations: [...dismissedInvocations] }
            : {}),
          ...(dismissedReferences !== undefined
            ? { dismissedReferences: [...dismissedReferences] }
            : {}),
          ...(pipelineSelections !== undefined
            ? { pipelineSelections: [...pipelineSelections] }
            : {}),
          ...(pipelineDependencies.length > 0
            ? { pipelineDependencies: [...pipelineDependencies] }
            : {}),
          ...(audience === 'public' || (audience !== 'scoped' && publicAudience)
            ? { audience: 'public' as const }
            : {}),
          ...(serverRejectsPipelineDependencies
            ? { packagePipelines: false }
            : {}),
        });
        setLatestAnalysis(summary);
        return summary;
      },
      cancel: (analysisId) => api.cancelCapabilityPackageAnalysis(analysisId),
    };
  }, [
    activity.id,
    api,
    bundledPipeline,
    installedCapabilityPackage,
    installedWorkflow,
    packageContentKey,
    packageWorktree,
    pipelineDependencies,
    pluginSelections,
    promptText,
    publicAudience,
    serverRejectsPipelineDependencies,
    waitingOnData,
  ]);
  const usesPackagedPipelines =
    installedCapabilityPackage === undefined &&
    shippedPackagedPipelines(latestAnalysis).length > 0;

  /**
   * Publishes or resolves the share's link once the cloud accepted `detail`,
   * then records it as the share this panel reviews.
   */
  const finishShare = useCallback(
    async (
      input: ShareResourceShareInput,
      shared: SharedAutomationDetail,
      revokePublicShare:
        | { readonly externalId: string; readonly updatedAt: string }
        | undefined,
      expectedContentHash?: string,
    ): Promise<ShareResourceOutcome> => {
      let detail = shared;
      input.assertAllowed?.();
      pendingPublic.current = null;
      let link: ShareDialogLink | null = null;
      let message: string | undefined;
      if (input.scope === 'public') {
        try {
          if (
            expectedContentHash !== undefined &&
            (detail.contentHash !== expectedContentHash ||
              detail.publicShare?.upToDate === false)
          )
            throw new ShareConflictError();
          const published =
            expectedContentHash !== undefined &&
            detail.publicShare?.upToDate === true
              ? detail.publicShare
              : expectedContentHash === undefined
                ? await api.publishPublicShare(detail.id)
                : await api.publishPublicShare(detail.id, expectedContentHash);
          if (expectedContentHash !== undefined && published.upToDate === false)
            throw new ShareConflictError();
          detail = { ...detail, publicShare: published };
          link = await automationLinks.resolveLink({
            kind: 'public',
            id: detail.id,
            sharePath: published.sharePath,
          });
          if (!link.url) throw new Error(SHARE_RELOAD_MESSAGE);
        } catch (error: unknown) {
          input.assertAllowed?.();
          reportClientAppError(error);
          pendingPublic.current = {
            id: detail.id,
            ...(expectedContentHash === undefined
              ? {}
              : { expectedContentHash }),
          };
          const current = await readBackShare(
            detail.id,
            input.assertAllowed,
            false,
          );
          input.assertAllowed?.();
          onShared(current ?? detail);
          return {
            acceptedShare: deriveExistingShare(current ?? shared) ?? {
              audience: 'private',
            },
            publicLinkFailed: true,
            message: current
              ? 'The automation was saved, but the public link is not available here.'
              : 'The automation was saved, but the current audience and public link could not be verified.',
          };
        }
      } else if (detail.shareScope !== 'private' || detail.publicShare) {
        try {
          link = await automationLinks.resolveLink(
            detail.publicShare
              ? {
                  kind: 'public',
                  id: detail.id,
                  sharePath: detail.publicShare.sharePath,
                }
              : { kind: 'scoped', id: detail.id },
          );
          if (!link.url) throw new Error(SHARE_RELOAD_MESSAGE);
        } catch (error: unknown) {
          input.assertAllowed?.();
          reportClientAppError(error);
          const current = await readBackShare(
            detail.id,
            input.assertAllowed,
            false,
          );
          link = null;
          if (!current) {
            input.assertAllowed?.();
            onShared(detail);
            return {
              acceptedShare: deriveExistingShare(detail) ?? {
                audience: 'private',
              },
              message:
                'The automation was saved, but the current audience and link could not be verified.',
            };
          }
          detail = current;
          message = 'Access was updated, but the link could not be loaded.';
        }
      }
      input.assertAllowed?.();
      if (input.scope === 'public' || revokePublicShare)
        window.dispatchEvent(new Event(AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT));
      pendingShared.current = detail;
      setRemoteDetail(detail);
      setRemoteLink(link);
      setRemoteMissing(false);
      return {
        acceptedShare: deriveExistingShare({ ...detail, link }) ?? {
          audience: 'private',
        },
        ...(link ? { shareUrl: link.url } : {}),
        ...(message ? { message } : {}),
      };
    },
    [api, onShared, readBackShare],
  );

  /**
   * CAN-8296: an audience change on the existing share sends the reviewed
   * shared copy, never the local automation, so edits stay unpublished. Main
   * sends the stored copy under the reviewed hash; this document also keeps
   * an older host that ignores `keepsPublishedContent` from publishing edits.
   */
  const changeAudience = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      const remoteId = getLinkedRemoteId();
      if (remoteId && remoteMissing) throw new Error(SHARE_MISSING_MESSAGE);
      if (
        !remoteId ||
        remoteDetail?.id !== remoteId ||
        !isSharedAutomationContentHash(remoteDetail.contentHash)
      )
        throw new Error(SHARE_RELOAD_MESSAGE);
      const reviewed = remoteDetail;
      const revokePublicShare =
        input.scope !== 'public' &&
        !input.preservePublicLink &&
        reviewed.publicShare
          ? {
              externalId: reviewed.publicShare.externalId,
              updatedAt: reviewed.publicShare.updatedAt,
            }
          : undefined;
      let detail: SharedAutomationDetail;
      try {
        input.assertAllowed?.();
        detail = unwrapShareOperationResult(
          await api.updateShared({
            activityId: activity.id,
            automationId: reviewed.id,
            automation: reviewed.automation,
            expectedContentHash: reviewed.contentHash,
            keepsPublishedContent: true,
            ...(revokePublicShare ? { revokePublicShare } : {}),
            ...shareOwnerFields(input, reviewed),
          }),
        );
      } catch (error: unknown) {
        throw await reconcileUpdateFailure(
          reviewed.id,
          error,
          input.assertAllowed,
        );
      }
      return finishShare(
        input,
        detail,
        revokePublicShare,
        reviewed.contentHash,
      );
    },
    [
      activity.id,
      api,
      finishShare,
      getLinkedRemoteId,
      reconcileUpdateFailure,
      remoteDetail,
      remoteMissing,
    ],
  );

  /**
   * What an audience change on the existing share does to its content. A
   * scoped copy with a package may hold files kept to teams and
   * organizations, so making it public rebuilds the package from the
   * automation as it is now, behind the public confirmation.
   */
  const audienceChange = useCallback(
    (nextScope: ShareResourceScope): ShareAudienceChange =>
      nextScope === 'public' &&
      !remoteDetail?.publicShare &&
      remoteDetail?.automation.capabilityPackage !== undefined
        ? 'publishes-changes'
        : 'keeps-published-version',
    [remoteDetail],
  );

  const share = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      if (input.keepPublishedVersion === true) return changeAudience(input);
      input.assertAllowed?.();
      const remoteId = getLinkedRemoteId();
      const reviewed = remoteId ? remoteDetail : null;
      if (remoteId && remoteMissing) throw new Error(SHARE_MISSING_MESSAGE);
      if (remoteId && (reviewed?.id !== remoteId || !reviewed.contentHash))
        throw new Error(SHARE_RELOAD_MESSAGE);
      if (!buildResult.ok) {
        throw new Error('This automation cannot be shared yet.');
      }
      if (
        !input.update &&
        input.scope === 'public' &&
        reviewed &&
        (audienceChange('public') !== 'publishes-changes' ||
          !input.packageSelection)
      )
        throw new Error(SHARE_RELOAD_MESSAGE);
      if (declaredTargetContexts !== undefined && !activity.installedFrom) {
        const persisted = await api.update({
          id: activity.id,
          targetRequirement: { contexts: declaredTargetContexts },
        });
        if (!persisted.ok) throw new Error(persisted.error);
      }
      const selection = input.packageSelection ?? null;
      let outgoing = buildResult.document;
      let committedPackageUploadId: string | undefined;
      if (selection !== null) {
        // A packaged install shared as its workflow keeps its install pinned
        // to the chat it shows, so the pin check hashes that chat.
        const expectedInstalledPackageContentHash = installedWorkflow
          ? await hashPipelineDocumentYaml(
              JSON.stringify({
                name: chatProjection.name,
                action: chatProjection.action,
              }),
            )
          : installedCapabilityPackage
            ? (bundledPipeline?.contentHash ??
              (await hashPipelineDocumentYaml(packageContentKey)))
            : undefined;
        const rebind =
          installedWorkflow !== null
            ? {
                packageRef: installedCapabilityPackage,
                workflow: bundledPipeline?.rawPipeline,
                pin: expectedInstalledPackageContentHash,
              }
            : null;
        if (
          rebind !== null &&
          (rebind.packageRef === undefined ||
            rebind.workflow === undefined ||
            rebind.pin === undefined ||
            rebind.pin === null)
        )
          throw new Error('The automation’s workflow could not be read.');
        const committed = unwrapShareOperationResult(
          await api.commitCapabilityPackage(
            rebind?.packageRef !== undefined &&
              rebind.workflow !== undefined &&
              typeof rebind.pin === 'string'
              ? {
                  localAutomationId: activity.id,
                  packageRef: rebind.packageRef,
                  expectedPackageContentHash: rebind.pin,
                  reboundWorkflow: rebind.workflow,
                }
              : installedCapabilityPackage
                ? {
                    localAutomationId: activity.id,
                    packageRef: installedCapabilityPackage,
                    expectedPackageContentHash:
                      expectedInstalledPackageContentHash ?? null,
                  }
                : {
                    analysisId: selection.analysisId,
                    selectedOptionalResourceIds: [
                      ...selection.selectedOptionalResourceIds,
                    ],
                  },
          ),
        );
        committedPackageUploadId = committed.committedPackageUploadId;
        const packagedPipelines = installedCapabilityPackage
          ? []
          : shippedPackagedPipelines(selection.analysis);
        const rebuilt = buildSharedAutomationDocument(activity, {
          ...baseBuildOptions,
          ...(baseBuildOptions.resolvedPlugins
            ? {
                resolvedPlugins: {
                  plugins: (Array.isArray(baseBuildOptions.resolvedPlugins)
                    ? baseBuildOptions.resolvedPlugins
                    : baseBuildOptions.resolvedPlugins.plugins
                  ).filter(isReferenceOnlyBuiltIn),
                  dropped: Array.isArray(baseBuildOptions.resolvedPlugins)
                    ? []
                    : baseBuildOptions.resolvedPlugins.dropped,
                },
              }
            : {}),
          capabilityPackage: committed.capabilityPackage,
          ...(packagedPipelines.length > 0 ? { packagedPipelines } : {}),
        });
        if (!rebuilt.ok) {
          throw new Error(
            rebuilt.reasons.includes('pipeline_dependencies_stale')
              ? AUTOMATION_SHARE_BLOCK_MESSAGES.pipeline_dependencies_stale
              : 'The packaged automation could not be prepared.',
          );
        }
        outgoing = rebuilt.document;
      }

      // CAN-6455: a chat document without a package shares
      // as its workflow when the shared converter accepts it, once the server
      // takes v6 documents; otherwise the chat form, as before.
      if (
        serverAcceptsPipelineTarget &&
        outgoing.action.type !== 'worktree_pipeline' &&
        outgoing.capabilityPackage === undefined
      ) {
        const workflow = await sharedWorkflowForm(outgoing);
        if (workflow) outgoing = workflow;
      }

      const ownerFields = shareOwnerFields(input, remoteDetail);
      // CAN-10044 rule C1: main pins the packaged workflow's plugin defaults
      // from its YAML; it uses this text only when it hashes to the
      // document's packaged pipeline.
      const packagedWorkflow =
        outgoing.action.type === 'worktree_pipeline' &&
        outgoing.action.pipeline.source === 'packaged' &&
        bundledPipeline
          ? { packagedWorkflowYaml: bundledPipeline.rawPipeline }
          : {};
      const create = async (): Promise<SharedAutomationDetail> => {
        input.assertAllowed?.();
        return unwrapShareOperationResult(
          await api.createShared({
            activityId: activity.id,
            automation: outgoing,
            ...(committedPackageUploadId ? { committedPackageUploadId } : {}),
            ...packagedWorkflow,
            // Fork lineage names a team share. A public-share id or a curated
            // catalog key is a different namespace and is never one.
            ...(activity.installedFrom &&
            (activity.installedFrom.sourceKind ?? 'shared') === 'shared'
              ? {
                  savedFrom: {
                    remoteId: activity.installedFrom.remoteId,
                    contentHash: activity.installedFrom.contentHash,
                  },
                }
              : {}),
            ...ownerFields,
          }),
        );
      };
      const revokePublicShare =
        input.scope !== 'public' &&
        !input.preservePublicLink &&
        remoteDetail?.publicShare
          ? {
              externalId: remoteDetail.publicShare.externalId,
              updatedAt: remoteDetail.publicShare.updatedAt,
            }
          : undefined;
      let detail: SharedAutomationDetail;
      if (reviewed) {
        try {
          input.assertAllowed?.();
          detail = unwrapShareOperationResult(
            await api.updateShared({
              activityId: activity.id,
              automationId: reviewed.id,
              automation: outgoing,
              expectedContentHash: reviewed.contentHash,
              ...(committedPackageUploadId ? { committedPackageUploadId } : {}),
              ...packagedWorkflow,
              ...(revokePublicShare ? { revokePublicShare } : {}),
              ...ownerFields,
            }),
          );
        } catch (error: unknown) {
          throw await reconcileUpdateFailure(
            reviewed.id,
            error,
            input.assertAllowed,
          );
        }
      } else {
        detail = await create();
        createdRemoteId.current = detail.id;
        hydratedDraft.current = detail.id;
      }

      return finishShare(input, detail, revokePublicShare);
    },
    [
      activity,
      api,
      audienceChange,
      baseBuildOptions,
      buildResult,
      chatProjection.action,
      chatProjection.name,
      declaredTargetContexts,
      bundledPipeline,
      changeAudience,
      finishShare,
      installedCapabilityPackage,
      installedWorkflow,
      getLinkedRemoteId,
      packageContentKey,
      reconcileUpdateFailure,
      remoteDetail,
      remoteMissing,
      serverAcceptsPipelineTarget,
    ],
  );

  const retryPublicLink = useCallback(
    async (assertCurrent?: () => void): Promise<ShareResourceOutcome> => {
      assertCurrent?.();
      const pending = pendingPublic.current;
      if (!pending) return { publicLinkFailed: true };
      const detail = await readBackShare(pending.id, assertCurrent, false);
      if (!detail) throw new Error(SHARE_RELOAD_MESSAGE);
      if (
        pending.expectedContentHash !== undefined &&
        (detail.contentHash !== pending.expectedContentHash ||
          detail.publicShare?.upToDate === false)
      )
        throw new SharePublicLinkRefusedError(SHARE_RELOAD_MESSAGE);
      return finishShare(
        {
          scope: 'public',
          ...(assertCurrent ? { assertAllowed: assertCurrent } : {}),
        },
        detail,
        undefined,
        pending.expectedContentHash,
      );
    },
    [finishShare, readBackShare],
  );

  const handleCompleted = useCallback((): void => {
    if (!pendingShared.current) return;
    const detail = pendingShared.current;
    onShared(detail);
    pendingShared.current = null;
  }, [onShared]);

  // What stops the automation from being shared, shown under General access
  // (CAN-8228): access changes wait until it's fixed.
  const reviewedShareUnavailable =
    (listedRemoteId !== undefined || remoteMissing) &&
    !remoteDetail &&
    !descriptionLoading;
  const shareBlockedReason = reviewedShareUnavailable ? (
    remoteMissing ? (
      SHARE_MISSING_MESSAGE
    ) : (
      SHARE_RELOAD_MESSAGE
    )
  ) : sharedPipelinePinError ? (
    <span data-testid="share-automation-blockers">
      {sharedPipelinePinError}
    </span>
  ) : descriptionError !== null ? (
    descriptionError
  ) : !buildResult.ok &&
    !(
      waitingOnData &&
      buildResult.reasons.every((reason) =>
        TARGET_RESOLUTION_REASONS.has(reason),
      )
    ) ? (
    <div
      className="flex flex-col gap-1"
      data-testid="share-automation-blockers"
    >
      {buildResult.reasons.map((reason) => (
        <p key={reason}>
          {MODEL_PRESET_SHARE_BLOCK_MESSAGES[reason] ??
            AUTOMATION_SHARE_BLOCK_MESSAGES[reason]}
        </p>
      ))}
      {buildResult.detail && <p>{buildResult.detail}</p>}
    </div>
  ) : waitingOnData ? (
    'Checking this automation…'
  ) : undefined;
  const workflowVersion =
    sharedPipelineInstallPin?.pipelineContentHash.slice(0, 7) ??
    bundledPipeline?.contentHash.slice(0, 7) ??
    null;

  const extraOptions = useCallback(
    ({ packageReview }: ShareResourceExtraOptionsContext) => (
      <Stack gap="group">
        <FormField label="Description (optional)" error={descriptionError}>
          {(control) => (
            <TextArea
              {...control}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={3}
              placeholder="Describe what this automation does."
              data-testid="share-automation-description"
            />
          )}
        </FormField>
        {workflowVersion !== null && (
          <div
            className="flex items-baseline gap-2 text-s"
            data-testid="share-automation-workflow-version"
          >
            <span className="fg-secondary">Workflow version</span>
            <span className="font-mono text-xs fg-primary">
              {workflowVersion}
            </span>
          </div>
        )}
        {pipelineTargetContexts !== undefined &&
          pipelineTargetContexts.length > 1 && (
            <div className="text-s">
              <Fieldset
                gap="tight"
                legend={
                  <span className="fg-secondary">{TARGET_NARROWING_LABEL}</span>
                }
                data-testid="share-automation-target-narrowing"
              >
                {TARGET_NARROWING_CHOICES.map(({ context, label, testId }) => {
                  const selected =
                    declaredTargetContexts ?? pipelineTargetContexts;
                  const checked = selected.includes(context);
                  return (
                    <ShareCheckbox
                      key={context}
                      checked={checked}
                      // At least one context must stay allowed.
                      disabled={checked && selected.length === 1}
                      onChange={(next) =>
                        setDeclaredTargetContexts(
                          pipelineTargetContexts.filter((candidate) =>
                            candidate === context
                              ? next
                              : selected.includes(candidate),
                          ),
                        )
                      }
                      inputTestId={testId}
                    >
                      {label}
                    </ShareCheckbox>
                  );
                })}
              </Fieldset>
            </div>
          )}
        {buildResult.ok &&
          !(
            pipelineTargetContexts !== undefined &&
            pipelineTargetContexts.length > 1
          ) && (
            <AutomationTargetRequirementLine
              automation={buildResult.document}
              {...(pipelineTargetContexts !== undefined
                ? { resolvedTargetContexts: pipelineTargetContexts }
                : {})}
            />
          )}
        {buildResult.ok &&
          buildResult.notices.includes('pipeline_definition_bundled') && (
            <Notice
              intent="neutral"
              data-testid="share-automation-included-notices"
            >
              <p>Included with this automation:</p>
              <ul className="list-disc pl-5">
                <li>
                  {AUTOMATION_SHARE_NOTICE_MESSAGES.pipeline_definition_bundled}
                </li>
              </ul>
            </Notice>
          )}
        {buildResult.ok &&
          buildResult.notices.some(
            (notice) => notice !== 'pipeline_definition_bundled',
          ) && (
            <Notice intent="attention" data-testid="share-automation-notices">
              <p>Kept private when sharing:</p>
              <ul className="list-disc pl-5">
                {buildResult.notices
                  .filter((notice) => notice !== 'pipeline_definition_bundled')
                  .map((notice) => (
                    <li key={notice}>
                      {notice === 'local_agent_model_stripped'
                        ? 'This model preset stays on this computer. Recipients use their default model.'
                        : AUTOMATION_SHARE_NOTICE_MESSAGES[notice]}
                    </li>
                  ))}
              </ul>
            </Notice>
          )}
        {buildResult.ok && (resolvedPlugins?.dropped.length ?? 0) > 0 && (
          <Notice intent="attention">
            <p>Local capabilities kept private:</p>
            <ul
              className="list-disc pl-5"
              data-testid="share-automation-dropped-plugins"
            >
              {resolvedPlugins?.dropped.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          </Notice>
        )}
        {runConditionCommand && (
          <Stack gap="inline" data-testid="share-automation-run-condition">
            <ShareCheckbox
              checked={includesRunCondition}
              onChange={setIncludeRunCondition}
              disabled={!serverAcceptsRunCondition || !runConditionShareable}
              inputTestId="share-automation-include-run-condition"
            >
              Include run-condition command
            </ShareCheckbox>
            {cloudAccount !== null && !serverAcceptsRunCondition && (
              <p
                className="text-xs fg-secondary"
                data-testid="share-automation-run-condition-unsupported"
              >
                The server can’t receive run-condition commands yet.
              </p>
            )}
            {serverAcceptsRunCondition && !runConditionShareable && (
              <p
                className="text-xs fg-secondary"
                data-testid="share-automation-run-condition-hidden-characters"
              >
                This command has hidden characters, so it can't be shared.
              </p>
            )}
            <CodeBlock
              data-testid="share-automation-run-condition-command"
              variant="panel"
              className="max-h-32"
            >
              {runConditionCommand}
            </CodeBlock>
            {!includesRunCondition &&
              serverAcceptsRunCondition &&
              runConditionShareable &&
              runConditionMaySecret && (
                <p
                  className="text-xs fg-secondary"
                  data-testid="share-automation-run-condition-secret-off"
                >
                  The command may contain a secret, so it's off by default.
                </p>
              )}
            {includesRunCondition && runConditionWarnings.length > 0 && (
              <Stack
                gap="tight"
                data-testid="share-automation-run-condition-warnings"
              >
                {runConditionWarnings.map((warning) => (
                  <p key={warning} className="text-xs fg-secondary">
                    {AUTOMATION_RUN_CONDITION_SHARE_WARNING_MESSAGES[warning]}
                  </p>
                ))}
              </Stack>
            )}
          </Stack>
        )}
        {packageReview}
        {buildResult.ok && (
          <div
            className="flex flex-col gap-1"
            data-testid="share-automation-preview"
          >
            <Heading level={3} variant="title">
              Shared document
            </Heading>
            <CodeBlock variant="panel" wrap="none" className="max-h-52">
              {JSON.stringify(buildResult.document, null, 2)}
            </CodeBlock>
          </div>
        )}
      </Stack>
    ),
    [
      buildResult,
      cloudAccount,
      declaredTargetContexts,
      description,
      descriptionError,
      includesRunCondition,
      pipelineTargetContexts,
      resolvedPlugins?.dropped,
      runConditionCommand,
      runConditionMaySecret,
      runConditionShareable,
      runConditionWarnings,
      serverAcceptsRunCondition,
      workflowVersion,
    ],
  );

  const contentRevision = useMemo(
    () =>
      JSON.stringify([
        contentKey,
        buildResult.ok ? buildResult.document : null,
      ]),
    [buildResult, contentKey],
  );
  const panelEdits =
    remoteDetail !== null &&
    buildResult.ok &&
    (buildResult.document.description !== remoteDetail.automation.description ||
      JSON.stringify(buildResult.document.targetRequirement?.contexts) !==
        JSON.stringify(remoteDetail.automation.targetRequirement?.contexts) ||
      buildResult.document.runCondition?.command !==
        remoteDetail.automation.runCondition?.command);
  const existingShare = remoteDetail
    ? (deriveExistingShare({
        ...remoteDetail,
        link: remoteLink,
        ...(panelEdits
          ? { unpublishedChanges: true }
          : automationUnpublishedChanges(
              localContentHash,
              listed.remote,
              remoteDetail.contentHash,
            )),
      }) ?? { audience: 'private' as const })
    : undefined;

  const revokePublicLink = useCallback(
    async (assertCurrent?: () => void): Promise<void> => {
      assertCurrent?.();
      if (!remoteDetail?.publicShare) return;
      await api.revokePublicShare(remoteDetail.id);
      assertCurrent?.();
      setRemoteDetail({ ...remoteDetail, publicShare: null });
      assertCurrent?.();
      window.dispatchEvent(new Event(AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT));
    },
    [api, remoteDetail],
  );

  return (
    <DesktopShareResourceDialog
      marketplace={{ kind: 'automation', resourceKey: activity.id }}
      resourceNoun="automation"
      testIdPrefix="share-automation"
      requiredCapability={
        !buildResult.ok
          ? AUTOMATIONS_CRUD_CAPABILITY
          : buildResult.document.version ===
              SHARED_AUTOMATION_PIPELINE_TARGET_API_VERSION
            ? SHARED_AUTOMATION_PIPELINE_TARGET_CAPABILITY
            : usesPackagedPipelines ||
                buildResult.document.version ===
                  SHARED_AUTOMATION_PIPELINE_DEPENDENCIES_API_VERSION
              ? SHARED_AUTOMATION_PIPELINE_DEPENDENCIES_CAPABILITY
              : buildResult.document.version ===
                  SHARED_AUTOMATION_RUN_CONDITION_API_VERSION
                ? SHARED_AUTOMATION_RUN_CONDITION_CAPABILITY
                : buildResult.document.version ===
                    SHARED_AUTOMATION_TARGET_REQUIREMENT_API_VERSION
                  ? SHARED_AUTOMATION_TARGET_REQUIREMENT_CAPABILITY
                  : AUTOMATIONS_CRUD_CAPABILITY
      }
      scopes={SHARE_SCOPES}
      subtitle={activity.name}
      landing="marketplace"
      shareDisabled={
        waitingOnData ||
        reviewedShareUnavailable ||
        descriptionError !== null ||
        sharedPipelinePinError !== null ||
        !buildResult.ok
      }
      {...(shareBlockedReason === undefined
        ? {}
        : { shareDisabledReason: shareBlockedReason })}
      capabilityPackage={{
        port: packagePort,
        placement: 'host',
        audienceSensitive: true,
        ...(pipelineAdd ? { pipelineAdd } : {}),
      }}
      preflight={loadExistingShare}
      contentRevision={contentRevision}
      reviewRevision={JSON.stringify([
        remoteDetail?.id,
        remoteDetail?.contentHash,
        remoteDetail?.publicShare?.updatedAt,
        contentRevision,
      ])}
      {...(existingShare ? { existingShare } : {})}
      audienceChange={audienceChange}
      narrowedAccessNote={NARROWED_ACCESS_NOTE}
      keepsOrganizationOwnership
      extraOptions={extraOptions}
      {...(runConditionCollapsedHint === null
        ? {}
        : { includesSummary: runConditionCollapsedHint })}
      share={share}
      retryPublicLink={retryPublicLink}
      {...(canManagePublicLink(remoteDetail) ? { revokePublicLink } : {})}
      unshareId={remoteDetail?.canDelete ? remoteDetail.id : null}
      onClose={onClose}
      onOpenAccountSettings={onOpenAccountSettings}
      onCompleted={handleCompleted}
      onStateChange={handleDialogStateChange}
    />
  );
}
