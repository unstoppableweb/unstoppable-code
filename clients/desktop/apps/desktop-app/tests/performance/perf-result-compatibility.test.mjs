import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatRepeatedComparisonLines } from './compare.mjs';
import {
  comparePerformanceResults,
  compareRepeatedPerformanceResults,
} from './comparison.mjs';
import {
  buildSummary,
  partitionPosixProcessTree,
  readPosixProcessTree,
} from './monitor.mjs';
import {
  parseRendererGoneMessage,
  retainCrashDumps,
} from './renderer-crash-evidence.mjs';
import { DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION } from './profiles.mjs';
import { finalizeResult } from './results.mjs';
import { assessSmokeRun } from './smoke-acceptance.mjs';
import { judgeWorkRatchet } from './work-ratchet.mjs';
import { RENDERER_GONE_MARKER } from '../electron/renderer-gone-marker.mjs';
import {
  assessBundleIdentity,
  bundleIdentityRecord,
  clearBundleIdentity,
  readCheckoutIdentity,
  writeBundleIdentity,
} from '../../../../scripts/lib/bundle-identity.mjs';

// Owned fixture cleanup.
const roots = new WeakMap();
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};
const requireOwned = (condition, detail) =>
  assert.ok(condition, `Owned test root: ${detail}`);

function createOwnedTestRoot(prefix = 'canopy-184-') {
  requireOwned(/^[a-zA-Z0-9_-]+-$/.test(prefix), 'invalid fixture prefix');
  const canonicalParent = realpathSync(path.resolve(tmpdir()));
  const created = mkdtempSync(path.join(canonicalParent, prefix));
  const initial = lstatSync(created);
  requireOwned(
    initial.isDirectory() && !initial.isSymbolicLink(),
    'fixture is not a directory',
  );
  const registration = Object.freeze({ dev: initial.dev, ino: initial.ino });
  const canonical = realpathSync(created);
  requireOwned(
    canonical === path.join(canonicalParent, path.basename(created)),
    'fixture is not a canonical direct child',
  );
  const checkIdentity = (stat) => {
    requireOwned(
      stat.isDirectory() && !stat.isSymbolicLink(),
      'fixture is not a directory',
    );
    requireOwned(stat.dev === registration.dev, 'device identity changed');
    requireOwned(stat.ino === registration.ino, 'inode identity changed');
  };
  checkIdentity(lstatSync(canonical));
  checkIdentity(lstatSync(created));
  const owner = Object.freeze({ path: created });
  roots.set(owner, Object.freeze({ canonical, ...registration }));
  return owner;
}

// These checks are not atomic with removal. Concurrent replacement remains untested.
function removeOwnedTestRoot(owner, target = owner?.path, ports = {}) {
  const receipt = roots.get(owner);
  requireOwned(receipt, 'unregistered owner');
  const inspect = ports.lstat ?? lstatSync;
  const resolve = ports.realpath ?? realpathSync;
  const entries = ports.readdir ?? readdirSync;
  const remove = ports.remove ?? rmSync;
  requireOwned(typeof target === 'string', 'missing removal path');
  const lexical = path.resolve(target);
  requireOwned(inside(owner.path, lexical), 'lexical escape');
  requireOwned(
    lexical === owner.path,
    'only the created fixture root may be removed',
  );
  const checkRoot = () => {
    const current = inspect(owner.path);
    requireOwned(
      current.isDirectory() && !current.isSymbolicLink(),
      'root is not a regular directory',
    );
    requireOwned(current.dev === receipt.dev, 'device identity changed');
    requireOwned(current.ino === receipt.ino, 'inode identity changed');
    requireOwned(
      resolve(owner.path) === receipt.canonical,
      'canonical root changed',
    );
  };
  checkRoot();
  requireOwned(inside(receipt.canonical, resolve(lexical)), 'canonical escape');
  const visit = (directory) => {
    for (const entry of entries(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      requireOwned(inside(owner.path, child), 'descendant lexical escape');
      const stat = inspect(child);
      const resolved = resolve(child);
      requireOwned(
        inside(receipt.canonical, resolved),
        'descendant symlink escape',
      );
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(child);
    }
  };
  visit(lexical);
  checkRoot();
  remove(lexical, { recursive: true, force: true });
  if (remove === rmSync) roots.delete(owner);
}
// End owned fixture cleanup.

// Isolated fixture Git environment.
// This synchronous interval also covers the imported identity helper's Git calls.
function withIsolatedGitEnvironment(policy, run, environment = process.env) {
  const isGitEntry = (key) => /^GIT_/i.test(key);
  const previous = Object.fromEntries(
    Object.keys(environment)
      .filter(isGitEntry)
      .map((key) => [key, environment[key]]),
  );
  const clear = () => {
    for (const key of Object.keys(environment)) {
      if (isGitEntry(key)) delete environment[key];
    }
  };
  try {
    clear();
    Object.assign(environment, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.excludesFile',
      GIT_CONFIG_VALUE_0: policy.excludesFile,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_SYSTEM: policy.configFile,
      GIT_CONFIG_GLOBAL: policy.configFile,
      GIT_TEMPLATE_DIR: policy.templateDirectory,
      GIT_TERMINAL_PROMPT: '0',
    });
    return run();
  } finally {
    clear();
    Object.assign(environment, previous);
  }
}
// End isolated fixture Git environment.

// CAN-5642: matched comparisons pair a baseline result from an older build
// with a candidate from a newer one, so every reader must treat the added
// crash and bundle identity fields as invisible.
const fixturePath = fileURLToPath(
  new URL(
    '../../../../scripts/fixtures/perf-result-schema2.json',
    import.meta.url,
  ),
);
const readOld = () => JSON.parse(readFileSync(fixturePath, 'utf8'));

