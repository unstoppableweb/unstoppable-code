import { type JSX, useCallback, useMemo, useRef, useState } from 'react';
import { unwrapShareOperationResult } from '@/lib/sharing/share-operation-result';
import {
  skillShareCreateAudience,
  skillShareCreateRefusal,
  skillShareKeepsStoredPackage,
  skillShareUpdateAudience,
} from './skill-share-audience';
import {
  ShareConflictError,
  deriveExistingShare,
  existingShareLoadFailure,
  resourceContextRefusalMessage,
  shareOwnerFields,
  type CapabilityPackageSharePort,
  type ShareResourceExistingShare,
  type ShareDialogLink,
  type ShareResourceOutcome,
  type ShareResourceScope,
  type ShareResourceShareInput,
} from '@canopy/ui-app/sharing';
import type {
  InstalledSkillInfo,
  SharedSkillDetail,
} from '@canopy/desktop-shared/types/skills';
import { skillSharePath } from '@canopy/protocol/skills';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackageRef,
} from '@canopy/protocol/pipelines';
import { DesktopShareResourceDialog } from '@/components/shared/share/DesktopShareResourceDialog';
import {
  createShareLinkResolver,
  resolveSharedSkillUrl,
} from '@/lib/share-links';
import { skillPackageHasContent } from '@canopy/desktop-shared/lib/skill-package-content';
import {
  currentShareLink,
  useOpenedShareLink,
  missingRemoteShareCanBeRecreated,
  readSharedResourceErrorStatus,
  writtenShareLinkOf,
  type WrittenShareLink,
} from '@/lib/sharedResourceErrors';
import { canManagePublicLink } from '@/components/shared/share/canManagePublicLink';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { sha256Hex } from '@/lib/sharing/content-hash';
import {
  shareRepairBinding,
  skillShareRepairEligibility,
} from '@/lib/fixShareDependenciesWithAI';

const SNAPSHOT_NOTE_LABEL =
  'Sharing publishes a copy of this skill under your account.';
const PACKAGE_PREPARE_FAILURE_LABEL =
  'The supporting files could not be prepared for sharing.';
const SKILL_CHANGED_LABEL =
  'This skill changed while the dialog was open. Close and reopen it to recheck what will be shared.';
const SKILL_READ_FAILURE_LABEL = "Couldn't read this skill.";

const SKILLS_CRUD_CAPABILITY = 'skills-crud-v1';

const SHARE_SCOPES: readonly ShareResourceScope[] = [
  'team',
  'organization',
  'public',
];
const skillLinks = createShareLinkResolver(
  skillSharePath,
  resolveSharedSkillUrl,
  'skill',
);

interface ShareSkillModalProps {
  skill: Pick<InstalledSkillInfo, 'sourceId' | 'name' | 'remote'>;
  onClose: () => void;
  onOpenAccountSettings: () => void;
  onShared?: (detail: SharedSkillDetail) => void;
  onPublicLinkRemoved?: () => void;
  ownerDocument?: Document;
}

