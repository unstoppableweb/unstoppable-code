// Applies the database migrations, then the curated Blueprint seed. Runs as
// the Compose `migrate` service and as `pnpm run migrate:public`, from the
// image's /app or the source root. Node built-ins only.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';

import {
  DEFAULT_SECRET_FILES_DIR,
  ensureDatabaseUrl,
} from './database-url.mjs';
import { MIGRATE_STEPS } from './migrate-steps.mjs';

const { signals } = constants;

const secretFilesDir =
  process.env.CANOPY_SECRET_FILES_DIR ?? DEFAULT_SECRET_FILES_DIR;

ensureDatabaseUrl(process.env, secretFilesDir);

if (!process.env.DATABASE_URL) {
  process.stderr.write(
    `DATABASE_URL must be set, built from the DATABASE_* settings, or in a secret file at ${secretFilesDir}/DATABASE_URL\n`,
  );
  process.exit(1);
}

for (const step of MIGRATE_STEPS) {
  for (const arg of step.args)
    if (arg.endsWith('.cjs') && !existsSync(arg)) {
      process.stderr.write(
        `${arg} is missing. Run pnpm run build:public first.\n`,
      );
      process.exit(1);
    }
}

const signalHandlers = new Map();
let current = null;
let stopSignal = null;

for (const signal of ['SIGINT', 'SIGTERM']) {
  const handler = () => {
    stopSignal = signal;
    current?.kill(signal);
  };

  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) {
    process.off(signal, handler);
  }
}

/**
 * Resolves with the step's exit code, or re-raises the signal that stopped
 * it so the container reports the same reason.
 */
function runStep(step) {
  return new Promise((resolve, reject) => {
    const command = step.command();
    const child = spawn(command, step.args, {
      env: { ...process.env, CHECKPOINT_DISABLE: '1' },
      stdio: 'inherit',
      shell: process.platform === 'win32' && command.endsWith('.cmd'),
    });
    current = child;

    child.on('error', reject);
    child.on('exit', (code, signal) => {
      current = null;

      if (signal) {
        removeSignalHandlers();
        // As PID 1 in a container the re-raised signal is ignored; the
        // process then ends with this code instead of 0.
        process.exitCode = 128 + (signals[signal] ?? 0);
        process.kill(process.pid, signal);
        return;
      }

      resolve(code ?? 0);
    });
  });
}

for (const step of MIGRATE_STEPS) {
  // A stop between steps must not start the next one.
  if (stopSignal) {
    removeSignalHandlers();
    process.exit(stopSignal === 'SIGINT' ? 130 : 143);
  }
  let code;
  try {
    code = await runStep(step);
  } catch (error) {
    process.stderr.write(
      `${step.name} could not start: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    removeSignalHandlers();
    process.exit(1);
  }

  if (code !== 0) {
    process.stderr.write(`${step.name} failed with exit code ${code}\n`);
    removeSignalHandlers();
    process.exit(code);
  }
}

removeSignalHandlers();
process.exit(0);
