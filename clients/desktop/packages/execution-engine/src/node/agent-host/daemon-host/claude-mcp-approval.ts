import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  readClaudeSettingsFileSync,
  readClaudeStateFileSync,
} from './claude-settings-file-sync';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import { parseClaudeSettingsFile } from '../../claude/claude-settings';
import { parseClaudeJsonFile } from '../../plugins/claude-mod-admission';

const LOCAL_SETTINGS = 'settings.local.json';

export interface ClaudeProjectFolders {
  readonly cwd: string;
  readonly gitRoot: string | undefined;
  readonly mainRoot: string | undefined;
}

type Settings = Readonly<Record<string, unknown>>;

class UnclearSettingsError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readIfPresent(
  file: string,
  read = readClaudeSettingsFileSync,
): Buffer | undefined {
  try {
    return read(file);
  } catch (error) {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return undefined;
    throw error;
  }
}

function clearSettings(parsed: unknown): Settings {
  if (!isRecord(parsed)) throw new UnclearSettingsError();
  return parsed;
}

function readGlobalConfig(file: string): Settings {
  const bytes = readIfPresent(file, readClaudeStateFileSync);
  return bytes ? clearSettings(parseClaudeJsonFile(bytes)) : {};
}

function readSettings(file: string): Settings {
  const bytes = readIfPresent(file);
  if (!bytes) return {};
  let parsed: unknown;
  try {
    parsed = parseClaudeSettingsFile(bytes);
  } catch {
    return {};
  }
  return clearSettings(parsed);
}

function recordIn(settings: Settings, key: string): Settings {
  const value = settings[key];
  if (value === undefined) return {};
  if (!isRecord(value)) throw new UnclearSettingsError();
  return value;
}

function namesIn(settings: Settings, key: string): string[] {
  const value = settings[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new UnclearSettingsError();
  return value.map((name: unknown) => {
    if (typeof name !== 'string') throw new UnclearSettingsError();
    return name;
  });
}

const loose = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]/g, '_');

function isPlain(file: string, kind: 'isFile' | 'isDirectory'): boolean {
  try {
    return lstatSync(file)[kind]();
  } catch {
    return false;
  }
}

const ENTRY_HEAD = 62;
const EXTENDED = 0x4000;

function listsEveryFile(index: Buffer): boolean {
  const version = index.readUInt32BE(4);
  if (index.toString('latin1', 0, 4) !== 'DIRC' || version < 2 || version > 3)
    return false;
  let at = 12;
  for (let left = index.readUInt32BE(8); left > 0; left -= 1) {
    const head =
      ENTRY_HEAD + (index.readUInt16BE(at + ENTRY_HEAD - 2) & EXTENDED ? 2 : 0);
    const end = index.indexOf(0, at + head);
    if (end < 0) return false;
    at += Math.floor((end - at + 8) / 8) * 8;
  }
  while (at < index.length - 20) {
    const extension = index.toString('latin1', at, at + 4);
    if (!/^[A-Z]{4}$/.test(extension)) return false;
    at += 8 + index.readUInt32BE(at + 4);
  }
  return at === index.length - 20;
}

function mayBeCommitted(root: string): boolean {
  const folder = path.join(root, '.claude');
  if (
    !isPlain(folder, 'isDirectory') ||
    !isPlain(path.join(folder, LOCAL_SETTINGS), 'isFile') ||
    !readdirSync(folder).includes(LOCAL_SETTINGS) ||
    !isPlain(path.join(root, '.git'), 'isDirectory') ||
    existsSync(path.join(folder, '.git'))
  )
    return true;
  const index = readFileSync(path.join(root, '.git', 'index'));
  return (
    !listsEveryFile(index) ||
    index.toString('latin1').toLowerCase().includes(LOCAL_SETTINGS)
  );
}

export function approvedProjectMcpServers(
  { cwd, gitRoot, mainRoot }: ClaudeProjectFolders,
  configDirs: readonly string[],
  globalConfigs: readonly string[],
): (name: string) => boolean {
  const nobody = (): boolean => false;
  try {
    const folders = Array.from(
      new Set([cwd, gitRoot, mainRoot].flatMap((each) => each ?? [])),
    );
    const own = configDirs.map((dir) =>
      readSettings(path.join(dir, 'settings.json')),
    );
    const entries = globalConfigs.flatMap((file) => {
      const projects = recordIn(readGlobalConfig(file), 'projects');
      return folders.map((folder) => ({
        folder,
        entry: recordIn(projects, folder),
      }));
    });
    const inFolders = folders.map((folder) => ({
      folder,
      shared: readSettings(path.join(folder, '.claude', 'settings.json')),
      local: readSettings(path.join(folder, '.claude', LOCAL_SETTINGS)),
    }));
    const trusted = entries.some(
      ({ entry }) => entry.hasTrustDialogAccepted === true,
    );
    const approving = [
      ...own,
      ...(trusted
        ? [
            ...entries.map(({ entry }) => entry),
            ...inFolders
              .filter(
                ({ folder }) => folder === mainRoot && !mayBeCommitted(folder),
              )
              .map(({ local }) => local),
          ]
        : []),
    ];
    const rejected = new Set(
      [
        ...own,
        ...entries.map(({ entry }) => entry),
        ...inFolders.flatMap(({ shared, local }) => [shared, local]),
      ].flatMap((each) => namesIn(each, 'disabledMcpjsonServers').map(loose)),
    );
    const approved = new Set(
      approving.flatMap((each) => namesIn(each, 'enabledMcpjsonServers')),
    );
    const all = approving.some(
      (each) => each.enableAllProjectMcpServers === true,
    );
    return (name) => !rejected.has(loose(name)) && (all || approved.has(name));
  } catch (error) {
    if (error instanceof ClaudeSettingsFileRefusedError) throw error;
    return nobody;
  }
}
