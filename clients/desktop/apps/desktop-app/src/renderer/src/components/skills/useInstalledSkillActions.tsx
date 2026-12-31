import { type JSX, useEffect, useRef, useState } from 'react';
import {
  linkRecordedAppError,
  type SkillUpdateError,
} from '@canopy/ui-shared/lib';
import type {
  InstalledSkillInfo,
  SharedSkillDetail,
} from '@canopy/desktop-shared/types/skills';
import { toAppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useShareAccess } from '@/hooks/useShareAccess';
import { useWorkspaceContextReset } from '@/hooks/useWorkspaceContextReset';
import { SHARE_SKILL_GATE_CONTEXT } from '@/lib/share-gate-context';
import { canShareSkill } from '@/lib/invocableShareTarget';
import { brandText } from '@/lib/brand';
import { DeleteConfirmModal } from '../shared';
import { ShareSkillModal } from './ShareSkillModal';
import {
  beginSkillUpdateCheck,
  recordSkillUpdateApplied,
  recordSkillUpdateCheck,
  beginSkillUpdateApply,
  endSkillUpdateApply,
  useSkillUpdateAvailability,
  useSkillUpdateCheckedAt,
  useSkillUpdatesApplying,
} from './skillUpdateStatus';

interface SkillIdentity {
  sourceId: string;
  name: string;
}

type ShareableSkill = SkillIdentity & Pick<InstalledSkillInfo, 'remote'>;

export interface InstalledSkillActionsOptions {
  updateContextKey?: string;
  onSkillsChanged: () => Promise<void>;
  onUpdateInventoryRefresh?: () => Promise<void>;
  onSkillGone?: (skill: SkillIdentity) => void;
  onShared?: (detail: SharedSkillDetail) => void;
  onPublicLinkRemoved?: () => void;
  onOpenAccountSettings?: () => void;
  onSkillUpdated?: (skill: SkillIdentity) => void;
  onUpdateCheckComplete?: () => void;
}

export type SkillUpdatePending = 'none' | 'checking' | 'applying';

export interface InstalledSkillActions {
  shareDialogOpen: boolean;
  canShare: (skill: InstalledSkillInfo) => boolean;
  requestShare: (skill: ShareableSkill) => void;
  canRemove: (skill: InstalledSkillInfo) => boolean;
  requestRemove: (skill: InstalledSkillInfo) => void;
  isRemoving: (skill: SkillIdentity) => boolean;
  canUpdate: (skill: InstalledSkillInfo) => boolean;
  updateAvailable: (skill: InstalledSkillInfo) => boolean;
  updatePending: SkillUpdatePending;
  isUpdating: (skill: SkillIdentity) => boolean;
  checkUpdates: () => void;
  applyUpdate: (skill: SkillIdentity) => void;
  updateErrorFor: (skill?: SkillIdentity) => string | null;
  updateFailureFor: (skill: SkillIdentity) => SkillUpdateError | undefined;
  updateCheckedAt: number | null;
  clearUpdateError: () => void;
  dialogs: JSX.Element;
}

function skillKey(skill: SkillIdentity): string {
  return `${skill.sourceId}/${skill.name}`;
}

const CHECK_FAILED = 'Failed to check for updates.';
const MISSING_FROM_SOURCE = /no longer found in source/i;
const UPDATE_FAILED = 'Failed to update skill.';
export const SKILL_UPDATE_REFRESH_FAILED =
  'The skill was updated, but the latest version couldn\u2019t be loaded. Reopen the skill to see it.';

