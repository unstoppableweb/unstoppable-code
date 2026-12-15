// Test fixture for perf-result-compatibility.test.mjs: stands in for run.mjs.
// Run directly, it writes a minimal result to --output and then behaves as
// FAKE_RUNNER_MODE says when FAKE_RUNNER_TARGET is part of --label (or always
// when no target is set). Importing it only gives its path.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const fakeRunnerPath = fileURLToPath(import.meta.url);

function spawnStubbornChild() {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: 'ignore' },
  );
  console.log(`FAKE_CHILD_PID=${child.pid}`);
  return child;
}

async function runFakeRunner(argv) {
  const valueOf = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const output = valueOf('--output');
  const label = valueOf('--label') ?? '';
  const scenario = valueOf('--scenarios') ?? 'fake-scenario';
  const target = process.env.FAKE_RUNNER_TARGET;
  const mode =
    !target || label.includes(target)
      ? (process.env.FAKE_RUNNER_MODE ?? 'normal')
      : 'normal';
  // The configuration run.mjs would record for the same arguments.
  let config = {};
  if (argv.includes('--profile')) {
    const { parsePerformanceArgs } = await import('./profiles.mjs');
    config = parsePerformanceArgs(argv).config;
  }
  const writeResult = () => {
    const now = new Date().toISOString();
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(
      output,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          suite: 'desktop-performance',
          benchmarkKind: 'scenario',
          profile: 'baseline',
          label,
          startedAt: now,
          completedAt: now,
          config,
          environment: {},
          scenarios: [
            { name: scenario, status: 'ok', durationMs: 10, metrics: {} },
          ],
          metrics: {},
        },
        null,
        2,
      )}\n`,
    );
  };
  const armWatchdog = async (delayMs) => {
    const { armRunnerExitWatchdog } = await import('./runner-exit.mjs');
    armRunnerExitWatchdog({ outputPath: output, delayMs });
  };

  if (mode === 'silent') {
    setInterval(() => {}, 1000);
  } else if (mode === 'self-signal') {
    writeResult();
    process.kill(process.pid, 'SIGTERM');
  } else if (mode === 'linger') {
    writeResult();
    setInterval(() => {}, 1000);
  } else if (mode === 'wedged-child') {
    // As run.mjs does, arm the watchdog after the result; then the event loop
    // wedges, so only the driver's timeout can end this runner.
    spawnStubbornChild();
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeResult();
    await armWatchdog(120_000);
    for (;;);
  } else if (mode === 'watchdog-child') {
    // The child handle keeps the event loop alive, as a leaked app or daemon
    // would; the armed watchdog must end the child and exit nonzero.
    spawnStubbornChild();
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeResult();
    await armWatchdog(500);
  } else {
    writeResult();
  }
}

if (process.argv[1] === fakeRunnerPath)
  await runFakeRunner(process.argv.slice(2));
