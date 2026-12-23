import type { PlatformSecretProtectionServices } from '@canopy/core-runtime';
import {
  createKeyFileSecretProtection,
  serverKeyFileFolder,
  type KeyFileSecretProtectionOptions,
} from './key-file';
import type { SecretProtectionChoice } from './selection';

/*
 * Server protection backends, chosen explicitly at service install and never
 * as a fallback (CAN-10781). The interface is platform-neutral; only Linux
 * has an entry today. CAN-10775 adds stronger stores (systemd-creds, TPM)
 * and their per-OS fallbacks here. Every OS branch for the vault choice
 * stays in this folder.
 */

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

/** Whether `os` has any server backend, and so reads the selection at all. */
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

/**
 * Read denies for sandboxed Codex threads: the key folder, only on an OS with
 * a key-file backend. Denied whether or not it exists yet, as the ambient
 * secrets folder is. It helps only sandboxed Codex threads; other same-user
 * processes can still read the key (q-12 item 2). The root is resolved only
 * on such an OS.
 */
export function serverSecretProtectionSandboxDeniedReadPaths(options: {
  readonly os: string;
  readonly secureDataRoot: () => string;
}): string[] {
  if (!serverSecretProtectionFactory(options.os, 'server_file')) return [];
  return [serverKeyFileFolder(options.secureDataRoot())];
}