function changedAt(skill: InstalledSkillInfo): number | undefined {
  const times = [skill.installedAt, skill.updatedAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((time) => Number.isFinite(time));
  return times.length > 0 ? Math.max(...times) : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface UpdateError {
  key: string | null;
  message: string;
  recorded?: true;
}

export function useInstalledSkillActions({
  onSkillsChanged,
  onUpdateInventoryRefresh,
  updateContextKey,
  onSkillGone,
  onShared,
  onPublicLinkRemoved,
  onOpenAccountSettings,
  onSkillUpdated,
  onUpdateCheckComplete,
}: InstalledSkillActionsOptions): InstalledSkillActions {
  const { requestShare, shareGateModal } = useShareAccess();
  const refreshUpdates = onUpdateInventoryRefresh ?? onSkillsChanged;
  const [sharingSkill, setSharingSkill] = useState<ShareableSkill | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<{
    sourceId: string;
    name: string;
    custom: boolean;
  } | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [removalError, setRemovalError] = useState<string | null>(null);
  const [removalErrorRecorded, setRemovalErrorRecorded] = useState(false);
  const [checking, setChecking] = useState(false);
  const [backgroundChecking, setBackgroundChecking] = useState(false);
  const backgroundChecks = useRef(0);
  const abandonedChecks = useRef(0);
  const [updatingKey, setUpdatingKey] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<UpdateError | null>(null);
  const availability = useSkillUpdateAvailability();
  const updateCheckedAt = useSkillUpdateCheckedAt();
  const applyingElsewhere = useSkillUpdatesApplying();
  const updateBusy = useRef(false);
  const updateScope = useRef(0);
  const seenUpdateContext = useRef(updateContextKey);
  const progressCheck = useRef(0);
  const progressContextValid = useRef(true);
  const latestOptions = useRef({ onSkillUpdated, onUpdateCheckComplete });
  latestOptions.current = { onSkillUpdated, onUpdateCheckComplete };

  useWorkspaceContextReset((): void => {
    setSharingSkill(null);
    setPendingRemoval(null);
    setRemovalError(null);
    setRemovalErrorRecorded(false);
    updateScope.current += 1;
    updateBusy.current = false;
    setChecking(false);
    setBackgroundChecking(false);
    abandonedChecks.current += backgroundChecks.current;
    backgroundChecks.current = 0;
    progressCheck.current = 0;
    progressContextValid.current = false;
    setUpdatingKey(null);
    setUpdateError(null);
  });

  useEffect((): (() => void) => {
    return (): void => {
      updateScope.current += 1;
    };
  }, []);

  useEffect(() => {
    if (seenUpdateContext.current === updateContextKey) return;
    seenUpdateContext.current = updateContextKey;
    updateScope.current += 1;
    updateBusy.current = false;
    abandonedChecks.current += backgroundChecks.current;
    backgroundChecks.current = 0;
    progressCheck.current = 0;
    progressContextValid.current = false;
    setBackgroundChecking(false);
    setChecking(false);
    setUpdatingKey(null);
    setUpdateError(null);
  }, [updateContextKey]);

  useEffect((): (() => void) | undefined => {
    if (typeof window.skills.onUpdateProgress !== 'function') {
      return undefined;
    }
    return window.skills.onUpdateProgress((progress) => {
      if (progress.operation !== 'check-updates') return;
      if (progress.status === 'running') {
        progressContextValid.current = true;
        backgroundChecks.current += 1;
        progressCheck.current =
          backgroundChecks.current === 1 && abandonedChecks.current === 0
            ? beginSkillUpdateCheck()
            : 0;
        setBackgroundChecking(true);
        if (!updateBusy.current) setUpdateError(null);
      } else if (
        progress.status === 'complete' ||
        progress.status === 'error'
      ) {
        const observed = backgroundChecks.current > 0;
        if (abandonedChecks.current > 0) abandonedChecks.current -= 1;
        else
          backgroundChecks.current = Math.max(0, backgroundChecks.current - 1);
        setBackgroundChecking(backgroundChecks.current > 0);
        if (progress.status === 'complete') {
          if (progressContextValid.current && progress.updateMap) {
            recordSkillUpdateCheck(
              progress.updateMap,
              observed ? progressCheck.current : 0,
            );
          }
          if (progressContextValid.current)
            latestOptions.current.onUpdateCheckComplete?.();
        } else if (progressContextValid.current && !updateBusy.current) {
          setUpdateError({
            key: null,
            message: progress.message || CHECK_FAILED,
          });
        }
        if (backgroundChecks.current === 0) progressCheck.current = 0;
      }
    });
  }, []);

  const checkUpdates = async (): Promise<void> => {
    if (updateBusy.current || backgroundChecks.current > 0) return;
    updateBusy.current = true;
    const scope = updateScope.current;
    const sequence = beginSkillUpdateCheck();
    setChecking(true);
    setUpdateError(null);
    let failure: string | null = null;
    try {
      const result = await window.skills.checkUpdates();
      if (scope !== updateScope.current) return;
      if (result.success && result.data) {
        recordSkillUpdateCheck(result.data, sequence);
        if (scope === updateScope.current) await refreshUpdates();
      } else {
        failure = result.error || CHECK_FAILED;
      }
    } catch (err) {
      failure = errorMessage(err);
    }
    if (scope !== updateScope.current) return;
    updateBusy.current = false;
    setChecking(false);
    if (failure !== null) setUpdateError({ key: null, message: failure });
  };

  const applyUpdate = async (skill: SkillIdentity): Promise<void> => {
    if (updateBusy.current || backgroundChecks.current > 0) return;
    const key = skillKey(skill);
    if (!beginSkillUpdateApply(key)) return;
    updateBusy.current = true;
    const scope = updateScope.current;
    const { sourceId, name } = skill;
    setUpdatingKey(key);
    setUpdateError(null);
    let failure: string | null = null;
    let recorded = false;
    try {
      const result = await window.skills.updateSkill(sourceId, name);
      if (result.success) {
        recordSkillUpdateApplied(key);
        try {
          await refreshUpdates();
        } catch {
          failure = SKILL_UPDATE_REFRESH_FAILED;
        }
        if (scope === updateScope.current) {
          latestOptions.current.onSkillUpdated?.({ sourceId, name });
        }
      } else {
        failure = result.error || UPDATE_FAILED;
        linkRecordedAppError(result.appError, 'skill-update-notice');
        recorded = result.appError?.recordedBy !== undefined;
      }
    } catch (err) {
      failure = errorMessage(err);
    }
    endSkillUpdateApply(key);
    if (scope !== updateScope.current) return;
    updateBusy.current = false;
    setUpdatingKey(null);
    if (failure !== null)
      setUpdateError({
        key,
        message: failure,
        ...(recorded ? { recorded: true as const } : {}),
      });
  };

  const canShare = (skill: InstalledSkillInfo): boolean => canShareSkill(skill);

  const canRemove = (skill: InstalledSkillInfo): boolean => !skill.builtIn;

  const confirmRemoval = async (): Promise<void> => {
    if (!pendingRemoval) return;
    const key = skillKey(pendingRemoval);
    if (removingKey === key) return;
    setRemovingKey(key);
    setRemovalError(null);
    setRemovalErrorRecorded(false);
    try {
      const result = await window.skills.removeSkill(
        pendingRemoval.sourceId,
        pendingRemoval.name,
      );
      if (result.success) {
        await onSkillsChanged();
        setPendingRemoval(null);
        onSkillGone?.({
          sourceId: pendingRemoval.sourceId,
          name: pendingRemoval.name,
        });
      } else {
        setRemovalError(result.error || 'Failed to remove skill.');
      }
    } catch (err) {
      setRemovalError(err instanceof Error ? err.message : String(err));
      setRemovalErrorRecorded(
        toAppError(resolveClientAppError(err))?.recordedBy !== undefined,
      );
    } finally {
      setRemovingKey(null);
    }
  };

  const pendingRemovalBusy =
    pendingRemoval !== null && removingKey === skillKey(pendingRemoval);

  const dialogs = (
    <>
      {shareGateModal}
      {sharingSkill && (
        <ShareSkillModal
          skill={sharingSkill}
          onClose={() => setSharingSkill(null)}
          onOpenAccountSettings={onOpenAccountSettings ?? ((): void => {})}
          onPublicLinkRemoved={onPublicLinkRemoved}
          onShared={(detail) => {
            onShared?.(detail);
          }}
        />
      )}
      {pendingRemoval && (
        <DeleteConfirmModal
          title={
            pendingRemoval.custom
              ? `Delete skill "${pendingRemoval.name}"?`
              : `Remove skill "${pendingRemoval.name}"?`
          }
          message={
            pendingRemoval.custom
              ? `This skill will be permanently deleted from your local ${brandText.appName} data.`
              : 'This skill will be removed from your installed skills. You can reinstall it later.'
          }
          confirmLabel={pendingRemoval.custom ? 'Delete' : 'Remove'}
          pendingLabel={pendingRemoval.custom ? 'Deleting…' : 'Removing…'}
          pending={pendingRemovalBusy}
          {...(removalErrorRecorded
            ? {
                errorMessage: removalError,
                errorRecordingDisabled: true as const,
              }
            : {
                errorMessage: removalError,
                errorSource: 'installed-skill-remove',
              })}
          dataTestId="skill-delete-confirm-modal"
          confirmTestId="skill-delete-confirm"
          onCancel={() => {
            if (pendingRemovalBusy) return;
            setPendingRemoval(null);
            setRemovalError(null);
            setRemovalErrorRecorded(false);
          }}
          onConfirm={() => void confirmRemoval()}
        />
      )}
    </>
  );

  return {
    shareDialogOpen: sharingSkill !== null,
    canShare,
    requestShare: (skill): void => {
      const { sourceId, name, remote } = skill;
      requestShare(SHARE_SKILL_GATE_CONTEXT, () =>
        setSharingSkill({ sourceId, name, ...(remote ? { remote } : {}) }),
      );
    },
    canRemove,
    requestRemove: (skill): void => {
      setRemovalError(null);
      setRemovalErrorRecorded(false);
      setPendingRemoval({
        sourceId: skill.sourceId,
        name: skill.name,
        custom: skill.custom === true,
      });
    },
    isRemoving: (skill): boolean => removingKey === skillKey(skill),
    canUpdate: (skill): boolean => !skill.builtIn && !skill.custom,
    updateAvailable: (skill): boolean =>
      availability(skillKey(skill), skill.updateAvailable, changedAt(skill)),
    updatePending: updatingKey
      ? 'applying'
      : checking || backgroundChecking
        ? 'checking'
        : 'none',
    isUpdating: (skill): boolean =>
      updatingKey === skillKey(skill) || applyingElsewhere.has(skillKey(skill)),
    checkUpdates: (): void => void checkUpdates(),
    applyUpdate: (skill): void => void applyUpdate(skill),
    updateErrorFor: (skill): string | null => {
      if (!updateError) return null;
      if (!skill || updateError.key === null) return updateError.message;
      return updateError.key === skillKey(skill) ? updateError.message : null;
    },
    updateFailureFor: (skill): SkillUpdateError | undefined => {
      if (!updateError) return undefined;
      const { key, message } = updateError;
      if (key === null) {
        return {
          kind: 'check-failed',
          ...(message !== CHECK_FAILED ? { detail: message } : {}),
        };
      }
      if (key !== skillKey(skill) || message === SKILL_UPDATE_REFRESH_FAILED) {
        return undefined;
      }
      if (MISSING_FROM_SOURCE.test(message)) return { kind: 'missing-source' };
      return {
        kind: 'update-failed',
        ...(message !== UPDATE_FAILED ? { detail: message } : {}),
        ...(updateError.recorded ? { recorded: true as const } : {}),
      };
    },
    updateCheckedAt,
    clearUpdateError: (): void => setUpdateError(null),
    dialogs,
  };
}
