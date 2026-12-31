import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isStorageOutcomeUnknownError } from '@canopy/core-runtime/storage';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { ClaudeModAdmission } from '@canopy/execution-engine/types/claude-mod-admission';
import {
  computeClaudePluginContentDigest,
  inspectClaudePluginHooks,
  listClaudeSessionMods,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { currentClaudeModConsentEpoch } from '@canopy/desktop-shared/node/agent/claude-mod-hot-reload-question';
import { markClaudeSessionsForModAdmissionChange } from '@canopy/desktop-shared/node/agent/session/session-manager';
import { getFeatureFlagService } from '../feature-flags';
import {
  readPreferencesFileDetailed,
  updatePreferencesFile,
} from './preferences-store';
import { logMainProcessWarn } from './main-process-logging';

export type ClaudeModOperationErrorCode =
  | 'plugin-unreadable'
  | 'authority-unreadable'
  | 'save-failed'
  | 'save-outcome-unknown';

export type ClaudeModOperationResult<T> =
  | { success: true; data: T }
  | { success: false; error: { code: ClaudeModOperationErrorCode } };

type PreferencesCommitCallback = (preferences: PreferencesData) => void;

type PreferencesWriteResult =
  | { success: true }
  | { success: false; kind: 'save'; error: unknown }
  | { success: false; kind: 'callback'; error: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function succeeded<T>(data: T): ClaudeModOperationResult<T> {
  return { success: true, data };
}

function failed<T>(
  code: ClaudeModOperationErrorCode,
): ClaudeModOperationResult<T> {
  return { success: false, error: { code } };
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function saveError<T>(error: unknown): ClaudeModOperationResult<T> {
  return failed(
    isStorageOutcomeUnknownError(error) ||
      hasErrorCode(error, 'PREFERENCES_GENERATION_UNKNOWN')
      ? 'save-outcome-unknown'
      : 'save-failed',
  );
}

function isClaudeModAdmissionEnabled(): boolean {
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  );
}

async function updatePreferencesAndNotify(
  updater: (latest: PreferencesData) => Partial<PreferencesData>,
  onCommitted?: PreferencesCommitCallback,
): Promise<PreferencesWriteResult> {
  let callbackFailure: { error: unknown } | undefined;
  try {
    await updatePreferencesFile(
      updater,
      onCommitted
        ? (preferences): void => {
            try {
              onCommitted(preferences);
            } catch (error) {
              callbackFailure = { error };
            }
          }
        : undefined,
      { route: 'internal', conditional: true },
    );
  } catch (error) {
    return callbackFailure
      ? { success: false, kind: 'callback', error: callbackFailure.error }
      : { success: false, kind: 'save', error };
  }
  return callbackFailure
    ? { success: false, kind: 'callback', error: callbackFailure.error }
    : { success: true };
}

export async function admitClaudeSessionMods(
  claudeConfigDir: string,
  sessionId: string,
  acceptedEpoch: number,
  onCommitted?: PreferencesCommitCallback,
): Promise<ClaudeModOperationResult<readonly ClaudeModAdmission[]>> {
  if (!isClaudeModAdmissionEnabled()) return succeeded([]);
  if (currentClaudeModConsentEpoch() !== acceptedEpoch) return succeeded([]);
  const read = await readPreferencesFileDetailed();
  if (read.authority === 'unreadable') return failed('authority-unreadable');
  let mods: ReturnType<typeof listClaudeSessionMods>;
  try {
    mods = listClaudeSessionMods(claudeConfigDir, sessionId);
  } catch {
    return failed('plugin-unreadable');
  }
  const admittedAt = new Date().toISOString();
  const admissions = mods.flatMap((mod): ClaudeModAdmission[] => {
    if (mod.installPath === null) return [];
    const inspection = inspectClaudePluginHooks(mod.installPath);
    if (!inspection.success || !inspection.hasMods) return [];
    const contentDigest = computeClaudePluginContentDigest(mod.installPath);
    return contentDigest
      ? [{ pluginId: mod.pluginId, contentDigest, admittedAt }]
      : [];
  });
  const isCurrent = (
    current: readonly ClaudeModAdmission[],
    admission: ClaudeModAdmission,
  ): boolean =>
    current.some(
      (entry) =>
        entry.pluginId === admission.pluginId &&
        entry.contentDigest === admission.contentDigest,
    );
  const fresh = admissions.filter(
    (admission) =>
      read.authority !== 'ok' ||
      !isCurrent(read.preferences.claudeModAdmissions, admission),
  );
  if (fresh.length === 0) return succeeded([]);
  let superseded = false;
  const write = await updatePreferencesAndNotify((latest) => {
    superseded = currentClaudeModConsentEpoch() !== acceptedEpoch;
    if (superseded) return {};
    return {
      claudeModAdmissions: [
        ...latest.claudeModAdmissions.filter(
          (entry) =>
            !fresh.some((admission) => admission.pluginId === entry.pluginId),
        ),
        ...fresh,
      ],
    };
  }, onCommitted);
  if (!write.success) {
    if (write.kind === 'callback') throw write.error;
    return saveError(write.error);
  }
  return succeeded(superseded ? [] : fresh);
}

export async function reloadClaudeChatsForModChange(
  scope: 'skipped' | 'all',
): Promise<void> {
  try {
    const terminals =
      await import('../integration/claude-terminal-session-service');
    markClaudeSessionsForModAdmissionChange(scope);
    terminals
      .getClaudeTerminalSessionService()
      .relaunchForModAdmissionChange(scope);
  } catch (error) {
    logMainProcessWarn(
      `Claude chats were not reloaded after a Mod change: ${String(error)}`,
    );
  }
}
