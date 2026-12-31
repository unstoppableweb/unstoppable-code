#!/usr/bin/env node
// Environment probe for the launch-isolation check in app-launch.spec.mjs.
//
// It runs in two places:
// - as the Claude CLI (the spec sets CLAUDE_CODE_EXECUTABLE to this file),
//   so the daemon starts it for SDK discovery. It also checks its parent
//   against the daemon descriptor and reads the parent's environment.
// - as an Electron utility process the spec forks from main with no `env`
//   option, as the app's execution host does.
//
// It records booleans and variable NAMES only, never a value, as one JSON
// line in `env-probe.ndjson` in the launch's run root (CANOPY_DATA_DIR). It
// inspects the fixed canary list and reports the names it inspected. As the
// CLI it then exits without serving the SDK, so discovery fails closed.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  environFromProcBlock,
  environmentFacts,
  isEnvironmentBlock,
} from './env-probe-facts.mjs';

const ROOT = process.env.CANOPY_DATA_DIR;
const RECORD = ROOT ? path.join(ROOT, 'env-probe.ndjson') : undefined;
// Linux keeps the harness session's HOME; the spec passes it to compare.
const SESSION_HOME = process.env.CANOPY_E2E_ENV_PROBE_SESSION_HOME;
const facts = (get, readable = true) =>
  environmentFacts(get, { root: ROOT, sessionHome: SESSION_HOME, readable });

/**
 * The parent's environment as a name lookup, or null where it cannot be
 * read. Values stay in this process; only facts leave it.
 */
// Still record the probe when the daemon descriptor is missing or unreadable.
function coreDaemonPid() {
  try {
    return JSON.parse(
      readFileSync(path.join(ROOT, 'runtime', 'core.json'), 'utf8'),
    ).pid;
  } catch {
    return undefined;
  }
}

function parentEnvironment() {
  const ppid = process.ppid;
  try {
    if (process.platform === 'linux') {
      const text = readFileSync(`/proc/${ppid}/environ`, 'latin1');
      return {
        get: environFromProcBlock(text),
        readable: isEnvironmentBlock(text),
      };
    }
    if (process.platform === 'darwin') {
      // `ps -E` appends the environment to the command line. A value with a
      // space reads short, which can only make a check fail, never pass.
      const line = execFileSync(
        'ps',
        ['-E', '-ww', '-o', 'command=', '-p', String(ppid)],
        { encoding: 'utf8' },
      );
      const get = (name) => {
        const match = new RegExp(`(?:^|\\s)${name}=(\\S*)`).exec(line);
        return match ? match[1] : undefined;
      };
      return { get };
    }
  } catch {
    return null;
  }
  return null;
}

const utility = process.parentPort !== undefined;
const record = {
  role: utility ? 'utility-fork' : 'claude-child',
  self: facts((name) => process.env[name]),
  parent: null,
};
if (!utility) {
  const parent = parentEnvironment();
  if (parent) {
    record.parent = {
      ...facts(parent.get, parent.readable),
      isCoreDaemon: coreDaemonPid() === process.ppid,
    };
  }
}
if (RECORD) appendFileSync(RECORD, `${JSON.stringify(record)}\n`);
process.exit(utility ? 0 : 1);
