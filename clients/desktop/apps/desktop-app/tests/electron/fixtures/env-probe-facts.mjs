// Pure fact builders for the env probe (env-probe-claude.mjs). They take an
// environment as a name lookup and return booleans and variable NAMES only,
// never a value.
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { ENV_PROBE_CANARY_NAMES as NAMES } from './env-probe-names.mjs';

/** True when `value` is a path strictly inside `root`. */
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
    } catch {
      // Not here; keep looking.
    }
  }
  return undefined;
}

/** A `/proc/<pid>/environ` block as a name lookup. */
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

/**
 * True when the block holds at least one `NAME=value` entry with a valid
 * variable name. The process title that Chromium writes over an Electron
 * child's environ block on Linux has none.
 */
export function isEnvironmentBlock(text) {
  return text
    .split('\0')
    .some((entry) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry));
}

/** Where a path variable points: `unset`, `inside` the run root, `outside`. */
export function pathState(root, value) {
  if (typeof value !== 'string' || value.length === 0) return 'unset';
  return insideRoot(root, value) ? 'inside' : 'outside';
}

/** Facts about one environment, read through `get(name)`. */
export function environmentFacts(
  get,
  { root, sessionHome, platform = process.platform, readable = true },
) {
  return {
    // From what the read block IS (isEnvironmentBlock); `process.env` is.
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

/**
 * The rule for the Claude process host's receipt (read from outside):
 * `strong` when its environment block was readable; `linux-limit` only on
 * Linux with an explicitly unreadable block (named limit: Chromium reuses
 * an Electron child's environ block for its process title). Any other case
 * fails closed, macOS included.
 */
export function checkHostReceipt(facts, platform) {
  if (facts.environReadable === true) return 'strong';
  if (facts.environReadable === false && platform === 'linux')
    return 'linux-limit';
  throw new Error(
    `Claude process host: environment not readable on ${platform}; expected a readable block`,
  );
}