function withAddedFields(result) {
  const next = structuredClone(result);
  next.source.bundleIdentity = {
    outDir: '/checkout/out-e2e',
    ...assessBundleIdentity({
      stamp: { version: 1, commit: 'a'.repeat(40), dirty: false },
      checkout: { commit: 'b'.repeat(40), dirty: false },
    }),
  };
  next.scenarios[0].rendererProcessGone = [
    {
      reason: 'crashed',
      exitCode: 5,
      url: 'file:///checkout/out-e2e/renderer/index.html',
      observedAt: '2026-11-07T13:48:40.000Z',
    },
  ];
  next.scenarios[0].crashDumps = {
    retained: true,
    directory: '/artifacts/w5-diagnostics/w5-store-reload/crash-dumps',
    files: ['crash.dmp'],
    bytes: 1024,
    skippedFiles: 0,
  };
  return next;
}

/** A one-sample, non-repeated result built from the fixture's first sample. */
function singleRun(result) {
  const single = structuredClone(result);
  delete single.repeat;
  single.scenarios = single.scenarios
    .filter((scenario) => scenario.sample === 0)
    .map((scenario) => {
      const next = { ...scenario, status: 'ok' };
      delete next.sample;
      return next;
    });
  return finalizeResult(single);
}

test('result readers give identical answers for files with and without the added fields', () => {
  const oldResult = readOld();
  const newResult = withAddedFields(oldResult);

  assert.deepEqual(
    finalizeResult(structuredClone(newResult)).metrics,
    finalizeResult(structuredClone(oldResult)).metrics,
  );

  const baseline = compareRepeatedPerformanceResults(oldResult, oldResult);
  assert.equal(baseline.compatible, true);
  for (const [left, right] of [
    [oldResult, newResult],
    [newResult, oldResult],
    [newResult, newResult],
  ]) {
    const comparison = compareRepeatedPerformanceResults(left, right);
    assert.deepEqual(comparison, baseline);
    assert.deepEqual(
      formatRepeatedComparisonLines(comparison, { profile: left.profile }),
      formatRepeatedComparisonLines(baseline, { profile: left.profile }),
    );
  }

  const singleOld = singleRun(oldResult);
  const singleNew = singleRun(newResult);
  assert.deepEqual(
    comparePerformanceResults(singleOld, singleNew),
    comparePerformanceResults(singleOld, singleOld),
  );

  assert.deepEqual(assessSmokeRun(newResult), assessSmokeRun(oldResult));
  assert.deepEqual(judgeWorkRatchet(newResult), judgeWorkRatchet(oldResult));
});

function delegationRepairResult(side, timings) {
  const result = readOld();
  const name = 'delegation-heavy-history';
  result.benchmarkKind = 'release-like';
  result.environment = {
    ...result.environment,
    platform: 'linux',
    windowVisible: false,
  };
  result.requestedScenarios = [name];
  result.repeat.interleaved = { runId: 'test-pair', side };
  const metric = 'renderer.frame_delay.max_ms';
  for (const [index, row] of result.scenarios.entries()) {
    const [repairCompletedMs, repairPassMs] = timings[index];
    row.name = name;
    row.status = 'unresponsive';
    row.cleanupConfirmed = true;
    row.counters.workloadVersion = DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION;
    row.timings = {
      delegation_history: {
        repair_completed_ms: repairCompletedMs,
        repair_pass_ms: repairPassMs,
      },
    };
    row.monitoring.summary.ipcSamplesMissing = false;
    row.responsiveness = {
      passed: false,
      violations: [{ metric, unit: 'ms', value: 140, budgetMs: 100 }],
    };
  }
  return finalizeResult(result);
}

test('a completed unresponsive delegation pair keeps its repair timings', () => {
  const baseline = delegationRepairResult('baseline', [
    [80, 60],
    [120, 90],
  ]);
  const candidate = delegationRepairResult('candidate', [
    [40, 20],
    [60, 50],
  ]);
  const comparison = compareRepeatedPerformanceResults(baseline, candidate);
  assert.equal(comparison.passed, true);
  assert.equal(comparison.nonOkSamples.baseline[0].status, 'unresponsive');
  const { metrics } = comparison.scenarios[0];
  const completed = metrics.find(({ key }) =>
    key.endsWith('.repair_completed_ms'),
  );
  const pass = metrics.find(({ key }) => key.endsWith('.repair_pass_ms'));
  assert.deepEqual(
    [completed.baseline, completed.candidate],
    [
      { count: 2, p50: 100, p75: 110, p95: 118, max: 120 },
      { count: 2, p50: 50, p75: 55, p95: 59, max: 60 },
    ],
  );
  assert.deepEqual(
    [pass.baseline, pass.candidate],
    [
      { count: 2, p50: 75, p75: 82.5, p95: 88.5, max: 90 },
      { count: 2, p50: 35, p75: 42.5, p95: 48.5, max: 50 },
    ],
  );
});

test('a bundle identity mismatch is reported, never thrown', () => {
  const checkout = { commit: 'b'.repeat(40), dirty: false };
  assert.deepEqual(
    assessBundleIdentity({
      stamp: { version: 1, commit: 'a'.repeat(40), dirty: false },
      checkout,
    }),
    {
      status: 'mismatch',
      reasons: ['commit'],
      stamp: { version: 1, commit: 'a'.repeat(40), dirty: false },
      checkout,
    },
  );
  assert.equal(
    assessBundleIdentity({ stamp: { commit: checkout.commit }, checkout })
      .status,
    'verified',
  );
  assert.deepEqual(assessBundleIdentity({ stamp: null, checkout }).reasons, [
    'no-stamp',
  ]);
});

