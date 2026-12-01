import type { ModelPickerAutoOption } from '@canopy/ui-shared';

/**
 * Whether a paired computer's chat has a model change or an Auto patch on
 * its way (CAN-8345). Its picker takes no other pick until that computer
 * answers, so two writes never land on it out of order.
 */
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

/**
 * The Auto row of a paired computer's chat picker (CAN-8345). It shows
 * whenever that computer has Auto on, so the chip never names a model the
 * chat isn't routed by. It is offered for turning on only when this
 * computer can change the chat and Auto is available here.
 */
export function pairedPickerAutoOption(input: {
  readonly canChangeModel: boolean;
  readonly hostAutoOn: boolean;
  /** This window's Auto row, when Auto is available here. */
  readonly available: ModelPickerAutoOption | undefined;
  readonly onSelect: () => void;
}): ModelPickerAutoOption | undefined {
  if (input.canChangeModel && input.available !== undefined)
    return input.available;
  return input.hostAutoOn
    ? { selected: true, onSelect: input.onSelect }
    : undefined;
}
