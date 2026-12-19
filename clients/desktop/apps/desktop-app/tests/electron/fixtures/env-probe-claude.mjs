#!/usr/bin/env node
// Environment probe for the launch-isolation check in app-launch.spec.mjs.
//
// It runs in two places:
// - as the Claude CLI (the spec sets CLAUDE_CODE_EXECUTABLE to this file),
//   so the app's Claude process host, an Electron utility process, starts it
//   for SDK discovery. It then also reads its parent's environment: that is
//   the real utility fork.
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
function parentEnvironment() {
  const ppid = process.ppid;
  try {
    if (process.platform === 'linux') {
      const text = readFileSync(`/proc/${ppid}/environ`, 'latin1');
      const command = readFileSync(`/proc/${ppid}/cmdline`, 'latin1');
      return {
        get: environFromProcBlock(text),
        readable: isEnvironmentBlock(text),
        command,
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
      return { get, command: line };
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
      isUtilityProcess: parent.command.includes('--type=utility'),
    };
  }
}
if (RECORD) appendFileSync(RECORD, `${JSON.stringify(record)}\n`);
process.exit(utility ? 0 : 1);
