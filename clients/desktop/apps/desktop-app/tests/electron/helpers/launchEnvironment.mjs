// The environment an E2E app launch inherits from the test process.
//
// A launch never copies the test process environment. It keeps only the
// inherited names below, then gives the app its own HOME and config roots
// inside the run's temporary root. Everything the app starts (the Claude
// process host, the `claude` CLI, shells, the daemon) copies the app's
// environment, so this is the one place that keeps the developer's
// credentials and files away from them.
//
// Both launchers use it: launchCanopy.mjs and local-only/launcher.mjs. Keep
// this file inside tests/electron with node built-ins only, because the
// public client export carries local-only/launcher.mjs and its imports.
//
// Limit: Linux keeps the private UI session's HOME and XDG roots, which the
// harness makes per session, not per launch. A Linux run on a developer
// machine is not isolated; see docs/ui-automation.md.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** The final PATH, read by the per-run login profile on macOS. */
export const LOGIN_SHELL_PATH_ENV = 'CANOPY_E2E_LOGIN_SHELL_PATH';

/** What the Keychain refusal stub returns: `security`'s "item not found". */
export const KEYCHAIN_REFUSAL_EXIT_CODE = 44;

const POSIX_NAMES = new Set([
  'PATH',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'TERM',
  'SHELL',
]);

// The private UI session that run-linux-ui-command.mjs makes and
// assertPrivateLinuxSession checks before a launch.
const LINUX_SESSION_NAMES = new Set([
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  // The Xvfb authority file that xvfb-run exports for its child; Electron
  // cannot open the display without it. Kept by name: on Linux the display
  // authority is the harness session's (a documented limit).
  'XAUTHORITY',
]);

// Linux session names that the credential rule would drop by name (AUTH).
const LINUX_SESSION_CREDENTIAL_SHAPED = new Set(['XAUTHORITY']);

// Windows names are case-insensitive; these are stored in upper case.
const WINDOWS_NAMES = new Set(
  [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'SystemDrive',
    'windir',
    'ComSpec',
    'TEMP',
    'TMP',
    'USERNAME',
    'USERDOMAIN',
    'COMPUTERNAME',
    'OS',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_LEVEL',
    'PROCESSOR_REVISION',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramW6432',
    'ProgramData',
    'ALLUSERSPROFILE',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'CommonProgramW6432',
    'PUBLIC',
  ].map((name) => name.toUpperCase()),
);

// Harness and CI switches the app or its launcher reads from the inherited
// environment. CANOPY_CLOUD_BASE_URL: CI points the app at the mock server
// for the whole job. ASDF_DATA_DIR and MISE_DATA_DIR: tool-manager data
// directories that PATH shims need; they hold no credential.
const HARNESS_NAMES = new Set([
  'CI',
  'CANOPY_CLOUD_BASE_URL',
  'ASDF_DATA_DIR',
  'MISE_DATA_DIR',
]);
const HARNESS_PREFIXES = [
  'CANOPY_E2E_',
  'CANOPY_UI_TIMINGS_',
  'CANOPY_LINUX_UI_',
];

const CREDENTIAL_NAME =
  /TOKEN|API_?KEY|SECRET|PASSW(?:OR)?D|CREDENTIAL|PRIVATE_?KEY|ACCESS_?KEY|COOKIE|BEARER|AUTH|_PAT$|DSN|DATABASE_UR[LI]|CONNECTION_STRING|CERT/i;
const CREDENTIAL_PREFIX =
  /^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX|AWS|GOOGLE|AZURE|GH|GITHUB)_/i;

/** True when a variable name looks like a credential or a provider setting. */
export function isCredentialShapedName(name) {
  return CREDENTIAL_NAME.test(name) || CREDENTIAL_PREFIX.test(name);
}

/** True when a launch may inherit this variable from the test process. */
export function isAllowedInheritedName(name, platform = process.platform) {
  if (platform === 'linux' && LINUX_SESSION_CREDENTIAL_SHAPED.has(name))
    return true;
  if (isCredentialShapedName(name)) return false;
  if (HARNESS_NAMES.has(name)) return true;
  if (HARNESS_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  if (platform === 'win32') return WINDOWS_NAMES.has(name.toUpperCase());
  if (POSIX_NAMES.has(name)) return true;
  return platform === 'linux' && LINUX_SESSION_NAMES.has(name);
}

/**
 * The inherited variables a launch keeps. Every other name is dropped, and
 * no dropped name or value is reported anywhere.
 *
 * @param {Readonly<Record<string, string | undefined>>} inherited
 * @param {NodeJS.Platform} [platform]
 * @returns {Record<string, string>}
 */
export function allowlistedInheritedEnvironment(
  inherited,
  platform = process.platform,
) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (isAllowedInheritedName(name, platform)) env[name] = value;
  }
  return env;
}

