import type { ModelPickerAutoOption } from '@canopy/ui-shared';

export function pairedModelWriteInFlight(
  state: {
    readonly pendingModelChanges: Readonly<Record<string, unknown>>;
    readonly pendingModelSelectionModes: Readonly<Record<string, unknown>>;
  },
  chatKey: string | undefined,
): boolean {
  if (chatKey === undefined) return false;
  return (
    state.pendingModelChanges[chatKey] !== undefined ||
    state.pendingModelSelectionModes[chatKey] !== undefined
  );
}

export function pairedPickerAutoOption(input: {
  readonly canChangeModel: boolean;
  readonly hostAutoOn: boolean;
  readonly available: ModelPickerAutoOption | undefined;
  readonly onSelect: () => void;
}): ModelPickerAutoOption | undefined {
  if (input.canChangeModel && input.available !== undefined)
    return input.available;
  return input.hostAutoOn
    ? { selected: true, onSelect: input.onSelect }
    : undefined;
}