test('a stamp from a build whose inputs or checkout moved never verifies', (t) => {
  const ownedRoot = createOwnedTestRoot('perf-bundle-identity-');
  const fixtureRoot = ownedRoot.path;
  t.after(() => removeOwnedTestRoot(ownedRoot, fixtureRoot));
  const root = path.join(fixtureRoot, 'repo');
  mkdirSync(root);
  const gitPolicy = {
    configFile: path.join(fixtureRoot, 'empty.gitconfig'),
    excludesFile: path.join(fixtureRoot, 'empty.gitignore'),
    templateDirectory: path.join(fixtureRoot, 'empty-template'),
  };
  writeFileSync(gitPolicy.configFile, '');
  writeFileSync(gitPolicy.excludesFile, '');
  mkdirSync(gitPolicy.templateDirectory);
  return withIsolatedGitEnvironment(gitPolicy, () => {
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-C',
          root,
          '-c',
          'user.name=perf',
          '-c',
          'user.email=perf@example.com',
          ...args,
        ],
        { stdio: 'ignore' },
      );
    git('init', '-q');
    writeFileSync(path.join(root, '.gitignore'), 'out-e2e/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'one');
    const outDir = path.join(root, 'out-e2e');
    mkdirSync(outDir);
    const startedFrom = readCheckoutIdentity(root);

    writeBundleIdentity(outDir, root, { startedFrom });
    assert.equal(bundleIdentityRecord(root, outDir).status, 'verified');

    // A build clears the stamp first; one that then fails leaves none behind.
    clearBundleIdentity(outDir);
    assert.deepEqual(bundleIdentityRecord(root, outDir).reasons, ['no-stamp']);

    writeBundleIdentity(outDir, root, { startedFrom, inputsChanged: true });
    assert.deepEqual(bundleIdentityRecord(root, outDir).reasons, [
      'changed-during-build',
    ]);

    git('commit', '-q', '--allow-empty', '-m', 'two');
    writeBundleIdentity(outDir, root, { startedFrom });
    const moved = bundleIdentityRecord(root, outDir);
    assert.equal(moved.status, 'unverified');
    assert.deepEqual(moved.reasons, ['changed-during-build']);
  });
});

test('crash evidence parses the relay and copies only bounded dumps into the artifact directory', (t) => {
  assert.deepEqual(
    parseRendererGoneMessage(
      `${RENDERER_GONE_MARKER} ${JSON.stringify({ url: 'app://x', reason: 'oom', exitCode: -1 })}`,
    ),
    { reason: 'oom', exitCode: -1, url: 'app://x' },
  );
  assert.equal(parseRendererGoneMessage('[renderer:error] unrelated'), null);

  const ownedRoot = createOwnedTestRoot('perf-crash-dumps-');
  const fixtureRoot = ownedRoot.path;
  const root = fixtureRoot;
  t.after(() => removeOwnedTestRoot(ownedRoot, fixtureRoot));
  const source = path.join(root, 'Crashpad');
  mkdirSync(path.join(source, 'completed'), { recursive: true });
  for (const [name, bytes] of [
    ['a.dmp', 40],
    ['b.dmp', 40],
    ['c.dmp', 40],
  ])
    writeFileSync(path.join(source, 'completed', name), Buffer.alloc(bytes));
  writeFileSync(path.join(source, 'settings.dat'), 'not a dump');
  const destination = path.join(root, 'artifacts', 'crash-dumps');

  const retained = retainCrashDumps({
    source,
    destination,
    maxFiles: 5,
    maxBytes: 100,
  });
  assert.equal(retained.retained, true);
  assert.equal(retained.bytes, 80);
  assert.equal(retained.skippedFiles, 1);
  assert.deepEqual(readdirSync(destination).sort(), [...retained.files].sort());
  assert.equal(
    retainCrashDumps({ source, destination: null }).reason,
    'no-artifact-directory',
  );
});

// Runner exit handling in the interleaved driver (CAN-9584): a runner killed
// at its exit timeout after writing its result keeps its sample with a note,
// every other failure still stops the comparison, and the runner's own exit
// watchdog ends its children by PID.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readLaunchArtifact } from './compare.mjs';
import { fakeRunnerPath } from './fake-runner.mjs';
import { resetOwnedMockServer } from './mock-server.mjs';
import { pathToFileURL } from 'node:url';

const compareScript = fileURLToPath(new URL('./compare.mjs', import.meta.url));
const posixOnly = {
  skip: process.platform === 'win32' && 'needs a POSIX process listing',
};

function ownedRunnerRoot(t) {
  const ownedRoot = createOwnedTestRoot('perf-runner-exit-');
  t.after(() => removeOwnedTestRoot(ownedRoot, ownedRoot.path));
  return ownedRoot.path;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function waitForExit(pid, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) if (!processAlive(pid)) return true;
  return !processAlive(pid);
}

