import { accessSync, constants, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  findExecutableOnPath,
  resolveWindowsGitBash,
} from '@canopy/core-platform/windows-shells';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { isDevelopmentOrTestBuild } from '@canopy/core-runtime/node/build-identity';
import {
  createCoreScriptActionsModule,
  createDaemonScriptActionsHost,
  detectRepositoryScripts,
  detectShellAliases,
  type ScriptActionsConfinedAtomicWrite,
  type ScriptActionsFocusShortcutPreference,
} from '@canopy/core-runtime/node/script-actions';
import { TerminalShells } from '@canopy/core-runtime/node/terminal';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  normalizeAccelerator,
  validateGlobalShortcut,
} from '@canopy/protocol/shortcuts';
import {
  desktopSharedCanopyJsonSource,
  parseDesktopSharedCanopyJson,
} from './canopy-json-source';

const DEFAULT_FOCUS_SHORTCUT: ScriptActionsFocusShortcutPreference = {
  enabled: true,
  accelerator: 'CommandOrControl+Shift+O',
};

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function accountShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

function createDaemonScriptActionsShells(
  os: PlatformOperatingSystem,
  environment: Readonly<Record<string, string | undefined>>,
): TerminalShells {
  return new TerminalShells({
    platform: () => os,
    linuxLoginShellsSupported: () => os === 'linux',
    accountShell: () => Promise.resolve(accountShell()),
    findOnPath: (name): string | null => {
      if (os === 'win32') {
        return findExecutableOnPath(name, {
          os: 'win32',
          pathEnv: environment.PATH ?? environment.Path ?? '',
          ...(environment.PATHEXT !== undefined
            ? { pathExt: environment.PATHEXT }
            : {}),
        });
      }
      if (isAbsolute(name)) return isExecutableFile(name) ? name : null;
      for (const directory of (environment.PATH ?? '').split(':')) {
        if (directory === '') continue;
        const candidate = join(directory, name);
        if (isExecutableFile(candidate)) return candidate;
      }
      return null;
    },
    windowsGitBash: () =>
      os === 'win32' ? resolveWindowsGitBash(environment) : null,
    variable: (name) => environment[name],
  });
}

async function readFocusShortcutFromFile(
  filePath: string,
  os: PlatformOperatingSystem,
): Promise<ScriptActionsFocusShortcutPreference | null> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const preferences = readPreferencesEnvelopeRecord(parsed);
    if (!preferences) return null;
    const enabled = preferences.globalFocusShortcutEnabled !== false;
    const rawShortcut =
      typeof preferences.globalFocusShortcut === 'string'
        ? preferences.globalFocusShortcut
        : '';
    const normalized = rawShortcut ? normalizeAccelerator(rawShortcut) : null;
    const accelerator =
      normalized && validateGlobalShortcut(normalized, os).ok
        ? normalized
        : DEFAULT_FOCUS_SHORTCUT.accelerator;
    return { enabled, accelerator };
  } catch {
    return null;
  }
}

async function readFocusShortcutPreference(
  dataRoot: string,
  os: PlatformOperatingSystem,
): Promise<ScriptActionsFocusShortcutPreference> {
  const primary = await readFocusShortcutFromFile(
    join(dataRoot, 'preferences.json'),
    os,
  );
  if (primary) return primary;
  const fallback = await readFocusShortcutFromFile(
    join(dataRoot, 'preferences.last-good.json'),
    os,
  );
  return fallback ?? DEFAULT_FOCUS_SHORTCUT;
}

export interface DaemonScriptActionsModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly confinedWriteAtomic?: ScriptActionsConfinedAtomicWrite;
  readonly warn?: (message: string) => void;
  readonly watch?: boolean;
}

/**
 * Composes `core.scriptActions.*` for `core-daemon` (CAN-9910): sole writer and
 * scanner of `<data>/workspaces/{id}/script-actions.json` and `<data>/script-aliases.json`.
 */
export function createDaemonScriptActionsModule(
  options: DaemonScriptActionsModuleOptions,
): RuntimeModule {
  const host = createDaemonScriptActionsHost({
    dataRoot: options.dataRoot,
    os: options.os,
    canopyJson: desktopSharedCanopyJsonSource,
    parseCanopyJson: parseDesktopSharedCanopyJson,
    detectRepository: detectRepositoryScripts,
    detectAliases: detectShellAliases,
    shells: createDaemonScriptActionsShells(options.os, options.environment),
    readFocusShortcut: () =>
      readFocusShortcutPreference(options.dataRoot, options.os),
    ...(options.confinedWriteAtomic
      ? { confinedWriteAtomic: options.confinedWriteAtomic }
      : {}),
    ...(options.warn ? { warn: options.warn } : {}),
    home: (): string =>
      (isDevelopmentOrTestBuild() &&
        options.environment.CANOPY_E2E_SCRIPT_ALIAS_HOME) ||
      homedir(),
    flushDirectory: async (directory): Promise<void> => {
      await flushDirectory(directory, { os: options.os });
    },
    ...(options.watch !== undefined ? { watch: options.watch } : {}),
  });
  return createCoreScriptActionsModule(host);
}
