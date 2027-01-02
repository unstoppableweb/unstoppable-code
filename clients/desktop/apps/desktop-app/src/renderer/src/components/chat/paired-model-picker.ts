export function pairedModelWriteInFlight(
  state: {
    readonly pendingModelChanges: Readonly<Record<string, unknown>>;
  },
  chatKey: string | undefined,
): boolean {
  return (
    chatKey !== undefined && state.pendingModelChanges[chatKey] !== undefined
  );
}
