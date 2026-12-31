import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const FILTER_NAME = 'canopy-perf-gate';
const TAIL_FILTER_NAME = 'canopy-perf-gate-tail';
export const WORKTREE_GIT_GATE_PATH = '.canopy-performance-gate';
export const WORKTREE_GIT_GATE_TAIL_PATH = '~canopy-performance-checkout-end';

export const CHECKOUT_GIT_CONFIG_KEYS = Object.freeze([
  'checkout.workers',
  'core.fsmonitor',
  'core.untrackedCache',
  'feature.manyFiles',
  'index.version',
]);

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const APP_WORKTREE_ONLY = `case "$PWD" in
  */workspaces/*/worktrees/*|*/workspaces/*/worktrees.noindex/*) ;;
  *) exec cat ;;
esac
id=$(basename "$PWD")`;

const PASS_THROUGH = (kind) => `cat || exit
: > "$gate/${kind}.$id"
`;

function gateScript(gateDir, maxHoldMs) {
  const maxTicks = Math.max(1, Math.ceil(maxHoldMs / 100));
  return `#!/bin/sh
${APP_WORKTREE_ONLY}
gate=${shellQuote(gateDir)}
: > "$gate/entered.$id"
ticks=0
while [ ! -e "$gate/release.$id" ] && [ ! -e "$gate/release.all" ]; do
  if [ "$ticks" -ge ${maxTicks} ]; then
    : > "$gate/expired.$id"
    break
  fi
  sleep 0.1
  ticks=$((ticks + 1))
done
: > "$gate/resumed.$id"
${PASS_THROUGH('passed')}`;
}

function tailScript(gateDir) {
  return `#!/bin/sh
${APP_WORKTREE_ONLY}
gate=${shellQuote(gateDir)}
: > "$gate/written.$id"
${PASS_THROUGH('tail-passed')}`;
}

