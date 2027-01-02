import { type JSX, type ReactNode, useEffect, useRef, useState } from 'react';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { SkillUpdateAction } from '@canopy/ui-shared/lib';
import { CustomSkillEditor, SkillDetailModal } from '../pages/SkillsTab';
import { notifySkillsChanged } from '@/lib/skillsChanged';
import { skillDetailEditWithAIState } from '@/lib/editSkillWithAI';
import { ErrorBanner } from '../shared';
import { DetailFactError } from '@canopy/ui-shared/components';
import {
  SKILL_UPDATE_REFRESH_FAILED,
  useInstalledSkillActions,
} from './useInstalledSkillActions';
import { useEditSkillWithAI } from './useEditSkillWithAI';
import { useSkillUpdateAppliedRevision } from './skillUpdateStatus';
import { useInstalledShareProvenance } from './useInstalledShareProvenance';

export interface InstalledSkillDetailProps {
  skill: { sourceId: string; name: string; filePath?: string };
  installedSkill: InstalledSkillInfo | undefined;
  presentation: 'modal' | 'page';
  onClose: () => void;
  onNavigateBack?: () => void;
  displayName?: string;
  onRenamed?: (name: string) => void;
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  onSharedSkillsChanged?: () => Promise<void>;
  onOpenAccountSettings?: () => void;
  relatedContent?: ReactNode;
  identity?: {
    logo: ReactNode;
    publisher: ReactNode;
    worksWith?: ReactNode;
  };
  statusContent?: ReactNode;
}

