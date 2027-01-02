import {
  IPC_CHANNELS,
  type GlobalFocusShortcutStatus,
  type GlobalFocusShortcutUpdateRequest,
  type GlobalFocusShortcutUpdateResponse,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  toShortcutPlatform,
  validateGlobalShortcut,
} from '@canopy/desktop-shared/lib/global-shortcut-accelerator';
import { getGlobalFocusShortcutService } from '../lifecycle/global-focus-shortcut';
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import {
  projectPreferencesForRuntime,
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { registerIpcHandler } from './register';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeUpdateRequest(
  value: unknown,
): GlobalFocusShortcutUpdateRequest {
  if (!isRecord(value)) {
    throw new Error('Invalid focus shortcut request: expected an object.');
  }
  const request: GlobalFocusShortcutUpdateRequest = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') {
      throw new Error(
        'Invalid focus shortcut request: enabled must be a boolean.',
      );
    }
    request.enabled = value.enabled;
  }
  if (value.accelerator !== undefined) {
    if (typeof value.accelerator !== 'string') {
      throw new Error(
        'Invalid focus shortcut request: accelerator must be a string.',
      );
    }
    request.accelerator = value.accelerator;
  }
  return request;
}

interface GlobalFocusShortcutConfig {
  enabled: boolean;
  accelerator: string;
}

async function readPersistedConfig(
  fallback: GlobalFocusShortcutConfig,
): Promise<GlobalFocusShortcutConfig> {
  try {
    const persisted = await readPreferencesFile();
    return {
      enabled: persisted.globalFocusShortcutEnabled,
      accelerator: persisted.globalFocusShortcut,
    };
  } catch {
    return fallback;
  }
}

export function handleGetGlobalFocusShortcutStatus(): GlobalFocusShortcutStatus {
  return getGlobalFocusShortcutService().getStatus();
}

export async function handleUpdateGlobalFocusShortcut(
  value: unknown,
): Promise<GlobalFocusShortcutUpdateResponse> {
  const request = normalizeUpdateRequest(value);
  const service = getGlobalFocusShortcutService();
  if (request.accelerator !== undefined) {
    const validation = validateGlobalShortcut(
      request.accelerator,
      toShortcutPlatform(process.platform),
    );
    if (!validation.ok) {
      return {
        ok: false,
        reason: validation.reason,
        accelerator: request.accelerator,
        status: service.getStatus(),
      };
    }
  }
  const saved = await readPreferencesFile();
  const savedConfig = {
    enabled: saved.globalFocusShortcutEnabled,
    accelerator: saved.globalFocusShortcut,
  };
  const next = {
    enabled: request.enabled ?? savedConfig.enabled,
    accelerator: request.accelerator ?? savedConfig.accelerator,
  };
  const result = service.apply(next);
  const chordChanged =
    request.accelerator !== undefined &&
    next.accelerator !== savedConfig.accelerator;
  if (!result.ok && chordChanged) {
    const restored = service.apply(await readPersistedConfig(savedConfig));
    return {
      ok: false,
      reason: result.reason,
      accelerator: result.accelerator,
      status: restored.status,
    };
  }
  let normalized: PreferencesData;
  try {
    normalized = await updatePreferencesFile((current) => ({
      globalFocusShortcutEnabled:
        request.enabled ?? current.globalFocusShortcutEnabled,
      globalFocusShortcut: result.ok
        ? result.status.accelerator
        : current.globalFocusShortcut,
    }));
  } catch (error) {
    service.apply(await readPersistedConfig(savedConfig));
    throw error;
  }
  broadcastPreferencesSynced(normalized, projectPreferencesForRuntime);
  return result;
}

export async function correctRefusedFocusShortcut(
  refused: string,
  restored: string,
): Promise<boolean> {
  let corrected = false;
  const persisted = await updatePreferencesFile(
    (current) =>
      current.globalFocusShortcut === refused
        ? { globalFocusShortcut: restored }
        : null,
    () => {
      corrected = true;
    },
  );
  if (corrected)
    broadcastPreferencesSynced(persisted, projectPreferencesForRuntime);
  return corrected;
}

export function registerGlobalFocusShortcutHandlers(): void {
  registerIpcHandler<[], GlobalFocusShortcutStatus>(
    IPC_CHANNELS.globalFocusShortcutGetStatus,
    () => handleGetGlobalFocusShortcutStatus(),
  );
  registerIpcHandler<[unknown], GlobalFocusShortcutUpdateResponse>(
    IPC_CHANNELS.globalFocusShortcutUpdate,
    (_event, request) => handleUpdateGlobalFocusShortcut(request),
  );
}