export function ShareSkillModal({
  skill,
  onClose,
  onOpenAccountSettings,
  onShared,
  onPublicLinkRemoved,
  ownerDocument,
}: ShareSkillModalProps): JSX.Element {
  useCurrentUiStateReporter('sharing.skillDialog', {
    open: true,
    sourceId: skill.sourceId,
    skillName: skill.name,
  });
  const [remoteDetail, setRemoteDetail] = useState<SharedSkillDetail | null>(
    null,
  );
  const [remoteLink, setRemoteLink] = useState<ShareDialogLink | null>(null);
  const [localHash, setLocalHash] = useState<string | null>(null);
  const hashRead = useRef(0);
  const analyzedRawSkill = useRef<string | null>(null);
  const pendingShared = useRef<{ detail: SharedSkillDetail } | null>(null);
  const writtenLink = useRef<WrittenShareLink | null>(null);
  const openedLink = useOpenedShareLink(skill.remote);
  const isCustomSource = skill.sourceId === 'custom:app';
  const skillPath = `${skill.sourceId}/${skill.name}`;

  const loadExistingShare = useCallback(
    async (assertCurrent?: () => void) => {
      assertCurrent?.();
      setRemoteDetail(null);
      assertCurrent?.();
      setRemoteLink(null);
      const link = currentShareLink(writtenLink.current, skillPath, openedLink);
      if (!link?.remoteId) return { status: 'ready' } as const;
      try {
        const detail = await window.skills.getShared(link.remoteId);
        assertCurrent?.();
        setRemoteDetail(detail);
        const read = ++hashRead.current;
        void window.skills
          .readRawSkill(skillPath)
          .then(sha256Hex)
          .then(
            (hash) => {
              if (read === hashRead.current) setLocalHash(hash);
            },
            () => {
              if (read === hashRead.current) setLocalHash(null);
            },
          );
        const refreshedLink = await skillLinks.linkFromDetail(detail);

        assertCurrent?.();

        setRemoteLink(refreshedLink);
        return { status: 'ready' } as const;
      } catch (error: unknown) {
        return readSharedResourceErrorStatus(error) === 404 &&
          (await missingRemoteShareCanBeRecreated(link.accountId))
          ? ({ status: 'ready' } as const)
          : existingShareLoadFailure('skill', error);
      }
    },
    [openedLink, skillPath],
  );

  const existingShare = useMemo(
    (): ShareResourceExistingShare | undefined =>
      remoteDetail
        ? deriveExistingShare({
            ...remoteDetail,
            link: remoteLink,
            ...(localHash !== null && localHash !== remoteDetail.contentHash
              ? { unpublishedChanges: true }
              : {}),
          })
        : undefined,
    [localHash, remoteDetail, remoteLink],
  );

  const revokePublicLink = useCallback(
    async (assertCurrent?: () => void): Promise<void> => {
      assertCurrent?.();
      if (!remoteDetail?.publicShare) return;
      await window.skills.revokePublicShare(remoteDetail.id);
      assertCurrent?.();
      setRemoteDetail({ ...remoteDetail, publicShare: null });
      assertCurrent?.();
      onPublicLinkRemoved?.();
    },
    [onPublicLinkRemoved, remoteDetail],
  );

  const packagePort = useMemo(
    (): CapabilityPackageSharePort => ({
      analyze: async ({
        dismissedInvocations,
      }): Promise<PipelinePackageAnalysisSummary> => {
        let rawSkill: string;
        try {
          rawSkill = await window.skills.readRawSkill(skillPath);
        } catch {
          throw new Error(SKILL_READ_FAILURE_LABEL);
        }
        analyzedRawSkill.current = rawSkill;
        const analysis = await window.skills.analyzeCapabilityPackage({
          sourceId: skill.sourceId,
          skillName: skill.name,
          rawSkill,
          ...(dismissedInvocations !== undefined
            ? { dismissedInvocations: [...dismissedInvocations] }
            : {}),
        });
        if (!skillPackageHasContent(analysis.manifest) && analysis.manifest) {
          return {
            ...analysis,
            manifest: {
              ...analysis.manifest,
              resources: [],
              bindings: [],
              totalFiles: 0,
              totalBytes: 0,
            },
          };
        }
        return analysis;
      },
      cancel: (analysisId) =>
        window.skills.cancelCapabilityPackageAnalysis(analysisId),
      hasContent: skillPackageHasContent,
    }),
    [skill.name, skill.sourceId, skillPath],
  );

  const repair = useMemo(
    () =>
      shareRepairBinding(
        skillShareRepairEligibility({
          sourceId: skill.sourceId,
          name: skill.name,
        }),
        skill.name,
      ),
    [skill.name, skill.sourceId],
  );

  const share = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      const outgoingRawSkill = await window.skills.readRawSkill(skillPath);
      const link = currentShareLink(writtenLink.current, skillPath, openedLink);
      void sha256Hex(outgoingRawSkill).then(setLocalHash, () => undefined);
      const keepsStoredPackage = skillShareKeepsStoredPackage({
        scope: input.scope,
        linked: link !== undefined,
        outgoingRawSkill,
        stored: remoteDetail,
      });
      const selection = keepsStoredPackage
        ? null
        : (input.packageSelection ?? null);
      if (selection !== null && outgoingRawSkill !== analyzedRawSkill.current) {
        throw new Error(SKILL_CHANGED_LABEL);
      }
      let capabilityPackage: PipelinePackageRef | undefined;
      let committedPackageUploadId: string | undefined;
      if (selection !== null) {
        try {
          const committed = unwrapShareOperationResult(
            await window.skills.commitCapabilityPackage({
              analysisId: selection.analysisId,
              selectedOptionalResourceIds: [
                ...selection.selectedOptionalResourceIds,
              ],
            }),
          );
          capabilityPackage = committed.capabilityPackage;
          committedPackageUploadId = committed.committedPackageUploadId;
        } catch (error) {
          throw new Error(
            resourceContextRefusalMessage(error) ??
              (error instanceof Error && error.message
                ? `${PACKAGE_PREPARE_FAILURE_LABEL} ${error.message}`
                : PACKAGE_PREPARE_FAILURE_LABEL),
          );
        }
      }
      const ownerFields = shareOwnerFields(input, remoteDetail);
      const packageFields = {
        ...(capabilityPackage ? { capabilityPackage } : {}),
        ...(committedPackageUploadId ? { committedPackageUploadId } : {}),
      };
      const recordWritten = (
        written: SharedSkillDetail,
        accountId: string | undefined,
      ): SharedSkillDetail => {
        if (written.canUpdate)
          writtenLink.current = writtenShareLinkOf(
            skillPath,
            written,
            accountId,
          );
        return written;
      };
      const createShared = async (): Promise<SharedSkillDetail> => {
        try {
          const created = unwrapShareOperationResult(
            await window.skills.createShared({
              sourceSkillId: skillPath,
              rawSkill: outgoingRawSkill,
              ...ownerFields,
              ...packageFields,
              ...skillShareCreateAudience(input.scope),
            }),
          );
          return recordWritten(created, created.createdBy.id);
        } catch (error) {
          const refusal = skillShareCreateRefusal(error);
          throw refusal === null ? error : new Error(refusal);
        }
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
      let detail: SharedSkillDetail;
      if (link) {
        try {
          input.assertAllowed?.();
          detail = recordWritten(
            unwrapShareOperationResult(
              await window.skills.updateShared({
                sourceSkillId: skillPath,
                skillId: link.remoteId,
                rawSkill: outgoingRawSkill,
                expectedContentHash:
                  remoteDetail?.contentHash ?? link.contentHash,
                ...(revokePublicShare ? { revokePublicShare } : {}),
                ...ownerFields,
                ...packageFields,
                ...(keepsStoredPackage ? { preservePackage: true } : {}),
                ...skillShareUpdateAudience(input.scope, remoteDetail),
              }),
            ),
            link.accountId,
          );
        } catch (error: unknown) {
          const status = readSharedResourceErrorStatus(error);
          if (status === 409) throw new ShareConflictError();
          if (
            status !== 404 ||
            !(await missingRemoteShareCanBeRecreated(link.accountId))
          )
            throw error;
          input.assertAllowed?.();
          detail = await createShared();
        }
      } else {
        input.assertAllowed?.();
        detail = await createShared();
      }

      let publicLinkFailed = false;
      input.assertAllowed?.();
      let shareUrl: string | undefined;
      if (input.scope === 'public') {
        input.assertAllowed?.();
        try {
          const publicShare = await window.skills.publishPublicShare(detail.id);
          detail = { ...detail, publicShare };
          const link = await skillLinks.resolveLink({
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
        if (revokePublicShare) detail = { ...detail, publicShare: null };
        if (input.scope === 'team' || input.scope === 'organization') {
          const link = await skillLinks.resolveLink({
            kind: 'scoped',
            id: detail.id,
          });
          shareUrl = link.url;
          input.assertAllowed?.();
          setRemoteLink(link);
        }
      }

      input.assertAllowed?.();

      pendingShared.current = { detail };
      input.assertAllowed?.();
      setRemoteDetail(detail);
      return {
        ...(shareUrl !== undefined ? { shareUrl } : {}),
        ...(publicLinkFailed ? { publicLinkFailed: true } : {}),
      };
    },
    [openedLink, remoteDetail, skill, skillPath],
  );

  const retryPublicLink = useCallback(
    async (assertCurrent?: () => void): Promise<ShareResourceOutcome> => {
      assertCurrent?.();
      const pending = pendingShared.current;
      if (!pending) return { publicLinkFailed: true };
      const publicShare = await window.skills.publishPublicShare(
        pending.detail.id,
      );
      const link = await skillLinks.resolveLink({
        kind: 'public',
        id: pending.detail.id,
        sharePath: publicShare.sharePath,
      });
      assertCurrent?.();
      setRemoteLink(link);
      assertCurrent?.();
      pending.detail = { ...pending.detail, publicShare };
      assertCurrent?.();
      setRemoteDetail(pending.detail);
      return { shareUrl: link.url };
    },
    [],
  );

  const handleCompleted = useCallback((): void => {
    const pending = pendingShared.current;
    if (!pending) return;
    onShared?.(pending.detail);
    pendingShared.current = null;
  }, [onShared]);

  const notes = useMemo(
    (): JSX.Element | null =>
      isCustomSource ? null : (
        <p
          className="text-s fg-secondary"
          data-testid="share-skill-snapshot-note"
        >
          {SNAPSHOT_NOTE_LABEL}
        </p>
      ),
    [isCustomSource],
  );

  return (
    <DesktopShareResourceDialog
      marketplace={{ kind: 'skill', resourceKey: skillPath }}
      resourceNoun="skill"
      testIdPrefix="share-skill"
      requiredCapability={SKILLS_CRUD_CAPABILITY}
      scopes={SHARE_SCOPES}
      subtitle={skill.name}
      landing="marketplace"
      notes={notes}
      capabilityPackage={{
        port: packagePort,
        bindingLabelFor: (): null => null,
        ...(repair ? { repair } : {}),
      }}
      preflight={loadExistingShare}
      {...(existingShare ? { existingShare } : {})}
      keepsOrganizationOwnership
      share={share}
      retryPublicLink={retryPublicLink}
      {...(canManagePublicLink(remoteDetail) ? { revokePublicLink } : {})}
      unshareId={remoteDetail?.canDelete ? remoteDetail.id : null}
      {...(onPublicLinkRemoved
        ? { onStoppedSharing: onPublicLinkRemoved }
        : {})}
      onClose={onClose}
      onOpenAccountSettings={onOpenAccountSettings}
      onCompleted={handleCompleted}
      {...(ownerDocument ? { ownerDocument } : {})}
    />
  );
}
