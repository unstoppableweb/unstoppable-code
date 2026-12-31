import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import {
  createKeyFileSecretProtection,
  serverKeyFileFolder,
  type KeyFileSecretProtectionOptions,
} from './key-file';
import type { SecretProtectionChoice } from './selection';

export type ServerSecretProtectionChoice = Exclude<
  SecretProtectionChoice,
  'native'
>;

export type ServerSecretProtectionOptions = KeyFileSecretProtectionOptions;

type ServerSecretProtectionFactory = (
  options: ServerSecretProtectionOptions,
) => PlatformSecretProtectionServices;

type ServerChoices = Readonly<
  Partial<Record<ServerSecretProtectionChoice, ServerSecretProtectionFactory>>
>;

const LINUX: ServerChoices = Object.freeze({
  server_file: createKeyFileSecretProtection,
});

function choicesFor(os: string): ServerChoices | undefined {
  return os === 'linux' ? LINUX : undefined;
}

export function hasServerSecretProtection(os: string): boolean {
  const choices = choicesFor(os);
  return choices !== undefined && Object.keys(choices).length > 0;
}

export function serverSecretProtectionFactory(
  os: string,
  choice: ServerSecretProtectionChoice,
): ServerSecretProtectionFactory | undefined {
  return choicesFor(os)?.[choice];
}

export function serverSecretProtectionSandboxDeniedReadPaths(options: {
  readonly os: string;
  readonly secureDataRoot: () => string;
}): string[] {
  if (!serverSecretProtectionFactory(options.os, 'server_file')) return [];
  return [serverKeyFileFolder(options.secureDataRoot())];
}
