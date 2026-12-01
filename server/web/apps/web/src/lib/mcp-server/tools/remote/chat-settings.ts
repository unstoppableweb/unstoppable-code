import {
  isRemoteControlChatAgentProviderType,
  type RemoteControlAgentModelConfig,
  type RemoteControlChatAgentProviderType,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlTaskFirstChat,
} from '@canopy/protocol/remote-control/shell';
import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import { toolError, type ToolError } from '../../tool-errors';

export const CONNECTED_CHAT_SETTING_MESSAGES = {
  S1: 'Name a model when choosing its provider.',
  S2: 'Automatic model selection is not available when starting a chat yet. Choose a model.',
  S3: "This host sets a model's provider through the model itself. Choose a model for that provider.",
  S4: 'This host cannot change thinking level without sending a message yet. Send a message with the thinking level you want.',
  S5: 'This host cannot change speed without sending a message yet. Send a message at the speed you want.',
  S6: 'This host cannot switch this chat to Ultra fast without sending a message. Send a message at Ultra fast, or choose Regular or Fast here.',
  S7: 'This host cannot change plan mode without sending a message yet.',
  S8: 'Automatic model selection is not available for this chat yet. Choose a model.',
  S9: "Plan mode is not available for this chat's messages yet.",
  S10: "Plugins cannot be changed on a single message here yet. Update the chat's plugins first with a separate call, then send.",
  S11: 'Changing chat settings is not available on this host yet.',
  S12: 'This host cannot choose a provider for an empty chat. Include a prompt or omit the provider.',
  S13: 'This host cannot set thinking level on an empty chat. Include a prompt.',
  S14: 'This host cannot set speed on an empty chat. Include a prompt.',
  S15: 'This host cannot set plan mode on an empty chat. Include a prompt.',
  S16: "Automatic model selection is not available for this chat's messages yet. Choose a model.",
  S17: 'This host cannot start an empty chat at Ultra fast. Include a prompt or choose another speed.',
} as const;

export type ConnectedTaskKind = 'worktree' | 'work_entry';

export type ConnectedProviderTypeResult =
  | { ok: true; providerType: RemoteControlChatAgentProviderType | undefined }
  | { ok: false; error: ToolError };

/** Narrow MCP's open string to the closed Portal provider enum without casting. */
export function connectedProviderType(
  value: string | undefined,
): ConnectedProviderTypeResult {
  if (value === undefined) return { ok: true, providerType: undefined };
  if (isRemoteControlChatAgentProviderType(value)) {
    return { ok: true, providerType: value };
  }
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'Choose a provider supported by this host.',
    ),
  };
}

export function connectedChatSettingsInputError(
  settings: ChatSettings | undefined,
): ToolError | null {
  if (settings === undefined) return null;
  const providerModelError = connectedChatProviderModelError(settings);
  if (providerModelError !== null) return providerModelError;
  const provider = connectedProviderType(settings.providerType);
  return provider.ok ? null : provider.error;
}

/** S1 input rule shared by update without narrowing its per-field provider outcome. */
export function connectedChatProviderModelError(
  settings: ChatSettings | undefined,
): ToolError | null {
  return settings?.providerType !== undefined && settings.model === undefined
    ? toolError('invalid_argument', CONNECTED_CHAT_SETTING_MESSAGES.S1)
    : null;
}

export type ConnectedFirstChatSettings = Pick<
  RemoteControlTaskFirstChat,
  'model' | 'providerType' | 'modelConfig' | 'planMode' | 'pluginSelections'
>;

export type ConnectedChatSettingsTranslation =
  | { ok: true; value: ConnectedFirstChatSettings }
  | { ok: false; error: ToolError };

function connectedChatModelConfig(
  settings: ChatSettings | undefined,
): RemoteControlAgentModelConfig | undefined {
  if (settings === undefined) return undefined;
  const modelConfig: RemoteControlAgentModelConfig = {
    ...(settings.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: settings.thinkingLevel }),
    ...(settings.speed === undefined ? {} : { speed: settings.speed }),
  };
  return Object.keys(modelConfig).length === 0 ? undefined : modelConfig;
}

