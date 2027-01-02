import type { InitializeResponse } from '@agentclientprotocol/sdk/unstable';

export function acpSupportsAdditionalDirectories(
  initialization: InitializeResponse | undefined,
): boolean {
  return (
    initialization?.agentCapabilities?.sessionCapabilities
      ?.additionalDirectories != null
  );
}

export function additionalDirectoriesParam(
  directories: readonly string[],
  supported: boolean,
): { additionalDirectories?: string[] } {
  return directories.length > 0 && supported
    ? { additionalDirectories: [...directories] }
    : {};
}
