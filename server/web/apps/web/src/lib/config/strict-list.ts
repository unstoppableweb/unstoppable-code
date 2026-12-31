import type { SettingName } from './env-schema';

type EnvSource = Record<string, string | undefined>;

export interface StrictList {
  readonly values: readonly string[];
  readonly dropped: number;
}

const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function strictHostname(item: string): string | null {
  const host = item.trim().toLowerCase();
  return HOSTNAME.test(host) ? host : null;
}

export function strictOrigin(item: string): string | null {
  const value = item.trim();
  if (!/^https?:\/\/[^/?#*@\s]+\/?$/i.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function readStrictList(
  name: SettingName,
  parse: (item: string) => string | null,
  env: EnvSource,
): StrictList {
  const values: string[] = [];
  let dropped = 0;
  for (const item of (env[name] ?? '').split(',')) {
    if (item.trim() === '') continue;
    const value = parse(item);
    if (value === null) dropped += 1;
    else if (!values.includes(value)) values.push(value);
  }
  return { values, dropped };
}

export function readHostnameListSetting(
  name: SettingName,
  env: EnvSource = process.env,
): StrictList {
  return readStrictList(name, strictHostname, env);
}

export function readOriginListSetting(
  name: SettingName,
  env: EnvSource = process.env,
): StrictList {
  return readStrictList(name, strictOrigin, env);
}
