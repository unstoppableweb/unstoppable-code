import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { ENV_PROBE_CANARY_NAMES as NAMES } from './env-probe-names.mjs';

export function insideRoot(root, value) {
  if (typeof value !== 'string' || value.length === 0 || !root) return false;
  const relative = path.relative(path.resolve(root), path.resolve(value));
  return (
    relative.length > 0 &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative)
  );
}

function firstOnPath(command, pathValue) {
  for (const directory of (pathValue ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

export function environFromProcBlock(text) {
  const map = new Map(
    text
      .split('\0')
      .filter((entry) => entry.includes('='))
      .map((entry) => {
        const index = entry.indexOf('=');
        return [entry.slice(0, index), entry.slice(index + 1)];
      }),
  );
  return (name) => map.get(name);
}

export function isEnvironmentBlock(text) {
  return text
    .split('\0')
    .some((entry) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry));
}

export function pathState(root, value) {
  if (typeof value !== 'string' || value.length === 0) return 'unset';
  return insideRoot(root, value) ? 'inside' : 'outside';
}

export function environmentFacts(
  get,
  { root, sessionHome, platform = process.platform, readable = true },
) {
  return {
    environReadable: readable,
    homeState: pathState(root, get('HOME')),
    claudeConfigState: pathState(root, get('CLAUDE_CONFIG_DIR')),
    xdgConfigState: pathState(root, get('XDG_CONFIG_HOME')),
    userProfileState: pathState(root, get('USERPROFILE')),
    appDataState: pathState(root, get('APPDATA')),
    localAppDataState: pathState(root, get('LOCALAPPDATA')),
    homeIsSession: sessionHome !== undefined && get('HOME') === sessionHome,
    securityStubFirst:
      platform === 'darwin'
        ? insideRoot(root, firstOnPath('security', get('PATH')))
        : null,
    inspectedNames: [...NAMES],
    presentNames: NAMES.filter((name) => get(name) !== undefined),
  };
}

export function checkHostReceipt(facts, platform) {
  if (facts.environReadable === true) return 'strong';
  if (facts.environReadable === false && platform === 'linux')
    return 'linux-limit';
  throw new Error(
    `Claude process host: environment not readable on ${platform}; expected a readable block`,
  );
}
