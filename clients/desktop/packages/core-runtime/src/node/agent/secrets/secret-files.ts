import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { ChatSecretPresenceScope } from './chat-secret-presence';

export interface ChatSecretValueSource {
  isLoaded(): boolean;
  valuesToHide(
    scope: ChatSecretPresenceScope,
    root?: string,
  ): Array<Record<string, string>>;
}

export const SECRET_FILE_READ_REDIRECT =
  'This file holds secrets written by WriteSecretsFile, so reading it would show their values. Use RunWithSecrets with the secret names instead, for example to run the command that reads this file.';

const STAGING_NAME =
  /^\.(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

export function secretFileStagedAs(name: string): string | undefined {
  return STAGING_NAME.exec(name)?.[1];
}

export function namesOfSecretFile(absolutePath: string): string[] {
  const name = secretFileStagedAs(basename(absolutePath));
  return name === undefined
    ? [absolutePath]
    : [absolutePath, join(dirname(absolutePath), name)];
}

export function isInsideFolder(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return (
    rest !== '' &&
    rest !== '..' &&
    !rest.startsWith(`..${sep}`) &&
    !isAbsolute(rest)
  );
}

export function addSecretToGroups(
  groups: Array<Record<string, string>>,
  name: string,
  value: string,
): void {
  if (groups.some((group) => group[name] === value)) return;
  const group = groups.find((candidate) => !(name in candidate));
  if (group) group[name] = value;
  else groups.push({ [name]: value });
}

export async function secretFileReadRedirectFor(
  isSecretFile: (path: string) => boolean | Promise<boolean>,
  filePath: unknown,
  cwd: string | undefined,
): Promise<string | null> {
  if (typeof filePath !== 'string' || !filePath) return null;
  const path = isAbsolute(filePath)
    ? filePath
    : cwd
      ? join(cwd, filePath)
      : null;
  if (path === null) return null;
  try {
    return (await isSecretFile(await realpath(path)))
      ? SECRET_FILE_READ_REDIRECT
      : null;
  } catch {
    return null;
  }
}

export function ambientSecretDenyRulesFor(folder: string): string[] {
  const dir = folder.split('\\').join('/');
  const absolute = dir.startsWith('/') ? `/${dir}` : `//${dir}`;
  return [`Read(${absolute}/**)`, `Edit(${absolute}/**)`];
}
