#!/usr/bin/env node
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
const SESSION_HOME = process.env.CANOPY_E2E_ENV_PROBE_SESSION_HOME;
const facts = (get, readable = true) =>
  environmentFacts(get, { root: ROOT, sessionHome: SESSION_HOME, readable });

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
