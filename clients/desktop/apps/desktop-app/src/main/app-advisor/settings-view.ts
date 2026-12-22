/**
 * Applies partial Orchestrator settings patches for desktop and Remote
 * Control. Both clients read the settings view through the daemon route.
 */
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import {
  IPC_CHANNELS,
  type AppAdvisorSettingsPatchResponse,
} from '@canopy/desktop-shared/types';
import { normalizeAppAdvisorProjectAgentAccess } from '@canopy/desktop-shared/lib/app-advisor-project-agent-access';
import {
  OrchestratorInstructionsConflictError,
  type RemoteControlAppAdvisorProjectAgentAccess,
} from '@canopy/protocol/remote-control/shell';
import { trackDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { refreshCatalogAgentDefaults } from '../agents/agent-default-model';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { THINKING_LEVELS } from '@canopy/protocol/thinking';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  defaultBotChoicePatch,
  readDefaultBotModel,
} from '@canopy/core-runtime/node/preferences/domain';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { sendToWindow } from '../lib/window-send';
import {
  saveAppAdvisorClaudeMd,
  saveAppAdvisorWorkspaceSettings,
} from '../lib/app-advisor-workspace';
import { setAppAdvisorProjectAgentAccess } from '../lib/app-advisor-project-agent-access';
import {
  projectPreferencesForRuntime,
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { isRecord } from '../remote-projection/validation';
import type { AppAdvisorToolRuntimeSurfaces } from './runtime';

const APP_ADVISOR_THINKING_LEVELS = new Set<string>(THINKING_LEVELS);

function isAppAdvisorThinkingLevel(
  value: unknown,
): value is (typeof THINKING_LEVELS)[number] {
  return typeof value === 'string' && APP_ADVISOR_THINKING_LEVELS.has(value);
}

function isRemoteControlAppAdvisorProjectAgentAccess(
  value: unknown,
): value is RemoteControlAppAdvisorProjectAgentAccess {
  if (
    !isRecord(value) ||
    (value.mode !== 'enabled' &&
      value.mode !== 'selected-owners' &&
      value.mode !== 'disabled') ||
    !Array.isArray(value.selectedOwners)
  ) {
    return false;
  }
  return value.selectedOwners.every((owner) => {
    if (!isRecord(owner)) return false;
    if (owner.kind === 'personal') return true;
    return (
      owner.kind === 'organization' &&
      typeof owner.organizationId === 'string' &&
      owner.organizationId.trim().length > 0
    );
  });
}

/** Whether the `bots` Labs experiment is on (lazy: the gate loads Labs). */
async function botsExperimentEnabled(): Promise<boolean> {
  const { isBotsExperimentEnabled } = await import('../bots/gate');
  return isBotsExperimentEnabled();
}

/**
 * Save a partial settings patch through the desktop's canonical stores. An
 * invalid patch is refused whole before any store is written; both desktop
 * windows hear the change, as after the native preferences save.
 */
export async function applyAppAdvisorSettingsPatch(
  payload: unknown,
  surfaces: Pick<
    AppAdvisorToolRuntimeSurfaces,
    'getMainWindow' | 'getAppAdvisorWindow'
  > | null,
): Promise<AppAdvisorSettingsPatchResponse> {
  if (!isRecord(payload)) {
    return {
      ok: false,
      code: 'invalid_payload',
      error: `${ORCHESTRATOR_LABEL} settings save requires an object payload.`,
    };
  }
  const projectAgentAccess =
    payload.projectAgentAccess === undefined
      ? undefined
      : isRemoteControlAppAdvisorProjectAgentAccess(payload.projectAgentAccess)
        ? normalizeAppAdvisorProjectAgentAccess(payload.projectAgentAccess)
        : null;

  const instructions = payload.instructions;
  const instructionDraft =
    isRecord(instructions) &&
    typeof instructions.content === 'string' &&
    typeof instructions.revision === 'string' &&
    instructions.revision
      ? { content: instructions.content, revision: instructions.revision }
      : undefined;
  if (
    (payload.model !== undefined &&
      (typeof payload.model !== 'string' ||
        payload.model.trim().length === 0 ||
        payload.model.length > 256)) ||
    (payload.thinkingLevel !== undefined &&
      !isAppAdvisorThinkingLevel(payload.thinkingLevel)) ||
    (instructions !== undefined && instructionDraft === undefined) ||
    (payload.archiveRetentionDays !== undefined &&
      payload.archiveRetentionDays !== null &&
      (typeof payload.archiveRetentionDays !== 'number' ||
        !Number.isInteger(payload.archiveRetentionDays) ||
        payload.archiveRetentionDays < 0 ||
        payload.archiveRetentionDays > MAX_ARCHIVE_RETENTION_DAYS)) ||
    (payload.autoArchiveDays !== undefined &&
      payload.autoArchiveDays !== null &&
      (typeof payload.autoArchiveDays !== 'number' ||
        !Number.isInteger(payload.autoArchiveDays) ||
        payload.autoArchiveDays < 1 ||
        payload.autoArchiveDays > MAX_ARCHIVE_RETENTION_DAYS)) ||
    (payload.pluginSelections !== undefined &&
      !isRecord(payload.pluginSelections)) ||
    (payload.projectAgentAccess !== undefined && projectAgentAccess === null)
  ) {
    return {
      ok: false,
      code: 'invalid_payload',
      error: `Invalid ${ORCHESTRATOR_LABEL} settings.`,
    };
  }
  // With Bots on the model and thinking level are the Default Bot model's
  // (BOTS-26). A model the catalog cannot place is refused before any store
  // is written, rather than filed under the wrong provider.
  const model = typeof payload.model === 'string' ? payload.model : undefined;
  const thinkingLevel = isAppAdvisorThinkingLevel(payload.thinkingLevel)
    ? payload.thinkingLevel
    : undefined;
  const defaultBotPatch =
    (model !== undefined || thinkingLevel !== undefined) &&
    (await botsExperimentEnabled())
      ? (latest: PreferencesData): Partial<PreferencesData> | null => {
          const current = readDefaultBotModel(latest);
          return defaultBotChoicePatch(latest, {
            model: model ?? current.model,
            thinkingLevel: thinkingLevel ?? current.thinkingLevel,
          });
        }
      : undefined;
  if (defaultBotPatch && defaultBotPatch(await readPreferencesFile()) === null)
    return {
      ok: false,
      code: 'invalid_payload',
      error: "Couldn't save this model.",
    };
  // Refuse conflicts before writing preferences or retention.
  let instructionsRevision: string | undefined;
  if (instructionDraft !== undefined) {
    try {
      instructionsRevision = await saveAppAdvisorClaudeMd(instructionDraft);
    } catch (error) {
      if (!(error instanceof OrchestratorInstructionsConflictError))
        throw error;
      return {
        ok: false,
        code: 'instructions_changed',
        error: OrchestratorInstructionsConflictError.copy.title,
      };
    }
  }
  const preferencePatch = {
    ...(model !== undefined && !defaultBotPatch
      ? { appAdvisorModel: model }
      : {}),
    ...(thinkingLevel !== undefined && !defaultBotPatch
      ? { appAdvisorThinkingLevel: thinkingLevel }
      : {}),
    ...(isRecord(payload.pluginSelections)
      ? {
          appAdvisorPluginSelections: normalizePluginSelections(
            payload.pluginSelections,
          ),
        }
      : {}),
    ...(projectAgentAccess !== undefined && projectAgentAccess !== null
      ? { appAdvisorProjectAgentAccess: projectAgentAccess }
      : {}),
  };
  if (Object.keys(preferencePatch).length > 0 || defaultBotPatch) {
    // Apply the access cache inside the serialized commit, in the same
    // order as the desktop preferences save. The Default Bot map is built
    // from the latest stored one, so another window's change survives.
    const saved = await updatePreferencesFile(
      (latest) => ({
        ...preferencePatch,
        ...(defaultBotPatch?.(latest) ?? {}),
      }),
      projectAgentAccess
        ? (committed): void =>
            setAppAdvisorProjectAgentAccess(
              committed.appAdvisorProjectAgentAccess,
            )
        : undefined,
    );
    // Keep both desktop windows in sync with a settings change made remotely,
    // matching the native preferences-save broadcast.
    broadcastPreferencesSynced(saved, projectPreferencesForRuntime);
    trackDetachedWork(() =>
      refreshCatalogAgentDefaults(
        new Set([
          ...Object.keys(preferencePatch),
          ...(defaultBotPatch
            ? ['defaultBotProvider', 'defaultBotModelByProvider']
            : []),
        ]),
      ).catch(() => undefined),
    );
  }
  if (
    payload.archiveRetentionDays !== undefined ||
    payload.autoArchiveDays !== undefined
  ) {
    const saved = await saveAppAdvisorWorkspaceSettings({
      ...(payload.archiveRetentionDays !== undefined
        ? { archiveRetentionDays: payload.archiveRetentionDays }
        : {}),
      ...(payload.autoArchiveDays !== undefined
        ? { autoArchiveDays: payload.autoArchiveDays }
        : {}),
    });
    sendToWindow(
      surfaces?.getMainWindow() ?? null,
      IPC_CHANNELS.appAdvisorSettingsChanged,
      saved,
    );
    sendToWindow(
      surfaces?.getAppAdvisorWindow() ?? null,
      IPC_CHANNELS.appAdvisorSettingsChanged,
      saved,
    );
  }
  return instructionsRevision === undefined
    ? { ok: true }
    : { ok: true, instructionsRevision };
}
