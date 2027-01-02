import { runRequestedExecutionHostShell } from '../../execution-host/shell';

const sampleIntervalMs = Number(
  process.env.EXECUTION_HOST_SHELL_TEST_SAMPLE_INTERVAL_MS,
);
if (
  !runRequestedExecutionHostShell(
    process.argv.slice(2),
    { directory: __dirname, names: ['channel-host.js'] },
    Number.isFinite(sampleIntervalMs) && sampleIntervalMs > 0
      ? { sampleIntervalMs }
      : {},
  )
)
  throw new Error('Launched without execution host shell arguments.');
