import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { errorCode } from '../secure-files/shared';
import {
  readPrivateFile,
  replacePrivateFile,
  type PrivateFileServices,
} from './private-file';
import {
  hasServerSecretProtection,
  serverSecretProtectionFactory,
} from './server';

export type SecretProtectionChoice = 'native' | 'server_file';

export const SECRET_PROTECTION_SELECTION_FILE = 'vault-protection.json';

const CHOICES: readonly SecretProtectionChoice[] = ['native', 'server_file'];
const MAX_SELECTION_BYTES = 256;

export type SecretProtectionSelection =
  | { readonly kind: 'default' }
  | { readonly kind: 'selected'; readonly choice: SecretProtectionChoice }
  | { readonly kind: 'invalid' };

export type SecretProtectionSelectionWrite =
  | { readonly kind: 'written' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unsupported' };

export interface SecretProtectionSelectionOptions {
  readonly os: string;
  readonly secureDataRoot: string;
  readonly secureFiles: PrivateFileServices;
}

export function secretProtectionSelectionPath(secureDataRoot: string): string {
  if (!isAbsolute(secureDataRoot))
    throw new TypeError('The vault secure root must be absolute.');
  return join(secureDataRoot, SECRET_PROTECTION_SELECTION_FILE);
}

function isChoice(value: unknown): value is SecretProtectionChoice {
  return CHOICES.some((choice) => choice === value);
}

function parseSelection(
  bytes: Buffer,
): SecretProtectionChoice | 'unknown' | 'cut' {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return 'cut';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'unknown';
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'protection' || keys[1] !== 'version')
    return 'unknown';
  const fields = Object.getOwnPropertyDescriptors(value);
  const protection: unknown = fields.protection?.value;
  if (fields.version?.value !== 1 || !isChoice(protection)) return 'unknown';
  return protection;
}

function supported(os: string, choice: SecretProtectionChoice): boolean {
  if (!hasServerSecretProtection(os)) return false;
  return (
    choice === 'native' ||
    serverSecretProtectionFactory(os, choice) !== undefined
  );
}

type SelectionFile =
  | { readonly kind: 'absent' }
  | { readonly kind: 'selected'; readonly choice: SecretProtectionChoice }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'refused' };

async function readSelectionFile(
  options: SecretProtectionSelectionOptions,
): Promise<SelectionFile> {
  const read = await readPrivateFile(
    secretProtectionSelectionPath(options.secureDataRoot),
    MAX_SELECTION_BYTES,
    options.secureFiles,
  );
  if (read.kind === 'absent') return { kind: 'absent' };
  if (read.kind !== 'read') return { kind: 'refused' };
  const choice = parseSelection(read.bytes);
  if (choice === 'cut') return { kind: 'malformed' };
  return choice === 'unknown'
    ? { kind: 'refused' }
    : { kind: 'selected', choice };
}

export async function readSecretProtectionSelection(
  options: SecretProtectionSelectionOptions,
): Promise<SecretProtectionSelection> {
  if (!hasServerSecretProtection(options.os)) return { kind: 'default' };
  const file = await readSelectionFile(options);
  if (file.kind === 'absent') return { kind: 'default' };
  return file.kind === 'selected' ? file : { kind: 'invalid' };
}

async function preparePrivateSecureRoot(
  options: SecretProtectionSelectionOptions,
): Promise<void> {
  const root = options.secureDataRoot;
  let created = false;
  try {
    await mkdir(root, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  const check = (
    action: 'restrict' | 'verify',
  ): ReturnType<PrivateFileServices['permissions']> =>
    options.secureFiles.permissions({
      path: root,
      kind: 'directory',
      mode: 'owner-only',
      action,
      foreignTrustees: 'accept',
    });
  let permissions = await check(created ? 'restrict' : 'verify');
  if (permissions.state !== 'private' && permissions.cause === 'broad_mode')
    permissions = await check('restrict');
  if (permissions.state !== 'private')
    throw new Error('The secure storage folder is not private.');
  await options.secureFiles.syncDirectory(dirname(root));
}

export async function writeSecretProtectionSelection(
  options: SecretProtectionSelectionOptions & {
    readonly choice: SecretProtectionChoice;
  },
): Promise<SecretProtectionSelectionWrite> {
  if (!isChoice(options.choice))
    throw new TypeError('Invalid secret protection choice.');
  if (!supported(options.os, options.choice)) return { kind: 'unsupported' };
  await preparePrivateSecureRoot(options);
  const existing = await readSelectionFile(options);
  if (existing.kind === 'selected') {
    if (existing.choice !== options.choice) return { kind: 'conflict' };
    await options.secureFiles.syncDirectory(options.secureDataRoot);
    return { kind: 'unchanged' };
  }
  if (existing.kind === 'refused') return { kind: 'conflict' };
  const bytes = Buffer.from(
    `${JSON.stringify({ version: 1, protection: options.choice })}\n`,
    'utf8',
  );
  const published = await replacePrivateFile(
    secretProtectionSelectionPath(options.secureDataRoot),
    bytes,
    options.secureFiles,
  );
  if (published.kind === 'replaced') return { kind: 'written' };
  throw new Error('The secret protection selection was not written.');
}
