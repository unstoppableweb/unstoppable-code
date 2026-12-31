import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import { toolError, type ToolError } from '../../tool-errors';

export function managedChatProviderModelInputError(
  settings: ChatSettings | undefined,
): ToolError | null {
  return settings?.providerType !== undefined && settings.model === undefined
    ? toolError('invalid_argument', 'Name a model when choosing its provider.')
    : null;
}

export function managedChatModelProviderError(
  settings: ChatSettings | undefined,
  modelProvider: string | null | undefined,
): ToolError | null {
  const inputError = managedChatProviderModelInputError(settings);
  if (inputError !== null) return inputError;
  if (settings?.model === undefined) return null;
  if (
    modelProvider === undefined ||
    modelProvider === null ||
    modelProvider.length === 0 ||
    modelProvider === 'unknown'
  ) {
    return toolError(
      'capability_missing',
      'The requested model or provider is not available.',
    );
  }

  if (
    settings.providerType !== undefined &&
    settings.providerType !== modelProvider
  ) {
    return toolError(
      'capability_missing',
      'Choose a model that uses the requested provider.',
    );
  }
  return null;
}

export function managedPlanModeRefusal(
  settings: ChatSettings | undefined,
): ToolError | null {
  return settings?.planMode === true
    ? toolError(
        'capability_missing',
        'Plan mode is not available on linux-managed.',
      )
    : null;
}