function git(repoPath, args) {
  return execFileSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function installFilter(repoPath, gateDir, { name, fileName, script }) {
  const scriptPath = path.join(gateDir, fileName);
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  git(repoPath, ['config', `filter.${name}.smudge`, shellQuote(scriptPath)]);
  git(repoPath, ['config', `filter.${name}.clean`, 'cat']);
  warmFilter(scriptPath);
}

function warmFilter(scriptPath) {
  if (process.platform === 'win32') return;
  execFileSync('/bin/sh', ['-c', shellQuote(scriptPath)], {
    cwd: '/',
    input: '',
    stdio: ['pipe', 'ignore', 'pipe'],
  });
}

export function assertGateCheckoutOrder(trackedPaths) {
  const first = trackedPaths[0];
  const last = trackedPaths.at(-1);
  if (
    first !== WORKTREE_GIT_GATE_PATH ||
    last !== WORKTREE_GIT_GATE_TAIL_PATH
  ) {
    throw new Error(
      `The performance Git gate needs ${WORKTREE_GIT_GATE_PATH} first and ${WORKTREE_GIT_GATE_TAIL_PATH} last in checkout order; found ${first} first and ${last} last`,
    );
  }
}

export function installWorktreeGitGate(repoPath, { gateDir, maxHoldMs }) {
  mkdirSync(gateDir, { recursive: true });
  installFilter(repoPath, gateDir, {
    name: FILTER_NAME,
    fileName: 'smudge.sh',
    script: gateScript(gateDir, maxHoldMs),
  });
  installFilter(repoPath, gateDir, {
    name: TAIL_FILTER_NAME,
    fileName: 'smudge-tail.sh',
    script: tailScript(gateDir),
  });
  writeFileSync(
    path.join(repoPath, '.gitattributes'),
    [
      `/${WORKTREE_GIT_GATE_PATH} filter=${FILTER_NAME}`,
      `/${WORKTREE_GIT_GATE_TAIL_PATH} filter=${TAIL_FILTER_NAME}`,
      '',
    ].join('\n'),
    { flag: 'a' },
  );
  writeFileSync(
    path.join(repoPath, WORKTREE_GIT_GATE_PATH),
    'Held by the desktop performance worktree scenario.\n',
    'utf8',
  );
  writeFileSync(
    path.join(repoPath, WORKTREE_GIT_GATE_TAIL_PATH),
    'Written last by a desktop performance worktree checkout.\n',
    'utf8',
  );
  git(repoPath, [
    'add',
    '--',
    '.gitattributes',
    WORKTREE_GIT_GATE_PATH,
    WORKTREE_GIT_GATE_TAIL_PATH,
  ]);
  git(repoPath, [
    '-c',
    'user.name=Canopy Performance',
    '-c',
    'user.email=performance@example.invalid',
    '-c',
    `core.hooksPath=${os.devNull}`,
    'commit',
    '-q',
    '-m',
    'Add performance worktree Git gate',
  ]);
  assertGateCheckoutOrder(
    git(repoPath, ['ls-files', '-z']).split('\0').filter(Boolean),
  );
  const gitCommonDir = path.resolve(
    repoPath,
    git(repoPath, ['rev-parse', '--git-common-dir']).trim(),
  );
  return worktreeGitGate(gateDir, { gitCommonDir });
}

export function readCheckoutGitConfig(repoPath) {
  return Object.fromEntries(
    CHECKOUT_GIT_CONFIG_KEYS.map((key) => {
      try {
        return [key, git(repoPath, ['config', '--get', key]).trim()];
      } catch {
        return [key, null];
      }
    }),
  );
}

export function checkoutWritesTailLast(checkoutConfig) {
  const workers = checkoutConfig?.['checkout.workers'] ?? null;
  return workers === null || Number(workers) === 1;
}

export function selectCheckoutProcesses(psOutput, worktreeId) {
  const rows = psOutput
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, ppid] = line.split(/\s+/, 2);
      return { pid, ppid, line };
    });
  const needles = [
    `/worktrees/${worktreeId}`,
    `/worktrees.noindex/${worktreeId}`,
  ];
  const namesWorktree = (line) => {
    for (const needle of needles)
      for (
        let index = line.indexOf(needle);
        index !== -1;
        index = line.indexOf(needle, index + 1)
      ) {
        const next = line[index + needle.length];
        if (next === undefined || next === ' ' || next === '/') return true;
      }
    return false;
  };
  const selected = new Set(
    rows.filter((row) => namesWorktree(row.line)).map((row) => row.pid),
  );
  for (let grew = selected.size > 0; grew;) {
    grew = false;
    for (const row of rows) {
      if (!selected.has(row.pid) && selected.has(row.ppid)) {
        selected.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter((row) => selected.has(row.pid)).map((row) => row.line);
}

function listProcesses() {
  if (process.platform === 'win32') return null;
  try {
    return execFileSync(
      'ps',
      ['-ww', '-axo', 'pid=,ppid=,stat=,time=,etime=,command='],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
  } catch {
    return null;
  }
}

export function worktreeGitGate(gateDir, { gitCommonDir } = {}) {
  const marker = (kind, id) => path.join(gateDir, `${kind}.${id}`);
  const touch = (file) => writeFileSync(file, '', 'utf8');
  const markerTimeMs = (kind, id) => {
    const file = marker(kind, id);
    return existsSync(file) ? statSync(file).mtimeMs : undefined;
  };
  const elapsedMs = (fromKind, toKind, id) => {
    const from = markerTimeMs(fromKind, id);
    const to = markerTimeMs(toKind, id);
    return from === undefined || to === undefined ? undefined : to - from;
  };
  const describePendingCheckout = (worktreeId) => {
    const psOutput = listProcesses();
    return {
      gitWorktreeRegistered: gitCommonDir
        ? existsSync(path.join(gitCommonDir, 'worktrees', worktreeId))
        : null,
      processes:
        psOutput === null
          ? null
          : selectCheckoutProcesses(psOutput, worktreeId),
    };
  };
  return {
    gateDir,
    describePendingCheckout,
    async waitForEntered(worktreeId, { timeoutMs, intervalMs = 10 }) {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        if (existsSync(marker('entered', worktreeId))) return;
        await delay(intervalMs);
      }
      throw new Error(
        `Worktree ${worktreeId} Git checkout never reached the performance gate within ${timeoutMs}ms; checkout state: ${JSON.stringify(describePendingCheckout(worktreeId))}`,
      );
    },
    release(worktreeId) {
      touch(marker('release', worktreeId));
    },
    releaseAll() {
      touch(path.join(gateDir, 'release.all'));
    },
    enteredAtMs(worktreeId) {
      return markerTimeMs('entered', worktreeId);
    },
    heldMs(worktreeId) {
      return elapsedMs('entered', 'release', worktreeId);
    },
    resumedAfterReleaseMs(worktreeId) {
      return elapsedMs('release', 'resumed', worktreeId);
    },
    resumedAtMs(worktreeId) {
      return markerTimeMs('resumed', worktreeId);
    },
    checkoutWrittenAfterResumeMs(worktreeId) {
      return elapsedMs('resumed', 'written', worktreeId);
    },
    gatePassThroughMs(worktreeId) {
      return elapsedMs('resumed', 'passed', worktreeId);
    },
    tailPassThroughMs(worktreeId) {
      return elapsedMs('written', 'tail-passed', worktreeId);
    },
    holdExpired(worktreeId) {
      return existsSync(marker('expired', worktreeId));
    },
    writtenAtMs(worktreeId) {
      return markerTimeMs('written', worktreeId);
    },
    expiredIds() {
      return readdirSync(gateDir)
        .filter((name) => name.startsWith('expired.'))
        .map((name) => name.slice('expired.'.length))
        .sort();
    },
  };
}