export function InstalledSkillDetail({
  skill,
  installedSkill,
  presentation,
  onClose,
  onNavigateBack,
  displayName,
  onRenamed,
  editing: controlledEditing,
  onEditingChange,
  onSharedSkillsChanged,
  onOpenAccountSettings,
  relatedContent,
  identity,
  statusContent,
}: InstalledSkillDetailProps): JSX.Element {
  const [localEditing, setLocalEditing] = useState(false);
  const editing =
    skill.sourceId === 'custom:app' && (controlledEditing ?? localEditing);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const setEditing = (next: boolean): void => {
    setLocalEditing(next);
    onEditingChange?.(next);
  };
  const [contentVersion, setContentVersion] = useState(0);
  const [updatedSkillKey, setUpdatedSkillKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect((): (() => void) => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  const leave = onNavigateBack ?? onClose;
  const displayedKey = `${skill.sourceId}/${skill.name}`;
  const actions = useInstalledSkillActions({
    updateContextKey: displayedKey,
    onSkillsChanged: notifySkillsChanged,
    onUpdateInventoryRefresh: () =>
      notifySkillsChanged({ rejectOnFailure: true }),
    onSkillGone: leave,
    onShared: () => {
      void notifySkillsChanged();
      void onSharedSkillsChanged?.();
    },
    onPublicLinkRemoved: () => void onSharedSkillsChanged?.(),
    onOpenAccountSettings,
  });

  const appliedRevision = useSkillUpdateAppliedRevision(displayedKey);
  const receiptHash =
    installedSkill?.installedFromShare?.contentHash?.toLowerCase();
  const seenRevision = useRef({
    key: displayedKey,
    revision: appliedRevision,
    receiptHash,
  });
  useEffect(() => {
    const seen = seenRevision.current;
    const sameSkill = seen.key === displayedKey;
    seenRevision.current = {
      key: displayedKey,
      revision: appliedRevision,
      receiptHash: receiptHash ?? (sameSkill ? seen.receiptHash : undefined),
    };
    if (!sameSkill) return;
    const revisionAdvanced = appliedRevision > seen.revision;
    const replaced =
      seen.receiptHash !== undefined &&
      receiptHash !== undefined &&
      receiptHash !== seen.receiptHash;
    if (!revisionAdvanced && !replaced) return;
    setUpdatedSkillKey(displayedKey);
    setContentVersion((version) => version + 1);
  }, [appliedRevision, displayedKey, receiptHash]);

  const { clearUpdateError } = actions;
  useEffect(() => {
    clearUpdateError();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayedKey]);

  const updateFailure = actions.updateFailureFor(skill);
  const refreshError =
    actions.updateErrorFor(skill) === SKILL_UPDATE_REFRESH_FAILED
      ? SKILL_UPDATE_REFRESH_FAILED
      : null;
  const updateAction: SkillUpdateAction | undefined =
    installedSkill && actions.canUpdate(installedSkill)
      ? {
          status: 'ready',
          updateAvailable: actions.updateAvailable(installedSkill),
          pending: actions.isUpdating(installedSkill)
            ? 'applying'
            : actions.updatePending,
          ...(actions.updateCheckedAt !== null
            ? { checkedAt: actions.updateCheckedAt }
            : {}),
          ...(updateFailure ? { error: updateFailure } : {}),
          onCheck: actions.checkUpdates,
          onApply: (): void => actions.applyUpdate(installedSkill),
        }
      : undefined;

  const shareProvenance = useInstalledShareProvenance(
    editing ? undefined : installedSkill,
  );

  const editWithAI = useEditSkillWithAI();
  const startEditWithAI = (): void =>
    editWithAI.start({ sourceId: skill.sourceId, name: skill.name });
  const detailEditWithAI = skillDetailEditWithAIState(skill, installedSkill, {
    onSelect: startEditWithAI,
    pending: editWithAI.pending,
  });

  const editor = editing ? (
    <CustomSkillEditor
      editingName={skill.name}
      presentation={presentation}
      onClose={() => setEditing(false)}
      onCancel={() => setEditing(false)}
      editWithAI={{
        onSelect: startEditWithAI,
        pending: editWithAI.pending,
        error: editWithAI.error,
      }}
      onSaved={async (savedName, isEditorOpen) => {
        await notifySkillsChanged();
        if (!mountedRef.current) return;
        const renamed = savedName !== skill.name;
        if (!renamed && !isEditorOpen() && editingRef.current) return;
        setEditing(false);
        if (renamed && onRenamed) {
          onRenamed(savedName);
          return;
        }
        setContentVersion((version) => version + 1);
      }}
    />
  ) : null;

  if (editor && presentation === 'page') {
    return (
      <>
        {editor}
        {actions.dialogs}
      </>
    );
  }

  return (
    <>
      <SkillDetailModal
        {...(displayName ? { displayName } : {})}
        contentRevision={contentVersion}
        skill={skill}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        onEdit={
          skill.sourceId === 'custom:app'
            ? (): void => setEditing(true)
            : undefined
        }
        editWithAI={detailEditWithAI}
        identity={identity}
        statusContent={statusContent}
        {...(identity
          ? {
              versionError: refreshError || undefined,
              actionsNotice: editWithAI.error ? (
                <DetailFactError
                  error={editWithAI.error}
                  testId="installed-skill-detail-edit-with-ai-error"
                />
              ) : undefined,
            }
          : {})}
        notice={
          identity ? undefined : refreshError || editWithAI.error ? (
            <div className="flex flex-col gap-2">
              {refreshError && (
                <ErrorBanner
                  errorSource="installed-skill-detail-refresh"
                  error={refreshError}
                />
              )}
              {editWithAI.error && (
                <ErrorBanner
                  errorSource="installed-skill-detail-edit-with-ai"
                  error={editWithAI.error}
                />
              )}
            </div>
          ) : undefined
        }
        shareAction={
          installedSkill && actions.canShare(installedSkill)
            ? {
                status: 'shareable',
                onShare: (): void => actions.requestShare(installedSkill),
              }
            : undefined
        }
        onRemove={
          installedSkill && actions.canRemove(installedSkill)
            ? (): void => actions.requestRemove(installedSkill)
            : undefined
        }
        removeKind={installedSkill?.custom ? 'delete' : 'remove'}
        removePending={actions.isRemoving(skill)}
        updateAction={updateAction}
        installedSkill={installedSkill}
        shareProvenance={shareProvenance}
        loadErrorPrefix={
          updatedSkillKey === displayedKey
            ? SKILL_UPDATE_REFRESH_FAILED
            : undefined
        }
        relatedContent={relatedContent}
      />
      {editor}
      {actions.dialogs}
    </>
  );
}
