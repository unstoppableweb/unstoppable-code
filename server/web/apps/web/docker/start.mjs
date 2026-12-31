import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_SECRET_FILES_DIR,
  ensureDatabaseUrl,
} from './database-url.mjs';

const { signals } = constants;

const secretFilesDir =
  process.env.CANOPY_SECRET_FILES_DIR ?? DEFAULT_SECRET_FILES_DIR;

const currentDir = dirname(fileURLToPath(import.meta.url));

async function runBootCheck() {
  const bundlePath = join(currentDir, '..', 'dist', 'env-check.mjs');
  if (!existsSync(bundlePath)) {
    process.stderr.write(
      `Boot check bundle not found at ${bundlePath}. Run \`pnpm run build:public\` first.\n`,
    );
    process.exit(1);
  }
  const { assertBootEnv } = await import(pathToFileURL(bundlePath).href);
  try {
    assertBootEnv(process.env);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

ensureDatabaseUrl(process.env, secretFilesDir);
await runBootCheck();
if (
  process.env.CANOPY_WEB_PROFILE?.trim() === 'selfhost' &&
  !process.env.PWNED_PASSWORDS_API_URL?.trim()
)
  process.stderr.write(
    'The breached-password check is off because PWNED_PASSWORDS_API_URL is not set. See guide/configuration.md.\n',
  );

const serverPath = join(currentDir, '..', 'server.js');
if (!existsSync(serverPath)) {
  process.stderr.write(
    `Next.js standalone server.js not found at ${serverPath}\n`,
  );
  process.exit(1);
}

const child = spawn(process.execPath, [serverPath], {
  env: process.env,
  stdio: 'inherit',
});

const signalHandlers = new Map();

for (const signal of ['SIGINT', 'SIGTERM']) {
  const handler = () => {
    child.kill(signal);
  };

  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

function removeSignalHandlers() {
  for (const [signal, handler] of signalHandlers) {
    process.off(signal, handler);
  }
}

child.on('exit', (code, signal) => {
  removeSignalHandlers();

  if (signal) {
    process.exitCode = 128 + (signals[signal] ?? 0);
    process.kill(process.pid, signal);
    return;
  }

  process.exit(code ?? 0);
});