function launchFakeRunner(output, mode, timeout = 4000) {
  return () =>
    spawnSync(process.execPath, [fakeRunnerPath, '--output', output], {
      env: { ...process.env, FAKE_RUNNER_MODE: mode, FAKE_RUNNER_TARGET: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
    });
}

test('a runner killed at its exit timeout after writing its result keeps its sample with a note', (t) => {
  const output = path.join(ownedRunnerRoot(t), 'sample.json');
  const artifact = readLaunchArtifact(
    output,
    launchFakeRunner(output, 'linger'),
    'The fake run',
  );
  assert.equal(artifact.scenarios[0].status, 'ok');
  assert.equal(artifact.runnerExit?.killed, true);
  assert.match(
    artifact.runnerExit.note,
    /^runner did not exit within \d+ s of launch; killed by SIGKILL after it wrote its result; /,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(output, 'utf8')).runnerExit,
    artifact.runnerExit,
    'the note is kept in the sample file',
  );
});

test('a timed-out runner that wrote no result still stops the comparison', (t) => {
  const output = path.join(ownedRunnerRoot(t), 'sample.json');
  assert.throws(
    () =>
      readLaunchArtifact(
        output,
        launchFakeRunner(output, 'silent', 1500),
        'The fake run',
      ),
    /Could not start a sample run: .*ETIMEDOUT/,
  );
});

test('a spawn error other than the timeout still stops the comparison', (t) => {
  const root = ownedRunnerRoot(t);
  const output = path.join(root, 'sample.json');
  assert.throws(
    () =>
      readLaunchArtifact(
        output,
        () => {
          writeFileSync(output, '{"scenarios":[]}');
          return spawnSync(path.join(root, 'no-such-binary'), []);
        },
        'The fake run',
      ),
    /Could not start a sample run: .*ENOENT/,
  );
});

test(
  'a runner stopped by a signal still stops the comparison, even with a result',
  posixOnly,
  (t) => {
    const output = path.join(ownedRunnerRoot(t), 'sample.json');
    assert.throws(
      () =>
        readLaunchArtifact(
          output,
          launchFakeRunner(output, 'self-signal'),
          'The fake run',
        ),
      /The fake run was stopped by SIGTERM/,
    );
    assert.ok(
      existsSync(output),
      'it wrote a result; the signal still stops it',
    );
  },
);

test('the runner exits promptly when the mock server stops on SIGTERM', () => {
  // A leftover timer keeps Node alive even after the shutdown promise settles.
  const runner = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { resetOwnedMockServer } from './mock-server.mjs';

    const child = new EventEmitter();
    child.exitCode = child.signalCode = null;
    child.kill = (signal) => {
      assert.equal(signal, 'SIGTERM');
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('exit', 0);
      });
    };
    await assert.rejects(resetOwnedMockServer(child, () => {
      throw new Error('reset failed');
    }), /reset failed/);
    assert.equal(child.exitCode, 0);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', runner], {
    cwd: import.meta.dirname,
    timeout: 4_000,
  });
});

