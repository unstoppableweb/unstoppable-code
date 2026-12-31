import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { unwrapShareOperationResult } from '@/lib/sharing/share-operation-result';
import {
  agentSharePath,
  serializeSharedAgentForHash,
} from '@canopy/protocol/agents';
import type { PipelinePackageRef } from '@canopy/protocol/pipelines';
import type {
  AgentModelDefinition,
  SharedAgentDetail,
  SharedAgentDocument,
} from '@canopy/execution-engine/types/agent-models';
import {
  CapabilityPackageAnalysisError,
  ShareConflictError,
  deriveExistingShare,
  existingShareLoadFailure,
  shareOwnerFields,
  type CapabilityPackageSharePort,
  type ShareDialogLink,
  type ShareResourceDialogState,
  type ShareResourceOutcome,
  type ShareResourceScope,
  type ShareResourceShareInput,
} from '@canopy/ui-app/sharing';
import { DesktopShareResourceDialog } from '@/components/shared/share/DesktopShareResourceDialog';
import { useUnifiedTableData } from '@/hooks/useUnifiedTableData';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { deriveShareablePluginsLenient } from '@/lib/agentSharing';
import {
  AGENT_PUBLIC_SHARE_CHANGED_EVENT,
  createShareLinkResolver,
  resolveSharedAgentUrl,
} from '@/lib/share-links';
import {
  missingRemoteShareCanBeRecreated,
  readSharedResourceErrorStatus,
} from '@/lib/sharedResourceErrors';
import { canManagePublicLink } from '@/components/shared/share/canManagePublicLink';
import { agentUnpublishedChanges } from '@/lib/sharing/unpublished-changes';
import { sha256Hex } from '@/lib/sharing/content-hash';

const AGENTS_CRUD_CAPABILITY = 'agents-crud-v1';
const SHARE_SCOPES: readonly ShareResourceScope[] = [
  'team',
  'organization',
  'public',
];
const agentLinks = createShareLinkResolver(
  agentSharePath,
  resolveSharedAgentUrl,
  'agent',
);

/** A preset's link to its cloud share, as main's agent store records it. */
type AgentRemoteLink = Pick<
  AgentModelDefinition,
  'remoteId' | 'remoteAccountId' | 'remoteContentHash'
>;

function remoteLinkOf(agent: AgentModelDefinition): AgentRemoteLink {
  return {
    ...(agent.remoteId ? { remoteId: agent.remoteId } : {}),
    ...(agent.remoteAccountId
      ? { remoteAccountId: agent.remoteAccountId }
      : {}),
    ...(agent.remoteContentHash
      ? { remoteContentHash: agent.remoteContentHash }
      : {}),
  };
}

interface ShareAgentModalProps {
  agent: AgentModelDefinition;
  onClose: () => void;
  onOpenAccountSettings: () => void;
  onShared: (detail: SharedAgentDetail) => void;
  /** The public link was removed; the Shared list should drop the row. */
  onPublicLinkRemoved?: () => void;
}

