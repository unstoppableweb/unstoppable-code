import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatTabPluginSelections,
  DeferredToolsReloadAdditions,
} from '@canopy/desktop-shared/types';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import {
  resolveEffectivePluginSelectionRefs,
  type EffectivePluginSelectionRefs,
} from '../plugins/plugin-resolver';

export function resolveDeferredToolSelections(
  selections: ChatTabPluginSelections,
): Promise<EffectivePluginSelectionRefs> {
  return resolveEffectivePluginSelectionRefs(
    selections,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      askCodex:
        selections.pluginRefs.length + selections.collectionIds.length > 0 &&
        'if-it-answers',
    },
  );
}

export function deferredToolsUnusableError(
  reasons: readonly string[],
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: `Nothing was loaded, because this chat can't use it. ${reasons.join(' ')} Continue with the tools you have.`,
    retry: { kind: 'never' },
  });
}

export async function assertDeferredToolsUsable(
  additions: DeferredToolsReloadAdditions,
): Promise<void> {
  try {
    await resolveEffectivePluginSelectionRefs(
      { collectionIds: [], ...additions },
      undefined,
      undefined,
      undefined,
      undefined,
      { askCodex: 'or-refuse' },
    );
  } catch (error) {
    if (!(error instanceof ChatPluginsUncheckedError)) throw error;
    throw deferredToolsUnusableError(error.reasons);
  }
}
