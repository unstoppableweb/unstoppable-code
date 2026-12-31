import { serializeHooks, type EditableHooks } from './editableHooks';

export interface HydratedSourceHooksState {
  sourceHooks: EditableHooks;
  loadedSourceHooks: EditableHooks;
}

export function applyHydratedSourceHooks(
  currentSourceHooks: EditableHooks,
  currentLoadedSourceHooks: EditableHooks,
  nextLoadedSourceHooks: EditableHooks,
): HydratedSourceHooksState {
  const hasInFlightEdits =
    serializeHooks(currentSourceHooks) !==
    serializeHooks(currentLoadedSourceHooks);

  if (!hasInFlightEdits) {
    return {
      sourceHooks: nextLoadedSourceHooks,
      loadedSourceHooks: nextLoadedSourceHooks,
    };
  }

  const mergedSourceHooks: EditableHooks = { ...nextLoadedSourceHooks };
  const draftTriggerNames: Record<string, true> = {};
  for (const triggerName of Object.keys(currentLoadedSourceHooks)) {
    draftTriggerNames[triggerName] = true;
  }
  for (const triggerName of Object.keys(currentSourceHooks)) {
    draftTriggerNames[triggerName] = true;
  }

  for (const triggerName of Object.keys(draftTriggerNames)) {
    const currentDraftValue = currentSourceHooks[triggerName];
    const currentLoadedValue = currentLoadedSourceHooks[triggerName];

    if (
      JSON.stringify(currentDraftValue) === JSON.stringify(currentLoadedValue)
    ) {
      continue;
    }

    if (Array.isArray(currentDraftValue)) {
      mergedSourceHooks[triggerName] = currentDraftValue;
      continue;
    }

    delete mergedSourceHooks[triggerName];
  }

  return {
    sourceHooks: mergedSourceHooks,
    loadedSourceHooks: nextLoadedSourceHooks,
  };
}