function windowsAppData(home) {
  return {
    roaming: path.join(home, 'AppData', 'Roaming'),
    local: path.join(home, 'AppData', 'Local'),
  };
}

function xdgRoots(home) {
  return {
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  };
}

/**
 * The per-run home variables. macOS: HOME, the XDG roots, and PATH with the
 * Keychain refusal stub first, then the running Node's own directory (a
 * version-manager shim on the inherited PATH cannot find its data under the
 * per-run HOME; `#!/usr/bin/env node` scripts, such as the launch
 * supervisor, must still start), then the inherited PATH. Windows: HOME,
 * USERPROFILE, APPDATA, LOCALAPPDATA, HOMEDRIVE and HOMEPATH. Linux: none
 * (the session's own).
 *
 * @param {{ home: string, stubBinDir: string, inheritedPath?: string, nodeBinDir?: string, platform?: NodeJS.Platform }} options
 * @returns {Record<string, string>}
 */
export function isolatedHomeEnvironment({
  home,
  stubBinDir,
  inheritedPath,
  nodeBinDir = path.dirname(process.execPath),
  platform = process.platform,
}) {
  if (platform === 'linux') return {};
  if (platform === 'win32') {
    const appData = windowsAppData(home);
    /** @type {Record<string, string>} */
    const env = {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData.roaming,
      LOCALAPPDATA: appData.local,
    };
    const profile = /^([A-Za-z]:)(\\.*)$/.exec(home);
    if (profile?.[1] !== undefined && profile[2] !== undefined) {
      env.HOMEDRIVE = profile[1];
      env.HOMEPATH = profile[2];
    }
    return env;
  }
  return {
    HOME: home,
    ...xdgRoots(home),
    ...(platform === 'darwin'
      ? {
          PATH: [stubBinDir, nodeBinDir, inheritedPath]
            .filter((entry) => typeof entry === 'string' && entry.length > 0)
            .join(path.delimiter),
        }
      : {}),
  };
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const LOGIN_PROFILE = [
  '# E2E launch home. The app runs a login shell to read PATH; this file',
  "# replaces the developer's own profile and sets the launch's final PATH.",
  `if [ -n "\${${LOGIN_SHELL_PATH_ENV}:-}" ]; then`,
  `  export PATH="$${LOGIN_SHELL_PATH_ENV}"`,
  'fi',
  '',
].join('\n');

/**
 * True when both paths name one existing directory, by any spelling (case,
 * Unicode form, symlink, firmlink): same device and inode.
 */
export function isSameDirectory(first, second) {
  try {
    const a = statSync(first);
    const b = statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/**
 * Writes the login profiles that set the launch's final PATH. With
 * `keepExisting`, a profile a fixture already wrote is left as it is.
 */
export function writeLoginProfiles(home, { keepExisting = false } = {}) {
  mkdirSync(home, { recursive: true });
  for (const profile of ['.bash_profile', '.zprofile', '.profile']) {
    const file = path.join(home, profile);
    if (keepExisting && existsSync(file)) continue;
    writeFileSync(file, LOGIN_PROFILE, { mode: 0o600 });
  }
}

function keychainRefusalStub(logPath) {
  return [
    '#!/bin/sh',
    '# E2E launch: refuse every Keychain request from the app and its',
    '# children. Defense in depth only: a launch passes no credential.',
    `printf 'refused %s\\n' "\${1:-}" >> ${shellQuote(logPath)}`,
    `exit ${KEYCHAIN_REFUSAL_EXIT_CODE}`,
    '',
  ].join('\n');
}

/**
 * Creates the per-run home before a launch: its config roots, the login
 * profiles and, on macOS, the `security` refusal stub.
 *
 * @param {{ home: string, stubBinDir: string, keychainRefusalLog: string, platform?: NodeJS.Platform }} options
 */
export function prepareIsolatedHome({
  home,
  stubBinDir,
  keychainRefusalLog,
  platform = process.platform,
}) {
  mkdirSync(home, { recursive: true });
  if (platform === 'linux') return;
  if (platform === 'win32') {
    const appData = windowsAppData(home);
    mkdirSync(appData.roaming, { recursive: true });
    mkdirSync(appData.local, { recursive: true });
    return;
  }
  for (const root of Object.values(xdgRoots(home)))
    mkdirSync(root, { recursive: true });
  writeLoginProfiles(home);
  if (platform !== 'darwin') return;
  mkdirSync(stubBinDir, { recursive: true });
  const stub = path.join(stubBinDir, 'security');
  writeFileSync(stub, keychainRefusalStub(keychainRefusalLog));
  chmodSync(stub, 0o755);
}
