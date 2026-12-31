import {
  chmodSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const LOGIN_SHELL_PATH_ENV = 'CANOPY_E2E_LOGIN_SHELL_PATH';

export const KEYCHAIN_REFUSAL_EXIT_CODE = 44;

const POSIX_NAMES = new Set([
  'PATH',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'TERM',
  'SHELL',
]);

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
  'XAUTHORITY',
]);

const LINUX_SESSION_CREDENTIAL_SHAPED = new Set(['XAUTHORITY']);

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

export function isCredentialShapedName(name) {
  return CREDENTIAL_NAME.test(name) || CREDENTIAL_PREFIX.test(name);
}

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

export function allowlistedInheritedEnvironment(
  inherited,
  platform = process.platform,
) {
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

export function isSameDirectory(first, second) {
  try {
    const a = statSync(first);
    const b = statSync(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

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
