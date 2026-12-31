#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessHostMeasurement,
  startHostMeasurement,
} from '../host-measurement.mjs';
import { startPrivateMockServer } from '../mock-server.mjs';
import { BENCH_PROFILES, runBench } from './bench.mjs';
import { onCleanup, runCleanup, runCleanupSync } from './cleanup.mjs';
import { runRecovery } from './recovery.mjs';
import { runSoak } from './soak.mjs';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../..',
);

function usage(message) {
  process.stderr.write(
    `${message}\nUsage: run.mjs bench [--profiles a,b] [--strict-delivery] | soak --minutes <n> [--local] | recovery\n`,
  );
  process.exit(2);
}

const SETUP_DEADLINE_MS = 2 * 60_000;
const PHASE_DEADLINE_MS = { bench: 45 * 60_000, recovery: 20 * 60_000 };
const SOAK_MARGIN_MS = 20 * 60_000;

const RUN_OPTIONS = {
  bench: ['--profiles', '--strict-delivery'],
  soak: ['--minutes', '--local'],
  recovery: [],
};
const MAX_SOAK_MINUTES = Math.floor((2 ** 31 - 1 - SOAK_MARGIN_MS) / 60_000);

function parseArguments([run, ...rest]) {
  if (!Object.hasOwn(RUN_OPTIONS, run)) {
    usage(`Unknown run ${String(run)}`);
  }
  const options = {
    run,
    profiles: BENCH_PROFILES,
    minutes: 0,
    local: false,
    strictDelivery: false,
  };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!RUN_OPTIONS[run].includes(argument)) {
      usage(`Unknown option ${argument} for ${run}`);
    }
    if (argument === '--local') {
      options.local = true;
    } else if (argument === '--strict-delivery') {
      options.strictDelivery = true;
    } else if (argument === '--minutes') {
      options.minutes = Number(rest[index + 1]);
      index += 1;
    } else {
      const names = (rest[index + 1] ?? '').split(',').filter(Boolean);
      options.profiles = BENCH_PROFILES.filter((profile) =>
        names.includes(profile.name),
      );
      if (names.length === 0 || options.profiles.length !== names.length) {
        usage(
          `Unknown profile in ${names.join(',')}; known: ${BENCH_PROFILES.map((profile) => profile.name).join(', ')}`,
        );
      }
      index += 1;
    }
  }
  if (
    run === 'soak' &&
    !(
      Number.isFinite(options.minutes) &&
      options.minutes >= 1 &&
      options.minutes <= MAX_SOAK_MINUTES
    )
  ) {
    usage(
      `soak needs --minutes of at least 1 and at most ${String(MAX_SOAK_MINUTES)}`,
    );
  }
  return options;
}

function problemsOf({ run, strictDelivery }, result) {
  if (run !== 'bench') return result.problems;
  const problems = [];
  if (
    strictDelivery &&
    (result.terminalBytesLost > 0 || !result.terminalDeliveryIntact)
  ) {
    problems.push(
      `terminal output was not delivered intact: ${String(result.terminalBytesLost)} of ${String(result.terminalBytesProduced)} bytes never reached the controller's window`,
    );
  }
  if (result.keyToPaintMeasurements === 0) {
    problems.push('the bench made no key-to-paint measurement');
  }
  if (!result.keyToPaintWithinCeiling) {
    problems.push(
      'key-to-paint exceeded the p95 100 ms or max 250 ms ceiling, or a key never painted',
    );
  }
  if (!result.keyToPaintOverlappedLoad) {
    problems.push(
      'a key-to-paint measurement did not overlap its load, so it measured nothing; rerun',
    );
  }
  return problems;
}

const current = {
  options: null,
  startedAt: null,
  hostMeasurement: null,
  result: null,
  progress: {},
  written: false,
};