/** Agent-specific payload and package binding around the common share dialog. */
export function ShareAgentModal({
  agent,
  onClose,
  onOpenAccountSettings,
  onShared,
  onPublicLinkRemoved,
}: ShareAgentModalProps): JSX.Element {
  const [remoteDetail, setRemoteDetail] = useState<SharedAgentDetail | null>(
    null,
  );
  const [remoteLoadRevision, setRemoteLoadRevision] = useState(0);
  const [remoteLink, setRemoteLink] = useState<ShareDialogLink | null>(null);
  const [dialogState, setDialogState] = useState<ShareResourceDialogState>({
    audience: null,
    available: false,
    busy: false,
    status: 'idle',
    copied: false,
  });
  const pendingShared = useRef<SharedAgentDetail | null>(null);
  // The preset as main stored it at the last read (CAN-10117): the daemon
  // publishes main's definition, so the dialog hashes and sends that one, not
  // the snapshot it opened with. Every preset edit broadcasts a change, and
  // the reload it starts reads this again.
  const [definition, setDefinition] = useState<AgentModelDefinition>(agent);
  const { rows, loading: catalogLoading } = useUnifiedTableData({
    includeCollections: false,
    includeMcp: false,
  });
  const shareablePlugins = useMemo(
    () =>
      deriveShareablePluginsLenient(definition.pluginSelections, rows, {
        packageLocalCapabilities: true,
      }),
    [definition.pluginSelections, rows],
  );

  // CAN-10113: the share this dialog reads and updates is the preset's cloud
  // link as main stores it now. `agent` is the snapshot the dialog opened
  // with: after a first share, or a share recreated under a new id, its link
  // is missing or stale, while main links the preset before the share replies.
  const currentDefinition =
    useCallback(async (): Promise<AgentModelDefinition> => {
      const current = await window.agents.get(agent.id);
      return current ?? agent;
    }, [agent]);

  const loadExistingShare = useCallback(
    async (assertCurrent?: () => void) => {
      void remoteLoadRevision;
      assertCurrent?.();
      setRemoteDetail(null);
      assertCurrent?.();
      setRemoteLink(null);
      // A failed read rejects, and the dialog shows its blocked state.
      const current = await currentDefinition();
      assertCurrent?.();
      setDefinition(current);
      const link = remoteLinkOf(current);
      if (!link.remoteId) return { status: 'ready' } as const;
      try {
        const detail = await window.agents.getShared(link.remoteId);
        assertCurrent?.();
        setRemoteDetail(detail);
        const refreshedLink = await agentLinks.linkFromDetail(detail);

        assertCurrent?.();

        setRemoteLink(refreshedLink);
        return { status: 'ready' } as const;
      } catch (error: unknown) {
        if (readSharedResourceErrorStatus(error) === 404) {
          return (await missingRemoteShareCanBeRecreated(link.remoteAccountId))
            ? ({ status: 'ready' } as const)
            : existingShareLoadFailure('agent');
        }
        return existingShareLoadFailure('agent');
      }
    },
    [currentDefinition, remoteLoadRevision],
  );

  useEffect(() => {
    const reload = (): void => {
      setRemoteLoadRevision((revision) => revision + 1);
    };
    window.addEventListener(AGENT_PUBLIC_SHARE_CHANGED_EVENT, reload);
    // Main announces a public link it published or revoked (CAN-6003).
    const unsubscribe = window.agents.onChanged(reload);
    return (): void => {
      window.removeEventListener(AGENT_PUBLIC_SHARE_CHANGED_EVENT, reload);
      unsubscribe();
    };
  }, []);

  const packagePort = useMemo((): CapabilityPackageSharePort | null => {
    if (catalogLoading) return null;
    return {
      analyze: ({ dismissedInvocations }) =>
        window.agents
          .analyzeCapabilityPackage({
            agentModelId: agent.id,
            ...(dismissedInvocations !== undefined
              ? { dismissedInvocations: [...dismissedInvocations] }
              : {}),
          })
          .catch((error: unknown) => {
            // Keeps the typed failure so a background service outage shows
            // its standard failure and repair step (CAN-10577). No message:
            // other failures keep the generic copy alone.
            const appError = toAppError(resolveClientAppError(error));
            throw new CapabilityPackageAnalysisError(
              '',
              appError === undefined ? {} : { appError },
            );
          }),
      cancel: (analysisId) =>
        window.agents.cancelCapabilityPackageAnalysis(analysisId),
    };
  }, [agent.id, catalogLoading]);

  const document = useMemo(
    (): SharedAgentDocument => ({
      version: 1,
      id: definition.id,
      name: definition.name,
      baseModel: definition.baseModel,
      instructions: definition.instructions,
      plugins: shareablePlugins.plugins,
    }),
    [
      definition.baseModel,
      definition.id,
      definition.instructions,
      definition.name,
      shareablePlugins.plugins,
    ],
  );
  // The cloud's hash of the document a share would send (CAN-8242). Only
  // known once the plugin catalog has loaded, since it decides the plugins.
  const [localContentHash, setLocalContentHash] = useState<string | null>(null);
  // A string, so a re-derived but equal document doesn't hash again.
  const hashInput = useMemo(
    () => serializeSharedAgentForHash(document),
    [document],
  );
  useEffect(() => {
    setLocalContentHash(null);
    if (catalogLoading) return undefined;
    let cancelled = false;
    void sha256Hex(hashInput).then(
      (hash) => {
        if (!cancelled) setLocalContentHash(hash);
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [catalogLoading, hashInput]);

  const share = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      // Read before the package commit, so a failed read uploads nothing.
      const link = remoteLinkOf(await currentDefinition());
      input.assertAllowed?.();
      // The hash of the share this write updates: the detail this dialog
      // holds only while it is that share.
      const expectedContentHash =
        remoteDetail !== null && remoteDetail.id === link.remoteId
          ? remoteDetail.contentHash
          : link.remoteContentHash;
      const selection = input.packageSelection;
      let capabilityPackage: PipelinePackageRef | undefined;
      let committedPackageUploadId: string | undefined;
      if (selection) {
        const committed = unwrapShareOperationResult(
          await window.agents.commitCapabilityPackage({
            analysisId: selection.analysisId,
            selectedOptionalResourceIds: [
              ...selection.selectedOptionalResourceIds,
            ],
          }),
        );
        capabilityPackage = committed.capabilityPackage;
        committedPackageUploadId = committed.committedPackageUploadId;
      }

      const owner = shareOwnerFields(input, remoteDetail);
      const packageFields =
        selection === null
          ? { capabilityPackage: null }
          : {
              ...(capabilityPackage ? { capabilityPackage } : {}),
              ...(committedPackageUploadId ? { committedPackageUploadId } : {}),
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

      input.assertAllowed?.();
      let detail: SharedAgentDetail;
      if (link.remoteId) {
        try {
          detail = unwrapShareOperationResult(
            await window.agents.updateShared({
              agentId: link.remoteId,
              agent: document,
              ...(expectedContentHash ? { expectedContentHash } : {}),
              ...(revokePublicShare ? { revokePublicShare } : {}),
              ...owner,
              ...packageFields,
            }),
          );
        } catch (error: unknown) {
          const status = readSharedResourceErrorStatus(error);
          if (status === 409) throw new ShareConflictError();
          if (
            status !== 404 ||
            !(await missingRemoteShareCanBeRecreated(link.remoteAccountId))
          )
            throw error;
          input.assertAllowed?.();
          detail = unwrapShareOperationResult(
            await window.agents.createShared({
              agent: document,
              ...owner,
              ...packageFields,
            }),
          );
        }
      } else {
        detail = unwrapShareOperationResult(
          await window.agents.createShared({
            agent: document,
            ...owner,
            ...packageFields,
          }),
        );
      }

      input.assertAllowed?.();
      let shareUrl: string | undefined;
      let publicLinkFailed = false;
      if (input.scope === 'public') {
        try {
          const publicShare = await window.agents.publishPublicShare(detail.id);
          detail = { ...detail, publicShare };
          const link = await agentLinks.resolveLink({
            kind: 'public',
            id: detail.id,
            sharePath: publicShare.sharePath,
          });
          shareUrl = link.url;
          input.assertAllowed?.();
          setRemoteLink(link);
        } catch {
          publicLinkFailed = true;
        }
      } else {
        if (revokePublicShare) {
          detail = { ...detail, publicShare: null };
        }
        if (input.scope === 'team' || input.scope === 'organization') {
          const link = await agentLinks.resolveLink({
            kind: 'scoped',
            id: detail.id,
          });
          shareUrl = link.url;
          input.assertAllowed?.();
          setRemoteLink(link);
        }
      }

      input.assertAllowed?.();

      pendingShared.current = detail;
      input.assertAllowed?.();
      setRemoteDetail(detail);
      return {
        ...(shareUrl ? { shareUrl } : {}),
        ...(publicLinkFailed ? { publicLinkFailed: true } : {}),
      };
    },
    [currentDefinition, document, remoteDetail],
  );

  const retryPublicLink = useCallback(
    async (assertCurrent?: () => void): Promise<ShareResourceOutcome> => {
      assertCurrent?.();
      const detail = pendingShared.current;
      if (!detail) return { publicLinkFailed: true };
      const publicShare = await window.agents.publishPublicShare(detail.id);
      const next = { ...detail, publicShare };
      assertCurrent?.();
      pendingShared.current = next;
      assertCurrent?.();
      setRemoteDetail(next);
      const link = await agentLinks.resolveLink({
        kind: 'public',
        id: detail.id,
        sharePath: publicShare.sharePath,
      });
      assertCurrent?.();
      setRemoteLink(link);
      return { shareUrl: link.url };
    },
    [],
  );

  const handleCompleted = useCallback((): void => {
    if (!pendingShared.current) return;
    const detail = pendingShared.current;
    onShared(detail);
    pendingShared.current = null;
  }, [onShared]);

  const publicShareState =
    !dialogState.available || !remoteDetail
      ? 'unavailable'
      : !remoteDetail.publicShare
        ? 'unpublished'
        : remoteDetail.publicShare.upToDate
          ? 'published'
          : 'stale';
  useCurrentUiStateReporter('agents.shareModal', {
    open: true,
    localAgentId: agent.id,
    ...(remoteDetail ? { sharedAgentId: remoteDetail.id } : {}),
    state: publicShareState,
    busy: dialogState.busy,
    copied: dialogState.copied,
    ...(remoteDetail ? { canUpdate: remoteDetail.canUpdate } : {}),
  });

  const revokePublicShare = useCallback(
    async (assertCurrent?: () => void): Promise<void> => {
      assertCurrent?.();
      if (!remoteDetail?.publicShare) return;
      await window.agents.revokePublicShare(remoteDetail.id);
      assertCurrent?.();
      setRemoteDetail({ ...remoteDetail, publicShare: null });
      assertCurrent?.();
      window.dispatchEvent(new Event(AGENT_PUBLIC_SHARE_CHANGED_EVENT));
      assertCurrent?.();
      onPublicLinkRemoved?.();
    },
    [onPublicLinkRemoved, remoteDetail],
  );

  const existingShare = remoteDetail
    ? deriveExistingShare({
        ...remoteDetail,
        link: remoteLink,
        ...agentUnpublishedChanges(
          {
            contentHash: localContentHash,
            pluginSelections: definition.pluginSelections,
          },
          remoteDetail,
        ),
      })
    : undefined;

  return (
    <DesktopShareResourceDialog
      marketplace={{ kind: 'agent', resourceKey: agent.id }}
      resourceNoun="model preset"
      testIdPrefix="share-agent"
      requiredCapability={AGENTS_CRUD_CAPABILITY}
      scopes={SHARE_SCOPES}
      subtitle={agent.name}
      landing="marketplace"
      shareDisabled={catalogLoading}
      capabilityPackage={{ port: packagePort }}
      preflight={loadExistingShare}
      {...(existingShare ? { existingShare } : {})}
      share={share}
      retryPublicLink={retryPublicLink}
      {...(canManagePublicLink(remoteDetail)
        ? { revokePublicLink: revokePublicShare }
        : {})}
      unshareId={remoteDetail?.canDelete ? remoteDetail.id : null}
      {...(onPublicLinkRemoved
        ? { onStoppedSharing: onPublicLinkRemoved }
        : {})}
      onClose={onClose}
      onOpenAccountSettings={onOpenAccountSettings}
      onCompleted={handleCompleted}
      onStateChange={setDialogState}
    />
  );
}