test('a hung mock server gets six seconds before SIGKILL', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  const child = new EventEmitter();
  child.exitCode = child.signalCode = null;
  child.kill = (signal) => signals.push(signal);
  const stopped = assert.rejects(
    resetOwnedMockServer(child, () => {
      throw new Error('reset failed');
    }),
    /reset failed/,
  );
  t.mock.timers.tick(5_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(signals, ['SIGTERM']);
  t.mock.timers.tick(1);
  await stopped;
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test(
  'the runner exit watchdog ends a child that ignores SIGTERM and exits nonzero',
  posixOnly,
  (t) => {
    const output = path.join(ownedRunnerRoot(t), 'sample.json');
    const run = spawnSync(
      process.execPath,
      [fakeRunnerPath, '--output', output],
      {
        env: {
          ...process.env,
          FAKE_RUNNER_MODE: 'watchdog-child',
          FAKE_RUNNER_TARGET: '',
        },
        encoding: 'utf8',
        timeout: 20_000,
        killSignal: 'SIGKILL',
      },
    );
    const childPid = Number(/FAKE_CHILD_PID=(\d+)/.exec(run.stdout)?.[1]);
    t.after(() => {
      if (childPid && processAlive(childPid)) process.kill(childPid, 'SIGKILL');
    });
    assert.equal(run.error, undefined, `runner hung: ${run.error?.message}`);
    assert.notEqual(run.status, 0, 'a forced exit is nonzero');
    assert.ok(waitForExit(childPid), `child ${childPid} survived the watchdog`);
    assert.match(run.stderr, /active resources: .*ProcessWrap/);
    assert.match(
      run.stderr,
      new RegExp(`child processes still alive: .*\\b${childPid}\\b`),
    );
  },
);

test(
  'a wedged runner killed at its exit timeout records the child that survived it',
  posixOnly,
  (t) => {
    const output = path.join(ownedRunnerRoot(t), 'sample.json');
    let childPid;
    t.after(() => {
      if (childPid && processAlive(childPid)) process.kill(childPid, 'SIGKILL');
    });
    const artifact = readLaunchArtifact(
      output,
      () => {
        const child = launchFakeRunner(output, 'wedged-child', 6000)();
        childPid = Number(/FAKE_CHILD_PID=(\d+)/.exec(child.stdout)?.[1]);
        return child;
      },
      'The fake run',
    );
    assert.ok(processAlive(childPid), 'fixture: the child outlived the kill');
    assert.deepEqual(
      artifact.runnerExit?.survivingDescendants?.map((entry) => entry.pid),
      [childPid],
    );
    assert.match(
      artifact.runnerExit.note,
      new RegExp(
        `child processes still alive after the kill: 1 \\(pid ${childPid}\\)`,
      ),
    );
  },
);

test(
  'the interleaved driver keeps a killed sample, goes on, and prints the killed count per side',
  posixOnly,
  (t) => {
    const root = ownedRunnerRoot(t);
    mkdirSync(path.join(root, 'out-e2e', 'main'), { recursive: true });
    writeFileSync(path.join(root, 'out-e2e', 'main', 'index.js'), '');
    const outputDir = path.join(root, 'pair');
    const spawnLog = path.join(root, 'spawns.ndjson');
    writeFileSync(spawnLog, '');
    // Swaps run.mjs for the fake runner inside the driver, logs each spawn's
    // options, and shortens a configured timeout so the case takes seconds.
    const preload = path.join(root, 'swap-runner.mjs');
    writeFileSync(
      preload,
      `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const realSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (command, args, options = {}) => {
  const runIndex = args.findIndex((arg) => arg.endsWith('run.mjs'));
  if (runIndex < 0) return realSpawnSync(command, args, options);
  appendFileSync(process.env.FAKE_SPAWN_LOG, JSON.stringify({
    timeout: options.timeout ?? null,
    killSignal: options.killSignal ?? null,
    keys: Object.keys(options),
  }) + '\\n');
  return realSpawnSync(command, [process.env.FAKE_RUNNER_PATH, ...args.slice(runIndex + 1)], {
    ...options,
    ...(options.timeout ? { timeout: Number(process.env.FAKE_RUNNER_TIMEOUT_MS) } : {}),
  });
};
syncBuiltinESMExports();
`,
    );
    const run = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preload).href,
        compareScript,
        '--interleaved',
        '--baseline-root',
        root,
        '--candidate-root',
        root,
        '--scenarios',
        'managed-delegation-concurrency',
        '--repeat',
        '2',
        '--warmup',
        '0',
        '--output-dir',
        outputDir,
      ],
      {
        env: {
          ...process.env,
          CANOPY_E2E_OUT_DIR: 'out-e2e',
          FAKE_RUNNER_PATH: fakeRunnerPath,
          FAKE_SPAWN_LOG: spawnLog,
          FAKE_RUNNER_MODE: 'linger',
          FAKE_RUNNER_TARGET: 'baseline sample 1/',
          FAKE_RUNNER_TIMEOUT_MS: '4000',
        },
        encoding: 'utf8',
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    const log = `${run.stdout}\n${run.stderr}`;
    assert.equal(
      run.error,
      undefined,
      `the driver hung: ${run.error?.message}\n${log}`,
    );
    const spawns = readFileSync(spawnLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(
      spawns.length,
      4,
      `the driver went on past the killed sample\n${log}`,
    );
    for (const spawn of spawns) {
      assert.equal(spawn.timeout, 15 * 60_000);
      assert.equal(spawn.killSignal, 'SIGKILL');
      for (const key of ['cwd', 'env', 'stdio', 'shell'])
        assert.ok(spawn.keys.includes(key), `existing option ${key} kept`);
    }
    const killed = readdirSync(path.join(outputDir, 'samples')).filter(
      (name) =>
        JSON.parse(readFileSync(path.join(outputDir, 'samples', name), 'utf8'))
          .runnerExit?.killed,
    );
    assert.deepEqual(killed, [
      'baseline-s01-managed-delegation-concurrency.json',
    ]);
    assert.match(
      log,
      /Runners killed at the 900 s exit timeout: baseline 1, candidate 0/,
    );
  },
);

function mockPosixPs(commRows, argsRows, { failArgs = false } = {}) {
  const commStdout = commRows
    .map(
      ({ pid, ppid, rssKb, cpuPercent, command }) =>
        `${pid} ${ppid} ${rssKb} ${cpuPercent.toFixed(1)} ${command}`,
    )
    .join('\n');
  const argsStdout = (argsRows ?? [])
    .map(({ pid, args }) => `${pid} ${args}`)
    .join('\n');
  const calls = [];
  const execFile = async (file, args) => {
    calls.push([file, args]);
    if (args.includes('pid=,command=')) {
      if (failArgs) throw new Error('ps command= failed');
      return { stdout: argsStdout };
    }
    return { stdout: commStdout };
  };
  return { execFile, calls };
}

function minimalRawMonitor(nativeTreeSamples) {
  return {
    ipcSamples: [],
    resourceSamples: [],
    nativeTreeSamples,
    renderer: {
      intervalDelaysMs: [],
      frameGapsMs: [],
      keyEventHandlerMs: [],
      keyToNextFrameMs: [],
      keyToPaintConfirmationMs: [],
      longTasks: [],
      jsHeapUsedBytes: [],
    },
  };
}

test('single-process POSIX tree has empty other and shell equal to totals', async () => {
  const { execFile } = mockPosixPs(
    [
      {
        pid: 100,
        ppid: 1,
        rssKb: 102_400,
        cpuPercent: 5.0,
        command: '/Applications/Canopy.app/Contents/MacOS/Canopy',
      },
      {
        pid: 101,
        ppid: 100,
        rssKb: 153_600,
        cpuPercent: 12.5,
        command:
          '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (Renderer).app/Contents/MacOS/Canopy Helper (Renderer)',
      },
      {
        pid: 102,
        ppid: 100,
        rssKb: 51_200,
        cpuPercent: 3.0,
        command:
          '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (GPU).app/Contents/MacOS/Canopy Helper (GPU)',
      },
      {
        pid: 103,
        ppid: 100,
        rssKb: 20_480,
        cpuPercent: 1.5,
        command:
          '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper.app/Contents/MacOS/Canopy Helper',
      },
      {
        pid: 104,
        ppid: 100,
        rssKb: 10_240,
        cpuPercent: 0.5,
        command: '/usr/bin/git',
      },
      {
        pid: 105,
        ppid: 104,
        rssKb: 4_096,
        cpuPercent: 0.2,
        command: '/usr/bin/ssh',
      },
      // Detached core-daemon outside the Electron tree must stay out of both buckets.
      {
        pid: 900,
        ppid: 1,
        rssKb: 81_920,
        cpuPercent: 4.0,
        command: '/opt/canopy/dist/core-daemon/canopy-core-daemon',
      },
    ],
    [
      { pid: 100, args: '/Applications/Canopy.app/Contents/MacOS/Canopy' },
      {
        pid: 101,
        args: '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (Renderer).app/Contents/MacOS/Canopy Helper (Renderer) --type=renderer',
      },
      {
        pid: 102,
        args: '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (GPU).app/Contents/MacOS/Canopy Helper (GPU) --type=gpu-process',
      },
      {
        pid: 103,
        args: '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper.app/Contents/MacOS/Canopy Helper --type=utility --utility-sub-type=node.mojom.NodeService',
      },
      { pid: 104, args: '/usr/bin/git status --porcelain' },
      { pid: 105, args: '/usr/bin/ssh git@github.com' },
      {
        pid: 900,
        args: '/opt/canopy/dist/core-daemon/canopy-core-daemon --detached',
      },
    ],
  );

  const processes = await readPosixProcessTree(100, {
    platform: 'darwin',
    execFile,
    env: {},
  });
  assert.deepEqual(
    processes.map((row) => row.pid),
    [100, 101, 102, 103, 104, 105],
  );
  // args are used for classification only and never attached to process rows.
  for (const row of processes) assert.equal('args' in row, false);

  const sample = partitionPosixProcessTree(processes, 100);
  assert.equal(sample.other.processCount, 0);
  assert.equal(sample.shell.processCount, 6);
  assert.equal(sample.shell.rssKb, 342_016);

  const summary = buildSummary(minimalRawMonitor([{ atMs: 100, ...sample }]));
  assert.deepEqual(
    summary.shell.workingSetMb,
    summary.supervisedTreeWorkingSetMb,
  );
  assert.deepEqual(summary.shell.cpuPercent, summary.supervisedTreeCpuPercent);
  assert.deepEqual(
    summary.shell.processCount,
    summary.supervisedTreeProcessCount,
  );
  assert.equal(summary.shell.processes.length, 6);
});

test('unrelated children land in other, exiting rows ignored, daemons and git stay in shell', async () => {
  const electron = '/opt/canopy/canopy';
  const row = (pid, ppid, command) => ({
    pid,
    ppid,
    rssKb: 1_024,
    cpuPercent: 1.0,
    command,
  });

  // Unrelated children land in `other`, exiting rows are ignored.
  const noHost = partitionPosixProcessTree(
    [
      row(100, 1, electron),
      row(101, 100, 'claude'),
      row(102, 100, 'osascript'),
      row(103, 100, '(git)'),
      row(104, 100, 'sh <defunct>'),
      row(105, 100, 'git'),
    ],
    100,
  );
  assert.deepEqual(noHost.other.processes.map((p) => p.pid).sort(), [101, 102]);
  assert.deepEqual(noHost.shell.processes.map((p) => p.pid).sort(), [100, 105]);
  assert.equal(noHost.processes.length, 6);

  // In-tree core daemons (all real executable names) and their descendants
  // stay in shell; a bare module-like name is not special.
  const daemons = partitionPosixProcessTree(
    [
      row(100, 1, electron),
      row(110, 100, '/opt/canopy/dist/core-daemon/canopyd'),
      row(111, 110, 'node'),
      row(112, 100, '/opt/canopy/dist/core-daemon/unstoppable-coded'),
      row(113, 100, 'worker-supervisor'),
      row(114, 100, '/opt/canopy/dist/core-daemon/canopy-core-daemon'),
    ],
    100,
  );
  assert.deepEqual(
    daemons.shell.processes.map((p) => p.pid).sort(),
    [100, 110, 111, 112, 114],
  );
  assert.deepEqual(
    daemons.other.processes.map((p) => p.pid),
    [113],
  );

  // Worktree paths containing legacy host names do not affect classification;
  // only Chromium children and the Electron root are classified as shell.
  const worktree = '/home/dev/worktrees/adr-6-b2-compat-host';
  const pathy = partitionPosixProcessTree(
    [
      {
        ...row(100, 1, 'electron'),
        args: `${worktree}/node_modules/electron/dist/electron ${worktree}/apps/desktop-app`,
      },
      {
        ...row(101, 100, 'electron'),
        args: `${worktree}/node_modules/electron/dist/electron --type=renderer --user-data-dir=${worktree}/.data`,
      },
      {
        ...row(102, 100, 'electron'),
        args: `${worktree}/node_modules/electron/dist/electron --type=gpu-process --user-data-dir=${worktree}/.data`,
      },
      {
        ...row(103, 100, 'node'),
        args: `/usr/bin/node ${worktree}/scripts/watch.mjs`,
      },
      {
        ...row(104, 100, 'node'),
        args: `/usr/bin/node ${worktree}/out/compat-host.mjs`,
      },
    ],
    100,
  );
  assert.deepEqual(
    pathy.shell.processes.map((p) => p.pid),
    [100, 101, 102],
  );
  assert.deepEqual(
    pathy.other.processes.map((p) => p.pid),
    [103, 104],
  );

  // An Electron utilityProcess (`--type=utility`) is always shell regardless
  // of its script argument; unidentified node children land in other.
  const launchers = partitionPosixProcessTree(
    [
      { ...row(100, 1, 'electron'), args: '/usr/bin/electron .' },
      {
        ...row(101, 100, 'sh'),
        args: `/bin/sh -c git -C ${worktree} status`,
      },
      {
        ...row(102, 100, 'node'),
        args: `/usr/bin/node /repo/tools/lsp.js --root ${worktree}`,
      },
      {
        ...row(103, 100, 'node'),
        args: '/usr/bin/node /repo/tools/canopy-b2c-sync.mjs',
      },
      {
        ...row(104, 100, 'electron'),
        args: `/usr/bin/electron --type=utility ${worktree}/out/compat-host.mjs`,
      },
      {
        ...row(105, 100, 'node'),
        args: '/usr/bin/node --max-old-space-size=4096 /app/out/compat-host.mjs',
      },
    ],
    100,
  );
  assert.deepEqual(
    launchers.other.processes.map((p) => p.pid),
    [101, 102, 103, 105],
  );
  assert.deepEqual(
    launchers.shell.processes.map((p) => p.pid),
    [100, 104],
  );
});

test('POSIX tree keeps unidentified node children in other, shell is Chromium only', async () => {
  const { execFile } = mockPosixPs(
    [
      {
        pid: 100,
        ppid: 1,
        rssKb: 102_400,
        cpuPercent: 4.0,
        command: '/Applications/Canopy.app/Contents/MacOS/Canopy',
      },
      {
        pid: 101,
        ppid: 100,
        rssKb: 153_600,
        cpuPercent: 10.0,
        command:
          '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (Renderer).app/Contents/MacOS/Canopy Helper (Renderer)',
      },
      {
        pid: 102,
        ppid: 100,
        rssKb: 40_960,
        cpuPercent: 2.0,
        command:
          '/Applications/Canopy.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler',
      },
      {
        pid: 200,
        ppid: 100,
        rssKb: 204_800,
        cpuPercent: 18.0,
        command:
          '/Applications/Canopy.app/Contents/Resources/node-runtime/node',
      },
      {
        pid: 201,
        ppid: 200,
        rssKb: 10_240,
        cpuPercent: 3.5,
        command: '/usr/bin/git',
      },
      {
        pid: 202,
        ppid: 201,
        rssKb: 6_144,
        cpuPercent: 1.5,
        command: '/usr/libexec/git-core/git-remote-https',
      },
      {
        pid: 203,
        ppid: 200,
        rssKb: 30_720,
        cpuPercent: 5.0,
        command:
          '/Applications/Canopy.app/Contents/Resources/node-runtime/node',
      },
    ],
    [
      { pid: 100, args: '/Applications/Canopy.app/Contents/MacOS/Canopy' },
      {
        pid: 101,
        args: '/Applications/Canopy.app/Contents/Frameworks/Canopy Helper (Renderer).app/Contents/MacOS/Canopy Helper (Renderer) --type=renderer',
      },
      {
        pid: 102,
        args: '/Applications/Canopy.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --monitor-self',
      },
      {
        pid: 200,
        args: '/Applications/Canopy.app/Contents/Resources/node-runtime/node /Applications/Canopy.app/Contents/Resources/app/out/compat-host.mjs',
      },
      { pid: 201, args: '/usr/bin/git status --porcelain' },
      {
        pid: 202,
        args: '/usr/libexec/git-core/git-remote-https origin https://example.test/repo',
      },
      {
        pid: 203,
        args: '/Applications/Canopy.app/Contents/Resources/node-runtime/node /app/code-graph-worker.mjs',
      },
    ],
  );

  const processes = await readPosixProcessTree(100, {
    platform: 'darwin',
    execFile,
    env: {},
  });
  const sample = partitionPosixProcessTree(processes, 100);

  assert.deepEqual(
    sample.shell.processes.map((row) => row.pid),
    [100, 101, 102],
  );
  assert.deepEqual(
    sample.other.processes.map((row) => row.pid),
    [200, 201, 202, 203],
  );
  assert.equal(sample.shell.rssKb, 296_960);
  assert.equal(sample.other.rssKb, 251_904);
  assert.equal(sample.shell.workingSetMb, 290);
  assert.equal(sample.other.workingSetMb, 246);
  assert.equal(sample.shell.cpuPercent, 16);
  assert.equal(sample.other.cpuPercent, 28);

  const summary = buildSummary(minimalRawMonitor([{ atMs: 100, ...sample }]));
  assert.equal(summary.supervisedTreeWorkingSetMb.max, 536);
  assert.equal(summary.supervisedTreeCpuPercent.max, 44);
  assert.equal(summary.supervisedTreeProcessCount.max, 7);
  assert.equal(summary.shell.workingSetMb.max, 290);
  assert.equal(summary.other.workingSetMb.max, 246);
  assert.equal(summary.shell.cpuPercent.max, 16);
  assert.equal(summary.other.cpuPercent.max, 28);
  assert.equal(summary.shell.processCount.max, 3);
  assert.equal(summary.other.processCount.max, 4);
  assert.deepEqual(
    summary.other.processes.map((row) => ({
      pid: row.pid,
      sampleCount: row.sampleCount,
      maxRssKb: row.rssKb.max,
    })),
    [
      { pid: 200, sampleCount: 1, maxRssKb: 204_800 },
      { pid: 201, sampleCount: 1, maxRssKb: 10_240 },
      { pid: 202, sampleCount: 1, maxRssKb: 6_144 },
      { pid: 203, sampleCount: 1, maxRssKb: 30_720 },
    ],
  );
});

test('name truncation and win32 guard behave safely', async () => {
  // Linux 15-character `comm=` truncation with `ps command=` unavailable.
  const truncated = mockPosixPs(
    [
      { pid: 50, ppid: 1, rssKb: 81_920, cpuPercent: 2.0, command: 'Canopy' },
      {
        pid: 51,
        ppid: 50,
        rssKb: 61_440,
        cpuPercent: 5.0,
        command: 'Canopy Helper (',
      },
      {
        pid: 52,
        ppid: 50,
        rssKb: 8_192,
        cpuPercent: 0.1,
        command: 'chrome_crashpad',
      },
      {
        pid: 53,
        ppid: 50,
        rssKb: 4_096,
        cpuPercent: 0.2,
        command: 'git-credential-',
      },
      {
        pid: 54,
        ppid: 50,
        rssKb: 16_384,
        cpuPercent: 0.5,
        command: 'canopy-core-dae',
      },
      {
        pid: 55,
        ppid: 50,
        rssKb: 122_880,
        cpuPercent: 9.0,
        command: 'canopy-compat-h',
      },
      { pid: 56, ppid: 55, rssKb: 5_120, cpuPercent: 0.4, command: 'git' },
    ],
    [],
    { failArgs: true },
  );
  let argsUnavailableCalls = 0;
  const truncatedTree = await readPosixProcessTree(50, {
    platform: 'linux',
    execFile: truncated.execFile,
    env: {},
    onArgsUnavailable: () => {
      argsUnavailableCalls += 1;
    },
  });
  assert.equal(argsUnavailableCalls, 1);
  const truncatedBuckets = partitionPosixProcessTree(truncatedTree, 50);
  assert.deepEqual(
    truncatedBuckets.shell.processes.map((row) => row.pid),
    [50, 51, 52, 53, 54],
  );
  // Truncated core-daemon stays shell; unrecognized child lands in other.
  assert.deepEqual(
    truncatedBuckets.other.processes.map((row) => row.pid),
    [55, 56],
  );

  // win32 and invalid rootPid return [] without spawning ps.
  const unusedPs = mockPosixPs([]);
  assert.deepEqual(
    await readPosixProcessTree(100, {
      platform: 'win32',
      execFile: unusedPs.execFile,
    }),
    [],
  );
  assert.deepEqual(
    await readPosixProcessTree(Number.NaN, {
      platform: 'darwin',
      execFile: unusedPs.execFile,
    }),
    [],
  );
  assert.equal(unusedPs.calls.length, 0);

  // Adding shell summary fields stays invisible to comparison readers.
  const oldResult = readOld();
  const withBuckets = structuredClone(oldResult);
  const bucketSummary = buildSummary(minimalRawMonitor([]));
  for (const scenario of withBuckets.scenarios) {
    scenario.monitoring.summary.shell = bucketSummary.shell;
  }
  assert.deepEqual(
    compareRepeatedPerformanceResults(oldResult, withBuckets),
    compareRepeatedPerformanceResults(oldResult, oldResult),
  );
  assert.deepEqual(
    comparePerformanceResults(singleRun(oldResult), singleRun(withBuckets)),
    comparePerformanceResults(singleRun(oldResult), singleRun(oldResult)),
  );
});

test('non-Electron fallback, Linux MainThread comm, out-of-order rows, and multi-sample summaries work', async () => {
  // Child listed before parent; Linux MainThread comm disambiguated via args;
  // unidentified node child (and its git child) stays in `other`.
  const { execFile } = mockPosixPs(
    [
      { pid: 302, ppid: 301, rssKb: 8_192, cpuPercent: 1.0, command: 'git' },
      {
        pid: 301,
        ppid: 300,
        rssKb: 102_400,
        cpuPercent: 6.0,
        command: 'MainThread',
      },
      {
        pid: 303,
        ppid: 300,
        rssKb: 81_920,
        cpuPercent: 3.0,
        command: 'MainThread',
      },
      {
        pid: 300,
        ppid: 1,
        rssKb: 61_440,
        cpuPercent: 2.0,
        command: 'MainThread',
      },
    ],
    [
      { pid: 300, args: '/opt/canopy/canopy --no-sandbox' },
      {
        pid: 301,
        args: '/opt/canopy/node-runtime/node /opt/canopy/server.mjs',
      },
      { pid: 302, args: '/usr/bin/git status' },
      { pid: 303, args: '/opt/canopy/canopy --type=renderer' },
    ],
  );
  const sample1Rows = await readPosixProcessTree(300, {
    platform: 'linux',
    execFile,
    env: {},
  });
  const sample1 = partitionPosixProcessTree(sample1Rows, 300);
  assert.deepEqual(
    sample1.shell.processes.map((row) => row.pid).sort((a, b) => a - b),
    [300, 303],
  );
  assert.deepEqual(
    sample1.other.processes.map((row) => row.pid).sort((a, b) => a - b),
    [301, 302],
  );

  // Sample 2 omits the short-lived git child and passes legacy raw processes only.
  const sample2Processes = sample1Rows.filter((row) => row.pid !== 302);
  const summary = buildSummary(
    minimalRawMonitor([
      { atMs: 100, ...sample1 },
      { atMs: 300, processes: sample2Processes },
    ]),
  );
  assert.equal(summary.shell.processCount.count, 2);
  assert.equal(summary.shell.processCount.max, 2);
  assert.equal(summary.other.processCount.count, 2);
  assert.equal(summary.other.processCount.min, 1);
  assert.equal(summary.other.processCount.max, 2);
  assert.deepEqual(
    summary.other.processes.map((row) => ({
      pid: row.pid,
      sampleCount: row.sampleCount,
    })),
    [
      { pid: 301, sampleCount: 2 },
      { pid: 302, sampleCount: 1 },
    ],
  );
});