function writeArtifact(runError) {
  if (current.written) return runError ? 1 : 0;
  current.written = true;
  const { options, startedAt } = current;
  const result =
    current.result ??
    (Object.keys(current.progress).length > 0
      ? { partial: true, ...current.progress }
      : null);
  const hostLoad = current.hostMeasurement.stop();
  const oneMinuteLoads = hostLoad.samples.map(
    (sample) => sample.loadAverage[0],
  );
  const host = {
    ...assessHostMeasurement(hostLoad),
    logicalCpuCount: hostLoad.logicalCpuCount,
    oneMinuteLoad: {
      start: oneMinuteLoads[0] ?? null,
      min: oneMinuteLoads.reduce((low, load) => Math.min(low, load), Infinity),
      max: oneMinuteLoads.reduce(
        (high, load) => Math.max(high, load),
        -Infinity,
      ),
      end: oneMinuteLoads.at(-1) ?? null,
    },
  };
  const problems = runError
    ? [
        `the run failed: ${runError instanceof Error ? runError.message : String(runError)}`,
      ]
    : problemsOf(options, result);
  const artifact = {
    schema: 'canopy-remote-access-run/v1',
    run: options.run,
    ...(options.run === 'bench'
      ? { strictDelivery: options.strictDelivery }
      : {}),
    startedAt,
    completedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    host,
    hostLoad,
    result,
    error: runError
      ? String(runError instanceof Error ? runError.stack : runError)
      : null,
    problems,
  };
  const outDir = path.join(repoRoot, '.performance', 'remote-access');
  mkdirSync(outDir, { recursive: true });
  const out = path.join(
    outDir,
    `${options.run}-${startedAt.replace(/[:.]/g, '-')}.json`,
  );
  writeFileSync(out, `${JSON.stringify(artifact, null, 2)}\n`);
  process.stdout.write(
    `REMOTE-ACCESS-${options.run.toUpperCase()} ${JSON.stringify(result)}\n`,
  );
  process.stdout.write(
    `host load: ${host.status}, 1-minute load ${host.oneMinuteLoad.min.toFixed(2)} to ${host.oneMinuteLoad.max.toFixed(2)} on ${String(host.logicalCpuCount)} logical CPUs\n`,
  );
  if (options.run === 'bench' && current.result) {
    process.stdout.write(
      `terminal delivery: ${String(result.terminalBytesProduced - result.terminalBytesLost)} of ${String(result.terminalBytesProduced)} bytes received, ${String(result.terminalBytesLost)} lost, ${result.terminalDeliveryIntact ? 'intact' : 'not intact'} (${options.strictDelivery ? 'strict: a loss fails the run' : 'lenient until CAN-7871; --strict-delivery fails the run on a loss'})\n`,
    );
  }
  for (const problem of problems) process.stdout.write(`problem: ${problem}\n`);
  process.stdout.write(`Artifact: ${out}\n`);
  return problems.length > 0 ? 1 : 0;
}

function withDeadline(promise, ms, label) {
  promise.catch(() => undefined);
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `${label} did not finish within ${String(Math.round(ms / 60_000))} minutes`,
            ),
          ),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  current.options = options;
  current.startedAt = new Date().toISOString();
  current.hostMeasurement = startHostMeasurement();
  let mock = null;
  let runError = null;
  try {
    mock = await withDeadline(
      startPrivateMockServer(),
      SETUP_DEADLINE_MS,
      'the mock server',
    );
    onCleanup(() => mock.stop());
    process.env.CANOPY_E2E_MOCK_BASE_URL = mock.baseUrl;
    process.env.CANOPY_E2E_CLOUD_BASE_URL = mock.baseUrl;
    if (options.run === 'bench') {
      current.result = await withDeadline(
        runBench({ profiles: options.profiles, progress: current.progress }),
        PHASE_DEADLINE_MS.bench,
        'the bench',
      );
    } else if (options.run === 'soak') {
      current.result = await withDeadline(
        runSoak({
          minutes: options.minutes,
          local: options.local,
          progress: current.progress,
        }),
        options.minutes * 60_000 + SOAK_MARGIN_MS,
        'the soak',
      );
    } else {
      current.result = await withDeadline(
        runRecovery({ progress: current.progress }),
        PHASE_DEADLINE_MS.recovery,
        'the recovery run',
      );
    }
  } catch (error) {
    runError = error;
  } finally {
    await mock?.stop();
  }
  return writeArtifact(runError);
}

const CLEANUP_DEADLINE_MS = 60_000;
let finishing = false;

async function finish(code, signal = null) {
  if (finishing) return;
  finishing = true;
  setTimeout(() => process.exit(code), CLEANUP_DEADLINE_MS);
  if (signal !== null && current.hostMeasurement !== null) {
    try {
      writeArtifact(new Error(`interrupted by ${signal}`));
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.stack : String(error)}\n`,
      );
    }
  }
  if (signal !== null) runCleanupSync();
  await runCleanup();
  process.exit(code);
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.on(signal, () => {
    process.stderr.write(`${signal}: closing the run's apps and relay\n`);
    void finish(code, signal);
  });
}

main().then(finish, (error) => {
  process.stderr.write(
    `${error instanceof Error ? error.stack : String(error)}\n`,
  );
  return finish(1);
});
