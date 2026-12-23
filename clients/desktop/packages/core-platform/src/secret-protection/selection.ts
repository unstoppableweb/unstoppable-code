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

/*
 * The vault's protection choice for a data root (CAN-10781): an explicit
 * install-time opt-in, never a fallback. Written once by service install,
 * read by the daemon at start, and only on an OS with a server backend.
 * Without the file the daemon composes native protection as before.
 */

export type SecretProtectionChoice = 'native' | 'server_file';

export const SECRET_PROTECTION_SELECTION_FILE = 'vault-protection.json';

const CHOICES: readonly SecretProtectionChoice[] = ['native', 'server_file'];
const MAX_SELECTION_BYTES = 256;

export type SecretProtectionSelection =
  | { readonly kind: 'default' }
  | { readonly kind: 'selected'; readonly choice: SecretProtectionChoice }
  /** Unreadable, not private, or an unknown value or version. Fails closed. */
  | { readonly kind: 'invalid' };

export type SecretProtectionSelectionWrite =
  | { readonly kind: 'written' }
  /** The same choice is already selected. */
  | { readonly kind: 'unchanged' }
  /**
   * Another choice is selected, or the file is not private, not a plain
   * file, or holds a selection this build does not know; it is never
   * replaced. A private file that is not JSON (empty or cut short) is
   * replaced instead.
   */
  | { readonly kind: 'conflict' }
  /** This OS has no such backend; nothing is written. */
  | { readonly kind: 'unsupported' };

export interface SecretProtectionSelectionOptions {
  readonly os: string;
  /** The secure root the service's daemon resolves, overrides included. */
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

/** The choice, `unknown` for JSON this build can't use, or `cut` when it is not JSON. */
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
  /** A private regular file that is not JSON: empty or cut short. */
  | { readonly kind: 'malformed' }
  /**
   * Not private, not a regular file, linked twice, unreadable, oversized, or
   * a selection this build does not know (perhaps a newer build's).
   */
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

/** `default` without touching the disk on an OS with no server backend. */
export async function readSecretProtectionSelection(
  options: SecretProtectionSelectionOptions,
): Promise<SecretProtectionSelection> {
  if (!hasServerSecretProtection(options.os)) return { kind: 'default' };
  const file = await readSelectionFile(options);
  if (file.kind === 'absent') return { kind: 'default' };
  return file.kind === 'selected' ? file : { kind: 'invalid' };
}

/** Creates `<secure>` private when absent, as the daemon vault does. */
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
  // Only a mode is narrowed; owner, kind and ACL are never changed.
  if (permissions.state !== 'private' && permissions.cause === 'broad_mode')
    permissions = await check('restrict');
  if (permissions.state !== 'private')
    throw new Error('The secure storage folder is not private.');
  // Also when it existed: a run that stopped before this sync left the
  // folder's entry unsynced, and the selection is durable only with it.
  await options.secureFiles.syncDirectory(dirname(root));
}

/**
 * Write-once for a valid selection. The file is published complete (a
 * private temporary file, fsync, rename, folder sync), so an interrupted
 * write leaves at most a stray temporary file; a private file at the path
 * that is not JSON is replaced. Both `written` and `unchanged` answer only
 * after the secure folder and its parent are synced. Two installs racing on
 * one root could both answer written; the later rename wins. The daemon
 * reads the choice only at start, so the caller restarts it. Rejects when
 * the secure folder (whose parent must exist) cannot be made private or the
 * write or a sync fails.
 */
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
    // A run whose folder sync failed left the renamed file's entry unsynced.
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
