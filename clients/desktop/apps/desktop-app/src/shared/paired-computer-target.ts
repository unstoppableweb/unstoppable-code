import { ipcArgumentsAddressPairedComputer } from '@canopy/protocol/authority-qualified-id';

export const PAIRED_COMPUTER_ID_CHANNELS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([]);

export const PAIRED_COMPUTER_ID_OPAQUE_FIELDS: ReadonlyMap<string, string> =
  new Map<string, string>([
    ['inputs', "A workflow's own inputs are its data, not where it runs."],
    [
      'lastActiveContext',
      'Saved preferences may record any task, and a refused save would lose them all.',
    ],
    [
      'state',
      "A saved panel state records its browsers' own tasks; the save is addressed by its top-level ids.",
    ],
    [
      'uiState',
      "App Advisor's snapshot of the screen may show a paired computer's chat.",
    ],
    [
      'agentSent',
      "A message's provenance names the chat that sent it, which may be another computer's.",
    ],
    [
      'agentSenderProvenance',
      "A message's provenance names the chat that sent it, which may be another computer's.",
    ],
  ]);

export function refusesPairedComputerIds(
  channel: string,
  args: readonly unknown[],
): boolean {
  return (
    !PAIRED_COMPUTER_ID_CHANNELS.has(channel) &&
    ipcArgumentsAddressPairedComputer(args)
  );
}

export function pairedComputerLocalIpcError(
  channel: string,
): Error & { code: 'capability_unavailable' } {
  return Object.assign(
    new Error(
      `Local IPC ${channel} is not available for paired computer scopes.`,
    ),
    { code: 'capability_unavailable' as const },
  );
}