function connectedChatSettingsFields(
  settings: ChatSettings | undefined,
  pluginSelections: RemoteControlChatTabPluginSelections | undefined,
): ConnectedChatSettingsTranslation {
  const inputError = connectedChatSettingsInputError(settings);
  if (inputError !== null) return { ok: false, error: inputError };
  if (settings?.plugins !== undefined && pluginSelections === undefined) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'The requested plugin selections could not be resolved for this host.',
      ),
    };
  }
  const provider = connectedProviderType(settings?.providerType);
  if (!provider.ok) return provider;
  const modelConfig = connectedChatModelConfig(settings);
  return {
    ok: true,
    value: {
      ...(settings?.model === undefined ? {} : { model: settings.model }),
      ...(provider.providerType === undefined
        ? {}
        : { providerType: provider.providerType }),
      ...(modelConfig === undefined ? {} : { modelConfig }),
      ...(settings?.planMode === undefined
        ? {}
        : { planMode: settings.planMode }),
      ...(pluginSelections === undefined ? {} : { pluginSelections }),
    },
  };
}

/** Translate MCP settings into a Portal firstChat after item IDs are resolved. */
export function connectedChatSettingsToFirstChat(
  settings: ChatSettings | undefined,
  pluginSelections?: RemoteControlChatTabPluginSelections,
): ConnectedChatSettingsTranslation {
  if (settings?.auto === true) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S2,
      ),
    };
  }
  return connectedChatSettingsFields(settings, pluginSelections);
}

export type ConnectedSendSettings = ConnectedFirstChatSettings & {
  modelSelectionMode?: 'auto';
};

/** Translate MCP settings into supported one-turn Portal fields. */
export function connectedChatSettingsToSend(
  settings: ChatSettings | undefined,
  pluginSelections?: RemoteControlChatTabPluginSelections,
):
  | { ok: true; value: ConnectedSendSettings }
  | { ok: false; error: ToolError } {
  const translated = connectedChatSettingsFields(settings, pluginSelections);
  if (!translated.ok) return translated;
  return {
    ok: true,
    value: {
      ...translated.value,
      ...(settings?.auto === true ? { modelSelectionMode: 'auto' } : {}),
    },
  };
}

export function connectedChatCreateSettingsRefusal(
  settings: ChatSettings | undefined,
  taskKind: ConnectedTaskKind,
  hasPrompt: boolean,
): ToolError | null {
  const inputError = connectedChatSettingsInputError(settings);
  if (inputError !== null) return inputError;
  if (settings?.auto === true) {
    return toolError('capability_missing', CONNECTED_CHAT_SETTING_MESSAGES.S2);
  }
  if (!hasPrompt && taskKind === 'work_entry') {
    if (settings?.providerType !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S12,
      );
    }
    if (settings?.thinkingLevel !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S13,
      );
    }
    if (settings?.speed !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S14,
      );
    }
    if (settings?.planMode !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S15,
      );
    }
  }
  if (
    !hasPrompt &&
    taskKind === 'worktree' &&
    settings?.speed === 'ultrafast'
  ) {
    return toolError('capability_missing', CONNECTED_CHAT_SETTING_MESSAGES.S17);
  }
  return null;
}

export function connectedChatSendSettingsRefusal(
  settings: ChatSettings | undefined,
  taskKind: ConnectedTaskKind,
): ToolError | null {
  const inputError = connectedChatSettingsInputError(settings);
  if (inputError !== null) return inputError;
  if (taskKind === 'work_entry') {
    if (settings?.planMode !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S9,
      );
    }
    if (settings?.plugins !== undefined) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S10,
      );
    }
    if (settings?.auto === true) {
      return toolError(
        'capability_missing',
        CONNECTED_CHAT_SETTING_MESSAGES.S16,
      );
    }
  }
  return null;
}

/** Per-field refusals for the connected `task_chat_update` matrix. */
export function connectedChatUpdateFieldMessages(
  settings: ChatSettings,
  taskKind: ConnectedTaskKind,
): Partial<Record<keyof ChatSettings, string>> {
  const messages: Partial<Record<keyof ChatSettings, string>> = {};
  if (settings.providerType !== undefined) {
    messages.providerType = CONNECTED_CHAT_SETTING_MESSAGES.S3;
  }
  if (taskKind === 'work_entry') {
    if (settings.thinkingLevel !== undefined) {
      messages.thinkingLevel = CONNECTED_CHAT_SETTING_MESSAGES.S4;
    }
    if (settings.speed !== undefined) {
      messages.speed = CONNECTED_CHAT_SETTING_MESSAGES.S5;
    }
    if (settings.planMode !== undefined) {
      messages.planMode = CONNECTED_CHAT_SETTING_MESSAGES.S7;
    }
    if (settings.auto === true) {
      messages.auto = CONNECTED_CHAT_SETTING_MESSAGES.S8;
    }
  } else if (settings.speed === 'ultrafast') {
    messages.speed = CONNECTED_CHAT_SETTING_MESSAGES.S6;
  }
  return messages;
}
